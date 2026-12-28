// Copy the live mainnet state that a replay of the Fixed v2.1 USDC reserve
// needs into a file a local Soroban test can load. Read-only: it simulates
// calls on mainnet RPC to learn which ledger entries they touch, then reads
// those entries in one getLedgerEntries call so they all come from one ledger.
//
//   node scripts/fork-snapshot.ts <dir of exposure *.jsonl>
//
// Writes contracts/earn-guard/tests/fixtures/mainnet-fixed.txt: a JSON header
// line, then one "<key xdr> <entry data xdr> <last modified> <live until>"
// line per entry (base64). contracts/earn-guard/tests/mainnet_fork.rs loads it.

import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { Address, BASE_FEE, Operation, TransactionBuilder, contract, nativeToScVal, rpc, xdr, scValToNative } from "@stellar/stellar-sdk";
import { MAINNET } from "./lib/mainnet.ts";

setDefaultAutoSelectFamilyAttemptTimeout(5000);

const dir = process.argv[2];
if (!dir) throw new Error("usage: node scripts/fork-snapshot.ts <dir of exposure *.jsonl>");
const OUT = fileURLToPath(new URL("../contracts/earn-guard/tests/fixtures/mainnet-fixed.txt", import.meta.url));

const wasm = (f: string) => readFileSync(fileURLToPath(new URL(`../vendor/blend-v2/${f}`, import.meta.url)));
const poolSpec = contract.Spec.fromWasm(wasm("pool.wasm"));
const server = new rpc.Server(MAINNET.rpcUrl);

async function call(method: string, params: unknown): Promise<any> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(MAINNET.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }).then((r) => r.json());
      if (r.error) throw new Error(`${method}: ${JSON.stringify(r.error)}`);
      return r.result;
    } catch (e) {
      if (i >= 3) throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

// 1. Every address that held a Positions entry in the scanned window.
const addresses = new Set<string>();
for (const f of readdirSync(dir, { recursive: true }) as string[]) {
  if (!/\d{4}-\d\d-\d\d\.jsonl$/.test(f)) continue;
  for (const line of readFileSync(`${dir}/${f}`, "utf8").split("\n")) if (line) addresses.add(JSON.parse(line).address);
}

const positionsKey = (a: string) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(MAINNET.pool).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Positions"), new Address(a).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

// 2. Their positions now, and the USDC reserve's index and b_rate.
async function sim(source: string, id: string, method: string, args: xdr.ScVal[]) {
  // Public RPCs behind load balancers sometimes answer from a node out of sync.
  let account;
  for (let i = 0; ; i++) {
    try {
      account = await server.getAccount(source);
      break;
    } catch (e) {
      if (i >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: MAINNET.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: id, function: method, args }))
    .setTimeout(30)
    .build();
  const r = await call("simulateTransaction", { transaction: tx.toXDR(), authMode: "record_allow_nonroot" });
  if (r.error) throw new Error(`${method}: ${r.error}`);
  return r;
}
const reserveSim = await sim(MAINNET.source, MAINNET.pool, "get_reserve", [new Address(MAINNET.usdc).toScVal()]);
const reserve = poolSpec.funcResToNative("get_reserve", xdr.ScVal.fromXDR(reserveSim.results[0].xdr, "base64")) as any;
const index = Number(reserve.config.index);
const bRate = BigInt(reserve.data.b_rate);
const SCALAR_12 = 1_000_000_000_000n;

type Holder = { address: string; collateral: bigint; supply: bigint; usdc: bigint; liabilities: number };
const holders: Holder[] = [];
const list = [...addresses];
for (let i = 0; i < list.length; i += 100) {
  const r = await call("getLedgerEntries", { keys: list.slice(i, i + 100).map((a) => positionsKey(a).toXDR("base64")) });
  for (const e of r.entries ?? []) {
    const data = (xdr.LedgerEntryData.fromXDR(e.xdr, "base64") as any).value;
    const user = scValToNative(data.key)[1] as string;
    const p = scValToNative(data.val) as { collateral: Map<number, bigint> | Record<string, bigint>; supply: any; liabilities: any };
    const get = (m: any) => BigInt((m instanceof Map ? m.get(index) : m?.[index]) ?? 0);
    const size = (m: any) => (m instanceof Map ? m.size : Object.keys(m ?? {}).length);
    const collateral = get(p.collateral);
    const supply = get(p.supply);
    holders.push({ address: user, collateral, supply, usdc: ((collateral + supply) * bRate) / SCALAR_12, liabilities: size(p.liabilities) });
  }
}

// 3. The cast. Only holders with no debt anywhere in the pool, so no
//    withdrawal is limited by their own health factor. Most of the supply sits
//    in contract accounts (vaults), so the large holders may be contracts; the
//    two small depositors are plain accounts (G...), as a person would be.
const clean = holders.filter((h) => h.liabilities === 0 && h.usdc > 0n).sort((a, b) => (b.usdc > a.usdc ? 1 : -1));
const supplied = (BigInt(reserve.data.b_supply) * bRate) / SCALAR_12;
const borrowed = (BigInt(reserve.data.d_supply) * BigInt(reserve.data.d_rate)) / SCALAR_12;
const free = supplied - borrowed;
const USD = 10_000_000n;
const small = clean.filter((h) => h.address.startsWith("G") && h.usdc >= 100n * USD && h.usdc <= 25_000n * USD);
const large: Holder[] = [];
let cum = 0n;
for (const h of clean) {
  if (cum > free + free / 4n) break;
  if (small.includes(h)) continue;
  large.push(h);
  cum += h.usdc;
}
console.error(`holders ${holders.length}, no debt ${clean.length}, small G ${small.length}, large ${large.length} hold $${cum / USD}, free $${free / USD}`);
if (cum <= free || small.length < 2) throw new Error("cast incomplete");
// The two small depositors whose balances are closest to each other: one is guarded, one is not.
small.sort((a, b) => (a.usdc > b.usdc ? 1 : -1));
let pair = [small[0], small[1]];
for (let i = 1; i < small.length; i++) if (small[i].usdc - small[i - 1].usdc < pair[1].usdc - pair[0].usdc) pair = [small[i - 1], small[i]];
const [guarded, twin] = pair;
const cast = [...large, guarded, twin];

// 4. Footprints. A 1 USDC withdrawal by each cast member touches their
//    position, emissions and trustline plus every pool, backstop and token
//    entry a withdrawal needs; the reads add the factory and backstop data.
const keys = new Set<string>();
const addFootprint = (r: any) => {
  // stellar-sdk 17 exposes XDR fields as properties.
  const fp = (xdr.SorobanTransactionData.fromXDR(r.transactionData, "base64") as any).resources.footprint;
  for (const k of [...fp.readOnly, ...fp.readWrite]) keys.add(k.toXDR("base64"));
};
const request = (h: Holder) =>
  poolSpec.funcArgsToScVals("submit", {
    from: h.address,
    spender: h.address,
    to: h.address,
    requests: [{ address: MAINNET.usdc, amount: 10_000_000n, request_type: h.collateral > 0n ? 3 : 1 }],
  });
for (const h of cast) addFootprint(await sim(MAINNET.source, MAINNET.pool, "submit", request(h)));
addFootprint(reserveSim);
addFootprint(await sim(MAINNET.source, MAINNET.pool, "get_config", []));
addFootprint(await sim(MAINNET.source, MAINNET.poolFactory, "is_pool", [new Address(MAINNET.pool).toScVal()]));
addFootprint(await sim(MAINNET.source, MAINNET.backstop, "pool_data", [new Address(MAINNET.pool).toScVal()]));

// 5. One read, one ledger.
const keyList = [...keys];
if (keyList.length > 200) throw new Error(`${keyList.length} keys: more than one getLedgerEntries call`);
const got = await call("getLedgerEntries", { keys: keyList });
const ledger = got.latestLedger as number;
const header = await call("getLedgers", { startLedger: ledger, pagination: { limit: 1 } });
const info = header.ledgers[0];
const latest = await server.getLatestLedger();

const usd = (v: bigint) => Number(v / 100_000n) / 100;
const meta = {
  source: "mainnet",
  rpc: MAINNET.rpcUrl,
  ledger,
  closed_at: new Date(Number(info.ledgerCloseTime) * 1000).toISOString(),
  timestamp: Number(info.ledgerCloseTime),
  mainnet_protocol: latest.protocolVersion,
  network_id: createHash("sha256").update(MAINNET.passphrase).digest("hex"),
  pool: MAINNET.pool,
  backstop: MAINNET.backstop,
  pool_factory: MAINNET.poolFactory,
  usdc: MAINNET.usdc,
  usdc_index: index,
  supplied_usdc: usd(supplied),
  borrowed_usdc: usd(borrowed),
  free_usdc: usd(free),
  holders_scanned: holders.length,
  large: large.map((h) => ({ address: h.address, bucket: h.collateral > 0n ? "collateral" : "supply", usdc: usd(h.usdc) })),
  guarded: { address: guarded.address, bucket: guarded.collateral > 0n ? "collateral" : "supply", usdc: usd(guarded.usdc) },
  twin: { address: twin.address, bucket: twin.collateral > 0n ? "collateral" : "supply", usdc: usd(twin.usdc) },
  entries: got.entries.length,
  keys_absent: keyList.length - got.entries.length,
};
const lines = got.entries.map((e: any) => `${e.key} ${e.xdr} ${e.lastModifiedLedgerSeq} ${e.liveUntilLedgerSeq ?? 0}`);
mkdirSync(new URL("../contracts/earn-guard/tests/fixtures/", import.meta.url), { recursive: true });
writeFileSync(OUT, JSON.stringify(meta) + "\n" + lines.join("\n") + "\n");
console.log(JSON.stringify({ ...meta, large: meta.large.length }, null, 1));
