/**
 * 枠組みごとの E2E の動かし方（道具・OS ごとの違い・画面のない環境・データの置き場所）。枠組みの名前と知識はコードに
 * 書かず、出典付きのデータ（`packages/cli/packs/common/e2e-methods.json`）から読む（docs/decisions.md「#432」）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Project } from "./stack.ts";

/** データの置き場所（src からも dist からも `packages/cli/packs/common`） */
export const E2E_METHODS_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packs",
  "common",
  "e2e-methods.json",
);

export const E2E_PLATFORMS = ["linux", "windows", "macos"] as const;
export type E2ePlatform = (typeof E2E_PLATFORMS)[number];

export type PlatformMethod = {
  readonly tools: readonly string[];
  readonly run: readonly string[];
  /** 画面のない環境での動かし方。決まった形がなければ null */
  readonly headless: string | null;
  /** アプリのデータを、テストごとの一時ディレクトリに向ける方法 */
  readonly data: string;
  /** E2E のためにアプリに要る変更 */
  readonly appChanges: readonly string[];
  /** 本物のアプリで確かめた内容。確かめていなければ null */
  readonly verified: string | null;
};

export type E2eMethod = {
  readonly id: string;
  readonly name: string;
  /** 検出した枠組みの ID */
  readonly match: readonly string[];
  readonly kind: string;
  readonly notes: readonly string[];
  readonly platforms: Readonly<Partial<Record<E2ePlatform, PlatformMethod>>>;
  readonly sources: readonly {
    readonly url: string;
    readonly title: string;
    readonly retrievedAt: string;
  }[];
};

export const E2E_METHODS = (
  JSON.parse(readFileSync(E2E_METHODS_FILE, "utf8")) as { readonly methods: readonly E2eMethod[] }
).methods;

/** プロジェクトの枠組みに当てはまる動かし方。なければ空（断らずに未確認として扱う） */
export function e2eMethodsOf(project: Project): readonly E2eMethod[] {
  const names = new Set(
    [
      ...project.desktop,
      ...project.mobile,
      ...project.cloud,
      ...project.stacks.flatMap((s) => s.frameworks),
    ].map((item) => item.name),
  );
  return E2E_METHODS.filter((m) => m.match.some((name) => names.has(name)));
}

/** Node の `process.platform` に当たる OS。データに置かない OS は null */
export function e2ePlatformOf(platform: NodeJS.Platform): E2ePlatform | null {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return platform === "linux" ? "linux" : null;
}
