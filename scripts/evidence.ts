// Regenerate the README's evidence blocks from the chain.
//
//   npm run evidence
//
// 1. Reads the live mainnet pool (scripts/lib/mainnet.ts) and records every
//    number in facts.json as {key, value, source, generated_by, generated_at}.
// 2. Rewrites each README block between <!-- facts:begin NAME --> and
//    <!-- facts:end --> from facts.json. Text outside the markers is untouched.
//
// Nothing in a block is typed by hand: change the renderer here instead.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MAINNET, mainnetSnapshot } from "./lib/mainnet.ts";

const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const FACTS = root("facts.json");
const README = root("README.md");
const GENERATED_BY = "npm run evidence";

interface Fact {
  key: string;
  value: string | number | boolean;
  source: string;
  generated_by: string;
  generated_at: string;
}

const facts = new Map<string, Fact>(
  existsSync(FACTS) ? (JSON.parse(readFileSync(FACTS, "utf8")) as Fact[]).map((f) => [f.key, f]) : [],
);
const now = new Date().toISOString();
const put = (key: string, value: Fact["value"], source: string) =>
  facts.set(key, { key, value, source, generated_by: GENERATED_BY, generated_at: now });
const get = (key: string) => {
  const f = facts.get(key);
  if (!f) throw new Error(`facts.json has no ${key}`);
  return f.value;
};

// ---------------------------------------------------------------- mainnet

const s = await mainnetSnapshot();
const poolLink = `https://stellar.expert/explorer/public/contract/${MAINNET.pool}`;
const src = `${poolLink} via scripts/lib/mainnet.ts mainnetSnapshot(), mainnet ledger ${s.ledger}`;
const usdc = (v: bigint) => Number(v) / 1e7; // USDC has 7 decimals on Stellar
put("mainnet.ledger", s.ledger, `https://stellar.expert/explorer/public/ledger/${s.ledger}`);
put("mainnet.read_at", s.at, src);
put("mainnet.pool", MAINNET.pool, poolLink);
put("mainnet.is_pool", s.isPool, `pool factory ${MAINNET.poolFactory} is_pool(), ledger ${s.ledger}`);
put("mainnet.usdc_supplied", usdc(s.supplied), `${src}: get_reserve b_supply × b_rate`);
put("mainnet.usdc_borrowed", usdc(s.borrowed), `${src}: get_reserve d_supply × d_rate`);
put("mainnet.usdc_free", usdc(s.supplied - s.borrowed), `${src}: supplied − borrowed`);
put("mainnet.util_bps", s.utilBps, `${src}: borrowed ÷ supplied`);
put("mainnet.borrow_cap_bps", s.maxUtilBps, `${src}: get_reserve config.max_util`);
put("mainnet.q4w_bps", s.q4wBps, `${src}: backstop pool_data q4w_pct`);
put("mainnet.status", s.status, `${src}: get_config status`);

// ---------------------------------------------------------------- render

const money = (v: Fact["value"]) => `$${(Number(v) / 1e6).toFixed(2)}M`;
const pct = (bps: Fact["value"], digits = 1) => `${(Number(bps) / 100).toFixed(digits)}%`;
const statusText = (n: number) => (n <= 1 ? "active" : n < 6 ? "on ice or frozen" : "setup");

const blocks: Record<string, () => string> = {
  mainnet: () => {
    const ledger = Number(get("mainnet.ledger"));
    return [
      `The live mainnet pool that Varial Earn deposits into, read at mainnet ledger`,
      `[${ledger}](https://stellar.expert/explorer/public/ledger/${ledger}) on ${String(get("mainnet.read_at")).slice(0, 16).replace("T", " ")} UTC`,
      `(\`npm run evidence\` regenerates this table; \`npm run snapshot\` prints the same reads):`,
      ``,
      `| [Fixed v2.1](${poolLink}) USDC reserve | value |`,
      `|---|---|`,
      `| supplied | ${money(get("mainnet.usdc_supplied"))} |`,
      `| borrowed | ${money(get("mainnet.usdc_borrowed"))} |`,
      `| free to withdraw | ${money(get("mainnet.usdc_free"))} |`,
      `| utilization | ${pct(get("mainnet.util_bps"))} (borrow cap ${pct(get("mainnet.borrow_cap_bps"), 0)}) |`,
      `| backstop queued for withdrawal | ${pct(get("mainnet.q4w_bps"))} |`,
      `| pool status | ${statusText(Number(get("mainnet.status")))} |`,
    ].join("\n");
  },
};

let readme = readFileSync(README, "utf8");
for (const [name, render] of Object.entries(blocks)) {
  const re = new RegExp(`(<!-- facts:begin ${name} -->\\n)[\\s\\S]*?(\\n<!-- facts:end -->)`);
  if (!re.test(readme)) throw new Error(`README has no facts block "${name}"`);
  readme = readme.replace(re, (_m, a, b) => `${a}${render()}${b}`);
}
writeFileSync(README, readme);
writeFileSync(FACTS, JSON.stringify([...facts.values()].sort((a, b) => a.key.localeCompare(b.key)), null, 2) + "\n");
console.log(`facts.json: ${facts.size} facts · README blocks: ${Object.keys(blocks).join(", ")} · mainnet ledger ${s.ledger}`);
