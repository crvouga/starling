import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@domain": resolve(import.meta.dirname, "src/domain"),
      "@integrations": resolve(import.meta.dirname, "src/integrations"),
      "@worker": resolve(import.meta.dirname, "src/worker"),
      "@web": resolve(import.meta.dirname, "src/web"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/e2e/**"],
    environment: "node",
    setupFiles: ["tests/helpers/fast-check-env.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
