// Read the live mainnet pool behind Varial Earn and evaluate an Earn Guard
// policy against it, using the same formulas as the contract. Read-only.
//
//   npm run snapshot            # default policy 90% / 30% / on-ice
//   npm run snapshot -- 8500    # try another utilization threshold (bps)

import { MAINNET, mainnetSnapshot, tripReason } from "./lib/mainnet.ts";

const utilThreshold = Number(process.argv[2] ?? 9000);
const q4wThreshold = 3000;
const s = await mainnetSnapshot();
const usd = (v: bigint) => `$${(Number(v) / 1e7).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

console.log(`Blend v2.1 Fixed pool ${MAINNET.pool} (mainnet ledger ${s.ledger}, ${s.at})`);
console.log(`  factory.is_pool:        ${s.isPool}`);
console.log(`  USDC supplied:          ${usd(s.supplied)}`);
console.log(`  USDC borrowed:          ${usd(s.borrowed)}`);
console.log(`  free to withdraw:       ${usd(s.supplied - s.borrowed)}`);
console.log(`  utilization:            ${(s.utilBps / 100).toFixed(2)}%   (borrow cap ${(s.maxUtilBps / 100).toFixed(0)}%)`);
console.log(`  backstop queued (q4w):  ${(s.q4wBps / 100).toFixed(2)}%`);
console.log(`  pool status:            ${s.status} ${s.status <= 1 ? "(active)" : s.status < 6 ? "(on ice / frozen)" : "(setup)"}`);
console.log(`\nPolicy: exit at ${(utilThreshold / 100).toFixed(0)}% utilization, ${q4wThreshold / 100}% backstop queue, or on ice`);
console.log(`  guard.check would return: ${tripReason(s, utilThreshold, q4wThreshold, true)}`);
