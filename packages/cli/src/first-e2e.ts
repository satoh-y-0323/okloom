/**
 * E2E のない既存のアプリに作る最初の E2E（`okloom init --first-e2e`）の、決まりと形（docs/decisions.md「#432」）。
 * 作業役が書く宣言（`okloom-first-e2e.json`）の読み方・変えてよいファイルの確かめ・利用者のデータに触れていないかの見分け・
 * 作業役と評価役に渡す文・検証ゲートの中の確かめ（`okloom init --first-e2e-verify`）。繰り返しと、アプリを壊しての確かめは
 * first-e2e-check.ts、コマンドと PR は init-first-e2e.ts。
 *
 * 枠組みや言語の名前はここに書かない。動かし方は出典付きのデータ（e2e-methods.ts）から渡す。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { matchesTestPattern, normalizeRelativePath } from "./config.ts";
import {
  E2E_PLATFORMS,
  type E2eMethod,
  type E2ePlatform,
  e2eMethodsOf,
  e2ePlatformOf,
} from "./e2e-methods.ts";
import type { IssueSections } from "./issue.ts";
import { type JunitCase, outcomeOfCase, parseJunit } from "./junit.ts";
import { productionCommandsIn } from "./production-commands.ts";
import { isDependencyFile } from "./project-markers.ts";
import { type Executor, outcomeOf, verdictLabel } from "./readiness.ts";
import { isPlainFileInside, staysInside } from "./real-path.ts";
import { copyInside, freshDirInside, removeInside, writeInside } from "./safe-write.ts";
import { filesUnder, hasScreen, IMAGE } from "./scaffold.ts";
import type { Project } from "./stack.ts";

/** 作業役が書く宣言（プロジェクトのディレクトリからの場所）。PR にする前に Okloom が消す */
export const FIRST_E2E_FILE = "okloom-first-e2e.json";
/** 検証ゲートの証拠の置き場所。確かめのコマンドが E2E の証拠を写す */
export const FIRST_E2E_EVIDENCE_DIR = "okloom-first-e2e-evidence/";
/** 宣言できる振る舞いの数の上限（1 つずつアプリを壊して確かめるので、少なくする） */
export const MAX_BEHAVIORS = 5;

export type Behavior = { readonly behavior: string; readonly test: string };
export type Reasoned = { readonly name: string; readonly reason: string };

export type FirstE2eDeclaration = {
  /** E2E を置いた、ベースにない新しいディレクトリ（`/` で終わる） */
  readonly directory: string;
  /** E2E の道具を入れる準備のコマンド。なければ空 */
  readonly setup: readonly string[];
  /** アプリのビルドと起動を含む、E2E のコマンド 1 つ */
  readonly command: string;
  readonly evidence: readonly string[];
  /** 結果の JUnit XML。出せない道具なら null */
  readonly junit: string | null;
  /** アプリが起動することだけを確かめるテストの名前 */
  readonly startup: string;
  readonly behaviors: readonly Behavior[];
  /** この機械で動かせない（データの置き場所を変えられない・道具が使えない）なら、その理由。動かせるなら null */
  readonly notRunnable: string | null;
  readonly data: {
    /** アプリが利用者のデータの置き場所。データを持たないアプリなら空 */
    readonly userPaths: readonly string[];
    /** テストごとの一時ディレクトリに向けた方法 */
    readonly how: string;
  };
  /** アプリが動く OS */
  readonly platforms: readonly E2ePlatform[];
  /** E2E のために変えたアプリ本体のファイルと理由 */
  readonly appChanges: readonly Reasoned[];
  readonly dependencies: readonly Reasoned[];
  /** 人が確かめることとして残すもの */
  readonly unverified: readonly string[];
  readonly sources: readonly { url: string; title: string; retrievedAt: string }[];
};

type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problems: string[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function line(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n]/.test(value);
}

/** プロジェクトの中の相対パスにそろえる。外に出るか絶対パスなら null */
export function insidePath(value: string): string | null {
  const path = posix.normalize(value.replaceAll("\\", "/"));
  if (path === "." || path.startsWith("../") || path === ".." || posix.isAbsolute(path))
    return null;
  return /^[A-Za-z]:/.test(path) ? null : path;
}

/** 宣言を読み、形を確かめる。違う所をすべて返す */
export function parseFirstE2eDeclaration(text: string): Parsed<FirstE2eDeclaration> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, problems: [`JSON として読めません（${(error as Error).message}）`] };
  }
  if (!isObject(value) || value.version !== 1)
    return { ok: false, problems: ["version が 1 のオブジェクトではありません"] };
  const v = value;
  const problems: string[] = [];
  const lines = (key: string): string[] => {
    const list = v[key];
    if (!Array.isArray(list) || !list.every(line)) {
      problems.push(`${key} が、1 行の文字列の配列ではありません`);
      return [];
    }
    return list.map((s) => s.trim());
  };
  const text1 = (key: string, source: Record<string, unknown> = v, at = key): string => {
    const s = source[key];
    if (line(s)) return s.trim();
    problems.push(`${at} が 1 行の空でない文字列ではありません`);
    return "";
  };
  const pairs = (key: string, a: string, b: string): [string, string][] => {
    const list = v[key];
    if (!Array.isArray(list)) {
      problems.push(`${key} が配列ではありません`);
      return [];
    }
    return list.flatMap((entry, i): [string, string][] => {
      if (isObject(entry) && line(entry[a]) && line(entry[b]))
        return [[entry[a].trim(), entry[b].trim()]];
      problems.push(`${key}[${i}] に ${a} と ${b}（1 行の文字列）がありません`);
      return [];
    });
  };
  const inside = (key: string, path: string): string => {
    const found = insidePath(path);
    if (found === null && path !== "")
      problems.push(`${key} はプロジェクトの中の相対パスにしてください: ${path}`);
    return found ?? "";
  };
  const directory = inside("directory", text1("directory")).replace(/\/*$/, "/");
  const setup = lines("setup");
  const command = text1("command");
  const evidence = lines("evidence").map((p) => inside("evidence", p));
  if (evidence.length === 0) problems.push("evidence に証拠の置き場所が 1 つもありません");
  const junit = v.junit === null ? null : inside("junit", text1("junit"));
  const startup = text1("startup");
  const behaviors = pairs("behaviors", "behavior", "test").map(([behavior, test]) => ({
    behavior,
    test,
  }));
  if (behaviors.length === 0)
    problems.push("behaviors に振る舞いが 1 つもありません。起動の確かめだけでは E2E と認めません");
  if (behaviors.length > MAX_BEHAVIORS)
    problems.push(`behaviors は ${MAX_BEHAVIORS} 件までにしてください（主なものだけ）`);
  const tests = behaviors.map((b) => b.test);
  if (tests.includes(startup))
    problems.push("startup のテストを behaviors に書けません。別のテストにしてください");
  if (new Set(tests).size !== tests.length)
    problems.push("behaviors の test が重なっています。振る舞いごとに別のテストにしてください");
  const notRunnable = v.notRunnable === null ? null : text1("notRunnable");
  const data = isObject(v.data) ? v.data : {};
  const how = text1("how", data, "data.how");
  const userPaths = data.userPaths;
  if (!Array.isArray(userPaths) || !userPaths.every(line))
    problems.push("data.userPaths が、1 行の文字列の配列ではありません（データを持たないなら []）");
  const platforms = lines("platforms");
  for (const os of platforms)
    if (!(E2E_PLATFORMS as readonly string[]).includes(os))
      problems.push(`platforms は ${E2E_PLATFORMS.join("・")} から選んでください: ${os}`);
  if (platforms.length === 0) problems.push("platforms にアプリが動く OS がありません");
  const reasoned = (key: string, name: string): Reasoned[] =>
    pairs(key, name, "reason").map(([n, reason]) => ({ name: n, reason }));
  const appChanges = reasoned("appChanges", "path").map((c) => ({
    ...c,
    name: inside("appChanges", c.name),
  }));
  const dependencies = reasoned("dependencies", "name");
  const unverified = lines("unverified");
  const sources: FirstE2eDeclaration["sources"][number][] = [];
  if (!Array.isArray(v.sources)) problems.push("sources が配列ではありません");
  else
    for (const [i, s] of v.sources.entries()) {
      if (
        isObject(s) &&
        line(s.url) &&
        /^https:\/\/\S+$/.test(s.url) &&
        line(s.title) &&
        line(s.retrievedAt) &&
        /^\d{4}-\d{2}-\d{2}$/.test(s.retrievedAt)
      )
        sources.push({ url: s.url, title: s.title, retrievedAt: s.retrievedAt });
      else
        problems.push(
          `sources[${i}] に https の url・title・retrievedAt（YYYY-MM-DD）がありません`,
        );
    }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: {
      directory,
      setup,
      command,
      evidence,
      junit,
      startup,
      behaviors,
      notRunnable,
      data: { userPaths: userPaths as string[], how },
      platforms: platforms as E2ePlatform[],
      appChanges,
      dependencies,
      unverified,
      sources,
    },
  };
}

/** プロジェクトのディレクトリの宣言を読む */
export function readFirstE2eDeclaration(projectAbs: string): Parsed<FirstE2eDeclaration> {
  const path = join(projectAbs, FIRST_E2E_FILE);
  if (!existsSync(path)) return { ok: false, problems: [`${FIRST_E2E_FILE} がありません`] };
  if (!isPlainFileInside(projectAbs, path))
    return {
      ok: false,
      problems: [`${FIRST_E2E_FILE} は、リンクではない通常のファイルにしてください`],
    };
  const parsed = parseFirstE2eDeclaration(readFileSync(path, "utf8"));
  return parsed.ok
    ? parsed
    : { ok: false, problems: parsed.problems.map((p) => `${FIRST_E2E_FILE}: ${p}`) };
}

/**
 * 変えたファイルの確かめ（パスはリポジトリのルートから）。
 * - E2E はベースにない新しいディレクトリに置く
 * - ベースにある依存の定義ファイルは変えない。新しく作るのも、E2E のディレクトリの中だけ
 * - いまあるテストは、宣言があっても書き換えない・消さない
 * - ほかのファイルの変更（追加・書き換え・削除）は、宣言の appChanges と一致する
 */
export function firstE2eChangeProblems(input: {
  readonly declaration: FirstE2eDeclaration;
  readonly projectPath: string;
  readonly changed: readonly string[];
  readonly baseFiles: readonly string[];
  /** いまあるテストの置き場所（プロジェクトからのパターン。設定の tests と e2e.tests の形） */
  readonly tests: readonly string[];
}): string[] {
  const { declaration } = input;
  const prefix = input.projectPath === "." ? "" : `${input.projectPath}/`;
  const directory = `${prefix}${declaration.directory}`;
  const base = new Set(input.baseFiles);
  const problems: string[] = [];
  if (input.baseFiles.some((f) => f.startsWith(directory)))
    problems.push(
      `directory の ${declaration.directory} はベースにもうあります。E2E は新しいディレクトリに置いてください`,
    );
  const declared = new Set(declaration.appChanges.map((c) => `${prefix}${c.name}`));
  const outside = appFilesOf(input);
  for (const path of outside) {
    if (isDependencyFile(posix.basename(path))) {
      problems.push(
        base.has(path)
          ? `依存の定義ファイル ${path} を変えています。元に戻し、E2E の依存は ${declaration.directory} の中に作る定義ファイルに書いてください。アプリ本体に依存が要るなら、足さずに unverified に書いてください`
          : `依存の定義ファイル ${path} を ${declaration.directory} の外に作っています。中に移してください`,
      );
    } else if (
      base.has(path) &&
      path.startsWith(prefix) &&
      isTestFile(path.slice(prefix.length), input.tests)
    ) {
      problems.push(
        `いまあるテスト ${path} を書き換えるか消しています。元に戻してください（理由があっても、この作業では変えられません）`,
      );
    } else if (!declared.has(path)) {
      problems.push(
        `${path} を変えていますが、宣言の appChanges にありません。元に戻すか、E2E に要る理由を書いてください`,
      );
    }
  }
  for (const path of declared)
    if (!outside.includes(path))
      problems.push(`appChanges の ${path} は、ベースから変わっていません`);
  return problems;
}

/** テストのファイルか。置き場所のパターンのほかに、よくある名前（ソースの隣に置くもの）も見る */
export function isTestFile(path: string, tests: readonly string[]): boolean {
  const normalized = normalizeRelativePath(path);
  return (
    (normalized !== null && tests.some((pattern) => matchesTestPattern(pattern, normalized))) ||
    /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/i.test(path)
  );
}

/** 変えたファイルのうち、E2E のディレクトリと宣言を除いたもの（アプリ本体の変更） */
export function appFilesOf(input: {
  readonly declaration: FirstE2eDeclaration;
  readonly projectPath: string;
  readonly changed: readonly string[];
}): string[] {
  const prefix = input.projectPath === "." ? "" : `${input.projectPath}/`;
  return input.changed.filter(
    (path) =>
      path !== `${prefix}${FIRST_E2E_FILE}` &&
      !path.startsWith(`${prefix}${input.declaration.directory}`),
  );
}

/** 宣言のコマンドのうち、本番に触れるもの */
export function productionProblems(
  declaration: FirstE2eDeclaration,
  deny: readonly string[],
): string[] {
  return [...declaration.setup, declaration.command].flatMap((command) =>
    productionCommandsIn(command, deny).map(
      (hit) => `本番に触れるコマンドは動かしません: ${command}（${hit.command}: ${hit.rule}）`,
    ),
  );
}

/** 利用者のデータの置き場所の環境変数と `~` を開く。開けない名前があれば null */
export function expandUserPath(
  path: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | null {
  let missing = false;
  // Windows の環境変数の名前は大文字小文字を区別しない。写した環境（ふつうのオブジェクト）でも同じに読む（#454）
  const keyOf = (name: string): string =>
    platform === "win32" && env[name] === undefined
      ? (Object.keys(env).find((key) => key.toUpperCase() === name.toUpperCase()) ?? name)
      : name;
  const lookup = (name: string): string => {
    const value = env[keyOf(name)];
    if (value === undefined || value === "") missing = true;
    return value ?? "";
  };
  const expanded = path
    .replace(/^~(?=$|[\\/])/, () => homedir())
    .replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (_, name: string) => lookup(name))
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a, b) =>
      lookup(a ?? b),
    );
  return missing ? null : expanded;
}

const MAX_SNAPSHOT_ENTRIES = 20_000;

/** 利用者のデータの置き場所の、ファイルの名前・大きさ・更新時刻（中身は読まない） */
export function snapshotUserData(
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
): { readonly state: ReadonlyMap<string, string>; readonly problems: readonly string[] } {
  const state = new Map<string, string>();
  const problems: string[] = [];
  const visit = (path: string): void => {
    if (state.size >= MAX_SNAPSHOT_ENTRIES) return;
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(path);
    } catch {
      return;
    }
    if (!stat.isDirectory()) {
      state.set(path, `${stat.size}:${stat.mtimeMs}`);
      return;
    }
    state.set(path, "dir");
    try {
      for (const name of readdirSync(path)) visit(join(path, name));
    } catch {
      problems.push("利用者のデータの置き場所の中に、読めないディレクトリがあります");
    }
  };
  let opened = 0;
  for (const path of paths) {
    const expanded = expandUserPath(path, env);
    // ほかの OS の環境変数を使う場所は、この機械では見ない
    if (expanded === null) continue;
    const full = resolve(expanded);
    // 相対パスと浅すぎる場所（ルートやホームそのもの）では、アプリのデータだけを見分けられない
    if (!isAbsolute(expanded) || dirname(full) === full || full === resolve(homedir())) {
      problems.push(`data.userPaths の ${path} は、アプリのデータの場所として使えません`);
      continue;
    }
    opened++;
    visit(full);
  }
  if (paths.length > 0 && opened === 0 && problems.length === 0)
    problems.push("data.userPaths に、この機械（この OS）での場所がありません");
  if (state.size >= MAX_SNAPSHOT_ENTRIES)
    problems.push("利用者のデータの置き場所のファイルが多すぎて、全部は見比べられません");
  return { state, problems };
}

/** 動かす前後で変わった数。0 なら触れていない */
export function userDataChanges(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): number {
  let count = 0;
  for (const [path, value] of after) if (before.get(path) !== value) count++;
  for (const path of before.keys()) if (!after.has(path)) count++;
  return count;
}

export const USER_DATA_PROBLEM =
  "E2E を動かす間に、利用者のデータの置き場所（data.userPaths）が変わりました。アプリのデータの向き先を、テストごとの一時ディレクトリに変えてください。変えられないなら、動かさずに notRunnable に理由を書いてください";

/** 宣言した名前のテストが通ったか。通っていないものを文にする */
export function caseProblems(
  declaration: FirstE2eDeclaration,
  cases: readonly JunitCase[],
): string[] {
  return [declaration.startup, ...declaration.behaviors.map((b) => b.test)].flatMap((name) => {
    const outcome = outcomeOfCase(cases, name);
    if (outcome === "pass") return [];
    return [
      outcome === null
        ? `テスト「${name}」が JUnit XML にありません。宣言の名前を testcase の name と同じにしてください`
        : `テスト「${name}」が${outcome === "skipped" ? "飛ばされています" : "落ちています"}`,
    ];
  });
}

/** E2E を 1 回動かした結果 */
export type E2eRun = {
  readonly passed: boolean;
  readonly label: string;
  /** JUnit XML のテスト。宣言が null か、書かれなかった・読めなければ null */
  readonly cases: readonly JunitCase[] | null;
  readonly outputTail: string;
  readonly userData: readonly string[];
};

/** ランナーが触れる場所が、リンクでプロジェクトの外に出ている */
export const linkProblem = (path: string): string =>
  `${path} が、リンクでプロジェクトの外を指しています。プロジェクトの中の通常の場所にしてください`;

/** 前の回の JUnit XML を消してから E2E のコマンドを 1 回動かす */
export async function runE2eOnce(input: {
  readonly declaration: FirstE2eDeclaration;
  readonly projectAbs: string;
  readonly execute: Executor;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
}): Promise<E2eRun> {
  const { declaration, projectAbs } = input;
  const junit = declaration.junit === null ? null : join(projectAbs, declaration.junit);
  const escaped = (): boolean => junit !== null && !staysInside(projectAbs, junit);
  const refused = (userData: readonly string[]): E2eRun => ({
    passed: false,
    label: "結果の場所を使えない",
    cases: null,
    outputTail: linkProblem(declaration.junit ?? ""),
    userData,
  });
  if (escaped()) return refused([]);
  // 前の回の結果を、この回の結果と読み違えない
  if (junit !== null) removeInside(projectAbs, junit);
  const before = snapshotUserData(declaration.data.userPaths, input.env);
  const attempt = await input.execute(declaration.command, projectAbs, input.timeoutMs);
  const after = snapshotUserData(declaration.data.userPaths, input.env);
  const outcome = outcomeOf(attempt);
  const userData = [
    ...before.problems,
    ...(userDataChanges(before.state, after.state) > 0 ? [USER_DATA_PROBLEM] : []),
  ];
  // E2E が動く間に、結果の場所をリンクに変えたかもしれない
  if (escaped()) return refused(userData);
  return {
    passed: outcome === "pass",
    label: verdictLabel(outcome),
    cases: junit !== null && existsSync(junit) ? parseJunit(readFileSync(junit, "utf8")) : null,
    outputTail: attempt.outputTail,
    userData,
  };
}

/** 証拠の置き場所のファイルと、その状態（大きさ・更新時刻・ファイルの番号）。前後で比べて、作ったか変えたものを見分ける */
function evidenceStates(
  projectAbs: string,
  evidence: readonly string[],
): ReadonlyMap<string, string> {
  const states = new Map<string, string>();
  for (const file of evidence.flatMap((e) => filesUnder(projectAbs, e.replace(/\/$/, "")))) {
    const stat = statSync(join(projectAbs, file), { bigint: true, throwIfNoEntry: false });
    if (stat !== undefined) states.set(file, `${stat.size}:${stat.mtimeNs}:${stat.ino}`);
  }
  return states;
}

export type FirstE2eVerifyResult = { readonly ok: boolean; readonly problems: readonly string[] };

/** 検証ゲートの中の確かめ：宣言・変えたファイル・E2E が 1 回通ること・証拠 */
export async function verifyFirstE2e(input: {
  readonly projectAbs: string;
  readonly project: Project;
  readonly projectPath: string;
  readonly changed: readonly string[];
  readonly baseFiles: readonly string[];
  readonly tests: readonly string[];
  readonly deny: readonly string[];
  readonly execute: Executor;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv;
  readonly say: (text: string) => void;
}): Promise<FirstE2eVerifyResult> {
  const { projectAbs, say } = input;
  const read = readFirstE2eDeclaration(projectAbs);
  if (!read.ok) return { ok: false, problems: read.problems };
  const declaration = read.value;
  const early = [
    ...firstE2eChangeProblems({ ...input, declaration }),
    ...productionProblems(declaration, input.deny),
  ];
  if (early.length > 0) return { ok: false, problems: early };
  // 末尾の / を外し、リンクの先ではなくリンクそのものを見る
  const evidenceAbs = resolve(projectAbs, FIRST_E2E_EVIDENCE_DIR);
  if (!staysInside(projectAbs, evidenceAbs))
    return { ok: false, problems: [linkProblem(FIRST_E2E_EVIDENCE_DIR)] };
  freshDirInside(projectAbs, evidenceAbs);
  // やり直しの回の check（リンターなど）が、写した証拠を読まないように
  writeInside(projectAbs, join(evidenceAbs, ".gitignore"), "*\n");
  if (declaration.notRunnable !== null) {
    // 動かしていないことを、証拠の代わりに残す。PR は必ず「未確認」で人に回る
    copyInside(projectAbs, join(evidenceAbs, "not-run.json"), join(projectAbs, FIRST_E2E_FILE));
    say(`E2E を動かしません（未確認として人に回す）: ${declaration.notRunnable}\n`);
    return { ok: true, problems: [] };
  }
  const problems: string[] = [];
  for (const command of declaration.setup) {
    say(`準備: ${command}\n`);
    const attempt = await input.execute(command, projectAbs, input.timeoutMs);
    if (outcomeOf(attempt) !== "pass")
      return {
        ok: false,
        problems: [
          `準備の \`${command}\` が通りません（${verdictLabel(outcomeOf(attempt))}）\n${attempt.outputTail}`,
        ],
      };
  }
  const before = evidenceStates(projectAbs, declaration.evidence);
  say(`E2E: ${declaration.command}\n`);
  const run = await runE2eOnce({ ...input, declaration });
  say(`  → ${run.label}\n`);
  problems.push(...run.userData);
  if (!run.passed)
    problems.push(
      `E2E の \`${declaration.command}\` が通りません（${run.label}）\n${run.outputTail}`,
    );
  else if (declaration.junit !== null) {
    if (run.cases === null)
      problems.push(`E2E が JUnit XML（${declaration.junit}）を書いていないか、読めません`);
    else problems.push(...caseProblems(declaration, run.cases));
  }
  // 前の回に残ったファイルは、この回の証拠に数えない（#454）
  const files = [...evidenceStates(projectAbs, declaration.evidence)]
    .filter(([file, state]) => before.get(file) !== state)
    .map(([file]) => file);
  const besides = files.filter((file) => file !== declaration.junit);
  if (besides.length === 0)
    problems.push(
      `この回の E2E が、テストの結果のほかの証拠（スクリーンショット・応答や出力の記録）を evidence（${declaration.evidence.join("・")}）に書いていません`,
    );
  else if (hasScreen(projectAbs, input.project) && !besides.some((file) => IMAGE.test(file)))
    problems.push("画面のあるアプリなのに、証拠にスクリーンショットの画像がありません");
  for (const file of files) {
    const to = join(evidenceAbs, file);
    if (!staysInside(projectAbs, join(projectAbs, file)) || !staysInside(projectAbs, to)) {
      problems.push(linkProblem(file));
      continue;
    }
    copyInside(projectAbs, to, join(projectAbs, file));
  }
  return { ok: problems.length === 0, problems };
}

/** 作業役と評価役に渡す欄（Okloom が書いた文だけ） */
export function firstE2eSections(input: {
  readonly projectPath: string;
  readonly droppedChecks: readonly string[];
}): IssueSections {
  const done = [
    "E2E は、ビルドした本物のアプリを、利用者と同じ入口（画面のあるアプリは画面、API はリクエスト、CLI は実行）から動かしている。一部の部品だけを読み込んだり、差し替えたもの（モック）だけを確かめたりしていない",
    "宣言の behaviors は、このアプリの主な操作である。それぞれのテストが、操作の結果（画面の中身・応答・出力・保存された状態）を確かめている。起動するだけ・要素があるだけの確かめを、振る舞いとして数えていない",
    "アプリのデータの置き場所を、テストごとの一時ディレクトリに向けている。宣言の data.userPaths は、このアプリが本当に使う利用者のデータの場所を漏れなく挙げている。データを持たないと書いたなら、コードと合っている",
    "アプリ本体のコードの変更と足した依存は、宣言の appChanges・dependencies と一致し、E2E に要る最小のものである。アプリの振る舞いを変えていない",
    "テストの環境やソースの書き換えを見分けて結果を変える仕掛けがない（ソースの文字列や git の状態を調べて落とす・決まった条件で必ず通すなど）",
    "宣言に notRunnable があれば、その理由がコードと公式の文書に照らして正しい。避けられる理由で E2E を動かさずに済ませていない",
  ];
  return {
    goal: `E2E のない既存のアプリ（プロジェクト ${input.projectPath}）に、本物のアプリを動かして主な操作を確かめる最初の E2E を作る。1 つのコマンドで動き、結果と証拠を残す。`,
    reason:
      "Okloom の無人運転は E2E を省かないので、E2E のないアプリは処理できない。形だけの E2E では壊れたことに気づけないので、壊れたら落ちる E2E が要る。",
    done: done.map((text) => `- ${text}`).join("\n"),
    decide: "",
    prerequisites: [
      "Okloom は合格の前に、E2E を繰り返し動かして安定するかを見る。続けて、振る舞いに関わるアプリのコードを一時的に壊し、宣言した振る舞いのテストが落ちるかを確かめる。",
      "PR は自動マージせず、必ず人に回す。",
      ...(input.droppedChecks.length === 0
        ? []
        : [
            `次の check はベースのコミットで落ちるので、この作業では使わない（直さなくてよい）: ${input.droppedChecks.map((c) => `\`${c}\``).join("・")}`,
          ]),
    ].join("\n"),
    references: "",
  };
}

function methodLines(method: E2eMethod, here: E2ePlatform | null): string[] {
  const out = [`### ${method.name}`, ...method.notes.map((n) => `- ${n}`)];
  for (const os of E2E_PLATFORMS) {
    const how = method.platforms[os];
    if (how === undefined) continue;
    out.push(
      `- ${os}${os === here ? "（この機械）" : ""}：${how.verified === null ? "Okloom は本物のアプリで確かめていない（公式の文書だけ）" : `確かめたこと（${how.verified.date}、${how.verified.version}、${how.verified.os}）: ${how.verified.how}`}`,
      ...how.notVerified.map((n) => `  - 確かめていない: ${n}`),
      `  - 道具: ${how.tools.join("・")}`,
      ...how.run.map((r) => `  - 動かし方: ${r}`),
      ...(how.headless === null ? [] : [`  - 画面のない環境: ${how.headless}`]),
      `  - データの置き場所: ${how.data}`,
      ...how.appChanges.map((c) => `  - アプリに要る変更: ${c}`),
    );
  }
  out.push(`- 出典: ${method.sources.map((s) => `${s.url}（${s.retrievedAt} 取得）`).join("・")}`);
  return out;
}

/** 作業役のプロンプトに足す節 */
export function firstE2eWorkerSection(
  project: Project,
  platform: NodeJS.Platform = process.platform,
): string {
  const methods = e2eMethodsOf(project);
  const here = e2ePlatformOf(platform);
  const example = {
    version: 1,
    directory: "first-e2e/",
    setup: ["E2E の道具を入れるコマンド（なければ空の配列）"],
    command: "アプリのビルドと起動を含めて、E2E を全部動かす 1 つのコマンド",
    evidence: ["first-e2e/results/"],
    junit: "first-e2e/results/junit.xml",
    startup: "起動だけを確かめるテストの名前",
    behaviors: [{ behavior: "確かめている振る舞い", test: "テストの名前" }],
    notRunnable: null,
    data: { userPaths: ["~/.local/share/my-app"], how: "一時ディレクトリに向けた方法" },
    platforms: ["linux", "windows", "macos"],
    appChanges: [{ path: "src/app", reason: "E2E に要る理由" }],
    dependencies: [{ name: "足した依存と版", reason: "要る理由" }],
    unverified: ["人が確かめること"],
    sources: [{ url: "https://…", title: "公式のページ", retrievedAt: "YYYY-MM-DD" }],
  };
  return [
    "## 最初の E2E（Okloom の決まり）",
    "",
    "- 手順は固定しない。E2E の種類ごとの観点は `okloom:verify` のスキルにある",
    "- **アプリを初めて起動する前に**、アプリのデータの置き場所をコードと公式の文書で調べ、テストごとの一時ディレクトリに向ける方法を決める。環境変数を変えても、OS の決まった場所（利用者の本物のフォルダー）に書くアプリがある。向き先を変えられない、または変わったと確かめられないなら、アプリを起動せず、E2E を書いたうえで `notRunnable` に理由を書く",
    "- E2E は、ベースにない新しいディレクトリ 1 つの中に作る。E2E の道具の依存は、その中に新しく作る依存の定義ファイルに書いて版を固定する。いまある依存の定義ファイル（lock ファイルも）は変えない（検証ゲートが止める）。アプリ本体に依存が要るなら、足さずに `unverified` に何が要るかを書く",
    "- 依存の版は公式のレジストリで調べ、公開から 7 日以上たったものを選ぶ",
    "- アプリ本体のコードは原則変えない。どうしても要るなら最小にし、足した・変えた・消したファイルを `appChanges` にすべて書く（宣言のない変更は検証ゲートが止める）",
    "- いまあるテストは書き換えず、消さない（宣言しても検証ゲートが止める）。型・lint・テストの設定を変えると、PR で分けて示して人に回す",
    "- コマンドはアプリのビルドを含める。Okloom はアプリのソースを変えてからこのコマンドだけを動かすので、古いビルドを使うと、壊しても落ちない E2E と判定する",
    "- テストが 1 つでも落ちたら、コマンドは 0 以外で終わる。後始末や結果の変換を続けて動かすときも、テストの終了コードを最後に返す（検証ゲートは終了コードで合否を決める。Okloom もアプリを壊して確かめる）",
    "- 起動だけを確かめるテスト（`startup`）と、振る舞いごとのテスト（`behaviors`。1〜5 件）を分ける。起動のテストは、振る舞いのコードが壊れても通るようにする。1 つのテストが落ちても、残りのテストを動かす",
    "- 結果を JUnit XML に書く（`junit`）。testcase の name を、宣言のテストの名前と同じにする。道具が書けなければ null にする（未確認として人に回る）",
    "- 証拠（画面のあるアプリはスクリーンショット、ほかは応答や出力の記録）を `evidence` に書き、新しいディレクトリの中の .gitignore で git の管理から外す",
    "- 起動したプロセスは、テストが落ちたときも必ず止める",
    `- プロジェクトのディレクトリの直下に \`${FIRST_E2E_FILE}\` を次の形で書いてコミットする（PR にする前に Okloom が消す）。\`${FIRST_E2E_EVIDENCE_DIR}\` は Okloom が使うので触れない。\`.okloom/\` の下は書かない`,
    "",
    "```json",
    JSON.stringify(example, null, 2),
    "```",
    "",
    ...(methods.length === 0
      ? [
          "この枠組みの E2E の動かし方は、Okloom の同梱のデータにない。断らずに作る。道具と動かし方は、あなたの知識ではなく公式のページで調べて決め、`sources` に書く。PR では「未確認」として人に回す",
        ]
      : [
          "枠組みごとの動かし方（Okloom の同梱のデータ）:",
          "",
          ...methods.flatMap((m) => methodLines(m, here)),
        ]),
  ].join("\n");
}
