# Demo video: brief and script

Status, 2026-12-28: not recorded yet. Record it from https://earnguard.vercel.app
with a fresh burner key, after `npm run evidence` has refreshed facts.json.

## Brief

**Goal.** The one thing to remember: *the guarded depositor got her USDCx
back the moment the pool crossed her line; her unguarded twin was refused on
chain.*

**Facts allowed on screen** (read each from [facts.json](../facts.json) on the
day of recording; nothing else may appear):

| on screen | facts.json key |
|---|---|
| USDC in the pool behind Varial Earn | `mainnet.usdc_supplied` |
| its utilization and borrow cap | `mainnet.util_bps`, `mainnet.borrow_cap_bps` |
| Alice before → after the exit | `demo.alice_usdc_before_exit`, `demo.alice_usdc_after_exit` |
| Bob's refusal code | `demo.bob_refusal_code` |
| exit fee paid by the keeper | `demo.exit_fee_xlm` |
| test count | `tests.passed` |
| attacks refused | `attacks.refused`, `attacks.total` |
| kill test verdict | `killtest.verdict` |
| transaction links | `demo.tx.keeper_exit_alice`, `demo.tx.bob_withdraw_refused` |

**Never on screen.** "Scam", "rug", "exploit" or any accusation about Blend,
YieldBlox, Varial or anyone else; any number not in the table; full wallet
addresses of real parties (the testnet burner is fine).

**Length.** Under 3 minutes, screen capture plus voice-over.

## Script

| time | shot | narration (word for word) | on-screen text |
|---|---|---|---|
| 0:00–0:15 | live app, mainnet panel | "This is the Blend pool behind Varial Earn, read live from mainnet. If borrowers take nearly all of its cash, the depositors who ask last are refused." | `mainnet.usdc_supplied`, `mainnet.util_bps` |
| 0:15–0:30 | Varial's code, lines 12–13 of blendWithdraw.ts | "Stellar's own wallet already has a name for that refusal: Blend error 1207. It can only report it after the fact." | "BLEND_ERROR_INVALID_UTIL_RATE = 1207" |
| 0:30–1:05 | testnet panel: burner, set up, get USDCx, deposit, arm at 90%, sign | "Earn Guard lets a depositor sign one exit order in advance: get me out at 90% utilization. The order can only send the money back to me, and it only works when the pool really crosses the line." | "one signature, self-only" |
| 1:05–1:40 | **close the tab**; in a second window with no wallet press 92%; reopen the page: 0.00 in the pool, 100.00 in the wallet, the keeper log | "Now I close the page. Somewhere else, borrowers take the pool to 92%. When I come back, the deposit is already in my wallet." | "tab closed", then the exit transaction link |
| 1:40–1:50 | *Run every attack* | "And if the keeper is dishonest? With my real signed order it can't take the money, change the amount or use it twice." | `attacks.refused` of `attacks.total` |
| 1:50–2:05 | explorer: the exit transaction, then the twin's refused transaction | "In our recorded run, the depositor who did nothing signed the same withdrawal at the same moment. It landed second and Blend refused it." | `demo.bob_refusal_code`, both tx links |
| 2:05–2:25 | README prior-art table | "Blend tools on Stellar so far send alerts. Earn Guard acts, for depositors, with nobody awake." | – |
| 2:25–2:45 | security-reviews.md attack table | "Keepers can't change the amount, the recipient or the moment, and an order works once. The tests prove each of those on Blend's real contracts." | `tests.passed` |
| 2:45–3:00 | README first screen | "It's testnet only, no outside users yet, and our mainnet kill test found no refusal so far. Links are below." | `killtest.verdict`, live URL |
