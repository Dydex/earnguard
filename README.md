# Earn Guard

**A stop-loss for Blend deposits on Stellar. Sign once, and when the pool runs
short of cash, your deposit goes back to your own wallet.**

**[Live app](https://earnguard.vercel.app)** · [Replay 22 February](https://earnguard.vercel.app/#top) · [Try to break it](https://earnguard.vercel.app/#break) · [Evidence](docs/evidence.md) · [How it works](docs/how-it-works.md) · [SDK](sdk/README.md) · [Demo video (1:48)](https://youtu.be/YPoiRvzCvw8)

[![ci](https://github.com/Dydex/earnguard/actions/workflows/ci.yml/badge.svg)](https://github.com/Dydex/earnguard/actions/workflows/ci.yml) Built for Stellar Hacks: Full Orbit. Testnet only, not audited.

<img src="docs/exit.png" width="560" alt="The live app after a run: the testnet pool is at about 92% utilization, 0.00 USDCx is left in the pool, 100.00 USDCx is back in the wallet, and the keeper log shows the exit">

When you lend in a pool, you can only withdraw cash that borrowers have not
taken. If too many people leave at once, Blend refuses the rest until borrowers
repay. Whoever leaves first gets out, so someone has to be watching.

<!-- facts:begin headline -->
- **The night it is for:** on 22 February 2026, YieldBlox's USDC reserve on mainnet passed 90% lent out with $456,300 still free. A 90% guard had **79 minutes** before the reserve passed 99%; it bottomed out at $22 behind $7.02M of deposits. That is enough for the first people out, not for everyone, and the cash came back later that night ([ledger by ledger](analysis/exposure/yieldblox/RESULT.md)).
- **It works, on testnet:** a guarded depositor got 50.00 USDCx back when the pool crossed her line ([`e52123ed…9479`](https://stellar.expert/explorer/testnet/tx/e52123ed804533e28a3fec413564e8dea43e11b493f862e12750c6d856fd9479)). An unguarded one who signed at the same moment was refused by Blend, error 1207 ([`63fe6e72…f3be`](https://stellar.expert/explorer/testnet/tx/63fe6e724a477cacd9dc21a9a91f147b436043088790b8a99b5e0280875af3be)).
- **It works on mainnet's real state:** in a local replay, the guard took a real depositor's position out at 90.09%, and Blend refused a similar-size depositor without one ([fork test](contracts/earn-guard/tests/mainnet_fork.rs)).
- **It could matter today:** the pool behind Varial Earn holds $28.59M of USDC, 83.3% of it lent out. One depositor holds $13.86M, more than the $3.92M that was free when we scanned it ([scan](analysis/exposure/RESULT.md)).
- **It has run dry before:** between 2026-11-02 and 2026-12-06, that same pool was 99% or more lent out 10 times, with at most $53,450 in it each time and once for 4.5 hours with $0.01 free. In 6 of the 10 it went from under 90% to over 99% in one step, too fast for a 90% guard ([each spell](docs/evidence.md#when-it-ran-dry)).
- **What we did not find:** a mainnet victim. We looked for withdrawals Blend refused that February night and found **0 in 223**, and **0 in 9** while Varial Earn's pool was dry. Our own kill tests say FAIL ([first](killtests/refused-withdrawals/RESULT.md)) and FAIL ([second](killtests/varial-pool/RESULT.md)). We claim the mechanism, not a rescue.
<!-- facts:end -->

## Judges: start here

| Do this | What you will see | Time |
|---|---|---|
| Open the [live app](https://earnguard.vercel.app) and drag the exit line | A real mainnet pool running out of cash on 22 February 2026, and when your guard would have fired | 30 seconds |
| Open **[Check my deposit](https://earnguard.vercel.app/#check)** and type an amount, or paste an address that uses Varial Earn's pool | Whether the cash free on mainnet right now would cover it, and at what point it stops | 30 seconds |
| Press **[Autopilot](https://earnguard.vercel.app/#play)** | A test account deposits, signs one exit order, borrowers rush in, and the money comes back. Real testnet transactions | 2 minutes |
| Press **[Run every attack](https://earnguard.vercel.app/#break)** | You are the keeper, holding real signed orders. Try to steal, resize or replay them | 30 seconds |
| Press **[Try to get out](https://earnguard.vercel.app/#empty)** | A testnet pool with no cash left. Blend refuses the withdrawal; a buyer's signed order gets the deposit out | 30 seconds |
| **[Be the buyer](https://earnguard.vercel.app/#buyer)** | You sign an offer; it is matched with a stuck test depositor in a real testnet transaction. Ask more than they accept and the contract refuses | 1 minute |
| Do the demo by hand, sign, **close the tab**, start the run from another window, and come back | The hosted keeper sent the money back while your page was closed | 3 minutes |
| Run `npm ci && npm run demo` | The whole story on a fresh testnet deployment, no keys or Rust needed | about 3 minutes |

None of these needs a wallet.

## How it works

```
you                              chain                            keeper (anyone)
arm(pool, "90% lent out") ─────▶ guard stores your line
sign one exit order ────────────────────────────────────────────▶ holds the order
                                 pool crosses your line
                                 guard.exit(...) ◀─────────────── submits it, pays the fee
                                   ├─ re-reads the pool, refuses if calm
                                   └─ Blend withdraw ─▶ your wallet
```

You do not have to trust the keeper:

- **The money can only go to you.** Your signature fixes the recipient and the amount.
- **The keeper cannot pick the moment.** The guard re-reads the pool in the same transaction and refuses unless your line is crossed.
- **Each order works once.** Soroban spends its nonce.
- **The guard holds nothing.** No admin, no upgrade path, no custody.

This is one Soroban authorization entry signed ahead of time. It cannot come
from simulation, because the call reverts while the pool is calm, so we build it
by hand ([keeper/order.ts](keeper/order.ts)). More in
[how it works, in detail](docs/how-it-works.md).

## If the pool is already empty

A guard only helps before the cash runs out. For after, there is a second, separate
contract, [Handover](contracts/handover/src/lib.rs). A buyer takes over your
deposit, all in one transaction:

```
buyer's cash ─▶ Blend pool ─▶ you, less the fee
buyer now holds a deposit in the pool, and earns your fee
```

- **You and the buyer sign separately, ahead of time.** Neither has to know the other. Anyone can match two orders.
- **You set the most you will pay.** No buyer can charge more.
- **No fee for nothing.** The contract refuses if Blend would pay your withdrawal itself.
- **All or nothing.** If your cash does not come out, the buyer's does not go in.

<!-- facts:begin handover -->
- **On testnet:** we emptied a Blend pool down to $0.01. A 50.00 USDCx withdrawal was refused on chain, error 1207 ([`bb67b762…5f12`](https://stellar.expert/explorer/testnet/tx/bb67b7626ce6e58b89432d61f803beb2099a33e004de86ebe574107478855f12)). Handed to a buyer, the same depositor kept **49.50 USDCx** and the buyer earned 0.50 ([`b1944cbf…cf48`](https://stellar.expert/explorer/testnet/tx/b1944cbf86e3cc41df03ee64912811d29bc773b3cd6e2d5d7e905e5d3310cf48)).
- **On a local copy of mainnet's real pool,** drained until Blend refuses: a real $265.43 deposit came out as $262.78 at a 1% fee ([test](contracts/handover/tests/mainnet_fork.rs), [result](killtests/swap-exit/RESULT.md)).
- **Misuse:** 9 of 9 other tries with real signed orders were refused by the live contracts with the expected error; the honest handover goes through (simulated 2026-12-30).
<!-- facts:end -->

It needs buyers, and there is no market of them yet. On testnet anyone can
[be one](https://earnguard.vercel.app/#buyer): the site matches your signed offer
with a stuck depositor, who is a test account of ours. The buyer takes on the
pool's risk, and their cash is not locked in advance: if they have spent it, their
order fails. Interest makes it harder the longer a pool stays empty
([limits](docs/how-it-works.md#limits-of-a-handover)).

## Who it is for

| Who | What they get |
|---|---|
| Someone with USDC in Blend, including through Varial Earn | An exit that does not depend on being awake |
| A wallet or app with an earn feature | [The SDK](sdk/README.md): build the order, hand it to a keeper, read exits from the chain |
| Anyone willing to run a keeper | `npm run keeper`; several can hold the same order safely |

At least three other entries in this hackathon also get lenders out early.
[UEddy/Postern](https://github.com/UEddy/Postern) covers five protocols with
many more triggers, for money deposited in its vault.
[ROHANROOSWELT/Postern](https://github.com/ROHANROOSWELT/Postern) is the closest
to this: no custody, one signed exit, a hosted relayer, a cash condition, and a
minimum payout we do not have. [Fire Exit](https://github.com/Johnnn3/fire-exit)
also signs a Blend exit in advance, with smaller backup withdrawals like our
ladder. What we have not seen in them is the handover: a way out once the pool is
already empty. The nearest idea is [Unborrow](https://github.com/momimba/unborrow),
where a dealer pays off a borrower's Blend loan in one transaction; ours is for
the people who lent. The guard's own part is the choice of line (share lent out,
backstop queue, pool on ice, whichever comes first), re-checked by the contract
([side by side](docs/how-it-works.md#prior-art)).

## Do not take our word for it

<!-- facts:begin verify -->
| To check | Do this |
|---|---|
| It's deployed | guard [`CAPOQX6G…QKIG`](https://stellar.expert/explorer/testnet/contract/CAPOQX6GJBOBDJSEXINZ7DEHV2ISYTTKSON6FWZ2FMJERN4YMQTUQKIG) (live app) and [`CCLTEJO6…3TRZ`](https://stellar.expert/explorer/testnet/contract/CCLTEJO6ZR4JSYOJB664EBKO3ZAHMHER2UGWHTWHNXHEJZQRFAQ63TRZ) (recorded run), both running `artifacts/earn_guard.wasm` (hash checked against testnet). CI rebuilds it and compares the bytes. Handover: [`CB7DESOQ…PE27`](https://stellar.expert/explorer/testnet/contract/CB7DESOQBM5LFSMNE5FTHV4QMSI43B4BOO4TM3TNITYLTR5CUXZEPE27) (live app) and [`CAMGBOOH…CJ5X`](https://stellar.expert/explorer/testnet/contract/CAMGBOOHCDK5MSXS5FTBSEXLU7K2AYRN6BFMSYDYTYNXDZQX446BCJ5X) (recorded run), hashes checked too |
| Blend's code is the real one | pool, backstop and factory: 3 of 3 hashes match mainnet ([hashes](docs/evidence.md#same-bytes-as-mainnet)) |
| Arming is cheap | about 0.09 XLM, the median of the last 20 on the live guard, on testnet. The first person on a new guard also pays its storage rent ([costs](docs/evidence.md#what-it-costs)) |
| The mechanism fires | keeper exit [`e52123ed…9479`](https://stellar.expert/explorer/testnet/tx/e52123ed804533e28a3fec413564e8dea43e11b493f862e12750c6d856fd9479) and the twin's refusal [`63fe6e72…f3be`](https://stellar.expert/explorer/testnet/tx/63fe6e724a477cacd9dc21a9a91f147b436043088790b8a99b5e0280875af3be) |
| The keeper cannot misuse an order | `npm run attack`, or *Run every attack* on the live app: 8 of 8 attacks with real signed orders refused by the live contracts with the expected error; the unchanged order goes through (simulated 2026-12-28, nothing sent) |
| It works with a real wallet | the builder's own Varial wallet armed and signed on the live app, and the hosted keeper sent 100.01 USDCx back, twice: [`2d3b4574…54df`](https://stellar.expert/explorer/testnet/tx/2d3b4574164c2c2390c60668b2248327560a4b19e87666cc329ae23bedb154df) and [`590b29fa…3eaf`](https://stellar.expert/explorer/testnet/tx/590b29fa8d6cc5759aac2486f92d37afe9573a622788a01108daf83673023eaf) (2026-12-29, testnet) |
| It works on mainnet's real state | `npm run fork`: Blend's deployed code and real positions, copied from mainnet ledger [66233902](https://stellar.expert/explorer/public/ledger/66233902), run locally with the guard ([what happens](docs/evidence.md#the-first-case)) |
| It keeps working | the [canary workflow](.github/workflows/canary.yml) hands a two-rung order to the live app's keeper, starts a run, and only watches the chain. It starts by itself after every push that passes CI ([first](https://github.com/Dydex/earnguard/actions/runs/52400242367)) and on a schedule GitHub may delay or skip ([first](https://github.com/Dydex/earnguard/actions/runs/52446861584); [every run](https://github.com/Dydex/earnguard/actions/workflows/canary.yml)) |
| Tests pass | `cargo test` (43 tests, 4 of them on a local copy of mainnet; the trip rule is checked over 14,112 edge combinations). Breaking the guard on purpose in 78 ways: the tests caught 72, and four new tests catch the other 6 ([details](docs/security-reviews.md#do-the-tests-notice-when-the-contract-is-broken)) |
| The evidence reproduces | `npm run demo` replays the whole run on testnet; `npm run evidence` re-reads mainnet and rewrites these numbers |
| What a review found | a self-review of each contract, by the AI tool that helped write the code: no way found to take a deposit, and every limit it found is written down. Nobody independent has reviewed it ([docs/security-reviews.md](docs/security-reviews.md)) |
<!-- facts:end -->

## What testers said

We asked people to try the live demo on 31 December 2026 and write down what confused them. Two posted their answers as GitHub issues, and are quoted here with their permission. This is feedback on a testnet demo; nobody has used Earn Guard with real money.

**RaymondAbiola** ([issue #1](https://github.com/Dydex/earnguard/issues/1))

> I tested Autopilot and the buyer flow on the live app. Both worked from start to finish.

> My line was 90%, but the exit happened at about 92%. I wasn't sure which number had triggered it.

**dumbdev** ([issue #2](https://github.com/Dydex/earnguard/issues/2))

> The exit guard makes sense for a large deposit, because the money can only go back to you. I'd wait for an audit, a mainnet version and more than one keeper.

> I wouldn't be a buyer at 1% without knowing how long the cash could be stuck.

**What we changed the same day**

| They told us | Now |
|---|---|
| Autopilot could skip the run when the shared pool was already past the line | It calms the pool before you sign, and the pool's own reset is more reliable |
| Nothing warned you that the pool was already past your line | A warning shows next to the slider |
| It was unclear whether 90% or 92% triggered the exit | The result gives your line and the level the pool reached |
| The buyer's risk was easy to miss | It is right above the button |
| The main button only scrolled down | It starts Autopilot |
| Terms such as "backstop" and "burner key" were not explained | The demo explains them in plain words |

**Not solved:** there is still no outside audit, no mainnet version and only one hosted keeper. Nobody can tell a buyer how long their cash would be stuck.

## What it does not do

- **First out, not guaranteed out.** It gets you out early. It cannot create cash. If less is free than you hold, a ladder of smaller orders takes what is there. Once nothing is free, only a handover to a willing buyer helps.
- **It needs a keeper.** The live app relies on one, ours. Anyone can run another.
- **Someone rich enough can trigger it.** A large lender can push the pool past your line and back. You get your own money early, and they gain nothing.
- **No minimum payout.** If Blend writes down bad debt first, you get your share of what is left.
- **It moves the run earlier** for guarded users, as an attentive depositor already does by hand.
- **No users yet, no mainnet deployment, no audit** ([our self-review](docs/security-reviews.md)).
- **The testnet pool is ours.** It runs Blend's mainnet contract code, with test tokens, a demo price feed and one demo borrower ([real vs mocked](docs/how-it-works.md#real-vs-mocked)).

## Built during the hackathon

<!-- facts:begin glance -->
All code was written inside the window: first commit `08f9441` on 2026-12-24, with commits on 2026-12-24, 2026-12-27, 2026-12-28, 2026-12-29, 2026-12-30, 2026-12-31.
Live guard [`CAPOQX6G…QKIG`](https://stellar.expert/explorer/testnet/contract/CAPOQX6GJBOBDJSEXINZ7DEHV2ISYTTKSON6FWZ2FMJERN4YMQTUQKIG), pool [`CBU3BACU…FNL4`](https://stellar.expert/explorer/testnet/contract/CBU3BACU7SV6KPB4FYNNSRISUPLE6GO3LQTQRSPH3YLZRAGFW52MFNL4), on Stellar testnet; mainnet is only read.
Blend and Varial Earn are named because the guard acts on their pool. They are not partners.
<!-- facts:end -->

The only earlier code is Blend's own MIT-licensed wasm in
[vendor/blend-v2](vendor/blend-v2).

## Run it

Node ≥ 22.18. Rust is only needed for the contract tests.

```sh
npm ci
npm run demo       # a fresh testnet deployment, played end to end
npm run app        # the live app, on http://localhost:8787
npm run attack     # try to misuse real signed orders on the live guard (simulated)
npm run handover   # empty a testnet pool, then get a depositor out through a buyer
npm run offer      # buy part of a stuck deposit through the live site's API, with a fresh account
npm run handover:check  # try to misuse the signed handover orders (simulated)
npm run test:app   # the hosted keeper's loop, the replay and the deposit check
cargo test         # both contracts, against Blend's real v2 wasm
npm run evidence   # re-read mainnet and rewrite the numbers here and in docs/evidence.md
```

Not affiliated with or endorsed by Blend, Varial or the Stellar Development
Foundation. MIT; the wasms in `vendor/blend-v2` are © Blend, MIT.
