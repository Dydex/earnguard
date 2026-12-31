// Deploys a complete Blend v2 stack plus Earn Guard to testnet from the
// vendored wasms, mirroring blend-contract-sdk's BlendFixture::deploy.
//
// The backstop and the pool factory each need the other's address in their
// constructor, so both addresses are computed from (deployer, salt) first.

import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Address, Asset, Keypair, Operation, TransactionBuilder, BASE_FEE, xdr } from "@stellar/stellar-sdk";
import {
  TESTNET,
  bind,
  contractIdFor,
  deploy,
  fund,
  invoke,
  send,
  server,
  submit,
  upload,
  loadAccount,
  type Bound,
} from "./net.ts";

const root = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));

export const WASM = {
  pool: root("vendor/blend-v2/pool.wasm"),
  backstop: root("vendor/blend-v2/backstop.wasm"),
  poolFactory: root("vendor/blend-v2/pool_factory.wasm"),
  emitter: root("vendor/blend-v2/emitter.wasm"),
  comet: root("vendor/blend-v2/comet.wasm"),
  guard: root("artifacts/earn_guard.wasm"),
  oracle: root("artifacts/demo_oracle.wasm"),
  handover: root("artifacts/handover.wasm"),
};

export const SCALAR_7 = 10_000_000n;
export const usd = (n: number) => BigInt(Math.round(n * 1e7));

export interface Deployment {
  network: "testnet";
  deployedAt: string;
  deployer: string;
  assets: {
    usdc: string;
    blnd: string;
    xlm: string;
    usdcCode: string;
    blndCode: string;
    /** Issued $1 collateral (COLLx), only with `issuedCollateral`. */
    coll?: string;
  };
  contracts: {
    comet: string;
    emitter: string;
    backstop: string;
    poolFactory: string;
    oracle: string;
    pool: string;
    guard: string;
  };
  txs: Record<string, string>;
}

export interface Stack {
  d: Deployment;
  deployer: Keypair;
  usdcAsset: Asset;
  pool: Bound;
  guard: Bound;
  backstop: Bound;
  oracle: Bound;
}

/** Load handles for a deployment recorded earlier. */
export function attach(d: Deployment, deployer?: Keypair): Omit<Stack, "deployer"> & { deployer?: Keypair } {
  return {
    d,
    deployer,
    usdcAsset: new Asset(d.assets.usdcCode, d.deployer),
    pool: bind(d.contracts.pool, WASM.pool),
    guard: bind(d.contracts.guard, WASM.guard),
    backstop: bind(d.contracts.backstop, WASM.backstop),
    oracle: bind(d.contracts.oracle, WASM.oracle),
  };
}

export const RESERVE = {
  // Mirrors default_reserve_config(); the USDC curve matches a lending
  // market with a 95% cap like Fixed v2.1's.
  usdc: {
    index: 0,
    decimals: 7,
    c_factor: 9_500_000,
    l_factor: 9_500_000,
    util: 8_000_000,
    max_util: 9_500_000,
    r_base: 100_000,
    r_one: 500_000,
    r_two: 5_000_000,
    r_three: 15_000_000,
    reactivity: 20,
    supply_cap: 100_000_000n * SCALAR_7,
    enabled: true,
  },
  xlm: {
    index: 1,
    decimals: 7,
    c_factor: 7_500_000,
    l_factor: 7_500_000,
    util: 5_000_000,
    max_util: 9_500_000,
    r_base: 100_000,
    r_one: 500_000,
    r_two: 5_000_000,
    r_three: 15_000_000,
    reactivity: 20,
    supply_cap: 100_000_000n * SCALAR_7,
    enabled: true,
  },
};

export const PRICES = { usdc: usd(1), xlm: usd(0.25) };

export interface StackOptions {
  /** Add a deployer-issued $1 collateral asset (COLLx) so a borrower can
   * drain a large pool without friendbot-sized XLM. */
  issuedCollateral?: boolean;
  /** Changes to the USDCx reserve's config. */
  usdcReserve?: Partial<typeof RESERVE.usdc>;
}

export async function deployStack(
  log: (s: string) => void = console.log,
  opts: StackOptions = {},
): Promise<Stack> {
  const deployer = Keypair.random();
  await fund(deployer);
  const me = deployer.publicKey();
  const txs: Record<string, string> = {};

  // Demo assets issued by the deployer. Codes carry a suffix so nobody
  // mistakes them for Circle's USDC or Blend's BLND.
  const usdcAsset = new Asset("USDCx", me);
  const blndAsset = new Asset("BLNDx", me);
  const collAsset = new Asset("COLLx", me);
  for (const a of opts.issuedCollateral ? [usdcAsset, blndAsset, collAsset] : [usdcAsset, blndAsset]) {
    txs[`sac_${a.code}`] = (await sendOp(deployer, Operation.createStellarAssetContract({ asset: a }))).hash;
  }
  const usdc = usdcAsset.contractId(TESTNET.passphrase);
  const blnd = blndAsset.contractId(TESTNET.passphrase);
  const xlm = Asset.native().contractId(TESTNET.passphrase);
  const coll = opts.issuedCollateral ? collAsset.contractId(TESTNET.passphrase) : undefined;
  log(`assets   USDCx ${usdc}\n         BLNDx ${blnd}`);

  // Backstop token: an 80/20 BLND:USDC Comet pool, as on mainnet.
  const cometD = await deploy(deployer, WASM.comet, null);
  const comet = bind(cometD.id, WASM.comet);
  txs.comet_init = (
    await invoke(deployer, comet, "init", {
      controller: me,
      tokens: [blnd, usdc],
      weights: [8_000_000n, 2_000_000n],
      balances: [1_000n * SCALAR_7, 25n * SCALAR_7],
      swap_fee: 30_000n,
    })
  ).hash;
  txs.comet_join = (
    await invoke(deployer, comet, "join_pool", {
      pool_amount_out: 199_900n * SCALAR_7,
      max_amounts_in: [2_000_000n * SCALAR_7, 50_000n * SCALAR_7],
      user: me,
    })
  ).hash;
  log(`comet    ${comet.id}`);

  const backstopSalt = randomBytes(32);
  const factorySalt = randomBytes(32);
  const backstopId = contractIdFor(me, backstopSalt);
  const factoryId = contractIdFor(me, factorySalt);

  const emitterD = await deploy(deployer, WASM.emitter, null);
  const emitter = bind(emitterD.id, WASM.emitter);
  txs.blnd_admin = (
    await sendOp(
      deployer,
      Operation.invokeContractFunction({
        contract: blnd,
        function: "set_admin",
        args: [Address.fromString(emitter.id).toScVal()],
      }),
    )
  ).hash;
  txs.emitter_init = (
    await invoke(deployer, emitter, "initialize", {
      blnd_token: blnd,
      backstop: backstopId,
      backstop_token: comet.id,
    })
  ).hash;
  log(`emitter  ${emitter.id}`);

  const backstopD = await deploy(
    deployer,
    WASM.backstop,
    {
      backstop_token: comet.id,
      emitter: emitter.id,
      blnd_token: blnd,
      usdc_token: usdc,
      pool_factory: factoryId,
      drop_list: [],
    },
    backstopSalt,
  );
  if (backstopD.id !== backstopId) throw new Error("backstop address mismatch");
  txs.backstop = backstopD.hash;
  log(`backstop ${backstopId}`);

  const poolHash = await upload(deployer, WASM.pool);
  const factoryD = await deploy(
    deployer,
    WASM.poolFactory,
    { pool_init_meta: { backstop: backstopId, blnd_id: blnd, pool_hash: Buffer.from(poolHash, "hex") } },
    factorySalt,
  );
  if (factoryD.id !== factoryId) throw new Error("factory address mismatch");
  txs.pool_factory = factoryD.hash;
  const factory = bind(factoryId, WASM.poolFactory);
  log(`factory  ${factoryId}`);

  const oracleD = await deploy(deployer, WASM.oracle, { admin: me });
  const oracle = bind(oracleD.id, WASM.oracle);
  txs.oracle_prices = (
    await invoke(deployer, oracle, "set_prices", {
      assets: coll ? [usdc, xlm, coll] : [usdc, xlm],
      prices: coll ? [PRICES.usdc, PRICES.xlm, usd(1)] : [PRICES.usdc, PRICES.xlm],
    })
  ).hash;
  log(`oracle   ${oracle.id} (demo feed: USDCx $1.00, XLM $0.25)`);

  const reserves: [string, object][] = [
    [usdc, { ...RESERVE.usdc, ...opts.usdcReserve }],
    [xlm, RESERVE.xlm],
  ];
  if (coll) reserves.push([coll, { ...RESERVE.xlm, index: 2 }]);
  const backstop = bind(backstopId, WASM.backstop);
  const created = await createPool(deployer, { factory, backstop, oracle: oracle.id, name: "EarnGuardDemo", reserves });
  const { pool } = created;
  Object.assign(txs, created.txs);
  log(`pool     ${pool.id}`);

  // The guard is bound to this deployment's backstop and factory forever.
  const guardD = await deploy(deployer, WASM.guard, { backstop: backstopId, pool_factory: factoryId });
  txs.guard_deploy = guardD.hash;
  const guard = bind(guardD.id, WASM.guard);
  log(`guard    ${guard.id}`);

  const d: Deployment = {
    network: "testnet",
    deployedAt: new Date().toISOString(),
    deployer: me,
    assets: { usdc, blnd, xlm, usdcCode: usdcAsset.code, blndCode: blndAsset.code, ...(coll ? { coll } : {}) },
    contracts: {
      comet: comet.id,
      emitter: emitter.id,
      backstop: backstopId,
      poolFactory: factoryId,
      oracle: oracle.id,
      pool: pool.id,
      guard: guard.id,
    },
    txs,
  };
  return { d, deployer, usdcAsset, pool, guard, backstop, oracle };
}

/** Deploy a pool from a Blend pool factory, back it, and switch it on. The
 * deployer must hold 50,000 backstop tokens. */
export async function createPool(
  deployer: Keypair,
  p: { factory: Bound; backstop: Bound; oracle: string; name: string; reserves: [string, object][] },
): Promise<{ pool: Bound; txs: Record<string, string> }> {
  const me = deployer.publicKey();
  const txs: Record<string, string> = {};
  const made = await invoke<string>(deployer, p.factory, "deploy", {
    admin: me,
    name: p.name,
    salt: randomBytes(32),
    oracle: p.oracle,
    backstop_take_rate: 1_000_000,
    max_positions: 4,
    min_collateral: 1n * SCALAR_7,
  });
  txs.pool_deploy = made.hash;
  const pool = bind(made.value, WASM.pool);
  for (const [asset, metadata] of p.reserves) {
    await invoke(deployer, pool, "queue_set_reserve", { asset, metadata });
    await invoke(deployer, pool, "set_reserve", { asset });
  }
  txs.backstop_deposit = (
    await invoke(deployer, p.backstop, "deposit", { from: me, pool_address: pool.id, amount: 50_000n * SCALAR_7 })
  ).hash;
  await invoke(deployer, pool, "set_status", { pool_status: 3 });
  txs.pool_activate = (await invoke(deployer, pool, "update_status")).hash;
  return { pool, txs };
}

const sendOp = (source: Keypair, op: xdr.Operation) => send(source, op);

/**
 * Create demo accounts in one classic transaction: each gets XLM, a USDCx
 * trustline and `usdcx` USDCx from the issuer.
 */
export async function createUsers(
  stack: Pick<Stack, "deployer" | "usdcAsset">,
  users: { kp: Keypair; xlm: string | null; usdcx: string; extra?: { asset: Asset; amount: string }[] }[],
): Promise<string> {
  const account = await loadAccount(stack.deployer.publicKey());
  const b = new TransactionBuilder(account, {
    fee: (Number(BASE_FEE) * 10).toString(),
    networkPassphrase: TESTNET.passphrase,
  });
  for (const u of users) {
    if (u.xlm !== null) {
      b.addOperation(Operation.createAccount({ destination: u.kp.publicKey(), startingBalance: u.xlm }));
    }
    b.addOperation(Operation.changeTrust({ asset: stack.usdcAsset, source: u.kp.publicKey() }));
    if (u.usdcx !== "0") {
      b.addOperation(
        Operation.payment({ destination: u.kp.publicKey(), asset: stack.usdcAsset, amount: u.usdcx }),
      );
    }
    for (const x of u.extra ?? []) {
      b.addOperation(Operation.changeTrust({ asset: x.asset, source: u.kp.publicKey() }));
      b.addOperation(Operation.payment({ destination: u.kp.publicKey(), asset: x.asset, amount: x.amount }));
    }
  }
  const t = b.setTimeout(120).build();
  t.sign(stack.deployer, ...users.map((u) => u.kp));
  return (await submit(t)).hash;
}
