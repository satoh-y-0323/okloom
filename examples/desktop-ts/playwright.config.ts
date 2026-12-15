import { defineConfig } from "@playwright/test";

// Electron のアプリを Playwright で起動して動かす（e2e/app.ts）。ブラウザは使わない
export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.spec.ts",
  forbidOnly: !!process.env.CI,
  // テストごとにアプリを 1 つ起動する。画面を取り合わないよう 1 つずつ動かす
  workers: 1,
  fullyParallel: false,
  retries: 0,
  globalSetup: "./e2e/global-setup.ts",
  outputDir: "e2e-results/test-output",
  reporter: [["list"], ["junit", { outputFile: "e2e-results/junit.xml" }]],
});
