//! Tests run against Blend's real v2 contracts: `blend-contract-sdk` 2.25.0
//! ships `pool.wasm` with sha256 a41fc53d…350e, the same bytes as the mainnet
//! Fixed v2.1 pool that Varial Earn deposits into.

#![allow(clippy::zero_prefixed_literal, clippy::inconsistent_digit_grouping)]

extern crate std;
use std::boxed::Box;

use crate::{
    exit_requests, DataKey, EarnGuard, EarnGuardClient, Exited, GuardError, Policy, Reason, BPS,
    REQUEST_WITHDRAW, REQUEST_WITHDRAW_COLLATERAL, WITHDRAW_ALL,
};
use blend_contract_sdk::{
    pool,
    testutils::{default_reserve_config, BlendFixture},
};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{
        storage::{Instance as _, Persistent as _},
        Address as _, BytesN as _, Events as _, Ledger, MockAuth, MockAuthInvoke,
    },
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
/// Blend v2 PoolError::InvalidUtilRate. Varial names it
/// BLEND_ERROR_INVALID_UTIL_RATE.
const BLEND_INVALID_UTIL_RATE: u32 = 1207;

struct Setup<'a> {
    env: Env,
    blend: BlendFixture<'a>,
    pool: pool::Client<'a>,
    guard: EarnGuardClient<'a>,
    usdc: TokenClient<'a>,
    xlm: Address,
    deployer: Address,
    /// Varial-style Earn depositor: 1,000 USDC as SupplyCollateral.
    alice: Address,
    /// Large plain lender: 99,000 USDC as Supply.
    lender: Address,
    borrower: Address,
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

    let guard_id = env.register(
        EarnGuard,
        (
            blend.backstop.address.clone(),
            blend.pool_factory.address.clone(),
        ),
    );
    let guard = EarnGuardClient::new(&env, &guard_id);

    Setup {
        usdc: TokenClient::new(&env, &usdc_id),
        env,
        blend,
        pool,
        guard,
        xlm,
        deployer,
        alice,
        lender,
        borrower,
    }
}

impl<'a> Setup<'a> {
    fn policy(&self) -> Policy {
        Policy {
            asset: self.usdc.address.clone(),
            max_util_bps: 9_000,
            max_q4w_bps: 3_000,
            exit_on_ice: true,
        }
    }

    fn arm_alice(&self) {
        self.guard
            .arm(&self.alice, &self.pool.address, &self.policy());
    }

    /// Borrow `usdc` against plenty of XLM collateral.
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

    /// Exactly what the depositor signs ahead of time: `exit(user, pool,
    /// collateral, supply)` with one sub-call, `pool.submit(user, user, user,
    /// requests)`.
    fn signed_exit(&self, user: &Address, collateral: i128, supply: i128) -> MockAuth<'static> {
        let args =
            (user.clone(), self.pool.address.clone(), collateral, supply).into_val(&self.env);
        let sub_args = (
            user.clone(),
            user.clone(),
            user.clone(),
            exit_requests(&self.env, &self.usdc.address, collateral, supply),
        )
            .into_val(&self.env);
        let sub: &'static [MockAuthInvoke<'static>] = Box::leak(Box::new([MockAuthInvoke {
            contract: Box::leak(Box::new(self.pool.address.clone())),
            fn_name: "submit",
            args: sub_args,
            sub_invokes: &[],
        }]));
        MockAuth {
            address: Box::leak(Box::new(user.clone())),
            invoke: Box::leak(Box::new(MockAuthInvoke {
                contract: Box::leak(Box::new(self.guard.address.clone())),
                fn_name: "exit",
                args,
                sub_invokes: sub,
            })),
        }
    }

    /// Alice is a Varial-style depositor: everything sits in collateral.
    fn alice_exit(&self, collateral: i128) -> Result<i128, Error> {
        match self
            .guard
            .mock_auths(&[self.signed_exit(&self.alice, collateral, 0)])
            .try_exit(&self.alice, &self.pool.address, &collateral, &0)
        {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(c)) => Err(c),
            Err(Ok(e)) => Err(e),
            Err(Err(inv)) => panic!("invoke error {:?}", inv),
        }
    }

    fn alice_collateral(&self) -> i128 {
        self.pool
            .get_positions(&self.alice)
            .collateral
            .get(0)
            .unwrap_or(0)
    }
}

fn contract_err(code: u32) -> Error {
    Error::from_contract_error(code)
}

fn guard_err(e: GuardError) -> Error {
    e.into()
}

#[test]
fn reads_match_pool_state() {
    let s = setup();
    let r = s.guard.read(&s.pool.address, &s.usdc.address);
    assert_eq!(r.util_bps, 0);
    assert_eq!(r.q4w_bps, 0);
    assert!(r.status <= 1, "pool active");

    s.borrow(80_000 * USDC);
    let r = s.guard.read(&s.pool.address, &s.usdc.address);
    assert_eq!(r.util_bps, 8_000);
}

#[test]
fn calm_pool_refuses_exit() {
    let s = setup();
    s.arm_alice();
    s.borrow(85_000 * USDC); // 85% < 90% threshold
    assert_eq!(s.guard.check(&s.alice, &s.pool.address), Reason::Calm);

    assert_eq!(
        s.alice_exit(WITHDRAW_ALL),
        Err(guard_err(GuardError::NotTripped))
    );
    assert_eq!(s.usdc.balance(&s.alice), 0);
    assert_eq!(s.alice_collateral(), 1_000 * USDC);
}

#[test]
fn exits_to_user_when_utilization_trips() {
    let s = setup();
    s.arm_alice();
    s.borrow(92_000 * USDC);
    assert_eq!(
        s.guard.check(&s.alice, &s.pool.address),
        Reason::Utilization
    );

    // A keeper submits Alice's pre-signed entry. Only that exact tree is
    // authorized: no mock_all_auths here.
    let out = s.alice_exit(WITHDRAW_ALL).unwrap();

    assert!(
        out >= 1_000 * USDC,
        "full position, with any accrued interest"
    );
    assert_eq!(s.usdc.balance(&s.alice), out);
    assert_eq!(s.alice_collateral(), 0);
    assert_eq!(s.guard.policy(&s.alice, &s.pool.address), None, "one-shot");

    // The same signed entry cannot fire twice.
    s.guard.arm(&s.alice, &s.pool.address, &s.policy());
    assert!(s.alice_exit(WITHDRAW_ALL).is_err());
}

#[test]
fn exit_emits_reason_and_reading() {
    let s = setup();
    s.arm_alice();
    s.borrow(92_000 * USDC);
    let r = s.guard.read(&s.pool.address, &s.usdc.address);
    let out = s.alice_exit(WITHDRAW_ALL).unwrap();
    let expected = Exited {
        user: s.alice.clone(),
        pool: s.pool.address.clone(),
        asset: s.usdc.address.clone(),
        amount_out: out,
        reason: Reason::Utilization,
        util_bps: r.util_bps,
        q4w_bps: r.q4w_bps,
        status: r.status,
    };
    assert_eq!(
        s.env.events().all().filter_by_contract(&s.guard.address),
        [expected.to_xdr(&s.env, &s.guard.address)]
    );
}

#[test]
fn exit_needs_the_users_signature() {
    let s = setup();
    s.arm_alice();
    s.borrow(92_000 * USDC);
    s.env.set_auths(&[]);
    let res = s
        .guard
        .try_exit(&s.alice, &s.pool.address, &WITHDRAW_ALL, &0);
    assert!(res.is_err());
    assert_eq!(s.alice_collateral(), 1_000 * USDC);
}

#[test]
fn signed_entry_cannot_be_resized_or_reused_for_someone_else() {
    let s = setup();
    s.arm_alice();
    s.guard.arm(&s.lender, &s.pool.address, &s.policy());
    s.borrow(92_000 * USDC);

    // Alice signed (WITHDRAW_ALL, 0); a keeper cannot change the amounts.
    let res = s
        .guard
        .mock_auths(&[s.signed_exit(&s.alice, WITHDRAW_ALL, 0)])
        .try_exit(&s.alice, &s.pool.address, &(500 * USDC), &0);
    assert!(res.is_err());

    // Nor point Alice's signature at another depositor.
    let res = s
        .guard
        .mock_auths(&[s.signed_exit(&s.alice, WITHDRAW_ALL, 0)])
        .try_exit(&s.lender, &s.pool.address, &WITHDRAW_ALL, &0);
    assert!(res.is_err());
    assert_eq!(s.alice_collateral(), 1_000 * USDC);
}

#[test]
fn exits_when_backstop_queue_trips() {
    let s = setup();
    s.arm_alice();
    // 40% of the pool's backstop shares queued for withdrawal (> 30%).
    s.blend
        .backstop
        .queue_withdrawal(&s.deployer, &s.pool.address, &20_000_0000000);
    let r = s.guard.read(&s.pool.address, &s.usdc.address);
    assert!(r.q4w_bps >= 3_000, "q4w {}", r.q4w_bps);
    assert_eq!(
        s.guard.check(&s.alice, &s.pool.address),
        Reason::BackstopQueue
    );
    assert_eq!(s.alice_exit(WITHDRAW_ALL), Ok(1_000 * USDC));
}

#[test]
fn exits_when_pool_goes_on_ice() {
    let s = setup();
    s.arm_alice();
    s.pool.set_status(&2); // admin on-ice
    assert_eq!(s.guard.check(&s.alice, &s.pool.address), Reason::PoolOnIce);
    assert_eq!(s.alice_exit(WITHDRAW_ALL), Ok(1_000 * USDC));
}

#[test]
fn ice_trigger_is_optional() {
    let s = setup();
    let mut p = s.policy();
    p.exit_on_ice = false;
    s.guard.arm(&s.alice, &s.pool.address, &p);
    s.pool.set_status(&2);
    assert_eq!(s.guard.check(&s.alice, &s.pool.address), Reason::Calm);
}

#[test]
fn disarm_voids_a_signed_entry() {
    let s = setup();
    s.arm_alice();
    s.guard.disarm(&s.alice, &s.pool.address);
    s.borrow(92_000 * USDC);
    assert_eq!(
        s.alice_exit(WITHDRAW_ALL),
        Err(guard_err(GuardError::NotArmed))
    );
}

#[test]
fn rejects_pools_outside_the_deployment_and_bad_thresholds() {
    let s = setup();
    let stranger = Address::generate(&s.env);
    let res = s.guard.try_arm(&s.alice, &stranger, &s.policy());
    assert_eq!(
        res.err().unwrap().unwrap(),
        guard_err(GuardError::UnknownPool)
    );

    for (util, q4w) in [(0, 3_000), (BPS, 3_000), (9_000, 0), (9_000, BPS + 1)] {
        let mut p = s.policy();
        p.max_util_bps = util;
        p.max_q4w_bps = q4w;
        let res = s.guard.try_arm(&s.alice, &s.pool.address, &p);
        assert_eq!(
            res.err().unwrap().unwrap(),
            guard_err(GuardError::BadThreshold)
        );
    }
}

/// The failure the guard exists for. With borrowing at Blend's 95% cap and a
/// large lender leaving first, an unguarded depositor's withdrawal is refused
/// (InvalidUtilRate, 1207) because it would take utilization past 100%.
/// A guarded twin left at 90%, before the queue formed.
#[test]
fn unguarded_depositor_is_trapped_guarded_twin_is_out() {
    // Unguarded.
    let s = setup();
    s.borrow(95_000 * USDC);
    s.pool.submit(
        &s.lender,
        &s.lender,
        &s.lender,
        &vec![&s.env, req(&s.usdc.address, 4_500 * USDC, REQUEST_WITHDRAW)],
    );
    let r = s.guard.read(&s.pool.address, &s.usdc.address);
    assert!(r.util_bps > 9_900, "util {}", r.util_bps);
    let res = s.pool.try_submit(
        &s.alice,
        &s.alice,
        &s.alice,
        &vec![
            &s.env,
            req(&s.usdc.address, WITHDRAW_ALL, REQUEST_WITHDRAW_COLLATERAL),
        ],
    );
    assert_eq!(
        res.err().unwrap().unwrap(),
        contract_err(BLEND_INVALID_UTIL_RATE)
    );
    assert_eq!(s.usdc.balance(&s.alice), 0, "trapped");

    // Guarded twin: same pool, but the guard fires at 90%.
    let g = setup();
    g.arm_alice();
    g.borrow(92_000 * USDC);
    assert_eq!(g.alice_exit(WITHDRAW_ALL), Ok(1_000 * USDC), "out in full");
}

/// When free liquidity is already short, a full exit is refused by Blend,
/// the transaction reverts and the policy stays armed. A smaller signed
/// tranche still gets part of the money out.
/// Stated limit, not a defence: whoever holds enough of the pool can cross a
/// depositor's line on purpose and then undo it. The depositor is sent home
/// early; nobody else is paid.
#[test]
fn a_large_lender_can_cross_the_line_on_purpose_but_gains_nothing() {
    let s = setup();
    s.arm_alice();
    s.borrow(80_000 * USDC);
    assert_eq!(s.guard.check(&s.alice, &s.pool.address), Reason::Calm);

    let move_lender = |request_type: u32| {
        s.pool.submit(
            &s.lender,
            &s.lender,
            &s.lender,
            &vec![&s.env, req(&s.usdc.address, 12_000 * USDC, request_type)],
        );
    };
    move_lender(REQUEST_WITHDRAW); // 80,000 of 88,000 is lent out: 90.9%
    let out = s.alice_exit(WITHDRAW_ALL).unwrap();
    move_lender(REQ_SUPPLY);

    assert_eq!(out, 1_000 * USDC);
    assert_eq!(s.usdc.balance(&s.alice), 1_000 * USDC);
    assert_eq!(s.usdc.balance(&s.lender), 0, "nothing gained");
    let r = s.guard.read(&s.pool.address, &s.usdc.address);
    assert!(r.util_bps < 9_000, "calm again: {}", r.util_bps);
}

#[test]
fn smaller_tranche_still_exits_when_liquidity_is_short() {
    let s = setup();
    s.arm_alice();
    s.borrow(95_000 * USDC);
    s.pool.submit(
        &s.lender,
        &s.lender,
        &s.lender,
        &vec![&s.env, req(&s.usdc.address, 4_200 * USDC, REQUEST_WITHDRAW)],
    );

    assert_eq!(
        s.alice_exit(WITHDRAW_ALL),
        Err(contract_err(BLEND_INVALID_UTIL_RATE))
    );
    assert!(
        s.guard.policy(&s.alice, &s.pool.address).is_some(),
        "still armed"
    );

    let tranche = 400 * USDC;
    assert_eq!(s.alice_exit(tranche), Ok(tranche));
    assert_eq!(s.alice_collateral(), 600 * USDC);
    assert!(
        s.guard.policy(&s.alice, &s.pool.address).is_some(),
        "still armed while money is left in the pool"
    );
}

/// A ladder: several signed orders, each for part of the position. Each one
/// fires while the pool is tripped; the policy goes with the last of the money.
#[test]
fn ladder_of_orders_fires_in_turn_and_disarms_when_empty() {
    let s = setup();
    s.arm_alice();
    s.borrow(91_000 * USDC);

    assert_eq!(s.alice_exit(250 * USDC), Ok(250 * USDC));
    assert_eq!(s.alice_exit(250 * USDC), Ok(250 * USDC));
    assert!(s.guard.policy(&s.alice, &s.pool.address).is_some());
    assert_eq!(s.alice_collateral(), 500 * USDC);

    assert_eq!(s.alice_exit(WITHDRAW_ALL), Ok(500 * USDC));
    assert_eq!(s.alice_collateral(), 0);
    assert_eq!(
        s.guard.policy(&s.alice, &s.pool.address),
        None,
        "disarmed when empty"
    );
    assert_eq!(
        s.alice_exit(250 * USDC),
        Err(guard_err(GuardError::NotArmed))
    );
}

#[test]
fn bad_amounts_rejected() {
    let s = setup();
    s.arm_alice();
    s.borrow(92_000 * USDC);
    for (c, p) in [(0, 0), (-1, 0), (0, -1)] {
        let res = s
            .guard
            .mock_auths(&[s.signed_exit(&s.alice, c, p)])
            .try_exit(&s.alice, &s.pool.address, &c, &p);
        assert_eq!(
            res.err().unwrap().unwrap(),
            guard_err(GuardError::BadAmount)
        );
    }
}

#[test]
fn plain_supply_bucket_is_withdrawn_too() {
    let s = setup();
    s.guard.arm(&s.lender, &s.pool.address, &s.policy());
    s.borrow(92_000 * USDC);
    let out = s
        .guard
        .mock_auths(&[s.signed_exit(&s.lender, 0, 3_000 * USDC)])
        .exit(&s.lender, &s.pool.address, &0, &(3_000 * USDC));
    assert_eq!(out, 3_000 * USDC);
}

#[test]
fn both_buckets_in_one_exit() {
    let s = setup();
    // Alice also has plain supply.
    StellarAssetClient::new(&s.env, &s.usdc.address).mint(&s.alice, &(500 * USDC));
    s.pool.submit(
        &s.alice,
        &s.alice,
        &s.alice,
        &vec![&s.env, req(&s.usdc.address, 500 * USDC, REQ_SUPPLY)],
    );
    s.arm_alice();
    s.pool.set_status(&2);
    let out = s
        .guard
        .mock_auths(&[s.signed_exit(&s.alice, WITHDRAW_ALL, WITHDRAW_ALL)])
        .exit(&s.alice, &s.pool.address, &WITHDRAW_ALL, &WITHDRAW_ALL);
    assert_eq!(out, 1_500 * USDC);
}

/// Every combination of thresholds, readings and pool statuses around the
/// edges, against the rule as the README states it: utilization at or above
/// the line wins, then the backstop queue at or above its line, then on ice
/// or frozen (status 2 to 5) if the user asked for it; otherwise calm.
#[test]
fn trip_rule_at_every_edge() {
    let e = Env::default();
    let asset = Address::generate(&e);
    let around = |x: u32| {
        [
            0,
            x.saturating_sub(1),
            x,
            x.saturating_add(1),
            BPS,
            BPS + 1,
            u32::MAX,
        ]
    };
    let mut cases = 0u32;
    for max_util in [1, 5_000, 8_999, 9_000, 9_001, BPS - 1] {
        for max_q4w in [1, 3_000, BPS] {
            for exit_on_ice in [false, true] {
                let policy = Policy {
                    asset: asset.clone(),
                    max_util_bps: max_util,
                    max_q4w_bps: max_q4w,
                    exit_on_ice,
                };
                for util_bps in around(max_util) {
                    for q4w_bps in around(max_q4w) {
                        for status in 0..=7u32 {
                            let want = if util_bps >= max_util {
                                Reason::Utilization
                            } else if q4w_bps >= max_q4w {
                                Reason::BackstopQueue
                            } else if exit_on_ice && (2..=5).contains(&status) {
                                Reason::PoolOnIce
                            } else {
                                Reason::Calm
                            };
                            let got = crate::trip_reason(
                                &policy,
                                &crate::Reading {
                                    util_bps,
                                    q4w_bps,
                                    status,
                                },
                            );
                            assert_eq!(got, want, "util {util_bps}/{max_util} q4w {q4w_bps}/{max_q4w} status {status} ice {exit_on_ice}");
                            cases += 1;
                        }
                    }
                }
            }
        }
    }
    assert_eq!(cases, 6 * 3 * 2 * 7 * 7 * 8);
}

/// Utilization in bps rounds down, never reads a missing or empty reserve as
/// tripped, and saturates instead of wrapping.
#[test]
fn utilization_ratio_edges() {
    for (num, den, want) in [
        (0, 0, 0),
        (5, 0, 0),
        (0, 5, 0),
        (-5, 10, 0),
        (5, -10, 0),
        (1, 3, 3_333),
        (2, 3, 6_666),
        (8_999_999, 10_000_000, 8_999),
        (9, 10, 9_000),
        (10, 10, BPS),
        (11, 10, 11_000),
        (i128::MAX / BPS as i128, 1, u32::MAX),
    ] {
        assert_eq!(crate::ratio_bps(num, den), want, "{num}/{den}");
    }
}

// The tests below were added after mutation testing (docs/security-reviews.md):
// each one notices a change to the contract that no earlier test did.

#[test]
fn arming_keeps_the_policy_and_the_guard_alive_for_120_days() {
    let s = setup();
    s.arm_alice();
    let key = DataKey::Policy(s.alice.clone(), s.pool.address.clone());
    s.env.as_contract(&s.guard.address, || {
        assert_eq!(s.env.storage().persistent().get_ttl(&key), 120 * 17_280);
        assert_eq!(s.env.storage().instance().get_ttl(), 120 * 17_280);
    });
}

#[test]
fn backstop_trigger_can_be_switched_off() {
    let s = setup();
    let mut p = s.policy();
    p.max_q4w_bps = BPS;
    s.guard.arm(&s.alice, &s.pool.address, &p);
    assert_eq!(s.guard.policy(&s.alice, &s.pool.address), Some(p));
}

#[test]
fn policy_stays_while_both_buckets_hold_the_same_amount() {
    let s = setup();
    StellarAssetClient::new(&s.env, &s.usdc.address).mint(&s.alice, &(1_000 * USDC));
    s.pool.submit(
        &s.alice,
        &s.alice,
        &s.alice,
        &vec![&s.env, req(&s.usdc.address, 1_000 * USDC, REQ_SUPPLY)],
    );
    s.arm_alice();
    s.pool.set_status(&2);
    let part = 250 * USDC;
    let out = s
        .guard
        .mock_auths(&[s.signed_exit(&s.alice, part, part)])
        .exit(&s.alice, &s.pool.address, &part, &part);
    assert_eq!(out, 2 * part);
    let left = s.pool.get_positions(&s.alice);
    assert_eq!(left.collateral.get(0), left.supply.get(0));
    assert!(s.guard.policy(&s.alice, &s.pool.address).is_some());
}

#[test]
fn utilization_counts_the_interest_borrowers_owe() {
    let s = setup();
    s.borrow(80_000 * USDC);
    s.env.ledger().with_mut(|l| l.timestamp += 365 * 86_400);
    let d = s.pool.get_reserve(&s.usdc.address).data;
    let one: i128 = 1_000_000_000_000;
    assert!(d.d_rate > one * 101 / 100, "over 1% interest: {}", d.d_rate);
    let want = (d.d_supply * d.d_rate / one) * 10_000 / (d.b_supply * d.b_rate / one);
    let got = s.guard.read(&s.pool.address, &s.usdc.address).util_bps;
    assert_eq!(got as i128, want);
    assert!(got > 8_000, "interest raises utilization: {got}");
}
