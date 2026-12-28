// Earn Guard for wallets and apps: everything a deposit screen needs to offer
// "get me out if the pool runs short of cash", in four calls.
//
//   1. armOperation(...)      one contract call the user signs like any other
//   2. ladderAmounts(...)     optional: split the exit into rungs
//   3. signExitOrders(...)    one Soroban authorization entry per rung,
//                             signed with the wallet's signAuthEntry
//   4. handToKeeper(...)      a keeper holds them from here on; the user can
//                             close the page (or run keeper/keeper.ts yourself)
//
// findExits(...) then reads from the chain whether they fired.
//
// Works in the browser and in Node. It needs the guard's and the pool's
// contract specs, read from their wasm (bindContract). Nothing here holds
// keys or funds: the user's wallet signs, and every order can only pay the user.

import { Address, Operation, contract, nativeToScVal, rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { WITHDRAW_ALL, exitRequests, signExitOrder, type ExitOrder } from "../keeper/order.ts";

export { WITHDRAW_ALL, exitRequests, signExitOrder, type ExitOrder };

/** A contract id with the spec used to encode its arguments. */
export interface BoundContract {
  id: string;
  spec: contract.Spec;
}

export function bindContract(id: string, wasm: Uint8Array): BoundContract {
  return { id, spec: contract.Spec.fromWasm(wasm as Buffer) };
}

export interface GuardPolicy {
  /** The reserve asset the user deposited (the USDC contract, for Varial Earn). */
  asset: string;
  /** Exit at or above this utilization, in bps; below 10,000. 9,000 is a good default. */
  maxUtilBps: number;
  /** Exit when this share of the backstop is queued to leave, in bps; 10,000 turns it off. */
  maxQ4wBps: number;
  /** Exit when the pool is put on ice or frozen. */
  exitOnIce: boolean;
}

/** The `arm` call. Put it in a transaction from the user and have them sign it. */
export function armOperation(guard: BoundContract, user: string, pool: string, p: GuardPolicy): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: guard.id,
    function: "arm",
    args: guard.spec.funcArgsToScVals("arm", {
      user,
      pool,
      policy: { asset: p.asset, max_util_bps: p.maxUtilBps, max_q4w_bps: p.maxQ4wBps, exit_on_ice: p.exitOnIce },
    }),
  });
}

/** The `disarm` call: every order signed for this pool stops working. */
export function disarmOperation(guard: BoundContract, user: string, pool: string): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: guard.id,
    function: "disarm",
    args: guard.spec.funcArgsToScVals("disarm", { user, pool }),
  });
}

/**
 * Split an exit into `rungs` orders: equal parts of `held`, then everything
 * that is left. When free cash is short, Blend refuses a withdrawal of
 * everything, but a smaller rung can still get out. The guard keeps the
 * policy armed until the position is empty, so the rungs fire in turn.
 */
export function ladderAmounts(held: bigint, rungs: number): bigint[] {
  if (!Number.isInteger(rungs) || rungs < 1) throw new Error("rungs must be a positive integer");
  const n = BigInt(rungs);
  if (rungs === 1 || held < n) return [WITHDRAW_ALL];
  return [...Array.from({ length: rungs - 1 }, () => held / n), WITHDRAW_ALL];
}

/**
 * Sign one exit order per amount, from the collateral bucket (where Varial
 * Earn deposits go) or the plain supply bucket. `signer` is a Keypair in Node
 * or a callback around the wallet's signAuthEntry in the browser.
 */
export async function signExitOrders(p: {
  guard: BoundContract;
  pool: BoundContract;
  user: string;
  asset: string;
  amounts: bigint[];
  bucket: "collateral" | "supply";
  validUntilLedger: number;
  networkPassphrase: string;
  signer: Parameters<typeof signExitOrder>[0]["signer"];
}): Promise<ExitOrder[]> {
  const orders: ExitOrder[] = [];
  for (const amount of p.amounts) {
    orders.push(
      await signExitOrder({
        guard: p.guard,
        pool: p.pool,
        user: p.user,
        asset: p.asset,
        collateral: p.bucket === "collateral" ? amount : 0n,
        supply: p.bucket === "supply" ? amount : 0n,
        validUntilLedger: p.validUntilLedger,
        networkPassphrase: p.networkPassphrase,
        signer: p.signer,
      }),
    );
  }
  return orders;
}

export interface KeeperAnswer {
  status: "calm" | "exited" | "tripped-but-failed" | "expired" | "not-armed";
  text: string;
  hash?: string;
  /** True when the order is used up or can never fire. */
  done: boolean;
}

/** Hand signed orders (one, or a ladder in firing order) to a keeper that
 * holds them and watches the pool: POST /api/orders on the playground. */
export async function handToKeeper(ordersUrl: string, orders: ExitOrder[]): Promise<{ holding: number }> {
  const r = await fetch(ordersUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ orders }) });
  const j = await r.json();
  if (!r.ok) throw new Error(`keeper: ${r.status} ${j.error ?? ""}`);
  return j;
}

export interface Exit {
  hash: string;
  ledger: number;
  at: string;
  amountOut: bigint;
  utilBps: number;
}

/** The guard's `Exited` events for one depositor and pool since `fromLedger`,
 * oldest first, read from the RPC (which keeps recent ledgers only). */
export async function findExits(server: rpc.Server, guard: string, user: string, pool: string, fromLedger: number): Promise<Exit[]> {
  const topics = [nativeToScVal("exited", { type: "symbol" }), Address.fromString(user).toScVal(), Address.fromString(pool).toScVal()];
  const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: [guard], topics: [topics.map((v) => v.toXDR("base64"))] }];
  const { oldestLedger, latestLedger } = await server.getHealth();
  const startLedger = Math.min(latestLedger, Math.max(fromLedger, oldestLedger + 10));
  const out: Exit[] = [];
  // One request scans a limited range of ledgers, so follow the cursor.
  let page = await server.getEvents({ startLedger, filters, limit: 100 });
  for (let i = 0; ; i++) {
    for (const e of page.events) {
      const d = scValToNative(e.value);
      out.push({ hash: e.txHash, ledger: e.ledger, at: e.ledgerClosedAt, amountOut: BigInt(d.amount_out), utilBps: Number(d.util_bps) });
    }
    // A cursor starts with the ledger it reached, times 2^32.
    if (i >= 30 || !page.cursor || Number(BigInt(page.cursor.split("-")[0]) >> 32n) >= page.latestLedger) return out;
    page = await server.getEvents({ cursor: page.cursor, filters, limit: 100 });
  }
}

/** Ask a keeper to try one order once, without holding it. It speaks the playground's /api/keeper protocol. */
export async function sendToKeeper(keeperUrl: string, order: ExitOrder): Promise<KeeperAnswer> {
  const r = await fetch(keeperUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ order }) });
  const j = await r.json();
  if (!r.ok) throw new Error(`keeper: ${r.status} ${j.error ?? ""}`);
  return j as KeeperAnswer;
}
