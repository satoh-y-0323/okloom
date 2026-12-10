import { expect, test } from "@playwright/test";

// サーバーは実行中ずっと同じタスクを持つので、テストごとに重ならないタイトルを使う
function uniqueTitle(label: string): string {
  return `${label} ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

test("タスクを追加し、完了にし、削除できる", async ({ page }) => {
  const title = uniqueTitle("牛乳を買う");
  await page.goto("/");

  await page.getByLabel("新しいタスク").fill(title);
  await page.getByRole("button", { name: "追加" }).click();

  const item = page.getByTestId("task").filter({ hasText: title });
  await expect(item).toBeVisible();
  await expect(page.getByLabel("新しいタスク")).toHaveValue("");

  await page.getByRole("button", { name: `${title} を完了にする` }).click();
  await expect(item).toHaveClass(/done/);

  await page.getByRole("button", { name: `${title} を未完了に戻す` }).click();
  await expect(item).not.toHaveClass(/done/);

  await page.getByRole("button", { name: `${title} を削除` }).click();
  await expect(item).toHaveCount(0);
});

test("空のタイトルではエラーが出て、タスクは増えない", async ({ page, request }) => {
  const before = await (await request.get("/api/tasks")).json();
  await page.goto("/");

  await page.getByLabel("新しいタスク").fill("   ");
  await page.getByRole("button", { name: "追加" }).click();

  await expect(page.getByRole("alert")).toHaveText("タイトルを入力してください");
  const afterSubmit = await (await request.get("/api/tasks")).json();
  expect(afterSubmit).toEqual(before);
});

test("再読み込みしてもタスクが残る", async ({ page }) => {
  const title = uniqueTitle("本を返す");
  await page.goto("/");
  await page.getByLabel("新しいタスク").fill(title);
  await page.getByRole("button", { name: "追加" }).click();

  // 「追加」はフォームの POST からリダイレクトへと画面が移る。移り終わる前に再読み込みすると
  // `page.reload` が失敗するので、追加したタスクが表示されるまで待ってから再読み込みする（#67）
  const item = page.getByTestId("task").filter({ hasText: title });
  await expect(item).toBeVisible();

  await page.reload();
  await expect(item).toBeVisible();
});
