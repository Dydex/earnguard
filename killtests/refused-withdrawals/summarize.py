"""Write RESULT.md from results/*.jsonl against the criterion in README.md."""
import collections, json, os

HERE = os.path.dirname(os.path.abspath(__file__))
WINDOWS = ["stress", "control"]
WITHDRAW = {1, 3}


def load(name):
    p = os.path.join(HERE, "results", f"{name}.jsonl")
    rows = [json.loads(l) for l in open(p)] if os.path.exists(p) else []
    # A resumed scan can append a ledger twice; keep one row per (kind, tx, pool).
    seen, out = set(), []
    for r in rows:
        k = (r["kind"], r["tx"], r.get("pool"))
        if k not in seen:
            seen.add(k); out.append(r)
    meta_p = os.path.join(HERE, "results", f"{name}.done.json")
    meta = json.load(open(meta_p)) if os.path.exists(meta_p) else {}
    return out, meta


stats = {}
for w in WINDOWS:
    rows, meta = load(w)
    subs = [r for r in rows if r["kind"] == "submit"]
    wd = [r for r in subs if WITHDRAW & set(r["request_types"])]
    wd_failed = [r for r in wd if not r["ok"]]
    refused = [r for r in wd_failed if r["contract_error"] == 1207]
    nested = [r for r in rows if r["kind"] == "err1207"]
    stats[w] = dict(meta=meta, submits=len(subs), pools=collections.Counter(r["pool"] for r in subs),
                    withdraws=len(wd), withdraw_failed=len(wd_failed),
                    failed_errors=collections.Counter(str(r["contract_error"]) for r in wd_failed),
                    refused=refused, nested=nested)

s, c = stats["stress"], stats["control"]
passed = len(s["refused"]) >= 1 and len(c["refused"]) < len(s["refused"])
L = ["# Result: refused withdrawals on mainnet", "",
     f"**{'PASS' if passed else 'FAIL'}** against the criterion in [README.md](README.md).", "",
     "| | stress (YieldBlox drain) | control (one week earlier) |", "|---|---|---|"]
def row(label, f):
    L.append(f"| {label} | {f(s)} | {f(c)} |")
row("ledgers", lambda x: f"{x['meta'].get('first')}–{x['meta'].get('last')}")
row("ledgers scanned", lambda x: x["meta"].get("scanned"))
row("ledgers missing (download failed)", lambda x: len(x["meta"].get("missing", [])))
row("Blend `submit` calls", lambda x: x["submits"])
row("…with a withdraw request", lambda x: x["withdraws"])
row("…of which failed on chain", lambda x: x["withdraw_failed"])
row("…failed with `Error(Contract, #1207)`", lambda x: len(x["refused"]))
row("any failed tx with #1207 (nested calls)", lambda x: len(x["nested"]))
L += ["", "Failed withdraw requests by contract error (None = the failure was not a contract error, e.g. a resource limit):", ""]
for w in WINDOWS:
    L.append(f"- {w}: {dict(stats[w]['failed_errors']) or 'none'}")
for w in WINDOWS:
    for r in stats[w]["refused"]:
        L.append(f"- {w} refusal: [{r['tx'][:12]}…](https://stellar.expert/explorer/public/tx/{r['tx']}) ledger {r['ledger']} {r['at']} pool {r['pool']}")
L += ["", "Busiest pools in the stress window:", ""]
for pool, n in s["pools"].most_common(5):
    L.append(f"- [{pool[:8]}…](https://stellar.expert/explorer/public/contract/{pool}): {n} calls")
L += ["", "## What this changes", ""]
if passed:
    L.append("The refusals above are the real first case and may be cited with their links.")
else:
    L += ["No withdrawal was refused on chain in the window most likely to produce one. The README does not claim",
          "that depositors have been refused on mainnet. Earn Guard's problem is stated as a mechanism, proved by",
          "the testnet reproduction and `cargo test`, and market fit is argued from exposure, not from victims.",
          "Wallets pre-simulate, so this count is a floor (see README.md, Known bias)."]
L += ["", "Regenerate: `killtests/refused-withdrawals/run.sh` (scan) then `python3 summarize.py`.", ""]
open(os.path.join(HERE, "RESULT.md"), "w").write("\n".join(L))
json.dump({w: dict(ledgers_scanned=stats[w]["meta"].get("scanned"), ledgers_missing=len(stats[w]["meta"].get("missing", [])),
                   submits=stats[w]["submits"], withdraws=stats[w]["withdraws"], withdraw_failed=stats[w]["withdraw_failed"],
                   refused_1207=len(stats[w]["refused"]), nested_1207=len(stats[w]["nested"]),
                   first=stats[w]["meta"].get("first"), last=stats[w]["meta"].get("last")) for w in WINDOWS}
          | {"verdict": "PASS" if passed else "FAIL"},
          open(os.path.join(HERE, "results", "summary.json"), "w"), indent=1)
print("\n".join(L[:16]))
