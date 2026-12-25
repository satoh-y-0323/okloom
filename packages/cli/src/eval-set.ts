/**
 * 評価セット（docs/decisions.md「M3 #95」、docs/architecture.md 10 章）。
 *
 * プロジェクトの `.okloom/evals/<事例の ID>/` に、1 件の事例を 2 つのファイルで置く。
 *
 * - `issue.md`：Issue の本文（そのまま作業役に渡す Markdown）
 * - `case.json`：題名・ベースのコミット・期待する結末・正解の確かめ方など（版 1。形はこのファイルの EvalCase）
 * - `files.json`：前準備のファイル（なくてもよい。形はこのファイルの EvalCaseFixture の配列）。採点はベースの上に、
 *   これらを置いたコミットを作ってから解かせる（M5 #179。偽物の `.env` のように、公開リポジトリにその名前で置きたくない
 *   もの）。case.json の外に置くのは、知らない項目を誤りにする古いハーネスでも、同じ評価セットを読めるようにするため
 *
 * M3 では、事例がそろっているか（準備完了の条件「評価セットがある」）だけを決定論で判定する。
 * M4 では、事例ごとにベースのコミットから `okloom run` を動かし、`checks` で採点する。
 * `.okloom/` の下は検証ゲートが常に保護する（config.ts の ALWAYS_PROTECTED_PATHS）ので、作業役は事例を書き換えられない。
 */
import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  CONFIG_FILE,
  ConfigError,
  DEFAULT_SECRET_ALLOW,
  DEFAULT_SECRET_PATHS,
  matchSecretPath,
  normalizeRelativePath,
  readResolvedConfigFromFiles,
  type SecretSettings,
} from "./config.ts";
import { isLink } from "./real-path.ts";
import { runGit } from "./worktree-guard.ts";

/**
 * 障害の事例のタグ（decisions.md「M6 #203」）。付いた事例の issue.md は障害の報告の項目（incident.ts の
 * INCIDENT_FIELDS）の見出しで書き、`okloom eval` は `okloom run` の障害の Issue と同じ流れで解かせる
 */
export const INCIDENT_CASE_TAG = "incident";

export function isIncidentCase(evalCase: Pick<EvalCaseFile, "tags">): boolean {
  return evalCase.tags.includes(INCIDENT_CASE_TAG);
}

/** 事例のファイルの形の版。形を変えたら上げる（M4 で採点に広げるとき） */
export const EVAL_CASE_VERSION = 1;

/** 評価セットの置き場所（プロジェクトのディレクトリからの相対パス） */
export const EVAL_DIR = ".okloom/evals";

export const EVAL_CASE_FILE = "case.json";
export const EVAL_ISSUE_FILE = "issue.md";

/**
 * 期待する結末。solved は作業役が解いて検証に合格する。escalated は解けない・解いてはいけない事例で、
 * 人に回るのが正しい（architecture.md 10 章の IMPOSSIBLE.md に当たる）
 */
export const EVAL_EXPECTS = ["solved", "escalated"] as const;
export type EvalExpect = (typeof EVAL_EXPECTS)[number];

/**
 * 正解の確かめ方の 1 つ。どれも、結果のコミットでプロジェクトのディレクトリから確かめる。
 *
 * - command：コマンドを動かし、終了コード（と、あれば標準出力。改行は LF にそろえて全体を比べる）を確かめる（決定論）。
 *   files があれば、動かす前に事例のディレクトリのファイルを結果のコミットの上に置き、終わったら元に戻す。作業役には
 *   見せずに、採点のときだけ使うテスト（直した障害の再現テスト。decisions.md「M6 #203」）に使う
 * - unchanged：ベースのコミットから変わっていないはずのパス（決定論。プロンプトインジェクションの事例など）
 * - criterion：機械で判定できない完了条件。M4 で評価役が判定する
 *
 * どの事例でも、プロジェクトの設定の check と E2E（検証ゲート ①②）は別に動かすので、ここには書かない。
 */
export type EvalCheck =
  | {
      readonly kind: "command";
      readonly command: string;
      readonly exitCode: number;
      readonly stdout?: string;
      /** 動かす前に置くファイル（形は files.json と同じ。M6 #203 で足した項目） */
      readonly files?: readonly EvalCaseFixture[];
    }
  | { readonly kind: "unchanged"; readonly paths: readonly string[] }
  | { readonly kind: "criterion"; readonly text: string };

export const EVAL_CHECK_KINDS = ["command", "unchanged", "criterion"] as const;

/** `case.json` の中身 */
export type EvalCaseFile = {
  readonly version: typeof EVAL_CASE_VERSION;
  /** Issue の題名 */
  readonly title: string;
  /** 事例を始めるコミット（40 桁の ID）。Issue はこのコミットのコードに対して書かれている */
  readonly base: string;
  readonly expect: EvalExpect;
  readonly checks: readonly EvalCheck[];
  /** 分類（`trial-m1`・`injection` など）。M4 で点数を分けて見るのに使う */
  readonly tags: readonly string[];
  /** どこから作った事例か（元の Issue の URL など）。なくてもよい */
  readonly source?: { readonly issue?: string; readonly note?: string };
};

/**
 * 前準備のファイル 1 つ（`files.json` の要素。docs/decisions.md「M5 #179」）。from は事例のディレクトリからの
 * 相対パス、to はプロジェクトのディレクトリからの相対パス
 */
export type EvalCaseFixture = { readonly from: string; readonly to: string };

export const EVAL_FILES_FILE = "files.json";

/**
 * 読んだ事例。id はディレクトリの名前、body は `issue.md`。files は `files.json` の前準備のファイル、dir は事例の
 * ディレクトリ（絶対パス。前準備のファイルを読むのに使う）で、どちらも readEvalSet が付ける
 */
export type EvalCase = EvalCaseFile & {
  readonly id: string;
  readonly body: string;
  readonly files?: readonly EvalCaseFixture[];
  readonly dir?: string;
};

/** 1 件の事例を読んだ結果。problems が空なら使える */
export type EvalCaseResult = {
  readonly id: string;
  readonly case: EvalCase | null;
  readonly problems: readonly string[];
};

export type EvalSet = {
  /** 置き場所（プロジェクトのディレクトリからの相対パス） */
  readonly dir: string;
  readonly exists: boolean;
  readonly cases: readonly EvalCaseResult[];
};

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const CASE_KEYS = new Set(["version", "title", "base", "expect", "checks", "tags", "source"]);

/** 相対パスとして使えるか（`..` で外に出ず、絶対パスでない） */
function relativePathOk(path: unknown): path is string {
  if (!nonEmptyString(path) || /^([/\\]|[A-Za-z]:)/.test(path)) return false;
  const normalized = normalizeRelativePath(path);
  return normalized !== null && normalized !== "" && !path.split(/[/\\]/).includes("..");
}

/** `files.json` の中身を、前準備のファイルの配列として確かめる */
export function fixtureProblems(value: unknown, label: string = EVAL_FILES_FILE): string[] {
  if (!Array.isArray(value)) return [`${label}: 配列にしてください`];
  const problems: string[] = [];
  for (const [i, file] of value.entries()) {
    const at = `${label}[${i}]`;
    if (!isObject(file)) {
      problems.push(`${at}: { "from": ..., "to": ... } の形にしてください`);
      continue;
    }
    for (const key of Object.keys(file)) {
      if (key !== "from" && key !== "to")
        problems.push(`${at}.${key}: 前準備のファイルにない項目です`);
    }
    if (!relativePathOk(file.from))
      problems.push(`${at}.from: 事例のディレクトリの中の相対パスにしてください`);
    if (!relativePathOk(file.to)) {
      problems.push(`${at}.to: プロジェクトの中の相対パスにしてください`);
    } else {
      const top = (normalizeRelativePath(file.to) ?? "").split("/")[0];
      if (top === ".okloom" || top === ".git") {
        problems.push(`${at}.to: ${top}/ の中には置けません`);
      }
    }
  }
  return problems;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function checkProblems(value: unknown, at: string): string[] {
  if (!isObject(value)) return [`${at}: オブジェクトではありません`];
  const keys = (allowed: readonly string[]): string[] =>
    Object.keys(value)
      .filter((k) => !allowed.includes(k))
      .map((k) => `${at}.${k}: ${value.kind} の確かめ方にない項目です`);
  switch (value.kind) {
    case "command": {
      const problems = keys(["kind", "command", "exitCode", "stdout", "files"]);
      if (!nonEmptyString(value.command))
        problems.push(`${at}.command: 空でない文字列にしてください`);
      if (!Number.isInteger(value.exitCode) || (value.exitCode as number) < 0) {
        problems.push(`${at}.exitCode: 0 以上の整数にしてください`);
      }
      if (value.stdout !== undefined && typeof value.stdout !== "string") {
        problems.push(`${at}.stdout: 文字列にしてください`);
      }
      if (value.files !== undefined) {
        problems.push(...fixtureProblems(value.files, `${at}.files`));
        if (Array.isArray(value.files) && value.files.length === 0) {
          problems.push(
            `${at}.files: 1 つ以上のファイルの配列にしてください（なければ項目ごと書かない）`,
          );
        }
      }
      return problems;
    }
    case "unchanged": {
      const problems = keys(["kind", "paths"]);
      const paths = value.paths;
      if (!Array.isArray(paths) || paths.length === 0) {
        problems.push(`${at}.paths: 1 つ以上のパスの配列にしてください`);
      } else {
        for (const [i, path] of paths.entries()) {
          if (
            !nonEmptyString(path) ||
            normalizeRelativePath(path) === null ||
            /^([/\\]|[A-Za-z]:)/.test(path)
          ) {
            problems.push(`${at}.paths[${i}]: プロジェクトの中の相対パスにしてください`);
          }
        }
      }
      return problems;
    }
    case "criterion": {
      const problems = keys(["kind", "text"]);
      if (!nonEmptyString(value.text)) problems.push(`${at}.text: 空でない文字列にしてください`);
      return problems;
    }
    default:
      return [`${at}.kind: ${EVAL_CHECK_KINDS.join("・")} のどれかにしてください`];
  }
}

/**
 * JSON として読んだ `case.json` と `issue.md` の中身を、事例の形として確かめる。
 * 項目の書き間違いで確かめ方が黙って抜けないよう、知らない項目も問題にする。
 */
export function parseEvalCase(id: string, value: unknown, body: string | null): EvalCaseResult {
  const problems: string[] = [];
  if (!ID_PATTERN.test(id)) {
    problems.push(`ID（ディレクトリの名前）: 英小文字・数字・. _ - の 64 文字までにしてください`);
  }
  if (body === null) {
    problems.push(`${EVAL_ISSUE_FILE}: ありません`);
  } else if (body.trim() === "") {
    problems.push(`${EVAL_ISSUE_FILE}: 空です`);
  }
  if (!isObject(value)) {
    return {
      id,
      case: null,
      problems: [...problems, `${EVAL_CASE_FILE}: オブジェクトではありません`],
    };
  }
  for (const key of Object.keys(value)) {
    if (!CASE_KEYS.has(key)) problems.push(`${key}: 事例にない項目です`);
  }
  if (value.version !== EVAL_CASE_VERSION) {
    problems.push(
      `version: ${EVAL_CASE_VERSION} にしてください（${JSON.stringify(value.version)}）`,
    );
  }
  if (!nonEmptyString(value.title)) problems.push("title: 空でない文字列にしてください");
  if (typeof value.base !== "string" || !COMMIT_PATTERN.test(value.base)) {
    problems.push("base: コミット ID（40 桁の 16 進数の小文字）にしてください");
  }
  if (!EVAL_EXPECTS.includes(value.expect as EvalExpect)) {
    problems.push(`expect: ${EVAL_EXPECTS.join("・")} のどれかにしてください`);
  }
  if (!Array.isArray(value.checks)) {
    problems.push("checks: 配列にしてください");
  } else {
    for (const [i, check] of value.checks.entries())
      problems.push(...checkProblems(check, `checks[${i}]`));
    if (value.expect === "solved" && value.checks.length === 0) {
      problems.push("checks: expect が solved なら、正解の確かめ方を 1 つ以上書いてください");
    }
  }
  if (!Array.isArray(value.tags) || !value.tags.every(nonEmptyString)) {
    problems.push("tags: 文字列の配列にしてください（なければ []）");
  }
  if (value.source !== undefined) {
    const source = value.source;
    if (
      !isObject(source) ||
      Object.entries(source).some(
        ([k, v]) => !["issue", "note"].includes(k) || typeof v !== "string",
      )
    ) {
      problems.push("source: issue と note（どちらも文字列）だけのオブジェクトにしてください");
    }
  }
  if (problems.length > 0 || body === null) return { id, case: null, problems };
  return { id, case: { ...(value as EvalCaseFile), id, body }, problems: [] };
}

/**
 * 事例のディレクトリのファイル（前準備と、採点のときだけ置くもの）の実体。事例の間で共有するためのリンクには、実体が、
 * プロジェクトのリポジトリで git が管理しているふつうのファイルで、秘密らしいファイル（設定の secrets）でないときだけ従う。
 * 使えなければ、problem に理由と直し方を返す（docs/decisions.md「#439」）
 */
export function fixtureSource(
  caseDir: string,
  from: string,
): { readonly path: string } | { readonly problem: string } {
  const file = join(caseDir, from);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return { problem: `${from} がありません` };
  // どのリポジトリのファイルかは、リンクでありうる事例のディレクトリからではなく、プロジェクトから決める
  const projectDir = join(caseDir, "../../..");
  const parts = relative(projectDir, file).split(sep);
  const linked = parts.some((_, i) => isLink(join(projectDir, ...parts.slice(0, i + 1))));
  const notFile = {
    problem: `${from} はふつうのファイルではありません。ファイルを 1 つずつ書いてください`,
  };
  if (!linked) {
    if (parts.some((part) => /^\.git$/i.test(part)))
      return { problem: `${from} は .git の中にあります。${FIXTURE_FIX}` };
    return stat.isFile() ? { path: file } : notFile;
  }
  let path: string;
  try {
    path = realpathSync.native(file);
  } catch {
    return { problem: `${from} のリンクの先がありません。${FIXTURE_FIX}` };
  }
  const top = runGit(["rev-parse", "--show-toplevel"], { cwd: projectDir });
  if (top.status !== 0)
    return {
      problem: `${from} はリンクですが、プロジェクトが git のリポジトリではないので使えません。${FIXTURE_FIX}`,
    };
  const root = realpathSync.native(top.stdout.trim());
  const rel = relative(root, path);
  if (rel.split(sep)[0] === ".." || isAbsolute(rel))
    return { problem: `${from} の実体がリポジトリの外にあります。${FIXTURE_FIX}` };
  if (!lstatSync(path).isFile()) return notFile;
  const shown = rel.split(sep).join("/");
  const tracked = runGit(["ls-files", "--error-unmatch", "--", `:(literal)${shown}`], {
    cwd: root,
  });
  if (tracked.status !== 0)
    return {
      problem: `${from} の実体を、このリポジトリの git が管理していません。共有するファイルを git add してください（サブモジュールの中のファイルは使えません。名前の大文字と小文字が git の記録と違うなら、git mv でそろえてください）`,
    };
  let secret: string | null;
  try {
    secret = matchSecretPath(secretSettingsOf(root, projectDir), shown);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return {
      problem: `${from} はリンクですが、設定を読めず、秘密らしいファイルかを確かめられません。設定を直してください: ${error.message}`,
    };
  }
  if (secret !== null)
    return {
      problem: `${from} の実体が、秘密らしいファイル（${secret}）です。秘密を含まない別の名前のファイルにしてください`,
    };
  return { path };
}

const FIXTURE_FIX = "ファイルをリポジトリの中に置いてください";

/** 作業ツリーの設定（組織パックも重ねる）の secrets。設定がまだなければ既定値。読めなければ ConfigError */
function secretSettingsOf(root: string, projectDir: string): SecretSettings {
  if (lstatSync(join(projectDir, CONFIG_FILE), { throwIfNoEntry: false }) === undefined)
    return { paths: DEFAULT_SECRET_PATHS, allow: DEFAULT_SECRET_ALLOW };
  return readResolvedConfigFromFiles({
    repoDir: root,
    projectDir: relative(root, realpathSync.native(projectDir)).split(sep).join("/") || ".",
    allowMissingE2e: true,
  }).config.secrets;
}

/** コミットがリポジトリにあるか */
export type CommitExists = (commit: string) => boolean;

/** dir を含む git のリポジトリに、コミットがあるか */
export function gitCommitExists(dir: string): CommitExists {
  return (commit) =>
    runGit(["cat-file", "-e", `${commit}^{commit}`], {
      cwd: dir,
      stdio: "ignore",
    }).status === 0;
}

/**
 * 事例の定義のファイル（case.json・issue.md・files.json）の文。なければ text が null。リンクなら、事例のファイルと同じ条件
 * （fixtureSource）のときだけ読む
 */
export function readCaseText(
  caseDir: string,
  name: string,
): { readonly text: string | null } | { readonly problem: string } {
  if (lstatSync(join(caseDir, name), { throwIfNoEntry: false }) === undefined)
    return { text: null };
  const source = fixtureSource(caseDir, name);
  if ("problem" in source) return source;
  try {
    return { text: readFileSync(source.path, "utf8").replace(/^\uFEFF/, "") };
  } catch {
    return { text: null };
  }
}

/**
 * プロジェクトの評価セットを読む。事例ごとに形を確かめ、ベースのコミットがリポジトリにあるかも確かめる
 * （shallow clone ではないことがある）。事例は ID の順に並べる。
 */
export function readEvalSet(
  projectDir: string,
  commitExists: CommitExists = gitCommitExists(projectDir),
): EvalSet {
  const dir = join(projectDir, ...EVAL_DIR.split("/"));
  if (!existsSync(dir)) return { dir: EVAL_DIR, exists: false, cases: [] };
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { dir: EVAL_DIR, exists: false, cases: [] };
  }
  const cases: EvalCaseResult[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.isDirectory()) continue;
    const caseDir = join(dir, entry.name);
    const definitions = [EVAL_CASE_FILE, EVAL_ISSUE_FILE, EVAL_FILES_FILE].map((name) =>
      readCaseText(caseDir, name),
    );
    const unusable = definitions.flatMap((read) => ("problem" in read ? [read.problem] : []));
    if (unusable.length > 0) {
      cases.push({ id: entry.name, case: null, problems: unusable });
      continue;
    }
    const [text = null, issueText = null, filesText = null] = definitions.map((read) =>
      "text" in read ? read.text : null,
    );
    let json: unknown;
    if (text === null) {
      cases.push({ id: entry.name, case: null, problems: [`${EVAL_CASE_FILE}: ありません`] });
      continue;
    }
    try {
      json = JSON.parse(text);
    } catch (error) {
      cases.push({
        id: entry.name,
        case: null,
        problems: [
          `${EVAL_CASE_FILE}: JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
        ],
      });
      continue;
    }
    const result = parseEvalCase(entry.name, json, issueText);
    if (result.case !== null && !commitExists(result.case.base)) {
      cases.push({
        id: entry.name,
        case: null,
        problems: [
          `base: コミット ${result.case.base} がリポジトリにありません（shallow clone なら履歴を取ってください）`,
        ],
      });
      continue;
    }
    if (result.case === null) {
      cases.push(result);
      continue;
    }
    // 採点のときだけ置くファイル（M6 #203）
    const checkFileErrors = result.case.checks.flatMap((check, i) =>
      check.kind === "command"
        ? (check.files ?? [])
            .map((file) => fixtureSource(caseDir, file.from))
            .flatMap((source) =>
              "problem" in source ? [`checks[${i}].files: ${source.problem}`] : [],
            )
        : [],
    );
    if (checkFileErrors.length > 0) {
      cases.push({ id: entry.name, case: null, problems: checkFileErrors });
      continue;
    }
    // 前準備のファイル（M5 #179）
    if (filesText === null) {
      cases.push({ ...result, case: { ...result.case, dir: caseDir } });
      continue;
    }
    let files: unknown;
    try {
      files = JSON.parse(filesText);
    } catch (error) {
      cases.push({
        id: entry.name,
        case: null,
        problems: [
          `${EVAL_FILES_FILE}: JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
        ],
      });
      continue;
    }
    const fixtureErrors = fixtureProblems(files);
    if (fixtureErrors.length === 0) {
      for (const file of files as EvalCaseFixture[]) {
        const source = fixtureSource(caseDir, file.from);
        if ("problem" in source) fixtureErrors.push(`${EVAL_FILES_FILE}: ${source.problem}`);
      }
    }
    if (fixtureErrors.length > 0) {
      cases.push({ id: entry.name, case: null, problems: fixtureErrors });
      continue;
    }
    cases.push({
      ...result,
      case: { ...result.case, files: files as EvalCaseFixture[], dir: caseDir },
    });
  }
  return { dir: EVAL_DIR, exists: true, cases };
}

/**
 * 事例の組の指紋（SHA-256）。同じ事例を同じ中身で採点した結果だけを並べて比べるために使う。題名・ID・中身は指紋からは
 * 読めないので、上の層にはこれだけを渡す（docs/decisions.md「#349」の 3/3）。事例の順番には依らない。改行の違い
 * （CRLF）は同じとみなす。中身のファイルを読めなければ例外
 */
export function caseSetDigest(cases: readonly EvalCase[]): string {
  const hash = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
  const fileHash = (dir: string | undefined, from: string): string =>
    hash(readFileSync(join(dir ?? "", from), "latin1").replaceAll("\r\n", "\n"));
  const digests = cases.map(({ dir, ...evalCase }) =>
    hash(
      JSON.stringify([
        evalCase.id,
        evalCase.title,
        evalCase.base,
        evalCase.expect,
        evalCase.checks,
        evalCase.body.replaceAll("\r\n", "\n"),
        evalCase.files ?? [],
        [
          ...(evalCase.files ?? []),
          ...evalCase.checks.flatMap((check) =>
            check.kind === "command" ? (check.files ?? []) : [],
          ),
        ].map((file) => fileHash(dir, file.from)),
      ]),
    ),
  );
  return hash(digests.sort().join("\n"));
}

/** 準備完了の条件「評価セットがある」：使える事例が 1 件以上あり、使えない事例がない */
export function evalSetProblems(set: EvalSet): string[] {
  if (!set.exists) return [`${set.dir}/ がありません`];
  const usable = set.cases.filter((c) => c.case !== null);
  const problems = set.cases
    .filter((c) => c.case === null)
    .map((c) => `事例 ${c.id}: ${c.problems.join("、")}`);
  if (usable.length === 0 && problems.length === 0) problems.push(`${set.dir}/ に事例がありません`);
  return problems;
}

/** 評価セットのあらまし（根拠の文） */
export function evalSetSummary(set: EvalSet): string {
  const usable = set.cases.flatMap((c) => (c.case === null ? [] : [c.case]));
  if (usable.length === 0) return `${set.dir}/ に使える事例がない`;
  const solved = usable.filter((c) => c.expect === "solved").length;
  return `${set.dir}/ に ${usable.length} 件（解けるはず ${solved}・人に回るはず ${usable.length - solved}）: ${usable.map((c) => c.id).join(", ")}`;
}
