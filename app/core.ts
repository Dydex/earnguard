// Earn Guard playground API, shared by the local server (app/server.ts) and
// the Vercel function (app/vercel.ts).
//
// It keeps no database. The deployment and the three testnet
// keys it signs with (deployer = USDCx issuer, borrower, keeper) are passed
// in. A visitor hands over signed exit orders once (POST /api/orders) and the
// hosted keeper watches the pool for them from then on (app/watch.ts), with
// the page open or closed. POST /api/keeper tries one order once, without
// holding it. The guard contract decides whether an exit may happen, so a
// caller can at most make the keeper pay a testnet fee. POST /api/offer
// matches a visitor's buy offer in the empty pool (app/market.ts).

import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Keypair, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import { TESTNET, balance, errorText, fund, invoke, loadAccount, read, retryDropped, send, server } from "../scripts/lib/net.ts";
import { attach, type Deployment } from "../scripts/lib/stack.ts";
import { mainnetDeposit, mainnetSnapshot, type Snapshot } from "../scripts/lib/mainnet.ts";
import { tryOrder, type TickResult } from "../keeper/keeper.ts";
import { entryOf, type ExitOrder } from "../keeper/order.ts";
import { HttpError } from "./http.ts";
import { MAX_FEE_BPS, MAX_LOT, MIN_LOT, market, type MarketDeployment } from "./market.ts";
import { calmIn, nextDelay, stepOrders, type Dispatch, type Job } from "./watch.ts";

export interface State {
  d: Deployment;
  deployer: string;
  borrower: string;
  keeper: string;
  /** The empty pool behind "Be the buyer". Left out, that panel is hidden. */
  market?: MarketDeployment;
}

const REQ = { borrow: 4, repay: 5 };
const MAX_STRESS_BPS = 9400; // the demo pool's borrow cap is 95%
const CALM_BPS = 5000;
const HOT_BPS = 8500;
const CALM_AFTER_SECONDS = 240; // a run is left on this long, then the shared pool goes back to calm
const MAX_RUNGS = 5;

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

const isBadSeq = (e: unknown) => /txBadSeq|tx_bad_seq/i.test(errorText(e));

retryDropped(3);

export function playground(state: State, dispatch: Dispatch) {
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
    // The pool is shared, so a run does not stay on for the next visitor. The
    // reset is queued before the move: an error after it cannot lose the reset.
    if (t >= HOT_BPS)
      await dispatch({ kind: "calm", id: `calm-${randomUUID()}`, hop: 0 }, CALM_AFTER_SECONDS + 15).catch((e) =>
        console.error(`calm reset not queued: ${(e as Error).message}`),
      );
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

  /** When the pool was last moved: only a move changes the borrower account. */
  async function lastMoves() {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: borrower.xdrPublicKey() }));
    return Promise.all(
      [0, 1, 2].map(async () => {
        const r = await server.getLedgerEntries(key);
        const movedAtLedger = r.entries[0]?.lastModifiedLedgerSeq;
        if (movedAtLedger === undefined) throw new Error("the borrower account could not be read");
        return { latestLedger: r.latestLedger, movedAtLedger };
      }),
    );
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

  function checkOrder(order: ExitOrder) {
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
  }

  /** Take over signed orders: one, or a ladder in firing order. */
  async function hold(input: unknown) {
    const list = (Array.isArray(input) ? input : []) as ExitOrder[];
    if (list.length < 1 || list.length > MAX_RUNGS) throw new HttpError(400, `send 1 to ${MAX_RUNGS} orders`);
    const orders = list.map((o) => {
      checkOrder(o);
      if (o.user !== list[0].user) throw new HttpError(400, "all orders must be from one depositor");
      try {
        entryOf(o);
      } catch {
        throw new HttpError(400, "malformed order");
      }
      const { guard, pool, user, asset, collateral, supply, validUntilLedger, entry } = o;
      return { guard, pool, user, asset, collateral, supply, validUntilLedger, entry };
    });
    // Do not hold orders that no armed policy stands behind.
    const policy = await read(stack.guard, "policy", { user: orders[0].user, pool: stack.pool.id }, keeper.publicKey());
    if (!policy) throw new HttpError(409, "arm the guard first: there is no policy for this depositor");
    const id = createHash("sha256").update(orders.map((o) => o.entry).join()).digest("hex").slice(0, 32);
    await dispatch({ kind: "watch", id, since: Date.now(), hop: 0, orders }, 0);
    return { holding: orders.length, id };
  }

  /** One step of a queued job. Throwing makes the queue deliver it again. */
  async function work(job: Job): Promise<void> {
    if (job.kind === "calm") {
      if ((await poolState()).utilBps < HOT_BPS - 100) return; // already calm
      const wait = calmIn(await lastMoves(), CALM_AFTER_SECONDS);
      if (wait > 0) return dispatch({ ...job, hop: job.hop + 1 }, wait);
      await stress(CALM_BPS);
      return;
    }
    const left = await stepOrders(
      job.orders,
      (o) => serial(keeper, () => tryOrder(keeper, o)),
      (r) => r.status !== "calm" && console.log(`${r.order.user.slice(0, 6)}: ${describe(r)}${r.status === "exited" ? ` ${r.hash}` : ""}`),
    );
    if (left.length) await dispatch({ ...job, hop: job.hop + 1, orders: left }, nextDelay((Date.now() - job.since) / 1000));
  }

  async function keep(order: ExitOrder) {
    checkOrder(order);
    const r = await serial(keeper, () => tryOrder(keeper, order));
    return {
      status: r.status,
      text: describe(r),
      hash: r.status === "exited" ? r.hash : undefined,
      done: r.status === "exited" || r.status === "expired" || r.status === "not-armed",
    };
  }

  const stuck = state.market ? market(state.market, state.deployer, keeper, serial) : null;
  function needMarket() {
    if (!stuck) throw new HttpError(404, "no empty pool on this deployment");
    return stuck;
  }

  let mainnetCache: { at: number; s: Snapshot } | null = null;
  async function mainnet() {
    if (!mainnetCache || Date.now() - mainnetCache.at > 30_000) {
      mainnetCache = { at: Date.now(), s: await mainnetSnapshot() };
    }
    return mainnetCache.s;
  }

  /** What one address has in the mainnet pool. Read-only; the address is not logged or kept. */
  async function deposit(address: string) {
    if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) throw new HttpError(400, "not a Stellar address (G… or C…)");
    const s = await mainnet();
    return { ...(await mainnetDeposit(address, s)), supplied: s.supplied, borrowed: s.borrowed, ledger: s.ledger };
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
    market: state.market && { ...state.market, maxFeeBps: MAX_FEE_BPS, minLot: MIN_LOT, maxLot: MAX_LOT },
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
      if (p.startsWith("/api/deposit/")) return json(res, 200, await deposit(p.slice("/api/deposit/".length)));
      if (p === "/api/keeper" && !post) return json(res, 200, { keeper: keeper.publicKey() });
      if (p === "/api/keeper" && post) return json(res, 200, await keep((await body(req)).order));
      if (p === "/api/orders" && post) return json(res, 200, await hold((await body(req)).orders));
      if (p === "/api/market") return json(res, 200, await needMarket().book());
      if (p === "/api/offer" && post) return json(res, 200, await needMarket().match((await body(req)).order));
      if (p === "/api/faucet" && post) return json(res, 200, await faucet(String((await body(req)).address)));
      if (p === "/api/stress" && post) {
        const hash = await stress(Number((await body(req)).utilBps));
        return json(res, 200, { hash, pool: await poolState() });
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const message = errorText(e);
      if (status === 500) console.error(`${req.method} ${p}: ${message}`);
      return json(res, status, { error: message });
    }
  }

  return { api, work, config, keeper };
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
