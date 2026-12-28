// Merge the per-day scans and read every found depositor's current position.
//
//   node analysis/exposure/merge.ts
//
// Reads analysis/exposure/results/*.jsonl (written by scan.py), then for each
// address reads its current Positions entry in the pool from mainnet RPC,
// and writes results/summary.json, results/depositors.csv and RESULT.md.

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Address, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { MAINNET, mainnetSnapshot } from "../../scripts/lib/mainnet.ts";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const RES = here("./results/");
const server = new rpc.Server(MAINNET.rpcUrl);
const SCALAR_12 = 1_000_000_000_000n;
const usdc = (stroops: bigint) => Number(stroops) / 1e7;
const fmt = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

async function retry<T>(label: string, f: () => Promise<T>, tries = 6): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= tries) throw new Error(`${label}: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

const dataKey = (key: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: new Address(MAINNET.pool).toScAddress(), key, durability: xdr.ContractDataDurability.persistent }),
  );
const positionsKey = (addr: string) => dataKey(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Positions"), new Address(addr).toScVal()]));
const pick = (m: unknown, index: number): bigint => {
  if (!m) return 0n;
  const pairs: [unknown, unknown][] = m instanceof Map ? [...m.entries()] : Object.entries(m as object);
  const hit = pairs.find(([k]) => Number(k) === index);
  return hit ? BigInt(hit[1] as bigint) : 0n;
};

// ---------------------------------------------------------------- scans

const days = readdirSync(RES).filter((f) => f.endsWith(".done.json")).sort();
const metas = days.map((f) => JSON.parse(readFileSync(RES + f, "utf8")));
const lastSeen = new Map<string, number>();
for (const f of readdirSync(RES).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f))) {
  for (const line of readFileSync(RES + f, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line);
    lastSeen.set(r.address, Math.max(lastSeen.get(r.address) ?? 0, r.ledger));
  }
}
const addresses = [...lastSeen.keys()].sort();

// USDC utilization over the window, time-weighted between reserve changes.
interface UtilRow {
  ledger: number;
  at: string;
  asset: string;
  util_bps: number;
}
const series: UtilRow[] = readdirSync(RES)
  .filter((f) => f.endsWith(".util.jsonl"))
  .flatMap((f) => readFileSync(RES + f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as UtilRow))
  .filter((r) => r.asset === MAINNET.usdc)
  .sort((a, b) => a.ledger - b.ledger);
const secondsAbove = (bps: number) => {
  let s = 0;
  for (let i = 0; i + 1 < series.length; i++) {
    if (series[i].util_bps >= bps) s += (Date.parse(series[i + 1].at.replace(" ", "T") + "Z") - Date.parse(series[i].at.replace(" ", "T") + "Z")) / 1000;
  }
  return s;
};
const peak = series.reduce((m, r) => (r.util_bps > m.util_bps ? r : m), series[0] ?? { ledger: 0, at: "", asset: "", util_bps: 0 });
const windowSeconds = series.length > 1 ? (Date.parse(series.at(-1)!.at.replace(" ", "T") + "Z") - Date.parse(series[0].at.replace(" ", "T") + "Z")) / 1000 : 0;
console.log(`${metas.length} days scanned, ${addresses.length} addresses`);

// ---------------------------------------------------------------- current state

const snap = await retry("snapshot", mainnetSnapshot);
const resData = await retry("ResData", () => server.getLedgerEntries(dataKey(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("ResData"), new Address(MAINNET.usdc).toScVal()]))));
const resConfig = await retry("ResConfig", () => server.getLedgerEntries(dataKey(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("ResConfig"), new Address(MAINNET.usdc).toScVal()]))));
const rd = scValToNative((resData.entries[0].val as any).value.val);
const rc = scValToNative((resConfig.entries[0].val as any).value.val);
const index = Number(rc.index);
const bRate = BigInt(rd.b_rate);
const bSupply = BigInt(rd.b_supply);
const ledger = resData.latestLedger;

interface Depositor {
  address: string;
  bTokens: bigint;
  usdc: number;
  borrowedUsdc: number;
  lastSeenLedger: number;
}
const depositors: Depositor[] = [];
let missing = 0;
for (let i = 0; i < addresses.length; i += 100) {
  const batch = addresses.slice(i, i + 100);
  const res = await retry(`positions ${i}`, () => server.getLedgerEntries(...batch.map(positionsKey)));
  const byAddr = new Map<string, any>();
  for (const e of res.entries as any[]) {
    const k = scValToNative(e.val.value.key) as [string, string];
    byAddr.set(String(k[1]), scValToNative(e.val.value.val));
  }
  for (const a of batch) {
    const p = byAddr.get(a);
    if (!p) {
      missing++;
      continue;
    }
    const b = pick(p.supply, index) + pick(p.collateral, index);
    const d = pick(p.liabilities, index);
    if (b > 0n) {
      depositors.push({
        address: a,
        bTokens: b,
        usdc: usdc((b * bRate) / SCALAR_12),
        borrowedUsdc: usdc((d * BigInt(rd.d_rate)) / SCALAR_12),
        lastSeenLedger: lastSeen.get(a)!,
      });
    }
  }
  if (i % 1000 === 0) console.log(`read ${Math.min(i + 100, addresses.length)}/${addresses.length}`);
}

// ---------------------------------------------------------------- figures

depositors.sort((a, b) => b.usdc - a.usdc);
const supplied = usdc(snap.supplied);
const free = usdc(snap.supplied - snap.borrowed);
const found = depositors.reduce((s, d) => s + d.usdc, 0);
const foundB = depositors.reduce((s, d) => s + d.bTokens, 0n);
const coverage = Number((foundB * 10_000n) / bSupply) / 100;
const top = (n: number) => depositors.slice(0, n).reduce((s, d) => s + d.usdc, 0);
let k = 0;
for (let acc = 0; k < depositors.length && acc <= free; k++) acc += depositors[k].usdc;
const exceeds = depositors.slice(0, k).reduce((s, d) => s + d.usdc, 0) > free;
const rest = depositors.slice(k);
const summary = {
  pool: MAINNET.pool,
  ledger,
  read_at: new Date().toISOString(),
  days_scanned: metas.length,
  first_day: metas[0]?.date,
  last_day: metas.at(-1)?.date,
  ledgers_scanned: metas.reduce((s, m) => s + m.ledgers - m.missing.length, 0),
  ledgers_missing: metas.reduce((s, m) => s + m.missing.length, 0),
  addresses_found: addresses.length,
  positions_missing: missing,
  depositors: depositors.length,
  usdc_supplied: supplied,
  usdc_free: free,
  usdc_found: found,
  coverage_pct: coverage,
  top1_usdc: top(1),
  top5_usdc: top(5),
  top10_usdc: top(10),
  top25_usdc: top(25),
  k_largest_exceed_free: exceeds ? k : null,
  rest_depositors: exceeds ? rest.length : null,
  rest_usdc: exceeds ? rest.reduce((s, d) => s + d.usdc, 0) : null,
  under_1k: depositors.filter((d) => d.usdc < 1_000).length,
  under_10k: depositors.filter((d) => d.usdc < 10_000).length,
  util_changes: series.length,
  util_window_hours: Math.round(windowSeconds / 360) / 10,
  util_hours_at_or_above_85: Math.round(secondsAbove(8500) / 360) / 10,
  util_hours_at_or_above_90: Math.round(secondsAbove(9000) / 360) / 10,
  util_hours_at_or_above_95: Math.round(secondsAbove(9500) / 360) / 10,
  util_hours_at_or_above_99: Math.round(secondsAbove(9900) / 360) / 10,
  util_peak_bps: peak.util_bps,
  util_peak_at: peak.at,
  util_peak_ledger: peak.ledger,
};
writeFileSync(RES + "summary.json", JSON.stringify(summary, null, 1) + "\n");
writeFileSync(
  RES + "depositors.csv",
  "address,usdc,borrowed_usdc,b_tokens,last_seen_ledger\n" +
    depositors.map((d) => `${d.address},${d.usdc.toFixed(2)},${d.borrowedUsdc.toFixed(2)},${d.bTokens},${d.lastSeenLedger}`).join("\n") +
    "\n",
);

const pct = (x: number) => `${((100 * x) / supplied).toFixed(1)}%`;
const L = [
  "# Result: depositor exposure in Fixed v2.1",
  "",
  `Read at mainnet ledger ${ledger}, ${summary.read_at.slice(0, 16).replace("T", " ")} UTC. Scanned ${summary.days_scanned} days`,
  `(${summary.first_day} to ${summary.last_day}, ${summary.ledgers_scanned.toLocaleString("en-US")} ledgers, ${summary.ledgers_missing} missing).`,
  "",
  "| | value |",
  "|---|---|",
  `| USDC supplied (reserve) | ${fmt(supplied)} |`,
  `| free to withdraw | ${fmt(free)} |`,
  `| depositors found | ${depositors.length.toLocaleString("en-US")} (from ${addresses.length.toLocaleString("en-US")} addresses with a position change) |`,
  `| their USDC | ${fmt(found)}, **${coverage}% of the reserve** |`,
  `| largest depositor | ${fmt(top(1))} (${pct(top(1))}) |`,
  `| largest 5 | ${fmt(top(5))} (${pct(top(5))}) |`,
  `| largest 10 | ${fmt(top(10))} (${pct(top(10))}) |`,
  `| largest 25 | ${fmt(top(25))} (${pct(top(25))}) |`,
  exceeds
    ? `| **largest depositors whose USDC exceeds the free cash** | **${k}**; the other ${rest.length.toLocaleString("en-US")} hold ${fmt(summary.rest_usdc!)} |`
    : `| largest depositors whose USDC exceeds the free cash | none: all found depositors together hold less than the free cash |`,
  `| depositors under $1,000 / under $10,000 | ${summary.under_1k.toLocaleString("en-US")} / ${summary.under_10k.toLocaleString("en-US")} |`,
  "",
  `USDC utilization over the window (${summary.util_changes.toLocaleString("en-US")} reserve changes, ${summary.util_window_hours} hours):`,
  `peak ${(summary.util_peak_bps / 100).toFixed(2)}% at ledger ${summary.util_peak_ledger} (${summary.util_peak_at} UTC);`,
  `${summary.util_hours_at_or_above_85} hours at or above 85%, ${summary.util_hours_at_or_above_90} at or above 90%,`,
  `${summary.util_hours_at_or_above_95} at or above 95%, ${summary.util_hours_at_or_above_99} at or above 99%.`,
  "",
  coverage < 90
    ? `Coverage is under 90%: depositors who did not act in the window are missing, so the counts are a lower bound and no claim is made from them until the window is widened.`
    : `Coverage is ${coverage}%, so the window found nearly every USDC depositor.`,
  "",
  "Every address and amount is in [results/depositors.csv](results/depositors.csv). Regenerate: the `exposure` workflow, then `node analysis/exposure/merge.ts`.",
  "",
];
writeFileSync(here("./RESULT.md"), L.join("\n"));
console.log(L.slice(5, 18).join("\n"));
