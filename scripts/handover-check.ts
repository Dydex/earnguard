// Try to get out of the empty testnet pool, and to misuse the signed orders.
//
//   npm run handover:check
//
// Simulations only: no keys, nothing sent. Exit code 0 if the handover goes
// through and every other case is refused with the error it should be.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TESTNET, bind, retryDropped, server } from "./lib/net.ts";
import { WASM } from "./lib/stack.ts";
import { runCase } from "../app/attacks.ts";
import { handoverCases, type HandoverTargets } from "../app/handover-cases.ts";

retryDropped(5);
const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const t = JSON.parse(readFileSync(root("deployments/handover-targets.json"), "utf8")) as HandoverTargets;
const matcher = JSON.parse(readFileSync(root("deployments/handover.json"), "utf8")).accounts.matcher as string;

const list = handoverCases(t, bind(t.handover, WASM.handover), bind(t.pool, WASM.pool), matcher);
const results = await Promise.all(list.map(async (c) => ({ c, r: await runCase(server, TESTNET.passphrase, matcher, c) })));
for (const { c, r } of results) console.log(`${r.verdict.padEnd(8)} ${c.title.padEnd(42)} ${r.chain}`);
const others = results.filter(({ c }) => c.expect !== null);
const refused = others.filter(({ r }) => r.verdict === "refused").length;
const handover = results.some(({ c, r }) => c.expect === null && r.verdict === "paid");
console.log(`\nhandover ${handover ? "goes through" : "does NOT go through"}; ${refused} of ${others.length} other cases refused with the expected error`);
if (process.argv.includes("--save")) {
  writeFileSync(
    root("analysis/handover.json"),
    JSON.stringify({ at: new Date().toISOString(), contract: t.handover, others: others.length, refused, handover, cases: results.map(({ c, r }) => ({ id: c.id, ...r })) }, null, 2) + "\n",
  );
}
process.exit(handover && refused === others.length ? 0 : 1);
