import { defineConfig } from "@playwright/test";

// End-to-end tests: the example extension (example/dist, built by
// `npm run example:build`) loaded into Playwright's Chromium.
export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
});
