import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * プラグインと CLI はコードを共有できないので、両方が使う処理は同じ内容のファイルを 2 か所に置く。
 * npm の tarball にはパッケージのディレクトリの外のファイルを入れられないので、LICENSE も写しを置く（docs/release.md）。
 * 左が正本、右が写し。食い違ったら、正本を直して写す。
 */
const SHARED_FILES: readonly (readonly [string, string])[] = [
  ["plugin/lib/bounded-child.ts", "packages/cli/src/bounded-child.ts"],
  ["plugin/lib/config.ts", "packages/cli/src/config.ts"],
  ["plugin/lib/git.ts", "packages/cli/src/git.ts"],
  ["plugin/lib/llm-keys.ts", "packages/cli/src/llm-keys.ts"],
  ["plugin/lib/llm-keys.json", "packages/cli/src/llm-keys.json"],
  ["plugin/lib/output-encoding.ts", "packages/cli/src/output-encoding.ts"],
  ["plugin/lib/production-commands.ts", "packages/cli/src/production-commands.ts"],
  ["plugin/lib/production-tools.ts", "packages/cli/src/production-tools.ts"],
  ["plugin/lib/production-tools.json", "packages/cli/src/production-tools.json"],
  ["plugin/lib/secret-files.ts", "packages/cli/src/secret-files.ts"],
  ["plugin/lib/shell-writes.ts", "packages/cli/src/shell-writes.ts"],
  ["plugin/lib/text-arguments.ts", "packages/cli/src/text-arguments.ts"],
  ["LICENSE", "packages/cli/LICENSE"],
];

for (const [source, copy] of SHARED_FILES) {
  test(`${copy} は ${source} と同じ内容`, () => {
    const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");
    assert.equal(
      read(copy),
      read(source),
      `${copy} が ${source} と食い違っています。正本の ${source} を直し、${copy} に写してください`,
    );
  });
}
