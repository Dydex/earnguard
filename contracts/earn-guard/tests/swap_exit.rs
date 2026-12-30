#![allow(dead_code)]
use std::{collections::BTreeMap, rc::Rc};

use blend_contract_sdk::pool;
use earn_guard::{REQUEST_WITHDRAW, REQUEST_WITHDRAW_COLLATERAL, WITHDRAW_ALL};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{
        EnvTestConfig, HostError, Ledger as _, LedgerInfo, SnapshotSource, SnapshotSourceInput,
    },
    token, vec,
    xdr::{LedgerEntry, LedgerEntryData, LedgerEntryExt, LedgerKey, Limits, ReadXdr},
    Address, Env, Error,
};

const USD: i128 = 10_000_000;
const BLEND_INVALID_UTIL_RATE: u32 = 1207;
const FIXTURE: &str = include_str!("fixtures/mainnet-fixed.txt");

struct Entries(BTreeMap<LedgerKey, (Rc<LedgerEntry>, Option<u32>)>);

impl SnapshotSource for Entries {
    fn get(
        &self,
        key: &Rc<LedgerKey>,
    ) -> Result<Option<(Rc<LedgerEntry>, Option<u32>)>, HostError> {
        Ok(self.0.get(key.as_ref()).cloned())
    }
}

struct Holder {
    address: String,
    collateral: bool,
    usdc: i128,
}

struct Fixture {
    ledger: u32,
    timestamp: u64,
    network_id: [u8; 32],
    pool: String,
    backstop: String,
    pool_factory: String,
    usdc: String,
    large: Holder,
    guarded: Holder,
    twin: Holder,
    entries: Entries,
}

// The header is one line of flat JSON written by scripts/fork-snapshot.ts;
// these read the few fields the test needs from it.
fn field<'a>(json: &'a str, name: &str) -> &'a str {
    let at = json
        .find(&format!("\"{name}\":"))
        .unwrap_or_else(|| panic!("fixture header has no {name}"))
        + name.len()
        + 3;
    let rest = &json[at..];
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    &rest[..rest.find(['"', ',', '}']).unwrap()]
}

fn holder(json: &str, name: &str) -> Holder {
    let at = json.find(&format!("\"{name}\":")).unwrap() + name.len() + 3;
    let obj = &json[at..at + json[at..].find('}').unwrap() + 1];
    let usdc: f64 = field(obj, "usdc").parse().unwrap();
    Holder {
        address: field(obj, "address").to_string(),
        collateral: field(obj, "bucket") == "collateral",
        usdc: (usdc * USD as f64).round() as i128,
    }
}

fn load() -> Fixture {
    let mut lines = FIXTURE.lines();
    let head = lines.next().unwrap();
    let mut entries = BTreeMap::new();
    for line in lines {
        let p: std::vec::Vec<&str> = line.split(' ').collect();
        let key = LedgerKey::from_xdr_base64(p[0], Limits::none()).unwrap();
        let entry = LedgerEntry {
            last_modified_ledger_seq: p[2].parse().unwrap(),
            data: LedgerEntryData::from_xdr_base64(p[1], Limits::none()).unwrap(),
            ext: LedgerEntryExt::V0,
        };
        let live_until: u32 = p[3].parse().unwrap();
        entries.insert(
            key,
            (Rc::new(entry), (live_until > 0).then_some(live_until)),
        );
    }
    let hex = field(head, "network_id");
    let mut network_id = [0u8; 32];
    for (i, b) in network_id.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap();
    }
    // The large holder is the first entry of the "large" list.
    let large_at = head.find("\"large\":[").unwrap() + 9;
    let large_obj = &head[large_at..large_at + head[large_at..].find('}').unwrap() + 1];
    Fixture {
        ledger: field(head, "ledger").parse().unwrap(),
        timestamp: field(head, "timestamp").parse().unwrap(),
        network_id,
        pool: field(head, "pool").into(),
        backstop: field(head, "backstop").into(),
        pool_factory: field(head, "pool_factory").into(),
        usdc: field(head, "usdc").into(),
        large: Holder {
            address: field(large_obj, "address").into(),
            collateral: field(large_obj, "bucket") == "collateral",
            usdc: (field(large_obj, "usdc").parse::<f64>().unwrap() * USD as f64).round() as i128,
        },
        guarded: holder(head, "guarded"),
        twin: holder(head, "twin"),
        entries: Entries(entries),
    }
}

fn withdraw(e: &Env, asset: &Address, h: &Holder, amount: i128) -> soroban_sdk::Vec<pool::Request> {
    let request_type = if h.collateral {
        REQUEST_WITHDRAW_COLLATERAL
    } else {
        REQUEST_WITHDRAW
    };
    vec![
        e,
        pool::Request {
            address: asset.clone(),
            amount,
            request_type,
        },
    ]
}

fn dollars(v: i128) -> String {
    format!("{}.{:02}", v / USD, (v % USD) / 100_000)
}

/// The smallest contract that does the swap. Not the final design.
#[contract]
struct Swap;

#[contractimpl]
impl Swap {
    /// Buyer supplies `pay_in`, seller withdraws everything, seller pays the fee.
    pub fn fill(
        e: Env,
        pool: Address,
        asset: Address,
        buyer: Address,
        seller: Address,
        pay_in: i128,
        collateral: bool,
        fee_bps: i128,
    ) -> i128 {
        buyer.require_auth();
        seller.require_auth();
        let p = pool::Client::new(&e, &pool);
        let t = token::Client::new(&e, &asset);
        p.submit(
            &buyer,
            &buyer,
            &buyer,
            &vec![
                &e,
                pool::Request {
                    address: asset.clone(),
                    amount: pay_in,
                    request_type: 2,
                },
            ],
        );
        let before = t.balance(&seller);
        p.submit(
            &seller,
            &seller,
            &seller,
            &vec![
                &e,
                pool::Request {
                    address: asset.clone(),
                    amount: WITHDRAW_ALL,
                    request_type: if collateral {
                        REQUEST_WITHDRAW_COLLATERAL
                    } else {
                        REQUEST_WITHDRAW
                    },
                },
            ],
        );
        let out = t.balance(&seller) - before;
        t.transfer(&seller, &buyer, &(out * fee_bps / 10_000));
        out
    }
}

fn util(p: &pool::Client, a: &Address) -> (i128, i128, i128) {
    let r = p.get_reserve(a);
    let s = r.data.b_supply * r.data.b_rate / 1_000_000_000_000;
    let b = r.data.d_supply * r.data.d_rate / 1_000_000_000_000;
    (b * 1_000_000 / s, s, b)
}

fn run(idle_secs: u64) {
    let f = load();
    let protocol_version = Env::default().ledger().get().protocol_version;
    let mut e = Env::from_ledger_snapshot(SnapshotSourceInput {
        source: Rc::new(f.entries),
        ledger_info: Some(LedgerInfo {
            protocol_version,
            sequence_number: f.ledger,
            timestamp: f.timestamp,
            network_id: f.network_id,
            base_reserve: 5_000_000,
            min_temp_entry_ttl: 17_280,
            min_persistent_entry_ttl: 2_073_600,
            max_entry_ttl: 3_110_400,
        }),
        snapshot: None,
    });
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.mock_all_auths();
    e.cost_estimate().budget().reset_unlimited();
    let addr = |s: &str| Address::from_str(&e, s);
    let (pool_id, usdc_id) = (addr(&f.pool), addr(&f.usdc));
    let (big, twin) = (addr(&f.large.address), addr(&f.twin.address));
    let p = pool::Client::new(&e, &pool_id);
    let usdc = token::Client::new(&e, &usdc_id);
    let swap_id = e.register(Swap, ());
    let swap = SwapClient::new(&e, &swap_id);
    let refused = Error::from_contract_error(BLEND_INVALID_UTIL_RATE);

    // Drain until even one stroop-sized step is refused.
    let mut chunk = 100_000 * USD;
    while chunk >= 1 {
        if p.try_submit(&big, &big, &big, &withdraw(&e, &usdc_id, &f.large, chunk))
            .is_err()
        {
            chunk /= 2;
        }
    }
    if idle_secs > 0 {
        e.ledger().with_mut(|l| l.timestamp += idle_secs);
    }
    let (u0, s0, b0) = util(&p, &usdc_id);
    println!(
        "idle {idle_secs}s: util {:.4}% supplied {} borrowed {} cash in pool {}",
        u0 as f64 / 1e4,
        dollars(s0),
        dollars(b0),
        dollars(usdc.balance(&pool_id))
    );

    // 1. plain exit refused
    let r = p.try_submit(
        &twin,
        &twin,
        &twin,
        &withdraw(&e, &usdc_id, &f.twin, WITHDRAW_ALL),
    );
    assert_eq!(r.unwrap_err().unwrap(), refused);
    println!("1 plain withdrawal refused: 1207");

    // 4. too little cash in: everything undone
    let bb = usdc.balance(&big);
    let positions_before = p.get_positions(&big);
    let r = swap.try_fill(
        &pool_id,
        &usdc_id,
        &big,
        &twin,
        &(f.twin.usdc / 2),
        &f.twin.collateral,
        &100,
    );
    assert!(r.is_err());
    assert_eq!(
        (usdc.balance(&big), p.get_positions(&big)),
        (bb, positions_before.clone())
    );
    println!("4 half the cash: refused, buyer unchanged");

    // 2/3/5. smallest extra cash that works
    let idx = p.get_reserve(&usdc_id).config.index;
    let r = p.get_reserve(&usdc_id);
    let pos = p.get_positions(&twin);
    let bt = pos.collateral.get(idx).unwrap_or(0) + pos.supply.get(idx).unwrap_or(0);
    let value = bt * r.data.b_rate / 1_000_000_000_000;
    let before = usdc.balance(&twin);
    // At or under 100% one extra stroop is enough. Above it, the buyer must
    // also cover what borrowers owe beyond all deposits.
    let gap = (b0 - s0).max(0);
    for extra in [0, 1, gap * 99 / 100, gap + USD, gap + 10 * USD, gap + 100 * USD] {
        match swap.try_fill(
            &pool_id,
            &usdc_id,
            &big,
            &twin,
            &(value + extra),
            &f.twin.collateral,
            &100,
        ) {
            Ok(Ok(out)) => {
                let got = usdc.balance(&twin) - before;
                let left = p.get_positions(&twin);
                println!("2 swap worked with extra {} stroops: withdrew {} kept {} (position was {}), util after {:.4}%",
                    extra, dollars(out), dollars(got), dollars(value), util(&p, &usdc_id).0 as f64 / 1e4);
                assert!((got - value * 99 / 100).abs() <= USD / 100);
                assert_eq!(
                    left.collateral.get(idx).unwrap_or(0) + left.supply.get(idx).unwrap_or(0),
                    0
                );
                assert!(
                    p.get_positions(&big).collateral.get(idx).unwrap_or(0)
                        > positions_before.collateral.get(idx).unwrap_or(0)
                );
                return;
            }
            other => println!("  extra {extra} stroops: {other:?}"),
        }
    }
    panic!("no amount worked");
}

#[test]
fn swap_out_of_an_empty_pool() {
    run(0)
}
#[test]
fn swap_after_a_day_of_interest() {
    run(86_400)
}
#[test]
fn swap_after_a_week_of_interest() {
    run(7 * 86_400)
}
