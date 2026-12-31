// Try to misuse signed exit orders on the live testnet guard.
//
//   npm run attack
//
// Simulations only: no keys, nothing sent. Exit code 0 if the honest control
// goes through and every attack is refused with the error it should be.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TESTNET, bind, retryDropped, server } from "./lib/net.ts";
import { WASM } from "./lib/stack.ts";
import { cases, runCase, type Targets } from "../app/attacks.ts";

retryDropped(5);
const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const t = JSON.parse(readFileSync(root("deployments/attack-targets.json"), "utf8")) as Targets;
const attacker = JSON.parse(readFileSync(root("deployments/playground.json"), "utf8")).deployer as string;

const list = cases(t, bind(t.guard, WASM.guard), bind(t.pool, WASM.pool), attacker);
const results = await Promise.all(list.map(async (c) => ({ c, r: await runCase(server, TESTNET.passphrase, attacker, c) })));
for (const { c, r } of results) console.log(`${r.verdict.padEnd(8)} ${c.title.padEnd(38)} ${r.chain}`);
const attacks = results.filter(({ c }) => c.expect !== null);
const refused = attacks.filter(({ r }) => r.verdict === "refused").length;
const control = results.find(({ c }) => c.expect === null)!.r.verdict === "paid";
console.log(`\n${refused} of ${attacks.length} attacks refused with the expected error; honest control ${control ? "went through" : "did NOT go through"}`);
if (process.argv.includes("--save")) {
  writeFileSync(
    root("analysis/attacks.json"),
    JSON.stringify({ at: new Date().toISOString(), guard: t.guard, attacks: attacks.length, refused, control, cases: results.map(({ c, r }) => ({ id: c.id, ...r })) }, null, 2) + "\n",
  );
}
process.exit(control && refused === attacks.length ? 0 : 1);
