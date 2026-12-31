// node --test app/market.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { bind } from "../scripts/lib/net.ts";
import { WASM } from "../scripts/lib/stack.ts";
import { signBuy, type BuyOrder } from "../keeper/handover.ts";
import { checkOffer, refusal, sellable, sellerKey } from "./market.ts";
import handover from "../deployments/handover.json" with { type: "json" };

const ONE = 10_000_000n;
const m = { poolFactory: handover.contracts.poolFactory, pool: handover.contracts.pool, handover: handover.contracts.handover, asset: handover.contracts.usdc };
const buyer = Keypair.random();
const offer = (lot: bigint, change = {}) =>
  signBuy({
    handover: bind(m.handover, WASM.handover),
    pool: bind(m.pool, WASM.pool),
    asset: m.asset,
    terms: { buyer: buyer.publicKey(), lot, min_take: 0n, fee_bps: 100, ...change },
    validUntilLedger: 1_000,
    networkPassphrase: "test",
    signer: buyer,
  });
const altered = (o: BuyOrder, terms: object) => ({ ...o, terms: { ...o.terms, ...terms } }) as BuyOrder;

test("a well-formed offer passes and keeps only the known fields", async () => {
  const o = await offer(50n * ONE);
  assert.deepEqual(checkOffer({ ...o, extra: 1 } as BuyOrder, m), o);
});

test("offers outside 10 to 100 USDCx, malformed, or for another pool are refused", async () => {
  const o = await offer(50n * ONE);
  for (const lot of ["99999999", "1000000001", "-5", "1e9", "", 5]) assert.throws(() => checkOffer(altered(o, { lot }), m));
  for (const fee_bps of [-1, 1.5, 10_000, "100", null]) assert.throws(() => checkOffer(altered(o, { fee_bps }), m), /malformed/);
  assert.throws(() => checkOffer(altered(o, { buyer: "nobody" }), m), /malformed/);
  assert.throws(() => checkOffer({ ...o, entry: "AAAA" }, m), /malformed/);
  assert.throws(() => checkOffer({ ...o, pool: m.handover }, m), /another pool/);
  for (const junk of [undefined, null, {}, "x"]) assert.throws(() => checkOffer(junk as any, m));
});

test("the seller takes out as much as the buyer pays in, less any gap", () => {
  const lot = 50n * ONE;
  const supplied = 100_000n * ONE;
  // A cent short of empty needs no haircut.
  assert.equal(sellable(lot, supplied, supplied - ONE / 20n), lot);
  // Debts one USDCx above deposits: the buyer's cash covers it first.
  const amount = sellable(lot, supplied, supplied + ONE);
  assert.ok(amount < lot - ONE && amount > lot - ONE - ONE / 50n);
  // What Blend checks: after the sale, still under 100% at 7 decimals.
  for (const borrowed of [supplied - ONE / 20n, supplied, supplied + ONE]) {
    const after = supplied + lot - sellable(lot, supplied, borrowed);
    assert.ok((borrowed * ONE + after - 1n) / after < ONE);
  }
});

test("chain refusals are named", () => {
  assert.match(refusal("simulation failed: HostError: Error(Contract, #2)"), /^FeeTooHigh: .*2%/);
  assert.match(refusal("simulation failed: HostError: Error(Contract, #3)"), /^TooSmall/);
  assert.match(refusal("simulation failed: HostError: Error(Contract, #10)"), /enough USDCx/);
  assert.match(refusal("simulation failed: HostError: Error(Auth, InvalidAction)"), /signature/);
});

test("the seller key is fixed by the deployer key and is not that key", () => {
  const d = Keypair.random();
  assert.equal(sellerKey(d.secret()).publicKey(), sellerKey(d.secret()).publicKey());
  assert.notEqual(sellerKey(d.secret()).publicKey(), d.publicKey());
});
