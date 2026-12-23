import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * サンドボックスを使う E2E で、okloom を動かすプロジェクトの置き場所を作る（消すのは呼ぶ側）。一時ディレクトリは
 * サンドボックスの中から書けるので、サンドボックスが効く OS では、リポジトリの git の管理外の test-results/ の下に置く
 * （Linux の enforce は、書ける場所の中のプロジェクトを人に回す。sandbox.ts の SANDBOX_CWD_WRITABLE）
 */
export function e2eProjectsDir(prefix: string): string {
  const parent =
    process.platform === "win32"
      ? tmpdir()
      : fileURLToPath(new URL("../../../../test-results/e2e/", import.meta.url));
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, prefix)));
}
