# Result: refused withdrawals on mainnet

**FAIL** against the criterion in [README.md](README.md).

| | stress (YieldBlox drain) | control (one week earlier) |
|---|---|---|
| ledgers | 61340371–61341900 | 61236297–61237826 |
| ledgers scanned | 1530 | 1530 |
| ledgers missing (download failed) | 0 | 0 |
| Blend `submit` calls | 439 | 118 |
| …with a withdraw request | 223 | 58 |
| …of which failed on chain | 5 | 0 |
| …failed with `Error(Contract, #1207)` | 0 | 0 |
| any failed tx with #1207 (nested calls) | 0 | 0 |

Failed withdraw requests by contract error (None = the failure was not a contract error, e.g. a resource limit):

- stress: {'None': 5}
- control: none

Busiest pools in the stress window:

- [CCCCIQSD…](https://stellar.expert/explorer/public/contract/CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS): 244 calls
- [CAJJZSGM…](https://stellar.expert/explorer/public/contract/CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD): 159 calls
- [CBYOBT7Z…](https://stellar.expert/explorer/public/contract/CBYOBT7ZCCLQCBUYYIABZLSEGDPEUWXCUXQTZYOG3YBDR7U357D5ZIRF): 21 calls
- [CAE7QVOM…](https://stellar.expert/explorer/public/contract/CAE7QVOMBLZ53CDRGK3UNRRHG5EZ5NQA7HHTFASEMYBWHG6MDFZTYHXC): 11 calls
- [CDMAVJPF…](https://stellar.expert/explorer/public/contract/CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI): 3 calls

## What this changes

No withdrawal was refused on chain in the window most likely to produce one. The README does not claim
that depositors have been refused on mainnet. Earn Guard's problem is stated as a mechanism, proved by
the testnet reproduction and `cargo test`, and market fit is argued from exposure, not from victims.
Wallets pre-simulate, so this count is a floor (see README.md, Known bias).

Regenerate: `killtests/refused-withdrawals/run.sh` (scan) then `python3 summarize.py`.

Scanned by GitHub Actions run https://github.com/Dydex/earnguard/actions/runs/52277623245 on 2026-12-28 (workflow `.github/workflows/killtest.yml`, artifact `killtest-results`). The files in results/ and everything above this line are the run's output, unchanged; this line was added afterwards.
