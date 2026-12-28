import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Curve, clock, firesAt, lowest, minutesToShut, parse, recovered } from "./replay.ts";

const read = (p: string) => JSON.parse(readFileSync(new URL(`../analysis/exposure/yieldblox/${p}`, import.meta.url), "utf8"));
const curve = read("curve.json") as Curve;
const summary = read("summary.json");
const points = parse(curve);

test("a 90% line fires where timeline.py says it does", () => {
  const p = firesAt(points, summary.guard_line_bps)!;
  assert.equal(p.ledger, summary.cross_ledger);
  assert.equal(p.utilBps, summary.cross_util_bps);
  assert.equal(p.free, summary.cross_free);
  assert.equal(clock(curve, p.t), summary.cross_at.slice(11, 16));
  assert.equal(minutesToShut(points, p), summary.minutes_line_to_99);
});

test("the lowest point is the one in the summary", () => {
  const p = lowest(points);
  assert.equal(p.ledger, summary.lowest_free_ledger);
  assert.equal(p.free, summary.lowest_free);
  assert.equal(p.supplied, summary.lowest_free_supplied);
});

test("a later line never leaves earlier, or with more cash", () => {
  let prev = firesAt(points, 8_100)!;
  for (let line = 8_200; line <= 9_900; line += 100) {
    const p = firesAt(points, line)!;
    assert.ok(p.utilBps >= line && p.t >= prev.t && p.free <= prev.free, `line ${line}`);
    prev = p;
  }
});

test("the cash came back that night, and the page has to say so", () => {
  const p = recovered(points)!;
  assert.ok(p.t > lowest(points).t);
  assert.ok(p.free >= points[0].free);
});

test("the points are in order and inside the window", () => {
  for (let i = 1; i < points.length; i++) assert.ok(points[i].ledger > points[i - 1].ledger && points[i].t >= points[i - 1].t);
  assert.ok(points[0].t < 0 && points.at(-1)!.t <= curve.seconds);
});
