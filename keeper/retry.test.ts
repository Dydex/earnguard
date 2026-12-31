// node --test keeper/retry.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import { retryDropped } from "./retry.ts";

const failing = (message: string, times: number) => {
  const s = { calls: 0, sendTransaction: async () => { if (++s.calls <= times) throw new Error(message); return "sent"; } };
  retryDropped(s as unknown as rpc.Server, 4, 0);
  return s;
};

test("a request dropped in Chrome, Safari, Firefox or Node is sent again", async () => {
  for (const m of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource.", "fetch failed"]) {
    const s = failing(m, 2);
    assert.equal(await s.sendTransaction(), "sent");
    assert.equal(s.calls, 3);
  }
});

test("it gives up after the last try, and never repeats a real refusal", async () => {
  const gone = failing("Failed to fetch", 99);
  await assert.rejects(gone.sendTransaction());
  assert.equal(gone.calls, 4);
  const refused = failing("Error(Contract, #2)", 99);
  await assert.rejects(refused.sendTransaction());
  assert.equal(refused.calls, 1);
});
