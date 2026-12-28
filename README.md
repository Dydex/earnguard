# Earn Guard

Stop-loss orders for Blend deposits on Stellar.

A depositor in a Blend pool, including the one behind Varial (formerly
Freighter) Earn, sets the conditions under which they want out:

- utilization reaches X%,
- Y% of the pool's backstop is queued to leave,
- or the pool goes on ice.

They then sign one exit order. When a condition is met, any keeper can
submit the order and the money goes back to the depositor's own wallet.
Nobody else can move it, change it or send it anywhere else.

Try it in the browser: **https://earnguard.vercel.app** (testnet). Or run
the whole scenario from a terminal:

```
npm install && npm run demo      # full scenario on Stellar testnet, ~3 minutes
```

## The problem

A Blend lender can only withdraw cash that borrowers have not taken. When
utilization approaches 100%, withdrawals start to fail with Blend error
`1207 InvalidUtilRate`. Varial's own wallet code names this case:
`BLEND_ERROR_INVALID_UTIL_RATE = 1207`, "the withdrawal would push
utilization past the cap". Whoever leaves first gets out. Everyone else
waits for borrowers to repay.

<!-- facts:begin mainnet -->
The live mainnet pool that Varial Earn deposits into, read at mainnet ledger
[66231492](https://stellar.expert/explorer/public/ledger/66231492) on 2026-12-28 09:10 UTC
(`npm run evidence` regenerates this table; `npm run snapshot` prints the same reads):

| [Fixed v2.1](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO) USDC reserve | value |
|---|---|
| supplied | $27.71M |
| borrowed | $23.80M |
| free to withdraw | $3.91M |
| utilization | 85.9% (borrow cap 90%) |
| backstop queued for withdrawal | 6.6% |
| pool status | active |
<!-- facts:end -->

Borrowers cannot push utilization past the 90% cap. Above 90%, it rises
only as lenders leave (and slowly as interest accrues on the loans). A guard
set at 90% therefore fires on the first sign of a run, while there is still
cash to take.

Earn users are not watching utilization charts. Earn Guard watches for them.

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
                                    ├─ clears the policy (one-shot)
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

## For judges

Requirements: Node ≥ 22.18 (runs TypeScript directly). Rust is optional, only
needed to rebuild the contracts.

```sh
npm install
npm run demo          # deploys everything fresh on testnet and plays the scenario
npm run snapshot      # read-only: the guard's formula against the live mainnet pool
cargo test            # 17 contract tests against Blend's real v2 wasm (needs Rust)
npm run typecheck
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
5. Bob's withdrawal is refused by Blend with `InvalidUtilRate` (1207). His
   money is stuck.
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

Your browser keeps the signed exit order and posts it to `/api/keeper`
every few seconds while the page is open. The server's keeper account
submits it once the guard says the pool has tripped. The server never sees
your key: deposits, policies and exit orders are signed in the browser.
`npm run keeper` runs the same loop headless over a folder of orders.

On first start the local server deploys its own Blend stack and keeps the
deployer, borrower and keeper keys in `.playground/state.json`. These are
testnet keys, git-ignored.

The burner path is tested end to end in headless Chrome. The Freighter path
uses the same code with Freighter's `signTransaction` and `signAuthEntry`.

#### Hosting it on Vercel

The API is one stateless function ([app/core.ts](app/core.ts), entry
[app/vercel.ts](app/vercel.ts)). `npm run vercel-build` writes Vercel's
Build Output (`.vercel/output`): the web UI as static files and the API
bundled into one Node function. It reads the deployment's public addresses
from [deployments/playground.json](deployments/playground.json) and three
testnet keys from environment variables:

| variable | role |
|---|---|
| `EG_DEPLOYER_SECRET` | issuer of the demo USDCx and COLLx, pays the faucet |
| `EG_BORROWER_SECRET` | the borrower the stress buttons move |
| `EG_KEEPER_SECRET` | pays the fee for each exit it submits |

The pool is shared, so visitors see each other's stress moves.

### Reference run (testnet, 2026-12-24)

Full log: [deployments/testnet-demo.log](deployments/testnet-demo.log). IDs and
hashes: [deployments/testnet.json](deployments/testnet.json).

| | |
|---|---|
| Earn Guard | [`CC22CIJMJDQWD6JSXH7JXI35ABU5YUMH53MIKF3LAODHWZZPKDRQFYMC`](https://stellar.expert/explorer/testnet/contract/CC22CIJMJDQWD6JSXH7JXI35ABU5YUMH53MIKF3LAODHWZZPKDRQFYMC) |
| Blend pool | [`CAYALX5DRYDCKKN5MF3ZZPS3GXEDJBMZ75KDLRYUFOI6QZSYXPKMZB6V`](https://stellar.expert/explorer/testnet/contract/CAYALX5DRYDCKKN5MF3ZZPS3GXEDJBMZ75KDLRYUFOI6QZSYXPKMZB6V) |
| Backstop / pool factory | `CCSIEF42…O3UH` / `CARKNC53…HHUQ` |
| Alice arms (fee 0.0932 XLM) | [`9d755024…918b`](https://stellar.expert/explorer/testnet/tx/9d755024b95dd65a5a2ef7884e4b05f21cb33e9045d8ccb8db17bf4b7acc918b) |
| Borrow to 92% | [`b26d7289…7cbe`](https://stellar.expert/explorer/testnet/tx/b26d7289bca28dd9a88b818c1a7cc843ee3e496b214216eebaca537de0457cbe) |
| **Keeper submits Alice's exit** (fee 0.0038 XLM, paid by keeper) | [`5f05345d…e82e`](https://stellar.expert/explorer/testnet/tx/5f05345d54c85bd708d2f95cc29aafb477169b9cc0383925f0b40474fe58e82e) |

### Where to look

| path | what |
|---|---|
| [contracts/earn-guard/src/lib.rs](contracts/earn-guard/src/lib.rs) | the contract (~270 lines of code plus doc comments) |
| [contracts/earn-guard/src/test.rs](contracts/earn-guard/src/test.rs) | tests on Blend's real v2 pool, backstop and factory |
| [keeper/order.ts](keeper/order.ts) | building and signing an exit order by hand (simulation can't produce it: the call reverts while the pool is calm) |
| [keeper/keeper.ts](keeper/keeper.ts) | the keeper: `node keeper/keeper.ts <orders-dir>` |
| [scripts/lib/stack.ts](scripts/lib/stack.ts) | deploying Blend v2 on testnet from the wasms |
| [scripts/mainnet-snapshot.ts](scripts/mainnet-snapshot.ts) | the live mainnet check |
| [app/server.ts](app/server.ts), [app/web/](app/web/) | the playground: keeper, faucet and stress controls, plus a browser UI that signs orders |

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
  Signing a ladder of orders is the remedy.
- **Keeper liveness.** If no keeper is running, nothing happens. Anyone can
  run one, and an order is worthless to a keeper except as a service, so
  several keepers can hold the same order safely.
- **Order lifetime.** A signed order expires at a ledger the user chooses,
  at most the network's `max_entry_ttl`: 3,110,400 ledgers, about 180 days,
  read from testnet and mainnet config. The demo uses 30 days. The policy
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
```

Rebuild the wasms with `npm run build:contracts`, which runs cargo and copies
the output into `artifacts/`.

## License

MIT. Blend wasms in `vendor/blend-v2` are © Blend, MIT.
