//! Tests run against Blend's real v2 pool code (see contracts/earn-guard).
//! The signature tests use `mock_auths` with the exact trees each side signs,
//! so any changed term fails the same way it does on chain.

#![allow(clippy::zero_prefixed_literal, clippy::inconsistent_digit_grouping)]

extern crate std;
use std::boxed::Box;

use crate::{
    request, Buy, HandedOver, Handover, HandoverClient, HandoverError, Sell, BPS,
    REQUEST_SUPPLY_COLLATERAL, REQUEST_WITHDRAW, REQUEST_WITHDRAW_COLLATERAL,
};
use blend_contract_sdk::{
    pool,
    testutils::{default_reserve_config, BlendFixture},
};
use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short,
    testutils::{Address as _, BytesN as _, Events as _, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, Error, Event as _, IntoVal, String, Symbol,
};

/// Minimal SEP-40 price feed: Blend reads `decimals` and `lastprice`.
mod oracle {
    use super::*;

    #[contracttype]
    #[derive(Clone)]
    pub enum Asset {
        Stellar(Address),
        Other(Symbol),
    }

    #[contracttype]
    #[derive(Clone)]
    pub struct PriceData {
        pub price: i128,
        pub timestamp: u64,
    }

    #[contract]
    pub struct MockOracle;

    #[contractimpl]
    impl MockOracle {
        pub fn set_price(e: Env, asset: Address, price: i128) {
            e.storage().instance().set(&asset, &price);
        }
        pub fn decimals(_e: Env) -> u32 {
            7
        }
        pub fn resolution(_e: Env) -> u32 {
            300
        }
        pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
            match asset {
                Asset::Stellar(a) => {
                    e.storage()
                        .instance()
                        .get::<_, i128>(&a)
                        .map(|price| PriceData {
                            price,
                            timestamp: e.ledger().timestamp(),
                        })
                }
                Asset::Other(_) => None,
            }
        }
    }
}

const USDC: i128 = 1_0000000; // 7 decimals
const REQ_SUPPLY: u32 = 0;
const REQ_SUPPLY_COLLATERAL: u32 = 2;
const REQ_BORROW: u32 = 4;
const ALL: i128 = i64::MAX as i128;
const DAY: u64 = 86_400;
/// Blend v2 PoolError::InvalidUtilRate.
const BLEND_1207: u32 = 1207;

struct Setup<'a> {
    env: Env,
    pool: pool::Client<'a>,
    handover: HandoverClient<'a>,
    usdc: TokenClient<'a>,
    xlm: Address,
    /// 1,000 USDC as collateral, the way Varial Earn deposits.
    alice: Address,
    /// 99,000 USDC as plain supply.
    lender: Address,
    borrower: Address,
    /// 50,000 USDC in the wallet, nothing in the pool.
    buyer: Address,
}

fn req(address: &Address, amount: i128, request_type: u32) -> pool::Request {
    pool::Request {
        address: address.clone(),
        amount,
        request_type,
    }
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().with_mut(|l| {
        l.timestamp = 1_800_000_000;
        l.sequence_number = 100;
        l.min_persistent_entry_ttl = 500_000;
        l.min_temp_entry_ttl = 500_000;
        l.max_entry_ttl = 3_110_400;
    });
    env.mock_all_auths();

    let deployer = Address::generate(&env);
    let blnd = env
        .register_stellar_asset_contract_v2(deployer.clone())
        .address();
    let usdc_id = env
        .register_stellar_asset_contract_v2(deployer.clone())
        .address();
    let xlm = env
        .register_stellar_asset_contract_v2(deployer.clone())
        .address();
    let blend = BlendFixture::deploy(&env, &deployer, &blnd, &usdc_id);

    let oracle_id = env.register(oracle::MockOracle, ());
    let oracle = oracle::MockOracleClient::new(&env, &oracle_id);
    oracle.set_price(&usdc_id, &1_0000000);
    oracle.set_price(&xlm, &0_1000000);

    let pool_id = blend.pool_factory.deploy(
        &deployer,
        &String::from_str(&env, "earn"),
        &BytesN::<32>::random(&env),
        &oracle_id,
        &0_1000000,
        &4,
        &1_0000000,
    );
    let pool = pool::Client::new(&env, &pool_id);
    let mut usdc_cfg = default_reserve_config();
    usdc_cfg.util = 0_8000000;
    usdc_cfg.max_util = 0_9500000;
    pool.queue_set_reserve(&usdc_id, &usdc_cfg);
    pool.set_reserve(&usdc_id);
    let mut xlm_cfg = default_reserve_config();
    xlm_cfg.index = 1;
    pool.queue_set_reserve(&xlm, &xlm_cfg);
    pool.set_reserve(&xlm);

    blend.backstop.deposit(&deployer, &pool_id, &50_000_0000000);
    pool.set_status(&3);
    pool.update_status();

    let alice = Address::generate(&env);
    let lender = Address::generate(&env);
    let borrower = Address::generate(&env);
    let usdc_admin = StellarAssetClient::new(&env, &usdc_id);
    usdc_admin.mint(&alice, &(1_000 * USDC));
    usdc_admin.mint(&lender, &(99_000 * USDC));
    let buyer = Address::generate(&env);
    usdc_admin.mint(&buyer, &(50_000 * USDC));
    StellarAssetClient::new(&env, &xlm).mint(&borrower, &(10_000_000 * USDC));

    pool.submit(
        &alice,
        &alice,
        &alice,
        &vec![&env, req(&usdc_id, 1_000 * USDC, REQ_SUPPLY_COLLATERAL)],
    );
    pool.submit(
        &lender,
        &lender,
        &lender,
        &vec![&env, req(&usdc_id, 99_000 * USDC, REQ_SUPPLY)],
    );

    let handover_id = env.register(Handover, (blend.pool_factory.address.clone(),));
    let handover = HandoverClient::new(&env, &handover_id);
    Setup {
        usdc: TokenClient::new(&env, &usdc_id),
        env,
        pool,
        handover,
        xlm,
        alice,
        lender,
        borrower,
        buyer,
    }
}

impl Setup<'_> {
    fn sell(&self) -> Sell {
        Sell {
            seller: self.alice.clone(),
            amount: ALL,
            collateral: true,
            max_fee_bps: 200,
        }
    }

    fn buy(&self) -> Buy {
        Buy {
            buyer: self.buyer.clone(),
            lot: 1_100 * USDC,
            min_take: 500 * USDC,
            fee_bps: 100,
        }
    }

    fn borrow(&self, usdc: i128) {
        self.pool.submit(
            &self.borrower,
            &self.borrower,
            &self.borrower,
            &vec![
                &self.env,
                req(&self.xlm, 10_000_000 * USDC, REQ_SUPPLY_COLLATERAL),
                req(&self.usdc.address, usdc, REQ_BORROW),
            ],
        );
    }

    /// Borrowers take 94%, then the large lender takes the rest.
    fn empty(&self) {
        self.borrow(94_000 * USDC);
        let mut step = 5_000 * USDC;
        while step > 0 {
            let r = self.pool.try_submit(
                &self.lender,
                &self.lender,
                &self.lender,
                &vec![&self.env, req(&self.usdc.address, step, REQUEST_WITHDRAW)],
            );
            if r.is_err() {
                step /= 2;
            }
        }
    }

    fn plain_exit(&self) -> Result<(), Error> {
        self.pool
            .try_submit(
                &self.alice,
                &self.alice,
                &self.alice,
                &vec![
                    &self.env,
                    req(&self.usdc.address, ALL, REQUEST_WITHDRAW_COLLATERAL),
                ],
            )
            .map(|_| ())
            .map_err(|e| e.unwrap())
    }

    fn sub(
        &self,
        who: &Address,
        to: &Address,
        r: pool::Request,
    ) -> &'static [MockAuthInvoke<'static>] {
        let transfer: &'static [MockAuthInvoke<'static>] =
            if r.request_type == REQUEST_SUPPLY_COLLATERAL {
                Box::leak(Box::new([MockAuthInvoke {
                    contract: Box::leak(Box::new(self.usdc.address.clone())),
                    fn_name: "transfer",
                    args: (who.clone(), self.pool.address.clone(), r.amount).into_val(&self.env),
                    sub_invokes: &[],
                }]))
            } else {
                &[]
            };
        Box::leak(Box::new([MockAuthInvoke {
            contract: Box::leak(Box::new(self.pool.address.clone())),
            fn_name: "submit",
            args: (who.clone(), who.clone(), to.clone(), vec![&self.env, r]).into_val(&self.env),
            sub_invokes: transfer,
        }]))
    }

    /// Exactly what the seller signs.
    fn signed_sell(&self, s: &Sell) -> MockAuth<'static> {
        let t = if s.collateral {
            REQUEST_WITHDRAW_COLLATERAL
        } else {
            REQUEST_WITHDRAW
        };
        MockAuth {
            address: Box::leak(Box::new(s.seller.clone())),
            invoke: Box::leak(Box::new(MockAuthInvoke {
                contract: Box::leak(Box::new(self.handover.address.clone())),
                fn_name: "fill",
                args: (
                    symbol_short!("sell"),
                    self.pool.address.clone(),
                    self.usdc.address.clone(),
                    s.clone(),
                )
                    .into_val(&self.env),
                sub_invokes: self.sub(
                    &s.seller,
                    &self.handover.address,
                    request(&self.usdc.address, s.amount, t),
                ),
            })),
        }
    }

    /// Exactly what the buyer signs.
    fn signed_buy(&self, b: &Buy) -> MockAuth<'static> {
        MockAuth {
            address: Box::leak(Box::new(b.buyer.clone())),
            invoke: Box::leak(Box::new(MockAuthInvoke {
                contract: Box::leak(Box::new(self.handover.address.clone())),
                fn_name: "fill",
                args: (
                    symbol_short!("buy"),
                    self.pool.address.clone(),
                    self.usdc.address.clone(),
                    b.clone(),
                )
                    .into_val(&self.env),
                sub_invokes: self.sub(
                    &b.buyer,
                    &b.buyer,
                    request(&self.usdc.address, b.lot, REQUEST_SUPPLY_COLLATERAL),
                ),
            })),
        }
    }

    /// Submit `sent` terms carrying signatures for `signed` terms.
    fn fill_signed(&self, signed: (&Sell, &Buy), sent: (&Sell, &Buy)) -> Result<i128, Error> {
        match self
            .handover
            .mock_auths(&[self.signed_sell(signed.0), self.signed_buy(signed.1)])
            .try_fill(&self.pool.address, &self.usdc.address, sent.0, sent.1)
        {
            Ok(v) => Ok(v.unwrap()),
            Err(Ok(e)) => Err(e),
            Err(Err(e)) => panic!("invoke error {e:?}"),
        }
    }

    fn fill(&self, s: &Sell, b: &Buy) -> Result<i128, Error> {
        self.fill_signed((s, b), (s, b))
    }

    /// Everything that must not move when a fill is refused.
    fn state(&self) -> std::vec::Vec<i128> {
        let mut v = std::vec::Vec::new();
        for who in [
            &self.alice,
            &self.buyer,
            &self.lender,
            &self.handover.address,
        ] {
            let p = self.pool.get_positions(who);
            v.push(self.usdc.balance(who));
            v.push(p.collateral.get(0).unwrap_or(0));
            v.push(p.supply.get(0).unwrap_or(0));
        }
        v
    }

    fn value(&self, shares: i128) -> i128 {
        shares * self.pool.get_reserve(&self.usdc.address).data.b_rate / 1_000_000_000_000
    }

    fn collateral(&self, who: &Address) -> i128 {
        self.pool.get_positions(who).collateral.get(0).unwrap_or(0)
    }
}

/// What a missing signature looks like from outside the call. On chain the
/// same failure reads `Error(Auth, InvalidAction)`.
fn unsigned() -> Error {
    Error::from_type_and_code(
        soroban_sdk::xdr::ScErrorType::Context,
        soroban_sdk::xdr::ScErrorCode::InvalidAction,
    )
}

fn err(e: HandoverError) -> Error {
    e.into()
}

#[test]
fn a_buyer_gets_a_stuck_depositor_out() {
    let s = setup();
    s.empty();
    assert_eq!(s.plain_exit(), Err(Error::from_contract_error(BLEND_1207)));
    let position = s.value(s.collateral(&s.alice));
    let buyer_before = s.usdc.balance(&s.buyer);

    let paid = s.fill(&s.sell(), &s.buy()).unwrap();
    let event = s.env.events().all().filter_by_contract(&s.handover.address);
    let fee = position / 100;
    assert_eq!(
        event,
        std::vec![HandedOver {
            seller: s.alice.clone(),
            buyer: s.buyer.clone(),
            pool: s.pool.address.clone(),
            asset: s.usdc.address.clone(),
            paid,
            fee,
            lot: 1_100 * USDC,
        }
        .to_xdr(&s.env, &s.handover.address)]
    );
    assert_eq!(paid, position - fee);
    assert_eq!(s.usdc.balance(&s.alice), paid);
    assert_eq!(s.collateral(&s.alice), 0);
    assert_eq!(s.usdc.balance(&s.buyer), buyer_before - 1_100 * USDC + fee);
    // Shares round down, so the deposit is worth the lot less at most 2 stroops.
    let bought = s.value(s.collateral(&s.buyer));
    assert!(
        (1_100 * USDC - 2..=1_100 * USDC).contains(&bought),
        "{bought}"
    );
    assert_eq!(s.usdc.balance(&s.handover.address), 0, "nothing stays here");
}

#[test]
fn no_fee_is_taken_while_blend_still_pays() {
    let s = setup();
    s.borrow(94_000 * USDC); // 6,000 free, Alice holds 1,000
    let before = s.state();
    assert!(!s
        .handover
        .is_stuck(&s.pool.address, &s.usdc.address, &s.alice, &ALL, &true));
    assert_eq!(
        s.fill(&s.sell(), &s.buy()),
        Err(err(HandoverError::NotStuck))
    );
    assert_eq!(s.state(), before);
    s.env.mock_all_auths();
    assert_eq!(s.plain_exit(), Ok(()));
}

#[test]
fn stuck_agrees_with_blend_around_the_edge() {
    // Leave between 0 and 2,000 USDC free. Whenever Blend refuses, `is_stuck`
    // must say so; it may also say so within Blend's own rounding (0.0095
    // USDC on this reserve) of the edge.
    let mut seen = 0;
    for free in [
        1,
        999 * USDC,
        1_000 * USDC,
        1_000 * USDC + 1,
        1_000 * USDC + USDC / 50,
    ] {
        let s = setup();
        s.borrow(94_000 * USDC);
        let leave = 6_000 * USDC - free;
        let r = s.pool.try_submit(
            &s.lender,
            &s.lender,
            &s.lender,
            &vec![&s.env, req(&s.usdc.address, leave, REQUEST_WITHDRAW)],
        );
        if r.is_err() {
            continue; // Blend does not let the pool get this empty in one step
        }
        seen += 1;
        let says = s
            .handover
            .is_stuck(&s.pool.address, &s.usdc.address, &s.alice, &ALL, &true);
        let refused = s.plain_exit().is_err();
        if refused {
            assert!(says, "free {free}: Blend refuses but is_stuck says no");
        }
        if free >= 1_000 * USDC + USDC / 50 {
            assert!(!refused && !says, "free {free}: should be calm");
        }
        if free <= 999 * USDC {
            assert!(refused, "free {free}: Blend should refuse");
        }
    }
    assert!(seen >= 4, "the cases must reach Blend");
}

#[test]
fn a_lot_that_is_too_small_changes_nothing() {
    let s = setup();
    s.empty();
    let before = s.state();
    let b = Buy {
        lot: 900 * USDC,
        ..s.buy()
    };
    assert_eq!(
        s.fill(&s.sell(), &b),
        Err(Error::from_contract_error(BLEND_1207))
    );
    assert_eq!(s.state(), before);
}

#[test]
fn the_seller_never_pays_more_than_they_signed() {
    let s = setup();
    s.empty();
    let before = s.state();
    let b = Buy {
        fee_bps: 201,
        ..s.buy()
    };
    assert_eq!(s.fill(&s.sell(), &b), Err(err(HandoverError::FeeTooHigh)));
    assert_eq!(s.state(), before);
    // The buyer's own quote is charged, not the seller's maximum.
    let position = s.value(s.collateral(&s.alice));
    let b = Buy {
        fee_bps: 200,
        ..s.buy()
    };
    assert_eq!(s.fill(&s.sell(), &b), Ok(position - position * 200 / BPS));
}

#[test]
fn a_tiny_seller_cannot_lock_a_buyers_whole_lot() {
    let s = setup();
    s.empty();
    let before = s.state();
    let dust = Sell {
        amount: USDC,
        ..s.sell()
    };
    assert_eq!(s.fill(&dust, &s.buy()), Err(err(HandoverError::TooSmall)));
    assert_eq!(s.state(), before);
}

#[test]
fn bad_terms_are_refused() {
    let s = setup();
    s.empty();
    let before = s.state();
    let (sell, buy) = (s.sell(), s.buy());
    for (a, b) in [
        (
            Sell {
                amount: 0,
                ..sell.clone()
            },
            buy.clone(),
        ),
        (
            Sell {
                amount: -1,
                ..sell.clone()
            },
            buy.clone(),
        ),
        (
            Sell {
                max_fee_bps: 10_000,
                ..sell.clone()
            },
            buy.clone(),
        ),
        (
            sell.clone(),
            Buy {
                lot: 0,
                ..buy.clone()
            },
        ),
        (
            sell.clone(),
            Buy {
                min_take: -1,
                ..buy.clone()
            },
        ),
    ] {
        assert_eq!(s.fill(&a, &b), Err(err(HandoverError::BadTerms)));
    }
    s.env.mock_all_auths();
    let own = Buy {
        buyer: s.alice.clone(),
        ..buy
    };
    let r = s
        .handover
        .try_fill(&s.pool.address, &s.usdc.address, &sell, &own);
    assert_eq!(r.unwrap_err().unwrap(), err(HandoverError::BadTerms));
    assert_eq!(s.state(), before);
}

#[test]
fn no_signed_term_can_be_changed() {
    let s = setup();
    s.empty();
    let before = s.state();
    let (sell, buy) = (s.sell(), s.buy());
    let thief = Address::generate(&s.env);
    for (a, b) in [
        (
            Sell {
                amount: 900 * USDC,
                ..sell.clone()
            },
            buy.clone(),
        ),
        (
            Sell {
                collateral: false,
                ..sell.clone()
            },
            buy.clone(),
        ),
        (
            Sell {
                max_fee_bps: 9_000,
                ..sell.clone()
            },
            buy.clone(),
        ),
        (
            Sell {
                seller: s.lender.clone(),
                ..sell.clone()
            },
            buy.clone(),
        ),
        (
            sell.clone(),
            Buy {
                lot: 1_200 * USDC,
                ..buy.clone()
            },
        ),
        (
            sell.clone(),
            Buy {
                min_take: 0,
                ..buy.clone()
            },
        ),
        (
            sell.clone(),
            Buy {
                fee_bps: 0,
                ..buy.clone()
            },
        ),
        (
            sell.clone(),
            Buy {
                buyer: thief,
                ..buy.clone()
            },
        ),
    ] {
        let r = s.fill_signed((&sell, &buy), (&a, &b));
        assert_eq!(r, Err(unsigned()), "{a:?} {b:?}");
        assert_eq!(s.state(), before);
    }
    assert!(
        s.fill(&sell, &buy).is_ok(),
        "the unchanged pair still works"
    );
}

#[test]
fn a_signature_is_useless_outside_fill() {
    let s = setup();
    s.empty();
    let before = s.state();
    let auths = [s.signed_sell(&s.sell()), s.signed_buy(&s.buy())];
    let thief = Address::generate(&s.env);
    for (who, to, r) in [
        // Send Alice's cash to the contract directly, or to a thief.
        (
            &s.alice,
            &s.handover.address,
            req(&s.usdc.address, ALL, REQUEST_WITHDRAW_COLLATERAL),
        ),
        (
            &s.alice,
            &thief,
            req(&s.usdc.address, ALL, REQUEST_WITHDRAW_COLLATERAL),
        ),
        // Make the buyer deposit without a seller.
        (
            &s.buyer,
            &s.buyer,
            req(&s.usdc.address, 1_100 * USDC, REQ_SUPPLY_COLLATERAL),
        ),
    ] {
        assert!(s
            .pool
            .mock_auths(&auths)
            .try_submit(who, who, to, &vec![&s.env, r])
            .is_err());
    }
    let r = s
        .usdc
        .mock_auths(&auths)
        .try_transfer(&s.buyer, &thief, &USDC);
    assert!(r.is_err());
    assert_eq!(s.state(), before);
}

#[test]
fn only_pools_from_the_factory() {
    let s = setup();
    s.empty();
    let r = s
        .handover
        .try_fill(&s.xlm, &s.usdc.address, &s.sell(), &s.buy());
    assert_eq!(r.unwrap_err().unwrap(), err(HandoverError::UnknownPool));
}

#[test]
fn part_of_a_deposit_and_the_supply_bucket_work() {
    let s = setup();
    s.empty();
    // Half of Alice's collateral.
    let half = Sell {
        amount: 500 * USDC,
        ..s.sell()
    };
    let paid = s
        .fill(
            &half,
            &Buy {
                lot: 600 * USDC,
                ..s.buy()
            },
        )
        .unwrap();
    assert_eq!(paid, 495 * USDC);
    assert!(s.collateral(&s.alice) > 0);
    // The large lender uses plain supply.
    let l = Sell {
        seller: s.lender.clone(),
        amount: 5_000 * USDC,
        collateral: false,
        max_fee_bps: 100,
    };
    let before = s.usdc.balance(&s.lender);
    s.fill(
        &l,
        &Buy {
            lot: 5_100 * USDC,
            ..s.buy()
        },
    )
    .unwrap();
    assert_eq!(s.usdc.balance(&s.lender) - before, 4_950 * USDC);
}

#[test]
fn interest_on_an_empty_pool_raises_the_cash_needed() {
    let s = setup();
    s.empty();
    s.env.ledger().with_mut(|l| l.timestamp += 30 * DAY);
    let r = s.pool.get_reserve(&s.usdc.address);
    let owed = r.data.d_supply * r.data.d_rate / 1_000_000_000_000;
    let gap = owed - s.value(r.data.b_supply);
    assert!(gap > 0, "borrowers owe more than all deposits");
    let position = s.value(s.collateral(&s.alice));
    let small = Buy {
        lot: position + gap / 2,
        ..s.buy()
    };
    assert_eq!(
        s.fill(&s.sell(), &small),
        Err(Error::from_contract_error(BLEND_1207))
    );
    let enough = Buy {
        lot: position + gap + USDC,
        ..s.buy()
    };
    assert!(s.fill(&s.sell(), &enough).is_ok());
}

#[test]
fn money_is_conserved_for_every_fee_and_size() {
    for (amount, fee_bps) in [
        (1, 1),
        (1, 199),
        (9_999, 1),
        (USDC, 0),
        (7 * USDC + 3, 137),
        (999 * USDC, 200),
        (ALL, 33),
    ] {
        let s = setup();
        s.empty();
        let held = |s: &Setup| {
            s.usdc.balance(&s.alice) + s.usdc.balance(&s.buyer) + s.usdc.balance(&s.pool.address)
        };
        let total = held(&s);
        let b = Buy {
            min_take: 0,
            fee_bps,
            ..s.buy()
        };
        let paid = s.fill(&Sell { amount, ..s.sell() }, &b).unwrap();
        assert_eq!(held(&s), total);
        assert_eq!(s.usdc.balance(&s.handover.address), 0);
        assert_eq!(s.usdc.balance(&s.alice), paid);
        let out = paid + (s.usdc.balance(&s.buyer) - (50_000 - 1_100) * USDC);
        assert!(
            paid * BPS >= out * (BPS - fee_bps as i128),
            "fee rounds in the seller's favour"
        );
    }
}

/// Coins someone sent to the contract by mistake go to neither side.
#[test]
fn stray_coins_in_the_contract_are_not_paid_out() {
    let s = setup();
    s.empty();
    let stray = 5 * USDC;
    StellarAssetClient::new(&s.env, &s.usdc.address).mint(&s.handover.address, &stray);
    let before = s.usdc.balance(&s.alice);
    let paid = s.fill(&s.sell(), &s.buy()).unwrap();
    assert!(paid <= 1_000 * USDC, "paid {paid}");
    assert_eq!(s.usdc.balance(&s.alice), before + paid);
    assert_eq!(s.usdc.balance(&s.handover.address), stray);
}
