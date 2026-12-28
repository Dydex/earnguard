"""Write the YieldBlox drain timeline from the exposure scanner's ResData output.

usage: python3 timeline.py <dir with *.util.jsonl> <asset contract> <guard line bps>

Reads every ResData change of one reserve, ledger by ledger, and writes
<dir>/RESULT.md and <dir>/summary.json: when utilization first crossed the
guard line, how much cash was free then, when the reserve reached 99%, and how
long it stayed there. Utilization is borrowed / supplied with Blend's rates,
the same arithmetic the guard runs on chain.
"""
import glob, json, os, sys
from datetime import datetime

d, asset, line = sys.argv[1], sys.argv[2], int(sys.argv[3])
rows = sorted((json.loads(l) for f in glob.glob(os.path.join(d, "*.util.jsonl")) for l in open(f)), key=lambda r: r["ledger"])
rows = [r for r in rows if r["asset"] == asset]
metas = [json.load(open(f)) for f in sorted(glob.glob(os.path.join(d, "*.done.json")))]
at = lambda r: datetime.fromisoformat(r["at"])
sup = lambda r: r["b_supply"] * r["b_rate"] / 1e12 / 1e7
bor = lambda r: r["d_supply"] * r["d_rate"] / 1e12 / 1e7
first = lambda bps: next(r for r in rows if r["util_bps"] >= bps)
hours = lambda bps: sum((at(rows[i + 1]) - at(rows[i])).total_seconds() for i in range(len(rows) - 1) if rows[i]["util_bps"] >= bps) / 3600

before = [r for r in rows if r["ledger"] < first(line)["ledger"]][-1]
cross, shut = first(line), first(9900)
low = min((r for r in rows if r["ledger"] >= shut["ledger"] and at(r) <= at(shut).replace(hour=23)), key=lambda r: sup(r) - bor(r))
reopen = next(r for r in rows if r["ledger"] > shut["ledger"] and r["util_bps"] < 9900 and all(x["util_bps"] < 9900 for x in rows if x["ledger"] >= r["ledger"]))
s = dict(
    pool=metas[0]["pool"], asset=asset, days=[m["date"] for m in metas], ledgers=sum(m["ledgers"] for m in metas),
    ledgers_missing=sum(len(m["missing"]) for m in metas), reserve_changes=len(rows), guard_line_bps=line,
    before_ledger=before["ledger"], before_at=before["at"], before_util_bps=before["util_bps"],
    cross_ledger=cross["ledger"], cross_at=cross["at"], cross_util_bps=cross["util_bps"],
    cross_supplied=round(sup(cross)), cross_free=round(sup(cross) - bor(cross)),
    shut_ledger=shut["ledger"], shut_at=shut["at"], shut_util_bps=shut["util_bps"], shut_free=round(sup(shut) - bor(shut)),
    minutes_line_to_99=round((at(shut) - at(cross)).total_seconds() / 60),
    lowest_free=round(sup(low) - bor(low)), lowest_free_at=low["at"], lowest_free_ledger=low["ledger"], lowest_free_supplied=round(sup(low)),
    hours_at_or_above_line=round(hours(line), 1), hours_at_or_above_99=round(hours(9900), 1), below_99_again_at=reopen["at"],
)
json.dump(s, open(os.path.join(d, "summary.json"), "w"), indent=1)
usd = lambda x: f"${x:,.0f}"
tx = lambda l: f"[{l}](https://stellar.expert/explorer/public/ledger/{l})"
L = [
    "# Result: the YieldBlox USDC reserve on 22 February 2026, ledger by ledger", "",
    f"Every `ResData` change of the USDC reserve in the YieldBlox pool ({s['pool'][:8]}…), {s['days'][0]} to {s['days'][-1]}:",
    f"{s['ledgers']:,} ledgers read, {s['ledgers_missing']} missing, {s['reserve_changes']} reserve changes.", "",
    "| moment (UTC) | ledger | utilization | free to withdraw |", "|---|---|---|---|",
    f"| last change before the line | {tx(s['before_ledger'])} | {s['before_util_bps']/100:.2f}% | |",
    f"| **crossed {line/100:.0f}%** {s['cross_at']} | {tx(s['cross_ledger'])} | {s['cross_util_bps']/100:.2f}% | **{usd(s['cross_free'])}** of {usd(s['cross_supplied'])} |",
    f"| reached 99% {s['shut_at']} | {tx(s['shut_ledger'])} | {s['shut_util_bps']/100:.2f}% | {usd(s['shut_free'])} |",
    f"| least cash {s['lowest_free_at']} | {tx(s['lowest_free_ledger'])} | | **{usd(s['lowest_free'])}** behind {usd(s['lowest_free_supplied'])} of deposits |",
    f"| back under 99% for good {s['below_99_again_at']} | | | |", "",
    f"A guard with a {line/100:.0f}% line, reading the same numbers, would have fired at the first ledger past its line,",
    f"with {usd(s['cross_free'])} free, **{s['minutes_line_to_99']} minutes** before the reserve reached 99%. The reserve stayed at or",
    f"above {line/100:.0f}% for {s['hours_at_or_above_line']} hours and at or above 99% for {s['hours_at_or_above_99']} hours.", "",
    "What this does not show: the free cash at the line was far smaller than the deposits, so a guard gets the first",
    "depositors out, not all of them. What depositors recovered afterwards is outside this data. Earn Guard was not",
    "deployed at the time; this is the pool's own record, replayed against a guard's rule.", "",
    "Regenerate: the `exposure` workflow with `pool=CCCCIQSD…`, `last_day=2026-02-23`, `days=3`, then",
    f"`python3 analysis/exposure/timeline.py analysis/exposure/yieldblox {asset} {line}`.", "",
]
open(os.path.join(d, "RESULT.md"), "w").write("\n".join(L))
print("\n".join(L[5:13]))
