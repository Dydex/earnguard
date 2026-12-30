# Kill test 3: result

**Pass.** Criterion: [CRITERION.md](CRITERION.md), committed before the first
run. First run with a throwaway contract; these numbers are from the real one,
`contracts/handover`, in [its fork test](../../contracts/handover/tests/mainnet_fork.rs).
Raw output: [output.txt](output.txt).

The pool is a local copy of mainnet's Fixed v2.1 USDC reserve, drained until
Blend refuses. The depositor is a real position of $265.43.

1. The depositor's own withdrawal is refused: Blend error 1207.
2. With a buyer paying in, the same deposit comes out in one transaction.
3. The depositor keeps $262.78, which is the deposit less the 1% fee.
4. A buyer who brings half the cash is refused, and keeps all of it.
5. Interest makes it harder. Once borrowers owe more than all deposits
   together, the buyer must also pay in that gap for the whole pool, as a
   deposit of their own: about $67,000 after one empty day and $468,000 after
   seven, on a $24M reserve.

Authorization is mocked in the fork test, because nobody here holds the
mainnet keys. The signatures are tested in `contracts/handover/src/test.rs`
and on testnet.
