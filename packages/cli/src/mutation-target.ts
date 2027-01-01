/**
 * ミューテーションテストの道具と、動かすディレクトリを決める（docs/decisions.md「#486」）。
 *
 * 変えたファイルのディレクトリから worktree のルートまで上にたどり、テストの道具を最初に宣言しているディレクトリで
 * 動かす。言語の違うプロジェクトが 1 つのリポジトリに入っている形でも、テストの設定と依存が見つかるようにするため。
 * 宣言がなければ、設定のプロジェクトのディレクトリで、テストの道具を宣言しないプロジェクトの道具を使う。
 *
 * 依存の名前・宣言するファイル・道具の対応は、スタックパックの testTools と tools[].testTool に置く
 */
import { existsSync, readFileSync } from "node:fs";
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

/** JSON のオブジェクト。ファイルがなければ null、あるのに読めなければ "unreadable" */
function readJson(path: string): Record<string, unknown> | null | "unreadable" {
  let body: string;
  try {
    body = readFileSync(path, "utf8");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === "ENOENT" || code === "ENOTDIR" ? null : "unreadable";
  }
  try {
    const value: unknown = JSON.parse(body.replace(/^\uFEFF/, ""));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : "unreadable";
  } catch {
    return "unreadable";
  }
}

/** dir で宣言している依存の名前。宣言のファイルがあるのに読めなければ null */
function declaredIn(
  worktreeDir: string,
  dir: string,
  testTools: PackTestTools,
): Set<string> | null {
  const manifest = readJson(join(worktreeDir, dir, testTools.manifest.file));
  if (manifest === "unreadable") return null;
  return new Set(
    testTools.manifest.keys.flatMap((key) => {
      const table = manifest?.[key];
      return typeof table === "object" && table !== null ? Object.keys(table) : [];
    }),
  );
}

/** 先行版（5.2.0-beta.1 など）とビルドの印の付いた版も読む */
const VERSION = /^(\d{1,6}\.\d{1,6}\.\d{1,6})(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** 入っている依存を使えない理由。使えるなら null。版は読み取った数字だけを出す */
function dependencyProblem(
  worktreeDir: string,
  dir: string,
  testTools: PackTestTools,
  name: string,
  tool: QualityTool,
  ecosystem: StackPack["match"]["ecosystem"],
): string | null {
  for (const at of upFrom(dir)) {
    const found = readJson(
      join(worktreeDir, at, ...testTools.installed.replaceAll("{name}", name).split("/")),
    );
    if (found === null) continue;
    const version = found === "unreadable" ? null : found.version;
    const [, numbers, prerelease] = (typeof version === "string" && VERSION.exec(version)) || [];
    const exact = numbers === undefined ? null : exactVersion(numbers);
    if (exact === null) return `プロジェクトに入っている ${name} の版を読み取れません`;
    const shown = exact.join(".");
    if (prerelease !== undefined) {
      return `プロジェクトに入っている ${name} は ${shown} の先行版で、${tool.name} が対応しているかを確かめられません`;
    }
    const range = tool.testTool?.range ?? "*";
    return parseRange(range, ecosystem)?.(exact) === true
      ? null
      : `${name} ${shown} は、${tool.name} の対応する範囲（${range}）に入りません`;
  }
  for (const at of upFrom(dir)) {
    const other = testTools.unreadable.find((u) => existsSync(join(worktreeDir, at, u.file)));
    if (other !== undefined) {
      return `依存の置き方が ${other.name} なので、プロジェクトの ${name} を読めません`;
    }
  }
  return `プロジェクトの ${name} が見つかりません。設定の setup で依存を入れてください`;
}

type Choice = Pick<MutationTarget, "tool" | "dir" | "problem"> & {
  /** 同じディレクトリで宣言している、対応していないテストの道具 */
  readonly others: readonly string[];
};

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
  const undeclared: Choice = { tool: usual ?? fallback, dir: project, problem: null, others: [] };
  if (testTools === null) return undeclared;
  for (const dir of upFrom(parentOf(path))) {
    const declared = declaredIn(worktreeDir, dir, testTools);
    if (declared === null) {
      const manifest = [dir, testTools.manifest.file].filter((part) => part !== "").join("/");
      const problem = `${manifest} を JSON として読めないので、テストの道具を決められません`;
      return { ...undeclared, dir, problem };
    }
    const unsupported = testTools.unsupported
      .filter((t) => t.dependencies.some((dependency) => declared.has(dependency)))
      .map((t) => t.name);
    for (const tool of pack.tools) {
      const { testTool } = tool;
      const name = testTool?.dependencies.find((dependency) => declared.has(dependency));
      if (tool.kind !== "mutation" || testTool === null || name === undefined) continue;
      const problem = dependencyProblem(
        worktreeDir,
        dir,
        testTools,
        name,
        tool,
        pack.match.ecosystem,
      );
      return { tool, dir, problem, others: unsupported };
    }
    if (unsupported.length > 0) {
      const problem = `テストの道具 ${unsupported.join("・")} に対応するミューテーションの道具が、スタックパックにありません`;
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
  type Declared = Choice & { pack: StackPack };
  const declared = new Map<string, Declared | null>();
  const chooseDeclared = (path: string): Declared | null => {
    const known = declared.get(path);
    if (known !== undefined) return known;
    const [found] = qualityToolsFor("mutation", [path], packs);
    const pack = packs.find((p) => p.id === found?.packId);
    const choice =
      found === undefined || pack === undefined
        ? null
        : { ...chooseIn(worktreeDir, project, path, found.tool, pack), pack };
    declared.set(path, choice);
    return choice;
  };
  const keyOf = (choice: Choice): string => `${choice.tool.id} ${choice.dir}`;
  const workerTests = new Map<string, { tests: string[]; outside: string[] }>();
  /** 作業役のテストのうち、choice と同じ宣言に当たるものと、その中で宣言しない道具のもの */
  const workerTestsOf = (choice: Declared) => {
    const known = workerTests.get(keyOf(choice));
    if (known !== undefined) return known;
    const tests = options.workerTestFiles.filter((test) => {
      const same = chooseDeclared(test);
      return same?.tool.id === choice.tool.id && same.dir === choice.dir;
    });
    const text = choice.pack.testTools?.undeclared.text;
    const outside =
      text === undefined ? [] : tests.filter((test) => mentions(join(worktreeDir, test), text));
    const found = { tests, outside };
    workerTests.set(keyOf(choice), found);
    return found;
  };
  const choose = (path: string): Declared | null => {
    const choice = chooseDeclared(path);
    // 宣言が設定のプロジェクトより上にあり、作業役のテストが宣言しない道具のものだけなら、プロジェクトの道具で動かす
    if (
      choice === null ||
      project === "" ||
      !(choice.dir === "" || project.startsWith(`${choice.dir}/`))
    )
      return choice;
    const { tests, outside } = workerTestsOf(choice);
    const usual = choice.pack.tools.find((t) => t.kind === "mutation" && t.testTool === null);
    return tests.length === 0 || outside.length < tests.length || usual === undefined
      ? choice
      : { ...choice, tool: usual, dir: project, problem: null, others: [] };
  };
  for (const path of options.files) {
    const choice = choose(path);
    if (choice === null) continue;
    const key = keyOf(choice);
    const known = groups.get(key);
    if (known !== undefined) {
      known.paths.push(path);
      continue;
    }
    const { pack, others, ...rest } = choice;
    const group = { ...rest, packId: pack.id, paths: [path], note: null };
    const other = pack.testTools?.undeclared;
    if (group.problem !== null || group.tool.testTool === null || other === undefined) {
      groups.set(key, group);
      continue;
    }
    // 宣言した道具のほかに、宣言しない道具のテストも作業役が書いたか
    const { tests, outside } = workerTestsOf(choice);
    const only = `${group.tool.testTool.dependencies[0]} のテストだけを動かします`;
    const text = `${only}。作業役のテストのうち ${outside.length} 個は ${other.name} を使っていて、変異を見つけても数えられません`;
    groups.set(key, {
      ...group,
      problem: outside.length > 0 && outside.length === tests.length ? text : null,
      note:
        outside.length > 0 && outside.length < tests.length
          ? text
          : others.length > 0
            ? `${only}。${others.join("・")} のテストは動かさないので、変異を見つけても数えられません`
            : null,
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
