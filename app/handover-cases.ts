// "The pool is empty": what a depositor can and cannot do on a testnet pool
// with no cash left. Each case is simulated against the live contracts with
// real signed orders. Nothing is submitted, so nothing is spent.
//
// Used by the web page and by `npm run handover:check`. The accounts are ours
// (scripts/handover-testnet.ts) and their keys were thrown away.

import { Address, Operation, nativeToScVal } from "@stellar/stellar-sdk";
import type { Bound } from "../scripts/lib/net.ts";
import { WITHDRAW_ALL } from "../keeper/order.ts";
import { authOf, fillOperation, type BuyOrder, type SellOrder } from "../keeper/handover.ts";
import type { Case } from "./attacks.ts";

export interface HandoverTargets {
  handover: string;
  pool: string;
  asset: string;
  sell: SellOrder;
  buy: BuyOrder;
  /** Same buyer, asking more than the seller's limit. */
  greedy: BuyOrder;
  /** Same buyer, with too little cash. */
  short: BuyOrder;
  /** Same seller, offering only 1 USDCx. */
  tiny: SellOrder;
  /** Orders on the pool's XLM reserve, which has plenty of cash. */
  liquid: { sell: SellOrder; buy: BuyOrder };
  /** Orders that were already matched on chain. */
  used: { sell: SellOrder; buy: BuyOrder; tx: string };
}

export function handoverCases(t: HandoverTargets, handover: Bound, pool: Bound, attacker: string): Case[] {
  const seller = t.sell.terms.seller;
  const buyer = t.buy.terms.buyer;
  const AUTH = "Error(Auth, InvalidAction)";
  const withdraw = (to: string, auth?: SellOrder) =>
    Operation.invokeContractFunction({
      contract: pool.id,
      function: "submit",
      args: pool.spec.funcArgsToScVals("submit", {
        from: seller,
        spender: seller,
        to,
        requests: [{ address: t.asset, amount: WITHDRAW_ALL, request_type: 3 }],
      }),
      ...(auth ? { auth: [authOf(auth)] } : {}),
    });
  return [
    {
      id: "plain",
      title: "Withdraw the normal way",
      how: "The depositor asks Blend for their money.",
      why: "The cash is all lent out, so Blend refuses: InvalidUtilRate (1207).",
      expect: "Error(Contract, #1207)",
      op: withdraw(seller),
      source: seller,
    },
    {
      id: "handover",
      title: "Hand the deposit to a buyer",
      how: "The depositor's signed order and a buyer's signed order, sent together.",
      why: "The buyer's cash goes in, the depositor's comes out, in one transaction.",
      expect: null,
      op: fillOperation(handover, t.sell, t.buy),
    },
    {
      id: "greedy",
      title: "Charge the depositor more",
      how: "A buyer who really signed for a 10% fee, against a depositor who signed for 2% at most.",
      why: "The contract compares the two and refuses: FeeTooHigh (2).",
      expect: "Error(Contract, #2)",
      op: fillOperation(handover, t.sell, t.greedy),
    },
    {
      id: "raise",
      title: "Raise the depositor's limit",
      how: "The same 10% buyer, with the depositor's 2% limit rewritten to 10%.",
      why: "The limit is part of what the depositor signed.",
      expect: AUTH,
      op: fillOperation(handover, t.sell, t.greedy, { sell: { max_fee_bps: 1_000 } }),
    },
    {
      id: "steal-exit",
      title: "Send the deposit to the attacker",
      how: "The depositor's signature, straight to the Blend pool, with the attacker as recipient.",
      why: "The signature only covers a withdrawal made from inside a handover.",
      expect: AUTH,
      op: withdraw(attacker, t.sell),
    },
    {
      id: "steal-cash",
      title: "Take the buyer's cash",
      how: "The buyer's signature, used to send their USDCx to the attacker.",
      why: "The buyer signed one payment, to the pool, from inside a handover.",
      expect: AUTH,
      op: Operation.invokeContractFunction({
        contract: t.asset,
        function: "transfer",
        args: [Address.fromString(buyer).toScVal(), Address.fromString(attacker).toScVal(), nativeToScVal(BigInt(t.buy.terms.lot), { type: "i128" })],
        auth: [authOf(t.buy)],
      }),
    },
    {
      id: "short",
      title: "Pay in too little",
      how: "A buyer who brings half the cash the depositor needs.",
      why: "Blend refuses the withdrawal (1207), and the buyer's payment is undone with it.",
      expect: "Error(Contract, #1207)",
      op: fillOperation(handover, t.sell, t.short),
    },
    {
      id: "tiny",
      title: "Lock the buyer in for a tiny deposit",
      how: "A depositor offers 1 USDCx to a buyer who put up 60 and asked for at least 40.",
      why: "The buyer's minimum is not met: TooSmall (3).",
      expect: "Error(Contract, #3)",
      op: fillOperation(handover, t.tiny, t.buy),
    },
    {
      id: "liquid",
      title: "Charge a fee when the pool can pay",
      how: "The same handover on the pool's XLM reserve, which has cash.",
      why: "The depositor could withdraw for free, so the contract refuses: NotStuck (1).",
      expect: "Error(Contract, #1)",
      op: fillOperation(handover, t.liquid.sell, t.liquid.buy),
    },
    {
      id: "replay",
      title: "Use the orders twice",
      how: "Two orders that were already matched, sent again.",
      why: "Soroban recorded their nonces the first time.",
      expect: "Error(Auth, ExistingValue)",
      op: fillOperation(handover, t.used.sell, t.used.buy),
    },
  ];
}
