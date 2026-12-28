// node --test app/watch.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TickResult } from "../keeper/keeper.ts";
import type { ExitOrder } from "../keeper/order.ts";
import { nextDelay, stepOrders } from "./watch.ts";

const order = (n: number) => ({ collateral: String(n) }) as ExitOrder;
const ladder = [order(1), order(2), order(3)];
const calm = (o: ExitOrder): TickResult => ({ order: o, status: "calm" });
const exited = (o: ExitOrder): TickResult => ({ order: o, status: "exited", reason: "Utilization", hash: "h", amountOut: 1n, feeCharged: 1n });
const refused = (o: ExitOrder, error: string): TickResult => ({ order: o, status: "tripped-but-failed", reason: "Utilization", error });

test("a calm pool keeps every order, and only the first is tried", async () => {
  const tried: string[] = [];
  const left = await stepOrders(ladder, async (o) => (tried.push(o.collateral), calm(o)));
  assert.deepEqual(left, ladder);
  assert.deepEqual(tried, ["1"]);
});

test("a run fires the whole ladder in order", async () => {
  const tried: string[] = [];
  assert.deepEqual(await stepOrders(ladder, async (o) => (tried.push(o.collateral), exited(o))), []);
  assert.deepEqual(tried, ["1", "2", "3"]);
});

test("a rung Blend refuses for lack of cash is kept with the ones after it", async () => {
  const left = await stepOrders(ladder, async (o) => (o.collateral === "1" ? exited(o) : refused(o, "Blend InvalidUtilRate: not enough free liquidity for this amount")));
  assert.deepEqual(left, ladder.slice(1));
});

test("a rung that already fired is skipped, so a job delivered twice still moves on", async () => {
  const left = await stepOrders(ladder, async (o) => (o.collateral === "1" ? refused(o, "order already used (Soroban spent its nonce)") : calm(o)));
  assert.deepEqual(left, ladder.slice(1));
});

test("disarmed and expired orders are dropped", async () => {
  assert.deepEqual(await stepOrders(ladder, async (o) => ({ order: o, status: "not-armed", error: "NotArmed" })), []);
  assert.deepEqual(await stepOrders(ladder, async (o) => ({ order: o, status: "expired" })), []);
});

test("a failed check is thrown, not taken as an answer", async () => {
  await assert.rejects(stepOrders(ladder, async () => Promise.reject(new Error("fetch failed"))));
});

test("checks are 10 s apart at first and never more than 15 minutes apart", () => {
  assert.equal(nextDelay(0), 10);
  let last = 0;
  for (let s = 0; s < 40 * 86_400; s += 600) {
    const d = nextDelay(s);
    assert.ok(d >= last && d <= 900);
    last = d;
  }
});
