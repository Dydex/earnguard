// Set up the two depositors the "Try to break it" cases aim at, on the live
// playground's pool, and write deployments/attack-targets.json.
//
//   node scripts/attack-targets.ts
//
// One is armed at 99.99% (always calm there), one at 0.01% (always tripped).
// Their keys are thrown away afterwards: the file holds only signed orders,
// which can pay no one but their owners. Orders last about 86 days. Run it
// again after a guard redeploy, or if someone has fired the control order.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { TESTNET, bind, fund, invoke, send, server } from "./lib/net.ts";
import { WASM, type Deployment } from "./lib/stack.ts";
import { WITHDRAW_ALL, signExitOrder } from "../keeper/order.ts";
import { tryOrder } from "../keeper/keeper.ts";
import { armOperation } from "../sdk/index.ts";
import type { Targets } from "../app/attacks.ts";

const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const d = JSON.parse(readFileSync(root("deployments/playground.json"), "utf8")) as Deployment;
const issuer = Keypair.fromSecret(JSON.parse(readFileSync(root(".playground/state.json"), "utf8")).deployer);
const guard = bind(d.contracts.guard, WASM.guard);
const pool = bind(d.contracts.pool, WASM.pool);
const usdc = new Asset(d.assets.usdcCode, d.deployer);
const asset = d.assets.usdc;

// A brand-new account's first deposit can fail on its resources; simulate and send again.
async function again<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((r) => setTimeout(r, 5_000));
    }
  }
}

async function depositor(kp: Keypair, maxUtilBps: number) {
  const u = kp.publicKey();
  await fund(kp);
  await again(() => send(kp, Operation.changeTrust({ asset: usdc })));
  await again(() => send(kp, Operation.payment({ source: d.deployer, destination: u, asset: usdc, amount: "20" }), { extraSigners: [issuer] }));
  await again(() => invoke(kp, pool, "submit", { from: u, spender: u, to: u, requests: [{ address: asset, amount: 200_000_000n, request_type: 2 }] }));
  await again(() => send(kp, armOperation(guard, u, pool.id, { asset, maxUtilBps, maxQ4wBps: 10_000, exitOnIce: true })));
}
const sign = (kp: Keypair, collateral: bigint, validUntilLedger: number) =>
  signExitOrder({ guard, pool, user: kp.publicKey(), asset, collateral, supply: 0n, validUntilLedger, networkPassphrase: TESTNET.passphrase, signer: kp });

const calm = Keypair.random();
const tripped = Keypair.random();
await Promise.all([depositor(calm, 9_999), depositor(tripped, 1)]);
const latest = (await server.getLatestLedger()).sequence;
const until = latest + 1_500_000;
const used = await sign(tripped, 50_000_000n, until); // a 5 USDCx rung, fired below
const fired = await tryOrder(tripped, used);
if (fired.status !== "exited") throw new Error(`the first rung did not fire: ${JSON.stringify(fired)}`);
const targets: Targets = {
  guard: guard.id,
  pool: pool.id,
  asset,
  calm: { user: calm.publicKey(), order: await sign(calm, WITHDRAW_ALL, until) },
  tripped: {
    user: tripped.publicKey(),
    order: await sign(tripped, WITHDRAW_ALL, until),
    used,
    usedTx: fired.hash,
    expired: await sign(tripped, WITHDRAW_ALL, latest - 1),
  },
};
writeFileSync(root("deployments/attack-targets.json"), JSON.stringify(targets, null, 2) + "\n");
console.log("wrote deployments/attack-targets.json");
