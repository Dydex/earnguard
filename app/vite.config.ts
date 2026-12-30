import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

// The browser reads the contract specs from these wasm files.
// Copy them into the build so any static host serves them at /wasm/.
const WASM = {
  "guard.wasm": "../artifacts/earn_guard.wasm",
  "handover.wasm": "../artifacts/handover.wasm",
  "pool.wasm": "../vendor/blend-v2/pool.wasm",
};
const wasmFiles = (): Plugin => ({
  name: "earnguard-wasm",
  generateBundle() {
    for (const [name, src] of Object.entries(WASM)) {
      this.emitFile({ type: "asset", fileName: `wasm/${name}`, source: readFileSync(fileURLToPath(new URL(src, import.meta.url))) });
    }
  },
});

export default defineConfig({
  root: "app/web",
  plugins: [wasmFiles()],
  build: { outDir: "../dist", emptyOutDir: true, target: "es2022" },
  server: { proxy: { "/api": "http://localhost:8787" } },
});
