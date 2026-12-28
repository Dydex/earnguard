// Would the cash free in a pool cover one deposit, and how late can that
// depositor's exit line be? Pure arithmetic on a reserve's supplied and
// borrowed totals, in stroops; the page and the tests share it.
//
// Blend refuses a withdrawal that would take utilization to 100%, so a deposit
// is covered only while more than its size is free. As others leave, borrowed
// stays put and supplied falls: at utilization u, supplied is borrowed / u and
// free cash is borrowed × (1 − u) / u. The deposit is still covered while that
// is above its size, i.e. while u < borrowed / (borrowed + deposit).

const BPS = 10_000n;

export interface Cover {
  free: bigint;
  /** More is free than the deposit: Blend would pay it all right now. */
  covered: boolean;
  /** What others can withdraw first before it is no longer covered. */
  room: bigint;
  utilBps: number;
  /** The highest whole-percent line that still leaves enough for this deposit in one exit, if it is above today's utilization. */
  latestLineBps: number | null;
}

export const freeAt = (borrowed: bigint, lineBps: number) => (borrowed * (BPS - BigInt(lineBps))) / BigInt(lineBps);

export function cover(deposit: bigint, supplied: bigint, borrowed: bigint): Cover {
  const free = supplied - borrowed;
  const utilBps = supplied > 0n ? Number((borrowed * BPS) / supplied) : 0;
  const covered = deposit < free;
  let latestLineBps: number | null = null;
  if (covered && borrowed > 0n) {
    const exact = Number((borrowed * BPS) / (borrowed + deposit));
    let line = Math.min(9_900, Math.floor(exact / 100) * 100);
    if (freeAt(borrowed, line) <= deposit) line -= 100;
    if (line > utilBps) latestLineBps = line;
  }
  return { free, covered, room: covered ? free - deposit : 0n, utilBps, latestLineBps };
}

/** "1000", "$1,000.50" → stroops; anything else → null. */
export function parseAmount(s: string): bigint | null {
  const m = /^\$?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,7}))?$/.exec(s.trim());
  if (!m) return null;
  const v = BigInt(m[1].replaceAll(",", "")) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0"));
  return v > 0n && v < 10n ** 17n ? v : null; // under $10 billion
}
