// Room between the simulated and the real cost of a transaction.
//
// A simulation returns the exact cost at that moment. The pool accrues
// interest every ledger and other people use it, so the real run can cost a
// little more. Without room it then fails: on 2026-12-31 a tester's `arm` was
// refused for being 17 instructions over a limit of 2,184,471, and their
// wallet asked them to approve the same step again.

import type { rpc } from "@stellar/stellar-sdk";

/** Raise a simulation's limits by 15%, and the fee ceiling to match. */
export function withHeadroom(sim: rpc.Api.SimulateTransactionSuccessResponse): rpc.Api.SimulateTransactionSuccessResponse {
  const { resources: r, resourceFee } = sim.transactionData.build();
  const more = (n: number) => Math.ceil(n * 1.15);
  sim.transactionData.setResources(more(r.instructions), more(r.diskReadBytes), more(r.writeBytes));
  sim.transactionData.setResourceFee((BigInt(resourceFee) * 115n) / 100n);
  return sim;
}
