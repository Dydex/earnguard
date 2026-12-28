# Result: refusals in Varial Earn's own pool

**FAIL** against the criterion in [README.md](README.md).

| window | ledgers | scanned | missing | withdraw calls on this pool | failed | refused with 1207 | other 1207 failures |
|---|---|---|---|---|---|---|---|
| nov02a | 65263838–65267113 | 3276 | 0 | 4 | 0 | 0 | 0 |
| nov02b | 65267470–65267753 | 284 | 0 | 1 | 0 | 0 | 0 |
| nov10a | 65407688–65408006 | 319 | 0 | 1 | 0 | 0 | 0 |
| nov10b | 65412432–65413485 | 1054 | 0 | 1 | 0 | 0 | 0 |
| dec03 | 65798913–65801120 | 2208 | 0 | 2 | 0 | 0 | 0 |
| dec06 | 65854681–65855300 | 620 | 0 | 0 | 0 | 0 | 0 |
| **all** | | 7761 | 0 | 9 | 0 | 0 | 0 |


Wallets simulate first, so this count is a floor (README.md, Known bias).

Scanned by GitHub Actions run https://github.com/Dydex/earnguard/actions/runs/52400134882 on 2026-12-28 (workflow `.github/workflows/killtest-varial.yml`, artifact `killtest-varial-results`). The files in results/ and everything above this line are the run's output, unchanged; this line was added afterwards.
