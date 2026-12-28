// Canary: one guarded exit on the live playground, through its public API
// only, the way a visitor's browser does it, using the integration SDK
// (sdk/index.ts). No keys are needed: a fresh friendbot account deposits
// faucet USDCx, arms the guard, signs a two-rung ladder of exit orders and
// hands them over once, like a visitor who then closes the tab. It starts a
// run and only watches the chain until the hosted keeper has fired both
// rungs. The pool is set back to calm afterwards.
//
//   node scripts/canary.ts [https://earnguard.vercel.app]
//
// Exit code 0 only if both rungs landed and paid the whole deposit back
// (interest can add a little; rounding may take at most 0.0001).

import { appendFileSync } from "node:fs";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { WASM } from "./lib/stack.ts";
import { balance, bind, invoke, send, server } from "./lib/net.ts";
import { armOperation, findExits, handToKeeper, ladderAmounts, signExitOrders } from "../sdk/index.ts";

const BASE = (process.argv[2] ?? "https://earnguard.vercel.app").replace(/\/$/, "");
const t0 = Date.now();
const log = (s: string) => console.log(`${String(Math.round((Date.now() - t0) / 1000)).padStart(4)} s  ${s}`);
const api = async (path: string, body?: unknown) => {
  const r = await fetch(BASE + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${j.error ?? ""}`);
  return j;
};
const fmt = (v: bigint) => (Number(v) / 1e7).toFixed(2);
// The shared pool can change between simulation and apply (another visitor,
// or our own reset), which fails a transaction on its resources. A brand-new
// account's first deposit also failed this way on its first try in each of
// four local runs (resource_limit_exceeded) and passed on the second.
// Simulate again and resend.
async function again<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= 2) throw e;
      log(`retrying: ${(e as Error).message.slice(0, 80)}`);
      await new Promise((r) => setTimeout(r, 6_000));
    }
  }
}

const result: Record<string, unknown> = { site: BASE, started: new Date().toISOString(), ok: false };
let stressed = false;
try {
  const cfg = await api("/api/config");
  const guard = bind(cfg.contracts.guard, WASM.guard);
  const pool = bind(cfg.contracts.pool, WASM.pool);
  result.guard = cfg.contracts.guard;

  const user = Keypair.random();
  const u = user.publicKey();
  await api("/api/faucet", { address: u }); // friendbot funds the account
  await send(user, Operation.changeTrust({ asset: new Asset(cfg.usdcCode, cfg.issuer) }));
  const paid = await api("/api/faucet", { address: u });
  if (!paid.paid) throw new Error("faucet did not pay");
  log(`account ${u.slice(0, 8)}… funded with 100 USDCx`);

  const start = await api("/api/pool");
  if (start.utilBps >= 8_500) {
    await api("/api/stress", { utilBps: 5_000 });
    log(`pool was at ${start.utilBps / 100}%, set to calm first`);
  }
  await again(() => invoke(user, pool, "submit", {
    from: u,
    spender: u,
    to: u,
    requests: [{ address: cfg.assets.usdc, amount: 100n * 10_000_000n, request_type: 2 }],
  }));
  await again(() => send(user, armOperation(guard, u, pool.id, { asset: cfg.assets.usdc, maxUtilBps: 9_000, maxQ4wBps: 10_000, exitOnIce: true })));
  const latest = (await server.getLatestLedger()).sequence;
  const orders = await signExitOrders({
    guard,
    pool,
    user: u,
    asset: cfg.assets.usdc,
    amounts: ladderAmounts(100n * 10_000_000n, 2),
    bucket: "collateral",
    validUntilLedger: latest + 17_280,
    networkPassphrase: cfg.passphrase,
    signer: user,
  });
  log(`deposited 100 USDCx, armed at 90%, signed a ladder of ${orders.length} exit orders`);

  const { holding } = await handToKeeper(BASE + "/api/orders", orders);
  if (holding !== orders.length) throw new Error(`keeper holds ${holding} of ${orders.length} orders`);
  log("orders handed over; from here on only the hosted keeper has them");
  // Long enough for at least one check of a calm pool.
  await new Promise((r) => setTimeout(r, 15_000));
  if ((await findExits(server, guard.id, u, pool.id, latest)).length) throw new Error("the keeper exited while the pool was calm");

  const before = await balance(cfg.assets.usdc, u, u);
  stressed = true;
  await api("/api/stress", { utilBps: 9_200 });
  log("borrower demand to 92%");
  const run0 = Date.now();
  let exits: Awaited<ReturnType<typeof findExits>> = [];
  while (exits.length < orders.length && Date.now() - run0 < 180_000) {
    await new Promise((res) => setTimeout(res, 4_000));
    const seen = await findExits(server, guard.id, u, pool.id, latest).catch(() => exits);
    for (const x of seen.slice(exits.length)) log(`exit at ${x.utilBps / 100}%: ${fmt(x.amountOut)} USDCx (tx ${x.hash})`);
    if (seen.length > exits.length) exits = seen;
  }
  const txs = exits.map((x) => x.hash);
  if (txs.length < orders.length) throw new Error(`${txs.length} of ${orders.length} rungs fired within 3 minutes`);
  result.exit_seconds = Math.round((Date.now() - run0) / 1000);
  const after = await balance(cfg.assets.usdc, u, u);
  // The deposit back, less at most 0.0001 of rounding.
  Object.assign(result, { ok: after - before >= 100n * 10_000_000n - 1_000n, out: fmt(after - before), tx: txs.at(-1), txs });
} catch (e) {
  result.error = (e as Error).message;
  log(`FAILED: ${result.error}`);
} finally {
  if (stressed) await api("/api/stress", { utilBps: 5_000 }).catch(() => {});
  result.seconds = Math.round((Date.now() - t0) / 1000);
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      result.ok
        ? `**Canary passed** in ${result.seconds} s: ${result.out} USDCx out in ${(result.txs as string[]).length} rungs: ` +
          (result.txs as string[]).map((h, i) => `[rung ${i + 1}](https://stellar.expert/explorer/testnet/tx/${h})`).join(", ") + ".\n"
        : `**Canary failed** after ${result.seconds} s: ${result.error ?? "exit did not pay the whole deposit"}\n`,
    );
  }
}
process.exit(result.ok ? 0 : 1);
