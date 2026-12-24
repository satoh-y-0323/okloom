/**
 * プロジェクトの印（`package.json` など、そのディレクトリがプロジェクトだと分かるファイル）と、まとめの印（いくつもの
 * プロジェクトを 1 つの単位にまとめるファイル）。言語ごとの名前はコードに書かず、出典付きのデータ
 * （`packages/cli/packs/common/project-markers.json`）から読む（docs/decisions.md「#409」）。
 *
 * Okloom が道具の知識を持つのは node と python だけ（`KNOWN_LANGUAGES`）。ほかの印のあるプロジェクトも断らず、
 * 自動で決められないことは人が `.okloom/stack.json` に書いて進める。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Project } from "./stack.ts";

/** データの置き場所（src からも dist からも `packages/cli/packs/common`） */
export const PROJECT_MARKERS_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packs",
  "common",
  "project-markers.json",
);

/** 検出とコマンドの発見が道具の知識を持つ言語 */
export const KNOWN_LANGUAGES: readonly string[] = ["node", "python"];

export type MarkerLanguage = {
  readonly id: string;
  readonly name: string;
  /** ファイルの名前。`*` は 0 文字以上 */
  readonly markers: readonly string[];
  readonly groupMarkers: readonly string[];
  /** ビルドの道具が作業の結果を置くディレクトリの名前。CACHEDIR.TAG を置かない道具のものだけ書く */
  readonly buildOutputs?: readonly string[];
  /** 依存の定義ファイルの名前（依存の名前と版を読むか書くファイル）。`*` は 0 文字以上 */
  readonly dependencyFiles: readonly string[];
  readonly sources: readonly MarkerSource[];
};

type MarkerSource = {
  readonly url: string;
  readonly title: string;
  readonly retrievedAt: string;
};

/** 印の言語に入らない道具の、依存の定義ファイル */
export type DependencyTool = Pick<MarkerLanguage, "id" | "name" | "dependencyFiles" | "sources">;

const DATA = JSON.parse(readFileSync(PROJECT_MARKERS_FILE, "utf8")) as {
  readonly languages: readonly MarkerLanguage[];
  readonly dependencyTools: readonly DependencyTool[];
};

export const MARKER_LANGUAGES = DATA.languages;
export const DEPENDENCY_TOOLS = DATA.dependencyTools;

/** ビルドの道具が作業の結果を置くディレクトリの名前（すべての言語のもの） */
export const LANGUAGE_BUILD_OUTPUTS: ReadonlySet<string> = new Set(
  MARKER_LANGUAGES.flatMap((l) => l.buildOutputs ?? []),
);

/** `*` を区切りをまたがない 0 文字以上とする名前の照合 */
export function patternOf(name: string): RegExp {
  return new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
}

const COMPILED = MARKER_LANGUAGES.map((language) => ({
  id: language.id,
  markers: language.markers.map(patternOf),
  groupMarkers: language.groupMarkers.map(patternOf),
}));

const DEPENDENCY_FILES = [...MARKER_LANGUAGES, ...DEPENDENCY_TOOLS]
  .flatMap((l) => l.dependencyFiles)
  .map(patternOf);

/** 依存の定義ファイルの名前か（どの言語でも。#418） */
export function isDependencyFile(base: string): boolean {
  return DEPENDENCY_FILES.some((p) => p.test(base));
}

/** 印のファイルの名前なら、その言語の ID */
export function markerLanguageOf(base: string): string | null {
  return COMPILED.find((l) => l.markers.some((p) => p.test(base)))?.id ?? null;
}

/** まとめの印のファイルの名前なら、その言語の ID */
export function groupMarkerLanguageOf(base: string): string | null {
  return COMPILED.find((l) => l.groupMarkers.some((p) => p.test(base)))?.id ?? null;
}

/** プロジェクトの印のファイルの名前か（どの言語でも） */
export function isProjectMarker(base: string): boolean {
  return markerLanguageOf(base) !== null;
}

/**
 * Okloom が道具の知識を持たない言語を含むプロジェクトか。node か python の構成だけなら false。印も構成もない
 * プロジェクト（印の一覧にない言語など）は true
 */
export function hasUnknownLanguage(project: Project): boolean {
  return (
    project.unsupported.length > 0 ||
    !project.stacks.some((s) => KNOWN_LANGUAGES.includes(s.ecosystem))
  );
}

function dirOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "." : path.slice(0, index);
}

/**
 * プロジェクトの中にある、別のプロジェクトとして扱うディレクトリ（リポジトリからのパス）。印のファイルのあるディレクトリの
 * うち、このプロジェクトにまとめたもの（workspaces のうち、知識のない言語の印だけがあるもの）を除く
 */
export function nestedProjectDirs(
  files: readonly string[],
  projectPath: string,
  workspaces: readonly string[] = [],
): Set<string> {
  const prefix = projectPath === "." ? "" : `${projectPath}/`;
  const languages = new Map<string, Set<string>>();
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const language = markerLanguageOf(file.slice(file.lastIndexOf("/") + 1));
    if (language === null) continue;
    const dir = dirOf(file);
    if (dir === projectPath) continue;
    languages.set(dir, (languages.get(dir) ?? new Set()).add(language));
  }
  return new Set(
    [...languages]
      .filter(
        ([dir, ids]) =>
          !workspaces.includes(dir) || [...ids].some((id) => KNOWN_LANGUAGES.includes(id)),
      )
      .map(([dir]) => dir),
  );
}
