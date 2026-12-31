// node --test keeper/headroom.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { SorobanDataBuilder } from "@stellar/stellar-sdk";
import { withHeadroom } from "./headroom.ts";

test("limits and the fee ceiling leave at least 15% of room", () => {
  // The numbers of the transaction that failed: it needed 2,184,488.
  const transactionData = new SorobanDataBuilder().setResources(2_184_471, 0, 320).setResourceFee("1453233");
  const { resources, resourceFee } = withHeadroom({ transactionData } as any).transactionData.build();
  assert.equal(resources.instructions, 2_512_142);
  assert.ok(resources.instructions > 2_184_488);
  assert.equal(resources.diskReadBytes, 0);
  assert.equal(resources.writeBytes, 368);
  assert.equal(BigInt(resourceFee), 1_671_217n);
});
