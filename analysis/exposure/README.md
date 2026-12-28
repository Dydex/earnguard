# Depositor exposure: who is behind the free cash in Fixed v2.1

Written 2026-12-28, before the first run.

## Question

The Fixed v2.1 USDC reserve (the pool Varial Earn deposits into) had $27.71M
supplied and $3.91M free to withdraw at ledger 66232502. How is the $27.71M
spread across depositors, and how many of the largest depositors would it take
to withdraw all of the free cash?

## Method

1. `scan.py <date>` reads every ledger of one UTC day from the AWS public
   Stellar archive and records each address whose `Positions` entry in the pool
   was created or changed that day. Blend writes that entry on every supply,
   withdraw, borrow, repay and liquidation fill, so any depositor who acted in
   the window is found.
2. `merge.ts` takes the union of those addresses and reads each one's current
   `Positions` entry from mainnet RPC (`getLedgerEntries`), plus the USDC
   reserve's `b_rate`, `b_supply` and `d_supply`. A depositor's USDC is
   (supply + collateral b-tokens in the USDC reserve) × `b_rate`.
3. Coverage is the sum of the found depositors' b-tokens divided by the
   reserve's `b_supply`. Depositors who did not act inside the window are
   missing, and coverage says how much that matters.

Runs on GitHub Actions (`.github/workflows/exposure.yml`), one job per day, so
the full scan downloads on runners rather than on a laptop.

## What we report, whatever comes out

- number of USDC depositors, total found, and coverage
- the largest 1, 5, 10 and 25 depositors' share
- K: the smallest number of the largest depositors whose USDC exceeds the free
  cash today, and what the remaining depositors hold
- how many depositors hold under $1,000 and under $10,000
- added before the first complete run (same day): the USDC reserve's
  utilization over the window, from every `ResData` change. Hours at or above
  85, 90, 95 and 99%, and the peak. This says whether a 90% guard would have
  fired at all in that window, and how often.
- added after the complete run (same day), having seen the data: the reserve
  held under $1M until 11 December 2026, so utilization is also reported for
  the period since it passed $1M. The whole-window figures stay in RESULT.md.

The same scanner, pointed at the YieldBlox pool for 21–23 February 2026, gives
that pool's reserves ledger by ledger through the drain: how long they took
to go from 90% to 100% utilization, which is the time a guard had to act.

## What each result changes

- If K is small (a handful of depositors can take all free cash), the README
  states it as the exposure: those who move first are paid, and everyone else
  waits on borrowers. This is the market-fit case for a guard that moves early.
- If K is large (free cash covers most depositors), the README says the pool is
  not concentrated and the guard's case rests on the mechanism alone.
- If coverage is under 90%, the result is reported with that coverage, and the
  window is widened before any claim is made from it.

No address is singled out in the README; the full list is in the results for
anyone who wants to check the arithmetic.
