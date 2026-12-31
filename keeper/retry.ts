// Repeat a request the public RPC dropped. Shared by the web page, the hosted
// keeper and the scripts.

import type { rpc } from "@stellar/stellar-sdk";

/** One line about anything thrown. The RPC client throws its server's error
 * as a plain `{ code, message }` object, not an Error. */
export function errorText(e: unknown): string {
  const m = (e as { message?: unknown } | null)?.message;
  return (typeof m === "string" ? m : typeof e === "string" ? e : (JSON.stringify(e) ?? String(e))).split("\n")[0];
}

// "failed to fetch" is Chrome, "load failed" is Safari, "NetworkError" is Firefox.
const DROPPED = /fetch failed|failed to fetch|load failed|socket|network|timeout|timed out|ECONN|EAI_AGAIN|ENOTFOUND|status code (429|5\d\d)|-32603|queue full|retry later/i;

/**
 * Ask again when the public RPC drops a request, is too busy ("preflight queue
 * full; retry later"), or answers with an internal
 * error (-32603). All of these are safe to repeat: the same signed
 * transaction can only land once.
 */
export function retryDropped(s: rpc.Server, tries: number, waitMs = 1_000): void {
  for (const name of ["_getTransaction", "getTransaction", "sendTransaction", "simulateTransaction", "getLatestLedger", "getLedgerEntries", "_getLedgerEntries"]) {
    const raw = (s as any)[name];
    if (typeof raw !== "function") continue;
    (s as any)[name] = async (...a: unknown[]) => {
      for (let i = 1; ; i++) {
        try {
          return await raw.apply(s, a);
        } catch (e: any) {
          if (i >= tries || !DROPPED.test(`${e?.code} ${errorText(e)}`)) throw e;
          await new Promise((r) => setTimeout(r, waitMs * i));
        }
      }
    };
  }
}
