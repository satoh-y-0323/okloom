import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.PORT ?? 3100);

export default defineConfig({
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: {
    baseURL: `http://localhost:${port}`,
    ...devices["Desktop Chrome"],
  },
  projects: [
    { name: "e2e", testDir: "e2e", testMatch: "**/*.spec.ts" },
    { name: "screenshot", testDir: "e2e", testMatch: "screenshot.ts" },
  ],
  // 実行ごとに新しいサーバーを起動する（タスクはメモリ上にあるので、毎回空から始まる）
  webServer: {
    command: "node src/server.ts",
    url: `http://localhost:${port}/api/tasks`,
    env: { PORT: String(port) },
    reuseExistingServer: false,
  },
});
