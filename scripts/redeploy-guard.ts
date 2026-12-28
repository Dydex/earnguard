// Deploy the current artifacts/earn_guard.wasm into the live playground's
// Blend stack on testnet, bound to that stack's backstop and pool factory,
// and record the new id in deployments/playground.json. Orders signed for the
// old guard stop working (an order names the guard it was signed for).
//
//   node scripts/redeploy-guard.ts        # needs .playground/state.json

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { deploy } from "./lib/net.ts";
import { WASM } from "./lib/stack.ts";

const statePath = fileURLToPath(new URL("../.playground/state.json", import.meta.url));
const pgPath = fileURLToPath(new URL("../deployments/playground.json", import.meta.url));
const state = JSON.parse(readFileSync(statePath, "utf8"));
const pg = JSON.parse(readFileSync(pgPath, "utf8"));
const deployer = Keypair.fromSecret(state.deployer);
if (deployer.publicKey() !== pg.deployer) throw new Error("state.json deployer does not match deployments/playground.json");

const old = pg.contracts.guard;
const d = await deploy(deployer, WASM.guard, { backstop: pg.contracts.backstop, pool_factory: pg.contracts.poolFactory });
pg.contracts.guard = d.id;
pg.txs.guard_deploy = d.hash;
pg.guardDeployedAt = new Date().toISOString();
pg.previousGuards = [...(pg.previousGuards ?? []), old];
writeFileSync(pgPath, JSON.stringify(pg, null, 2) + "\n");
// The server reads the deployment from state.json; keep it in step.
state.d.contracts.guard = d.id;
state.d.txs.guard_deploy = d.hash;
writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
console.log(`guard ${old} -> ${d.id}\n  tx ${d.hash}`);
