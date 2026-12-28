# Submission form drafts

Fill numbers from [facts.json](../facts.json) on the day of submission
(`npm run evidence` first). Keys are shown as `{key}`.

## Project name

Earn Guard

## One-line description

Stop-loss orders for Blend deposits on Stellar: sign once, and when the pool
runs short of cash a keeper sends your deposit back to your own wallet.

## The problem

On 22 February 2026, YieldBlox's USDC reserve on mainnet passed 90% lent out
with `{yieldblox.cross_free}` free. A 90% guard would have fired
`{yieldblox.minutes_line_to_99}` minutes before the reserve passed 99%; it fell
to `{yieldblox.lowest_free}` behind `{yieldblox.lowest_free_supplied}` of
deposits. That is enough for the first people out, not for everyone, and the
cash came back later that night.

## What it does

A Blend depositor, including one using Varial Earn, arms a policy (exit at a
utilization level, at a backstop withdrawal queue level, or when the pool goes
on ice) and signs one Soroban authorization entry for a withdrawal to
themselves. Any keeper can submit it. The guard contract re-reads the pool in
the same transaction and refuses unless the policy has tripped; the signature
fixes the amount and the recipient, and the order works once. The live app's
keeper holds the order and watches the pool, so the depositor can close the
page. Anyone can try to misuse real signed orders on the same page.

## How it was built

Soroban contract in Rust (soroban-sdk 25), tested against Blend's real v2
wasm, which is byte-identical to the mainnet v2.1 contracts. A TypeScript
keeper and order builder on @stellar/stellar-sdk 17. A one-command testnet
demo. A web playground (Vite) on Vercel, whose keeper holds each order as a
queue message and retries it until it fires. A facts
file and evidence writer that regenerate every number in the README from the
chain.

## Challenges

- The exit order cannot come from simulation, because `exit` reverts while the
  pool is calm. We build the authorization tree by hand
  ([keeper/order.ts](../keeper/order.ts)).
- Our first `exit` always withdrew "everything" from both of Blend's buckets.
  Blend refuses a withdrawal from an empty bucket (error 1217), which is the
  normal case for Varial Earn users, who only hold collateral. `exit` now takes
  two amounts and leaves a zero one out (`plain_supply_bucket_is_withdrawn_too`).
- We expected to find depositors refused on mainnet during the YieldBlox drain.
  The kill test, with its criterion committed before the run, says
  `{killtest.verdict}`; the README states the problem as a mechanism, not as a
  measured loss, until a refusal is found.

## Links

- Live app: `{playground.url}`
- Repo: github.com/Dydex/earnguard (public at submission)
- Exit transaction: `{demo.tx.keeper_exit_alice}` · refused twin: `{demo.tx.bob_withdraw_refused}`

## Glossary

| term | meaning | avoid |
|---|---|---|
| depositor | someone with USDC supplied to a Blend pool | "lender" in user-facing text; "user" when ambiguous |
| exit order | the signed authorization entry for one self-only withdrawal | "transaction" (it is not one until submitted) |
| guard | the Earn Guard contract | "vault" (it holds nothing) |
| arm / disarm | store / remove a depositor's policy | "subscribe" |
| tripped | a policy condition is met on chain | "triggered by the keeper" (the chain decides) |
| keeper | anyone who submits exit orders | "operator", "bot owner" |
| refused | Blend rejected a withdrawal, error 1207 | "stuck forever", "lost" |
| on ice | Blend pool status 2–5: no new borrowing | "frozen" unless status is frozen |
