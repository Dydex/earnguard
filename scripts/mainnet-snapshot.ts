// Read the live mainnet pool behind Varial Earn and evaluate an Earn Guard
// policy against it, using the same formulas as the contract. Read-only.
//
//   npm run snapshot            # default policy 90% / 30% / on-ice
//   npm run snapshot -- 8500    # try another utilization threshold (bps)

import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { Networks, Operation, TransactionBuilder, BASE_FEE, contract, rpc } from "@stellar/stellar-sdk";

setDefaultAutoSelectFamilyAttemptTimeout(3000);

const MAINNET = {
  rpcUrl: process.env.MAINNET_RPC_URL ?? "https://mainnet.sorobanrpc.com",
  passphrase: Networks.PUBLIC,
  // Blend v2.1 (docs-v2/mainnet-deployments.md)
  pool: "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO", // Fixed v2.1, the pool Varial Earn uses
  backstop: "CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ",
  poolFactory: "CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL",
  usdc: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
  // Any existing account works as a simulation source; this is Circle's USDC issuer.
  source: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

const wasm = (f: string) => readFileSync(fileURLToPath(new URL(`../vendor/blend-v2/${f}`, import.meta.url)));
const poolSpec = contract.Spec.fromWasm(wasm("pool.wasm"));
const backstopSpec = contract.Spec.fromWasm(wasm("backstop.wasm"));
const factorySpec = contract.Spec.fromWasm(wasm("pool_factory.wasm"));
const server = new rpc.Server(MAINNET.rpcUrl);

async function read<T>(id: string, spec: contract.Spec, method: string, args: Record<string, unknown>): Promise<T> {
  const account = await server.getAccount(MAINNET.source);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: MAINNET.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: id, function: method, args: spec.funcArgsToScVals(method, args) }))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error}`);
  return spec.funcResToNative(method, sim.result!.retval) as T;
}

// Same arithmetic as contracts/earn-guard/src/lib.rs::read_pool.
const SCALAR_12 = 1_000_000_000_000n;
const SCALAR_7 = 10_000_000n;
const BPS = 10_000n;
const ratioBps = (num: bigint, den: bigint) => (den <= 0n ? (num > 0n ? BPS : 0n) : (num * BPS) / den > BPS ? BPS : (num * BPS) / den);

const utilThreshold = Number(process.argv[2] ?? 9000);
const q4wThreshold = 3000;

const ledger = await server.getLatestLedger();
const isPool = await read<boolean>(MAINNET.poolFactory, factorySpec, "is_pool", { pool_address: MAINNET.pool });
const reserve = await read<any>(MAINNET.pool, poolSpec, "get_reserve", { asset: MAINNET.usdc });
const config = await read<any>(MAINNET.pool, poolSpec, "get_config", {});
const bstop = await read<any>(MAINNET.backstop, backstopSpec, "pool_data", { pool: MAINNET.pool });

const supplied = (BigInt(reserve.data.b_supply) * BigInt(reserve.data.b_rate)) / SCALAR_12;
const borrowed = (BigInt(reserve.data.d_supply) * BigInt(reserve.data.d_rate)) / SCALAR_12;
const utilBps = Number(ratioBps(borrowed, supplied));
const q4wBps = Number((BigInt(bstop.q4w_pct) * BPS) / SCALAR_7);
const status = Number(config.status);
const maxUtil = Number(reserve.config.max_util) / 1e5; // 7 decimals -> percent
const usd = (v: bigint) => `$${(Number(v) / 1e7).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

let reason = "Calm";
if (utilBps >= utilThreshold) reason = "Utilization";
else if (q4wBps >= q4wThreshold) reason = "BackstopQueue";
else if (status >= 2 && status < 6) reason = "PoolOnIce";

console.log(`Blend v2.1 Fixed pool ${MAINNET.pool} (mainnet ledger ${ledger.sequence}, ${new Date().toISOString()})`);
console.log(`  factory.is_pool:        ${isPool}`);
console.log(`  USDC supplied:          ${usd(supplied)}`);
console.log(`  USDC borrowed:          ${usd(borrowed)}`);
console.log(`  free to withdraw:       ${usd(supplied - borrowed)}`);
console.log(`  utilization:            ${(utilBps / 100).toFixed(2)}%   (borrow cap ${maxUtil.toFixed(0)}%)`);
console.log(`  backstop queued (q4w):  ${(q4wBps / 100).toFixed(2)}%`);
console.log(`  pool status:            ${status} ${status <= 1 ? "(active)" : status < 6 ? "(on ice / frozen)" : "(setup)"}`);
console.log(`\nPolicy: exit at ${(utilThreshold / 100).toFixed(0)}% utilization, ${q4wThreshold / 100}% backstop queue, or on ice`);
console.log(`  guard.check would return: ${reason}`);
