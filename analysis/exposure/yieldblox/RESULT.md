# Result: the YieldBlox USDC reserve on 22 February 2026, ledger by ledger

Every `ResData` change of the USDC reserve in the YieldBlox pool (CCCCIQSD…), 2026-02-21 to 2026-02-23:
44,844 ledgers read, 0 missing, 755 reserve changes.

| moment (UTC) | ledger | utilization | free to withdraw |
|---|---|---|---|
| last change before the line | [61340371](https://stellar.expert/explorer/public/ledger/61340371) | 80.54% | |
| **crossed 90%** 2026-02-22 00:22:09 | [61340384](https://stellar.expert/explorer/public/ledger/61340384) | 93.90% | **$456,300** of $7,488,341 |
| reached 99% 2026-02-22 01:41:07 | [61341200](https://stellar.expert/explorer/public/ledger/61341200) | 99.48% | $36,533 |
| least cash 2026-02-22 01:52:11 | [61341314](https://stellar.expert/explorer/public/ledger/61341314) | | **$22** behind $7,018,192 of deposits |
| back under 99% for good 2026-02-22 02:26:43 | | | |

A guard with a 90% line, reading the same numbers, would have fired at the first ledger past its line,
with $456,300 free, **79 minutes** before the reserve reached 99%. The reserve stayed at or
above 90% for 2.3 hours and at or above 99% for 0.7 hours.

What this does not show: the free cash at the line was far smaller than the deposits, so a guard gets the first
depositors out, not all of them. What depositors recovered afterwards is outside this data. Earn Guard was not
deployed at the time; this is the pool's own record, replayed against a guard's rule.

Regenerate: the `exposure` workflow with `pool=CCCCIQSD…`, `last_day=2026-02-23`, `days=3`, then
`python3 analysis/exposure/timeline.py analysis/exposure/yieldblox CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75 9000`.

Scanned by GitHub Actions run https://github.com/Dydex/earnguard/actions/runs/52288970448 (workflow `.github/workflows/exposure.yml`); the *.jsonl and *.done.json files are its artifacts, unchanged.
