// "Be the buyer": the hosted side of a handover on testnet.
//
// The pool in deployments/market.json is empty on purpose
// (scripts/market-testnet.ts). One large depositor, a test account of ours,
// is stuck in it. A visitor signs a buy offer in the browser and sends it
// here. This code signs a sell order for the same amount as that depositor,
// matches the two on chain, and the keeper pays the fee. It cannot change
// what the visitor signed: the contract checks both signatures.
//
// The buyer's cash leaves with the seller, so the pool is as empty after a
// sale as before it, and the next visitor finds the same situation.

import { createHash } from "node:crypto";
import { Keypair, StrKey, type xdr } from "@stellar/stellar-sdk";
import { TESTNET, bind, errorText, invoke, read, send, server } from "../scripts/lib/net.ts";
import { WASM } from "../scripts/lib/stack.ts";
import { HANDOVER_ERRORS, authOf, fillOperation, signSell, type BuyOrder } from "../keeper/handover.ts";
import { HttpError } from "./http.ts";

export interface MarketDeployment {
  poolFactory: string;
  pool: string;
  handover: string;
  asset: string;
}

const ONE = 10_000_000n;
export const MIN_LOT = 10n * ONE;
export const MAX_LOT = 100n * ONE;
/** The most our depositor pays. A higher offer is refused by the contract. */
export const MAX_FEE_BPS = 200;
/** More free cash than this and small withdrawals would work again. */
const CASH_LIMIT = ONE;
const WITHDRAW_COLLATERAL = 3;

/** The stuck depositor's key, derived so the host needs no extra secret. */
export const sellerKey = (deployerSecret: string) =>
  Keypair.fromRawEd25519Seed(createHash("sha256").update(`earnguard market seller:${deployerSecret}`).digest());

/** What the seller can take out against `lot` of new cash. Blend refuses a
 * withdrawal that leaves the pool 100% lent out, compared at 7 decimals, so
 * when interest has pushed debts past that edge the buyer's cash covers the
 * difference first. */
export function sellable(lot: bigint, supplied: bigint, borrowed: bigint): bigint {
  const room = supplied - borrowed - supplied / ONE - 10n;
  return room >= 0n ? lot : lot + room;
}

/** Check the shape of an offer before spending any network calls on it. */
export function checkOffer(o: BuyOrder, m: MarketDeployment): BuyOrder {
  const int = (v: unknown) => typeof v === "string" && /^\d{1,15}$/.test(v);
  const t = o?.terms;
  if (o?.pool !== m.pool || o?.asset !== m.asset) throw new HttpError(409, "this offer is for another pool; reload the page and sign again");
  if (!t || !StrKey.isValidEd25519PublicKey(t.buyer) || !int(t.lot) || !int(t.min_take) || !Number.isInteger(t.fee_bps) || t.fee_bps < 0 || t.fee_bps >= 10_000) {
    throw new HttpError(400, "malformed offer");
  }
  const lot = BigInt(t.lot);
  if (lot < MIN_LOT || lot > MAX_LOT) throw new HttpError(400, `offer between ${MIN_LOT / ONE} and ${MAX_LOT / ONE} USDCx`);
  if (typeof o.entry !== "string" || o.entry.length > 8_000) throw new HttpError(400, "malformed offer");
  try {
    authOf(o);
  } catch {
    throw new HttpError(400, "malformed offer");
  }
  const { pool, asset, validUntilLedger, entry } = o;
  return { pool, asset, validUntilLedger, entry, terms: { buyer: t.buyer, lot: t.lot, min_take: t.min_take, fee_bps: t.fee_bps } };
}

/** Why the chain refused, in words. Only the handover's own codes are 1 to 5. */
export function refusal(message: string): string {
  const code = Number(/Error\(Contract, #(\d+)\)/.exec(message)?.[1]);
  if (code === 2) return `FeeTooHigh: this seller pays at most ${MAX_FEE_BPS / 100}%`;
  if (HANDOVER_ERRORS[code]) return HANDOVER_ERRORS[code];
  if (/Error\(Auth, /.test(message)) return "the signature does not fit this offer, or the offer was already used or has expired";
  // The token contract's own codes: 10 is balance too low, 13 no trustline.
  if (code === 10 || code === 13) return "the buyer does not hold enough USDCx";
  return message.slice(0, 200);
}

type Serial = <T>(who: Keypair, f: () => Promise<T>) => Promise<T>;

export function market(m: MarketDeployment, deployerSecret: string, keeper: Keypair, serial: Serial) {
  const pool = bind(m.pool, WASM.pool);
  const handover = bind(m.handover, WASM.handover);
  const seller = sellerKey(deployerSecret);

  async function book() {
    const source = keeper.publicKey();
    const [reserve, positions] = await Promise.all([
      read<any>(pool, "get_reserve", { asset: m.asset }, source),
      read<{ collateral: Iterable<[number, bigint]> }>(pool, "get_positions", { address: seller.publicKey() }, source),
    ]);
    const { b_supply, b_rate, d_supply, d_rate } = reserve.data;
    const scale = 1_000_000_000_000n;
    const supplied = (BigInt(b_supply) * BigInt(b_rate)) / scale;
    const borrowed = (BigInt(d_supply) * BigInt(d_rate)) / scale;
    const shares = [...positions.collateral].find(([k]) => Number(k) === Number(reserve.config.index))?.[1] ?? 0n;
    return {
      supplied,
      borrowed,
      cash: supplied > borrowed ? supplied - borrowed : 0n,
      bRate: BigInt(b_rate),
      seller: seller.publicKey(),
      stuck: (BigInt(shares) * BigInt(b_rate)) / scale,
      maxFeeBps: MAX_FEE_BPS,
    };
  }

  /** Someone paid cash into the pool. Our depositor does what a stuck
   * depositor would: takes it, which leaves the pool empty again. */
  async function drain() {
    await serial(seller, async () => {
      const b = await book();
      const amount = b.cash - b.supplied / ONE - ONE / 20n;
      if (b.cash <= CASH_LIMIT || amount <= 0n) return;
      const me = seller.publicKey();
      await invoke(seller, pool, "submit", { from: me, spender: me, to: me, requests: [{ address: m.asset, amount, request_type: WITHDRAW_COLLATERAL }] });
    });
  }

  async function match(input: BuyOrder) {
    const buy = checkOffer(input, m);
    const lot = BigInt(buy.terms.lot);
    for (let i = 0; ; i++) {
      let b = await book();
      if (b.cash > CASH_LIMIT) {
        await drain();
        b = await book();
      }
      if (b.stuck < lot) throw new HttpError(409, "sold out: our test depositor has no deposit left to sell");
      const amount = sellable(lot, b.supplied, b.borrowed);
      if (amount <= 0n) throw new HttpError(409, "the pool owes more than this offer covers");
      const latest = (await server.getLatestLedger()).sequence;
      const sell = await signSell({
        handover,
        pool,
        asset: m.asset,
        terms: { seller: seller.publicKey(), amount, collateral: true, max_fee_bps: MAX_FEE_BPS },
        validUntilLedger: latest + 60,
        networkPassphrase: TESTNET.passphrase,
        signer: seller,
      });
      try {
        const op: xdr.Operation = fillOperation(handover, sell, buy);
        const sent = await serial(keeper, () => send(keeper, op));
        const paid = handover.spec.funcResToNative("fill", sent.returnValue!) as bigint;
        const fee = (amount * BigInt(buy.terms.fee_bps)) / 10_000n;
        return { hash: sent.hash, lot, sold: amount, paid, fee };
      } catch (e) {
        const text = errorText(e);
        // Another sale landed between simulation and inclusion.
        if (i < 2 && / FAILED$/.test(text)) continue;
        if (/simulation failed/.test(text)) throw new HttpError(409, refusal(String((e as Error).message)));
        throw e;
      }
    }
  }

  return { book, match };
}
