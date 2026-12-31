// Earn Guard keeper.
//
// Holds signed exit orders and, on every tick, asks the guard whether each
// order's policy has tripped. When it has, the keeper submits the order with
// its own account paying the fee. The keeper cannot choose the amount, the
// recipient or the moment the policy trips: all of that is fixed by the
// user's signature and checked on chain. Anyone can run one.
//
//   node keeper/keeper.ts <orders-dir> [--interval 10]
//
// Each file in <orders-dir> is an ExitOrder (see order.ts). The keeper needs
// a funded testnet account: KEEPER_SECRET=S... or it makes one via friendbot.

import { readdirSync, readFileSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Keypair, Operation, TransactionBuilder, BASE_FEE, rpc } from "@stellar/stellar-sdk";
import { withHeadroom } from "./headroom.ts";
import { TESTNET, bind, fund, loadAccount, read, server, submit, TxFailed, type Bound } from "../scripts/lib/net.ts";
import { WASM } from "../scripts/lib/stack.ts";
import { entryOf, exitArgs, type ExitOrder } from "./order.ts";

export const REASONS = ["Calm", "Utilization", "BackstopQueue", "PoolOnIce"] as const;
export type ReasonName = (typeof REASONS)[number];

const GUARD_ERRORS: Record<number, string> = {
  1: "NotArmed (disarmed, or already used)",
  2: "NotTripped",
  3: "BadThreshold",
  4: "BadAmount",
  5: "UnknownPool",
};
const BLEND_ERRORS: Record<number, string> = {
  1207: "Blend InvalidUtilRate: not enough free liquidity for this amount",
  1217: "Blend InvalidBTokenBurnAmount: a signed bucket is empty",
};

export function explain(err: string): string {
  if (err.includes("Error(Auth, ExistingValue)")) return "order already used (Soroban spent its nonce)";
  if (err.includes("Error(Auth,")) return "signature does not match this call";
  const m = /Error\(Contract, #(\d+)\)/.exec(err);
  if (!m) return err.split("\n")[0];
  const code = Number(m[1]);
  return BLEND_ERRORS[code] ?? GUARD_ERRORS[code] ?? `contract error #${code}`;
}

export type TickResult =
  | { order: ExitOrder; status: "calm" }
  | { order: ExitOrder; status: "expired" }
  | { order: ExitOrder; status: "not-armed"; error: string }
  | { order: ExitOrder; status: "tripped-but-failed"; reason: ReasonName; error: string }
  | { order: ExitOrder; status: "exited"; reason: ReasonName; hash: string; amountOut: bigint; feeCharged: bigint };

export async function checkReason(guard: Bound, order: ExitOrder, source: string): Promise<ReasonName> {
  const r = await read<number | { tag: string }>(guard, "check", { user: order.user, pool: order.pool }, source);
  return typeof r === "number" ? REASONS[r] : (r.tag as ReasonName);
}

/** Try one order. Simulation runs with the signed entry attached, so a
 * revert (calm pool, short liquidity, disarmed) costs nothing. */
export async function tryOrder(keeper: Keypair, order: ExitOrder): Promise<TickResult> {
  const guard = bind(order.guard, WASM.guard);
  const latest = (await server.getLatestLedger()).sequence;
  if (order.validUntilLedger <= latest) return { order, status: "expired" };

  let reason: ReasonName;
  try {
    reason = await checkReason(guard, order, keeper.publicKey());
  } catch (e) {
    // Only the guard's own NotArmed retires an order. Anything else (a dropped
    // RPC request, a lagging node) is thrown, so the caller tries again.
    const error = explain(e instanceof Error ? e.message : String(e));
    if (!error.startsWith("NotArmed")) throw e;
    return { order, status: "not-armed", error };
  }
  if (reason === "Calm") return { order, status: "calm" };

  const account = await loadAccount(keeper.publicKey());
  let tx = new TransactionBuilder(account, {
    fee: (Number(BASE_FEE) * 100).toString(),
    networkPassphrase: TESTNET.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: order.guard,
        function: "exit",
        args: exitArgs(guard, order.user, order.pool, BigInt(order.collateral), BigInt(order.supply)),
        auth: [entryOf(order)],
      }),
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    return { order, status: "tripped-but-failed", reason, error: explain(sim.error) };
  }
  tx = rpc.assembleTransaction(tx, withHeadroom(sim)).build();
  tx.sign(keeper);
  try {
    const sent = await submit(tx);
    const amountOut = sent.returnValue ? (guard.spec.funcResToNative("exit", sent.returnValue) as bigint) : 0n;
    return { order, status: "exited", reason, hash: sent.hash, amountOut, feeCharged: sent.feeCharged };
  } catch (e) {
    const msg = e instanceof TxFailed ? e.message : String(e);
    // The pool can change between simulation and inclusion (a repayment
    // lands first, someone else exits). Simulate again to say why; the guard
    // re-checks on chain, so a stale "tripped" can never pay out.
    const again = await server.simulateTransaction(tx).catch(() => null);
    const why = again && rpc.Api.isSimulationError(again) ? explain(again.error) : explain(msg);
    return { order, status: "tripped-but-failed", reason, error: `${why} (pool changed before the transaction landed)` };
  }
}

export async function tick(keeper: Keypair, orders: ExitOrder[]): Promise<TickResult[]> {
  const out: TickResult[] = [];
  for (const o of orders) out.push(await tryOrder(keeper, o));
  return out;
}

// ---------------------------------------------------------------- CLI

async function main() {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node keeper/keeper.ts <orders-dir> [--interval seconds]");
    process.exit(2);
  }
  const i = process.argv.indexOf("--interval");
  const interval = (i > 0 ? Number(process.argv[i + 1]) : 10) * 1000;
  const keeper = process.env.KEEPER_SECRET ? Keypair.fromSecret(process.env.KEEPER_SECRET) : Keypair.random();
  if (!process.env.KEEPER_SECRET) await fund(keeper);
  const done = join(dir, "done");
  mkdirSync(done, { recursive: true });
  console.log(`keeper ${keeper.publicKey()} watching ${dir} every ${interval / 1000}s`);

  for (;;) {
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const order = JSON.parse(readFileSync(join(dir, f), "utf8")) as ExitOrder;
      const r = await tryOrder(keeper, order).catch((e) => ({ order, status: "error", error: String(e) }) as const);
      const who = order.user.slice(0, 6);
      if (r.status === "exited") {
        console.log(`${who}: ${r.reason} -> exited ${r.amountOut} stroops  ${TESTNET.explorer}/tx/${r.hash}`);
        renameSync(join(dir, f), join(done, f));
      } else if (r.status === "expired" || r.status === "not-armed") {
        console.log(`${who}: ${r.status === "expired" ? "order expired" : r.error}; retiring order`);
        renameSync(join(dir, f), join(done, f));
      } else if (r.status === "tripped-but-failed") {
        console.log(`${who}: ${r.reason} tripped, exit refused: ${r.error}`);
      } else if (r.status === "error") {
        console.log(`${who}: ${r.error}`);
      } else {
        console.log(`${who}: calm`);
      }
    }
    await new Promise((res) => setTimeout(res, interval));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
