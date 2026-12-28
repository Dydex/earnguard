# Earn Guard

**Stop-loss orders for Blend deposits on Stellar: sign once, and when the pool
runs short of cash a keeper sends your deposit back to your own wallet.**

**[Live app](https://earnguard.vercel.app)** · [Try to break it](https://earnguard.vercel.app/#break) · [Mainnet fork test](contracts/earn-guard/tests/mainnet_fork.rs) · [Depositor scan](analysis/exposure/RESULT.md) · [SDK](sdk/README.md) · [Security reviews](docs/security-reviews.md) · [Kill test](killtests/refused-withdrawals/README.md) · [Facts file](facts.json) · Demo video: not recorded yet

<img src="docs/exit.png" width="560" alt="The live app after a run: the testnet pool is at about 92% utilization, 0.00 USDCx is left in the pool, 100.00 USDCx is back in the wallet, and the keeper log shows the exit">

**For judges, about three minutes, no wallet and nothing to install:**

1. Open the [live app](https://earnguard.vercel.app/#play) and press **Autopilot**. A test key deposits, sets a 90% line, signs one exit order and starts a run. The deposit comes back on its own.
2. Press **[Run every attack](https://earnguard.vercel.app/#break)**. You are the keeper, holding real signed orders. Try to steal, resize or replay them.
3. Or do step 1 by hand, close the tab after signing, start the run from another window, and come back.

You set when you want out: how much of the pool is lent out, how much of its
backstop is queued to leave, or the pool being put on ice. You sign one
Soroban authorization entry. Any keeper can submit it, but the guard re-reads
the pool in the same transaction and refuses unless your condition is met, and
the money can only go to you.

<!-- facts:begin headline -->
- **It works, on testnet:** a guarded depositor got 50.00 USDCx back when the pool crossed her 90% line ([`e52123ed…9479`](https://stellar.expert/explorer/testnet/tx/e52123ed804533e28a3fec413564e8dea43e11b493f862e12750c6d856fd9479)). An unguarded depositor who signed a withdrawal at the same moment was refused by Blend, error 1207 ([`63fe6e72…f3be`](https://stellar.expert/explorer/testnet/tx/63fe6e724a477cacd9dc21a9a91f147b436043088790b8a99b5e0280875af3be)). The pool runs Blend's mainnet contract code.
- **It works on mainnet's real state:** in a local replay, the guard took a real depositor's position out at 90.09%, and Blend refused a same-size depositor without one ([fork test](contracts/earn-guard/tests/mainnet_fork.rs)).
- **Why it matters:** the pool behind Varial Earn holds $27.77M of USDC, 85.7% of it lent out. One depositor holds $13.86M, more than the $3.92M that was free when we scanned it ([scan](analysis/exposure/RESULT.md)).
- **What we did not find:** a mainnet victim. We looked for refused withdrawals after February's YieldBlox drain and found **0 in 223**, so our own [kill test](killtests/refused-withdrawals/RESULT.md) says FAIL. Wallets that simulate first would hide a refusal, but we cannot show that.
<!-- facts:end -->

Status, 2026-12-28: testnet only. The guard is not deployed on mainnet, it
has no outside users yet, and no review round has been run.

### Do not take our word for it

<!-- facts:begin verify -->
| To check | Do this |
|---|---|
| You want to see it first | the live app shows the whole flow in about two minutes; the demo video is not recorded yet |
| It's deployed | guard [`CAPOQX6G…QKIG`](https://stellar.expert/explorer/testnet/contract/CAPOQX6GJBOBDJSEXINZ7DEHV2ISYTTKSON6FWZ2FMJERN4YMQTUQKIG) (live app) and [`CCLTEJO6…3TRZ`](https://stellar.expert/explorer/testnet/contract/CCLTEJO6ZR4JSYOJB664EBKO3ZAHMHER2UGWHTWHNXHEJZQRFAQ63TRZ) (recorded run), both running `artifacts/earn_guard.wasm` (sha256 `8e1d623ddb5ff8c5…`, compared against testnet: playground ✓, demo ✓). `npm run build:contracts` rebuilds it; CI compares the rebuilt bytes. |
| The mechanism fires | keeper exit [`e52123ed…9479`](https://stellar.expert/explorer/testnet/tx/e52123ed804533e28a3fec413564e8dea43e11b493f862e12750c6d856fd9479) and the twin's refusal [`63fe6e72…f3be`](https://stellar.expert/explorer/testnet/tx/63fe6e724a477cacd9dc21a9a91f147b436043088790b8a99b5e0280875af3be) |
| Try it yourself | open https://earnguard.vercel.app, click *Use a burner key*, run the five steps, close the tab if you like, then press **92%**: the hosted keeper sends your USDCx back |
| The keeper cannot misuse an order | `npm run attack`, or *Run every attack* on the live app: 8 of 8 attacks with real signed orders refused by the live contracts with the expected error; the unchanged order goes through (simulated 2026-12-28, nothing sent) |
| It works on mainnet's real state | `npm run fork`: Blend's deployed code and real positions, copied from mainnet ledger [66233902](https://stellar.expert/explorer/public/ledger/66233902), run locally with the guard ([what happens](#the-first-case)) |
| It keeps working | the [canary workflow](.github/workflows/canary.yml) hands a two-rung order to the live app's keeper, starts a run, and only watches the chain. Scheduled twice an hour; GitHub often runs schedules late ([every run](https://github.com/Dydex/earnguard/actions/workflows/canary.yml)) |
| Tests pass | `cargo test` (21 tests, one of them the mainnet fork; the trip rule is checked over 14,112 edge combinations) |
| The evidence reproduces | `npm run demo` replays the whole run on testnet; `npm run evidence` re-reads mainnet and rewrites every number in this README |
| The reviews are real | none were run: [docs/security-reviews.md](docs/security-reviews.md) says so and lists what the tests cover |
<!-- facts:end -->

**Facts at a glance**

<!-- facts:begin glance -->
- **Theme:** open (Stellar Hacks: Full Orbit) · **network:** Stellar testnet; mainnet read-only
- **Live app:** https://earnguard.vercel.app · guard [`CAPOQX6G…QKIG`](https://stellar.expert/explorer/testnet/contract/CAPOQX6GJBOBDJSEXINZ7DEHV2ISYTTKSON6FWZ2FMJERN4YMQTUQKIG) · pool [`CBU3BACU…FNL4`](https://stellar.expert/explorer/testnet/contract/CBU3BACU7SV6KPB4FYNNSRISUPLE6GO3LQTQRSPH3YLZRAGFW52MFNL4)
- **Recorded run:** guard [`CCLTEJO6…3TRZ`](https://stellar.expert/explorer/testnet/contract/CCLTEJO6ZR4JSYOJB664EBKO3ZAHMHER2UGWHTWHNXHEJZQRFAQ63TRZ), 2026-12-28 ([deployments/testnet.json](deployments/testnet.json))
- **Same bytes as mainnet:** Blend pool, backstop and factory wasm hashes match mainnet: pool ✓, backstop ✓, pool_factory ✓
- **Tests:** 21 passing, 0 failing (`cargo test`; 19 on the guard, run against Blend's real v2 wasm)
- **Security:** no review round, no paid audit ([docs/security-reviews.md](docs/security-reviews.md))
- **Partners:** Blend (protocol the guard acts on) and Varial Earn (the pool it targets) are named, not partners. No partner integrations.
- **Built:** all code written from 2026-12-24 (first commit `08f9441`), inside the window; 83 commits on 2026-12-24, 2026-12-27, 2026-12-28
- **Toolchain:** Rust 1.100.1 (rust-toolchain.toml), soroban-sdk 25, Node ≥ 22.18, @stellar/stellar-sdk 17
<!-- facts:end -->

Every number above and below comes from [facts.json](facts.json), which
`npm run evidence` regenerates from the chain, the tests and the repo.

## The first case

<!-- facts:begin first-case -->
Recorded 2026-12-28 by `npm run demo` on our own testnet deployment of Blend v2
(same pool, backstop and factory bytes as mainnet). Every row is a transaction you can open.

| step | what happened | check |
|---|---|---|
| 1 | Alice arms a guard at 90% utilization and signs one exit order (arm fee 51.6242 XLM) | [`9b856ec7…e264`](https://stellar.expert/explorer/testnet/tx/9b856ec735c8bdb22fd200e4a71285bac69d2bb6bf01406265fdf248573ee264) |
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
the deposits, so it gets the first depositors out, not all of them ([full timeline](analysis/exposure/yieldblox/RESULT.md)).
<!-- facts:end -->

**Then we replayed today's pool.** `npm run fork` copies the mainnet ledger
entries a run on the Fixed v2.1 USDC reserve touches (Blend's deployed pool,
backstop and factory, the USDC contract, real depositors' positions and
balances) into a local Soroban test, deploys Earn Guard beside them and drains
the reserve. Nothing is sent to mainnet and no funds are needed
([test](contracts/earn-guard/tests/mainnet_fork.rs), [snapshot builder](scripts/fork-snapshot.ts)).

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
Signatures are mocked (the [unit tests](contracts/earn-guard/src/test.rs) check them), the local host runs protocol 25 where mainnet runs 30,
and one holder leaving stands in for a run. The cast came from the 140 pool positions the [depositor scan](analysis/exposure/README.md) had found;
no address is singled out here; all three are in the [fixture](contracts/earn-guard/tests/fixtures/mainnet-fixed.txt).
<!-- facts:end -->

We also scanned the hours after it, and the same hours a week earlier as a
control, for withdrawals Blend refused on chain. The criterion was committed
before the run.

<!-- facts:begin killtest -->
| window | ledgers scanned | Blend withdraw calls | failed on chain | refused with 1207 |
|---|---|---|---|---|
| YieldBlox drain, 2026-02-22 | 1530 (missing 0) | 223 | 5 | 0 |
| control, 2026-02-15 | 1530 (missing 0) | 58 | 0 | 0 |

Verdict against the criterion written before the run: **FAIL** ([RESULT.md](killtests/refused-withdrawals/RESULT.md)).
<!-- facts:end -->

## Why: the problem

A Blend lender can only withdraw cash that borrowers have not taken. When
utilization approaches 100%, withdrawals start to fail with Blend error
`1207 InvalidUtilRate`. Varial's own wallet code names this case:
[`BLEND_ERROR_INVALID_UTIL_RATE = 1207`](https://github.com/stellar/freighter/blob/5a67fd84b55d79dbef43d8d4649eca59b5a9fd0a/extension/src/popup/helpers/blendWithdraw.ts#L12-L13),
"the withdrawal would push utilization past the cap". Whoever leaves first gets out. Everyone else
waits for borrowers to repay.

<!-- facts:begin mainnet -->
The live mainnet pool that Varial Earn deposits into, read at mainnet ledger
[66235833](https://stellar.expert/explorer/public/ledger/66235833) on 2026-12-28 15:11 UTC
(`npm run evidence` regenerates this table; `npm run snapshot` prints the same reads):

| [Fixed v2.1](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO) USDC reserve | value |
|---|---|
| supplied | $27.77M |
| borrowed | $23.80M |
| free to withdraw | $3.97M |
| utilization | 85.7% (borrow cap 90%) |
| backstop queued for withdrawal | 6.6% |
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

[Method, every address and amount](analysis/exposure/RESULT.md).
<!-- facts:end -->

Borrowers cannot push utilization past the 90% cap. Above 90%, it rises
only as lenders leave (and slowly as interest accrues on the loans). A guard
set at 90% therefore fires on the first sign of a run, while there is still
cash to take.

Earn users are not watching utilization charts. Earn Guard watches for them.

## The open problem this answers

Varial Earn, the earn feature in Stellar's own wallet, already has a name for
the moment a depositor asks too late:
[`blendWithdraw.ts`, lines 12–13](https://github.com/stellar/freighter/blob/5a67fd84b55d79dbef43d8d4649eca59b5a9fd0a/extension/src/popup/helpers/blendWithdraw.ts#L12-L13)
(commit of 2026-12-22) defines `BLEND_ERROR_INVALID_UTIL_RATE = 1207`, "the
withdrawal would push utilization past the cap". The wallet can only report
that error after the fact. Nothing on Stellar acts before it.

## Prior art

Scoped to work published before the hackathon window opened (2026-12-14).
Search method: GitHub repository and code search for Blend with alert,
withdraw, stop-loss, auto-exit and keeper, plus the Stellar community
directories, on 2026-12-23 and again on 2026-12-27.

| project | what it does | how Earn Guard differs |
|---|---|---|
| [JennyT3/Beacon](https://github.com/JennyT3/Beacon) (created 2025-06-25) | Telegram alerts for Blend borrowers close to liquidation | alerts a human; Earn Guard acts, for depositors, with no one awake |
| [alinobrasil/blend_alerts](https://github.com/alinobrasil/blend_alerts) (created 2023-10-09) | Telegram alerts for Blend positions | same: an alert, not an exit |
| Varial Earn's own withdraw flow ([`useSubmitEarnWithdraw.tsx`](https://github.com/stellar/freighter/blob/5a67fd84b55d79dbef43d8d4649eca59b5a9fd0a/extension/src/popup/components/earn/EarnWithdrawSubmit/hooks/useSubmitEarnWithdraw.tsx)) | the depositor withdraws by hand and is told when Blend refuses with 1207 | the status quo Earn Guard improves on: the exit is signed in advance and fires on its own |

Entries in this same hackathon work on neighbouring problems, all
borrower- or pool-side: SohamJuneja/parachute (created 2026-12-17) and
DarkFlamerDev/liqward (2026-12-25) protect borrowers from liquidation, and
Dakshhhhh-ops/firebreak (2026-12-15) lets anyone pause borrowing on a bad
oracle price. We found no depositor-side exit, inside the window or before it.

## How it works

```
depositor                         chain                              keeper (anyone)
─────────                         ─────                              ───────────────
arm(user, pool, policy)  ───────▶ EarnGuard stores the policy
sign exit order (offline) ─────────────────────────────────────────▶ holds the order

                                  pool crosses a threshold
                                                                     guard.check() == tripped
                                  guard.exit(user, pool, c, s) ◀──── submits order, pays fee
                                    ├─ re-reads the pool, refuses if calm
                                    ├─ keeps the policy until the position is empty
                                    └─ pool.submit(user, user, user, [withdraw c, s])
                                         └─ USDC ─▶ user's wallet
```

The exit order is a single Soroban authorization entry covering exactly this
tree:

```
EarnGuard.exit(user, pool, collateral, supply)
  └─ BlendPool.submit(from=user, spender=user, to=user, [WithdrawCollateral, Withdraw])
```

Because the user's signature covers every argument of both calls:

- **The money can only go to the user.** `to = user` is part of the signed
  call. A keeper that changes it invalidates the signature.
- **The amount is fixed.** Changing the amounts, or pointing the order at
  someone else, fails authorization (tested).
- **The keeper cannot pick the moment.** `exit` re-reads utilization, the
  backstop queue and the pool status on chain in the same transaction. If the
  pool is calm, it reverts with `NotTripped`.
- **Each order works once.** The policy is cleared on success, and Soroban
  spends the order's nonce. Re-arming does not revive an old order (shown in
  the demo, step 8).
- **The guard holds nothing.** No admin, no upgrade path, no custody. Funds
  move directly from the pool to the user. The guard only acts as a
  condition gate. It is bound at deploy time to one Blend backstop and pool
  factory, and only accepts pools that factory created (`is_pool`).

Deposits made through Varial Earn sit in Blend's *collateral* bucket
(`SupplyCollateral`). Plain Blend deposits sit in *supply*. An order can
withdraw from either or both. A bucket the user doesn't use is signed as `0`,
because Blend rejects a withdrawal from an empty bucket (`1217`).

## The hard parts

- **The exit order can't come from simulation.** The usual way to get a
  Soroban authorization entry is to simulate the call, but `exit` reverts
  while the pool is calm, so there is nothing to simulate at signing time.
  [keeper/order.ts](keeper/order.ts) builds the
  `SorobanAuthorizedInvocation` tree for `exit` → `submit` by hand and signs
  it with `authorizeInvocation`. The contract tests use the exact same tree
  with no `mock_all_auths` (`exits_to_user_when_utilization_trips`).
- **Empty buckets.** Blend refuses a withdrawal from a bucket the user does
  not hold (error 1217), and Varial Earn deposits sit in *collateral*, not
  *supply*. So `exit` takes both amounts and leaves out a zero one
  (`plain_supply_bucket_is_withdrawn_too`, `both_buckets_in_one_exit`).
- **"Everything" without overflow.** `WITHDRAW_ALL = i64::MAX`: Blend caps a
  withdrawal at the balance, and `i128::MAX` would overflow its b-token maths
  after a bad-debt write-down.
- **When to fire.** The 90% cap stops borrowers, so above 90% utilization
  rises only as lenders leave (and slowly as interest accrues). A guard at
  90% therefore fires on the first sign of a run while cash is still free.
  It does not promise a full exit: if free cash is already smaller than the
  position, a smaller order still goes through
  (`smaller_tranche_still_exits_when_liquidity_is_short`), and a ladder of
  them fires rung by rung
  (`ladder_of_orders_fires_in_turn_and_disarms_when_empty`).

## What each Stellar component did, in numbers

<!-- facts:begin numbers -->
| Stellar component | what it does here | measured |
|---|---|---|
| Soroban authorization entry | the exit order: one signature covers `exit` and Blend's `submit` | signed once; reuse refused (demo step 6) |
| Soroban contract (Earn Guard) | stores the policy, re-reads the pool, gates the exit | arm fee 51.6242 XLM; exit fee 0.0047 XLM, paid by the keeper |
| Blend v2 pool `submit` | moves the USDC straight from the pool to the depositor | 0.00 → 50.00 USDCx in one transaction |
| Blend pool factory `is_pool` | `arm` accepts only pools Blend itself deployed | mainnet Fixed v2.1: true |
| Network config `max_entry_ttl` | caps how long a signed order can stay valid | 3,110,400 ledgers, about 180 days |
<!-- facts:end -->

## How it meets each judging criterion

- **Working product (30):** the live app runs the full flow on testnet with a
  burner key or Freighter; `npm run demo` replays it end to end from a clean
  clone; the recorded run above links every transaction.
- **Innovation (25):** the first depositor-side exit on Blend that fires on
  its own: a pre-signed, self-only Soroban authorization entry gated by an
  on-chain check, so the keeper can be anyone and still can't misuse it.
- **Market fit (25):** the pool behind Varial Earn holds the USDC in the
  table above, and Varial already handles the refusal case in its code. We
  have no outside users and found no mainnet refusal yet (kill test above),
  so the case rests on exposure, not on losses.
- **Code quality (20):** a small contract with no admin and no custody, tests
  on Blend's real wasm including attack cases, pinned toolchain, CI, and a
  facts file that keeps the README honest.

## Security and testing

No review round and no paid audit: [docs/security-reviews.md](docs/security-reviews.md)
says so, lists the attacks the tests cover with the attacker's profit (zero
in every case, because the order fixes the recipient), and states what the
tests do not cover.

## For judges

Requirements: Node ≥ 22.18 (runs TypeScript directly). Rust is optional, only
needed to rebuild the contracts.

```sh
npm install
npm run demo          # deploys everything fresh on testnet and plays the scenario
npm run snapshot      # read-only: the guard's formula against the live mainnet pool
cargo test            # contract tests against Blend's real v2 wasm (needs Rust)
npm run typecheck
npm run test:keeper   # the hosted keeper's watch loop
npm run attack        # try to misuse real signed orders on the live guard (simulated)
npm run evidence      # re-read mainnet and rewrite every number in this README
```

The demo creates its own friendbot accounts and needs no keys or config.
It deploys a full Blend v2 stack from [vendor/blend-v2](vendor/blend-v2)
(pool, backstop and pool factory byte-identical to mainnet v2.1), plus a
demo price feed and Earn Guard. Then:

1. Alice and Bob each deposit 50 USDCx as collateral, Varial Earn style, and
   a lender deposits 900.
2. Alice arms a guard at 90% utilization and signs an exit order. Bob does
   nothing.
3. A borrower takes 850 (85%). The keeper sees `Calm`.
4. The borrower takes 70 more (92%). The keeper submits Alice's order, and
   she gets 50.00 USDCx back.
5. Bob signed a full withdrawal at the same moment. It lands after Alice's
   exit and is refused on chain by Blend with `InvalidUtilRate` (1207).
   His money is stuck.
6. Alice re-arms. Her old order is still dead because its nonce is spent.

### Playground (web UI)

Live on testnet: **https://earnguard.vercel.app** (no install, burner key or
Freighter). To run it yourself:

```sh
npm run app           # http://localhost:8787
```

![Earn Guard playground after the keeper fired](docs/playground.png)

The top panel reads the live mainnet pool. The bottom panel is a testnet
pool running the same Blend contract bytes. Click *Use a burner key* (or
connect Freighter on testnet) and go through the five steps: set up, get
USDCx, deposit, arm, sign. Then push borrower demand to 85%, where the
keeper holds, and to 92%, where your USDCx comes back.

Your browser hands the signed exit order to the hosted keeper once, and you
can close the page. The keeper ([app/watch.ts](app/watch.ts)) checks the pool
about every 10 seconds for the first 15 minutes, then less often (every 15
minutes at most after a day), and submits the order once the guard says the
pool has tripped. The page learns about the exit from the guard's events on
chain, not from the server. The server never sees your key: deposits, policies
and exit orders are signed in the browser. `npm run keeper` runs a keeper of
your own over a folder of orders.

The pool is shared. A run is set back to calm after about four minutes, unless
someone has moved the pool since.

On first start the local server deploys its own Blend stack and keeps the
deployer, borrower and keeper keys in `.playground/state.json`. These are
testnet keys, git-ignored.

The burner path is tested end to end in headless Chrome. The Freighter path
uses the same code with Freighter's `signTransaction` and `signAuthEntry`.

#### Hosting it on Vercel

`npm run vercel-build` writes Vercel's Build Output (`.vercel/output`): the
web UI as static files and one bundle ([app/core.ts](app/core.ts), entry
[app/vercel.ts](app/vercel.ts)) that runs as two Node functions. `api` serves
the page. `keeper` has no public URL: each signed order is a message on
[Vercel Queues](https://vercel.com/docs/queues), and `keeper` tries it and
queues it again until it fires, expires or is disarmed. There is no database.
The bundle reads the deployment's public addresses
from [deployments/playground.json](deployments/playground.json) and three
testnet keys from environment variables:

| variable | role |
|---|---|
| `EG_DEPLOYER_SECRET` | issuer of the demo USDCx and COLLx, pays the faucet |
| `EG_BORROWER_SECRET` | the borrower the stress buttons move |
| `EG_KEEPER_SECRET` | pays the fee for each exit it submits |

The pool is shared, so visitors see each other's stress moves.

### Where to look

| path | what |
|---|---|
| [contracts/earn-guard/src/lib.rs](contracts/earn-guard/src/lib.rs) | the contract (~270 lines of code plus doc comments) |
| [contracts/earn-guard/src/test.rs](contracts/earn-guard/src/test.rs) | tests on Blend's real v2 pool, backstop and factory |
| [keeper/order.ts](keeper/order.ts) | building and signing an exit order by hand (simulation can't produce it: the call reverts while the pool is calm) |
| [keeper/keeper.ts](keeper/keeper.ts) | the keeper: `node keeper/keeper.ts <orders-dir>` |
| [scripts/lib/stack.ts](scripts/lib/stack.ts) | deploying Blend v2 on testnet from the wasms |
| [scripts/mainnet-snapshot.ts](scripts/mainnet-snapshot.ts) | the live mainnet check |
| [app/core.ts](app/core.ts), [app/web/](app/web/) | the playground: orders, faucet and stress API, and the browser UI that signs orders |
| [app/watch.ts](app/watch.ts), [app/attacks.ts](app/attacks.ts) | the hosted keeper's watch loop; the attacks the live app and `npm run attack` try |
| [scripts/evidence.ts](scripts/evidence.ts) | writes [facts.json](facts.json) and every generated block in this README |
| [killtests/refused-withdrawals](killtests/refused-withdrawals/README.md) | the mainnet kill test, its criterion and its result |

## Built during the hackathon

All code in this repository was written inside the window, from the first
commit listed under *Facts at a glance*. The only pre-existing material is
[vendor/blend-v2](vendor/blend-v2): Blend's v2 wasm files, copied unchanged
from the `blend-contract-sdk` 2.25.0 crate under Blend's MIT license
(compatible with this repo's MIT license). Their hashes, and the mainnet
contracts that run the same bytes:

<!-- facts:begin hashes -->
| contract | sha256 in this repo | mainnet contract running it | match |
|---|---|---|---|
| Blend pool ([vendor/blend-v2/pool.wasm](vendor/blend-v2/pool.wasm)) | `a41fc53d6753b6c0…` | [`CBAKAZUE…`](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO) | yes |
| Blend backstop ([vendor/blend-v2/backstop.wasm](vendor/blend-v2/backstop.wasm)) | `c1f4502a757e25c6…` | [`CCS4AZ5O…`](https://stellar.expert/explorer/public/contract/CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ) | yes |
| Blend pool_factory ([vendor/blend-v2/pool_factory.wasm](vendor/blend-v2/pool_factory.wasm)) | `31328050548831f6…` | [`CACUXRNB…`](https://stellar.expert/explorer/public/contract/CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL) | yes |
| Earn Guard ([artifacts/earn_guard.wasm](artifacts/earn_guard.wasm)) | `8e1d623ddb5ff8c5…` | not deployed on mainnet | rebuild: `npm run build:contracts`; CI compares |
<!-- facts:end -->

## Real vs mocked

| part | real | mocked, and why |
|---|---|---|
| Blend pool, backstop, pool factory | Blend's own v2 wasm, byte-identical to mainnet (table above) | deployed by us on testnet, so the demo can move utilization |
| USDC | real on mainnet (read-only) | testnet uses USDCx and BLNDx issued by the demo deployer, plus COLLx as collateral in the live app; the recorded run's borrower posts testnet XLM |
| Prices | – | an admin-set SEP-40 demo oracle ([contracts/demo-oracle](contracts/demo-oracle)); never for real funds |
| Borrower demand | real Blend borrows and repays | one demo borrower moved by the stress buttons |
| Keeper | real transactions, real fees | one hosted keeper, ours, or your own with `npm run keeper`; no keeper network |
| Mainnet numbers | live reads of the Fixed v2.1 pool | – |

## Limits, stated plainly

- **First out, not guaranteed out.** The guard gets you out early, not
  necessarily in full. If free liquidity is already smaller than your
  position, Blend refuses the full exit and the transaction reverts. You
  keep your policy and pay nothing. A smaller signed tranche can still go
  through (tested: `smaller_tranche_still_exits_when_liquidity_is_short`).
  The live app can sign a ladder (a third, a third, then the rest); the
  guard keeps the policy armed until the position is empty, so the rungs
  fire in turn (`ladder_of_orders_fires_in_turn_and_disarms_when_empty`).
  Each signed order still works once: Soroban spends its nonce.
- **Keeper liveness.** If no keeper is running, nothing happens. The live app
  relies on one hosted keeper, and it checks an order less often the longer
  it has been held. Anyone can
  run one, and an order is worthless to a keeper except as a service, so
  several keepers can hold the same order safely.
- **Order lifetime.** A signed order expires at a ledger the user chooses,
  at most the network's `max_entry_ttl`: 3,110,400 ledgers, about 180 days,
  read from testnet config (`network.max_entry_ttl_ledgers` in facts.json). The demo uses 30 days. The policy
  entry's TTL is extended to about 120 days on `arm`. Re-arming refreshes it,
  and so does any submitted transaction that reads it. A policy left alone
  for longer gets archived and must be restored or re-armed.
- **It moves the run earlier for guarded users.** That is the point for the
  user, and it is what an attentive depositor already does by hand. It does
  not add withdrawals that would not otherwise happen, and Blend's rate curve
  still responds to them.
- **Demo assets and prices.** On testnet, USDCx and BLNDx are tokens issued
  by the demo deployer, and prices come from an admin-set demo oracle. The
  oracle is a test fixture and must never be used with real funds.

## Run it

From a fresh clone: `npm ci && npm run demo`. On a clean GitHub runner this
took **167 s** from `npm ci` to the finished demo against public testnet
([run](https://github.com/Dydex/earnguard/actions/runs/52277639381),
[workflow](.github/workflows/fresh-clone.yml)). Node 24; no Rust toolchain is
needed, because the demo deploys the committed wasm files.

## Contract interface

```rust
fn __constructor(backstop: Address, pool_factory: Address)
fn arm(user, pool, policy: Policy)          // user auth
fn disarm(user, pool)                       // user auth
fn exit(user, pool, collateral: i128, supply: i128) -> i128   // user auth (pre-signed), anyone submits
fn check(user, pool) -> Reason              // Calm | Utilization | BackstopQueue | PoolOnIce
fn read(pool, asset) -> Reading             // util_bps, q4w_bps, status
fn policy(user, pool) -> Option<Policy>
struct Policy { asset, max_util_bps, max_q4w_bps, exit_on_ice }
```

`WITHDRAW_ALL = i64::MAX` leaves a bucket entirely, because Blend caps each
withdrawal at the balance. It is not `i128::MAX`, because that would overflow
Blend's b-token maths once `b_rate` drops after a bad-debt write-down.

For the mainnet Blend v2.1 deployment the constructor arguments are backstop
`CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ` and pool factory
`CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL`. The factory
returns `is_pool(Fixed v2.1) = true`. The guard is not deployed on mainnet.

## Layout

```
contracts/earn-guard   the guard (Soroban, soroban-sdk 25)
contracts/demo-oracle  SEP-40 price feed for the testnet pool
keeper/                exit orders and the keeper
app/                   playground API (core.ts), local server, Vercel entry, web UI
scripts/               testnet deploy, demo, mainnet snapshot
vendor/blend-v2        Blend's MIT-licensed v2 wasms, with hashes
artifacts/             built guard and oracle wasms used by the scripts
deployments/           the reference testnet run and the playground deployment
killtests/             the mainnet refused-withdrawal kill test (criterion, scanner, result)
docs/                  security reviews, screenshots
facts.json             every number the README quotes, with its source
```

Rebuild the wasms with `npm run build:contracts`, which runs cargo and copies
the output into `artifacts/`.

## Not affiliated

Earn Guard is not affiliated with or endorsed by Blend, Varial or
the Stellar Development Foundation. Mainnet numbers are read from Stellar's
public RPC; the kill test reads Stellar's public ledger archive on AWS
(AWS Public Blockchain Data).

## License

MIT. Blend wasms in `vendor/blend-v2` are © Blend, MIT.
