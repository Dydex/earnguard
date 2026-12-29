# Demo video: brief and script

Status, 2026-12-29: published at https://youtu.be/YPoiRvzCvw8 (1:48), captured from
https://earnguard.vercel.app. The voice-over is AI-generated (ElevenLabs).
The script below was the plan; the words actually spoken are at the end.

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

## Planned script

| time | shot | narration (word for word) | on-screen text |
|---|---|---|---|
| 0:00–0:15 | live app, mainnet panel | "This is the Blend pool behind Varial Earn, read live from mainnet. If borrowers take nearly all of its cash, the depositors who ask last are refused." | `mainnet.usdc_supplied`, `mainnet.util_bps` |
| 0:15–0:30 | Varial's code, lines 12–13 of blendWithdraw.ts | "Stellar's own wallet already has a name for that refusal: Blend error 1207. It can only report it after the fact." | "BLEND_ERROR_INVALID_UTIL_RATE = 1207" |
| 0:30–1:05 | testnet panel: burner, set up, get USDCx, deposit, arm at 90%, sign | "Earn Guard lets a depositor sign one exit order in advance: get me out at 90% utilization. The order can only send the money back to me, and it only works when the pool really crosses the line." | "one signature, self-only" |
| 1:05–1:40 | **close the tab**; in a second window with no wallet press 92%; reopen the page: 0.00 in the pool, 100.00 in the wallet, the keeper log | "Now I close the page. Somewhere else, borrowers take the pool to 92%. When I come back, the deposit is already in my wallet." | "tab closed", then the exit transaction link |
| 1:40–1:50 | *Run every attack* | "And if the keeper is dishonest? With my real signed order it can't take the money, change the amount or use it twice." | `attacks.refused` of `attacks.total` |
| 1:50–2:05 | explorer: the exit transaction, then the twin's refused transaction | "In our recorded run, the depositor who did nothing signed the same withdrawal at the same moment. It landed second and Blend refused it." | `demo.bob_refusal_code`, both tx links |
| 2:05–2:25 | README prior-art table | "Older Blend tools send alerts. Earn Guard acts, with nobody awake, and your money never leaves your own Blend position until it does." | – |
| 2:25–2:45 | security-reviews.md attack table | "Keepers can't change the amount, the recipient or the moment, and an order works once. The tests prove each of those on Blend's real contracts." | `tests.passed` |
| 2:45–3:00 | README first screen | "It's testnet only, no outside users yet, and our mainnet kill test found no refusal so far. Links are below." | `killtest.verdict`, live URL |

## As filmed

| time | narration (word for word) |
|---|---|
| 0:00 | When you lend in a pool, your cash is only there until borrowers take it. |
| 0:05 | This is live from mainnet: the Blend pool behind Varial Earn. Most of it is lent out. Only about four million dollars is free to withdraw. |
| 0:14 | If too many people leave at once, Blend refuses the rest, until borrowers repay. |
| 0:19 | Earn Guard lets you sign your way out in advance. This is testnet, running Blend's mainnet contract code. |
| 0:26 | I open a test account. |
| 0:28 | Get a hundred test dollars. |
| 0:30 | And deposit them into the pool. |
| 0:33 | I set my line: get me out when ninety percent is lent out. |
| 0:38 | Then I sign one exit order. It can only send this money back to me. |
| 0:43 | The hosted keeper now holds my order, so I can close the page. |
| 0:48 | My tab is gone. |
| 0:50 | In a different browser, with no wallet, borrowers rush in and take the pool to ninety-two percent. |
| 0:57 | Moments later, I open my page again. The pool is empty for me, and my hundred dollars are back in my wallet. |
| 1:04 | And without a guard? In our recorded run, the guarded exit went through. |
| 1:09 | One ledger later, the same withdrawal without a guard failed. |
| 1:13 | But what if the keeper is dishonest? These are real signed orders. Let's try to steal them. |
| 1:19 | The live contracts refuse all eight attacks. The honest order still goes through. |
| 1:25 | We also replayed the real mainnet pool on our own machine. The guard got a real depositor's position out at ninety percent. |
| 1:33 | This is testnet only, with no users yet and no audit. We found no past victims on mainnet, so we claim the mechanism, not a rescue. |
| 1:42 | Try it yourself in two minutes. No wallet needed. |

Waiting time is cut. The "Tab closed" effect is an animation; in the capture
the page was closed, the run was started from a separate browser session, and
the page was opened again.
