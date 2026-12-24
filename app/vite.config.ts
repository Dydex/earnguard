import { defineConfig } from "vite";

export default defineConfig({
  root: "app/web",
  build: { outDir: "../dist", emptyOutDir: true, target: "es2022" },
  server: { proxy: { "/api": "http://localhost:8787", "/wasm": "http://localhost:8787" } },
});
