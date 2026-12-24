// Earn Guard playground server (testnet).
//
//   npm run app        # builds the web UI, then serves it on http://localhost:8787
//
// On first start it deploys a fresh Blend v2 stack + Earn Guard to testnet
// and seeds it with a 10,000 USDCx lender and a borrower holding COLLx
// collateral. The deployer and borrower keys live in .playground/state.json
// (testnet only, git-ignored). The server then:
//
//   - runs a keeper over the exit orders it receives,
//   - hands out test USDCx,
//   - moves borrower demand up and down on request ("stress"),
//   - serves a read-only view of the live mainnet pool.
//
// It never sees a user's key: users sign their own deposits, policies and
// exit orders in the browser.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, Keypair, Operation, StrKey } from "@stellar/stellar-sdk";
import { TESTNET, balance, fund, invoke, read, send, server } from "../scripts/lib/net.ts";
import { attach, createUsers, deployStack, usd, type Deployment } from "../scripts/lib/stack.ts";
import { mainnetSnapshot, type Snapshot } from "../scripts/lib/mainnet.ts";
import { tryOrder, type TickResult } from "../keeper/keeper.ts";
import type { ExitOrder } from "../keeper/order.ts";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const STATE_DIR = here("../.playground/");
const ORDERS = join(STATE_DIR, "orders");
const DONE = join(ORDERS, "done");
const DIST = here("./dist/");
const PORT = Number(process.env.PORT ?? 8787);

const REQ = { supply: 0, supplyCollateral: 2, borrow: 4, repay: 5 };
const MAX_STRESS_BPS = 9400; // pool borrow cap is 95%

interface State {
  d: Deployment;
  deployer: string;
  borrower: string;
  lender: string;
  keeper: string;
}

// ---------------------------------------------------------------- bootstrap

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
  const state: State = {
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
const deployer = Keypair.fromSecret(state.deployer);
const borrower = Keypair.fromSecret(state.borrower);
const keeper = Keypair.fromSecret(state.keeper);
const stack = attach(state.d, deployer);
mkdirSync(DONE, { recursive: true });

// One queue per signing account, so sequence numbers never collide.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(who: Keypair, f: () => Promise<T>): Promise<T> {
  const prev = queues.get(who.publicKey()) ?? Promise.resolve();
  const next = prev.then(f, f);
  queues.set(who.publicKey(), next.catch(() => {}));
  return next;
}

// ---------------------------------------------------------------- pool

async function poolState() {
  const reserve = await read<any>(stack.pool, "get_reserve", { asset: state.d.assets.usdc }, keeper.publicKey());
  const supplied = (BigInt(reserve.data.b_supply) * BigInt(reserve.data.b_rate)) / 1_000_000_000_000n;
  const borrowed = (BigInt(reserve.data.d_supply) * BigInt(reserve.data.d_rate)) / 1_000_000_000_000n;
  const r = await read<{ util_bps: number; q4w_bps: number; status: number }>(
    stack.guard,
    "read",
    { pool: stack.pool.id, asset: state.d.assets.usdc },
    keeper.publicKey(),
  );
  return { supplied, borrowed, utilBps: r.util_bps, q4wBps: r.q4w_bps, status: r.status, maxUtilBps: 9500 };
}

async function stress(targetBps: number) {
  const t = Math.max(0, Math.min(MAX_STRESS_BPS, Math.round(targetBps)));
  const { supplied, borrowed } = await poolState();
  const target = (supplied * BigInt(t)) / 10_000n;
  const delta = target - borrowed;
  if (delta > -usd(0.01) && delta < usd(0.01)) return null;
  const b = borrower.publicKey();
  const request =
    delta > 0n
      ? { address: state.d.assets.usdc, amount: delta, request_type: REQ.borrow }
      : { address: state.d.assets.usdc, amount: -delta, request_type: REQ.repay };
  const res = await serial(borrower, () =>
    invoke(borrower, stack.pool, "submit", { from: b, spender: b, to: b, requests: [request] }),
  );
  return res.hash;
}

// ---------------------------------------------------------------- keeper

interface LogLine {
  at: string;
  user: string;
  text: string;
  hash?: string;
}
const log: LogLine[] = [];
const lastStatus = new Map<string, string>();
function note(user: string, text: string, hash?: string) {
  log.push({ at: new Date().toISOString(), user, text, hash });
  if (log.length > 200) log.shift();
  console.log(`keeper ${user.slice(0, 6)}: ${text}${hash ? ` ${hash}` : ""}`);
}

function describe(r: TickResult): string {
  switch (r.status) {
    case "calm":
      return "pool calm, holding the order";
    case "expired":
      return "order expired";
    case "not-armed":
      return `policy gone: ${r.error}`;
    case "tripped-but-failed":
      return `${r.reason} tripped, exit refused: ${r.error}`;
    case "exited":
      return `${r.reason} tripped: exited ${(Number(r.amountOut) / 1e7).toFixed(2)} USDCx to the user`;
  }
}

async function keeperTick() {
  for (const f of readdirSync(ORDERS).filter((x) => x.endsWith(".json"))) {
    const order = JSON.parse(readFileSync(join(ORDERS, f), "utf8")) as ExitOrder;
    let r: TickResult;
    try {
      r = await serial(keeper, () => tryOrder(keeper, order));
    } catch (e) {
      note(order.user, `error: ${String(e).split("\n")[0]}`);
      continue;
    }
    const text = describe(r);
    if (lastStatus.get(f) !== text) {
      note(order.user, text, r.status === "exited" ? r.hash : undefined);
      lastStatus.set(f, text);
    }
    if (r.status === "exited" || r.status === "expired" || r.status === "not-armed") {
      renameSync(join(ORDERS, f), join(DONE, `${Date.now()}-${f}`));
      lastStatus.delete(f);
    }
  }
}

let ticking = false;
setInterval(async () => {
  if (ticking) return;
  ticking = true;
  await keeperTick().catch((e) => console.error(e));
  ticking = false;
}, 5000);

// ---------------------------------------------------------------- faucet

async function faucet(address: string) {
  if (!StrKey.isValidEd25519PublicKey(address)) throw new HttpError(400, "not a G... address");
  try {
    await server.getAccount(address);
  } catch {
    await fund(address);
    return { funded: true, paid: false, needTrustline: true };
  }
  // The USDCx contract refuses a balance query for an account without a
  // trustline, so this doubles as the trustline check (RPC only, no Horizon).
  const trusts = await balance(state.d.assets.usdc, address, keeper.publicKey()).then(
    () => true,
    () => false,
  );
  if (!trusts) return { funded: false, paid: false, needTrustline: true };
  const sent = await serial(deployer, () =>
    send(deployer, Operation.payment({ destination: address, asset: stack.usdcAsset, amount: "100" })),
  );
  return { funded: false, paid: true, needTrustline: false, hash: sent.hash };
}

// ---------------------------------------------------------------- http

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function body(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 64_000) throw new HttpError(413, "too large");
  }
  return s ? JSON.parse(s) : {};
}

let mainnetCache: { at: number; s: Snapshot } | null = null;

const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
};

const WASM_FILES: Record<string, string> = {
  "guard.wasm": here("../artifacts/earn_guard.wasm"),
  "pool.wasm": here("../vendor/blend-v2/pool.wasm"),
};

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://x");
  const p = url.pathname;

  if (p === "/api/config") {
    return json(res, 200, {
      network: "testnet",
      rpcUrl: TESTNET.rpcUrl,
      passphrase: TESTNET.passphrase,
      explorer: TESTNET.explorer,
      issuer: state.d.deployer,
      usdcCode: state.d.assets.usdcCode,
      contracts: state.d.contracts,
      assets: state.d.assets,
      keeper: keeper.publicKey(),
    });
  }
  if (p === "/api/pool") return json(res, 200, await poolState());
  if (p === "/api/mainnet") {
    if (!mainnetCache || Date.now() - mainnetCache.at > 30_000) {
      mainnetCache = { at: Date.now(), s: await mainnetSnapshot() };
    }
    return json(res, 200, mainnetCache.s);
  }
  if (p === "/api/keeper") {
    const pending = readdirSync(ORDERS).filter((x) => x.endsWith(".json")).length;
    return json(res, 200, { keeper: keeper.publicKey(), pending, log: log.slice(-50) });
  }
  if (p === "/api/faucet" && req.method === "POST") {
    const { address } = await body(req);
    return json(res, 200, await faucet(String(address)));
  }
  if (p === "/api/stress" && req.method === "POST") {
    const { utilBps } = await body(req);
    const hash = await stress(Number(utilBps));
    return json(res, 200, { hash, pool: await poolState() });
  }
  if (p === "/api/orders" && req.method === "POST") {
    const { order } = (await body(req)) as { order: ExitOrder };
    if (order?.guard !== state.d.contracts.guard || order?.pool !== state.d.contracts.pool) {
      throw new HttpError(400, "order is for a different guard or pool");
    }
    if (!StrKey.isValidEd25519PublicKey(order.user) || typeof order.entry !== "string") {
      throw new HttpError(400, "malformed order");
    }
    writeFileSync(join(ORDERS, `${order.user}.json`), JSON.stringify(order, null, 2));
    lastStatus.delete(`${order.user}.json`);
    note(order.user, "received a signed exit order");
    return json(res, 200, { ok: true });
  }
  if (p.startsWith("/wasm/") && WASM_FILES[p.slice(6)]) {
    res.writeHead(200, { "content-type": "application/wasm" });
    return res.end(readFileSync(WASM_FILES[p.slice(6)]));
  }

  // static UI
  const file = join(DIST, p === "/" ? "index.html" : p);
  if (!file.startsWith(DIST) || !existsSync(file)) return json(res, 404, { error: "not found" });
  res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
  res.end(readFileSync(file));
}

createServer((req, res) => {
  route(req, res).catch((e) => {
    const status = e instanceof HttpError ? e.status : 500;
    const message = e instanceof Error ? e.message.split("\n")[0] : String(e);
    if (status === 500) console.error(`${req.method} ${req.url}: ${message}`);
    json(res, status, { error: message });
  });
}).listen(PORT, () => {
  console.log(`\nEarn Guard playground: http://localhost:${PORT}`);
  console.log(`  guard ${state.d.contracts.guard}\n  pool  ${state.d.contracts.pool}\n  keeper ${keeper.publicKey()}`);
});
