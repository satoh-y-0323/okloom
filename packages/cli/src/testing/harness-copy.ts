/**
 * ハーネスを持つリポジトリをテストで作るために、いまの `packages/cli`（ビルドしない `src/`）と `plugin/` のうち、
 * 動かすのに要るものだけを写す。`*.test.ts` と `src/testing/` は、CLI もプラグインも読み込まないので写さない
 * （ファイルの数の半分ほどになり、git に足す・取り出して中身のハッシュを照らす仕事がその分だけ減る）。
 */
import { cpSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const testingDir = join("packages", "cli", "src", "testing");

/** dest（リポジトリのルートになる場所）の下に、同じ相対パスで写す */
export function copyHarness(dest: string): void {
  for (const path of [
    "packages/cli/src",
    "packages/cli/packs",
    "packages/cli/package.json",
    "plugin",
  ]) {
    cpSync(join(repoRoot, path), join(dest, path), {
      recursive: true,
      filter: (source) => !source.endsWith(".test.ts") && !source.endsWith(`${sep}${testingDir}`),
    });
  }
}
