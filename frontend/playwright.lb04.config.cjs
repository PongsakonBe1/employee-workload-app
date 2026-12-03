const { defineConfig, devices } = require("@playwright/test");

module.exports = defineConfig({
  testDir: "./tests",
  testMatch: "calendar-lb04.spec.cjs",
  outputDir: "../.tools/calendar-emulator/lb04-results",
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: "http://127.0.0.1:4313",
    serviceWorkers: "block",
    trace: "off",
    screenshot: "off",
    video: "off",
    launchOptions: {
      chromiumSandbox: true,
      executablePath: process.env.LB04_CHROMIUM_EXECUTABLE || undefined,
    },
  },
});
