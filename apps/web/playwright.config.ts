import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  use: { baseURL: "http://127.0.0.1:4173", trace: "retain-on-failure" },
  webServer: { command: "pnpm preview --host 127.0.0.1 --port 4173", port: 4173, reuseExistingServer: true },
  // Cross-browser coverage. The a11y spec self-limits to chromium (axe
  // results are engine-independent); functional specs run on all three engines.
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
});
