// Regenerate facts.json and the README's evidence blocks.
//
//   npm run evidence                # everything, including cargo test (~1 min warm)
//   npm run evidence -- --no-tests  # keep the last recorded test count
//   npm run evidence -- --offline   # keep the last mainnet, wasm and network reads
//
// Every value in facts.json is {key, value, source, generated_by, generated_at}.
// Sources:
//   mainnet.*    live reads of Blend's Fixed v2.1 pool (scripts/lib/mainnet.ts)
//   wasm.*       sha256 of the repo's wasm files, and of the bytes mainnet runs
//   tests.*      `cargo test` output
//   git.*        the repository history
//   demo.*       the recorded testnet run (deployments/testnet.json, written by npm run demo)
//   playground.* deployments/playground.json and the live URL
//   attacks.*    analysis/attacks.json (npm run attack -- --save)
//   killtest.*   killtests/refused-withdrawals/results/summary.json
//
// README blocks between <!-- facts:begin NAME --> and <!-- facts:end --> are
// rewritten from facts.json. Text outside the markers is never touched.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { rpc } from "@stellar/stellar-sdk";
import { MAINNET, mainnetSnapshot } from "./lib/mainnet.ts";
import { maxEntryTtl, server as testnetRpc } from "./lib/net.ts";

const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const FACTS = root("facts.json");
const README = root("README.md");
const args = process.argv.slice(2);
const GENERATED_BY = `npm run evidence${args.length ? ` -- ${args.join(" ")}` : ""}`;
const LIVE_URL = "https://earnguard.vercel.app";
const TESTNET_EXPLORER = "https://stellar.expert/explorer/testnet";
const PUBLIC_EXPLORER = "https://stellar.expert/explorer/public";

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
const get = (key: string): Fact["value"] => {
  const f = facts.get(key);
  if (!f) throw new Error(`facts.json has no ${key}`);
  return f.value;
};
const has = (key: string) => facts.has(key);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sh = (cmd: string, a: string[]) => execFileSync(cmd, a, { cwd: root("."), encoding: "utf8" });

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

// ---------------------------------------------------------------- mainnet

const offline = args.includes("--offline");
const poolLink = `${PUBLIC_EXPLORER}/contract/${MAINNET.pool}`;
const vendored = [
  ["pool", "vendor/blend-v2/pool.wasm", MAINNET.pool],
  ["backstop", "vendor/blend-v2/backstop.wasm", MAINNET.backstop],
  ["pool_factory", "vendor/blend-v2/pool_factory.wasm", MAINNET.poolFactory],
] as const;

if (!offline) {
  const s = await retry("mainnet snapshot", mainnetSnapshot);
  const src = `${poolLink} via scripts/lib/mainnet.ts mainnetSnapshot(), mainnet ledger ${s.ledger}`;
  const usdc = (v: bigint) => Number(v) / 1e7; // USDC has 7 decimals on Stellar
  put("mainnet.ledger", s.ledger, `${PUBLIC_EXPLORER}/ledger/${s.ledger}`);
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

  // ---------------------------------------------------------------- wasm

  const mainnetRpc = new rpc.Server(MAINNET.rpcUrl);
  for (const [name, file, id] of vendored) {
    const local = sha256(readFileSync(root(file)));
    const live = sha256(await retry(`mainnet wasm ${name}`, () => mainnetRpc.getContractWasmByContractId(id)));
    put(`wasm.${name}.repo_sha256`, local, `sha256 of ${file}`);
    put(`wasm.${name}.mainnet_sha256`, live, `sha256 of the code mainnet contract ${id} runs (RPC getContractWasmByContractId)`);
    put(`wasm.${name}.matches_mainnet`, local === live, `compare wasm.${name}.repo_sha256 and wasm.${name}.mainnet_sha256`);
}
put("wasm.guard.sha256", sha256(readFileSync(root("artifacts/earn_guard.wasm"))), "sha256 of artifacts/earn_guard.wasm");

// ---------------------------------------------------------------- network limits

const ttl = await retry("testnet max_entry_ttl", maxEntryTtl);
put("network.max_entry_ttl_ledgers", ttl, "testnet config setting StateArchival.maxEntryTtl (scripts/lib/net.ts maxEntryTtl())");
put("network.max_entry_ttl_days", Math.round((ttl * 5) / 86_400), "network.max_entry_ttl_ledgers × 5 s per ledger");
}

// ---------------------------------------------------------------- tests

if (!args.includes("--no-tests")) {
  const out = sh("cargo", ["test", "--quiet"]);
  let passed = 0;
  let failed = 0;
  for (const m of out.matchAll(/test result: (\w+)\. (\d+) passed; (\d+) failed/g)) {
    passed += Number(m[2]);
    failed += Number(m[3]);
  }
  const guardTests = (readFileSync(root("contracts/earn-guard/src/test.rs"), "utf8").match(/#\[test\]/g) ?? []).length;
  put("tests.passed", passed, "cargo test (all workspace crates)");
  put("tests.failed", failed, "cargo test (all workspace crates)");
  put("tests.earn_guard", guardTests, "#[test] functions in contracts/earn-guard/src/test.rs");
}

// ---------------------------------------------------------------- git

const firstCommit = sh("git", ["rev-list", "--max-parents=0", "HEAD"]).trim();
put("git.first_commit", firstCommit.slice(0, 7), `git rev-list --max-parents=0 HEAD`);
put("git.first_commit_date", sh("git", ["show", "-s", "--format=%cs", firstCommit]).trim(), `git show -s ${firstCommit.slice(0, 7)}`);
put("git.commits", Number(sh("git", ["rev-list", "--count", "HEAD"]).trim()), "git rev-list --count HEAD");
put("git.commit_days", sh("git", ["log", "--format=%cs"]).trim().split("\n").filter((v, i, a) => a.indexOf(v) === i).sort().join(", "), "git log --format=%cs");

// ---------------------------------------------------------------- demo (recorded testnet run)

const run = JSON.parse(readFileSync(root("deployments/testnet.json"), "utf8"));
const runSrc = "deployments/testnet.json (written by npm run demo)";
put("demo.recorded_at", run.deployedAt, runSrc);
put("demo.guard", run.contracts.guard, `${TESTNET_EXPLORER}/contract/${run.contracts.guard}`);
put("demo.pool", run.contracts.pool, `${TESTNET_EXPLORER}/contract/${run.contracts.pool}`);
for (const [k, h] of Object.entries(run.demo?.txs ?? {}) as [string, unknown][]) {
  if (typeof h === "string" && /^[0-9a-f]{64}$/.test(h)) put(`demo.tx.${k}`, h, `${TESTNET_EXPLORER}/tx/${h}`);
}
for (const [k, v] of Object.entries(run.demo?.measured ?? {}) as [string, string | number][]) put(`demo.${k}`, v, runSrc);

// ---------------------------------------------------------------- playground

const pg = JSON.parse(readFileSync(root("deployments/playground.json"), "utf8"));
put("playground.url", LIVE_URL, LIVE_URL);
put("playground.guard", pg.contracts.guard, `${TESTNET_EXPLORER}/contract/${pg.contracts.guard}`);
put("playground.pool", pg.contracts.pool, `${TESTNET_EXPLORER}/contract/${pg.contracts.pool}`);

// The deployed guards run the repo's artifact: compare the bytes testnet serves.
if (!offline) {
  const guardSha = String(get("wasm.guard.sha256"));
  for (const [label, id] of [["demo", run.contracts.guard], ["playground", pg.contracts.guard]] as [string, string][]) {
    const live = sha256(await retry(`testnet wasm ${label} guard`, () => testnetRpc.getContractWasmByContractId(id)));
    put(`wasm.guard.${label}_matches_repo`, live === guardSha, `sha256 of the code testnet contract ${id} runs (RPC getContractWasmByContractId) vs wasm.guard.sha256`);
  }
}

// ---------------------------------------------------------------- attacks on signed orders

const atkPath = root("analysis/attacks.json");
const atk = JSON.parse(readFileSync(atkPath, "utf8"));
if (atk.guard !== pg.contracts.guard) throw new Error("analysis/attacks.json is for another guard: run scripts/attack-targets.ts, then npm run attack -- --save");
for (const [k, v] of [["total", atk.attacks], ["refused", atk.refused], ["control", atk.control], ["at", atk.at]] as [string, string | number | boolean][]) {
  put(`attacks.${k}`, v, "analysis/attacks.json (npm run attack -- --save: simulations against the live testnet guard)");
}

// ---------------------------------------------------------------- kill test

const ktPath = root("killtests/refused-withdrawals/results/summary.json");
if (existsSync(ktPath)) {
  const kt = JSON.parse(readFileSync(ktPath, "utf8"));
  const ktSrc = "killtests/refused-withdrawals/results/summary.json (run.sh, summarize.py)";
  put("killtest.verdict", kt.verdict, ktSrc);
  for (const w of ["stress", "control"]) {
    for (const k of ["ledgers_scanned", "ledgers_missing", "submits", "withdraws", "withdraw_failed", "refused_1207"]) {
      put(`killtest.${w}.${k}`, kt[w][k], ktSrc);
    }
  }
}

// ---------------------------------------------------------------- mainnet history (analysis/exposure)

const ybPath = root("analysis/exposure/yieldblox/summary.json");
if (existsSync(ybPath)) {
  const y = JSON.parse(readFileSync(ybPath, "utf8"));
  const ybSrc = "analysis/exposure/yieldblox/summary.json (exposure workflow run 52288970448, timeline.py)";
  for (const k of ["ledgers", "ledgers_missing", "before_util_bps", "cross_at", "cross_ledger", "cross_util_bps", "cross_free", "cross_supplied",
    "shut_at", "shut_ledger", "minutes_line_to_99", "lowest_free", "lowest_free_at", "lowest_free_ledger", "lowest_free_supplied",
    "hours_at_or_above_line", "hours_at_or_above_99", "below_99_again_at"]) {
    put(`yieldblox.${k}`, y[k], ybSrc);
  }
}

const exPath = root("analysis/exposure/results/summary.json");
if (existsSync(exPath)) {
  const x = JSON.parse(readFileSync(exPath, "utf8"));
  const exSrc = "analysis/exposure/results/summary.json (exposure workflow, merge.ts)";
  for (const k of ["ledger", "days_scanned", "first_day", "last_day", "ledgers_scanned", "ledgers_missing", "depositors", "usdc_supplied", "usdc_free",
    "usdc_found", "coverage_pct", "top1_usdc", "top5_usdc", "top10_usdc", "top25_usdc", "k_largest_exceed_free", "rest_depositors", "rest_usdc",
    "under_1k", "under_10k", "util_window_hours", "util_hours_at_or_above_85", "util_hours_at_or_above_90", "util_hours_at_or_above_95",
    "util_hours_at_or_above_99", "util_peak_bps", "util_peak_at", "util_peak_supplied_usdc", "small_max_supplied_usdc", "small_days_at_or_above_99",
    "large_since_at", "large_hours", "large_pct_time_at_or_above_85", "large_hours_at_or_above_90", "large_hours_at_or_above_95", "large_peak_bps"]) {
    put(`exposure.${k}`, x[k], exSrc);
  }
}

// ---------------------------------------------------------------- mainnet fork (contracts/earn-guard/tests/mainnet_fork.rs)

const forkPath = root("analysis/fork/result.json");
const fixturePath = root("contracts/earn-guard/tests/fixtures/mainnet-fixed.txt");
if (existsSync(forkPath) && existsSync(fixturePath)) {
  const r = JSON.parse(readFileSync(forkPath, "utf8"));
  const head = JSON.parse(readFileSync(fixturePath, "utf8").split("\n")[0]);
  const src = "analysis/fork/result.json (npm run fork) and the fixture header (npm run fork:snapshot)";
  for (const k of ["ledger", "start_util_bps", "guarded", "guarded_usdc", "twin", "twin_usdc", "large", "exit_util_bps", "exit_amount_usdc",
    "withdrawn_before_exit_usdc", "first_refusal_after_usdc", "first_refusal_util_bps", "end_util_bps", "twin_refused_code", "protocol_version"]) {
    put(`fork.${k}`, r[k], src);
  }
  for (const k of ["closed_at", "mainnet_protocol", "entries", "holders_scanned"]) put(`fork.${k}`, head[k], src);
  if (r.ledger !== head.ledger) throw new Error("analysis/fork/result.json is from another fixture: run npm run fork");
}

// ---------------------------------------------------------------- render

const money = (v: Fact["value"]) => `$${(Number(v) / 1e6).toFixed(2)}M`;
const pct = (bps: Fact["value"], digits = 1) => `${(Number(bps) / 100).toFixed(digits)}%`;
const statusText = (n: number) => (n <= 1 ? "active" : n < 6 ? "on ice or frozen" : "setup");
const short = (h: Fact["value"]) => `${String(h).slice(0, 8)}…${String(h).slice(-4)}`;
const txLink = (key: string) => `[\`${short(get(key))}\`](${TESTNET_EXPLORER}/tx/${get(key)})`;
const contractLink = (key: string, net = TESTNET_EXPLORER) => `[\`${short(get(key))}\`](${net}/contract/${get(key)})`;
const day = (iso: Fact["value"]) => String(iso).slice(0, 10);
const usdWhole = (v: Fact["value"]) => `$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
const usdM = (v: Fact["value"]) => `$${(Number(v) / 1e6).toFixed(2)}M`;
const ledgerLink = (key: string) => `[${get(key)}](${PUBLIC_EXPLORER}/ledger/${get(key)})`;

const blocks: Record<string, () => string> = {
  headline: () =>
    [
      `- **It works, on testnet:** a guarded depositor got ${get("demo.alice_usdc_after_exit")} USDCx back when the pool crossed her 90% line (${txLink("demo.tx.keeper_exit_alice")}). An unguarded depositor who signed a withdrawal at the same moment was refused by Blend, error ${get("demo.bob_refusal_code")} (${txLink("demo.tx.bob_withdraw_refused")}). The pool runs Blend's mainnet contract code.`,
      ...(has("fork.exit_util_bps")
        ? [
            `- **It works on mainnet's real state:** in a local replay, the guard took a real depositor's position out at ${pct(get("fork.exit_util_bps"), 2)}, and Blend refused a same-size depositor without one ([fork test](contracts/earn-guard/tests/mainnet_fork.rs)).`,
          ]
        : []),
      `- **Why it matters:** the pool behind Varial Earn holds ${money(get("mainnet.usdc_supplied"))} of USDC, ${pct(get("mainnet.util_bps"))} of it lent out.${
        has("exposure.k_largest_exceed_free") && get("exposure.k_largest_exceed_free") === 1
          ? ` One depositor holds ${usdM(get("exposure.top1_usdc"))}, more than the ${usdM(get("exposure.usdc_free"))} that was free when we scanned it ([scan](analysis/exposure/RESULT.md)).`
          : ""
      }`,
      ...(has("killtest.verdict")
        ? [
            `- **What we did not find:** a mainnet victim. We looked for refused withdrawals after February's YieldBlox drain and found **${get("killtest.stress.refused_1207")} in ${get("killtest.stress.withdraws")}**, so our own [kill test](killtests/refused-withdrawals/RESULT.md) says ${get("killtest.verdict")}. Wallets that simulate first would hide a refusal, but we cannot show that.`,
          ]
        : []),
    ].join("\n"),

  glance: () =>
    [
      `- **Theme:** open (Stellar Hacks: Full Orbit) · **network:** Stellar testnet; mainnet read-only`,
      `- **Live app:** ${get("playground.url")} · guard ${contractLink("playground.guard")} · pool ${contractLink("playground.pool")}`,
      `- **Recorded run:** guard ${contractLink("demo.guard")}, ${day(get("demo.recorded_at"))} ([deployments/testnet.json](deployments/testnet.json))`,
      `- **Same bytes as mainnet:** Blend pool, backstop and factory wasm hashes match mainnet: ${["pool", "backstop", "pool_factory"].map((n) => `${n} ${get(`wasm.${n}.matches_mainnet`) ? "✓" : "✗"}`).join(", ")}`,
      `- **Tests:** ${get("tests.passed")} passing, ${get("tests.failed")} failing (\`cargo test\`; ${get("tests.earn_guard")} on the guard, run against Blend's real v2 wasm)`,
      `- **Security:** no review round, no paid audit ([docs/security-reviews.md](docs/security-reviews.md))`,
      `- **Partners:** Blend (protocol the guard acts on) and Varial Earn (the pool it targets) are named, not partners. No partner integrations.`,
      `- **Built:** all code written from ${get("git.first_commit_date")} (first commit \`${get("git.first_commit")}\`), inside the window; ${get("git.commits")} commits on ${get("git.commit_days")}`,
      `- **Toolchain:** Rust 1.100.1 (rust-toolchain.toml), soroban-sdk 25, Node ≥ 22.18, @stellar/stellar-sdk 17`,
    ].join("\n"),

  verify: () =>
    [
      `| To check | Do this |`,
      `|---|---|`,
      `| You want to see it first | the live app shows the whole flow in about two minutes; the demo video is not recorded yet |`,
      `| It's deployed | guard ${contractLink("playground.guard")} (live app) and ${contractLink("demo.guard")} (recorded run), both running \`artifacts/earn_guard.wasm\` (sha256 \`${String(get("wasm.guard.sha256")).slice(0, 16)}…\`, compared against testnet: ${["playground", "demo"].map((l) => `${l} ${get(`wasm.guard.${l}_matches_repo`) ? "✓" : "✗"}`).join(", ")}). \`npm run build:contracts\` rebuilds it; CI compares the rebuilt bytes. |`,
      `| The mechanism fires | keeper exit ${txLink("demo.tx.keeper_exit_alice")} and the twin's refusal ${txLink("demo.tx.bob_withdraw_refused")} |`,
      `| Try it yourself | open ${get("playground.url")}, click *Use a burner key*, run the five steps, close the tab if you like, then press **92%**: the hosted keeper sends your USDCx back |`,
      `| The keeper cannot misuse an order | \`npm run attack\`, or *Run every attack* on the live app: ${get("attacks.refused")} of ${get("attacks.total")} attacks with real signed orders refused by the live contracts with the expected error; the unchanged order ${get("attacks.control") ? "goes through" : "did **not** go through"} (simulated ${day(get("attacks.at"))}, nothing sent) |`,
      `| It works on mainnet's real state | \`npm run fork\`: Blend's deployed code and real positions, copied from mainnet ledger ${ledgerLink("fork.ledger")}, run locally with the guard ([what happens](#the-first-case)) |`,
      `| It keeps working | the [canary workflow](.github/workflows/canary.yml) hands a two-rung order to the live app's keeper, starts a run, and only watches the chain. Scheduled twice an hour; GitHub often runs schedules late ([every run](https://github.com/Dydex/earnguard/actions/workflows/canary.yml)) |`,
      `| Tests pass | \`cargo test\` (${get("tests.passed")} tests, one of them the mainnet fork; the trip rule is checked over 14,112 edge combinations) |`,
      `| The evidence reproduces | \`npm run demo\` replays the whole run on testnet; \`npm run evidence\` re-reads mainnet and rewrites every number in this README |`,
      `| The reviews are real | none were run: [docs/security-reviews.md](docs/security-reviews.md) says so and lists what the tests cover |`,
    ].join("\n"),

  numbers: () =>
    [
      `| Stellar component | what it does here | measured |`,
      `|---|---|---|`,
      `| Soroban authorization entry | the exit order: one signature covers \`exit\` and Blend's \`submit\` | signed once; reuse refused (demo step 6) |`,
      `| Soroban contract (Earn Guard) | stores the policy, re-reads the pool, gates the exit | arm fee ${get("demo.arm_fee_xlm")} XLM; exit fee ${get("demo.exit_fee_xlm")} XLM, paid by the keeper |`,
      `| Blend v2 pool \`submit\` | moves the USDC straight from the pool to the depositor | ${get("demo.alice_usdc_before_exit")} → ${get("demo.alice_usdc_after_exit")} USDCx in one transaction |`,
      `| Blend pool factory \`is_pool\` | \`arm\` accepts only pools Blend itself deployed | mainnet Fixed v2.1: ${get("mainnet.is_pool")} |`,
      `| Network config \`max_entry_ttl\` | caps how long a signed order can stay valid | ${Number(get("network.max_entry_ttl_ledgers")).toLocaleString("en-US")} ledgers, about ${get("network.max_entry_ttl_days")} days |`,
    ].join("\n"),

  mainnet: () => {
    const ledger = Number(get("mainnet.ledger"));
    return [
      `The live mainnet pool that Varial Earn deposits into, read at mainnet ledger`,
      `[${ledger}](${PUBLIC_EXPLORER}/ledger/${ledger}) on ${String(get("mainnet.read_at")).slice(0, 16).replace("T", " ")} UTC`,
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

  "first-case": () =>
    [
      `Recorded ${day(get("demo.recorded_at"))} by \`npm run demo\` on our own testnet deployment of Blend v2`,
      `(same pool, backstop and factory bytes as mainnet). Every row is a transaction you can open.`,
      ``,
      `| step | what happened | check |`,
      `|---|---|---|`,
      `| 1 | Alice arms a guard at 90% utilization and signs one exit order (arm fee ${get("demo.arm_fee_xlm")} XLM) | ${txLink("demo.tx.arm_alice")} |`,
      `| 2 | A borrower takes the pool to 85%: the keeper holds | ${txLink("demo.tx.borrow_850")} |`,
      `| 3 | The borrower takes it to ${pct(get("demo.util_bps_when_keeper_acts"), 0)}; Bob signs a full withdrawal while cash is still free | ${txLink("demo.tx.borrow_920")} |`,
      `| 4 | **The keeper submits Alice's order: ${get("demo.alice_usdc_before_exit")} → ${get("demo.alice_usdc_after_exit")} USDCx** (exit fee ${get("demo.exit_fee_xlm")} XLM, paid by the keeper) | ${txLink("demo.tx.keeper_exit_alice")} |`,
      `| 5 | **Bob's withdrawal lands next and is refused by Blend (error ${get("demo.bob_refusal_code")}); his wallet stays at ${get("demo.bob_usdc_after_refusal")}** | ${txLink("demo.tx.bob_withdraw_refused")} |`,
      `| 6 | Alice re-arms; her used order still fails (Soroban spent its nonce) | ${txLink("demo.tx.rearm_alice")} |`,
    ].join("\n"),

  hashes: () =>
    [
      `| contract | sha256 in this repo | mainnet contract running it | match |`,
      `|---|---|---|---|`,
      ...vendored.map(
        ([n, file, id]) =>
          `| Blend ${n} ([${file}](${file})) | \`${String(get(`wasm.${n}.repo_sha256`)).slice(0, 16)}…\` | [\`${id.slice(0, 8)}…\`](${PUBLIC_EXPLORER}/contract/${id}) | ${get(`wasm.${n}.matches_mainnet`) ? "yes" : "**no**"} |`,
      ),
      `| Earn Guard ([artifacts/earn_guard.wasm](artifacts/earn_guard.wasm)) | \`${String(get("wasm.guard.sha256")).slice(0, 16)}…\` | not deployed on mainnet | rebuild: \`npm run build:contracts\`; CI compares |`,
    ].join("\n"),

  yieldblox: () =>
    has("yieldblox.cross_free")
      ? [
          `| 22 February 2026 (UTC) | ledger | YieldBlox USDC utilization | free to withdraw |`,
          `|---|---|---|---|`,
          `| 00:20:50, attacker's first borrow | [61340371](${PUBLIC_EXPLORER}/ledger/61340371) | ${pct(get("yieldblox.before_util_bps"), 2)} | |`,
          `| **${String(get("yieldblox.cross_at")).slice(11)}, a 90% guard would fire** | ${ledgerLink("yieldblox.cross_ledger")} | ${pct(get("yieldblox.cross_util_bps"), 2)} | **${usdWhole(get("yieldblox.cross_free"))}** |`,
          `| ${String(get("yieldblox.shut_at")).slice(11)}, the door shuts | ${ledgerLink("yieldblox.shut_ledger")} | 99%+ | ${usdWhole(get("yieldblox.lowest_free"))} at the lowest, behind ${usdM(get("yieldblox.lowest_free_supplied"))} of deposits |`,
          ``,
          `Read from every change of the reserve's \`ResData\` entry over ${Number(get("yieldblox.ledgers")).toLocaleString("en-US")} ledgers (${get("yieldblox.ledgers_missing")} missing), the same numbers the guard reads.`,
          `It stayed at 99% or more for ${get("yieldblox.hours_at_or_above_99")} hours. A 90% guard had **${get("yieldblox.minutes_line_to_99")} minutes**; the cash free at its line was far less than`,
          `the deposits, so it gets the first depositors out, not all of them ([full timeline](analysis/exposure/yieldblox/RESULT.md)).`,
        ].join("\n")
      : "The YieldBlox timeline has not been generated yet.",

  fork: () => {
    if (!has("fork.exit_util_bps")) return "The mainnet fork replay has not been run yet.";
    const usd = (k: string) => `$${Number(get(k)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    return [
      `| in the fork of mainnet ledger ${ledgerLink("fork.ledger")} (${String(get("fork.closed_at")).slice(0, 16).replace("T", " ")} UTC) | Fixed v2.1 USDC utilization |`,
      `|---|---|`,
      `| start: the pool as it was on mainnet | ${pct(get("fork.start_util_bps"), 2)} |`,
      `| a real depositor with ${usd("fork.guarded_usdc")} of USDC in the pool arms a 90% order | |`,
      `| the largest debt-free holder in the pool, a contract account, withdraws ${usdWhole(get("fork.withdrawn_before_exit_usdc"))} in $100,000 steps | ${pct(get("fork.exit_util_bps"), 2)} |`,
      `| **the order fires: ${usd("fork.exit_amount_usdc")} back to the depositor's own account** | ${pct(get("fork.exit_util_bps"), 2)} |`,
      `| the holder keeps withdrawing; Blend first refuses after ${usdWhole(get("fork.first_refusal_after_usdc"))} | ${pct(get("fork.first_refusal_util_bps"), 2)} |`,
      `| **a second real depositor with ${usd("fork.twin_usdc")} and no order asks for everything: refused, ${get("fork.twin_refused_code")}** | ${pct(get("fork.end_util_bps"), 2)} |`,
      ``,
      `${get("fork.entries")} ledger entries, read from mainnet in one call, run under Blend's deployed code; Earn Guard is the only code not from mainnet.`,
      `Signatures are mocked (the [unit tests](contracts/earn-guard/src/test.rs) check them), the local host runs protocol ${get("fork.protocol_version")} where mainnet runs ${get("fork.mainnet_protocol")},`,
      `and one holder leaving stands in for a run. The cast came from the ${get("fork.holders_scanned")} pool positions the [depositor scan](analysis/exposure/README.md) had found;`,
      `no address is singled out here; all three are in the [fixture](contracts/earn-guard/tests/fixtures/mainnet-fixed.txt).`,
    ].join("\n");
  },

  exposure: () => {
    if (!has("exposure.depositors")) return "The depositor scan has not finished yet.";
    const k = get("exposure.k_largest_exceed_free");
    const n = (key: string) => Number(get(key)).toLocaleString("en-US");
    return [
      `Who is behind the free cash, read from every \`Positions\` change in the pool over ${get("exposure.days_scanned")} days`,
      `(${get("exposure.first_day")} to ${get("exposure.last_day")}) and each depositor's position at mainnet ledger ${get("exposure.ledger")}:`,
      ``,
      `| Fixed v2.1 USDC | value |`,
      `|---|---|`,
      `| depositors found | ${n("exposure.depositors")}, holding ${usdM(get("exposure.usdc_found"))} (**${get("exposure.coverage_pct")}%** of the reserve) |`,
      `| largest 1 / 5 / 10 | ${usdM(get("exposure.top1_usdc"))} / ${usdM(get("exposure.top5_usdc"))} / ${usdM(get("exposure.top10_usdc"))} |`,
      k === null
        ? `| largest depositors whose USDC exceeds the free cash | none |`
        : `| **largest depositors whose USDC exceeds the ${usdM(get("exposure.usdc_free"))} free** | **${k}**; the other ${n("exposure.rest_depositors")} hold ${usdM(get("exposure.rest_usdc"))} |`,
      `| depositors under $1,000 / under $10,000 | ${n("exposure.under_1k")} / ${n("exposure.under_10k")} |`,
      `| utilization since the reserve passed $1M (${day(get("exposure.large_since_at"))}, ${n("exposure.large_hours")} hours) | at or above 85% for **${get("exposure.large_pct_time_at_or_above_85")}% of the time**; ${get("exposure.large_hours_at_or_above_90")} hours at or above 90%; peak ${pct(get("exposure.large_peak_bps"), 2)} (the borrow cap is 90%) |`,
      `| before that, with at most ${usdWhole(get("exposure.small_max_supplied_usdc"))} supplied | 99% or more on ${get("exposure.small_days_at_or_above_99")} days; peak ${pct(get("exposure.util_peak_bps"), 2)} with ${usdWhole(get("exposure.util_peak_supplied_usdc"))} supplied |`,
      ``,
      k === null
        ? `Free cash covers every depositor found.`
        : `So ${k === 1 ? "one depositor holds" : `${k} depositors hold`} more than all the free cash. If ${k === 1 ? "it leaves" : "they leave"} first, the other ${n("exposure.rest_depositors")}, ` +
          `${n("exposure.under_1k")} of them with under $1,000, wait for borrowers to repay. Borrowers cannot take the reserve past its 90% cap, so above 90% it is depositors leaving (or, slowly, accrued interest) that moves it.`,
      ``,
      `[Method, every address and amount](analysis/exposure/RESULT.md).`,
    ].join("\n");
  },

  killtest: () =>
    has("killtest.verdict")
      ? [
          `| window | ledgers scanned | Blend withdraw calls | failed on chain | refused with 1207 |`,
          `|---|---|---|---|---|`,
          ...["stress", "control"].map(
            (w) =>
              `| ${w === "stress" ? "YieldBlox drain, 2026-02-22" : "control, 2026-02-15"} | ${get(`killtest.${w}.ledgers_scanned`)} (missing ${get(`killtest.${w}.ledgers_missing`)}) | ${get(`killtest.${w}.withdraws`)} | ${get(`killtest.${w}.withdraw_failed`)} | ${get(`killtest.${w}.refused_1207`)} |`,
          ),
          ``,
          `Verdict against the criterion written before the run: **${get("killtest.verdict")}** ([RESULT.md](killtests/refused-withdrawals/RESULT.md)).`,
        ].join("\n")
      : "The kill test has not finished yet; see [killtests/refused-withdrawals](killtests/refused-withdrawals/README.md).",
};

let readme = readFileSync(README, "utf8");
const markers = [...readme.matchAll(/<!-- facts:(begin [\w-]+|end) -->/g)].map((m) => m[1]);
markers.forEach((m, i) => {
  const want = i % 2 === 0 ? "begin" : "end";
  if (!m.startsWith(want)) throw new Error(`README facts markers out of order at marker ${i + 1} (${m})`);
});
const rendered: string[] = [];
for (const [name, render] of Object.entries(blocks)) {
  // Lazy match from this block's begin marker to the first end marker after it.
  // The newlines sit outside both markers, so an empty block cannot run on into
  // the next block's end marker.
  const re = new RegExp(`(<!-- facts:begin ${name} -->)[\\s\\S]*?(<!-- facts:end -->)`);
  if (!re.test(readme)) continue;
  readme = readme.replace(re, (_m, a, b) => `${a}\n${render()}\n${b}`);
  rendered.push(name);
}
writeFileSync(README, readme);
writeFileSync(FACTS, JSON.stringify([...facts.values()].sort((a, b) => a.key.localeCompare(b.key)), null, 2) + "\n");
console.log(`facts.json: ${facts.size} facts · README blocks: ${rendered.join(", ")} · mainnet ledger ${get("mainnet.ledger")}${offline ? " (offline: kept)" : ""}`);
