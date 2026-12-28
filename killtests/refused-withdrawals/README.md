# Kill test: are Blend depositors refused on mainnet when a pool is drained?

Status: criterion written 2026-12-28, before the run below. The result is
recorded in [RESULT.md](RESULT.md) whatever it says.

## Question

Earn Guard's premise is that when a Blend pool's free cash runs out, a
depositor who asks too late is refused (Blend error `1207 InvalidUtilRate`)
and the one who left first is not. Has that refusal ever been recorded on
mainnet?

## Why only a run can produce it

In Blend v2 the 90% `max_util` cap is checked only after a borrow
(blend-contracts-v2 `pool/src/pool/submit.rs:183`). A withdrawal fails with
1207 only when it would take utilization to 100%
(`pool/src/pool/actions.rs:328` and `:379`, `require_utilization_below_100`).
So a refusal needs the free cash to be gone: a run.

## Data

Stellar's public ledger archive on AWS
(`s3://aws-public-blockchain/v1.1/stellar/parquet/pubnet/v1/date=<day>/<ledger>.parquet`,
one file per ledger, failed transactions included with their diagnostic
events). No API key. The scan reads every transaction that calls a Blend
pool's `submit`, and every failed transaction whose diagnostic events carry
`Error(Contract, #1207)`.

## Windows

| window | ledgers | UTC | why |
|---|---|---|---|
| stress | 61340371 – 61341900 | 2026-02-22 00:20 – ~02:28 | starts at the first borrow of the YieldBlox drain (tx `01c2ba75…`), the largest liquidity shock on Blend v2 |
| control (placebo) | 61236297 – 61237826 | 2026-02-15, same offset from the day's first ledger | one week earlier, no known incident |

## Pass criterion (fixed before the run)

- **PASS:** at least one `submit` containing a withdraw request
  (`Withdraw` = 1 or `WithdrawCollateral` = 3) fails on chain with
  `Error(Contract, #1207)` in the stress window, and the control window has
  fewer such failures than the stress window.
- **FAIL:** zero 1207 withdrawal failures in the stress window.

## What each result changes

- PASS: the README may cite the refused withdrawals as the real first case,
  with their transaction links.
- FAIL: the README must not claim that depositors have been refused on
  mainnet. The problem is stated as a mechanism (proved by the testnet
  reproduction and `cargo test`), not as a measured loss, and market fit is
  argued from exposure (money in the pool, utilization), not from victims.

## Known bias

Wallets simulate a transaction before sending it. A withdrawal that would hit
1207 usually fails in simulation and never reaches the chain, so an on-chain
count is a floor, not the number of people who tried.

## Run

```sh
killtests/refused-withdrawals/run.sh      # ~3,060 ledgers, ~1 GB download
```
