// The hosted keeper's watch loop, one step at a time.
//
// A visitor's signed orders are handed over once (POST /api/orders) and become
// one job. Each step tries the next order; if the pool is still calm, the job
// is queued again with a delay. Nothing depends on the visitor's tab staying
// open. The queue is Vercel Queues in production (app/vercel.ts) and timers in
// the local server (app/server.ts).
//
// The job carries everything it needs, so there is no database. Holding an
// order gives no power over it: the signature fixes the amount and the
// recipient, and the guard decides whether it may run.

import type { ExitOrder } from "../keeper/order.ts";
import type { TickResult } from "../keeper/keeper.ts";

export type Job =
  | { kind: "watch"; id: string; since: number; hop: number; orders: ExitOrder[] }
  /** Set the shared demo pool back to calm once it has been left alone. */
  | { kind: "calm"; id: string; hop: number };

/** Queue a job. The same (id, hop) must be accepted at most once. */
export type Dispatch = (job: Job, delaySeconds: number) => Promise<void>;

/** Seconds until the next check, by how long the order has been held. Most
 * visitors start a run within minutes; an abandoned order is checked less
 * often so it does not use up the free queue quota. */
export function nextDelay(heldSeconds: number): number {
  if (heldSeconds < 15 * 60) return 10;
  if (heldSeconds < 2 * 3600) return 60;
  if (heldSeconds < 24 * 3600) return 5 * 60;
  return 15 * 60;
}

const LEDGER_SECONDS = 5;

/** Seconds until a hot pool goes back to calm, 0 for now. A job that finds a
 * newer run waits for it instead of giving up, so one lost job cannot leave
 * the pool hot. Takes the newest of several reads, since an RPC node can lag. */
export function calmIn(reads: { latestLedger: number; movedAtLedger: number }[], after: number): number {
  const latest = Math.max(...reads.map((r) => r.latestLedger));
  const moved = Math.max(...reads.map((r) => r.movedAtLedger));
  return Math.max(0, after - (latest - moved) * LEDGER_SECONDS);
}

/** Try the orders in turn. Returns the ones still worth holding. A rung whose
 * nonce is already spent has fired (here, or from another keeper): skip it. */
export async function stepOrders(
  orders: ExitOrder[],
  tryOne: (o: ExitOrder) => Promise<TickResult>,
  log: (r: TickResult) => void = () => {},
): Promise<ExitOrder[]> {
  let left = orders;
  while (left.length) {
    const r = await tryOne(left[0]);
    log(r);
    if (r.status === "expired" || r.status === "not-armed") return [];
    const used = r.status === "tripped-but-failed" && r.error.startsWith("order already used");
    if (r.status !== "exited" && !used) return left;
    left = left.slice(1);
  }
  return left;
}
