// The empty pool behind "Be the buyer" on the site.
//
//   node scripts/market-testnet.ts
//
// Adds one more Blend pool to the playground's own deployment, so its USDCx,
// faucet and keys are the ones the site already uses, then fills it with one
// large depositor and lends everything out. Needs .playground/state.json.
// Writes deployments/market.json.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { bind, call, deploy, fund, read, retryDropped, send } from "./lib/net.ts";
import { RESERVE, WASM, attach, createPool, createUsers, usd } from "./lib/stack.ts";
import { sellerKey, type MarketDeployment } from "../app/market.ts";

retryDropped(7);
const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const state = JSON.parse(readFileSync(root(".playground/state.json"), "utf8"));
const deployer = Keypair.fromSecret(state.deployer);
const borrower = Keypair.fromSecret(state.borrower);
const seller = sellerKey(state.deployer);
const stack = { ...attach(state.d, deployer), deployer };
const { usdc, xlm, coll } = stack.d.assets;
const factory = bind(stack.d.contracts.poolFactory, WASM.poolFactory);

const { pool, txs } = await createPool(deployer, {
  factory,
  backstop: stack.backstop,
  oracle: stack.oracle.id,
  name: "EarnGuardEmpty",
  reserves: [
    // Almost no interest, so the pool still looks the same weeks later.
    [usdc, { ...RESERVE.usdc, r_base: 1_000, r_one: 0, r_two: 0, r_three: 0, reactivity: 0 }],
    [xlm, RESERVE.xlm],
    [coll!, { ...RESERVE.xlm, index: 2 }],
  ],
});
console.log(`pool     ${pool.id}`);
const handover = await deploy(deployer, WASM.handover, { pool_factory: factory.id });
txs.handover_deploy = handover.hash;
console.log(`handover ${handover.id}`);

await fund(seller);
await createUsers(stack, [{ kp: seller, xlm: null, usdcx: "106000" }]);
const collx = new Asset("COLLx", deployer.publicKey());
await send(deployer, Operation.payment({ destination: borrower.publicKey(), asset: collx, amount: "300000" }));
const act = (kp: Keypair, address: string, amount: bigint, request_type: number) => {
  const u = kp.publicKey();
  return call(pool, "submit", { from: u, spender: u, to: u, requests: [{ address, amount, request_type }] });
};
txs.deposit = (await send(seller, act(seller, usdc, usd(106_000), 2))).hash;
await send(borrower, act(borrower, coll!, usd(300_000), 2));
txs.borrow = (await send(borrower, act(borrower, usdc, usd(100_000), 4))).hash;
// The depositor takes what cash there is. Blend keeps the last cent.
const { data } = await read<any>(pool, "get_reserve", { asset: usdc }, deployer.publicKey());
const cash = (BigInt(data.b_supply) * BigInt(data.b_rate) - BigInt(data.d_supply) * BigInt(data.d_rate)) / 1_000_000_000_000n;
txs.emptied = (await send(seller, act(seller, usdc, cash - usd(0.05), 3))).hash;

const contracts: MarketDeployment = { poolFactory: factory.id, pool: pool.id, handover: handover.id, asset: usdc };
const record = { network: "testnet", at: new Date().toISOString(), contracts, accounts: { seller: seller.publicKey(), borrower: borrower.publicKey() }, txs };
writeFileSync(root("deployments/market.json"), JSON.stringify(record, null, 2) + "\n");
console.log("wrote deployments/market.json");
