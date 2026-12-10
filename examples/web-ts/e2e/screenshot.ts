import { test } from "@playwright/test";

// 評価役が証拠として見る画像を screenshots/ に出す。
// 新しいサーバーに決まったデータを入れてから撮るので、毎回同じ画面になる。
test.describe.configure({ mode: "serial" });

test("空の一覧", async ({ page }) => {
  await page.goto("/");
  await page.screenshot({ path: "screenshots/empty.png", fullPage: true });
});

test("タスクがある一覧", async ({ page }) => {
  await page.goto("/");
  for (const title of ["牛乳を買う", "本を返す", "請求書を払う"]) {
    await page.getByLabel("新しいタスク").fill(title);
    await page.getByRole("button", { name: "追加" }).click();
  }
  await page.getByRole("button", { name: "本を返す を完了にする" }).click();
  await page.screenshot({ path: "screenshots/tasks.png", fullPage: true });
});

test("入力エラー", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "追加" }).click();
  await page.screenshot({ path: "screenshots/error.png", fullPage: true });
});
