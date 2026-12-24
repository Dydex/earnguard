// Earn Guard end-to-end demo on Stellar testnet.
//
//   npm run demo
//
// Deploys a fresh Blend v2 stack (same pool/backstop/factory bytes as mainnet
// v2.1) and Earn Guard, then plays out a liquidity squeeze:
//
//   Alice and Bob each deposit 50 USDCx the way Varial Earn does
//   (SupplyCollateral). Alice arms a guard: "get me out at 90% utilization"
//   and signs one exit order. Bob does nothing. A borrower drains the pool.
//   The keeper submits Alice's order the moment the pool crosses 90%; Bob's
//   withdrawal is then refused by Blend because there is no cash left.
//
// Everything uses fresh friendbot accounts; nothing secret is needed.

import { mkdirSync, writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET, balance, fund, invoke, read, send, server, call, TxFailed, tx } from "./lib/net.ts";
import { createUsers, deployStack, usd, type Stack } from "./lib/stack.ts";
import { WITHDRAW_ALL, signExitOrder } from "../keeper/order.ts";
import { explain, tryOrder } from "../keeper/keeper.ts";

const REQ = { supply: 0, withdraw: 1, supplyCollateral: 2, withdrawCollateral: 3, borrow: 4 };
const fmt = (stroops: bigint) => (Number(stroops) / 1e7).toFixed(2);
const fee = (stroops: bigint) => (Number(stroops) / 1e7).toFixed(4);
const step = (s: string) => console.log(`\n\x1b[1m${s}\x1b[0m`);
const link = (h: string) => `  ${tx(h)}`;

const evidence: Record<string, string> = {};

async function reading(stack: Stack) {
  return read<{ util_bps: number; q4w_bps: number; status: number }>(
    stack.guard,
    "read",
    { pool: stack.pool.id, asset: stack.d.assets.usdc },
    stack.deployer.publicKey(),
  );
}

async function showPool(stack: Stack) {
  const r = await reading(stack);
  console.log(`  pool: utilization ${(r.util_bps / 100).toFixed(2)}%, backstop queued ${(r.q4w_bps / 100).toFixed(2)}%, status ${r.status}`);
}

function submitReq(user: string, address: string, amount: bigint, request_type: number) {
  return { from: user, spender: user, to: user, requests: [{ address, amount, request_type }] };
}

step("1. Deploy Blend v2 + Earn Guard on testnet");
const stack = await deployStack((s) => console.log(`  ${s}`));
const { usdc, xlm } = stack.d.assets;

step("2. Create depositors and a borrower");
const alice = Keypair.random();
const bob = Keypair.random();
const lender = Keypair.random();
const borrower = Keypair.random();
const keeper = Keypair.random();
await Promise.all([fund(borrower), fund(keeper)]);
evidence.users = await createUsers(stack, [
  { kp: alice, xlm: "100", usdcx: "50" },
  { kp: bob, xlm: "100", usdcx: "50" },
  { kp: lender, xlm: "100", usdcx: "900" },
  { kp: borrower, xlm: null, usdcx: "0" },
]);
console.log(`  alice ${alice.publicKey()}\n  bob   ${bob.publicKey()}\n  keeper ${keeper.publicKey()}`);

step("3. Deposits: Alice and Bob 50 USDCx each as collateral (Varial Earn style), a lender 900");
for (const [kp, amt, type, name] of [
  [alice, usd(50), REQ.supplyCollateral, "alice"],
  [bob, usd(50), REQ.supplyCollateral, "bob"],
  [lender, usd(900), REQ.supply, "lender"],
] as const) {
  evidence[`deposit_${name}`] = (await invoke(kp, stack.pool, "submit", submitReq(kp.publicKey(), usdc, amt, type))).hash;
}
await showPool(stack);

step("4. Alice arms Earn Guard: exit at 90% utilization, 30% backstop queue, or on-ice");
const policy = { asset: usdc, max_util_bps: 9000, max_q4w_bps: 3000, exit_on_ice: true };
const armed = await invoke(alice, stack.guard, "arm", { user: alice.publicKey(), pool: stack.pool.id, policy });
evidence.arm_alice = armed.hash;
console.log(`  armed, fee ${fee(armed.feeCharged)} XLM`);
console.log(link(evidence.arm_alice));

const latest = (await server.getLatestLedger()).sequence;
const order = await signExitOrder({
  guard: stack.guard,
  pool: stack.pool,
  user: alice.publicKey(),
  asset: usdc,
  collateral: WITHDRAW_ALL,
  supply: 0n,
  validUntilLedger: latest + 17_280 * 30, // 30 days
  networkPassphrase: TESTNET.passphrase,
  signer: alice,
});
const outDir = new URL("../demo-out/", import.meta.url);
mkdirSync(new URL("orders/", outDir), { recursive: true });
writeFileSync(new URL("orders/alice.json", outDir), JSON.stringify(order, null, 2));
console.log("  Alice signed one exit order offline and handed it to the keeper (demo-out/orders/alice.json).");
console.log("  It can only withdraw Alice's USDCx to Alice, and only when the guard says the pool tripped.");

let r = await tryOrder(keeper, order);
console.log(`  keeper: ${r.status}`);

step("5. A borrower takes 850 USDCx against XLM: utilization 85%");
evidence.borrow_850 = (
  await send(
    borrower,
    call(stack.pool, "submit", {
      from: borrower.publicKey(),
      spender: borrower.publicKey(),
      to: borrower.publicKey(),
      requests: [
        { address: xlm, amount: usd(9_000), request_type: REQ.supplyCollateral },
        { address: usdc, amount: usd(850), request_type: REQ.borrow },
      ],
    }),
  )
).hash;
await showPool(stack);
r = await tryOrder(keeper, order);
console.log(`  keeper: ${r.status} (below Alice's 90%)`);

step("6. The borrower takes 70 more: utilization 92%");
evidence.borrow_920 = (
  await invoke(borrower, stack.pool, "submit", submitReq(borrower.publicKey(), usdc, usd(70), REQ.borrow))
).hash;
await showPool(stack);
const before = await balance(usdc, alice.publicKey(), keeper.publicKey());
r = await tryOrder(keeper, order);
if (r.status !== "exited") {
  console.error(`  keeper failed: ${JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  process.exit(1);
}
evidence.keeper_exit_alice = r.hash;
const after = await balance(usdc, alice.publicKey(), keeper.publicKey());
console.log(`  keeper: ${r.reason} tripped -> submitted Alice's order`);
console.log(`  Alice's wallet: ${fmt(before)} -> ${fmt(after)} USDCx (keeper paid the ${fee(r.feeCharged)} XLM fee)`);
console.log(link(r.hash));
await showPool(stack);

step("7. Bob, unguarded, tries to withdraw his 50 USDCx");
try {
  await send(bob, call(stack.pool, "submit", submitReq(bob.publicKey(), usdc, WITHDRAW_ALL, REQ.withdrawCollateral)));
  console.log("  unexpected: Bob got out");
} catch (e) {
  const why = e instanceof TxFailed ? explain(e.message) : String(e);
  console.log(`  refused: ${why}`);
  const bobBal = await balance(usdc, bob.publicKey(), keeper.publicKey());
  console.log(`  Bob's wallet: ${fmt(bobBal)} USDCx. His 50 stays in the pool until borrowers repay or the rate rises enough to pull in deposits.`);
}

step("8. The used order is dead, even if Alice arms again");
evidence.rearm_alice = (await invoke(alice, stack.guard, "arm", { user: alice.publicKey(), pool: stack.pool.id, policy })).hash;
r = await tryOrder(keeper, order);
console.log(`  Alice re-armed; keeper retries the old order: ${r.status}${"error" in r ? ` (${r.error})` : ""}`);
console.log("  Soroban recorded the order's nonce when it fired, so a new exit needs a new signature.");

const record = {
  ...stack.d,
  demo: {
    alice: alice.publicKey(),
    bob: bob.publicKey(),
    lender: lender.publicKey(),
    borrower: borrower.publicKey(),
    keeper: keeper.publicKey(),
    txs: evidence,
  },
};
writeFileSync(new URL("testnet-demo.json", outDir), JSON.stringify(record, null, 2) + "\n");
console.log(`\nDone. Contract IDs and every tx hash: demo-out/testnet-demo.json`);
console.log(`Guard: ${TESTNET.explorer}/contract/${stack.d.contracts.guard}`);
