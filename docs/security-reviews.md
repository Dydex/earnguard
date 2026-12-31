# Security reviews

Status, 2026-12-30: **no independent review and no paid audit.** Each contract
had one self-review: a read of the whole contract by the AI coding tool that also
helped write it, so it can share the author's blind spots.

| Round | Code reviewed | Findings | Fixed | Stated as limits |
|---|---|---|---|---|
| Self-review, 2026-12-28 | [lib.rs](../contracts/earn-guard/src/lib.rs), the version that is live on testnet | 6 | 0 | 6 |
| Self-review, 2026-12-30 | [handover/lib.rs](../contracts/handover/src/lib.rs), [below](#handover) | 7 | 2 | 5 |

## What the self-review found

It looked for a way to send a deposit to anyone but its owner, or to fire an
order with the pool calm, and found none. It found six limits. None is fixed:
the contract has no upgrade function, and each fix changes the order format.

| # | Finding | What it costs a depositor | Status |
|---|---|---|---|
| 1 | **The line can be crossed on purpose.** A lender with enough of the pool can withdraw, submit your order, and deposit again. | You are sent home early and stop earning interest. The attacker is paid nothing. | Limit, shown by `a_large_lender_can_cross_the_line_on_purpose_but_gains_nothing` |
| 2 | **No minimum payout.** `exit` returns what Blend paid but does not compare it with a floor. After a bad-debt write-down, an order pays the reduced amount. | You may be paid out at a loss you would rather have waited on. | Limit |
| 3 | **An order is not tied to the policy it was signed under.** If you disarm and arm again, an old order that has not been used or expired works again, under the new line. | An exit you thought was cancelled can fire. It still pays only you. | Limit: let old orders expire before arming again |
| 4 | **The pool's code is not pinned.** When you arm, the guard checks that Blend's factory deployed the pool, not which code it runs. | None today: Blend's v2 pool wasm does not import Soroban's code-update function (`update_current_contract_wasm`), so a pool cannot replace its own code. | Limit, for any future factory |
| 5 | **Dust keeps a policy alive.** The policy clears only when the position is exactly empty, so a ladder that leaves interest behind stays armed. | A little storage rent. Unused orders stay valid until they expire. | Limit |
| 6 | **The keeper is not paid.** Whoever submits the order pays its fee. | If no one is willing to, nothing happens. | Limit |

## Handover

The review looked for a way to take either side's money, charge a fee nobody
agreed to, or leave cash in the contract, and found none.

| # | Finding | Status |
|---|---|---|
| 1 | A seller with a tiny deposit could lock a buyer's whole lot into an empty pool for a tiny fee. | Fixed before deployment: the buyer signs `min_take` (`a_tiny_seller_cannot_lock_a_buyers_whole_lot`) |
| 2 | The same account on both sides failed with a confusing host error. | Fixed before deployment: checked first, `BadTerms` (`bad_terms_are_refused`) |
| 3 | A large lender can empty the pool on purpose, so that a seller counts as stuck. | Limit: costs the seller at most the fee they signed |
| 4 | The fee is taken on the whole amount, even if the pool could have paid part of it. | Limit |
| 5 | An order cannot be cancelled before it expires. | Limit: withdraw, or move the cash |
| 6 | The buyer's cash is not reserved, so an order can fail when it is needed. | Limit |
| 7 | Very close to 100% lent out (within one ten-millionth of deposits), the contract can say "stuck" when Blend would still pay. | Limit: costs at most the signed fee (`stuck_agrees_with_blend_around_the_edge`) |

| Attack | Result | Proof (test) |
|---|---|---|
| Change any term either side signed | refused by Soroban auth | `no_signed_term_can_be_changed` |
| Use a signature outside `fill` | refused by Soroban auth | `a_signature_is_useless_outside_fill` |
| Charge more than the seller's limit | refused, `FeeTooHigh` (#2) | `the_seller_never_pays_more_than_they_signed` |
| Take a fee while Blend would still pay | refused, `NotStuck` (#1) | `no_fee_is_taken_while_blend_still_pays` |
| Bring too little cash | refused by Blend (1207); nothing changes | `a_lot_that_is_too_small_changes_nothing` |
| Point it at a fake pool | refused, `UnknownPool` (#5) | `only_pools_from_the_factory` |
| Leave or create money in rounding | none, for every fee and size tried | `money_is_conserved_for_every_fee_and_size` |

Do its tests notice when it is broken? We broke it by hand in 15 ways (each check
removed or shifted by one, either signature dropped, the fee doubled or kept) and
the tests catch all 15. The first try showed one gap: coins sent to the contract
by mistake could have been paid out unnoticed. The contract was right; we added
`stray_coins_in_the_contract_are_not_paid_out`. This was a chosen list, not the
automatic tool used for the guard below.

### The hosted matcher ("Be the buyer")

[app/market.ts](../app/market.ts) signs for a testnet account with its own key, so
we looked at what a stranger can make it do. It runs on testnet only.

| Attempt | Result |
|---|---|
| Ask a higher fee, or change an offer after signing it | refused by the contract (`npm run offer` tries both on the live site) |
| Send the same offer twice | refused: the signature works once (`npm run offer`) |
| Pay cash into the pool so nothing counts as stuck | the depositor withdraws it before the next sale |
| Two offers at the same moment | both matched, one after the other |
| Malformed, oversized or foreign offers | refused before any network call ([test](../app/market.test.ts)) |
| Buy many times to use up the test deposit | possible, 100 test USDCx at a time; the page then says "sold out" |

## Do the tests notice when the contract is broken?

[cargo-mutants](https://mutants.rs) makes one small change to the contract at a
time and checks that some test fails. It ran on GitHub on 2026-12-28
([run](https://github.com/Dydex/earnguard/actions/runs/52400146934), marked
failed because mutants were missed):

| Changes tried | Did not compile | Caught | Missed |
|---|---|---|---|
| 89 | 11 | 72 | 6 |

The six it missed were gaps in the tests, not bugs in the contract: how long
storage is kept alive (3), switching the backstop trigger off (1), clearing the
policy when both buckets hold the same amount (1), and interest owed by
borrowers (1). We added four tests, then tried those six changes again on a
laptop: all six are caught. The contract did not change.

## Attacks the tests cover

Each attack is judged by what the attacker gains. Because the signed exit
order fixes `from`, `spender` and `to` to the depositor, no attack in this
table can move the depositor's money anywhere but back to the depositor, so
the attacker's profit is 0 in every row. Tests are in
[contracts/earn-guard/src/test.rs](../contracts/earn-guard/src/test.rs) and
run against Blend's real v2 wasm (`cargo test`).

| Attack | Result | Proof (test) |
|---|---|---|
| Keeper submits the order while the pool is calm | refused, `NotTripped` (#2) | `calm_pool_refuses_exit` |
| Anyone calls `exit` without the depositor's signature | refused by Soroban auth | `exit_needs_the_users_signature` |
| Keeper changes the amount in a signed order | refused by Soroban auth | `signed_entry_cannot_be_resized_or_reused_for_someone_else` |
| Keeper reuses one depositor's signed entry for another depositor | refused by Soroban auth | `signed_entry_cannot_be_resized_or_reused_for_someone_else` |
| Keeper replays an order that already fired, even after the depositor re-arms | refused | `exits_to_user_when_utilization_trips`; on testnet `npm run demo` step 8 shows the nonce error (`Error(Auth, ExistingValue)`) |
| Keeper submits after the depositor disarmed | refused, `NotArmed` (#1) | `disarm_voids_a_signed_entry` |
| Depositor arms against a contract posing as a Blend pool | refused, `UnknownPool` (#5): `arm` asks the Blend pool factory `is_pool` | `rejects_pools_outside_the_deployment_and_bad_thresholds` |
| Utilization threshold outside 1–9,999 bps, backstop threshold outside 1–10,000 bps, or zero/negative amounts | refused, `BadThreshold` (#3) / `BadAmount` (#4) | `rejects_pools_outside_the_deployment_and_bad_thresholds`, `bad_amounts_rejected` |

Eight attacks on real signed orders also run against the live testnet
contracts: `npm run attack`, or *Run every attack* on the live app
([app/attacks.ts](../app/attacks.ts)). They are simulations. A control sends
an unchanged order the same way and must go through, so a refusal comes from
what the attack changed.

## What the tests do not cover (stated limits)

- **No keeper, no exit.** If nobody submits the order, nothing happens. The
  order is permissionless, so any keeper can run it, but the entry does not
  ship a keeper network.
- **A late keeper can lose the race.** The exit is a withdrawal like any
  other. If free cash is already smaller than the position, a full exit
  fails; smaller orders signed as a ladder still go through
  (`smaller_tranche_still_exits_when_liquidity_is_short`,
  `ladder_of_orders_fires_in_turn_and_disarms_when_empty`). Since
  2026-12-28 the policy stays armed until the position is empty, so a
  ladder's later rungs are not stranded by the first.
- **Order lifetime.** A signed order is valid until the ledger it was signed
  for; the network caps that at `max_entry_ttl` (about 180 days).
- **The guard trusts Blend's own state.** It reads utilization, the backstop
  queue and pool status from the pool and backstop that the Blend factory
  deployed. A bug in Blend itself is out of scope.

## Playground API (testnet only)

The hosted playground signs with three testnet keys held as Vercel
environment variables. What a visitor can do with it:

| Abuse | Effect | Handling |
|---|---|---|
| Spam the faucet | mints more test USDCx | testnet only; the issuer is a demo key |
| Move the shared pool with the stress buttons | other visitors see the move | set back to calm after about four minutes; stated on the page and in the README |
| Fill the hosted keeper with orders (`/api/orders`) | uses up the free queue quota | an order needs an armed policy behind it, at most 5 per request, and is checked less often as it ages; there is no rate limit |
| Post orders to `/api/keeper` | the keeper pays a testnet fee per exit | orders must name the playground's guard and pool; the guard refuses anything not tripped and signed |
