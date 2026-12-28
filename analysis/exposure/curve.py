"""Write the free-cash curve the live app replays, from the exposure scanner's ResData output.

usage: python3 curve.py <dir with *.util.jsonl> <asset contract> <from> <to>

Keeps every change of one reserve between two UTC times, plus the last change
before the window, as [ledger, seconds since <from>, util_bps, free USDC,
supplied USDC]. Same arithmetic as timeline.py. Writes <dir>/curve.json.
"""
import glob, json, os, sys
from datetime import datetime

d, asset, t0, t1 = sys.argv[1:5]
rows = sorted((json.loads(l) for f in glob.glob(os.path.join(d, "*.util.jsonl")) for l in open(f)), key=lambda r: r["ledger"])
rows = [r for r in rows if r["asset"] == asset]
start = datetime.fromisoformat(t0)
sup = lambda r: r["b_supply"] * r["b_rate"] / 1e19
bor = lambda r: r["d_supply"] * r["d_rate"] / 1e19
before = [r for r in rows if r["at"] < t0][-1:]
points = [
    [r["ledger"], int((datetime.fromisoformat(r["at"]) - start).total_seconds()), r["util_bps"], round(sup(r) - bor(r)), round(sup(r))]
    for r in before + [r for r in rows if t0 <= r["at"] <= t1]
]
out = dict(source="analysis/exposure/curve.py, from the ResData changes in *.util.jsonl", asset=asset, start=t0, end=t1,
           seconds=int((datetime.fromisoformat(t1) - start).total_seconds()),
           columns=["ledger", "seconds", "util_bps", "free_usdc", "supplied_usdc"], points=points)
with open(os.path.join(d, "curve.json"), "w") as f:
    f.write(json.dumps(out).replace("], [", "],\n[") + "\n")
print(f"{len(points)} points")
