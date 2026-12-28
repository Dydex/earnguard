"""Every spell the Fixed v2.1 USDC reserve spent at or above 99% utilization.

    python3 analysis/exposure/spells.py

Reads results/*.util.jsonl (from the exposure workflow's artifacts, not
committed) and writes spells.json. Each spell carries its first and last
ledger, so it can be checked on chain without those files.
"""
import glob, json, os
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75"
LINE, SHUT = 9000, 9900

rows = []
for f in sorted(glob.glob(os.path.join(HERE, "results", "*.util.jsonl"))):
    rows += [r for r in map(json.loads, open(f)) if r["asset"] == USDC]
rows.sort(key=lambda r: r["ledger"])
if not rows:
    raise SystemExit("no results/*.util.jsonl: download the exposure workflow's artifacts first")

supplied = lambda r: r["b_supply"] * r["b_rate"] / 1e19
free = lambda r: max(0.0, supplied(r) - r["d_supply"] * r["d_rate"] / 1e19)

spells, i = [], 0
while i < len(rows):
    if rows[i]["util_bps"] < SHUT:
        i += 1
        continue
    j = i
    while j < len(rows) and rows[j]["util_bps"] >= SHUT:
        j += 1
    if i == 0 or j == len(rows):
        raise SystemExit("a spell touches the edge of the window")
    low, before, after = min(rows[i:j], key=free), rows[i - 1], rows[j]
    minutes = (datetime.fromisoformat(after["at"]) - datetime.fromisoformat(rows[i]["at"])).total_seconds() / 60
    spells.append(dict(
        from_ledger=rows[i]["ledger"], from_at=rows[i]["at"][:19] + "Z",
        until_ledger=after["ledger"], until_at=after["at"][:19] + "Z", minutes=round(minutes, 1),
        util_before_bps=before["util_bps"], free_before_usdc=round(free(before), 2),
        lowest_free_usdc=round(free(low), 2), lowest_free_ledger=low["ledger"], supplied_usdc=round(supplied(low)),
    ))
    i = j

longest = max(spells, key=lambda s: s["minutes"])
out = dict(
    count=len(spells), days=len({s["from_at"][:10] for s in spells}),
    first_day=spells[0]["from_at"][:10], last_day=spells[-1]["from_at"][:10],
    total_minutes=round(sum(s["minutes"] for s in spells)),
    max_supplied_usdc=max(s["supplied_usdc"] for s in spells),
    jumped_past_line=sum(s["util_before_bps"] < LINE for s in spells),
    longest=longest, spells=spells,
)
with open(os.path.join(HERE, "spells.json"), "w") as f:
    json.dump(out, f, indent=1)
    f.write("\n")
print(json.dumps({k: v for k, v in out.items() if k != "spells"}, indent=1))
