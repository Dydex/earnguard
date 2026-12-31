// Read-only view of the live mainnet Blend v2.1 pool behind Varial Earn,
// using the same formulas as contracts/earn-guard/src/lib.rs::read_pool.

import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { Networks, Operation, TransactionBuilder, BASE_FEE, contract, rpc } from "@stellar/stellar-sdk";
import { retryDropped } from "../../keeper/retry.ts";

setDefaultAutoSelectFamilyAttemptTimeout(3000);

export const MAINNET = {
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

const wasm = (f: string) => readFileSync(fileURLToPath(new URL(`../../vendor/blend-v2/${f}`, import.meta.url)));
const poolSpec = contract.Spec.fromWasm(wasm("pool.wasm"));
const backstopSpec = contract.Spec.fromWasm(wasm("backstop.wasm"));
const factorySpec = contract.Spec.fromWasm(wasm("pool_factory.wasm"));
const server = new rpc.Server(MAINNET.rpcUrl);
retryDropped(server, 3);

// Public RPCs behind load balancers occasionally answer from a node that is
// out of sync; retry once before giving up.
async function read<T>(id: string, spec: contract.Spec, method: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await readOnce<T>(id, spec, method, args);
  } catch {
    await new Promise((r) => setTimeout(r, 1000));
    return readOnce<T>(id, spec, method, args);
  }
}

async function readOnce<T>(id: string, spec: contract.Spec, method: string, args: Record<string, unknown>): Promise<T> {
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

export interface Snapshot {
  ledger: number;
  at: string;
  pool: string;
  isPool: boolean;
  supplied: bigint;
  borrowed: bigint;
  utilBps: number;
  q4wBps: number;
  status: number;
  maxUtilBps: number;
  /** Turns b-tokens into USDC (12 decimals). */
  bRate: bigint;
  /** The USDC reserve's index in the pool, the key in a position's maps. */
  usdcIndex: number;
}

export async function mainnetSnapshot(): Promise<Snapshot> {
  const [ledger, isPool, reserve, config, bstop] = await Promise.all([
    server.getLatestLedger(),
    read<boolean>(MAINNET.poolFactory, factorySpec, "is_pool", { pool_address: MAINNET.pool }),
    read<any>(MAINNET.pool, poolSpec, "get_reserve", { asset: MAINNET.usdc }),
    read<any>(MAINNET.pool, poolSpec, "get_config", {}),
    read<any>(MAINNET.backstop, backstopSpec, "pool_data", { pool: MAINNET.pool }),
  ]);
  const supplied = (BigInt(reserve.data.b_supply) * BigInt(reserve.data.b_rate)) / SCALAR_12;
  const borrowed = (BigInt(reserve.data.d_supply) * BigInt(reserve.data.d_rate)) / SCALAR_12;
  return {
    ledger: ledger.sequence,
    at: new Date().toISOString(),
    pool: MAINNET.pool,
    isPool,
    supplied,
    borrowed,
    utilBps: Number(ratioBps(borrowed, supplied)),
    q4wBps: Number((BigInt(bstop.q4w_pct) * BPS) / SCALAR_7),
    status: Number(config.status),
    maxUtilBps: Number(BigInt(reserve.config.max_util) / 1000n),
    bRate: BigInt(reserve.data.b_rate),
    usdcIndex: Number(reserve.config.index),
  };
}

/** One address's USDC in the pool, both buckets, and whether it borrows anything there. */
export async function mainnetDeposit(address: string, s: Snapshot): Promise<{ usdc: bigint; borrows: boolean }> {
  return depositOf(await read<any>(MAINNET.pool, poolSpec, "get_positions", { address }), s);
}

/** The SDK hands a contract map over as a list of [key, value] pairs. */
export function depositOf(
  p: { collateral: [number, bigint][]; supply: [number, bigint][]; liabilities: [number, bigint][] },
  s: Pick<Snapshot, "bRate" | "usdcIndex">,
): { usdc: bigint; borrows: boolean } {
  for (const k of ["collateral", "supply", "liabilities"] as const) if (!Array.isArray(p[k])) throw new Error(`unexpected position format (${k})`);
  const bTokens = [...p.collateral, ...p.supply].reduce((sum, [k, v]) => (Number(k) === s.usdcIndex ? sum + BigInt(v) : sum), 0n);
  return { usdc: (bTokens * s.bRate) / SCALAR_12, borrows: p.liabilities.some(([, v]) => BigInt(v) > 0n) };
}

/** Same order as the contract's trip_reason. */
export function tripReason(
  s: Pick<Snapshot, "utilBps" | "q4wBps" | "status">,
  maxUtilBps: number,
  maxQ4wBps: number,
  exitOnIce: boolean,
): string {
  if (s.utilBps >= maxUtilBps) return "Utilization";
  if (s.q4wBps >= maxQ4wBps) return "BackstopQueue";
  if (exitOnIce && s.status >= 2 && s.status < 6) return "PoolOnIce";
  return "Calm";
}
