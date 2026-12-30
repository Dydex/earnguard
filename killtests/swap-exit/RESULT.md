# Kill test 3: result

Criterion: [CRITERION.md](CRITERION.md), committed before the run.
Test: `contracts/earn-guard/tests/swap_exit.rs`. Output: `output.txt`.
Authorization is mocked, as in the mainnet fork test.

See the output for 1 to 4. For 5: interest can push what borrowers owe above
all deposits. The buyer must then also put in that gap, for the whole pool,
as a deposit of their own. It is about $67,000 after one empty day and
$468,000 after seven, on a $24M reserve.
