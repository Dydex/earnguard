//! Replay a run on the real Fixed v2.1 USDC reserve, in a local fork of
//! mainnet. No funds and no transactions on mainnet.
//!
//! `tests/fixtures/mainnet-fixed.txt` holds every ledger entry the run touches,
//! read from mainnet in one `getLedgerEntries` call by
//! `scripts/fork-snapshot.ts`: Blend's deployed pool, backstop and factory code
//! and instances, the USDC reserve, the USDC contract, and the real positions
//! and USDC balances of the three depositors below. Earn Guard is the only
//! code that is not from mainnet.
//!
//! The run: a real depositor arms a 90% order. The largest debt-free holder in
//! the pool (a contract account) withdraws in $100,000 steps. When the reserve
//! crosses 90%, the guard takes the depositor out. The large holder keeps
//! withdrawing until Blend refuses (1207), and then a second real depositor of
//! about the same size, with no order, tries to leave and is refused too.
//!
//! Authorization is mocked (`mock_all_auths`): the signatures are what the
//! unit tests in src/test.rs check. This test checks what Blend's real code
//! does with the real state.

use std::{collections::BTreeMap, rc::Rc};

use blend_contract_sdk::pool;
use earn_guard::{
    EarnGuard, EarnGuardClient, Policy, Reason, REQUEST_WITHDRAW, REQUEST_WITHDRAW_COLLATERAL,
    WITHDRAW_ALL,
};
use soroban_sdk::{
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

#[test]
fn mainnet_fork_guard_exits_before_blend_refuses() {
    let f = load();
    let protocol_version = Env::default().ledger().get().protocol_version;
    let info = LedgerInfo {
        protocol_version,
        sequence_number: f.ledger,
        timestamp: f.timestamp,
        network_id: f.network_id,
        base_reserve: 5_000_000,
        // Test values. They only set the TTL of entries this test creates
        // (the guard's own instance and policy); every mainnet entry carries
        // its real live-until ledger from the fixture.
        min_temp_entry_ttl: 17_280,
        min_persistent_entry_ttl: 2_073_600,
        max_entry_ttl: 3_110_400,
    };
    let mut e = Env::from_ledger_snapshot(SnapshotSourceInput {
        source: Rc::new(f.entries),
        ledger_info: Some(info),
        snapshot: None,
    });
    e.set_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    e.mock_all_auths();
    e.cost_estimate().budget().reset_unlimited();

    let addr = |s: &str| Address::from_str(&e, s);
    let (pool_id, usdc_id) = (addr(&f.pool), addr(&f.usdc));
    let (big, guarded, twin) = (
        addr(&f.large.address),
        addr(&f.guarded.address),
        addr(&f.twin.address),
    );
    let pool = pool::Client::new(&e, &pool_id);
    let usdc = token::Client::new(&e, &usdc_id);
    let guard = EarnGuardClient::new(
        &e,
        &e.register(EarnGuard, (addr(&f.backstop), addr(&f.pool_factory))),
    );

    let start = guard.read(&pool_id, &usdc_id);
    guard.arm(
        &guarded,
        &pool_id,
        &Policy {
            asset: usdc_id.clone(),
            max_util_bps: 9_000,
            max_q4w_bps: 3_000,
            exit_on_ice: true,
        },
    );
    assert_eq!(guard.check(&guarded, &pool_id), Reason::Calm);
    assert!(
        guard
            .try_exit(&guarded, &pool_id, &WITHDRAW_ALL, &0)
            .is_err(),
        "a calm pool must not let the order fire"
    );

    let guarded_before = usdc.balance(&guarded);
    let twin_before = usdc.balance(&twin);
    let mut steps: std::vec::Vec<(i128, u32)> = std::vec::Vec::new();
    let mut exit: Option<(u32, i128, i128)> = None; // (util at exit, amount out, withdrawn by then)
    let mut first_refusal: Option<(i128, u32)> = None; // (withdrawn by then, util)
    let mut withdrawn = 0i128;
    let mut chunk = 100_000 * USD;
    while chunk >= 10 * USD {
        match pool.try_submit(&big, &big, &big, &withdraw(&e, &usdc_id, &f.large, chunk)) {
            Ok(_) => withdrawn += chunk,
            Err(err) => {
                let err = err.expect("Blend returned a contract error");
                assert_eq!(
                    err,
                    Error::from_contract_error(BLEND_INVALID_UTIL_RATE),
                    "the only refusal is 1207"
                );
                if first_refusal.is_none() {
                    first_refusal = Some((withdrawn, guard.read(&pool_id, &usdc_id).util_bps));
                }
                chunk /= 2;
                continue;
            }
        }
        let util = guard.read(&pool_id, &usdc_id).util_bps;
        steps.push((withdrawn, util));
        if exit.is_none() && guard.check(&guarded, &pool_id) != Reason::Calm {
            let (c, s) = if f.guarded.collateral {
                (WITHDRAW_ALL, 0)
            } else {
                (0, WITHDRAW_ALL)
            };
            let out = guard.exit(&guarded, &pool_id, &c, &s);
            exit = Some((util, out, withdrawn));
        }
    }

    let (exit_util, out, withdrawn_at_exit) = exit.expect("the order fired");
    let (withdrawn_at_refusal, util_at_refusal) =
        first_refusal.expect("Blend refused a withdrawal");
    let end = guard.read(&pool_id, &usdc_id);

    // The guarded depositor is out with everything, at 90% to 91%.
    assert!((9_000..9_100).contains(&exit_util));
    assert_eq!(usdc.balance(&guarded) - guarded_before, out);
    assert!(
        (out - f.guarded.usdc).abs() < USD,
        "out {} vs position {}",
        dollars(out),
        dollars(f.guarded.usdc)
    );
    assert_eq!(
        guard.policy(&guarded, &pool_id),
        None,
        "policy is gone once the position is empty"
    );

    // Their twin, same size and no order, is refused by Blend.
    let res = pool.try_submit(
        &twin,
        &twin,
        &twin,
        &withdraw(&e, &usdc_id, &f.twin, WITHDRAW_ALL),
    );
    assert_eq!(
        res.unwrap_err().unwrap(),
        Error::from_contract_error(BLEND_INVALID_UTIL_RATE)
    );
    assert_eq!(usdc.balance(&twin), twin_before);

    let summary = format!(
        concat!(
            "{{\"ledger\":{},\"timestamp\":{},\"protocol_version\":{},\"start_util_bps\":{},",
            "\"guarded\":\"{}\",\"guarded_usdc\":\"{}\",\"twin\":\"{}\",\"twin_usdc\":\"{}\",\"large\":\"{}\",",
            "\"exit_util_bps\":{},\"exit_amount_usdc\":\"{}\",\"withdrawn_before_exit_usdc\":\"{}\",",
            "\"first_refusal_after_usdc\":\"{}\",\"first_refusal_util_bps\":{},\"end_util_bps\":{},",
            "\"withdrawn_total_usdc\":\"{}\",\"twin_refused_code\":{},\"steps\":[{}]}}\n"
        ),
        f.ledger,
        f.timestamp,
        protocol_version,
        start.util_bps,
        f.guarded.address,
        dollars(f.guarded.usdc),
        f.twin.address,
        dollars(f.twin.usdc),
        f.large.address,
        exit_util,
        dollars(out),
        dollars(withdrawn_at_exit),
        dollars(withdrawn_at_refusal),
        util_at_refusal,
        end.util_bps,
        dollars(withdrawn),
        BLEND_INVALID_UTIL_RATE,
        steps.iter().map(|(w, u)| format!("[\"{}\",{}]", dollars(*w), u)).collect::<std::vec::Vec<_>>().join(",")
    );
    print!("{summary}");
    if let Ok(path) = std::env::var("EG_FORK_OUT") {
        std::fs::write(path, summary).unwrap();
    }
}
