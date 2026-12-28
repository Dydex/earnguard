// Earn Guard playground API, shared by the local server (app/server.ts) and
// the Vercel function (app/vercel.ts).
//
// It holds no state between requests. The deployment and the three testnet
// keys it signs with (deployer = USDCx issuer, borrower, keeper) are passed
// in. Users keep their own signed exit orders in their browser; the page
// posts the order to /api/keeper and this code tries it once per call. The
// guard contract decides whether the exit may happen, so a caller can at most
// make the keeper pay a testnet fee.

import type { IncomingMessage, ServerResponse } from "node:http";
import { Keypair, Operation, StrKey } from "@stellar/stellar-sdk";
import { TESTNET, balance, fund, invoke, read, send, server } from "../scripts/lib/net.ts";
import { attach, type Deployment } from "../scripts/lib/stack.ts";
import { mainnetSnapshot, type Snapshot } from "../scripts/lib/mainnet.ts";
import { tryOrder, type TickResult } from "../keeper/keeper.ts";
import type { ExitOrder } from "../keeper/order.ts";

export interface State {
  d: Deployment;
  deployer: string;
  borrower: string;
  keeper: string;
}

const REQ = { borrow: 4, repay: 5 };
const MAX_STRESS_BPS = 9400; // the demo pool's borrow cap is 95%

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function describe(r: TickResult): string {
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

const isBadSeq = (e: unknown) => /txBadSeq|tx_bad_seq/i.test(String((e as Error)?.message ?? e));

export function playground(state: State) {
  const deployer = Keypair.fromSecret(state.deployer);
  const borrower = Keypair.fromSecret(state.borrower);
  const keeper = Keypair.fromSecret(state.keeper);
  const stack = attach(state.d, deployer);

  // One queue per signing account inside this process. Separate function
  // instances can still race on a sequence number, so a bad-seq send is
  // retried with a fresh account load.
  const queues = new Map<string, Promise<unknown>>();
  function serial<T>(who: Keypair, f: () => Promise<T>): Promise<T> {
    const run = async () => {
      for (let i = 0; ; i++) {
        try {
          return await f();
        } catch (e) {
          if (i >= 3 || !isBadSeq(e)) throw e;
          await new Promise((r) => setTimeout(r, 400 + Math.random() * 800));
        }
      }
    };
    const prev = queues.get(who.publicKey()) ?? Promise.resolve();
    const next = prev.then(run, run);
    queues.set(who.publicKey(), next.catch(() => {}));
    return next;
  }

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
    // bRate (12 decimals) turns a position's b-tokens into USDCx.
    const bRate = BigInt(reserve.data.b_rate);
    return { supplied, borrowed, bRate, utilBps: r.util_bps, q4wBps: r.q4w_bps, status: r.status, maxUtilBps: 9500 };
  }

  async function stress(targetBps: number) {
    const t = Math.max(0, Math.min(MAX_STRESS_BPS, Math.round(targetBps)));
    const b = borrower.publicKey();
    const res = await serial(borrower, async (): Promise<{ hash: string } | null> => {
      // Read inside the queue so two clicks never compute from the same state.
      const { supplied, borrowed } = await poolState();
      const delta = (supplied * BigInt(t)) / 10_000n - borrowed;
      if (delta > -100_000n && delta < 100_000n) return null; // within 0.01 USDCx
      const request =
        delta > 0n
          ? { address: state.d.assets.usdc, amount: delta, request_type: REQ.borrow }
          : { address: state.d.assets.usdc, amount: -delta, request_type: REQ.repay };
      return invoke(borrower, stack.pool, "submit", { from: b, spender: b, to: b, requests: [request] });
    });
    return res?.hash ?? null;
  }

  async function faucet(address: string) {
    if (!StrKey.isValidEd25519PublicKey(address)) throw new HttpError(400, "not a G... address");
    try {
      await server.getAccount(address);
    } catch {
      await fund(address);
      return { funded: true, paid: false, needTrustline: true };
    }
    // The USDCx contract refuses a balance query for an account without a
    // trustline, so this doubles as the trustline check (RPC only).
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

  async function keep(order: ExitOrder) {
    if (order?.guard !== state.d.contracts.guard || order?.pool !== state.d.contracts.pool) {
      throw new HttpError(409, "this order was signed for an older guard contract; reload the page, arm again and sign a new order");
    }
    if (
      !StrKey.isValidEd25519PublicKey(order.user) ||
      typeof order.entry !== "string" ||
      order.entry.length > 8_000 ||
      !/^\d+$/.test(String(order.collateral)) ||
      !/^\d+$/.test(String(order.supply))
    ) {
      throw new HttpError(400, "malformed order");
    }
    const r = await serial(keeper, () => tryOrder(keeper, order));
    return {
      status: r.status,
      text: describe(r),
      hash: r.status === "exited" ? r.hash : undefined,
      done: r.status === "exited" || r.status === "expired" || r.status === "not-armed",
    };
  }

  let mainnetCache: { at: number; s: Snapshot } | null = null;
  async function mainnet() {
    if (!mainnetCache || Date.now() - mainnetCache.at > 30_000) {
      mainnetCache = { at: Date.now(), s: await mainnetSnapshot() };
    }
    return mainnetCache.s;
  }

  const config = {
    network: "testnet",
    rpcUrl: TESTNET.rpcUrl,
    passphrase: TESTNET.passphrase,
    explorer: TESTNET.explorer,
    issuer: state.d.deployer,
    usdcCode: state.d.assets.usdcCode,
    contracts: state.d.contracts,
    assets: state.d.assets,
    keeper: keeper.publicKey(),
  };

  /** Handles /api/*. Returns false for any other path. */
  async function api(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    if (!p.startsWith("/api/")) return false;
    try {
      const post = req.method === "POST";
      if (p === "/api/config") return json(res, 200, config, 300);
      if (p === "/api/pool") return json(res, 200, await poolState());
      if (p === "/api/mainnet") return json(res, 200, await mainnet(), 30);
      if (p === "/api/keeper" && !post) return json(res, 200, { keeper: keeper.publicKey() });
      if (p === "/api/keeper" && post) return json(res, 200, await keep((await body(req)).order));
      if (p === "/api/faucet" && post) return json(res, 200, await faucet(String((await body(req)).address)));
      if (p === "/api/stress" && post) {
        const hash = await stress(Number((await body(req)).utilBps));
        return json(res, 200, { hash, pool: await poolState() });
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const message = e instanceof Error ? e.message.split("\n")[0] : String(e);
      if (status === 500) console.error(`${req.method} ${p}: ${message}`);
      return json(res, status, { error: message });
    }
  }

  return { api, config, keeper };
}

function json(res: ServerResponse, status: number, body: unknown, cacheSeconds = 0): true {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": cacheSeconds ? `public, s-maxage=${cacheSeconds}, stale-while-revalidate=60` : "no-store",
  });
  res.end(JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
  return true;
}

async function body(req: IncomingMessage): Promise<any> {
  // Some hosts hand the function a request whose body was already parsed.
  const pre = (req as any).body;
  if (pre !== undefined) return typeof pre === "string" ? JSON.parse(pre || "{}") : pre;
  let s = "";
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 64_000) throw new HttpError(413, "too large");
  }
  return s ? JSON.parse(s) : {};
}
