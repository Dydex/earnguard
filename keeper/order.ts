// An exit order is one signed Soroban authorization entry:
//
//   guard.exit(user, pool, collateral, supply)
//     └─ pool.submit(user, user, user, [WithdrawCollateral?, Withdraw?])
//
// The depositor signs it once, ahead of time. Whoever holds it can submit it,
// but the signature fixes every argument of both calls: the pool can only pay
// the user, and the guard only lets the call through when the pool's own
// numbers cross the user's thresholds.
//
// Simulation cannot produce this entry (the call reverts while the pool is
// calm), so the invocation tree is built by hand from the contracts' specs.

import { Address, authorizeInvocation, xdr, type Keypair } from "@stellar/stellar-sdk";
import type { Bound } from "../scripts/lib/net.ts";

/** Blend caps a withdrawal at the balance, so this means "everything". It is
 * i64::MAX, not i128::MAX, so b_rate math cannot overflow after bad debt. */
export const WITHDRAW_ALL = 9_223_372_036_854_775_807n;
export const REQUEST_WITHDRAW = 1;
export const REQUEST_WITHDRAW_COLLATERAL = 3;

export interface ExitOrder {
  guard: string;
  pool: string;
  user: string;
  asset: string;
  collateral: string; // i128 as decimal string
  supply: string;
  validUntilLedger: number;
  entry: string; // base64 SorobanAuthorizationEntry
}

/** Mirrors `exit_requests` in the contract: zero buckets are left out. */
export function exitRequests(asset: string, collateral: bigint, supply: bigint) {
  const r: { address: string; amount: bigint; request_type: number }[] = [];
  if (collateral > 0n) r.push({ address: asset, amount: collateral, request_type: REQUEST_WITHDRAW_COLLATERAL });
  if (supply > 0n) r.push({ address: asset, amount: supply, request_type: REQUEST_WITHDRAW });
  return r;
}

function contractFn(contract: string, fn: string, args: xdr.ScVal[]) {
  return xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(contract).toScAddress(),
      functionName: fn,
      args,
    }),
  );
}

export function exitArgs(guard: Bound, user: string, pool: string, collateral: bigint, supply: bigint) {
  return guard.spec.funcArgsToScVals("exit", { user, pool, collateral, supply });
}

/** The exact tree `exit` will execute, for signing. */
export function exitInvocation(
  guard: Bound,
  pool: Bound,
  user: string,
  asset: string,
  collateral: bigint,
  supply: bigint,
): xdr.SorobanAuthorizedInvocation {
  const submitArgs = pool.spec.funcArgsToScVals("submit", {
    from: user,
    spender: user,
    to: user,
    requests: exitRequests(asset, collateral, supply),
  });
  return new xdr.SorobanAuthorizedInvocation({
    function: contractFn(guard.id, "exit", exitArgs(guard, user, pool.id, collateral, supply)),
    subInvocations: [
      new xdr.SorobanAuthorizedInvocation({
        function: contractFn(pool.id, "submit", submitArgs),
        subInvocations: [],
      }),
    ],
  });
}

/** A Keypair, or a wallet asked to sign the authorization preimage. */
export type AuthSigner = Keypair | ((preimage: xdr.HashIdPreimage) => Promise<Uint8Array | { signature: Uint8Array; publicKey: string }>);

/**
 * Sign an exit order. `signer` is a Keypair in scripts, or a wallet callback
 * (e.g. Freighter's signAuthEntry) in the browser.
 */
export async function signExitOrder(p: {
  guard: Bound;
  pool: Bound;
  user: string;
  asset: string;
  collateral: bigint;
  supply: bigint;
  validUntilLedger: number;
  networkPassphrase: string;
  signer: AuthSigner;
}): Promise<ExitOrder> {
  const entry = await authorizeInvocation({
    signer: p.signer as Keypair,
    publicKey: p.user,
    validUntilLedgerSeq: p.validUntilLedger,
    invocation: exitInvocation(p.guard, p.pool, p.user, p.asset, p.collateral, p.supply),
    networkPassphrase: p.networkPassphrase,
  });
  return {
    guard: p.guard.id,
    pool: p.pool.id,
    user: p.user,
    asset: p.asset,
    collateral: p.collateral.toString(),
    supply: p.supply.toString(),
    validUntilLedger: p.validUntilLedger,
    entry: entry.toXDR("base64"),
  };
}

export function entryOf(o: ExitOrder): xdr.SorobanAuthorizationEntry {
  return xdr.SorobanAuthorizationEntry.fromXDR(o.entry, "base64");
}
