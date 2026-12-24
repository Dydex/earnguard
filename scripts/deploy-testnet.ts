// Deploy a fresh Blend v2 stack + Earn Guard to testnet and record it in
// deployments/testnet.json. The deployer key is printed once and not stored.

import { writeFileSync, mkdirSync } from "node:fs";
import { deployStack } from "./lib/stack.ts";

const stack = await deployStack();
mkdirSync(new URL("../deployments/", import.meta.url), { recursive: true });
writeFileSync(
  new URL("../deployments/testnet.json", import.meta.url),
  JSON.stringify(stack.d, null, 2) + "\n",
);
console.log("\nwrote deployments/testnet.json");
