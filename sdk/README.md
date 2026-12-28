# Earn Guard SDK

For a wallet or app that shows a Blend deposit (Varial Earn in Freighter,
for example) and wants to offer "get me out if the pool runs short of cash".
This is a sketch of the integration, not a published package; nothing here
is affiliated with Varial, Freighter, Blend or the Stellar Development
Foundation.

```ts
import { armOperation, bindContract, findExits, handToKeeper, ladderAmounts, signExitOrders } from "./sdk/index.ts";

const guard = bindContract(GUARD_ID, guardWasm); // artifacts/earn_guard.wasm
const pool = bindContract(POOL_ID, poolWasm);    // the Blend pool's wasm

// 1. The user signs one ordinary contract call.
const op = armOperation(guard, user, POOL_ID, { asset: USDC, maxUtilBps: 9_000, maxQ4wBps: 3_000, exitOnIce: true });

// 2. Optional: split the exit into rungs (here: a third, a third, the rest).
const amounts = ladderAmounts(depositedAmount, 3);

// 3. The wallet signs one authorization entry per rung. Nothing is sent.
const orders = await signExitOrders({
  guard, pool, user, asset: USDC, amounts, bucket: "collateral",
  validUntilLedger: latestLedger + 30 * 17_280,
  networkPassphrase,
  signer: async (preimage) => ({ signature: await wallet.signAuthEntry(preimage.toXDR("base64")), publicKey: user }),
});

// 4. A keeper holds them from here on; the user can close the app.
await handToKeeper("https://earnguard.vercel.app/api/orders", orders);

// Later: did it fire? Read from the guard's events, not from the keeper.
const exits = await findExits(rpcServer, GUARD_ID, user, POOL_ID, latestLedger);
```

What the user's signature allows, and nothing more: `guard.exit(user, pool,
amount)` calling `pool.submit(user, user, user, [withdraw amount])`. The guard
re-reads the pool in the same transaction and refuses unless the user's own
thresholds are crossed. The money can only go to the user.

`scripts/canary.ts` uses this SDK end to end against the live playground
(a two-rung ladder); the `canary` workflow runs it from GitHub Actions.
