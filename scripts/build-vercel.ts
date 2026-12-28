// Build the playground for Vercel (Build Output API v3).
//
//   npm run vercel-build
//
// Output in .vercel/output:
//   static/              the web UI (vite build), including /wasm/*.wasm
//   functions/api.func/  one Node function serving /api/*, bundled from
//                        app/vercel.ts. The bundle sits at scripts/lib/ inside
//                        the function so the wasm paths in scripts/lib/stack.ts
//                        (../../vendor, ../../artifacts) resolve unchanged.
//   functions/keeper.func/  the same bundle, started as the queue consumer
//                        (private: only Vercel Queues can call it)
//   config.json          /api/* goes to the function, everything else is static.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const out = root(".vercel/output");
const fn = `${out}/functions/api.func`;

rmSync(out, { recursive: true, force: true });

execFileSync(process.execPath, [root("node_modules/vite/bin/vite.js"), "build", "--config", root("app/vite.config.ts")], {
  stdio: "inherit",
});
cpSync(root("app/dist"), `${out}/static`, { recursive: true });

await build({
  input: root("app/vercel.ts"),
  platform: "node",
  // Optional native speedups that stellar-sdk loads only if present.
  external: ["sodium-native", "require-addon"],
  output: { file: `${fn}/scripts/lib/index.mjs`, format: "esm", codeSplitting: false },
  logLevel: "warn",
});
mkdirSync(`${fn}/vendor`, { recursive: true });
cpSync(root("vendor/blend-v2"), `${fn}/vendor/blend-v2`, { recursive: true });
mkdirSync(`${fn}/artifacts`, { recursive: true });
cpSync(root("artifacts"), `${fn}/artifacts`, { recursive: true });

const vc = { runtime: "nodejs24.x", handler: "scripts/lib/index.mjs", launcherType: "Nodejs", maxDuration: 120 };
writeFileSync(`${fn}/.vc-config.json`, JSON.stringify(vc, null, 2));

const keeper = `${out}/functions/keeper.func`;
cpSync(fn, keeper, { recursive: true });
writeFileSync(
  `${keeper}/.vc-config.json`,
  JSON.stringify(
    {
      ...vc,
      environment: { EG_ENTRY: "keeper" },
      experimentalTriggers: [{ type: "queue/v2beta", topic: "keeper-jobs", consumer: "keeper", retryAfterSeconds: 10 }],
    },
    null,
    2,
  ),
);
writeFileSync(
  `${out}/config.json`,
  JSON.stringify(
    {
      version: 3,
      routes: [{ src: "^/api/(.*)$", dest: "/api?__path=$1" }, { handle: "filesystem" }],
    },
    null,
    2,
  ),
);
console.log(`wrote ${out}`);
