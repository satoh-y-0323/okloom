/**
 * ミューテーションテストの道具と、動かすディレクトリを決める（docs/decisions.md「#486」）。
 *
 * 変えたファイルのディレクトリから worktree のルートまで上にたどり、テストの道具を最初に宣言しているディレクトリで
 * 動かす。言語の違うプロジェクトが 1 つのリポジトリに入っている形でも、テストの設定と依存が見つかるようにするため。
 * 宣言がなければ、設定のプロジェクトのディレクトリで、テストの道具を宣言しないプロジェクトの道具を使う。
 *
 * 依存の名前・宣言するファイル・道具の対応は、スタックパックの testTools と tools[].testTool に置く
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type PackTestTools,
  parseRange,
  type QualityTool,
  qualityToolsFor,
  type StackPack,
} from "./stack-pack.ts";
import { exactVersion } from "./version-range.ts";

export type MutationTarget = {
  readonly tool: QualityTool;
  readonly packId: string;
  /** 動かすディレクトリ（リポジトリのルートから。ルートなら空文字） */
  readonly dir: string;
  /** 変異を作るコードのファイル（リポジトリのルートから） */
  readonly paths: readonly string[];
  /** 動かせない理由。動かせるなら null */
  readonly problem: string | null;
  /** 結果を読むときに知っておくこと。なければ null */
  readonly note: string | null;
};

const parentOf = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

/** path のディレクトリから worktree のルート（空文字）まで */
function* upFrom(dir: string): Generator<string> {
  for (let at = dir; ; at = parentOf(at)) {
    yield at;
    if (at === "") return;
  }
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** dir で宣言している依存の名前 */
function declaredIn(worktreeDir: string, dir: string, testTools: PackTestTools): Set<string> {
  const manifest = readJson(join(worktreeDir, dir, testTools.manifest.file)) ?? {};
  return new Set(
    testTools.manifest.keys.flatMap((key) => {
      const table = manifest[key];
      return typeof table === "object" && table !== null ? Object.keys(table) : [];
    }),
  );
}

/** dir から読める依存の版。入っていなければ null */
function installedVersion(
  worktreeDir: string,
  dir: string,
  testTools: PackTestTools,
  name: string,
): string | null {
  for (const at of upFrom(dir)) {
    const found = readJson(
      join(worktreeDir, at, ...testTools.installed.replaceAll("{name}", name).split("/")),
    );
    if (typeof found?.version === "string") return found.version;
  }
  return null;
}

type Choice = Pick<MutationTarget, "tool" | "dir" | "problem">;

function chooseIn(
  worktreeDir: string,
  project: string,
  path: string,
  fallback: QualityTool,
  pack: StackPack,
): Choice {
  const { testTools } = pack;
  const usual = pack.tools.find(
    (t) =>
      t.kind === "mutation" &&
      t.testTool === null &&
      fallback.extensions.some((e) => t.extensions.includes(e)),
  );
  const undeclared: Choice = { tool: usual ?? fallback, dir: project, problem: null };
  if (testTools === null) return undeclared;
  for (const dir of upFrom(parentOf(path))) {
    const declared = declaredIn(worktreeDir, dir, testTools);
    for (const tool of pack.tools) {
      const { testTool } = tool;
      const name = testTool?.dependencies.find((dependency) => declared.has(dependency));
      if (tool.kind !== "mutation" || testTool === null || name === undefined) continue;
      const version = installedVersion(worktreeDir, dir, testTools, name);
      if (version === null) {
        const problem = `プロジェクトの ${name} が見つかりません。設定の setup で依存を入れてください`;
        return { tool, dir, problem };
      }
      const exact = exactVersion(version);
      const inRange = parseRange(testTool.range, pack.match.ecosystem);
      if (exact === null || inRange?.(exact) !== true) {
        const problem = `${name} ${version} は、${tool.name} の対応する範囲（${testTool.range}）に入りません`;
        return { tool, dir, problem };
      }
      return { tool, dir, problem: null };
    }
    const unsupported = testTools.unsupported.find((t) =>
      t.dependencies.some((dependency) => declared.has(dependency)),
    );
    if (unsupported !== undefined) {
      const problem = `テストの道具 ${unsupported.name} に対応するミューテーションの道具が、スタックパックにありません`;
      return { ...undeclared, dir, problem };
    }
  }
  return undeclared;
}

/** 変えたファイルを、道具と動かすディレクトリごとにまとめる。合う道具のないファイルは入らない */
export function mutationTargets(options: {
  readonly worktreeDir: string;
  /** 設定のプロジェクトのディレクトリ（リポジトリのルートから。ルートなら空文字） */
  readonly project: string;
  readonly files: readonly string[];
  readonly packs: readonly StackPack[];
  /** 作業役が足した・変えたテストのファイル（宣言しない道具のテストが混ざるかを見る） */
  readonly workerTestFiles: readonly string[];
}): MutationTarget[] {
  const { worktreeDir, project, packs } = options;
  const groups = new Map<string, Omit<MutationTarget, "paths"> & { paths: string[] }>();
  const choose = (path: string): (Choice & { pack: StackPack }) | null => {
    const [found] = qualityToolsFor("mutation", [path], packs);
    const pack = packs.find((p) => p.id === found?.packId);
    return found === undefined || pack === undefined
      ? null
      : { ...chooseIn(worktreeDir, project, path, found.tool, pack), pack };
  };
  for (const path of options.files) {
    const choice = choose(path);
    if (choice === null) continue;
    const key = `${choice.tool.id} ${choice.dir}`;
    const known = groups.get(key);
    if (known !== undefined) {
      known.paths.push(path);
      continue;
    }
    const { pack, ...rest } = choice;
    const group = { ...rest, packId: pack.id, paths: [path], note: null };
    const other = pack.testTools?.undeclared;
    if (group.problem !== null || group.tool.testTool === null || other === undefined) {
      groups.set(key, group);
      continue;
    }
    // 宣言した道具のほかに、宣言しない道具のテストも作業役が書いたか
    const tests = options.workerTestFiles.filter((test) => {
      const same = choose(test);
      return same?.tool.id === choice.tool.id && same.dir === choice.dir;
    });
    const outside = tests.filter((test) => mentions(join(worktreeDir, test), other.text));
    const text = `${group.tool.testTool.dependencies[0]} のテストだけを動かします。作業役のテストのうち ${outside.length} 個は ${other.name} を使っていて、変異を見つけても数えられません`;
    groups.set(key, {
      ...group,
      problem: outside.length > 0 && outside.length === tests.length ? text : null,
      note: outside.length > 0 && outside.length < tests.length ? text : null,
    });
  }
  return [...groups.values()];
}

function mentions(path: string, text: string): boolean {
  try {
    return readFileSync(path, "utf8").includes(text);
  } catch {
    return false;
  }
}
