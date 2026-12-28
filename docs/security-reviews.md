# Security reviews

Status, 2026-12-28: **no review round was run and there is no paid audit.**
The entry was built in the last days of the hackathon window, under the
"less than 48 hours" cut tier, where review rounds are optional. This file
says so instead of leaving it out. The attack table below is what the
contract's own tests prove; it is not a substitute for a review.

| Round | Commit reviewed | Findings | Fixed | Stated as limits |
|---|---|---|---|---|
| none | – | – | – | – |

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
