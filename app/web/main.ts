import { Chain, burnerWallet, explain, freighterAllowed, freighterWallet, type Config, type Wallet } from "./chain.ts";
import { WITHDRAW_ALL, signExitOrder } from "../../keeper/order.ts";
import { signBuy } from "../../keeper/handover.ts";
import { findExits, handToKeeper } from "../../sdk/index.ts";
import { cases, runCase, type Case, type Targets } from "../attacks.ts";
import { handoverCases, type HandoverTargets } from "../handover-cases.ts";
import handoverTargets from "../../deployments/handover-targets.json" with { type: "json" };
import attackTargets from "../../deployments/attack-targets.json" with { type: "json" };
import curveJson from "../../analysis/exposure/yieldblox/curve.json" with { type: "json" };
import { cover, parseAmount } from "../deposit.ts";
import { clock, firesAt, lowest, minutesToShut, parse, recovered } from "../replay.ts";
import factsJson from "../../facts.json" with { type: "json" };

// ---------------------------------------------------------------- helpers

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as T;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string) => [...document.querySelectorAll<T>(sel)];
const usd = (stroops: bigint | string | number, digits = 2) =>
  (Number(stroops) / 1e7).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const millions = (stroops: bigint | string | number) => `$${(Number(stroops) / 1e13).toFixed(2)}M`;
const short = (s: string) => `${s.slice(0, 6)}…${s.slice(-4)}`;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const api = async (path: string, body?: unknown) => {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? r.statusText);
  return j;
};
const REPO = "https://github.com/Dydex/earnguard/blob/main";
let moved = false;
for (const e of ["wheel", "touchmove", "keydown", "pointerdown"]) addEventListener(e, () => (moved = true), { once: true, passive: true });

interface Fact {
  key: string;
  value: string | number | boolean;
  source: string;
}
const facts = new Map((factsJson as Fact[]).map((f) => [f.key, f]));
const fact = (k: string) => facts.get(k)?.value;
const factSrc = (k: string) => facts.get(k)?.source ?? "";

// ---------------------------------------------------------------- toasts

function toast(kind: "ok" | "error" | "info", title: string, detail = "", href?: string) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = `<b>${esc(title)}</b>${detail ? `<span>${esc(detail)}</span>` : ""}${href ? `<a href="${href}" target="_blank" rel="noopener">view transaction ↗</a>` : ""}`;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), kind === "error" ? 12_000 : 7_000);
}

// ---------------------------------------------------------------- dial
//
// A half-circle utilization gauge. The value arc animates; the zones and
// markers are rebuilt only when the markers change.

interface Marker {
  bps: number;
  name: string;
  cls: "you" | "cap" | "shut";
}

const CX = 130;
const CY = 128;
const R = 108;
const at = (v: number, r = R) => {
  const t = Math.PI * (1 - Math.min(1, Math.max(0, v)));
  return [CX + r * Math.cos(t), CY - r * Math.sin(t)] as const;
};
const arc = (a: number, b: number) => {
  const [x1, y1] = at(a);
  const [x2, y2] = at(b);
  return `M${x1.toFixed(2)} ${y1.toFixed(2)} A${R} ${R} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
};

class Dial {
  el: HTMLElement;
  key = "";
  shown = 0;
  constructor(el: HTMLElement) {
    this.el = el;
    el.innerHTML = `<div class="dial-face"><div class="readout"><span class="big skeleton">00.0<small>%</small></span></div></div><div class="dial-foot"><span class="cap-text">&nbsp;</span></div>`;
  }

  update(utilBps: number, markers: Marker[], caption: string, state: { text: string; cls: string }) {
    // Markers that would print on top of each other share one label.
    const merged: (Marker & { label: string })[] = [];
    for (const m of [...markers].sort((a, b) => a.bps - b.bps)) {
      const prev = merged.at(-1);
      if (prev && Math.abs(prev.bps - m.bps) < 250) prev.name = `${prev.name} · ${m.name}`;
      else merged.push({ ...m, label: "" });
    }
    for (const m of merged) m.label = `${m.name} ${m.bps / 100}%`;
    const you = markers.find((m) => m.cls === "you")?.bps;
    const cap = markers.find((m) => m.cls === "cap")?.bps ?? 10_000;
    const key = JSON.stringify(merged);
    if (key !== this.key) {
      this.key = key;
      const first = you ?? cap;
      const ticks = merged
        .map((m) => {
          const v = m.bps / 10_000;
          const [x1, y1] = at(v, R - 13);
          const [x2, y2] = at(v, R + 13);
          const [tx, ty] = at(v, R + 24);
          const anchor = v < 0.4 ? "end" : v > 0.6 ? "start" : "middle";
          return `<g class="tick ${m.cls}"><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/><text x="${tx}" y="${ty}" text-anchor="${anchor}">${esc(m.label)}</text></g>`;
        })
        .join("");
      this.el.innerHTML = `
        <div class="dial-face"><svg viewBox="-70 -16 400 150" role="img" aria-label="utilization gauge">
          <path class="track" d="${arc(0, 1)}"/>
          <path class="zone" stroke="var(--safe)" d="${arc(0, first / 10_000)}"/>
          <path class="zone" stroke="var(--warn)" d="${arc(first / 10_000, Math.max(first, cap) / 10_000)}"/>
          <path class="zone" stroke="var(--hot)" d="${arc(Math.max(first, cap) / 10_000, 1)}"/>
          <path class="value" d="${arc(0, 1)}" pathLength="100" stroke-dasharray="0 100"/>
          ${ticks}
        </svg>
        <div class="readout"><span class="big"></span></div></div>
        <div class="dial-foot"><span class="cap-text"></span><span class="state"></span></div>`;
    }
    const value = this.el.querySelector<SVGPathElement>(".value")!;
    const color = utilBps >= 9_950 ? "var(--hot)" : you !== undefined && utilBps >= you ? "var(--warn)" : utilBps >= cap ? "var(--hot)" : "var(--safe)";
    requestAnimationFrame(() => {
      value.setAttribute("stroke-dasharray", `${Math.max(0.01, utilBps / 100)} 100`);
      value.setAttribute("stroke", color);
    });
    this.tween(utilBps / 100);
    this.el.querySelector(".cap-text")!.textContent = caption;
    const st = this.el.querySelector(".state")!;
    st.textContent = state.text;
    st.className = `state ${state.cls}`;
  }

  tween(to: number) {
    const big = this.el.querySelector<HTMLElement>(".big")!;
    const from = this.shown;
    this.shown = to;
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 800);
      const v = from + (to - from) * (1 - (1 - k) ** 3);
      big.innerHTML = `${v.toFixed(1)}<small>%</small>`;
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

// ---------------------------------------------------------------- replay of 22 February
//
// Free cash in YieldBlox's USDC reserve, change by change, against the
// visitor's line. The numbers come from curve.json (analysis/exposure/curve.py).

const curve = parse(curveJson);
const dollars = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

function renderReplay(lineBps: number) {
  const W = 440;
  const H = 150;
  const top = curve[0].free * 1.12;
  const x = (t: number) => (Math.max(0, t) / curveJson.seconds) * W;
  const y = (free: number) => H - (Math.min(free, top) / top) * H;
  let path = `M0 ${y(curve[0].free).toFixed(1)}`;
  for (const p of curve.slice(1)) path += `H${x(p.t).toFixed(1)}V${y(p.free).toFixed(1)}`;
  path += `H${W}`;
  const out = firesAt(curve, lineBps)!;
  const low = lowest(curve);
  const back = recovered(curve)!;
  const at = (t: number) => clock(curveJson, t);
  const hours = [0, 1, 2, 3].map((h) => h * 3600 - 600).filter((t) => t > 0);
  $("#rp-chart").innerHTML = `<svg viewBox="0 -14 ${W} ${H + 34}" role="img" aria-label="Free cash in the pool: ${dollars(curve[0].free)} before, ${dollars(out.free)} at your line at ${at(out.t)}, ${dollars(low.free)} at ${at(low.t)}">
    <path class="area" d="${path}V${H}H0Z"/><path class="line" d="${path}"/>
    ${hours.map((t) => `<text class="ax" x="${x(t)}" y="${H + 16}" text-anchor="${x(t) > W - 20 ? "end" : "middle"}">${at(t)}</text>`).join("")}
    <text class="ax" x="${W * 0.2}" y="${H - 10}">free to withdraw</text>
    <g class="low"><line x1="${x(low.t)}" x2="${x(low.t)}" y1="18" y2="${H}"/><circle cx="${x(low.t)}" cy="${y(low.free)}" r="4"/><text x="${x(low.t) + 6}" y="28">${at(low.t)} · ${dollars(low.free)} left</text></g>
    <g class="you"><line x1="${x(out.t)}" x2="${x(out.t)}" y1="0" y2="${H}"/><circle cx="${x(out.t)}" cy="${y(out.free)}" r="5"/><text x="${x(out.t) + (out.t > 4000 ? -7 : 7)}" y="4" text-anchor="${out.t > 4000 ? "end" : "start"}">your exit · ${at(out.t)}</text></g>
  </svg>`;
  const minutes = minutesToShut(curve, out);
  const late = minutes === 0;
  $("#rp-line-text").textContent = `${lineBps / 100}%`;
  $("#rp-out").innerHTML =
    `<div class="${late ? "without" : "with"}"><span class="k">Your guard fires at ${at(out.t)}</span><b>${dollars(out.free)} free</b></div>` +
    `<div class="without"><span class="k">Asking by hand at ${at(low.t)}</span><b>${dollars(low.free)} free</b></div>`;
  $("#rp-note").innerHTML = late
    ? `Too late: the pool passed 99% in that same step. Move your line down.`
    : `<b>${minutes} minutes</b> before the pool passed 99%. The deposits were ${dollars(out.supplied)}, so this gets the first people out, not everyone.`;
  $("#rp-meta").innerHTML =
    `YieldBlox USDC, <a href="https://stellar.expert/explorer/public/ledger/${out.ledger}" target="_blank" rel="noopener">mainnet ledger ${out.ledger}</a>. ` +
    `A replay: Earn Guard did not exist yet. Cash was back at ${at(back.t)} UTC. ` +
    `<a href="${REPO}/analysis/exposure/yieldblox/RESULT.md" target="_blank" rel="noopener">data ↗</a>`;
}
const lineInput = $<HTMLInputElement>("#rp-line");
lineInput.addEventListener("input", () => renderReplay(Number(lineInput.value) * 100));
renderReplay(Number(lineInput.value) * 100);

const tabs = ["replay", "now"].map((n) => ({ tab: $<HTMLButtonElement>(`#tab-${n}`), pane: $<HTMLElement>(`#pane-${n}`) }));
const selectTab = (i: number) =>
  tabs.forEach(({ tab, pane }, j) => {
    tab.setAttribute("aria-selected", String(i === j));
    tab.tabIndex = i === j ? 0 : -1;
    pane.hidden = i !== j;
  });
tabs.forEach(({ tab }, i) => {
  tab.addEventListener("click", () => selectTab(i));
  tab.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    selectTab(1 - i);
    tabs[1 - i].tab.focus();
  });
});

// ---------------------------------------------------------------- mainnet

const mnDial = new Dial($("#mn-dial"));
const MAINNET_GUARD_EXAMPLE = 9000;

async function loadMainnet() {
  try {
    const s = await api("/api/mainnet");
    const free = BigInt(s.supplied) - BigInt(s.borrowed);
    const over = s.utilBps >= MAINNET_GUARD_EXAMPLE;
    mnDial.update(
      s.utilBps,
      [
        { bps: MAINNET_GUARD_EXAMPLE, name: "guard", cls: "you" },
        { bps: s.maxUtilBps, name: "cap", cls: "cap" },
        { bps: 10_000, name: "door shuts", cls: "shut" },
      ],
      `of ${millions(s.supplied)} USDC is lent out`,
      over ? { text: "a 90% guard would be leaving now", cls: "warn" } : { text: "calm", cls: "safe" },
    );
    $<HTMLElement>("#mn-door .lent").style.width = `${Math.min(100, s.utilBps / 100)}%`;
    $("#mn-borrowed").textContent = millions(s.borrowed);
    $("#mn-free").textContent = millions(free);
    $("#mn-note").innerHTML =
      `Only <b>${millions(free)}</b> stands between Varial Earn depositors and a refused withdrawal. ` +
      `A guard set at 90% leaves while that cash is still there.`;
    $("#mn-meta").innerHTML =
      `read from mainnet ledger <a href="https://stellar.expert/explorer/public/ledger/${s.ledger}" target="_blank" rel="noopener">${s.ledger}</a> · ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    $("#mn-note").textContent = `Mainnet read failed: ${(e as Error).message}. Retrying in a minute.`;
  }
}

// ---------------------------------------------------------------- check my deposit
//
// Reads the mainnet pool, and one address's position if given. The arithmetic
// is in app/deposit.ts.

let checks = 0;
const jump = [fact("yieldblox.before_util_bps"), fact("yieldblox.cross_util_bps")].map((v) => `${Math.round(Number(v) / 100)}%`).join(" to ");
async function checkDeposit(input: string) {
  const out = $("#ck-out");
  const go = $<HTMLButtonElement>("#ck-go");
  const text = input.trim();
  const mine = ++checks;
  const show = (html: string) => {
    if (mine !== checks) return; // a newer check has started
    out.hidden = false;
    out.innerHTML = html;
  };
  const isAddress = /^[GC][A-Z2-7]{55}$/.test(text);
  let amount = parseAmount(text);
  if (!isAddress && amount === null) return show(`<p>That is not a Stellar address or an amount. Try <code>1000</code>, or an address that starts with G or C.</p>`);
  go.setAttribute("aria-busy", "true");
  try {
    const r = await api(isAddress ? `/api/deposit/${text}` : "/api/mainnet");
    if (isAddress) amount = BigInt(r.usdc);
    if (!amount) return show(`<h3>No USDC in this pool</h3><p>${esc(short(text))} has no USDC in Blend's Fixed v2.1 pool, the one behind Varial Earn. Type an amount to see how it would fare.</p>`);
    const c = cover(amount, BigInt(r.supplied), BigInt(r.borrowed));
    const share = (n: bigint) => `$${usd(n, n < 1_000_0000000n ? 2 : 0)}`;
    const util = (c.utilBps / 100).toFixed(1);
    const line = c.latestLineBps === null ? null : c.latestLineBps / 100;
    show(
      `<div class="ck-head ${c.covered ? "ok" : "bad"}"><span class="k">${isAddress ? `${esc(short(text))} has` : "A deposit of"} ${share(amount)}</span>` +
        `<h3>${c.covered ? "Yes, the cash is there right now." : "Not all at once."}</h3></div>` +
        (c.covered
          ? `<p>${share(c.free)} is free. If others take out <b>${share(c.room)}</b> before you, Blend refuses a full withdrawal until borrowers repay.</p>`
          : `<p>Only ${share(c.free)} is free, so Blend would refuse a full withdrawal today. Smaller withdrawals could still go through, one after another, as cash comes back.</p>`) +
        `<p>${
          line !== null
            ? `<b>At ${line}% lent out the free cash would still cover this${line < 99 ? `; at ${line + 1}% it would not` : ""}.</b> The pool is at ${util}% now. Set your line lower than ${line}%: on 22 February one step took a pool from ${jump} lent out.`
            : c.covered
              ? `<b>It only just fits.</b> The pool is at ${util}% now, and at the next whole percent less would be free than this deposit.`
              : `<b>One exit order is not enough.</b> This is what a ladder of smaller orders is for.`
        }</p>` +
        (r.borrows ? `<p class="muted">This address also borrows from the pool, so its loan may limit how much it can take out.</p>` : "") +
        `<p class="meta">mainnet ledger ${Number(r.ledger)} · assumes loans stay as they are and nobody is quicker at the line · Earn Guard is not on mainnet yet, so this only reads</p>`,
    );
  } catch (e) {
    show(`<p>Could not read mainnet: ${esc((e as Error).message)}. Try again in a moment.</p>`);
  } finally {
    if (mine === checks) go.removeAttribute("aria-busy");
  }
}
$("#ck-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void checkDeposit($<HTMLInputElement>("#ck-input").value);
});
for (const b of $$<HTMLButtonElement>(".ck-try [data-amount]"))
  b.addEventListener("click", () => {
    $<HTMLInputElement>("#ck-input").value = b.dataset.amount!;
    void checkDeposit(b.dataset.amount!);
  });

// ---------------------------------------------------------------- proof (from facts.json)

function renderProof() {
  const txLink = (k: string) => (fact(k) ? `<a href="${factSrc(k)}" target="_blank" rel="noopener">${short(String(fact(k)))} ↗</a>` : "");
  const matches = ["pool", "backstop", "pool_factory"].filter((n) => fact(`wasm.${n}.matches_mainnet`) === true).length;
  const refused = fact("killtest.stress.refused_1207");
  const withdraws = fact("killtest.stress.withdraws");
  const cards = [
    {
      k: "Guarded exit, on chain",
      v: `${fact("demo.alice_usdc_before_exit")} → ${fact("demo.alice_usdc_after_exit")} USDCx`,
      cls: "safe",
      p: "In the recorded run the keeper submitted Alice's signed order at 92% utilization. One transaction, straight to her wallet.",
      a: txLink("demo.tx.keeper_exit_alice"),
    },
    {
      k: "Unguarded twin, refused",
      v: `Blend error ${fact("demo.bob_refusal_code")}`,
      cls: "hot",
      p: "Bob signed a full withdrawal at the same moment. It landed after Alice's exit and Blend refused it on chain.",
      a: txLink("demo.tx.bob_withdraw_refused"),
    },
    {
      k: "Today's mainnet pool, replayed",
      v: `out at ${(Number(fact("fork.exit_util_bps")) / 100).toFixed(2)}%`,
      cls: "safe",
      p: `The pool behind Varial Earn, copied from mainnet ledger ${fact("fork.ledger")} into a local test: a real $${fact("fork.guarded_usdc")} depositor's order fired; a similar-size depositor without one was refused (${fact("fork.twin_refused_code")}).`,
      a: `<a href="${REPO}/contracts/earn-guard/tests/mainnet_fork.rs" target="_blank" rel="noopener">fork test ↗</a>`,
    },
    {
      k: "Who is behind the free cash",
      v: `$${(Number(fact("exposure.top1_usdc")) / 1e6).toFixed(2)}M vs $${(Number(fact("exposure.usdc_free")) / 1e6).toFixed(2)}M`,
      cls: "hot",
      p: `One depositor holds more than all the free USDC in that pool. If it leaves first, the other ${fact("exposure.rest_depositors")} wait for borrowers to repay. Read from ${fact("exposure.days_scanned")} days of mainnet ledgers.`,
      a: `<a href="${REPO}/analysis/exposure/RESULT.md" target="_blank" rel="noopener">depositor scan ↗</a>`,
    },
    {
      k: "Mainnet, 22 February 2026",
      v: `${fact("yieldblox.minutes_line_to_99")} minutes`,
      cls: "safe",
      p: `YieldBlox's USDC reserve crossed 90% with $${Number(fact("yieldblox.cross_free")).toLocaleString("en-US")} free. A 90% guard had that long before the reserve passed 99%. It bottomed out at $${fact("yieldblox.lowest_free")} behind $${(Number(fact("yieldblox.lowest_free_supplied")) / 1e6).toFixed(2)}M of deposits.`,
      a: `<a href="${REPO}/analysis/exposure/yieldblox/RESULT.md" target="_blank" rel="noopener">ledger-by-ledger timeline ↗</a>`,
    },
    {
      k: "Kill test, reported as is",
      v: refused === undefined ? "running" : `${refused} of ${withdraws}`,
      cls: "",
      honest: true,
      p: "Withdrawals Blend refused in the 2 hours after the YieldBlox drain. We needed at least one to claim mainnet victims; we found none, so we claim the mechanism only.",
      a: `<a href="${REPO}/killtests/refused-withdrawals/RESULT.md" target="_blank" rel="noopener">criterion and result ↗</a>`,
    },
    {
      k: "When the pool is empty",
      v: `${fact("handover.depositor_kept_usdc")} of ${fact("handover.deposit_usdc")}`,
      cls: "safe",
      p: `USDCx a depositor kept after Blend refused them (${fact("handover.refusal_code")}) and a buyer took over the deposit. The buyer earned ${fact("handover.buyer_fee_usdc")}. Recorded on testnet.`,
      a: txLink("handover.tx.handover"),
    },
    {
      k: "Mainnet bytes",
      v: `${matches} / 3 match`,
      cls: matches === 3 ? "safe" : "hot",
      p: "The Blend pool, backstop and factory wasm in the repo hash-match the contracts running on mainnet.",
      a: `<a href="${REPO}/docs/evidence.md#same-bytes-as-mainnet" target="_blank" rel="noopener">hash table ↗</a>`,
    },
    {
      k: "Tests",
      v: `${fact("tests.passed")} passing`,
      cls: "",
      p: "`cargo test` runs both contracts against Blend's real v2 wasm, including the cases where someone tries to misuse a signed order.",
      a: `<a href="${REPO}/docs/security-reviews.md" target="_blank" rel="noopener">what the tests cover ↗</a>`,
    },
  ];
  $("#proof-grid").innerHTML = cards
    .map(
      (c) =>
        `<div class="panel${c.honest ? " honest" : ""}"><span class="k">${c.k}</span><span class="v ${c.cls}">${esc(String(c.v))}</span><p>${esc(c.p).replace(/`([^`]+)`/g, "<code>$1</code>")}</p>${c.a}</div>`,
    )
    .join("");
}

// The same two facts, on the first screen.
function renderOutcome() {
  const tx = (k: string) => `<a href="${factSrc(k)}" target="_blank" rel="noopener">transaction ↗</a>`;
  $("#outcome").innerHTML =
    `<div class="with"><span class="k">With Earn Guard</span><b>${esc(String(fact("demo.alice_usdc_after_exit")))} USDCx back</b>${tx("demo.tx.keeper_exit_alice")}</div>` +
    `<div class="without"><span class="k">Without</span><b>refused, error ${esc(String(fact("demo.bob_refusal_code")))}</b>${tx("demo.tx.bob_withdraw_refused")}</div>` +
    `<p>Two depositors, 50 USDCx each, same pool, same moment. Recorded on testnet, on Blend's mainnet contract code.</p>`;
}

$("#hero-chips").insertAdjacentHTML("beforeend", `<li>About ${Number(fact("fees.live_arm_median_xlm")).toFixed(2)} XLM to arm on testnet</li>`);
const link = (k: string, text: string) => `<a href="${factSrc(k)}" target="_blank" rel="noopener">${text} ↗</a>`;
$("#empty-record").innerHTML =
  `Recorded on testnet: with ${esc(String(fact("handover.cash_left_usdc")))} USDCx left in the pool, a ${esc(String(fact("handover.deposit_usdc")))} USDCx withdrawal was ` +
  `${link("handover.tx.alice_refused", "refused")}. Handed to a buyer, the depositor ${link("handover.tx.handover", `kept ${fact("handover.depositor_kept_usdc")}`)}.`;
renderOutcome();
renderProof();
void loadMainnet();
setInterval(loadMainnet, 60_000);

// ---------------------------------------------------------------- testnet state

const cfg = (await api("/api/config")) as Config;
const chain = new Chain(cfg);
const [guardSpec, poolSpec] = await Promise.all([chain.spec("guard"), chain.spec("pool")]);
const guard = { id: cfg.contracts.guard, spec: guardSpec };
const pool = { id: cfg.contracts.pool, spec: poolSpec };
const tnDial = new Dial($("#tn-dial"));
let wallet: Wallet | null = null;
let armedThreshold: number | undefined;
let busy = false;
let autopiloting = false;
let poolUtil = 0;
let readFailures = 0;
// Blend positions are in b-tokens; the pool's bRate (12 decimals) converts them.
let bRate = 1_000_000_000_000n;

const STEPS = ["fund", "faucet", "deposit", "arm", "sign"] as const;
type Step = (typeof STEPS)[number];
const TITLES: Record<Step, string> = {
  fund: "Opening a testnet account",
  faucet: "Getting 100 USDCx",
  deposit: "Depositing",
  arm: "Arming the guard",
  sign: "Signing the exit order",
};
const NEXT: Record<Step, string> = {
  fund: "open a testnet account",
  faucet: "get 100 test USDCx",
  deposit: "deposit into the pool",
  arm: "set your line and arm the guard",
  sign: "sign the exit order",
};

// ---------------------------------------------------------------- browser storage
//
// Signed exit orders are handed to the hosted keeper once (POST /api/orders).
// It holds them and watches the pool, so the tab can be closed. This browser
// keeps a copy to show progress, and learns about an exit from the guard's
// events on chain, not from the server.

interface LogLine {
  at: string;
  text: string;
  hash?: string;
}
interface ExitRecord {
  at: string;
  text: string;
  hash?: string;
  total?: number; // USDCx out across a ladder's rungs
  count?: number; // transactions in that total
  hashes?: string[];
  lineBps?: number; // the visitor's line, and what the pool had reached
  utilBps?: number;
}
const scope = (kind: string, user: string) => `earnguard.${kind}.${user}.${cfg.contracts.guard}`;
const loadJson = <T>(k: string, d: T): T => {
  const s = localStorage.getItem(k);
  try {
    return s ? (JSON.parse(s) as T) : d;
  } catch {
    return d;
  }
};
// One order, or a ladder of them (smallest first, the last one for
// everything). Older pages stored a single order object.
const loadOrders = (user: string): any[] => {
  const s = loadJson<any>(scope("order", user), null);
  return Array.isArray(s) ? s : s ? [s] : [];
};
const saveOrders = (user: string, orders: any[]) =>
  orders.length ? localStorage.setItem(scope("order", user), JSON.stringify(orders)) : localStorage.removeItem(scope("order", user));
const loadLog = (user: string) => loadJson<LogLine[]>(scope("log", user), []);
const loadTxs = (user: string) => loadJson<Partial<Record<Step, string>>>(scope("tx", user), {});
const loadExit = (user: string) => loadJson<ExitRecord | null>(scope("exit", user), null);
// The ledger the orders were signed at: exits are looked for from there. No
// entry means an older page signed them and the keeper does not hold them yet.
const signedLedger = (user: string) => loadJson<number | null>(scope("signed", user), null);
/** A page-only copy carries the rung number; the keeper gets the bare order. */
const bare = ({ rung: _r, rungs: _n, ...order }: any) => order;
async function handOver(user: string, ledger: number, orders: any[]) {
  await handToKeeper("/api/orders", orders.map(bare));
  saveOrders(user, orders);
  localStorage.setItem(scope("signed", user), String(ledger));
}
function note(user: string, text: string, hash?: string) {
  const log = loadLog(user);
  if (log.at(-1)?.text === text && !hash) return;
  log.push({ at: new Date().toISOString(), text, hash });
  localStorage.setItem(scope("log", user), JSON.stringify(log.slice(-30)));
}
function saveTx(user: string, step: Step, hash: string | void) {
  if (!hash) return;
  localStorage.setItem(scope("tx", user), JSON.stringify({ ...loadTxs(user), [step]: hash }));
}

let pastLineSince = 0;
const NUDGE_AFTER_MS = 20_000;

async function watchTick(line: number | undefined) {
  if (!wallet) return;
  const user = wallet.address;
  const orders = loadOrders(user);
  if (!orders.length) return;
  let ledger = signedLedger(user);
  if (ledger === null) {
    ledger = (await chain.server.getLatestLedger()).sequence;
    await handOver(user, ledger, orders);
  }
  const rungs = orders.length;
  const seen = loadExit(user)?.hashes ?? [];
  const exits = await findExits(chain.server, guard.id, user, pool.id, ledger);
  for (const x of exits.filter((e) => !seen.includes(e.hash))) {
    const n = (loadExit(user)?.hashes?.length ?? 0) + 1;
    const text = `${rungs > 1 ? `rung ${n} of ${rungs}: ` : ""}exited ${usd(x.amountOut)} USDCx to you with ${(x.utilBps / 100).toFixed(1)}% of the pool lent out`;
    const prev = loadExit(user);
    const rec: ExitRecord = {
      at: x.at,
      text,
      hash: x.hash,
      total: (prev?.total ?? 0) + Number(x.amountOut) / 1e7,
      count: n,
      hashes: [...(prev?.hashes ?? []), x.hash],
      // The guard forgets the policy once the deposit is out, so this is the
      // line kept when it was armed.
      lineBps: loadJson<number | undefined>(scope("line", user), undefined),
      utilBps: x.utilBps,
    };
    localStorage.setItem(scope("exit", user), JSON.stringify(rec));
    note(user, text, x.hash);
    toast("ok", rungs > 1 ? `The keeper fired rung ${n} of ${rungs}` : "The keeper fired your exit", text, `${cfg.explorer}/tx/${x.hash}`);
    pastLineSince = 0;
  }
  if (exits.length >= rungs) return saveOrders(user, []);

  if (line === undefined || poolUtil < line) {
    pastLineSince = 0;
    if (line !== undefined) note(user, "pool below your line; the hosted keeper is holding your order");
    return;
  }
  pastLineSince ||= Date.now();
  note(user, "pool past your line; the hosted keeper sends your exit on its next check");
  // An order held for hours is checked less often. With the page open, ask
  // for a check now. Two attempts cannot both pay: the order works once.
  if (Date.now() - pastLineSince > NUDGE_AFTER_MS) {
    pastLineSince = Date.now();
    const r = await api("/api/keeper", { order: bare(orders[exits.length]) }).catch(() => null);
    if (r?.status === "tripped-but-failed" && !/already used/.test(r.text)) note(user, r.text);
  }
}

// ---------------------------------------------------------------- your position

function collateralOf(positions: any): bigint {
  const c = positions?.collateral;
  if (!c) return 0n;
  // The SDK decodes a Soroban Map as [key, value] pairs. USDCx is reserve 0.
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
    // The USDCx contract refuses a balance query without a trustline.
    chain.hasTrustline(cfg.assets.usdc, wallet.address),
    chain.balance(cfg.assets.usdc, wallet.address),
    chain.view<any>(pool.id, poolSpec, "get_positions", { address: wallet.address }, wallet.address).catch(() => null),
    chain.view<any>(guard.id, guardSpec, "policy", { user: wallet.address, pool: pool.id }, wallet.address).catch(() => null),
  ]);
  const orderSent = loadOrders(wallet.address).length > 0 && !!policy;
  return { exists, trusts: t, usdc, collateral: collateralOf(positions), policy: policy ?? null, orderSent };
}

function doneSteps(m: Me | null): Record<Step, boolean> {
  return {
    fund: !!m?.exists && !!m?.trusts,
    faucet: !!m && (m.usdc > 0n || m.collateral > 0n),
    deposit: !!m && m.collateral > 0n,
    arm: !!m?.policy,
    sign: !!m?.orderSent,
  };
}
const nextStep = (m: Me | null) => STEPS.find((s) => !doneSteps(m)[s]);
const stepButton = (s: Step) => $<HTMLButtonElement>(`[data-step="${s}"] > button`);
const tripTarget = () => ((armedThreshold ?? 9000) < 9200 ? 9200 : 9400);

/** Tell the visitor before they arm that the shared pool is already past the
 * line they picked: the exit would leave as soon as they sign it. */
function renderLineWarning(arming: boolean) {
  const line = Number($<HTMLInputElement>("#t-util").value);
  const el = $("#line-warn");
  el.hidden = !arming || poolUtil < line * 100;
  if (!el.hidden)
    el.innerHTML =
      `<b>The pool is already past this line.</b> ${(poolUtil / 100).toFixed(1)}% is lent out and your line is ${line}%, so your exit would leave as soon as you sign it. ` +
      `${autopiloting ? "Autopilot calms the pool before it signs." : "To watch a run from the start, press <b>Calm</b> first."}`;
}

function renderSteps(m: Me | null) {
  const done = doneSteps(m);
  const current = wallet ? nextStep(m) : undefined;
  const txs = wallet ? loadTxs(wallet.address) : {};
  let reached = false;
  for (const s of STEPS) {
    const li = $(`[data-step="${s}"]`);
    li.classList.toggle("done", done[s]);
    li.classList.toggle("current", s === current);
    li.classList.toggle("locked", !wallet || (reached && s !== current));
    if (s === current) reached = true;
    stepButton(s).disabled = busy || autopiloting || s !== current;
    const a = li.querySelector<HTMLAnchorElement>(".step-tx");
    if (a) {
      const h = done[s] ? txs[s] : undefined;
      a.hidden = !h;
      if (h) a.href = `${cfg.explorer}/tx/${h}`;
    }
  }
  for (const id of ["#t-util", "#t-q4w", "#t-ice"]) $<HTMLInputElement>(id).disabled = current !== "arm" || busy || autopiloting;
  renderLineWarning(current === "arm");

  const exit = wallet ? loadExit(wallet.address) : null;
  const hint = $("#hint");
  if (!wallet) hint.innerHTML = "Start with a burner key (a throwaway test wallet), or press <b>Autopilot</b> to run every step for you.";
  else if (current) hint.innerHTML = `Next: <b>${NEXT[current]}</b>`;
  else if (poolUtil < (armedThreshold ?? 0)) {
    const t = tripTarget();
    hint.innerHTML = `The hosted keeper has your order, so you can close this tab. Press <b>${t === 9200 ? "Run 92%" : "Crunch 94%"}</b> to start a run and watch it leave.`;
  } else hint.innerHTML = "The pool is past your line. The keeper submits your exit on its next check.";
  if (exit && m && m.collateral === 0n) hint.innerHTML = "You're out. Press <b>Calm</b>, then deposit again to replay it.";
}

function renderMoney(m: Me | null) {
  const exit = wallet ? loadExit(wallet.address) : null;
  const out = !!exit && !!m && m.collateral === 0n;
  $("#m-pool").textContent = m ? usd((m.collateral * bRate) / 1_000_000_000_000n) : "–";
  $("#m-wallet").textContent = m ? usd(m.usdc) : "–";
  $("#b-wallet").classList.toggle("lit", out);
  $("#flow").className = `flow ${out ? "done" : m?.orderSent ? "armed" : ""}`;
  const st = $("#guard-state");
  if (out) [st.textContent, st.className] = ["exited", "state safe"];
  else if (m?.policy && m.orderSent) [st.textContent, st.className] = [`armed at ${m.policy.max_util_bps / 100}% · keeper holds order`, "state safe"];
  else if (m?.policy) [st.textContent, st.className] = [`armed at ${m.policy.max_util_bps / 100}% · order not signed`, "state warn"];
  else [st.textContent, st.className] = ["not armed", "state"];

  const banner = $("#exit-banner");
  const wasHidden = banner.hidden;
  banner.hidden = !out;
  if (out && exit) {
    const amount = exit.total ? exit.total.toFixed(2) : /exited ([\d.]+) USDCx/.exec(exit.text)?.[1];
    const n = exit.count ?? 1;
    // Only when the line is what tripped: the backstop or ice can do it too.
    const why =
      exit.lineBps !== undefined && exit.utilBps !== undefined && exit.utilBps >= exit.lineBps
        ? `Your line was ${exit.lineBps / 100}%. The pool reached ${(exit.utilBps / 100).toFixed(1)}%, so we got you out. `
        : "";
    banner.innerHTML =
      `<b>You're out.</b> ${why}${amount ? `${amount} USDCx` : "Your deposit"} went back to your wallet in ` +
      (n > 1 ? `${n} transactions, one per rung of your ladder, submitted by the keeper, who also paid the fees.` : `one transaction, submitted by the keeper, who also paid the fee.`) +
      `${exit.hash ? ` <a href="${cfg.explorer}/tx/${exit.hash}" target="_blank" rel="noopener">view exit ↗</a>` : ""}`;
    if (wasHidden) {
      banner.classList.remove("show");
      void banner.offsetWidth;
      banner.classList.add("show");
    }
  }
}

function renderFeed() {
  const lines = wallet ? loadLog(wallet.address) : [];
  const cls = (t: string) => (/exited/.test(t) ? "ok" : /refused|failed|error|expired|gone/.test(t) ? "bad" : /signed/.test(t) ? "info" : "");
  $("#keeper-log").innerHTML =
    lines
      .slice(-12)
      .reverse()
      .map(
        (l) =>
          `<li class="${cls(l.text)}"><span>${esc(l.text)}${l.hash ? ` <a href="${cfg.explorer}/tx/${l.hash}" target="_blank" rel="noopener">tx ↗</a>` : ""}</span><time>${new Date(l.at).toLocaleTimeString()}</time></li>`,
      )
      .join("") || `<li class="empty">No order yet. Sign one in step 5.</li>`;
}

function renderStress() {
  const off = (b: HTMLElement) => Math.abs(Number(b.dataset.util) - poolUtil);
  const nearest = Math.min(...$$(".seg button").map(off));
  for (const b of $$<HTMLButtonElement>(".seg button")) {
    b.disabled = busy || autopiloting;
    b.classList.toggle("active", off(b) === nearest && nearest <= 150);
  }
  $<HTMLButtonElement>("#autopilot").disabled = busy || autopiloting;
}

async function refreshOnce() {
  try {
    const p = await api("/api/pool");
    bRate = BigInt(p.bRate ?? 1_000_000_000_000n);
    poolUtil = p.utilBps;
    let m = await me();
    const line = m?.policy ? Number(m.policy.max_util_bps) : undefined;
    const before = wallet ? loadExit(wallet.address)?.count : undefined;
    // Its own failures (a dropped RPC request) must not hide the pool.
    await watchTick(line).catch((e) => console.warn("exit check:", (e as Error).message));
    if (wallet && loadExit(wallet.address)?.count !== before) m = await me();
    armedThreshold = m?.policy ? Number(m.policy.max_util_bps) : undefined;
    const free = BigInt(p.supplied) - BigInt(p.borrowed);
    const markers: Marker[] = [
      { bps: p.maxUtilBps, name: "cap", cls: "cap" },
      { bps: 10_000, name: "door shuts", cls: "shut" },
    ];
    if (armedThreshold !== undefined) markers.push({ bps: armedThreshold, name: "your line", cls: "you" });
    const state =
      armedThreshold === undefined
        ? { text: "no guard armed", cls: "" }
        : p.utilBps >= armedThreshold
          ? { text: "past your line", cls: "hot" }
          : { text: "below your line", cls: "safe" };
    tnDial.update(p.utilBps, markers, `${usd(free)} of ${usd(p.supplied)} USDCx still free`, state);
    renderFeed();
    renderMoney(m);
    renderSteps(m);
    renderStress();
    readFailures = 0;
  } catch (e) {
    // Public testnet RPC drops the odd request; only speak up if it keeps failing.
    if (++readFailures === 3) toast("error", "Testnet is not answering", `${explain((e as Error).message)}. Still retrying every 6 s.`);
  }
}

let refreshing: Promise<void> | null = null;
let again = false;
function refresh(): Promise<void> {
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      again = false;
      await refreshOnce();
    } while (again);
  })().finally(() => (refreshing = null));
  return refreshing;
}

// ---------------------------------------------------------------- actions

async function run(label: string, f: () => Promise<string | void>, btn?: HTMLElement): Promise<boolean> {
  if (busy) return false;
  busy = true;
  btn?.setAttribute("aria-busy", "true");
  renderStress();
  for (const s of STEPS) stepButton(s).disabled = true;
  try {
    const hash = await f();
    toast("ok", `${label}: done`, "", hash ? `${cfg.explorer}/tx/${hash}` : undefined);
    return true;
  } catch (e) {
    toast("error", `${label} failed`, explain((e as Error).message));
    return false;
  } finally {
    busy = false;
    btn?.removeAttribute("aria-busy");
    await refresh();
  }
}

const actions: Record<Step, () => Promise<string | void>> = {
  async fund() {
    const w = wallet!;
    if (!(await chain.exists(w.address))) {
      await api("/api/faucet", { address: w.address }); // friendbot via the server
      for (let i = 0; i < 20 && !(await chain.exists(w.address)); i++) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!(await chain.hasTrustline(cfg.assets.usdc, w.address))) return (await chain.trust(w)).hash;
  },
  async faucet() {
    return (await api("/api/faucet", { address: wallet!.address })).hash;
  },
  async deposit() {
    const w = wallet!;
    const amount = await chain.balance(cfg.assets.usdc, w.address);
    const r = await chain.invoke(w, pool.id, poolSpec, "submit", {
      from: w.address,
      spender: w.address,
      to: w.address,
      requests: [{ address: cfg.assets.usdc, amount, request_type: 2 }],
    });
    localStorage.removeItem(scope("exit", w.address));
    return r.hash;
  },
  async arm() {
    const w = wallet!;
    const util = Math.round(Number($<HTMLInputElement>("#t-util").value) * 100);
    const q4w = Math.round(Number($<HTMLInputElement>("#t-q4w").value) * 100);
    const r = await chain.invoke(w, guard.id, guardSpec, "arm", {
      user: w.address,
      pool: pool.id,
      policy: { asset: cfg.assets.usdc, max_util_bps: util, max_q4w_bps: q4w, exit_on_ice: $<HTMLInputElement>("#t-ice").checked },
    });
    localStorage.setItem(scope("line", w.address), String(util));
    localStorage.removeItem(scope("order", w.address));
    return r.hash;
  },
  async sign() {
    const w = wallet!;
    const latest = (await chain.server.getLatestLedger()).sequence;
    // A ladder: a third, a third, then whatever is left. When free cash is
    // short, a smaller rung can still get through where "everything" would be
    // refused. Amounts are in deposit tokens, so a third is about a third.
    const ladder = $<HTMLInputElement>("#t-ladder").checked;
    const held = ladder ? (await me())?.collateral ?? 0n : 0n;
    const amounts = ladder && held >= 3n ? [held / 3n, held / 3n, WITHDRAW_ALL] : [WITHDRAW_ALL];
    const orders = [];
    for (const [i, collateral] of amounts.entries()) {
      const order = await signExitOrder({
        guard,
        pool,
        user: w.address,
        asset: cfg.assets.usdc,
        collateral,
        supply: 0n,
        validUntilLedger: latest + 17_280 * 30,
        networkPassphrase: cfg.passphrase,
        signer: async (preimage) => ({ signature: await w.signAuth(preimage.toXDR("base64")), publicKey: w.address }),
      });
      orders.push(amounts.length > 1 ? { ...order, rung: i + 1, rungs: amounts.length } : order);
    }
    // Kept here only once the keeper has them, so the page never shows an
    // order as held when it is not.
    await handOver(w.address, latest, orders);
    localStorage.removeItem(scope("exit", w.address));
    note(w.address, orders.length > 1 ? `signed a ladder of ${orders.length} exit orders; the hosted keeper has them` : "signed an exit order; the hosted keeper has it");
  },
};

function runStep(s: Step) {
  return run(TITLES[s], async () => {
    const hash = await actions[s]();
    saveTx(wallet!.address, s, hash);
    return hash;
  }, stepButton(s));
}

const stress = (bps: number) => async () => (await api("/api/stress", { utilBps: bps })).hash;
const segButton = (bps: number) => $<HTMLButtonElement>(`.seg button[data-util="${bps}"]`);

// The wallet the visitor chose last: "burner", "freighter" or "none".
const WALLET_KEY = "earnguard.wallet";

function renderWallet() {
  const btn = $<HTMLButtonElement>("#nav-connect");
  const kind = wallet?.kind;
  btn.classList.toggle("connected", !!wallet);
  btn.classList.toggle("primary", !wallet);
  btn.innerHTML = wallet ? `<span class="dot" aria-hidden="true"></span>${short(wallet.address)}` : "Connect wallet";
  btn.title = wallet ? `${kind === "burner" ? "Burner key" : "Varial / Freighter"}: ${wallet.address}` : "";
  for (const b of $$<HTMLButtonElement>("[data-connect]")) b.classList.toggle("current", b.dataset.connect === kind);
  const account = $<HTMLAnchorElement>("#nav-account");
  account.hidden = !wallet;
  if (wallet) account.href = `${cfg.explorer}/account/${wallet.address}`;
  $("#nav-disconnect").hidden = !wallet;
  $("#wallet-info").innerHTML = wallet
    ? `<b>${short(wallet.address)}</b> · ${kind === "burner" ? "burner key in this browser, testnet only" : "Varial / Freighter"} · ` +
      `<a href="${cfg.explorer}/account/${wallet.address}" target="_blank" rel="noopener">account ↗</a>`
    : "A burner key is a throwaway test wallet. It is created in this browser and never leaves it.";
  $("#use-burner").classList.toggle("ghost", kind !== "burner");
  $("#use-freighter").classList.toggle("ghost", kind !== "freighter");
  if (cfg.market) renderOffer();
}

let connecting = false;
async function connect(kind: "burner" | "freighter", quiet = false) {
  if (connecting) return;
  connecting = true;
  const btns = [$("#use-freighter"), $("#nav-connect")];
  try {
    if (kind === "freighter") {
      if (!quiet) toast("info", "Asking Varial", "Approve the connection in the extension. If it is locked, unlock it first.");
      for (const b of btns) b.setAttribute("aria-busy", "true");
    }
    wallet = kind === "burner" ? burnerWallet(cfg.passphrase) : await freighterWallet(cfg.passphrase);
    localStorage.setItem(WALLET_KEY, kind);
    renderWallet();
    await refresh();
  } catch (e) {
    toast("error", "Could not connect", (e as Error).message);
  } finally {
    connecting = false;
    for (const b of btns) b.removeAttribute("aria-busy");
  }
}

async function disconnect() {
  wallet = null;
  localStorage.setItem(WALLET_KEY, "none");
  renderWallet();
  await refresh();
}

function toggleMenu(open = $("#nav-menu").hidden) {
  $("#nav-menu").hidden = !open;
  $("#nav-connect").setAttribute("aria-expanded", String(open));
  if (open) $<HTMLElement>("#nav-menu > :not([hidden])").focus();
}

// A tab opened before a redeploy still holds the old contract ids, and would
// arm or sign against a guard the keeper no longer serves. Check, and ask
// for a reload instead of failing later.
async function checkDeployment() {
  try {
    const live = (await (await fetch("/api/config", { cache: "no-store" })).json()) as Config;
    const stale = live.contracts.guard !== cfg.contracts.guard || live.contracts.pool !== cfg.contracts.pool;
    $("#stale").hidden = !stale;
  } catch {
    // offline for a moment; try again later
  }
}

async function retry<T>(f: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

async function autopilot() {
  if (busy || autopiloting) return;
  const btn = $("#autopilot");
  autopiloting = true;
  btn.setAttribute("aria-busy", "true");
  try {
    if (!wallet) await connect("burner");
    if (!wallet) return;
    for (let i = 0; i < STEPS.length + 2; i++) {
      const s = nextStep(await retry(me));
      if (!s) break;
      // The pool is shared, so an earlier visitor's run may still be on. The
      // exit would then leave the moment it is signed, before there is a run
      // to watch. Calm the pool first, as late as possible.
      if (s === "sign") {
        const [now, mine] = await Promise.all([retry(() => api("/api/pool")), retry(me)]);
        if (now.utilBps >= Number(mine?.policy?.max_util_bps ?? 9000)) {
          if (!(await run("Calming the pool: borrower demand to 50%", stress(5000), segButton(5000)))) return;
        }
      }
      if (!(await runStep(s))) return toast("info", "Autopilot paused", "Press it again to continue from this step.");
    }
    const [p, m] = await Promise.all([retry(() => api("/api/pool")), retry(me)]);
    const line = m?.policy ? Number(m.policy.max_util_bps) : 9000;
    if (p.utilBps < line) {
      const t = line < 9200 ? 9200 : 9400;
      if (!(await run(`Starting a run: borrower demand to ${t / 100}%`, stress(t), segButton(t)))) return;
      toast("info", "The run has started", "The hosted keeper checks the pool about every 10 seconds. Watch your money move.");
    } else toast("info", "The pool is already past your line", "Someone else's run is on. The keeper sends your exit on its next check.");
  } catch (e) {
    toast("error", "Autopilot stopped", `${explain((e as Error).message)}. Press it again to continue.`);
  } finally {
    autopiloting = false;
    btn.removeAttribute("aria-busy");
    await refresh();
  }
}

// ---------------------------------------------------------------- try to break it

// Both panels work the same way: a list of cases, each simulated against the
// live testnet contracts when the visitor presses the button.
interface CasePanel {
  list: Case[];
  source: string;
  items: string;
  button: string;
  sum: string;
  summary: (refused: number, wentThrough: boolean) => string;
}

function renderCases(p: CasePanel) {
  $(p.items).innerHTML = p.list
    .map(
      (c) =>
        `<li class="attack${c.expect === null ? " control" : ""}" data-case="${c.id}"><div><h3>${esc(c.title)}</h3><p>${esc(c.how)}</p><p class="why" hidden>${esc(c.why)}</p></div><span class="verdict" role="status">not run</span></li>`,
    )
    .join("");
  $(p.button).onclick = () => runCases(p);
}

async function runCases(p: CasePanel) {
  const btn = $(p.button);
  if (btn.getAttribute("aria-busy")) return;
  btn.setAttribute("aria-busy", "true");
  let refused = 0;
  let control = false;
  for (const el of $$(`${p.items} .verdict`)) [el.textContent, el.className] = ["asking the chain…", "verdict"];
  await Promise.all(
    p.list.map(async (c) => {
      const li = $(`${p.items} [data-case="${c.id}"]`);
      const out = li.querySelector<HTMLElement>(".verdict")!;
      try {
        const r = await retry(() => runCase(chain.server, cfg.passphrase, p.source, c));
        if (r.verdict === "refused") refused++;
        if (c.expect === null) control = r.verdict === "paid";
        const good = c.expect === null ? r.verdict === "paid" : r.verdict === "refused";
        const word = c.expect === null ? (good ? "goes through" : "did not go through") : good ? "refused" : r.verdict === "paid" ? "WENT THROUGH" : "failed for another reason";
        out.innerHTML = `${word}<code>${esc(r.chain)}</code>`;
        out.className = `verdict ${good ? "safe" : "hot"}`;
        li.querySelector<HTMLElement>(".why")!.hidden = !good;
      } catch (e) {
        out.textContent = `no answer: ${explain((e as Error).message)}`;
        out.className = "verdict hot";
      }
    }),
  );
  $(p.sum).innerHTML = p.summary(refused, control);
  btn.removeAttribute("aria-busy");
}

const attackList = cases(attackTargets as Targets, guard as any, pool as any, cfg.keeper);
renderCases({
  list: attackList,
  source: cfg.keeper,
  items: "#attack-list",
  button: "#attack-run",
  sum: "#attack-sum",
  summary: (refused, control) =>
    `<b>${refused} of ${attackList.length - 1}</b> attacks refused with the expected error. ` +
    (control ? "The unchanged order goes through." : "The unchanged order did not go through this time, most likely because someone already sent it (it pays its owner)."),
});

// ---------------------------------------------------------------- the pool is empty

const ht = handoverTargets as HandoverTargets;
const emptyList = handoverCases(
  ht,
  { id: ht.handover, spec: await chain.spec("handover") } as any,
  { id: ht.pool, spec: await chain.spec("pool") } as any,
  cfg.keeper,
);
renderCases({
  list: emptyList,
  source: cfg.keeper,
  items: "#empty-list",
  button: "#empty-run",
  sum: "#empty-sum",
  summary: (refused, through) =>
    (through ? "<b>The deposit gets out.</b> " : "The handover did not go through this time, most likely because someone already sent these orders (they pay only their owners). ") +
    `${refused} of ${emptyList.length - 1} other tries refused with the expected error.`,
});

// ---------------------------------------------------------------- be the buyer

const lotInput = $<HTMLInputElement>("#t-lot");
const feeInput = $<HTMLInputElement>("#t-fee");
const buyTermsNow = () => ({ lot: BigInt(lotInput.value) * 10_000_000n, fee_bps: Math.round(Number(feeInput.value) * 100) });
const marketPool = { id: cfg.market?.pool ?? "", spec: poolSpec };
const marketHandover = { id: cfg.market?.handover ?? "", spec: await chain.spec("handover") };

function renderOffer() {
  const { lot, fee_bps } = buyTermsNow();
  $("#o-lot").textContent = lotInput.value;
  $("#o-fee").textContent = feeInput.value;
  $("#buy-deal").innerHTML =
    `You pay in <b>${usd(lot)}</b>. You get a deposit of <b>${usd(lot)}</b> and about <b>${usd((lot * BigInt(fee_bps)) / 10_000n)}</b> back in cash.`;
  $("#buy-wallet").textContent = wallet
    ? `Signs with ${short(wallet.address)}. Test USDCx is added if you need it.`
    : "No wallet connected: this makes a testnet key in your browser and gets it free test USDCx. The first offer takes about a minute, later ones a few seconds.";
}

async function loadBook() {
  const b = await api("/api/market");
  $("#book-stuck").textContent = `${usd(b.stuck)} USDCx`;
  $("#book-cash").textContent = `${usd(b.cash)} USDCx`;
  $("#book-fee").textContent = `${b.maxFeeBps / 100}%`;
  return b;
}

/** What this account has deposited in the empty pool, read from the chain. */
async function boughtDeposit(address: string, rate: bigint): Promise<bigint> {
  const p = await chain.view<any>(marketPool.id, poolSpec, "get_positions", { address }, address);
  return (collateralOf(p) * rate) / 1_000_000_000_000n;
}

async function buy() {
  const out = $("#buy-out");
  const btn = $("#buy-run");
  const say = (html: string, bad = false) => {
    out.className = `buy-out${bad ? " bad" : ""}`;
    out.innerHTML = html;
  };
  if (busy || autopiloting) return toast("info", "One thing at a time", "Another step is still running. Try again when it is done.");
  if (!wallet) await connect("burner");
  if (!wallet || busy) return;
  busy = true;
  btn.setAttribute("aria-busy", "true");
  renderStress();
  const w = wallet;
  const terms = { buyer: w.address, ...buyTermsNow() };
  try {
    say((await chain.exists(w.address)) ? "<p>Checking your test USDCx…</p>" : "<p>Opening a testnet account. This is the slow part, and it happens once…</p>");
    await actions.fund();
    if ((await chain.balance(cfg.assets.usdc, w.address)) < terms.lot) {
      say("<p>Getting test USDCx…</p>");
      await actions.faucet();
    }
    say("<p>Waiting for your signature…</p>");
    const latest = (await chain.server.getLatestLedger()).sequence;
    const order = await signBuy({
      handover: marketHandover,
      pool: marketPool,
      asset: cfg.market!.asset,
      // Refuse a sale more than 1% smaller than the cash put in.
      terms: { ...terms, min_take: (terms.lot * 99n) / 100n },
      validUntilLedger: latest + 120, // about 10 minutes
      networkPassphrase: cfg.passphrase,
      signer: async (preimage) => ({ signature: await w.signAuth(preimage.toXDR("base64")), publicKey: w.address }),
    });
    say("<p>Offer signed. The keeper is matching it…</p>");
    const r = await api("/api/offer", { order });
    say(
      `<p><b>Matched.</b> The seller left with ${usd(r.paid)} USDCx from a pool that could not pay them. You earned ${usd(r.fee)}.</p>` +
        `<p id="buy-held">Reading your deposit from the chain…</p>` +
        `<a href="${cfg.explorer}/tx/${r.hash}" target="_blank" rel="noopener">see the transaction ↗</a>`,
    );
    const held = await retry(async () => boughtDeposit(w.address, BigInt((await loadBook()).bRate))).catch(() => null);
    $("#buy-held").textContent = held === null ? "Your deposit could not be read just now; the transaction link shows it." : `Your deposit in this pool, read from the chain: ${usd(held)} USDCx.`;
  } catch (e) {
    const text = (e as Error).message;
    say(
      /^FeeTooHigh/.test(text)
        ? `<p><b>No deal.</b> The contract refused it: you asked for ${terms.fee_bps / 100}%, and this seller signed for at most ${cfg.market!.maxFeeBps / 100}%. Nothing moved. Lower the fee and try again.</p>`
        : `<p><b>Not matched.</b> ${esc(explain(text))}</p>`,
      true,
    );
  } finally {
    busy = false;
    btn.removeAttribute("aria-busy");
    renderOffer();
    await refresh();
  }
}

$("#buyer").hidden = !cfg.market;
if (cfg.market) {
  lotInput.oninput = feeInput.oninput = renderOffer;
  $<HTMLFormElement>("#buy-form").onsubmit = (e) => {
    e.preventDefault();
    void buy();
  };
  renderOffer();
  loadBook().catch((e) => console.warn("market:", (e as Error).message));
}

// ---------------------------------------------------------------- wiring

$("#use-burner").onclick = () => connect("burner");
$("#use-freighter").onclick = () => connect("freighter");
$("#autopilot").onclick = () => autopilot();
// The link itself scrolls to the demo; this also starts it.
$("#hero-run").onclick = () => void autopilot();
for (const s of STEPS) stepButton(s).onclick = () => runStep(s);
for (const b of $$<HTMLButtonElement>(".seg button")) {
  const bps = Number(b.dataset.util);
  b.onclick = () => run(`Borrower demand to ${bps / 100}%`, stress(bps), b);
}
for (const [input, output] of [["#t-util", "#o-util"], ["#t-q4w", "#o-q4w"]]) {
  $<HTMLInputElement>(input).oninput = (e) => ($(output).textContent = (e.target as HTMLInputElement).value);
}
$("#t-util").addEventListener("input", () => renderLineWarning(!$<HTMLInputElement>("#t-util").disabled));
// The buttons start disabled in the HTML so a click before this script has
// loaded the config is never silently lost.
$("#nav-connect").onclick = (e) => {
  e.stopPropagation();
  toggleMenu();
};
for (const b of $$<HTMLButtonElement>("[data-connect]")) {
  b.onclick = () => {
    toggleMenu(false);
    connect(b.dataset.connect as "burner" | "freighter");
  };
}
$("#nav-disconnect").onclick = () => {
  toggleMenu(false);
  disconnect();
};
document.addEventListener("click", (e) => {
  if (!$("#nav-menu").hidden && !(e.target as Element).closest(".nav-wallet")) toggleMenu(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#nav-menu").hidden) {
    toggleMenu(false);
    $("#nav-connect").focus();
  }
});
$("#stale-reload").onclick = () => location.reload();
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && checkDeployment());
setInterval(checkDeployment, 30_000);

for (const id of ["#use-burner", "#use-freighter", "#autopilot", "#nav-connect", "#attack-run", "#empty-run", "#buy-run"]) $<HTMLButtonElement>(id).disabled = false;
// A link such as /#buyer: the lists above it have filled in since the browser
// jumped there, so go to it again unless the visitor has moved already. Two
// frames later, or the browser's own correction for the new lists adds to it.
if (/^#[\w-]+$/.test(location.hash)) {
  const jump = () => !moved && document.querySelector(location.hash)?.scrollIntoView({ behavior: "instant" });
  requestAnimationFrame(() => requestAnimationFrame(jump));
}
// Returning visitors pick up where they left off: a burner key from this
// browser, or Freighter if it has already allowed this site (no popup).
const lastWallet = localStorage.getItem(WALLET_KEY) ?? (localStorage.getItem("earnguard.burner") ? "burner" : "none");
if (lastWallet === "burner" && localStorage.getItem("earnguard.burner")) await connect("burner");
else if (lastWallet === "freighter" && (await freighterAllowed())) await connect("freighter", true);
else {
  renderWallet();
  await refresh();
}
setInterval(refresh, 6000);
