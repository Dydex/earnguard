#![no_std]
//! # Handover
//!
//! A way out of a Blend v2 pool that has no cash left.
//!
//! When a reserve is fully lent out, Blend refuses withdrawals (error 1207)
//! until borrowers repay. Handover lets a buyer take over the deposit: in one
//! transaction the buyer supplies cash to the pool, the seller withdraws it,
//! and the seller pays the buyer a fee. The buyer ends up with the deposit.
//!
//! Both sides sign their terms ahead of time, without knowing each other.
//! Anyone can match two signed orders and submit them. The contract:
//!
//! - refuses unless Blend would refuse the seller's own withdrawal, so nobody
//!   pays a fee for an exit they could have had for free;
//! - never charges more than the seller signed;
//! - holds nothing between transactions: the cash passes through in one call;
//! - has no admin and no upgrade function.

use blend_contract_sdk::{pool, pool_factory};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error,
    symbol_short, token, vec, Address, Env, IntoVal,
};

#[cfg(test)]
mod test;

pub const BPS: i128 = 10_000;
/// Blend reserve rates (`b_rate`, `d_rate`) use 12 decimals.
const SCALAR_12: i128 = 1_000_000_000_000;
/// Blend compares utilization rounded to 7 decimals.
const SCALAR_7: i128 = 10_000_000;

/// Blend v2 request types.
pub const REQUEST_WITHDRAW: u32 = 1;
pub const REQUEST_SUPPLY_COLLATERAL: u32 = 2;
pub const REQUEST_WITHDRAW_COLLATERAL: u32 = 3;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 120 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum HandoverError {
    /// Blend would pay this withdrawal itself. No fee is due.
    NotStuck = 1,
    /// The buyer asks for more than the seller agreed to pay.
    FeeTooHigh = 2,
    /// The deposit is smaller than the buyer agreed to take.
    TooSmall = 3,
    /// An amount or fee is out of range, or both sides are the same account.
    BadTerms = 4,
    /// The pool was not deployed by this contract's Blend pool factory.
    UnknownPool = 5,
}

/// What a stuck depositor signs.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Sell {
    pub seller: Address,
    /// Underlying to withdraw. Blend caps it at the position.
    pub amount: i128,
    /// Which bucket: collateral (Varial Earn deposits) or plain supply.
    pub collateral: bool,
    /// The most the seller will pay, in bps of what comes out.
    pub max_fee_bps: u32,
}

/// What a buyer signs.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Buy {
    pub buyer: Address,
    /// Cash the buyer supplies, all of it as their own collateral deposit.
    pub lot: i128,
    /// Refuse a deposit smaller than this, so a tiny seller cannot lock the
    /// whole lot into an empty pool for a tiny fee.
    pub min_take: i128,
    /// The fee the buyer asks for, in bps of what the seller withdraws.
    pub fee_bps: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    PoolFactory,
}

#[contractevent(data_format = "map")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HandedOver {
    #[topic]
    pub seller: Address,
    #[topic]
    pub buyer: Address,
    #[topic]
    pub pool: Address,
    pub asset: Address,
    /// Cash the seller kept.
    pub paid: i128,
    /// Cash the buyer received.
    pub fee: i128,
    /// Cash the buyer supplied.
    pub lot: i128,
}

#[contract]
pub struct Handover;

#[contractimpl]
impl Handover {
    /// Bind to one Blend deployment. It cannot be changed afterwards.
    pub fn __constructor(e: Env, pool_factory: Address) {
        e.storage()
            .instance()
            .set(&DataKey::PoolFactory, &pool_factory);
    }

    /// The Blend pool factory this contract trusts.
    pub fn factory(e: Env) -> Address {
        factory_id(&e)
    }

    /// Would Blend refuse to pay `amount` of this position right now?
    pub fn is_stuck(
        e: Env,
        pool: Address,
        asset: Address,
        seller: Address,
        amount: i128,
        collateral: bool,
    ) -> bool {
        stuck(&e, &pool, &asset, &seller, amount, collateral)
    }

    /// Match two signed orders. Returns what the seller kept.
    ///
    /// Each side signs only its own terms plus the pool and asset
    /// (`require_auth_for_args`), so an order works with any counterparty.
    pub fn fill(e: Env, pool: Address, asset: Address, sell: Sell, buy: Buy) -> i128 {
        if sell.amount <= 0
            || buy.lot <= 0
            || buy.min_take < 0
            || sell.max_fee_bps as i128 >= BPS
            || sell.seller == buy.buyer
        {
            panic_with_error!(&e, HandoverError::BadTerms);
        }
        sell.seller.require_auth_for_args(
            (
                symbol_short!("sell"),
                pool.clone(),
                asset.clone(),
                sell.clone(),
            )
                .into_val(&e),
        );
        buy.buyer.require_auth_for_args(
            (
                symbol_short!("buy"),
                pool.clone(),
                asset.clone(),
                buy.clone(),
            )
                .into_val(&e),
        );
        if buy.fee_bps > sell.max_fee_bps {
            panic_with_error!(&e, HandoverError::FeeTooHigh);
        }
        if !pool_factory::Client::new(&e, &factory_id(&e)).is_pool(&pool) {
            panic_with_error!(&e, HandoverError::UnknownPool);
        }
        if !stuck(
            &e,
            &pool,
            &asset,
            &sell.seller,
            sell.amount,
            sell.collateral,
        ) {
            panic_with_error!(&e, HandoverError::NotStuck);
        }

        let me = e.current_contract_address();
        let cash = token::Client::new(&e, &asset);
        let blend = pool::Client::new(&e, &pool);
        let before = cash.balance(&me);
        blend.submit(
            &buy.buyer,
            &buy.buyer,
            &buy.buyer,
            &vec![&e, request(&asset, buy.lot, REQUEST_SUPPLY_COLLATERAL)],
        );
        // Paid to this contract so the fee can be split off here: the seller
        // signed before knowing who the buyer would be.
        blend.submit(
            &sell.seller,
            &sell.seller,
            &me,
            &vec![
                &e,
                request(&asset, sell.amount, withdraw_type(sell.collateral)),
            ],
        );
        let out = cash.balance(&me) - before;
        if out < buy.min_take {
            panic_with_error!(&e, HandoverError::TooSmall);
        }
        let fee = out * buy.fee_bps as i128 / BPS;
        let paid = out - fee;
        cash.transfer(&me, &sell.seller, &paid);
        if fee > 0 {
            cash.transfer(&me, &buy.buyer, &fee);
        }

        HandedOver {
            seller: sell.seller,
            buyer: buy.buyer,
            pool,
            asset,
            paid,
            fee,
            lot: buy.lot,
        }
        .publish(&e);
        paid
    }
}

fn request(asset: &Address, amount: i128, request_type: u32) -> pool::Request {
    pool::Request {
        address: asset.clone(),
        amount,
        request_type,
    }
}

fn withdraw_type(collateral: bool) -> u32 {
    if collateral {
        REQUEST_WITHDRAW_COLLATERAL
    } else {
        REQUEST_WITHDRAW
    }
}

/// Blend refuses a withdrawal that leaves utilization at or above 100%.
/// Within its 7-decimal rounding of that edge this answers "stuck".
fn stuck(
    e: &Env,
    pool: &Address,
    asset: &Address,
    seller: &Address,
    amount: i128,
    collateral: bool,
) -> bool {
    let blend = pool::Client::new(e, pool);
    let reserve = blend.get_reserve(asset);
    let positions = blend.get_positions(seller);
    let bucket = if collateral {
        positions.collateral
    } else {
        positions.supply
    };
    let shares = bucket.get(reserve.config.index).unwrap_or(0);
    let position = shares * reserve.data.b_rate / SCALAR_12;
    let take = amount.min(position);
    if take <= 0 {
        return false;
    }
    let supplied = reserve.data.b_supply * reserve.data.b_rate / SCALAR_12;
    let borrowed = reserve.data.d_supply * reserve.data.d_rate / SCALAR_12;
    take + supplied / SCALAR_7 + 1 >= supplied - borrowed
}

fn factory_id(e: &Env) -> Address {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    e.storage().instance().get(&DataKey::PoolFactory).unwrap()
}
