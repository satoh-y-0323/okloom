/**
 * check（型・lint・テスト）の動きを決める設定ファイルの見分け。道具ごとの名前はコードに書かず、出典付きのデータ
 * （`packages/cli/packs/common/check-configs.json`）から読む（docs/decisions.md「#432」）。一覧にない道具の設定は見分けられない。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { patternOf } from "./project-markers.ts";

export type CheckConfigTool = {
  readonly id: string;
  readonly name: string;
  readonly files: readonly string[];
  readonly sources: readonly {
    readonly url: string;
    readonly title: string;
    readonly retrievedAt: string;
  }[];
};

/** データの置き場所は、src からも dist からも `packages/cli/packs/common` */
export const CHECK_CONFIG_TOOLS = (
  JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "packs", "common", "check-configs.json"),
      "utf8",
    ),
  ) as { readonly tools: readonly CheckConfigTool[] }
).tools;

const PATTERNS = CHECK_CONFIG_TOOLS.flatMap((tool) => tool.files).map((file) => ({
  depth: file.split("/").length,
  pattern: patternOf(file),
}));

/** check の設定ファイルか（区切りは `/`） */
export function isCheckConfigFile(path: string): boolean {
  const parts = path.split("/");
  return PATTERNS.some(({ depth, pattern }) => pattern.test(parts.slice(-depth).join("/")));
}
