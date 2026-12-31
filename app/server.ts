// Earn Guard playground, local server (testnet).
//
//   npm run app        # builds the web UI, then serves it on http://localhost:8787
//
// On first start it deploys a fresh Blend v2 stack + Earn Guard to testnet
// and seeds it with a 10,000 USDCx lender and a borrower holding COLLx
// collateral. The deployer and borrower keys live in .playground/state.json
// (testnet only, git-ignored). The API itself is app/core.ts, the same code
// the Vercel deployment runs (app/vercel.ts).
//
// It never sees a user's key: users sign their own deposits, policies and
// exit orders in the browser.

import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, Keypair } from "@stellar/stellar-sdk";
import { fund, invoke } from "../scripts/lib/net.ts";
import { createUsers, deployStack, usd } from "../scripts/lib/stack.ts";
import { playground, type State } from "./core.ts";
import type { Dispatch } from "./watch.ts";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const STATE_DIR = here("../.playground/");
const DIST = here("./dist/");
const PORT = Number(process.env.PORT ?? 8787);
const REQ = { supply: 0, supplyCollateral: 2 };

async function bootstrap(): Promise<State> {
  const file = join(STATE_DIR, "state.json");
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  mkdirSync(STATE_DIR, { recursive: true });
  console.log("first start: deploying a fresh Blend v2 stack + Earn Guard to testnet (~2 min)");
  const stack = await deployStack((s) => console.log(`  ${s}`), { issuedCollateral: true });
  const lender = Keypair.random();
  const borrower = Keypair.random();
  const keeper = Keypair.random();
  await fund(keeper);
  const coll = new Asset("COLLx", stack.deployer.publicKey());
  await createUsers(stack, [
    { kp: lender, xlm: "100", usdcx: "10000" },
    { kp: borrower, xlm: "100", usdcx: "0", extra: [{ asset: coll, amount: "1000000" }] },
  ]);
  const me = (kp: Keypair) => ({ from: kp.publicKey(), spender: kp.publicKey(), to: kp.publicKey() });
  await invoke(lender, stack.pool, "submit", {
    ...me(lender),
    requests: [{ address: stack.d.assets.usdc, amount: usd(10_000), request_type: REQ.supply }],
  });
  await invoke(borrower, stack.pool, "submit", {
    ...me(borrower),
    requests: [{ address: stack.d.assets.coll!, amount: usd(200_000), request_type: REQ.supplyCollateral }],
  });
  const state = {
    d: stack.d,
    deployer: stack.deployer.secret(),
    borrower: borrower.secret(),
    lender: lender.secret(),
    keeper: keeper.secret(),
  };
  writeFileSync(file, JSON.stringify(state, null, 2));
  console.log(`saved ${file}`);
  return state;
}

const state = await bootstrap();
// Jobs wait on timers here, so they last as long as this process does.
const accepted = new Set<string>();
const dispatch: Dispatch = async (job, delaySeconds) => {
  const key = `${job.id}:${job.hop}`;
  if (accepted.has(key)) return;
  accepted.add(key);
  const attempt = () =>
    void app.work(job).catch((e) => {
      console.error(`keeper: ${(e as Error).message.split("\n")[0]}; trying again in 10 s`);
      setTimeout(attempt, 10_000);
    });
  setTimeout(attempt, delaySeconds * 1000);
};
// The empty pool belongs to the published playground; a fresh local stack has none.
const market = JSON.parse(readFileSync(here("../deployments/market.json"), "utf8")).contracts;
const app = playground({ ...state, market: market.poolFactory === state.d.contracts.poolFactory ? market : undefined }, dispatch);

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

createServer(async (req, res) => {
  if (await app.api(req, res)) return;
  const p = new URL(req.url ?? "/", "http://x").pathname;
  const file = join(DIST, p === "/" ? "index.html" : p);
  if (!file.startsWith(DIST) || !existsSync(file)) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}).listen(PORT, () => {
  console.log(`\nEarn Guard playground: http://localhost:${PORT}`);
  console.log(`  guard ${state.d.contracts.guard}\n  pool  ${state.d.contracts.pool}\n  keeper ${app.keeper.publicKey()}`);
});
