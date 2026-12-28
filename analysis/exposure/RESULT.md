# Result: depositor exposure in Fixed v2.1

Read at mainnet ledger 66234148, 2026-12-28 12:50 UTC. Scanned 60 days
(2026-10-29 to 2026-12-27, 1,035,659 ledgers, 0 missing).

| | value |
|---|---|
| USDC supplied (reserve) | $27,716,016 |
| free to withdraw | $3,915,174 |
| depositors found | 63 (from 181 addresses with a position change) |
| their USDC | $27,710,837, **99.98% of the reserve** |
| largest depositor | $13,856,571 (50.0%) |
| largest 5 | $27,414,420 (98.9%) |
| largest 10 | $27,604,100 (99.6%) |
| largest 25 | $27,708,937 (100.0%) |
| **largest depositors whose USDC exceeds the free cash** | **1**; the other 62 hold $13,854,266 |
| depositors under $1,000 / under $10,000 | 38 / 48 |

USDC utilization over the window (29,311 reserve changes, 1439.7 hours;
hourly digest in [results/util-hourly.csv](results/util-hourly.csv)):

- **Since the reserve passed $1,000,000** (2026-12-11 04:54 UTC, ledger 65934721; 403.1 hours): at or above 85% for **95.6% of the time**, 1.5 hours at or above 90%, 0 at or above 95%; peak 90.10% (ledger 65944835, 2026-12-11 18:57 UTC).
- Before that, with at most $361,709 supplied, it reached 99% or more on 6 days; the window's peak, 100.00% (ledger 65267487, 2026-11-02 12:40 UTC), came with $41,884 supplied.
- Over the whole window: 1101.3 hours at or above 85%, 204.2 at or above 90%, 39.7 at or above 95%, 10.9 at or above 99%.

Coverage is 99.98%, so the window found nearly every USDC depositor.

Every address and amount is in [results/depositors.csv](results/depositors.csv). Regenerate: the `exposure` workflow, then `node analysis/exposure/merge.ts`.
Provenance: the day files are artifacts of the `exposure` workflow, Actions run 52288956443 (60 jobs, all succeeded; Dydex/earnguard), merged locally with `node analysis/exposure/merge.ts` on 2026-12-28. The raw per-change utilization files (`*.util.jsonl`, 8.8 MB) are not committed; `results/util-hourly.csv` is their hourly digest.
