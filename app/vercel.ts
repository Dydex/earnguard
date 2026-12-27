// Vercel entry for the playground API. scripts/build-vercel.ts bundles this
// file into one Node function that serves /api/*.
//
// The deployment's public addresses come from deployments/playground.json.
// The three testnet keys it signs with come from environment variables, so
// they never enter the repository:
//   EG_DEPLOYER_SECRET   issuer of the demo USDCx/COLLx and pool admin
//   EG_BORROWER_SECRET   the borrower moved by the stress buttons
//   EG_KEEPER_SECRET     pays fees for exits

import type { IncomingMessage, ServerResponse } from "node:http";
import deployment from "../deployments/playground.json" with { type: "json" };
import type { Deployment } from "../scripts/lib/stack.ts";
import { playground } from "./core.ts";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

let app: ReturnType<typeof playground> | null = null;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  // config.json rewrites /api/<path> to /api?__path=<path>; put the path back.
  const u = new URL(req.url ?? "/", "http://x");
  const sub = u.searchParams.get("__path");
  if (sub !== null) req.url = `/api/${sub}`;
  try {
    app ??= playground({
      d: deployment as unknown as Deployment,
      deployer: need("EG_DEPLOYER_SECRET"),
      borrower: need("EG_BORROWER_SECRET"),
      keeper: need("EG_KEEPER_SECRET"),
    });
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: (e as Error).message }));
  }
  if (!(await app.api(req, res))) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  }
}
