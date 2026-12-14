import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests",
  use: {
    baseURL: "http://127.0.0.1:5187",
    viewport: { width: 1280, height: 840 },
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chrome", use: { channel: "chrome", browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: "pnpm dev --port 5187",
    url: "http://127.0.0.1:5187",
    reuseExistingServer: !process.env.CI,
  },
});
