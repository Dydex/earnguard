# How it works, in detail

The short version is in the [README](../README.md).

## The flow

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
  [keeper/order.ts](../keeper/order.ts) builds the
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

## Handover: a way out of an empty pool

[contracts/handover](../contracts/handover/src/lib.rs) is a separate contract.
The guard does not depend on it, and did not change.

```
Handover.fill(pool, asset, sell, buy)          anyone submits
  ├─ refuses unless Blend would refuse the seller (NotStuck)
  ├─ BlendPool.submit(buyer)   buyer's cash in, as the buyer's own deposit
  ├─ BlendPool.submit(seller)  the same cash out, to Handover
  └─ pays the seller, and the buyer's fee, in the same call
```

Blend positions cannot be transferred, so the buyer does not receive yours. They
make a new deposit, and that cash pays you out.

The seller signs `Sell { seller, amount, collateral, max_fee_bps }` and the buyer
signs `Buy { buyer, lot, min_take, fee_bps }`, each with the pool and the asset.
Neither signature mentions the other side (`require_auth_for_args`), so an order
works with any counterparty and only inside `fill`
([keeper/handover.ts](../keeper/handover.ts)). The contract has no admin and no
upgrade function, and keeps nothing between transactions.

### Limits of a handover

- **It needs a buyer.** There is no market of buyers yet, and no public list of
  offers. What is built is the contract, the signed orders, and a testnet page
  that matches a visitor's offer with one seller at once
  ([below](#be-the-buyer)). An offer that does not match is refused, not kept.
- **Interest adds a gap.** If a pool stays empty, debts grow past all deposits
  together, and Blend refuses every withdrawal until that gap is covered for the
  whole pool. On a copy of mainnet's $24M reserve the buyer would need about
  $67,000 extra after a day, and $468,000 after a week
  ([result](../killtests/swap-exit/RESULT.md)). They keep it as a deposit.
- **The buyer carries the risk from then on.** Their money is in a pool with no
  cash, and a later bad-debt write-down is theirs. `min_take` stops a tiny seller
  from locking up a large lot for a tiny fee.
- **The buyer's cash is not reserved.** If they have spent it, the order fails
  and nobody loses anything but the submitter's fee.
- **The fee covers the whole amount.** If the pool could pay part of what you
  ask for, you still count as stuck and pay the fee on all of it. Withdraw what
  is free first, then sign for the rest.
- **The pool can be emptied on purpose.** A lender rich enough to take out all
  the cash could make you count as stuck and collect a buyer's fee. The most it
  costs you is the fee you signed.
- **A signed order cannot be cancelled** before it expires. A seller can make it
  useless by withdrawing, a buyer by moving the cash. Sign short expiries.
- **Blend must accept the buyer's deposit.** If it refuses new deposits (for
  example at the supply cap), there is no handover.

### Be the buyer

[The page](https://earnguard.vercel.app/#buyer) lets a visitor take the buyer's
side on testnet ([app/market.ts](../app/market.ts)).

1. The browser signs `Buy` with the visitor's key: 10 to 100 USDCx, a fee of 0
   to 5%, and a minimum of 99% of the cash put in. It expires after about ten
   minutes.
2. The server signs a `Sell` for the same amount as our test depositor, who
   accepts a fee of at most 2%.
3. The keeper submits both in one `fill` and pays the network fee. The server
   cannot change the visitor's terms: the contract checks the signature.

The pool ([deployments/market.json](../deployments/market.json)) is one more pool
from the playground's own factory, lent out until 0.05 USDCx was left. The
buyer's cash leaves with the seller, so it is as empty after a sale as before. If
someone pays cash in, the depositor withdraws it before the next sale.
`npm run offer` does the same from a terminal and also tries an offer that asks
too much, one changed after signing, and one used twice; all three must be refused.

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

## Real vs mocked

| part | real | mocked, and why |
|---|---|---|
| Blend pool, backstop, pool factory | Blend's own v2 wasm, byte-identical to mainnet ([hashes](../docs/evidence.md#same-bytes-as-mainnet)) | deployed by us on testnet, so the demo can move utilization |
| USDC | real on mainnet (read-only) | testnet uses USDCx and BLNDx issued by the demo deployer, plus COLLx as collateral in the live app; the recorded run's borrower posts testnet XLM |
| Prices | – | an admin-set SEP-40 demo oracle ([contracts/demo-oracle](../contracts/demo-oracle)); never for real funds |
| Borrower demand | real Blend borrows and repays | one demo borrower moved by the stress buttons |
| Keeper | real transactions, real fees | one hosted keeper, ours, or your own with `npm run keeper`; no keeper network |
| Handover | real contract, real signatures and transactions, on its own testnet pool | buyer and seller are both our test accounts |
| Be the buyer | real signature by the visitor, real transaction, real empty testnet pool | the seller is our test account and the money is test money; no real buyer has used it on mainnet |
| Mainnet numbers | live reads of the Fixed v2.1 pool | – |

## The live app and its keeper

Live on testnet: **https://earnguard.vercel.app** (no install, burner key or
Freighter). To run it yourself:

```sh
npm run app           # http://localhost:8787
```

![Earn Guard playground after the keeper fired](../docs/playground.png)

The top panel reads the live mainnet pool. The bottom panel is a testnet
pool running the same Blend contract bytes. Click *Use a burner key* (or
connect Freighter on testnet) and go through the five steps: set up, get
USDCx, deposit, arm, sign. Then push borrower demand to 85%, where the
keeper holds, and to 92%, where your USDCx comes back.

Your browser hands the signed exit order to the hosted keeper once, and you
can close the page. The keeper ([app/watch.ts](../app/watch.ts)) checks the pool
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

## Hosting it on Vercel

`npm run vercel-build` writes Vercel's Build Output (`.vercel/output`): the
web UI as static files and one bundle ([app/core.ts](../app/core.ts), entry
[app/vercel.ts](../app/vercel.ts)) that runs as two Node functions. `api` serves
the page. `keeper` has no public URL: each signed order is a message on
[Vercel Queues](https://vercel.com/docs/queues), and `keeper` tries it and
queues it again until it fires, expires or is disarmed. There is no database.
The bundle reads the deployment's public addresses
from [deployments/playground.json](../deployments/playground.json) and three
testnet keys from environment variables:

| variable | role |
|---|---|
| `EG_DEPLOYER_SECRET` | issuer of the demo USDCx and COLLx, pays the faucet |
| `EG_BORROWER_SECRET` | the borrower the stress buttons move |
| `EG_KEEPER_SECRET` | pays the fee for each exit it submits |

The pool is shared, so visitors see each other's stress moves.

## What `npm run demo` does

It deploys a full Blend v2 stack from [vendor/blend-v2](../vendor/blend-v2)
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

## Where to look

| path | what |
|---|---|
| [contracts/earn-guard/src/lib.rs](../contracts/earn-guard/src/lib.rs) | the contract (~270 lines of code plus doc comments) |
| [contracts/earn-guard/src/test.rs](../contracts/earn-guard/src/test.rs) | tests on Blend's real v2 pool, backstop and factory |
| [keeper/order.ts](../keeper/order.ts) | building and signing an exit order by hand (simulation can't produce it: the call reverts while the pool is calm) |
| [keeper/keeper.ts](../keeper/keeper.ts) | the keeper: `node keeper/keeper.ts <orders-dir>` |
| [contracts/handover](../contracts/handover/src/lib.rs), [keeper/handover.ts](../keeper/handover.ts) | the handover contract, and signing its two orders |
| [app/market.ts](../app/market.ts), [scripts/market-testnet.ts](../scripts/market-testnet.ts), [scripts/offer.ts](../scripts/offer.ts) | the hosted match behind "Be the buyer"; the script that made its pool; the same visit from a terminal |
| [scripts/handover-testnet.ts](../scripts/handover-testnet.ts), [app/handover-cases.ts](../app/handover-cases.ts) | the recorded testnet handover; the cases the live app and `npm run handover:check` try |
| [scripts/lib/stack.ts](../scripts/lib/stack.ts) | deploying Blend v2 on testnet from the wasms |
| [scripts/mainnet-snapshot.ts](../scripts/mainnet-snapshot.ts) | the live mainnet check |
| [app/core.ts](../app/core.ts), [app/web/](../app/web/) | the playground: orders, faucet and stress API, and the browser UI that signs orders |
| [app/watch.ts](../app/watch.ts), [app/attacks.ts](../app/attacks.ts) | the hosted keeper's watch loop; the attacks the live app and `npm run attack` try |
| [scripts/evidence.ts](../scripts/evidence.ts) | writes [facts.json](../facts.json) and every generated block in the README and `docs/evidence.md` |
| [killtests/refused-withdrawals](../killtests/refused-withdrawals/README.md) | the mainnet kill test, its criterion and its result |

## Layout

```
contracts/earn-guard   the guard (Soroban, soroban-sdk 25)
contracts/handover     a buyer takes over a deposit from an empty pool
contracts/demo-oracle  SEP-40 price feed for the testnet pool
keeper/                exit orders and the keeper
app/                   playground API (core.ts), local server, Vercel entry, web UI
scripts/               testnet deploy, demo, mainnet snapshot
vendor/blend-v2        Blend's MIT-licensed v2 wasms, with hashes
artifacts/             built guard, handover and oracle wasms used by the scripts
deployments/           the reference testnet run and the playground deployment
killtests/             the mainnet refused-withdrawal kill test (criterion, scanner, result)
docs/                  security reviews, screenshots
facts.json             every number the README quotes, with its source
```

Rebuild the wasms with `npm run build:contracts`, which runs cargo and copies
the output into `artifacts/`.

## Prior art

### Before the hackathon

Work published before the window opened (2026-12-14). Search method: GitHub repository and code search for Blend with alert,
withdraw, stop-loss, auto-exit and keeper, plus the Stellar community
directories, on 2026-12-23 and again on 2026-12-27.

| project | what it does | how Earn Guard differs |
|---|---|---|
| [JennyT3/Beacon](https://github.com/JennyT3/Beacon) (created 2025-06-25) | Telegram alerts for Blend borrowers close to liquidation | alerts a human; Earn Guard acts, for depositors, with no one awake |
| [alinobrasil/blend_alerts](https://github.com/alinobrasil/blend_alerts) (created 2023-10-09) | Telegram alerts for Blend positions | same: an alert, not an exit |
| Varial Earn's own withdraw flow ([`useSubmitEarnWithdraw.tsx`](https://github.com/stellar/freighter/blob/5a67fd84b55d79dbef43d8d4649eca59b5a9fd0a/extension/src/popup/components/earn/EarnWithdrawSubmit/hooks/useSubmitEarnWithdraw.tsx)) | the depositor withdraws by hand and is told when Blend refuses with 1207 | the status quo Earn Guard improves on: the exit is signed in advance and fires on its own |

### In this hackathon

Until 28 December this page said we had found no other depositor-side exit.
That was wrong: we had missed two entries, both named Postern. This is how we
read their public repos that day, checked again on 29 and 31 December. On 30 December
we found one more, [Fire Exit](https://github.com/Johnnn3/fire-exit): a Blend
exit signed in advance, with backup withdrawals of all, half and a quarter. That
is close to our ladder, so the ladder is not something only we have.

| | Earn Guard | [ROHANROOSWELT/Postern](https://github.com/ROHANROOSWELT/Postern) | [UEddy/Postern](https://github.com/UEddy/Postern) |
|---|---|---|---|
| Repo created | 2026-12-24 | 2026-12-24 | 2026-12-19 |
| Where the money sits | your own Blend position | your own position | a Postern vault you deposit into |
| What you sign | one order per exit | one exit | a deposit into the vault |
| What sets it off | lent-out share, backstop queue or pool on ice, whichever comes first; the contract re-reads them | its relayer, on an oracle price jump or a pool that stops being active (not checked by the contract), plus an optional "cash below" condition its contract re-checks | 27 on-chain rules, including oracle jumps and code or admin changes |
| Once the pool is empty | a buyer can take over the deposit ([Handover](#handover-a-way-out-of-an-empty-pool)) | – | – |
| Partial exits | a ladder of orders | – | staged exits |
| Minimum payout | **no** | yes | – |
| Pins the pool's code | **no** | yes | watches for changes |
| Hosted keeper | yes | yes | – |
| Pays the keeper | no, the keeper pays the fee | optional tip | held bounty |
| Protocols | Blend v2 | Blend, and SEP-56 vaults | Blend, Upshift, DeFindex, Aquarius, Soroswap |

"–" means we did not see it, not that we know it is missing. If you want one
vault watching many protocols, UEddy's covers far more than ours. If you want a
floor under the payout, ROHANROOSWELT's has one and ours does not. Ours is for
someone who wants to leave their money where it is in Blend, pick the line
themselves (utilization, backstop queue or ice), and have a way out if they are
too late.

Other entries work on neighbouring problems: SohamJuneja/parachute (created
2026-12-17) and DarkFlamerDev/liqward (2026-12-25) protect borrowers from
liquidation, and Dakshhhhh-ops/firebreak (2026-12-15) lets anyone pause
borrowing on a bad oracle price. [Unborrow](https://github.com/momimba/unborrow)
(2026-12-25) is the closest to our handover: a dealer repays a borrower's Blend
loan for part of the collateral, in one transaction both sides signed. It gets
borrowers out; Handover gets depositors out of a pool with no cash.

## The open problem this answers

Varial Earn, the earn feature in Stellar's own wallet, already has a name for
the moment a depositor asks too late:
[`blendWithdraw.ts`, lines 12–13](https://github.com/stellar/freighter/blob/5a67fd84b55d79dbef43d8d4649eca59b5a9fd0a/extension/src/popup/helpers/blendWithdraw.ts#L12-L13)
(commit of 2026-12-22) defines `BLEND_ERROR_INVALID_UTIL_RATE = 1207`, "the
withdrawal would push utilization past the cap". The wallet can only report
that error after the fact. An exit signed in advance acts before it.
