// Thin Soroban RPC helpers for the deploy script, the demo and the keeper.
// Arguments are encoded from each contract's own wasm spec, so call sites pass
// plain JS objects and never hand-build ScVals.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import {
  Address,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  contract,
  hash,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { withHeadroom } from "../../keeper/headroom.ts";

// Node gives each address family 250 ms before trying the next; slow links
// then fail to reach the RPC at all while curl succeeds.
setDefaultAutoSelectFamilyAttemptTimeout(3000);

export const TESTNET = {
  rpcUrl: process.env.RPC_URL ?? "https://soroban-testnet.stellar.org",
  passphrase: Networks.TESTNET,
  friendbot: "https://friendbot.stellar.org",
  explorer: "https://stellar.expert/explorer/testnet",
};

export const server = new rpc.Server(TESTNET.rpcUrl);

/** One line about anything thrown. The RPC client throws its server's error
 * as a plain `{ code, message }` object, not an Error. */
export function errorText(e: unknown): string {
  const m = (e as { message?: unknown } | null)?.message;
  return (typeof m === "string" ? m : typeof e === "string" ? e : (JSON.stringify(e) ?? String(e))).split("\n")[0];
}

const DROPPED = /fetch failed|socket|network|timeout|timed out|ECONN|EAI_AGAIN|ENOTFOUND|status code (429|5\d\d)|-32603|queue full|retry later/i;

/**
 * Ask again when the public RPC drops a request, is too busy ("preflight queue
 * full; retry later"), or answers with an internal
 * error (-32603). All of these are safe to repeat: the same signed
 * transaction can only land once.
 */
export function retryDropped(tries: number, s: rpc.Server = server): void {
  for (const name of ["_getTransaction", "getTransaction", "sendTransaction", "simulateTransaction", "getLatestLedger", "getLedgerEntries", "_getLedgerEntries"]) {
    const raw = (s as any)[name];
    if (typeof raw !== "function") continue;
    (s as any)[name] = async (...a: unknown[]) => {
      for (let i = 1; ; i++) {
        try {
          return await raw.apply(s, a);
        } catch (e: any) {
          if (i >= tries || !DROPPED.test(`${e?.code} ${errorText(e)}`)) throw e;
          await new Promise((r) => setTimeout(r, 1_000 * i));
        }
      }
    };
  }
}

// ---------------------------------------------------------------- specs

const specCache = new Map<string, contract.Spec>();

/** Load a contract spec from a wasm file on disk. */
export function specOf(wasmPath: string): contract.Spec {
  let s = specCache.get(wasmPath);
  if (!s) {
    s = contract.Spec.fromWasm(readFileSync(wasmPath));
    specCache.set(wasmPath, s);
  }
  return s;
}

/** A contract on chain plus the spec used to talk to it. */
export interface Bound {
  id: string;
  spec: contract.Spec;
}

export function bind(id: string, wasmPath: string): Bound {
  return { id, spec: specOf(wasmPath) };
}

// ---------------------------------------------------------------- accounts

/** Fund a testnet account through friendbot. Friendbot can take 5-10 s and
 * occasionally drops connections, so try a few times. */
/**
 * Load an account that is known to exist. The public testnet RPC sits behind
 * a load balancer and a lagging node now and then answers "Account not found"
 * or drops the connection, so retry a few times before giving up.
 */
export async function loadAccount(id: string) {
  for (let i = 0; ; i++) {
    try {
      return await server.getAccount(id);
    } catch (e) {
      if (i >= 3 || !/Account not found|fetch failed|ECONNRESET|ETIMEDOUT/i.test(String((e as Error)?.message ?? e))) throw e;
      await new Promise((r) => setTimeout(r, 500 * (i + 1)));
    }
  }
}

export async function fund(who: Keypair | string): Promise<void> {
  const addr = typeof who === "string" ? who : who.publicKey();
  let last: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const r = await fetch(`${TESTNET.friendbot}/?addr=${addr}`, { signal: AbortSignal.timeout(30_000) });
      // 400 means the account already exists, which is what we wanted.
      if (r.ok || r.status === 400) return;
      last = new Error(`friendbot ${r.status}: ${(await r.text()).slice(0, 200)}`);
    } catch (e) {
      last = e;
    }
    await new Promise((res) => setTimeout(res, Math.min(30_000, 2000 * 2 ** attempt)));
  }
  throw last;
}

// ---------------------------------------------------------------- sending

export interface Sent {
  hash: string;
  ledger: number;
  /** Fee actually charged, in stroops (after the resource-fee refund). */
  feeCharged: bigint;
  returnValue?: xdr.ScVal;
}

export class TxFailed extends Error {
  detail: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.detail = detail;
  }
}

/**
 * Build, simulate, sign and submit one transaction. `auth` lets a caller
 * attach pre-signed authorization entries (the keeper does); otherwise the
 * simulation's entries are used, which for these scripts are always
 * source-account credentials.
 */
export async function send(
  source: Keypair,
  op: xdr.Operation,
  opts: { extraSigners?: Keypair[] } = {},
): Promise<Sent> {
  const account = await loadAccount(source.publicKey());
  let tx: Transaction = new TransactionBuilder(account, {
    fee: (Number(BASE_FEE) * 100).toString(),
    networkPassphrase: TESTNET.passphrase,
  })
    .addOperation(op)
    .setTimeout(120)
    .build();

  const isSoroban = ["invokeHostFunction", "extendFootprintTtl", "restoreFootprint"].includes(
    (op as any).body.type,
  );
  if (isSoroban) {
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new TxFailed(`simulation failed: ${sim.error}`, sim);
    }
    tx = rpc.assembleTransaction(tx, withHeadroom(sim)).build();
  }
  tx.sign(source, ...(opts.extraSigners ?? []));
  return submit(tx);
}

/**
 * Build, simulate and sign a Soroban call now, to submit later. The footprint
 * and resources come from the state at signing time, so the transaction can
 * still reach the chain after that state has changed, and fail there.
 */
export async function prepare(source: Keypair, op: xdr.Operation, validForSeconds = 300): Promise<Transaction> {
  const account = await loadAccount(source.publicKey());
  let tx: Transaction = new TransactionBuilder(account, {
    fee: (Number(BASE_FEE) * 100).toString(),
    networkPassphrase: TESTNET.passphrase,
  })
    .addOperation(op)
    .setTimeout(validForSeconds)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new TxFailed(`simulation failed: ${sim.error}`, sim);
  tx = rpc.assembleTransaction(tx, withHeadroom(sim)).build();
  tx.sign(source);
  return tx;
}

/** Submit a signed transaction and report how the chain recorded it. */
export async function submitRecorded(
  tx: Transaction,
): Promise<{ hash: string; ledger?: number; successful: boolean; contractError?: number }> {
  const res = await server.sendTransaction(tx);
  if (res.status === "ERROR") throw new TxFailed(`send failed: ${JSON.stringify(res.errorResult)}`, res);
  const done = await server.pollTransaction(res.hash, { attempts: 60, sleepStrategy: () => 1000 });
  const successful = done.status === rpc.Api.GetTransactionStatus.SUCCESS;
  // A failed contract call leaves an "error" diagnostic event such as
  // Error(Contract, #1207). Search the decoded events for the code.
  let contractError: number | undefined;
  const text = JSON.stringify((done as any).diagnosticEventsXdr ?? [], (_k, v) =>
    typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? undefined : v,
  );
  const m = text.match(/"contractCode"\s*:\s*(\d+)|"contract"\s*:\s*(\d+)/);
  if (m) contractError = Number(m[1] ?? m[2]);
  return { hash: res.hash, ledger: (done as any).ledger, successful, contractError };
}

export async function submit(tx: Transaction): Promise<Sent> {
  const res = await server.sendTransaction(tx);
  if (res.status === "ERROR") {
    throw new TxFailed(`send failed: ${JSON.stringify(res.errorResult)}`, res);
  }
  const done = await server.pollTransaction(res.hash, {
    attempts: 60,
    sleepStrategy: () => 1000,
  });
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new TxFailed(`tx ${res.hash} ${done.status}`, done);
  }
  return {
    hash: res.hash,
    ledger: done.ledger,
    feeCharged: BigInt((done.resultXdr as any).feeCharged ?? 0),
    returnValue: done.returnValue,
  };
}

// ---------------------------------------------------------------- contracts

export async function upload(source: Keypair, wasmPath: string): Promise<string> {
  const wasm = readFileSync(wasmPath);
  const wasmHash = Buffer.from(hash(wasm)).toString("hex");
  // Re-uploading an existing blob is harmless but costs fees; skip it.
  const existing = await server
    .getLedgerEntries(
      xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, "hex") })),
    )
    .catch(() => null);
  if (!existing?.entries.length) {
    await send(source, Operation.uploadContractWasm({ wasm }));
  }
  return wasmHash;
}

/** The address a deployer + salt pair will produce, before deploying. */
export function contractIdFor(deployer: string, salt: Buffer): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: Buffer.from(hash(Buffer.from(TESTNET.passphrase))),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(Buffer.from(hash(Buffer.from(preimage.toXDR()))));
}

export async function deploy(
  source: Keypair,
  wasmPath: string,
  args: Record<string, unknown> | null,
  salt: Buffer = randomBytes(32),
): Promise<{ id: string; hash: string }> {
  const wasmHash = await upload(source, wasmPath);
  const spec = specOf(wasmPath);
  const constructorArgs = args ? spec.funcArgsToScVals("__constructor", args) : [];
  const sent = await send(
    source,
    Operation.createCustomContract({
      address: Address.fromString(source.publicKey()),
      wasmHash: Buffer.from(wasmHash, "hex"),
      salt,
      constructorArgs,
    }),
  );
  return { id: contractIdFor(source.publicKey(), salt), hash: sent.hash };
}

export function call(c: Bound, method: string, args: Record<string, unknown> = {}): xdr.Operation {
  return Operation.invokeContractFunction({
    contract: c.id,
    function: method,
    args: c.spec.funcArgsToScVals(method, args),
  });
}

/** Invoke and wait; returns the decoded return value and the tx hash. */
export async function invoke<T = unknown>(
  source: Keypair,
  c: Bound,
  method: string,
  args: Record<string, unknown> = {},
): Promise<{ value: T; hash: string; feeCharged: bigint }> {
  const sent = await send(source, call(c, method, args));
  const value = sent.returnValue
    ? (c.spec.funcResToNative(method, sent.returnValue) as T)
    : (undefined as T);
  return { value, hash: sent.hash, feeCharged: sent.feeCharged };
}

/** Read-only call through simulation. Any funded account works as source. */
export async function read<T = unknown>(
  c: Bound,
  method: string,
  args: Record<string, unknown> = {},
  sourceAccount: string,
): Promise<T> {
  const account = await loadAccount(sourceAccount);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: TESTNET.passphrase,
  })
    .addOperation(call(c, method, args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new TxFailed(`read ${method} failed: ${sim.error}`, sim);
  }
  return c.spec.funcResToNative(method, sim.result!.retval) as T;
}

/** Token balance through the SAC, without a spec file. */
export async function balance(token: string, who: string, sourceAccount: string): Promise<bigint> {
  const account = await loadAccount(sourceAccount);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: TESTNET.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: token,
        function: "balance",
        args: [Address.fromString(who).toScVal()],
      }),
    )
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new TxFailed(sim.error, sim);
  return scValToNative(sim.result!.retval) as bigint;
}

/** The network's maximum entry TTL, which bounds how far ahead a signed
 * authorization entry may expire. */
export async function maxEntryTtl(): Promise<number> {
  const key = xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.configSettingStateArchival,
    }),
  );
  const res = await server.getLedgerEntries(key);
  // stellar-sdk 17 decodes XDR into plain fields.
  return (res.entries[0].val as any).configSetting.stateArchivalSettings.maxEntryTtl;
}

export const tx = (h: string) => `${TESTNET.explorer}/tx/${h}`;
