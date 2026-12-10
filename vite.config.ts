import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * The chat UI is built on HeroUI Pro's AI components, so the licensed package is required.
 * Without a license token, `npm install` leaves only a stub (no `dist/components`): fail with the fix
 * instead of an opaque "module not found" deep in the build.
 */
function assertHeroUIProInstalled(): void {
  try {
    import.meta.resolve("@heroui-pro/react/chat-conversation");
  } catch {
    throw new Error(
      [
        "@heroui-pro/react is not installed (licensed package missing).",
        "Put the HeroUI Pro token in ~/.config/starling/heroui-auth-token (or export HEROUI_AUTH_TOKEN),",
        "then run: HEROUI_AUTH_TOKEN=$(cat ~/.config/starling/heroui-auth-token) npx heroui-pro install react",
      ].join("\n"),
    );
  }
}

assertHeroUIProInstalled();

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
