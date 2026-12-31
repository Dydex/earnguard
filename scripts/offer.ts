// Be the buyer, from the command line: what the site's panel does, through
// the same public API, with a fresh account.
//
//   node scripts/offer.ts [https://earnguard.vercel.app]
//
// Signs three offers. One asks more than the seller accepts and one is
// changed after signing: both must be refused. The honest one must be
// matched, and sending it a second time must be refused. Exit code 0 only if
// all of that holds and the chain shows the buyer's deposit and fee.

import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { WASM } from "./lib/stack.ts";
import { balance, bind, read, retryDropped, send, server } from "./lib/net.ts";
import { signBuy, type BuyOrder, type BuyTerms } from "../keeper/handover.ts";

retryDropped(5);
const BASE = (process.argv[2] ?? "https://earnguard.vercel.app").replace(/\/$/, "");
const ONE = 10_000_000n;
const fmt = (v: bigint | string) => (Number(v) / 1e7).toFixed(2);
const api = async (path: string, body?: unknown) => {
  const r = await fetch(BASE + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, ...((await r.json()) as any) };
};
const results: boolean[] = [];
const check = (name: string, ok: boolean, detail: unknown) => {
  results.push(ok);
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}: ${detail}`);
};

const cfg = await api("/api/config");
if (!cfg.market) throw new Error(`${BASE} has no empty pool`);
const pool = bind(cfg.market.pool, WASM.pool);
const handover = bind(cfg.market.handover, WASM.handover);
const usdc = cfg.market.asset as string;

const buyer = Keypair.random();
const me = buyer.publicKey();
const paidFor = async () => {
  const f = await api("/api/faucet", { address: me });
  if (f.status !== 200) throw new Error(`faucet: ${f.error}`);
  return f;
};
await paidFor(); // friendbot opens the account
await send(buyer, Operation.changeTrust({ asset: new Asset(cfg.usdcCode, cfg.issuer) }));
if (!(await paidFor()).paid) throw new Error("the faucet did not pay");

const until = (await server.getLatestLedger()).sequence + 120;
const offer = (t: Partial<BuyTerms> = {}) =>
  signBuy({
    handover,
    pool,
    asset: usdc,
    terms: { buyer: me, lot: 50n * ONE, min_take: 49n * ONE, fee_bps: 100, ...t },
    validUntilLedger: until,
    networkPassphrase: cfg.passphrase,
    signer: buyer,
  });
const [greedy, honest] = await Promise.all([offer({ fee_bps: 500 }), offer()]);
const changed: BuyOrder = { ...honest, terms: { ...honest.terms, lot: String(100n * ONE) } };

const before = await api("/api/market");
console.log(`seller stuck with ${fmt(before.stuck)} USDCx, ${fmt(before.cash)} left in the pool`);
const [g, c] = await Promise.all([api("/api/offer", { order: greedy }), api("/api/offer", { order: changed })]);
check("a 5% offer is refused", g.status === 409 && /^FeeTooHigh/.test(g.error), g.error ?? g.hash);
check("an offer changed after signing is refused", c.status === 409 && /signature/.test(c.error), c.error ?? c.hash);

const t0 = Date.now();
const r = await api("/api/offer", { order: honest });
check("the honest offer is matched", r.status === 200, r.hash ? `${cfg.explorer}/tx/${r.hash} in ${Math.round((Date.now() - t0) / 1000)} s` : r.error);
const again = await api("/api/offer", { order: honest });
check("the same offer cannot be used twice", again.status === 409, again.error ?? again.hash);

const [after, cash, positions] = await Promise.all([
  api("/api/market"),
  balance(usdc, me, me),
  read<{ collateral: Iterable<[number, bigint]> }>(pool, "get_positions", { address: me }, me),
]);
const held = ([...positions.collateral].reduce((n, [, v]) => n + BigInt(v), 0n) * BigInt(after.bRate)) / 1_000_000_000_000n;
check("the buyer holds the deposit", held > 50n * ONE - 100n && held <= 50n * ONE, `${fmt(held)} USDCx`);
check("the buyer was paid the fee", cash === 100n * ONE - 50n * ONE + BigInt(r.fee ?? 0) && BigInt(r.fee ?? 0) > 0n, `${fmt(r.fee ?? 0n)} USDCx`);
check("the pool is still empty", BigInt(after.cash) < ONE, `${fmt(after.cash)} USDCx left`);
process.exit(results.every(Boolean) ? 0 : 1);
