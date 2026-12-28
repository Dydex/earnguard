#![no_std]
//! # Earn Guard
//!
//! Conditional, self-only exit orders for Blend v2 depositors.
//!
//! A depositor arms a policy for one pool and asset: exit when the reserve's
//! utilization reaches a threshold, when a share of the pool's backstop is
//! queued for withdrawal, or when the pool goes on ice. They then sign one
//! Soroban authorization entry for `exit(user, pool, amount)`. That entry
//! covers exactly one sub-call: the pool's `submit(user, user, user, [...])`
//! withdrawing to the user.
//!
//! Anyone can submit the signed entry. The contract only lets it through when
//! the pool's own on-chain numbers cross the user's thresholds, and the pool
//! can only pay the user. A keeper therefore decides *when to try*, never
//! *whether the condition holds* or *where the money goes*.
//!
//! The contract has no admin, no upgrade function and holds no funds.

use blend_contract_sdk::{backstop, pool, pool_factory};
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Env, Vec,
};

#[cfg(test)]
mod test;

/// Basis points denominator.
pub const BPS: u32 = 10_000;
/// Blend reserve rates (`b_rate`, `d_rate`) use 12 decimals.
const SCALAR_12: i128 = 1_000_000_000_000;
/// Blend backstop `q4w_pct` uses 7 decimals.
const SCALAR_7: i128 = 10_000_000;

/// Amount used for "withdraw everything". Blend caps a withdraw request at the
/// user's balance (pool/src/pool/actions.rs `apply_withdraw`). `i128::MAX` is
/// not safe: converting it to b-tokens divides by `b_rate`, which can fall
/// below 1.0 after a bad-debt write-down and overflow. `i64::MAX` stroops is
/// 922 billion whole tokens: larger than any position, and safe for any
/// `b_rate` down to 1e-12.
pub const WITHDRAW_ALL: i128 = i64::MAX as i128;

/// Blend v2 `RequestType::Withdraw`.
pub const REQUEST_WITHDRAW: u32 = 1;
/// Blend v2 `RequestType::WithdrawCollateral`. Varial (Freighter) Earn deposits
/// as `SupplyCollateral`, so its positions sit in this bucket.
pub const REQUEST_WITHDRAW_COLLATERAL: u32 = 3;

/// Blend pool status 2 is "admin on-ice"; 3 to 5 are on-ice and frozen.
const STATUS_ON_ICE: u32 = 2;
/// Status 6 is "setup", which is not a stress signal.
const STATUS_SETUP: u32 = 6;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 120 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GuardError {
    /// No policy is armed for this user and pool.
    NotArmed = 1,
    /// The pool is inside every threshold of the user's policy.
    NotTripped = 2,
    /// A threshold is outside its allowed range.
    BadThreshold = 3,
    /// The exit amount must be positive.
    BadAmount = 4,
    /// The pool was not deployed by this guard's Blend pool factory.
    UnknownPool = 5,
}

/// What a depositor asks the guard to watch.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// The reserve asset the user deposited (for Varial Earn: USDC or XLM).
    pub asset: Address,
    /// Exit when the reserve's utilization is at or above this, in bps.
    /// Must be below 10_000: Blend refuses any withdrawal that would take
    /// utilization to 100%, so waiting for 100% means waiting too long.
    pub max_util_bps: u32,
    /// Exit when this share of the pool's backstop is queued for withdrawal,
    /// in bps. 10_000 effectively disables the check.
    pub max_q4w_bps: u32,
    /// Exit when the pool is on ice or frozen.
    pub exit_on_ice: bool,
}

/// The pool numbers the guard acts on, read live from Blend.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reading {
    /// Reserve utilization in bps: liabilities / supply.
    pub util_bps: u32,
    /// Share of the pool's backstop queued for withdrawal, in bps.
    pub q4w_bps: u32,
    /// Blend pool status (0 and 1 active, 2 to 5 on ice or frozen, 6 setup).
    pub status: u32,
}

/// Why an exit was allowed. `Calm` means it was not.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Reason {
    Calm = 0,
    Utilization = 1,
    BackstopQueue = 2,
    PoolOnIce = 3,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    /// Blend backstop of the deployment this guard serves (instance, immutable).
    Backstop,
    /// Blend pool factory of that deployment (instance, immutable).
    PoolFactory,
    /// (user, pool) -> Policy (persistent).
    Policy(Address, Address),
}

#[contractevent(data_format = "map")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Armed {
    #[topic]
    pub user: Address,
    #[topic]
    pub pool: Address,
    pub asset: Address,
    pub max_util_bps: u32,
    pub max_q4w_bps: u32,
    pub exit_on_ice: bool,
}

#[contractevent(data_format = "map")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Disarmed {
    #[topic]
    pub user: Address,
    #[topic]
    pub pool: Address,
}

#[contractevent(data_format = "map")]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Exited {
    #[topic]
    pub user: Address,
    #[topic]
    pub pool: Address,
    pub asset: Address,
    pub amount_out: i128,
    pub reason: Reason,
    pub util_bps: u32,
    pub q4w_bps: u32,
    pub status: u32,
}

#[contract]
pub struct EarnGuard;

#[contractimpl]
impl EarnGuard {
    /// Bind the guard to one Blend deployment. There is no admin and no way to
    /// change these afterwards.
    pub fn __constructor(e: Env, backstop: Address, pool_factory: Address) {
        e.storage().instance().set(&DataKey::Backstop, &backstop);
        e.storage()
            .instance()
            .set(&DataKey::PoolFactory, &pool_factory);
    }

    /// The Blend backstop and pool factory this guard serves.
    pub fn deployment(e: Env) -> (Address, Address) {
        (backstop_id(&e), pool_factory_id(&e))
    }

    /// Arm (or replace) the user's policy for `pool`.
    pub fn arm(e: Env, user: Address, pool: Address, policy: Policy) {
        user.require_auth();
        if policy.max_util_bps == 0
            || policy.max_util_bps >= BPS
            || policy.max_q4w_bps == 0
            || policy.max_q4w_bps > BPS
        {
            panic_with_error!(&e, GuardError::BadThreshold);
        }
        if !pool_factory::Client::new(&e, &pool_factory_id(&e)).is_pool(&pool) {
            panic_with_error!(&e, GuardError::UnknownPool);
        }
        // Panics inside Blend if `asset` is not a reserve of `pool`.
        pool::Client::new(&e, &pool).get_reserve(&policy.asset);

        let key = DataKey::Policy(user.clone(), pool.clone());
        e.storage().persistent().set(&key, &policy);
        e.storage()
            .persistent()
            .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

        Armed {
            user,
            pool,
            asset: policy.asset,
            max_util_bps: policy.max_util_bps,
            max_q4w_bps: policy.max_q4w_bps,
            exit_on_ice: policy.exit_on_ice,
        }
        .publish(&e);
    }

    /// Remove the user's policy. A signed exit entry is useless afterwards.
    pub fn disarm(e: Env, user: Address, pool: Address) {
        user.require_auth();
        e.storage()
            .persistent()
            .remove(&DataKey::Policy(user.clone(), pool.clone()));
        Disarmed { user, pool }.publish(&e);
    }

    /// The user's armed policy for `pool`, if any.
    pub fn policy(e: Env, user: Address, pool: Address) -> Option<Policy> {
        e.storage().persistent().get(&DataKey::Policy(user, pool))
    }

    /// Live reading of `asset` in `pool`, straight from Blend.
    pub fn read(e: Env, pool: Address, asset: Address) -> Reading {
        read_pool(&e, &pool, &asset)
    }

    /// Whether `exit` would be allowed for this user right now, and why.
    pub fn check(e: Env, user: Address, pool: Address) -> Reason {
        let policy = load_policy(&e, &user, &pool);
        trip_reason(&policy, &read_pool(&e, &pool, &policy.asset))
    }

    /// Withdraw the policy asset from the user's Blend buckets, paid to the
    /// user, if and only if the policy is tripped. `collateral` is taken from
    /// the collateral bucket (where Varial Earn deposits go) and `supply` from
    /// the plain supply bucket. Blend caps each at the balance, so
    /// `WITHDRAW_ALL` leaves a bucket entirely; 0 leaves it untouched (Blend
    /// rejects a withdrawal from an empty bucket, so the user signs 0 for one
    /// they do not use).
    ///
    /// Both amounts are arguments, so the signed authorization entry fixes
    /// the exact request list the pool will receive.
    ///
    /// Callable by anyone holding the user's signed authorization entry.
    /// Each signed entry works once (Soroban spends its nonce). The policy
    /// stays armed while the user still holds the asset in the pool, so a
    /// ladder of smaller signed entries can fire in turn; it is cleared when
    /// the position is empty.
    pub fn exit(e: Env, user: Address, pool: Address, collateral: i128, supply: i128) -> i128 {
        user.require_auth();
        if collateral < 0 || supply < 0 || (collateral == 0 && supply == 0) {
            panic_with_error!(&e, GuardError::BadAmount);
        }
        let key = DataKey::Policy(user.clone(), pool.clone());
        let policy = load_policy(&e, &user, &pool);
        let reading = read_pool(&e, &pool, &policy.asset);
        let reason = trip_reason(&policy, &reading);
        if reason == Reason::Calm {
            panic_with_error!(&e, GuardError::NotTripped);
        }

        let token = token::Client::new(&e, &policy.asset);
        let before = token.balance(&user);
        let requests = exit_requests(&e, &policy.asset, collateral, supply);
        let pool_client = pool::Client::new(&e, &pool);
        // from = spender = to = user: the pool can pay no one else.
        pool_client.submit(&user, &user, &user, &requests);
        let amount_out = token.balance(&user) - before;

        // The policy stays while the user still holds this asset in the pool,
        // so a ladder of smaller signed orders can each fire in turn. It goes
        // when the position is empty. A signed order still works only once:
        // Soroban records its nonce. (Soroban does not allow re-entry, so
        // updating storage after the pool call is safe.)
        let index = pool_client.get_reserve(&policy.asset).config.index;
        let left = pool_client.get_positions(&user);
        if left.collateral.get(index).unwrap_or(0) + left.supply.get(index).unwrap_or(0) == 0 {
            e.storage().persistent().remove(&key);
        }

        Exited {
            user,
            pool,
            asset: policy.asset,
            amount_out,
            reason,
            util_bps: reading.util_bps,
            q4w_bps: reading.q4w_bps,
            status: reading.status,
        }
        .publish(&e);
        amount_out
    }
}

/// The request list `exit` sends to the pool. Public so keepers and wallets
/// can build the identical sub-invocation to sign.
pub fn exit_requests(
    e: &Env,
    asset: &Address,
    collateral: i128,
    supply: i128,
) -> Vec<pool::Request> {
    let mut requests = Vec::new(e);
    if collateral > 0 {
        requests.push_back(pool::Request {
            address: asset.clone(),
            amount: collateral,
            request_type: REQUEST_WITHDRAW_COLLATERAL,
        });
    }
    if supply > 0 {
        requests.push_back(pool::Request {
            address: asset.clone(),
            amount: supply,
            request_type: REQUEST_WITHDRAW,
        });
    }
    requests
}

fn load_policy(e: &Env, user: &Address, pool: &Address) -> Policy {
    let key = DataKey::Policy(user.clone(), pool.clone());
    match e.storage().persistent().get::<_, Policy>(&key) {
        Some(p) => {
            e.storage()
                .persistent()
                .extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
            p
        }
        None => panic_with_error!(e, GuardError::NotArmed),
    }
}

fn read_pool(e: &Env, pool: &Address, asset: &Address) -> Reading {
    let pool_client = pool::Client::new(e, pool);
    let reserve = pool_client.get_reserve(asset);
    let config = pool_client.get_config();
    let bstop = backstop::Client::new(e, &backstop_id(e)).pool_data(pool);

    let supplied = reserve.data.b_supply * reserve.data.b_rate / SCALAR_12;
    let borrowed = reserve.data.d_supply * reserve.data.d_rate / SCALAR_12;
    Reading {
        util_bps: ratio_bps(borrowed, supplied),
        q4w_bps: clamp_bps(bstop.q4w_pct * BPS as i128 / SCALAR_7),
        status: config.status,
    }
}

fn backstop_id(e: &Env) -> Address {
    extend_instance(e);
    e.storage().instance().get(&DataKey::Backstop).unwrap()
}

fn pool_factory_id(e: &Env) -> Address {
    extend_instance(e);
    e.storage().instance().get(&DataKey::PoolFactory).unwrap()
}

fn extend_instance(e: &Env) {
    e.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn ratio_bps(num: i128, den: i128) -> u32 {
    if den <= 0 || num <= 0 {
        return 0;
    }
    clamp_bps(num * BPS as i128 / den)
}

fn clamp_bps(v: i128) -> u32 {
    if v <= 0 {
        0
    } else if v >= u32::MAX as i128 {
        u32::MAX
    } else {
        v as u32
    }
}

fn trip_reason(policy: &Policy, r: &Reading) -> Reason {
    if r.util_bps >= policy.max_util_bps {
        Reason::Utilization
    } else if r.q4w_bps >= policy.max_q4w_bps {
        Reason::BackstopQueue
    } else if policy.exit_on_ice && r.status >= STATUS_ON_ICE && r.status < STATUS_SETUP {
        Reason::PoolOnIce
    } else {
        Reason::Calm
    }
}
