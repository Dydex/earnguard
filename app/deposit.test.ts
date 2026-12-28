import assert from "node:assert/strict";
import { test } from "node:test";
import { depositOf } from "../scripts/lib/mainnet.ts";
import { cover, freeAt, parseAmount } from "./deposit.ts";

const M = 10_000_000n; // one USDC
// About today's Fixed v2.1 reserve: $27.9M supplied, $23.8M borrowed.
const S = 27_900_000n * M;
const B = 23_800_000n * M;

test("a small deposit is covered and can wait", () => {
  const c = cover(1_000n * M, S, B);
  assert.equal(c.covered, true);
  assert.equal(c.free, 4_100_000n * M);
  assert.equal(c.room, 4_099_000n * M);
  assert.equal(c.latestLineBps, 9_900);
});

test("a deposit as large as the free cash is refused, because Blend stops at 100%", () => {
  assert.equal(cover(4_100_000n * M, S, B).covered, false);
  assert.equal(cover(4_100_000n * M - 1n, S, B).covered, true);
  assert.equal(cover(5_000_000n * M, S, B).latestLineBps, null);
});

test("the latest line leaves enough cash, and one percent later does not", () => {
  for (const dollars of [250_000n, 300_000n, 1_000_000n, 2_000_000n, 3_000_000n]) {
    const d = dollars * M;
    const line = cover(d, S, B).latestLineBps!;
    assert.ok(freeAt(B, line) > d, `$${dollars} at ${line}`);
    assert.ok(freeAt(B, line + 100) <= d, `$${dollars} at ${line + 100}`);
  }
});

test("no line is offered when even today's utilization is past it", () => {
  const c = cover(4_050_000n * M, S, B);
  assert.equal(c.covered, true);
  assert.equal(c.latestLineBps, null);
});

test("an empty pool does not divide by zero", () => {
  assert.equal(cover(M, 0n, 0n).covered, false);
  assert.equal(cover(M, 10n * M, 0n).latestLineBps, null);
});

test("amounts", () => {
  assert.equal(parseAmount("1000"), 1_000n * M);
  assert.equal(parseAmount("$1,000.50"), 10_005_000_000n);
  for (const bad of ["", "0", "-5", "1e9", "1,00", "abc", "GABC", "99999999999"]) assert.equal(parseAmount(bad), null, bad);
});

test("a position counts USDC in both buckets, and nothing else", () => {
  // The shape the pool's get_positions decodes to.
  const s = { bRate: 1_016_698_543_375n, usdcIndex: 1 };
  const d = depositOf({ collateral: [[1, 344_946_820_771n]], supply: [[0, 5n], [1, 1_000_000_000_000n]], liabilities: [] }, s);
  assert.equal(d.usdc, (1_344_946_820_771n * s.bRate) / 1_000_000_000_000n);
  assert.equal(d.borrows, false);
  assert.equal(depositOf({ collateral: [], supply: [], liabilities: [[0, 7n]] }, s).borrows, true);
  assert.throws(() => depositOf({ collateral: {} as never, supply: [], liabilities: [] }, s), /unexpected position format/);
});
