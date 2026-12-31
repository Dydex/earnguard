// Browser-side chain access: wallets (Freighter or a burner key) and
// simulate-sign-send for Soroban calls. Everything the user authorizes is
// built and signed here; the playground server never sees a user key.

import {
  Asset,
  BASE_FEE,
  Keypair,
  Operation,
  TransactionBuilder,
  contract,
  hash,
  rpc,
  scValToNative,
  xdr,
  Address,
  type Transaction,
} from "@stellar/stellar-sdk";
import { withHeadroom } from "../../keeper/headroom.ts";
import { retryDropped } from "../../keeper/retry.ts";

export interface Config {
  rpcUrl: string;
  passphrase: string;
  explorer: string;
  issuer: string;
  usdcCode: string;
  keeper: string;
  contracts: { guard: string; pool: string; backstop: string; poolFactory: string };
  assets: { usdc: string };
  /** The empty pool behind "Be the buyer". */
  market?: { pool: string; handover: string; asset: string; maxFeeBps: number };
}

export interface Wallet {
  kind: "freighter" | "burner";
  address: string;
  signTx(xdrB64: string): Promise<string>;
  /** Sign an authorization preimage (base64 XDR); returns the raw signature. */
  signAuth(preimageB64: string): Promise<Uint8Array>;
}

const b64 = {
  to: (u: Uint8Array) => btoa(String.fromCharCode(...u)),
  from: (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

export function burnerWallet(passphrase: string): Wallet {
  let secret = localStorage.getItem("earnguard.burner");
  if (!secret) {
    secret = Keypair.random().secret();
    localStorage.setItem("earnguard.burner", secret);
  }
  const kp = Keypair.fromSecret(secret);
  return {
    kind: "burner",
    address: kp.publicKey(),
    async signTx(x) {
      const tx = TransactionBuilder.fromXDR(x, passphrase) as Transaction;
      tx.sign(kp);
      return tx.toXDR();
    },
    async signAuth(preimageB64) {
      return kp.sign(hash(b64.from(preimageB64)));
    },
  };
}

/** True if Freighter is installed and has already allowed this site, so a
 * returning visitor can be reconnected without a popup. */
export async function freighterAllowed(): Promise<boolean> {
  try {
    const freighter = await import("@stellar/freighter-api");
    return (await freighter.isConnected()).isConnected && (await freighter.isAllowed()).isAllowed;
  } catch {
    return false;
  }
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Varial is the wallet formerly called Freighter; it still answers
 * freighter-api. */
export async function freighterWallet(passphrase: string): Promise<Wallet> {
  const freighter = await import("@stellar/freighter-api");
  // isConnected reports "not connected" when the extension takes over 2 s to
  // answer, and also when it was updated under an open page. So one "no" is
  // not trusted: ask for access straight away, keep checking for a sign of
  // the wallet meanwhile, and once there is one give the person time to
  // unlock and approve.
  const looked = (async () => {
    for (let i = 0; i < 4; i++) {
      if ((await freighter.isConnected()).isConnected) return pause(120_000).then(() => "silent" as const);
      await pause(500);
    }
    return "absent" as const;
  })();
  const asked = (async () => {
    const a = await freighter.requestAccess();
    return a.address || a.error ? a : looked; // an orphaned extension answers with neither
  })();
  const access = await Promise.race([asked, looked]);
  if (access === "silent") throw new Error("Varial did not get an approval. Open it, unlock it, then connect again.");
  if (access === "absent") {
    throw new Error(
      "Varial did not answer on this page. If it is installed, unlock it, allow it on this site and reload the page. If not, get it at varialwallet.com, or use a burner key.",
    );
  }
  if (access.error) throw new Error(String(access.error.message ?? access.error));
  const net = await freighter.getNetworkDetails();
  if (net.networkPassphrase !== passphrase) {
    throw new Error("Switch Varial to Testnet, then connect again.");
  }
  const address = access.address;
  return {
    kind: "freighter",
    address,
    async signTx(x) {
      const r = await freighter.signTransaction(x, { networkPassphrase: passphrase, address });
      if (r.error) throw new Error(String(r.error.message ?? r.error));
      return r.signedTxXdr;
    },
    async signAuth(preimageB64) {
      const r = await freighter.signAuthEntry(preimageB64, { networkPassphrase: passphrase, address });
      if (r.error || !r.signedAuthEntry) throw new Error(String(r.error?.message ?? "signature refused"));
      return b64.from(r.signedAuthEntry);
    },
  };
}

export class Chain {
  server: rpc.Server;
  cfg: Config;
  specs = new Map<string, contract.Spec>();

  base: string;

  /** `base` is the playground server's origin; empty in the browser. */
  constructor(cfg: Config, base = "") {
    this.cfg = cfg;
    this.base = base;
    this.server = new rpc.Server(cfg.rpcUrl);
    retryDropped(this.server, 4); // one dropped request must not stop Autopilot
  }

  async spec(name: "guard" | "pool" | "handover"): Promise<contract.Spec> {
    let s = this.specs.get(name);
    if (!s) {
      const bytes = new Uint8Array(await (await fetch(`${this.base}/wasm/${name}.wasm`)).arrayBuffer());
      s = contract.Spec.fromWasm(bytes);
      this.specs.set(name, s);
    }
    return s;
  }

  async exists(address: string): Promise<boolean> {
    try {
      await this.server.getAccount(address);
      return true;
    } catch {
      return false;
    }
  }

  private async finish(w: Wallet, tx: Transaction) {
    const signed = TransactionBuilder.fromXDR(await w.signTx(tx.toXDR()), this.cfg.passphrase) as Transaction;
    const sent = await this.server.sendTransaction(signed);
    if (sent.status === "ERROR") throw new Error(`rejected: ${JSON.stringify(sent.errorResult)}`);
    const done = await this.server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: () => 1000 });
    if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`transaction ${done.status} ${sent.hash}: ${resultCode(done)}`);
    }
    return { hash: sent.hash, returnValue: done.returnValue };
  }

  /** Simulate, sign, send. If the transaction fails on chain after a clean
   * simulation (the ledger moved in between), simulate and send once more. */
  async invoke(w: Wallet, contractId: string, spec: contract.Spec, method: string, args: Record<string, unknown>) {
    try {
      return await this.invokeOnce(w, contractId, spec, method, args);
    } catch (e) {
      if (!String((e as Error).message).startsWith("transaction FAILED")) throw e;
      return this.invokeOnce(w, contractId, spec, method, args);
    }
  }

  private async invokeOnce(w: Wallet, contractId: string, spec: contract.Spec, method: string, args: Record<string, unknown>) {
    const account = await this.server.getAccount(w.address);
    let tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.cfg.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: contractId, function: method, args: spec.funcArgsToScVals(method, args) }))
      .setTimeout(120)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(explain(sim.error));
    tx = rpc.assembleTransaction(tx, withHeadroom(sim)).build();
    return this.finish(w, tx);
  }

  async trust(w: Wallet) {
    const account = await this.server.getAccount(w.address);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.cfg.passphrase })
      .addOperation(Operation.changeTrust({ asset: new Asset(this.cfg.usdcCode, this.cfg.issuer) }))
      .setTimeout(120)
      .build();
    return this.finish(w, tx);
  }

  async view<T>(contractId: string, spec: contract.Spec, method: string, args: Record<string, unknown>, source: string): Promise<T> {
    const account = await this.server.getAccount(source);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.cfg.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: contractId, function: method, args: spec.funcArgsToScVals(method, args) }))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(explain(sim.error));
    return spec.funcResToNative(method, sim.result!.retval) as T;
  }

  async hasTrustline(token: string, who: string): Promise<boolean> {
    const account = await this.server.getAccount(who);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.cfg.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: token, function: "balance", args: [Address.fromString(who).toScVal()] }))
      .setTimeout(30)
      .build();
    return !rpc.Api.isSimulationError(await this.server.simulateTransaction(tx));
  }

  async balance(token: string, who: string): Promise<bigint> {
    const account = await this.server.getAccount(who);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.cfg.passphrase })
      .addOperation(Operation.invokeContractFunction({ contract: token, function: "balance", args: [Address.fromString(who).toScVal()] }))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return 0n;
    return scValToNative(sim.result!.retval as xdr.ScVal) as bigint;
  }
}

/** The innermost result code of a failed transaction, e.g.
 * "invokeHostFunctionResourceLimitExceeded". */
export function resultCode(done: unknown): string {
  const r: any = (done as any)?.resultXdr;
  try {
    const inner = r?.result?.results?.[0]?.tr ?? r?.result?.results?.[0];
    return JSON.stringify(inner ?? r?.result ?? r, (_k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 300);
  } catch {
    return "unknown";
  }
}

export function explain(err: string): string {
  const m = /Error\(Contract, #(\d+)\)/.exec(err);
  const codes: Record<number, string> = {
    1: "No policy armed for this pool.",
    2: "The pool is calm: your thresholds are not crossed.",
    3: "Thresholds must be between 0 and 100%.",
    5: "That pool is not part of this Blend deployment.",
    1207: "Blend refused: not enough free liquidity (InvalidUtilRate, 1207).",
    1217: "Blend refused: nothing to withdraw in that bucket (1217).",
  };
  if (m && codes[Number(m[1])]) return codes[Number(m[1])];
  if (err.includes("trustline")) return "Add the USDCx trustline first.";
  return err.split("\n")[0].slice(0, 200);
}

export { b64 };
