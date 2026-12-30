// "Try to break it": each case builds the transaction an attacker would send,
// carrying a depositor's real signed order, and simulates it against the
// live testnet contracts. Nothing is submitted, so nothing is spent.
//
// Used by the web page and by `npm run attack`. The depositors are ours
// (scripts/attack-targets.ts). Their signed orders are public on purpose: an
// order can only pay its owner.

import { Account, BASE_FEE, Operation, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import type { Bound } from "../scripts/lib/net.ts";
import { WITHDRAW_ALL, entryOf, type ExitOrder } from "../keeper/order.ts";

export interface Targets {
  guard: string;
  pool: string;
  asset: string;
  /** Armed at 99.99%, which the demo pool cannot reach: always calm. */
  calm: { user: string; order: ExitOrder };
  /** Armed at 0.01%: always tripped, so an honest order goes through. */
  tripped: { user: string; order: ExitOrder; used: ExitOrder; usedTx: string; expired: ExitOrder };
}

export interface Case {
  id: string;
  title: string;
  /** What the attacker sends. */
  how: string;
  /** Why it fails, in one sentence. */
  why: string;
  /** Text the chain's answer must contain; null for the honest control. */
  expect: string | null;
  op: xdr.Operation;
  /** Who sends it, when that matters: a plain withdrawal comes from its owner. */
  source?: string;
}

export interface Outcome {
  /** "refused": failed with the expected error. "paid": went through.
   * "other": failed for another reason, so it proves nothing. */
  verdict: "refused" | "paid" | "other";
  chain: string;
}

const request = (asset: string, amount: bigint) => [{ address: asset, amount, request_type: 3 }];

export function cases(t: Targets, guard: Bound, pool: Bound, attacker: string): Case[] {
  const call = (c: Bound, fn: string, args: Record<string, unknown>, order: ExitOrder) =>
    Operation.invokeContractFunction({ contract: c.id, function: fn, args: c.spec.funcArgsToScVals(fn, args), auth: [entryOf(order)] });
  const exit = (o: ExitOrder, change: Record<string, unknown> = {}) =>
    call(guard, "exit", { user: o.user, pool: o.pool, collateral: BigInt(o.collateral), supply: BigInt(o.supply), ...change }, o);
  const victim = t.tripped.user;
  const good = t.tripped.order;
  const policy = { asset: t.asset, max_util_bps: 1, max_q4w_bps: 10_000, exit_on_ice: true };
  const AUTH = "Error(Auth, InvalidAction)";
  return [
    {
      id: "honest",
      title: "Control: send the order unchanged",
      how: "The pool is past this depositor's line, and the keeper submits the order as signed.",
      why: "It goes through, and pays the depositor. So the refusals in the other cases come from what was changed.",
      expect: null,
      op: exit(good),
    },
    {
      id: "recipient",
      title: "Send the money to the attacker",
      how: "Same signature, straight to the Blend pool, with the attacker as recipient.",
      why: "The recipient is part of what was signed.",
      expect: AUTH,
      op: call(pool, "submit", { from: victim, spender: victim, to: attacker, requests: request(t.asset, WITHDRAW_ALL) }, good),
    },
    {
      id: "bypass",
      title: "Skip the guard",
      how: "Same signature, straight to the Blend pool, paying the depositor but with no condition checked.",
      why: "The signature only covers a withdrawal made from inside the guard's exit.",
      expect: AUTH,
      op: call(pool, "submit", { from: victim, spender: victim, to: victim, requests: request(t.asset, WITHDRAW_ALL) }, good),
    },
    {
      id: "amount",
      title: "Change the amount",
      how: "The order says everything; the keeper asks for 1 USDCx.",
      why: "The amount is part of what was signed.",
      expect: AUTH,
      op: exit(good, { collateral: 10_000_000n }),
    },
    {
      id: "calm",
      title: "Fire while the pool is calm",
      how: "A valid order, sent before the pool reaches the depositor's line.",
      why: "The guard reads the pool in the same transaction and refuses: NotTripped (2).",
      expect: "Error(Contract, #2)",
      op: exit(t.calm.order),
    },
    {
      id: "replay",
      title: "Use an order twice",
      how: "An order that already fired once, sent again.",
      why: "Soroban recorded its nonce the first time.",
      expect: "Error(Auth, ExistingValue)",
      op: exit(t.tripped.used),
    },
    {
      id: "expired",
      title: "Use an order after it expired",
      how: "A valid order, sent after the last ledger its owner allowed.",
      why: "The expiry ledger is part of the signature, and the network checks it.",
      expect: "Error(Auth, InvalidInput)",
      op: exit(t.tripped.expired),
    },
    {
      id: "rearm",
      title: "Move someone's line",
      how: "The attacker rewrites a depositor's policy, using the exit signature.",
      why: "Changing a policy needs its own signature from the depositor.",
      expect: AUTH,
      op: call(guard, "arm", { user: t.calm.user, pool: t.pool, policy }, t.calm.order),
    },
    {
      id: "disarm",
      title: "Switch someone's guard off",
      how: "The attacker removes a depositor's policy, using the exit signature.",
      why: "Removing a policy also needs its own signature.",
      expect: AUTH,
      op: call(guard, "disarm", { user: t.calm.user, pool: t.pool }, t.calm.order),
    },
  ];
}

/** The innermost "Error(...)" the simulation reports, without the event dump. */
const errorOf = (text: string) => /Error\([A-Za-z]+, #?\w+\)/.exec(text)?.[0] ?? text.split("\n")[0].slice(0, 160);

export async function runCase(server: rpc.Server, passphrase: string, source: string, c: Case): Promise<Outcome> {
  const tx = new TransactionBuilder(new Account(c.source ?? source, "0"), { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(c.op)
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationError(sim)) return { verdict: "paid", chain: "simulation succeeded" };
  const chain = errorOf(sim.error);
  return { verdict: c.expect !== null && chain === c.expect ? "refused" : "other", chain };
}

