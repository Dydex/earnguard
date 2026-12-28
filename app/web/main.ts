import { Chain, burnerWallet, explain, freighterWallet, type Config, type Wallet } from "./chain.ts";
import { WITHDRAW_ALL, signExitOrder } from "../../keeper/order.ts";

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const usd = (stroops: bigint | string | number, digits = 2) =>
  (Number(stroops) / 1e7).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const api = async (path: string, body?: unknown) => {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j;
};

function gauge(el: HTMLElement, utilBps: number, capBps: number, thresholdBps?: number, label = "your exit") {
  const tripped = thresholdBps !== undefined && utilBps >= thresholdBps;
  el.innerHTML = `
    <div class="bar"><div class="fill ${tripped ? "hot" : ""}" style="width:${Math.min(100, utilBps / 100)}%"></div>
      <div class="mark cap" style="left:${capBps / 100}%" title="borrow cap"><span>cap ${capBps / 100}%</span></div>
      ${thresholdBps !== undefined ? `<div class="mark you" style="left:${thresholdBps / 100}%"><span>${label} ${thresholdBps / 100}%</span></div>` : ""}
    </div>
    <div class="gauge-label">utilization <b>${pct(utilBps)}</b></div>`;
}

function stats(el: HTMLElement, rows: [string, string][]) {
  el.innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
}

// ---------------------------------------------------------------- keeper
//
// The signed exit order stays in this browser. While the page is open it
// posts the order to /api/keeper every few seconds; the server's keeper
// account submits the exit if the guard says the pool has tripped. Closing
// the tab stops this; `npm run keeper` runs the same loop headless.

interface LogLine {
  at: string;
  text: string;
  hash?: string;
}
const orderKey = (user: string) => `earnguard.order.${user}.${cfg.contracts.guard}`;
const logKey = (user: string) => `earnguard.log.${user}.${cfg.contracts.guard}`;
const loadOrder = (user: string) => {
  const s = localStorage.getItem(orderKey(user));
  return s && s.startsWith("{") ? JSON.parse(s) : null;
};
const loadLog = (user: string): LogLine[] => JSON.parse(localStorage.getItem(logKey(user)) ?? "[]");
function note(user: string, text: string, hash?: string) {
  const log = loadLog(user);
  if (log.at(-1)?.text === text && !hash) return;
  log.push({ at: new Date().toISOString(), text, hash });
  localStorage.setItem(logKey(user), JSON.stringify(log.slice(-30)));
}

let keeping = false;
async function keeperTick() {
  if (!wallet || keeping) return;
  const user = wallet.address;
  const order = loadOrder(user);
  if (!order) return;
  keeping = true;
  try {
    const r = await api("/api/keeper", { order });
    note(user, r.text, r.hash);
    if (r.done) localStorage.removeItem(orderKey(user));
  } catch (e) {
    note(user, `keeper error: ${(e as Error).message}`);
  } finally {
    keeping = false;
  }
}

function setStatus(text: string, kind: "info" | "error" | "ok" = "info") {
  const el = $("#status");
  el.textContent = text;
  el.className = `status ${kind}`;
}

// ---------------------------------------------------------------- mainnet

async function loadMainnet() {
  try {
    const s = await api("/api/mainnet");
    gauge($("#mn-gauge"), s.utilBps, s.maxUtilBps, 9000, "example guard");
    const free = BigInt(s.supplied) - BigInt(s.borrowed);
    stats($("#mn-stats"), [
      ["USDC supplied", `$${usd(s.supplied, 0)}`],
      ["borrowed", `$${usd(s.borrowed, 0)}`],
      ["free to withdraw", `$${usd(free, 0)}`],
      ["backstop queued", pct(s.q4wBps)],
      ["status", s.status <= 1 ? "active" : s.status < 6 ? "on ice / frozen" : "setup"],
      ["ledger", String(s.ledger)],
    ]);
    $("#mn-note").textContent =
      `Borrowers cannot push utilization past the ${s.maxUtilBps / 100}% cap; above it, only lenders leaving raise it. ` +
      `A guard at 90% fires on that first sign of a run, while $${usd(free, 0)} is still there to take.`;
  } catch (e) {
    $("#mn-note").textContent = `Mainnet read failed: ${(e as Error).message}`;
  }
}

// ---------------------------------------------------------------- testnet

const cfg = (await api("/api/config")) as Config;
const chain = new Chain(cfg);
const [guardSpec, poolSpec] = await Promise.all([chain.spec("guard"), chain.spec("pool")]);
const guard = { id: cfg.contracts.guard, spec: guardSpec };
const pool = { id: cfg.contracts.pool, spec: poolSpec };
let wallet: Wallet | null = null;
let armedThreshold: number | undefined;

/** The USDCx contract refuses a balance query without a trustline. */
async function trusts(address: string) {
  return chain.hasTrustline(cfg.assets.usdc, address);
}

/** Blend positions map reserve index -> amount; the SDK decodes a Soroban
 * Map as [key, value] pairs. USDCx is reserve 0. */
// Blend positions are in b-tokens; the pool's bRate (12 decimals) converts them.
let bRate = 1_000_000_000_000n;

function collateralOf(positions: any): bigint {
  const c = positions?.collateral;
  if (!c) return 0n;
  const pairs: [number, bigint][] = c instanceof Map ? [...c.entries()] : Array.isArray(c) ? c : Object.entries(c);
  const hit = pairs.find(([k]) => Number(k) === 0);
  return hit ? BigInt(hit[1]) : 0n;
}

interface Me {
  exists: boolean;
  trusts: boolean;
  usdc: bigint;
  collateral: bigint;
  policy: any;
  orderSent: boolean;
}

async function me(): Promise<Me | null> {
  if (!wallet) return null;
  const exists = await chain.exists(wallet.address);
  if (!exists) return { exists, trusts: false, usdc: 0n, collateral: 0n, policy: null, orderSent: false };
  const [t, usdc, positions, policy] = await Promise.all([
    trusts(wallet.address),
    chain.balance(cfg.assets.usdc, wallet.address),
    chain.view<any>(pool.id, poolSpec, "get_positions", { address: wallet.address }, wallet.address).catch(() => null),
    chain.view<any>(guard.id, guardSpec, "policy", { user: wallet.address, pool: pool.id }, wallet.address).catch(() => null),
  ]);
  const orderSent = !!loadOrder(wallet.address) && !!policy;
  return { exists, trusts: t, usdc, collateral: collateralOf(positions), policy: policy ?? null, orderSent };
}

function stepButton(name: string) {
  return $(`[data-step="${name}"] button`) as HTMLButtonElement;
}

function markSteps(m: Me | null) {
  const done = {
    fund: !!m?.exists && !!m?.trusts,
    faucet: !!m && (m.usdc > 0n || m.collateral > 0n),
    deposit: !!m && m.collateral > 0n,
    arm: !!m?.policy,
    sign: !!m?.orderSent,
  };
  const order = ["fund", "faucet", "deposit", "arm", "sign"] as const;
  let firstOpen = true;
  for (const s of order) {
    const li = $(`[data-step="${s}"]`);
    li.classList.toggle("done", done[s]);
    const btn = stepButton(s);
    const enabled = !!wallet && !done[s] && firstOpen;
    btn.disabled = !enabled;
    if (!done[s]) firstOpen = false;
  }
  // Re-arming is allowed after an exit order fires.
  if (m && m.collateral > 0n && !m.policy) stepButton("arm").disabled = !(done.fund && done.deposit);
}

async function refresh() {
  try {
    const p = await api("/api/pool");
    bRate = BigInt(p.bRate ?? 1_000_000_000_000n);
    gauge($("#tn-gauge"), p.utilBps, p.maxUtilBps, armedThreshold);
    stats($("#tn-stats"), [
      ["supplied", `${usd(p.supplied)} USDCx`],
      ["borrowed", `${usd(p.borrowed)} USDCx`],
      ["free", `${usd(BigInt(p.supplied) - BigInt(p.borrowed))} USDCx`],
    ]);
    await keeperTick();
    const mine = wallet ? loadLog(wallet.address) : [];
    $("#keeper-log").innerHTML =
      mine
        .slice(-8)
        .reverse()
        .map(
          (l: any) =>
            `<li><time>${new Date(l.at).toLocaleTimeString()}</time> ${l.text}${l.hash ? ` <a href="${cfg.explorer}/tx/${l.hash}" target="_blank">tx</a>` : ""}</li>`,
        )
        .join("") || `<li class="muted">no orders yet</li>`;
    const m = await me();
    if (m && wallet) {
      armedThreshold = m.policy ? Number(m.policy.max_util_bps) : undefined;
      stats($("#me-stats"), [
        ["wallet", `<a href="${cfg.explorer}/account/${wallet.address}" target="_blank">${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)}</a> (${wallet.kind})`],
        ["USDCx in wallet", usd(m.usdc)],
        ["USDCx in pool", usd((m.collateral * bRate) / 1_000_000_000_000n)],
        ["guard", m.policy ? `armed at ${m.policy.max_util_bps / 100}%${m.orderSent ? ", order with keeper" : ", order not signed"}` : "not armed"],
      ]);
    }
    markSteps(m);
  } catch (e) {
    setStatus((e as Error).message, "error");
  }
}

async function run(label: string, f: () => Promise<string | void>) {
  setStatus(`${label}…`);
  document.querySelectorAll<HTMLButtonElement>("button").forEach((b) => (b.dataset.busy = "1"));
  try {
    const hash = await f();
    setStatus(hash ? `${label}: done. ` : `${label}: done.`, "ok");
    if (hash) {
      const a = document.createElement("a");
      a.href = `${cfg.explorer}/tx/${hash}`;
      a.target = "_blank";
      a.textContent = "View transaction";
      $("#status").append(a);
    }
  } catch (e) {
    setStatus(`${label} failed: ${explain((e as Error).message)}`, "error");
  } finally {
    document.querySelectorAll<HTMLButtonElement>("button").forEach((b) => delete b.dataset.busy);
    await refresh();
  }
}

// ---------------------------------------------------------------- actions

async function connect(kind: "burner" | "freighter") {
  try {
    wallet = kind === "burner" ? burnerWallet(cfg.passphrase) : await freighterWallet(cfg.passphrase);
    $("#wallet-info").textContent = `${kind}: ${wallet.address}`;
    setStatus(kind === "burner" ? "Burner key kept in this browser's localStorage. Testnet only." : "Freighter connected.");
    await refresh();
  } catch (e) {
    setStatus((e as Error).message, "error");
  }
}

$("#use-burner").onclick = () => connect("burner");
$("#use-freighter").onclick = () => connect("freighter");
// The buttons start disabled in the HTML so a click before this script has
// loaded the config is never silently lost.
for (const id of ["#use-burner", "#use-freighter"]) $<HTMLButtonElement>(id).disabled = false;

stepButton("fund").onclick = () =>
  run("Setting up", async () => {
    const w = wallet!;
    if (!(await chain.exists(w.address))) {
      await api("/api/faucet", { address: w.address }); // friendbot via the server
      for (let i = 0; i < 20 && !(await chain.exists(w.address)); i++) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!(await trusts(w.address))) return (await chain.trust(w)).hash;
  });

stepButton("faucet").onclick = () =>
  run("Getting 100 USDCx", async () => (await api("/api/faucet", { address: wallet!.address })).hash);

stepButton("deposit").onclick = () =>
  run("Depositing", async () => {
    const w = wallet!;
    const amount = await chain.balance(cfg.assets.usdc, w.address);
    const r = await chain.invoke(w, pool.id, poolSpec, "submit", {
      from: w.address,
      spender: w.address,
      to: w.address,
      requests: [{ address: cfg.assets.usdc, amount, request_type: 2 }],
    });
    return r.hash;
  });

stepButton("arm").onclick = () =>
  run("Arming", async () => {
    const w = wallet!;
    const util = Math.round(Number($<HTMLInputElement>("#t-util").value) * 100);
    const q4w = Math.round(Number($<HTMLInputElement>("#t-q4w").value) * 100);
    const r = await chain.invoke(w, guard.id, guardSpec, "arm", {
      user: w.address,
      pool: pool.id,
      policy: { asset: cfg.assets.usdc, max_util_bps: util, max_q4w_bps: q4w, exit_on_ice: $<HTMLInputElement>("#t-ice").checked },
    });
    localStorage.removeItem(orderKey(w.address));
    return r.hash;
  });

stepButton("sign").onclick = () =>
  run("Signing the exit order", async () => {
    const w = wallet!;
    const latest = (await chain.server.getLatestLedger()).sequence;
    const order = await signExitOrder({
      guard,
      pool,
      user: w.address,
      asset: cfg.assets.usdc,
      collateral: WITHDRAW_ALL,
      supply: 0n,
      validUntilLedger: latest + 17_280 * 30,
      networkPassphrase: cfg.passphrase,
      signer: async (preimage) => ({ signature: await w.signAuth(preimage.toXDR("base64")), publicKey: w.address }),
    });
    localStorage.setItem(orderKey(w.address), JSON.stringify(order));
    note(w.address, "signed an exit order; this page hands it to the keeper every few seconds");
  });

document.querySelectorAll<HTMLButtonElement>(".stress button").forEach((b) => {
  b.onclick = () =>
    run(`Moving borrower demand to ${Number(b.dataset.util) / 100}%`, async () => (await api("/api/stress", { utilBps: Number(b.dataset.util) })).hash);
});

await Promise.all([loadMainnet(), refresh()]);
setInterval(refresh, 6000);
setInterval(loadMainnet, 60_000);
