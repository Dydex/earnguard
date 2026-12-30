// The one extra mainnet entry the Handover fork test needs: Circle's USDC
// issuer account. The token contract reads its flags the first time a new
// contract receives USDC. Same line format as scripts/fork-snapshot.ts.
//
//   node scripts/fork-issuer.ts

import { mkdirSync, writeFileSync } from "node:fs";
import { Asset, Keypair, Networks, rpc, xdr } from "@stellar/stellar-sdk";

const RPC = "https://mainnet.sorobanrpc.com";
const ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const OUT = "contracts/handover/tests/fixtures/usdc-issuer.txt";

// The contract id is a hash of the asset code and issuer, so this proves the
// account above really is the issuer behind the pool's USDC.
if (new Asset("USDC", ISSUER).contractId(Networks.PUBLIC) !== USDC) throw new Error("wrong issuer");

const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(ISSUER).xdrAccountId() }));
const { entries, latestLedger } = await new rpc.Server(RPC).getLedgerEntries(key);
if (entries.length !== 1) throw new Error("issuer account not found");
const [e] = entries;
mkdirSync("contracts/handover/tests/fixtures", { recursive: true });
writeFileSync(OUT, `${key.toXDR("base64")} ${e.val.toXDR("base64")} ${e.lastModifiedLedgerSeq} 0\n`);
console.log(`ledger ${latestLedger}: issuer flags ${(e.val as any).account.flags} (1 required, 2 revocable, 4 immutable, 8 clawback) -> ${OUT}`);
