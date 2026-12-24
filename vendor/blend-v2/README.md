# Blend v2 wasms

Copied unchanged from the `blend-contract-sdk` 2.25.0 crate
(https://github.com/blend-capital/blend-contract-sdk, MIT, see LICENSE).
The testnet deploy script installs these so the demo runs the same code as
mainnet.

| file | sha256 | mainnet v2.1 contract running the same bytes |
|---|---|---|
| pool.wasm | a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e | Fixed pool CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO (Varial Earn) |
| backstop.wasm | c1f4502a757e25c611f5a159bc1ab0eef64085adac6c68123dca66e87faffbc2 | Backstop CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ |
| pool_factory.wasm | 31328050548831f63d2b72e37bcfd0bb7371b7907135755dbe09ed434d755ca9 | Pool factory CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL |
| emitter.wasm | 438a5528cff17ede6fe515f095c43c5f15727af17d006971485e52462e7e7b89 | Emitter CCOQM6S7ICIUWA225O5PSJWUBEMXGFSSW2PQFO6FP4DQEKMS5DASRGRR |
| comet.wasm | 5d721fa580714291f6846fc01738e86d70acb47e449ea75312e272a0f7436dd8 | (testnet BLND:USDC backstop token only) |

Check a mainnet contract yourself:

```sh
stellar contract fetch --id CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO \
  --rpc-url https://mainnet.sorobanrpc.com \
  --network-passphrase "Public Global Stellar Network ; September 2015" -o pool.wasm
sha256sum pool.wasm
```
