import { defineConfig } from "@playwright/test";
const port = Number(process.env.PT_PLAYWRIGHT_PORT ?? 5187);
const baseURL = `http://127.0.0.1:${port}`;
export default defineConfig({
  testDir: "tests",
  use: {
    baseURL,
    viewport: { width: 1280, height: 840 },
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chrome", use: { channel: "chrome", browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: {
    command: `pnpm dev --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: !process.env.CI,
  },
});
