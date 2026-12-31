// Vercel entries for the playground. scripts/build-vercel.ts bundles this file
// into two Node functions with the same code:
//   api      serves /api/*
//   keeper   has no public URL; Vercel Queues calls it for each job on the
//            "keeper-jobs" topic (app/watch.ts). The build picks it by
//            setting EG_ENTRY=keeper on that function.
//
// The deployment's public addresses come from deployments/playground.json.
// The three testnet keys it signs with come from environment variables, so
// they never enter the repository:
//   EG_DEPLOYER_SECRET   issuer of the demo USDCx/COLLx and pool admin
//   EG_BORROWER_SECRET   the borrower moved by the stress buttons
//   EG_KEEPER_SECRET     pays fees for exits

import type { IncomingMessage, ServerResponse } from "node:http";
import { QueueClient } from "@vercel/queue";
import deployment from "../deployments/playground.json" with { type: "json" };
import market from "../deployments/market.json" with { type: "json" };
import type { Deployment } from "../scripts/lib/stack.ts";
import { playground } from "./core.ts";
import type { Dispatch, Job } from "./watch.ts";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

const TOPIC = "keeper-jobs";
// Jobs stay with the deployment that queued them, so orders signed before a
// redeploy are still held by the old one. (The SDK's `Queue`, which would
// follow the newest deployment, is refused for this project.)
let queue: QueueClient | null = null;
const jobs = () => (queue ??= new QueueClient({ region: process.env.VERCEL_REGION ?? "iad1" }));

const dispatch: Dispatch = async (job, delaySeconds) => {
  await jobs().send(TOPIC, job, { delaySeconds, idempotencyKey: `${job.id}:${job.hop}` });
};

let app: ReturnType<typeof playground> | null = null;
const getApp = () =>
  (app ??= playground(
    {
      d: deployment as unknown as Deployment,
      deployer: need("EG_DEPLOYER_SECRET"),
      borrower: need("EG_BORROWER_SECRET"),
      keeper: need("EG_KEEPER_SECRET"),
      market: market.contracts,
    },
    dispatch,
  ));

async function api(req: IncomingMessage, res: ServerResponse) {
  // config.json rewrites /api/<path> to /api?__path=<path>; put the path back.
  const u = new URL(req.url ?? "/", "http://x");
  const sub = u.searchParams.get("__path");
  if (sub !== null) req.url = `/api/${sub}`;
  let a: ReturnType<typeof playground>;
  try {
    a = getApp();
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    return res.end(JSON.stringify({ error: (e as Error).message }));
  }
  if (!(await a.api(req, res))) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  }
}

// A step that throws (RPC trouble) is delivered again 10 s later. The queue
// SDK's own Node handler needs req.body and res.status helpers, which a
// Build Output function does not get, so its web handler is used instead.
function keeper() {
  const handle = jobs().handleCallback<Job>((job) => getApp().work(job), { visibilityTimeoutSeconds: 120, retry: () => ({ afterSeconds: 10 }) });
  return async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, String(v));
    const body = req.method === "POST" ? Buffer.concat(chunks) : undefined;
    const r = await handle(new Request("https://queue.internal/keeper", { method: req.method, headers, body }));
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(await r.text());
  };
}

export default process.env.EG_ENTRY === "keeper" ? keeper() : api;
