import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@domain": resolve(import.meta.dirname, "src/domain"),
      "@sync": resolve(import.meta.dirname, "src/sync"),
      "@integrations": resolve(import.meta.dirname, "src/integrations"),
      "@worker": resolve(import.meta.dirname, "src/worker"),
      "@web": resolve(import.meta.dirname, "src/web"),
    },
  },
  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
  },
  worker: {
    format: "es",
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/auth": "http://127.0.0.1:8787",
      "/webhooks": "http://127.0.0.1:8787",
      "/resources": "http://127.0.0.1:8787",
      "/healthz": "http://127.0.0.1:8787",
    },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    target: "es2024",
    chunkSizeWarningLimit: 700,
  },
});
