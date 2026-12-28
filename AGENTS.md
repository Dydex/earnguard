# AGENTS.md

Earn Guard: conditional, self-only exit orders for Blend v2 depositors on
Stellar. See README.md for the design.

## Run it

```sh
npm install
npm run demo        # the one command: full testnet scenario, ~3 min, no keys needed
```

Expected end state: the keeper exits Alice at 92% utilization
("Alice's wallet: 0.00 -> 50.00 USDCx"), Bob's withdrawal is refused with
Blend InvalidUtilRate (1207), and the replayed order fails because its nonce
is spent. Exit code 0.

## Other checks

```sh
npm run snapshot    # read-only guard check against the live mainnet pool
npm run attack      # misuse real signed orders on the live guard (simulated, no keys)
npm run test:app    # unit tests of the hosted keeper loop and the replay
npm run typecheck   # tsc over scripts/ and keeper/
cargo test          # contract tests, needs Rust + wasm32v1-none target for builds
npm run build:contracts   # rebuild artifacts/*.wasm
```

## Notes for agents

- Node >= 22.18 runs the .ts files directly (type stripping). Only
  erasable TypeScript syntax is allowed: no enums, no parameter properties.
- stellar-sdk 17 decodes XDR into plain fields (`entry.val.configSetting`),
  not accessor methods.
- The testnet RPC is https://soroban-testnet.stellar.org. Override it with
  RPC_URL. Override the mainnet RPC with MAINNET_RPC_URL.
- Never point the demo oracle at a pool holding real funds.
