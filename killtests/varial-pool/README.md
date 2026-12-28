# Kill test 2: was anyone refused when Varial Earn's own pool ran dry?

Status: criterion written 2026-12-28, before the run. The result goes in
RESULT.md whatever it says. The [first kill test](../refused-withdrawals/README.md)
looked at YieldBlox in February and found no refusal.

## Question

Our [depositor scan](../../analysis/exposure/README.md) shows that the USDC
reserve of Blend's Fixed v2.1 pool, the one Varial Earn deposits into, was at
99% utilization or more in ten separate spells between 2 November and 6
December 2026 ([spells.json](../../analysis/exposure/spells.json)). The pool
was small then, about $50,000. Did a depositor ask for their money during one
of the long spells and get refused on chain?

We knew the utilization when we chose the windows. We had not looked at any
transaction in them.

## Windows

The six longest spells: every ledger from the first at 99% or more up to the
one where it fell below.

| window | ledgers | UTC | minutes |
|---|---|---|---|
| nov02a | 65263838 – 65267113 | 2026-11-02 07:36 – 12:09 | 273 |
| nov02b | 65267470 – 65267753 | 2026-11-02 12:38 – 13:02 | 24 |
| nov10a | 65407688 – 65408006 | 2026-11-10 15:28 – 15:54 | 27 |
| nov10b | 65412432 – 65413485 | 2026-11-10 22:03 – 23:31 | 88 |
| dec03 | 65798913 – 65801120 | 2026-12-03 06:51 – 09:55 | 184 |
| dec06 | 65854681 – 65855300 | 2026-12-06 12:19 – 13:11 | 52 |

The four spells of under eight minutes are left out.

## Pass criterion (fixed before the run)

- **PASS:** at least one transaction in these windows fails on chain with
  `Error(Contract, #1207)` in a `submit` on this pool that contains a withdraw
  request (`Withdraw` = 1 or `WithdrawCollateral` = 3).
- **FAIL:** none does.
- **INCOMPLETE:** ledgers are missing and no refusal was found.

There is no control window: Blend returns 1207 on a withdrawal only when it
would take utilization to 100%, so a calm pool cannot produce one.

## What each result changes

- PASS: the refusals are cited with their transaction links, and with how small
  the pool was.
- FAIL: the README keeps saying we found no refused depositor. The spells still
  show that the cash ran out, not that anyone was hurt.

## Known bias

As in the first test: wallets simulate before sending, so most refusals never
reach the chain. A count is a floor.

## Run

The `killtest-varial` workflow, one job per window, then `summarize.py`.
