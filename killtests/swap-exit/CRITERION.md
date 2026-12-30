# Kill test 3: can a buyer take over a deposit when the pool is empty?

Written before the run. State: the local copy of mainnet's Fixed v2.1 USDC
reserve used by `tests/mainnet_fork.rs`, drained until Blend refuses.

PASS needs all of these, against Blend's deployed pool code, unmodified:

1. A plain full withdrawal by a real depositor is refused (1207).
2. In one contract call, a buyer supplies cash and the same depositor
   withdraws their whole position, paying the buyer a 1% fee.
3. The depositor ends with 99% of the position (within $0.01), and has no
   position left; the buyer holds the deposit.
4. If the depositor's withdrawal fails, the buyer's supply is undone.
5. It still works after a day of interest with the pool empty.

Any failure of 1 to 4 is FAIL and the idea is dropped. A failure of 5 is
recorded, with how much extra cash the buyer must supply.
