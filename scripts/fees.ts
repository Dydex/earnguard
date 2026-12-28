// What arming and exiting cost on testnet, read from the chain: node scripts/fees.ts
//
// Writes analysis/fees.json. The first `arm` on a fresh guard also pays the
// storage rent of the contract and its code (arm extends both to 120 days), so
// it costs far more than every later one. The split comes from each
// transaction's own meta (rentFeeCharged).
import { readFileSync, writeFileSync } from "node:fs";
import { rpc, scValToNative } from "@stellar/stellar-sdk";

const root = (p: string) => new URL(`../${p}`, import.meta.url);
const facts = new Map<string, unknown>(JSON.parse(readFileSync(root("facts.json"), "utf8")).map((f: { key: string; value: unknown }) => [f.key, f.value]));
const server = new rpc.Server(process.env.RPC_URL ?? "https://soroban-testnet.stellar.org");

async function cost(hash: string) {
  const tx = await server.getTransaction(hash);
  if (tx.status !== "SUCCESS") throw new Error(`${hash}: ${tx.status}`);
  const meta = tx.resultMetaXdr as unknown as Record<string, { sorobanMeta: { ext: { v1: Record<string, unknown> } } }>;
  const charged = (meta.v4 ?? meta.v3).sorobanMeta.ext.v1;
  const rent = charged.rentFeeCharged;
  if (rent === undefined) throw new Error(`${hash}: no rent fee in the transaction meta`);
  return {
    hash,
    at: new Date(Number(tx.createdAt) * 1000).toISOString(),
    fee_xlm: Number((tx.resultXdr as unknown as { feeCharged: bigint }).feeCharged) / 1e7,
    rent_xlm: Number(rent) / 1e7,
  };
}

// The recorded run: Alice arms first on a fresh guard, then arms again.
const first = await cost(String(facts.get("demo.tx.arm_alice")));
const again = await cost(String(facts.get("demo.tx.rearm_alice")));

// The live app's guard: every arm and exit the RPC still remembers.
const guard = String(facts.get("playground.guard"));
const latest = (await server.getLatestLedger()).sequence;
const seen: { hash: string; name: string }[] = [];
let page = await server.getEvents({ startLedger: Math.max(latest - 17_000, 1), filters: [{ type: "contract", contractIds: [guard] }], limit: 200 });
for (let i = 0; i < 12; i++) {
  seen.push(...page.events.map((e) => ({ hash: e.txHash, name: String(scValToNative(e.topic[0])) })));
  if (page.latestLedger <= Number(BigInt(page.cursor.split("-")[0]) >> 32n)) break;
  page = await server.getEvents({ cursor: page.cursor, filters: [{ type: "contract", contractIds: [guard] }], limit: 200 });
}
const costs = async (name: string) => {
  const hashes = [...new Set(seen.filter((e) => e.name === name).map((e) => e.hash))].slice(-20);
  const all: Awaited<ReturnType<typeof cost>>[] = [];
  for (let i = 0; i < hashes.length; i += 5) all.push(...(await Promise.all(hashes.slice(i, i + 5).map(cost))));
  const fees = all.map((c) => c.fee_xlm).sort((a, b) => a - b);
  return { count: all.length, min_xlm: fees[0], median_xlm: fees[fees.length >> 1], max_xlm: fees.at(-1), last: all.at(-1) };
};
const out = { measured_at: new Date().toISOString(), guard, first_arm: first, second_arm: again, live_arm: await costs("armed"), live_exit: await costs("exited") };
writeFileSync(root("analysis/fees.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 2));
