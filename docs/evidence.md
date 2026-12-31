# Evidence

Everything measured, with its source. Every number in a generated table comes
from [facts.json](../facts.json), which `npm run evidence` rewrites from the chain,
the tests and the repo. The short version is in the [README](../README.md).

## The first case

<!-- facts:begin first-case -->
Recorded 2026-12-28 by `npm run demo` on our own testnet deployment of Blend v2
(same pool, backstop and factory bytes as mainnet). Every row is a transaction you can open.

| step | what happened | check |
|---|---|---|
| 1 | Alice arms a guard at 90% utilization and signs one exit order (fee 51.6242 XLM, nearly all of it the new guard's storage rent, [paid once](#what-it-costs)) | [`9b856ec7…e264`](https://stellar.expert/explorer/testnet/tx/9b856ec735c8bdb22fd200e4a71285bac69d2bb6bf01406265fdf248573ee264) |
| 2 | A borrower takes the pool to 85%: the keeper holds | [`37875182…587f`](https://stellar.expert/explorer/testnet/tx/378751821ea9a4ef9bf79a1f16d70b0d439201261deee03e7dc465d7b546587f) |
| 3 | The borrower takes it to 92%; Bob signs a full withdrawal while cash is still free | [`1aafb76d…abab`](https://stellar.expert/explorer/testnet/tx/1aafb76de4951c18e7467933585cb8d4fad6cfb54271014a7f3b7a1a4d44abab) |
| 4 | **The keeper submits Alice's order: 0.00 → 50.00 USDCx** (exit fee 0.0047 XLM, paid by the keeper) | [`e52123ed…9479`](https://stellar.expert/explorer/testnet/tx/e52123ed804533e28a3fec413564e8dea43e11b493f862e12750c6d856fd9479) |
| 5 | **Bob's withdrawal lands next and is refused by Blend (error 1207); his wallet stays at 0.00** | [`63fe6e72…f3be`](https://stellar.expert/explorer/testnet/tx/63fe6e724a477cacd9dc21a9a91f147b436043088790b8a99b5e0280875af3be) |
| 6 | Alice re-arms; her used order still fails (Soroban spent its nonce) | [`7f0d85f3…f691`](https://stellar.expert/explorer/testnet/tx/7f0d85f3b8723fc608aa72e8f88833ffa58776811174707219610ff29c8ff691) |
<!-- facts:end -->

**On mainnet.** A refusal needs a run: in Blend v2 the 90% cap only limits
borrowing, and a withdrawal fails only when it would take utilization to 100%
([`submit.rs:183`](https://github.com/blend-capital/blend-contracts-v2/blob/0bf9b74d22affa230554c0422d29936011c61e75/pool/src/pool/submit.rs#L183),
[`actions.rs:328`](https://github.com/blend-capital/blend-contracts-v2/blob/0bf9b74d22affa230554c0422d29936011c61e75/pool/src/pool/actions.rs#L328)).
The clearest liquidity shock we know of on Blend v2 is the YieldBlox drain
of 22 February 2026, when one account borrowed against a bad price (first
borrow:
[`01c2ba75…7b8b`](https://stellar.expert/explorer/public/tx/01c2ba7553c2e22d64adca8849a30f296c76fcd91f49a2eca383113d7d307b8b)).
We replayed that pool's USDC reserve ledger by ledger against a guard's rule:

<!-- facts:begin yieldblox -->
| 22 February 2026 (UTC) | ledger | YieldBlox USDC utilization | free to withdraw |
|---|---|---|---|
| 00:20:50, attacker's first borrow | [61340371](https://stellar.expert/explorer/public/ledger/61340371) | 80.54% | |
| **00:22:09, a 90% guard would fire** | [61340384](https://stellar.expert/explorer/public/ledger/61340384) | 93.90% | **$456,300** |
| 01:41:07, the door shuts | [61341200](https://stellar.expert/explorer/public/ledger/61341200) | 99%+ | $22 at the lowest, behind $7.02M of deposits |

Read from every change of the reserve's `ResData` entry over 44,844 ledgers (0 missing), the same numbers the guard reads.
It stayed at 99% or more for 0.7 hours. A 90% guard had **79 minutes**; the cash free at its line was far less than
the deposits, so it gets the first depositors out, not all of them ([full timeline](../analysis/exposure/yieldblox/RESULT.md)).
<!-- facts:end -->

**Then we replayed today's pool.** `npm run fork` copies the mainnet ledger
entries a run on the Fixed v2.1 USDC reserve touches (Blend's deployed pool,
backstop and factory, the USDC contract, real depositors' positions and
balances) into a local Soroban test, deploys Earn Guard beside them and drains
the reserve. Nothing is sent to mainnet and no funds are needed
([test](../contracts/earn-guard/tests/mainnet_fork.rs), [snapshot builder](../scripts/fork-snapshot.ts)).

<!-- facts:begin fork -->
| in the fork of mainnet ledger [66233902](https://stellar.expert/explorer/public/ledger/66233902) (2026-12-28 12:29 UTC) | Fixed v2.1 USDC utilization |
|---|---|
| start: the pool as it was on mainnet | 85.87% |
| a real depositor with $262.61 of USDC in the pool arms a 90% order | |
| the largest debt-free holder in the pool, a contract account, withdraws $1,300,000 in $100,000 steps | 90.09% |
| **the order fires: $262.61 back to the depositor's own account** | 90.09% |
| the holder keeps withdrawing; Blend first refuses after $3,900,000 | 99.93% |
| **a second real depositor with $265.43 and no order asks for everything: refused, 1207** | 99.99% |

26 ledger entries, read from mainnet in one call, run under Blend's deployed code; Earn Guard is the only code not from mainnet.
Signatures are mocked (the [unit tests](../contracts/earn-guard/src/test.rs) check them), the local host runs protocol 25 where mainnet runs 30,
and one holder leaving stands in for a run. The cast came from the 140 pool positions the [depositor scan](../analysis/exposure/README.md) had found;
no address is singled out here; all three are in the [fixture](../contracts/earn-guard/tests/fixtures/mainnet-fixed.txt).
<!-- facts:end -->

We also scanned the hours after it, and the same hours a week earlier as a
control, for withdrawals Blend refused on chain. The criterion was committed
before the run.

<!-- facts:begin killtest -->
| window | ledgers scanned | Blend withdraw calls | failed on chain | refused with 1207 |
|---|---|---|---|---|
| YieldBlox drain, 2026-02-22 | 1530 (missing 0) | 223 | 5 | 0 |
| control, 2026-02-15 | 1530 (missing 0) | 58 | 0 | 0 |

Verdict against the criterion written before the run: **FAIL** ([RESULT.md](../killtests/refused-withdrawals/RESULT.md)).

A second test read all 7,761 ledgers (0 missing) of the six longest spells when Varial Earn's pool was at 99% or more: 9 withdraw calls on that pool, 0 failed, 0 refused with 1207. Verdict: **FAIL** ([RESULT.md](../killtests/varial-pool/RESULT.md)).
<!-- facts:end -->

## The pool behind Varial Earn

A Blend lender can only withdraw cash that borrowers have not taken. When
utilization approaches 100%, withdrawals start to fail with Blend error
`1207 InvalidUtilRate`. Varial's own wallet code names this case:
[`BLEND_ERROR_INVALID_UTIL_RATE = 1207`](https://github.com/stellar/freighter/blob/5a67fd84b55d79dbef43d8d4649eca59b5a9fd0a/extension/src/popup/helpers/blendWithdraw.ts#L12-L13),
"the withdrawal would push utilization past the cap". Whoever leaves first gets out. Everyone else
waits for borrowers to repay.

<!-- facts:begin mainnet -->
The live mainnet pool that Varial Earn deposits into, read at mainnet ledger
[66287895](https://stellar.expert/explorer/public/ledger/66287895) on 2026-12-31 15:30 UTC
(`npm run evidence` regenerates this table; `npm run snapshot` prints the same reads):

| [Fixed v2.1](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO) USDC reserve | value |
|---|---|
| supplied | $28.59M |
| borrowed | $23.82M |
| free to withdraw | $4.77M |
| utilization | 83.3% (borrow cap 90%) |
| backstop queued for withdrawal | 22.1% |
| pool status | active |
<!-- facts:end -->

<!-- facts:begin exposure -->
Who is behind the free cash, read from every `Positions` change in the pool over 60 days
(2026-10-29 to 2026-12-27) and each depositor's position at mainnet ledger 66234148:

| Fixed v2.1 USDC | value |
|---|---|
| depositors found | 63, holding $27.71M (**99.98%** of the reserve) |
| largest 1 / 5 / 10 | $13.86M / $27.41M / $27.60M |
| **largest depositors whose USDC exceeds the $3.92M free** | **1**; the other 62 hold $13.85M |
| depositors under $1,000 / under $10,000 | 38 / 48 |
| utilization since the reserve passed $1M (2026-12-11, 403.1 hours) | at or above 85% for **95.6% of the time**; 1.5 hours at or above 90%; peak 90.10% (the borrow cap is 90%) |
| before that, with at most $361,709 supplied | 99% or more on 6 days; peak 100.00% with $41,884 supplied |

So one depositor holds more than all the free cash. If it leaves first, the other 62, 38 of them with under $1,000, wait for borrowers to repay. Borrowers cannot take the reserve past its 90% cap, so above 90% it is depositors leaving (or, slowly, accrued interest) that moves it.

[Method, every address and amount](../analysis/exposure/RESULT.md).
<!-- facts:end -->

### When it ran dry

The same pool, while it was small, spent these spells at 99% or more:

<!-- facts:begin spells -->
| 99% or more from (UTC) | until | minutes | lent out just before | least cash free | supplied |
|---|---|---|---|---|---|
| 2026-11-02 07:36, ledger [65263838](https://stellar.expert/explorer/public/ledger/65263838) | 2026-11-02 12:09, ledger [65267114](https://stellar.expert/explorer/public/ledger/65267114) | 273 | 89.03% | $0.01 | $46,495 |
| 2026-11-02 12:38, ledger [65267470](https://stellar.expert/explorer/public/ledger/65267470) | 2026-11-02 13:02, ledger [65267754](https://stellar.expert/explorer/public/ledger/65267754) | 23.7 | 95.47% | $0.00 | $41,884 |
| 2026-11-10 15:28, ledger [65407688](https://stellar.expert/explorer/public/ledger/65407688) | 2026-11-10 15:54, ledger [65408007](https://stellar.expert/explorer/public/ledger/65408007) | 26.6 | 95.99% | $260.71 | $42,482 |
| 2026-11-10 22:03, ledger [65412432](https://stellar.expert/explorer/public/ledger/65412432) | 2026-11-10 23:31, ledger [65413486](https://stellar.expert/explorer/public/ledger/65413486) | 87.8 | 94.97% | $162.28 | $40,996 |
| 2026-11-30 14:29, ledger [65752570](https://stellar.expert/explorer/public/ledger/65752570) | 2026-11-30 14:29, ledger [65752579](https://stellar.expert/explorer/public/ledger/65752579) | 0.8 | 89.98% | $90.02 | $36,833 |
| 2026-12-03 06:51, ledger [65798913](https://stellar.expert/explorer/public/ledger/65798913) | 2026-12-03 09:55, ledger [65801121](https://stellar.expert/explorer/public/ledger/65801121) | 184 | 89.96% | $58.69 | $53,450 |
| 2026-12-03 11:15, ledger [65802082](https://stellar.expert/explorer/public/ledger/65802082) | 2026-12-03 11:23, ledger [65802177](https://stellar.expert/explorer/public/ledger/65802177) | 7.9 | 98.64% | $0.02 | $53,154 |
| 2026-12-04 20:10, ledger [65825779](https://stellar.expert/explorer/public/ledger/65825779) | 2026-12-04 20:10, ledger [65825782](https://stellar.expert/explorer/public/ledger/65825782) | 0.3 | 84.16% | $0.01 | $52,783 |
| 2026-12-06 12:10, ledger [65854575](https://stellar.expert/explorer/public/ledger/65854575) | 2026-12-06 12:11, ledger [65854589](https://stellar.expert/explorer/public/ledger/65854589) | 1.2 | 83.72% | $208.54 | $52,722 |
| 2026-12-06 12:19, ledger [65854681](https://stellar.expert/explorer/public/ledger/65854681) | 2026-12-06 13:11, ledger [65855301](https://stellar.expert/explorer/public/ledger/65855301) | 51.7 | 83.72% | $416.83 | $52,931 |
<!-- facts:end -->

This shows that the cash in this pool has run out, several times. It does not
show that a guard would have helped: where the "just before" column is under
90%, a single ledger took the pool past the line and past 99% together, and a
90% order had nothing to act on. A lower line gives more warning. We also
looked for depositors refused during the six longest spells and found none
([second kill test](../killtests/varial-pool/RESULT.md)).

### What moves it past 90%

Borrowers cannot push utilization past the 90% cap. Above 90%, it rises
only as lenders leave (and slowly as interest accrues on the loans). A guard
set at 90% therefore fires on the first sign of a run, while there is still
cash to take.

Earn users are not watching utilization charts. Earn Guard watches for them.

## What it costs

<!-- facts:begin fees -->
| on testnet | fee |
|---|---|
| arming on the live guard, median of the last 20 | **0.0893 XLM** |
| an exit, paid by the keeper, median on the live guard | 0.0024 XLM |
| the very first arming on a new guard ([`9b856ec7…e264`](https://stellar.expert/explorer/testnet/tx/9b856ec735c8bdb22fd200e4a71285bac69d2bb6bf01406265fdf248573ee264)) | 51.62 XLM, of which 51.62 is storage rent |
| the same depositor arming again 30 seconds later ([`7f0d85f3…f691`](https://stellar.expert/explorer/testnet/tx/7f0d85f3b8723fc608aa72e8f88833ffa58776811174707219610ff29c8ff691)) | 0.0843 XLM |

Arming keeps the guard contract and its code alive for about 120 days. Whoever arms first pays for that, and so
does whoever arms when under 30 days are left; everyone in between pays only for their own entry. The rent is read from each transaction's own
metadata (`node scripts/fees.ts`). Mainnet fees are not measured: the guard is not deployed there.
<!-- facts:end -->

## What each Stellar component did, in numbers

<!-- facts:begin numbers -->
| Stellar component | what it does here | measured |
|---|---|---|
| Soroban authorization entry | the exit order: one signature covers `exit` and Blend's `submit` | signed once; reuse refused (demo step 6) |
| Soroban contract (Earn Guard) | stores the policy, re-reads the pool, gates the exit | arm fee 0.0843 XLM, plus 51.62 XLM of storage rent paid once by the first person on a new guard; exit fee 0.0047 XLM, paid by the keeper |
| Blend v2 pool `submit` | moves the USDC straight from the pool to the depositor | 0.00 → 50.00 USDCx in one transaction |
| Blend pool factory `is_pool` | `arm` accepts only pools Blend itself deployed | mainnet Fixed v2.1: true |
| Network config `max_entry_ttl` | caps how long a signed order can stay valid | 3,110,400 ledgers, about 180 days |
<!-- facts:end -->

## Same bytes as mainnet

All code in this repository was written inside the window, from the first
commit in the [README](../README.md#built-during-the-hackathon). The only pre-existing material is
[vendor/blend-v2](../vendor/blend-v2): Blend's v2 wasm files, copied unchanged
from the `blend-contract-sdk` 2.25.0 crate under Blend's MIT license
(compatible with this repo's MIT license). Their hashes, and the mainnet
contracts that run the same bytes:

<!-- facts:begin hashes -->
| contract | sha256 in this repo | mainnet contract running it | match |
|---|---|---|---|
| Blend pool ([vendor/blend-v2/pool.wasm](../vendor/blend-v2/pool.wasm)) | `a41fc53d6753b6c0…` | [`CBAKAZUE…`](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO) | yes |
| Blend backstop ([vendor/blend-v2/backstop.wasm](../vendor/blend-v2/backstop.wasm)) | `c1f4502a757e25c6…` | [`CCS4AZ5O…`](https://stellar.expert/explorer/public/contract/CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ) | yes |
| Blend pool_factory ([vendor/blend-v2/pool_factory.wasm](../vendor/blend-v2/pool_factory.wasm)) | `31328050548831f6…` | [`CACUXRNB…`](https://stellar.expert/explorer/public/contract/CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL) | yes |
| Earn Guard ([artifacts/earn_guard.wasm](../artifacts/earn_guard.wasm)) | `8e1d623ddb5ff8c5…` | not deployed on mainnet | rebuild: `npm run build:contracts`; CI compares |
<!-- facts:end -->

## Clean-clone run

From a fresh clone: `npm ci && npm run demo`. On a clean GitHub runner this
took **167 s** from `npm ci` to the finished demo against public testnet
([run](https://github.com/Dydex/earnguard/actions/runs/52277639381),
[workflow](../.github/workflows/fresh-clone.yml)). Node 24; no Rust toolchain is
needed, because the demo deploys the committed wasm files.
