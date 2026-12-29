// Record the guard events of one wallet, read from testnet.
//
//   node scripts/wallet-exits.ts <G... address> <from ledger>
//
// Writes analysis/wallet-exits.json. RPC keeps events for about a week, so the
// file is the record and the transaction links are the check.

import { readFileSync, writeFileSync } from "node:fs";
import { rpc, scValToNative } from "@stellar/stellar-sdk";

const [address, from] = process.argv.slice(2);
if (!address || !from) throw new Error("usage: node scripts/wallet-exits.ts <address> <from ledger>");
const root = new URL("../", import.meta.url);
const facts = JSON.parse(readFileSync(new URL("facts.json", root), "utf8")) as { key: string; value: string }[];
const guard = facts.find((f) => f.key === "playground.guard")!.value;
const server = new rpc.Server("https://soroban-testnet.stellar.org");
const horizon = "https://horizon-testnet.stellar.org/transactions/";

const { events } = await server.getEvents({ startLedger: Number(from), filters: [{ type: "contract", contractIds: [guard] }], limit: 200 });
const rows = [];
for (const e of events) {
  const [name, user] = e.topic.map((t) => String(scValToNative(t)));
  if (user !== address) continue;
  const v = scValToNative(e.value) as Record<string, unknown>;
  const tx = (await (await fetch(horizon + e.txHash)).json()) as { source_account: string; successful: boolean };
  if (!tx.successful) throw new Error(`${e.txHash} did not succeed`);
  rows.push({
    event: name,
    at: e.ledgerClosedAt,
    ledger: e.ledger,
    tx: e.txHash,
    submitted_by: tx.source_account,
    ...(name === "exited" ? { amount_out: Number(v.amount_out) / 1e7, util_bps: v.util_bps } : { max_util_bps: v.max_util_bps }),
  });
}
writeFileSync(new URL("analysis/wallet-exits.json", root), JSON.stringify({ guard, address, events: rows }, null, 1) + "\n");
console.log(rows);
