// Handover orders: a stuck depositor and a buyer each sign one Soroban
// authorization entry, ahead of time and without knowing each other.
//
//   seller:  handover.fill ["sell", pool, asset, Sell]
//              └─ pool.submit(seller, seller, handover, [Withdraw])
//   buyer:   handover.fill ["buy", pool, asset, Buy]
//              └─ pool.submit(buyer, buyer, buyer, [SupplyCollateral lot])
//                   └─ asset.transfer(buyer, pool, lot)
//
// Whoever holds one of each can submit them. The signatures fix the pool, the
// asset, the amounts and the fee, and work only inside `fill`.

import { Address, Operation, authorizeInvocation, nativeToScVal, xdr, type Keypair } from "@stellar/stellar-sdk";
import type { Bound } from "../scripts/lib/net.ts";
import { REQUEST_WITHDRAW, REQUEST_WITHDRAW_COLLATERAL, type AuthSigner } from "./order.ts";

export const REQUEST_SUPPLY_COLLATERAL = 2;

export const HANDOVER_ERRORS: Record<number, string> = {
  1: "NotStuck: Blend would pay this withdrawal itself",
  2: "FeeTooHigh: the buyer asks more than the seller signed",
  3: "TooSmall: the deposit is smaller than the buyer agreed to take",
  4: "BadTerms",
  5: "UnknownPool",
};

export interface SellTerms {
  seller: string;
  amount: bigint;
  collateral: boolean;
  max_fee_bps: number;
}
export interface BuyTerms {
  buyer: string;
  lot: bigint;
  min_take: bigint;
  fee_bps: number;
}
/** A signed order as stored on disk: amounts are decimal strings. */
export interface SignedOrder<T> {
  pool: string;
  asset: string;
  terms: { [K in keyof T]: T[K] extends bigint ? string : T[K] };
  validUntilLedger: number;
  entry: string; // base64 SorobanAuthorizationEntry
}
export type SellOrder = SignedOrder<SellTerms>;
export type BuyOrder = SignedOrder<BuyTerms>;

export const sellTerms = (o: SellOrder): SellTerms => ({ ...o.terms, amount: BigInt(o.terms.amount) });
export const buyTerms = (o: BuyOrder): BuyTerms => ({ ...o.terms, lot: BigInt(o.terms.lot), min_take: BigInt(o.terms.min_take) });

const invocation = (contract: string, fn: string, args: xdr.ScVal[], sub: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: sub,
  });

const submit = (pool: Bound, from: string, to: string, address: string, amount: bigint, request_type: number) =>
  pool.spec.funcArgsToScVals("submit", { from, spender: from, to, requests: [{ address, amount, request_type }] });

// `fill` takes both structs; each side signs only its own, so encode the one
// at hand next to a stand-in for the other and keep that one value.
const ANY = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const noSell: SellTerms = { seller: ANY, amount: 0n, collateral: true, max_fee_bps: 0 };
const noBuy: BuyTerms = { buyer: ANY, lot: 0n, min_take: 0n, fee_bps: 0 };
export const fillArgs = (handover: Bound, pool: string, asset: string, sell: SellTerms, buy: BuyTerms) =>
  handover.spec.funcArgsToScVals("fill", { pool, asset, sell, buy });

const signed = (side: "sell" | "buy", pool: string, asset: string, terms: xdr.ScVal) => [
  nativeToScVal(side, { type: "symbol" }),
  Address.fromString(pool).toScVal(),
  Address.fromString(asset).toScVal(),
  terms,
];

export function sellInvocation(handover: Bound, pool: Bound, asset: string, t: SellTerms) {
  const type = t.collateral ? REQUEST_WITHDRAW_COLLATERAL : REQUEST_WITHDRAW;
  return invocation(handover.id, "fill", signed("sell", pool.id, asset, fillArgs(handover, pool.id, asset, t, noBuy)[2]), [
    invocation(pool.id, "submit", submit(pool, t.seller, handover.id, asset, t.amount, type)),
  ]);
}

export function buyInvocation(handover: Bound, pool: Bound, asset: string, t: BuyTerms) {
  return invocation(handover.id, "fill", signed("buy", pool.id, asset, fillArgs(handover, pool.id, asset, noSell, t)[3]), [
    invocation(pool.id, "submit", submit(pool, t.buyer, t.buyer, asset, t.lot, REQUEST_SUPPLY_COLLATERAL), [
      invocation(asset, "transfer", [
        Address.fromString(t.buyer).toScVal(),
        Address.fromString(pool.id).toScVal(),
        nativeToScVal(t.lot, { type: "i128" }),
      ]),
    ]),
  ]);
}

interface SignParams<T> {
  handover: Bound;
  pool: Bound;
  asset: string;
  terms: T;
  validUntilLedger: number;
  networkPassphrase: string;
  signer: AuthSigner;
}

async function sign(p: SignParams<unknown>, publicKey: string, tree: xdr.SorobanAuthorizedInvocation) {
  const entry = await authorizeInvocation({
    signer: p.signer as Keypair,
    publicKey,
    validUntilLedgerSeq: p.validUntilLedger,
    invocation: tree,
    networkPassphrase: p.networkPassphrase,
  });
  return { pool: p.pool.id, asset: p.asset, validUntilLedger: p.validUntilLedger, entry: entry.toXDR("base64") };
}

export async function signSell(p: SignParams<SellTerms>): Promise<SellOrder> {
  const o = await sign(p, p.terms.seller, sellInvocation(p.handover, p.pool, p.asset, p.terms));
  return { ...o, terms: { ...p.terms, amount: p.terms.amount.toString() } };
}

export async function signBuy(p: SignParams<BuyTerms>): Promise<BuyOrder> {
  const o = await sign(p, p.terms.buyer, buyInvocation(p.handover, p.pool, p.asset, p.terms));
  return { ...o, terms: { ...p.terms, lot: p.terms.lot.toString(), min_take: p.terms.min_take.toString() } };
}

export const authOf = (o: { entry: string }) => xdr.SorobanAuthorizationEntry.fromXDR(o.entry, "base64");

/** The call that matches two orders. Any account can send it. `change` alters
 * the terms without re-signing, which the attack cases use. */
export function fillOperation(
  handover: Bound,
  sell: SellOrder,
  buy: BuyOrder,
  change: { sell?: Partial<SellTerms>; buy?: Partial<BuyTerms> } = {},
): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: handover.id,
    function: "fill",
    args: fillArgs(handover, sell.pool, sell.asset, { ...sellTerms(sell), ...change.sell }, { ...buyTerms(buy), ...change.buy }),
    auth: [authOf(sell), authOf(buy)],
  });
}
