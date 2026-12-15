// E2E の道具：アプリの起動と終了・データの置き場所・証拠（スクリーンショットと操作の記録）・OS のダイアログの差し替え
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  test as base,
  type ElectronApplication,
  _electron as electron,
  expect,
  type Page,
  type TestInfo,
} from "@playwright/test";

export { expect };

const appRoot = join(import.meta.dirname, "..");
const results = join(appRoot, "e2e-results");

export type Launched = {
  readonly app: ElectronApplication;
  readonly window: Page;
  /** 操作の記録を書き、アプリを終了して、プロセスが終わったことを確かめる */
  close(): Promise<void>;
};

type Fixtures = {
  /** テストごとの一時ディレクトリ。アプリのデータと、読み書きするファイルを置く */
  workDir: string;
  /** アプリを起動する。同じテストで 2 回呼ぶと、同じデータで再起動したことになる */
  launch: () => Promise<Launched>;
  /** 証拠のスクリーンショットを e2e-results/screenshots/ に残す。step は英数字とハイフンの短い名前 */
  shot: (window: Page, step: string) => Promise<void>;
};

/**
 * 証拠のファイル名の頭。テストのタグ（例：{ tag: "@create" }）の名前を使う。
 * テストの題名は長く、Windows のパスの長さの上限に当たりうるので使わない
 */
function evidenceName(testInfo: TestInfo): string {
  const tag = testInfo.tags[0]?.replace(/^@/, "");
  return tag ?? testInfo.testId;
}

export const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright のフィクスチャは分割代入の形で受ける
  workDir: async ({}, use) => {
    const dir = await mkdtemp(join(tmpdir(), "okloom-desktop-e2e-"));
    await use(dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  },

  launch: async ({ workDir }, use, testInfo) => {
    const opened: Launched[] = [];
    await use(async () => {
      const app = await electron.launch({
        args: [appRoot],
        cwd: appRoot,
        env: { ...process.env, NOTES_USER_DATA: join(workDir, "user-data") },
      });
      // 操作と画面の記録（Playwright のトレース）。npx playwright show-trace で開ける
      await app
        .context()
        .tracing.start({ screenshots: true, snapshots: true, title: testInfo.title });
      const window = await app.firstWindow();
      await window.waitForLoadState("domcontentloaded");
      // ウィンドウが表示された（最初の描画が済んだ ready-to-show の後に出す）ことを、main プロセスの出来事で待つ。
      // 描画の前に撮ると、画面のない Linux（xvfb）でスクリーンショットが撮れない
      await app.evaluate(
        ({ BrowserWindow }) =>
          new Promise<void>((resolve) => {
            const shown = BrowserWindow.getAllWindows()[0];
            if (shown === undefined || shown.isVisible()) resolve();
            else shown.once("show", () => resolve());
          }),
      );
      // 表示の後の画面が、合成されて 1 枚の絵になったことを待つ（次の描画のフレームが 2 回来る）
      await window.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      const index = opened.length + 1;
      let closed = false;
      const launched: Launched = {
        app,
        window,
        close: async () => {
          if (closed) return;
          closed = true;
          await mkdir(join(results, "traces"), { recursive: true });
          await app.context().tracing.stop({
            path: join(results, "traces", `${evidenceName(testInfo)}-${index}.zip`),
          });
          const process = app.process();
          await app.close();
          // 終了した後にアプリのプロセスが残っていない
          expect(process.exitCode !== null || process.signalCode !== null).toBe(true);
        },
      };
      opened.push(launched);
      return launched;
    });
    // テストが落ちても、起動したアプリはすべて閉じる
    for (const launched of opened) await launched.close();
  },

  // biome-ignore lint/correctness/noEmptyPattern: Playwright のフィクスチャは分割代入の形で受ける
  shot: async ({}, use, testInfo) => {
    let count = 0;
    await use(async (window, step) => {
      count += 1;
      const name = `${evidenceName(testInfo)}-${String(count).padStart(2, "0")}-${step}.png`;
      await window.screenshot({ path: join(results, "screenshots", name) });
    });
  },
});

/** 保存のダイアログを差し替え、選んだことにするパスと、渡された既定のファイル名を返す */
export async function stubSaveDialog(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(({ dialog }, path) => {
    const calls: string[] = [];
    (globalThis as { saveDialogCalls?: string[] }).saveDialogCalls = calls;
    dialog.showSaveDialog = (async (...args: unknown[]) => {
      const options = args.at(-1) as { defaultPath?: string };
      calls.push(options.defaultPath ?? "");
      return { canceled: false, filePath: path };
    }) as typeof dialog.showSaveDialog;
  }, filePath);
}

/** 差し替えた保存のダイアログに渡された既定のファイル名 */
export async function saveDialogDefaults(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as { saveDialogCalls?: string[] }).saveDialogCalls ?? []);
}

/** 開くダイアログを差し替える。null なら閉じた（キャンセルした）ことにする */
export async function stubOpenDialog(
  app: ElectronApplication,
  filePath: string | null,
): Promise<void> {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () =>
      path === null
        ? { canceled: true, filePaths: [] }
        : { canceled: false, filePaths: [path] }) as typeof dialog.showOpenDialog;
  }, filePath);
}

/** アプリが保存したメモ（保存先のファイルの中身） */
export async function savedNotes(workDir: string): Promise<unknown> {
  return JSON.parse(await readFile(join(workDir, "user-data", "notes.json"), "utf8"));
}
