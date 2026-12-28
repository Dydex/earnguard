"""Write RESULT.md and results/summary.json against the criterion in README.md."""
import json, os

HERE = os.path.dirname(os.path.abspath(__file__))
RES = os.path.join(HERE, "results")
POOL = "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO"
WINDOWS = ["nov02a", "nov02b", "nov10a", "nov10b", "dec03", "dec06"]
WITHDRAW = {1, 3}
TX = "https://stellar.expert/explorer/public/tx/"


def load(name):
    with open(os.path.join(RES, f"{name}.done.json")) as f:
        meta = json.load(f)
    with open(os.path.join(RES, f"{name}.jsonl")) as f:
        rows = {(r["kind"], r["tx"], r.get("pool")): r for r in map(json.loads, f)}
    return meta, list(rows.values())


out, refusals, nested = {}, [], []
for w in WINDOWS:
    meta, rows = load(w)
    withdraws = [r for r in rows if r["kind"] == "submit" and r["pool"] == POOL and WITHDRAW & set(r["request_types"])]
    refused = [r for r in withdraws if not r["ok"] and r["contract_error"] == 1207]
    known = {r["tx"] for r in refused}
    # 1207 failures the criterion does not count: another pool, or a call made through another contract.
    other = [r for r in rows if r["kind"] == "err1207" and r["tx"] not in known]
    refusals += refused
    nested += other
    out[w] = dict(first=meta["first"], last=meta["last"], ledgers_scanned=meta["scanned"], ledgers_missing=len(meta["missing"]),
                  withdraws=len(withdraws), withdraw_failed=sum(not r["ok"] for r in withdraws),
                  refused_1207=len(refused), other_1207=len(other))

total = {k: sum(v[k] for v in out.values()) for k in
         ["ledgers_scanned", "ledgers_missing", "withdraws", "withdraw_failed", "refused_1207", "other_1207"]}
verdict = "PASS" if refusals else "INCOMPLETE" if total["ledgers_missing"] else "FAIL"
with open(os.path.join(RES, "summary.json"), "w") as f:
    json.dump(dict(verdict=verdict, pool=POOL, total=total, windows=out), f, indent=1)
    f.write("\n")

L = ["# Result: refusals in Varial Earn's own pool", "", f"**{verdict}** against the criterion in [README.md](README.md).", "",
     "| window | ledgers | scanned | missing | withdraw calls on this pool | failed | refused with 1207 | other 1207 failures |",
     "|---|---|---|---|---|---|---|---|"]
for w, v in out.items():
    L.append(f"| {w} | {v['first']}–{v['last']} | {v['ledgers_scanned']} | {v['ledgers_missing']} | {v['withdraws']} | {v['withdraw_failed']} | {v['refused_1207']} | {v['other_1207']} |")
L.append(f"| **all** | | {total['ledgers_scanned']} | {total['ledgers_missing']} | {total['withdraws']} | {total['withdraw_failed']} | {total['refused_1207']} | {total['other_1207']} |")
L += [""] + [f"- refused: [{r['tx'][:12]}…]({TX}{r['tx']}), ledger {r['ledger']}, {r['at']}" for r in refusals]
L += [f"- other 1207 failure, not counted: [{r['tx'][:12]}…]({TX}{r['tx']}), ledger {r['ledger']}, {r['at']}" for r in nested]
L += ["", "Wallets simulate first, so this count is a floor (README.md, Known bias).", ""]
with open(os.path.join(HERE, "RESULT.md"), "w") as f:
    f.write("\n".join(L))
print("\n".join(L))
