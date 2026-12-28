// The night of 22 February 2026 in YieldBlox's USDC reserve, replayed against
// an exit line. Pure functions over analysis/exposure/yieldblox/curve.json, so
// the page and the tests read the same numbers.

export interface Point {
  ledger: number;
  /** Seconds after the start of the window. */
  t: number;
  utilBps: number;
  free: number;
  supplied: number;
}

export interface Curve {
  start: string;
  seconds: number;
  points: number[][];
}

export const parse = (c: Curve): Point[] => c.points.map(([ledger, t, utilBps, free, supplied]) => ({ ledger, t, utilBps, free, supplied }));

/** The first recorded change at or past the line: where the guard's check trips. */
export const firesAt = (points: Point[], lineBps: number) => points.find((p) => p.utilBps >= lineBps);

/** The change that left the least cash. */
export const lowest = (points: Point[]) => points.reduce((a, b) => (b.free < a.free ? b : a));

/** The first change after the low with at least as much cash as before the night began. */
export const recovered = (points: Point[]) => {
  const low = lowest(points);
  return points.find((p) => p.t > low.t && p.free >= points[0].free);
};

/** Minutes from a point until the reserve first passed 99%. */
export const minutesToShut = (points: Point[], from: Point) => Math.max(0, Math.round(((firesAt(points, 9_900)?.t ?? from.t) - from.t) / 60));

/** HH:MM UTC of a point. */
export const clock = (c: Curve, t: number) => new Date(Date.parse(`${c.start.replace(" ", "T")}Z`) + t * 1000).toISOString().slice(11, 16);
