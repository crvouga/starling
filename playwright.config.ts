import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: {
    baseURL: process.env.STARLING_E2E_URL ?? "http://127.0.0.1:18797",
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "mobile-iphone",
      use: {
        ...devices["iPhone 14"],
        browserName: "chromium",
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer: {
    command:
      "rm -rf .wrangler/e2e-state && node scripts/dev-server.ts --port 18797 --preview-port 18798 --state-dir .wrangler/e2e-state --no-open",
    url: "http://127.0.0.1:18797/healthz",
    reuseExistingServer: false,
    timeout: 45_000,
  },
});
