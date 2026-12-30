// Handover on Stellar testnet: empty a Blend pool for real, then get a
// depositor out of it.
//
//   npm run handover
//
// Uses its own Blend stack, so the shared playground is left alone. Writes
// deployments/handover.json (contracts, transactions, amounts) and
// deployments/handover-targets.json (signed orders for the web page). Every
// key is thrown away when the script ends: the file holds only signed
// orders, which can pay no one but their owners. Orders last about 86 days.

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET, balance, bind, call, deploy, fund, invoke, prepare, read, send, server, submitRecorded, tx } from "./lib/net.ts";
import { WASM, createUsers, deployStack, usd } from "./lib/stack.ts";
import { WITHDRAW_ALL } from "../keeper/order.ts";
import { fillOperation, signBuy, signSell, type BuyTerms, type SellTerms } from "../keeper/handover.ts";
import type { HandoverTargets } from "../app/handover-cases.ts";

// A dropped connection should not end a five-minute run. All of these are safe
// to repeat: the same signed transaction can only land once.
const dropped = /fetch failed|socket|network|timeout|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|status code (429|5\d\d)/i;
for (const name of ["_getTransaction", "getTransaction", "sendTransaction", "simulateTransaction", "getLatestLedger", "getLedgerEntries", "_getLedgerEntries"]) {
  const raw = (server as any)[name];
  if (typeof raw !== "function") continue;
  (server as any)[name] = async (...a: unknown[]) => {
    for (let i = 0; ; i++) {
      try {
        return await raw.apply(server, a);
      } catch (e: any) {
        if (i >= 6 || !dropped.test(`${e?.code} ${e?.message ?? e}`)) throw e;
        await new Promise((r) => setTimeout(r, 1_000 * (i + 1)));
      }
    }
  };
}

const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const fmt = (stroops: bigint) => (Number(stroops) / 1e7).toFixed(2);
const step = (s: string) => console.log(`\n${s}`);
const txs: Record<string, string> = {};

step("1. Deploy Blend v2 and Handover");
// Almost no interest, so the emptied pool still looks the same weeks later.
const stack = await deployStack((s) => console.log(`  ${s}`), {
  usdcReserve: { r_base: 1_000, r_one: 0, r_two: 0, r_three: 0, reactivity: 0 },
});
const { pool } = stack;
const { usdc, xlm } = stack.d.assets;
const deployed = await deploy(stack.deployer, WASM.handover, { pool_factory: stack.d.contracts.poolFactory });
txs.handover_deploy = deployed.hash;
const handover = bind(deployed.id, WASM.handover);
console.log(`  handover ${handover.id}`);

step("2. Accounts: a depositor, a buyer, a lender, a borrower, and a pair for the web page");
const [alice, bea, lender, borrower, carol, dan, matcher] = Array.from({ length: 7 }, () => Keypair.random());
await Promise.all([borrower, matcher].map(fund));
await createUsers(stack, [
  { kp: alice, xlm: "100", usdcx: "50" },
  { kp: bea, xlm: "100", usdcx: "60" },
  { kp: lender, xlm: "100", usdcx: "900" },
  { kp: borrower, xlm: null, usdcx: "0" },
  { kp: carol, xlm: "100", usdcx: "51" },
  { kp: dan, xlm: "100", usdcx: "200" },
]);
const act = (kp: Keypair, asset: string, amount: bigint, request_type: number) => {
  const u = kp.publicKey();
  return call(pool, "submit", { from: u, spender: u, to: u, requests: [{ address: asset, amount, request_type }] });
};
const deposits = await Promise.all([
  send(alice, act(alice, usdc, usd(50), 2)),
  send(lender, act(lender, usdc, usd(900), 0)),
  send(carol, act(carol, usdc, usd(50), 2)),
  send(borrower, act(borrower, xlm, usd(9_000), 2)),
]);
txs.alice_deposit = deposits[0].hash;
await send(carol, act(carol, xlm, usd(20), 2));
txs.borrow = (await send(borrower, act(borrower, usdc, usd(900), 4))).hash;

step("3. The lender takes the last cash. Alice's withdrawal, signed just before, arrives after it");
const cash = () => balance(usdc, pool.id, matcher.publicKey());
/** Withdraw all the cash but one cent; Blend never lets the last of it go. */
const empty = async () => (await send(lender, act(lender, usdc, (await cash()) - usd(0.01), 1))).hash;
const plain = await prepare(alice, act(alice, usdc, WITHDRAW_ALL, 3));
txs.lender_empties = await empty();
const cashLeft = await cash();
const refused = await submitRecorded(plain);
if (refused.successful) throw new Error("Alice's plain withdrawal went through");
const again = await prepare(alice, act(alice, usdc, WITHDRAW_ALL, 3)).then(() => "", (e) => String(e.message));
if (!again.includes("Error(Contract, #1207)")) throw new Error(`expected 1207, got ${again.slice(0, 300)}`);
txs.alice_refused = refused.hash;
console.log(`  cash left in the pool: ${fmt(cashLeft)} USDCx\n  refused, Blend 1207  ${tx(refused.hash)}`);

step("4. Alice and Bea each sign their own terms. A third account matches them");
const until = (await server.getLatestLedger()).sequence + 1_500_000;
const common = { handover, pool, asset: usdc, validUntilLedger: until, networkPassphrase: TESTNET.passphrase };
const sellOf = (kp: Keypair, t: Partial<SellTerms> = {}, asset = usdc) =>
  signSell({ ...common, asset, signer: kp, terms: { seller: kp.publicKey(), amount: WITHDRAW_ALL, collateral: true, max_fee_bps: 200, ...t } });
const buyOf = (kp: Keypair, t: Partial<BuyTerms> = {}, asset = usdc) =>
  signBuy({ ...common, asset, signer: kp, terms: { buyer: kp.publicKey(), lot: usd(60), min_take: usd(40), fee_bps: 100, ...t } });

const used = { sell: await sellOf(alice), buy: await buyOf(bea) };
const before = await balance(usdc, alice.publicKey(), matcher.publicKey());
const filled = await send(matcher, fillOperation(handover, used.sell, used.buy));
txs.handover = filled.hash;
const [aliceGot, beaCash, left] = await Promise.all([
  balance(usdc, alice.publicKey(), matcher.publicKey()).then((b) => b - before),
  balance(usdc, bea.publicKey(), matcher.publicKey()),
  read<{ collateral: Iterable<unknown> }>(pool, "get_positions", { address: alice.publicKey() }, matcher.publicKey()),
]);
const positions = [...left.collateral].length;
if (aliceGot < usd(49.4) || positions !== 0) throw new Error(`Alice got ${fmt(aliceGot)}, positions left ${positions}`);
console.log(`  Alice kept ${fmt(aliceGot)} USDCx of 50, Bea earned ${fmt(beaCash)}  ${tx(filled.hash)}`);

step("5. Empty the pool again and leave signed orders for the web page");
txs.lender_empties_again = await empty();
const targets: HandoverTargets = {
  handover: handover.id,
  pool: pool.id,
  asset: usdc,
  sell: await sellOf(carol),
  buy: await buyOf(dan),
  greedy: await buyOf(dan, { fee_bps: 1_000 }),
  short: await buyOf(dan, { lot: usd(25) }),
  tiny: await sellOf(carol, { amount: usd(1) }),
  liquid: { sell: await sellOf(carol, {}, xlm), buy: await buyOf(dan, { lot: usd(10), min_take: 0n }, xlm) },
  used: { ...used, tx: filled.hash },
};
const record = {
  network: "testnet",
  at: new Date().toISOString(),
  contracts: { handover: handover.id, pool: pool.id, poolFactory: stack.d.contracts.poolFactory, usdc },
  accounts: { depositor: alice.publicKey(), buyer: bea.publicKey(), matcher: matcher.publicKey() },
  measured: {
    deposit_usdc: "50.00",
    cash_left_usdc: fmt(cashLeft),
    refusal_code: 1207,
    depositor_kept_usdc: fmt(aliceGot),
    buyer_fee_usdc: fmt(beaCash),
    network_fee_xlm: (Number(filled.feeCharged) / 1e7).toFixed(4),
  },
  txs,
};
writeFileSync(root("deployments/handover.json"), JSON.stringify(record, null, 2) + "\n");
writeFileSync(root("deployments/handover-targets.json"), JSON.stringify(targets, null, 2) + "\n");
console.log("  wrote deployments/handover.json and deployments/handover-targets.json");
