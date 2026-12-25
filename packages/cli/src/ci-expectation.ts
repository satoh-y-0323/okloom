/**
 * 自動マージ（merge.ts）で、push した PR に「CI が来るはずか」を状態から決め、来るはずのものがそろって終わったかを
 * 確かめる（docs/decisions.md「M7 #244」）。経った時間では決めない。時間の上限は merge.ts が安全の上限としてだけ持つ。
 *
 * 材料は 2 つ。
 * - ベースブランチの必須チェック：ブランチ保護（`gh api repos/<o>/<r>/branches/<b>` の
 *   `protection.required_status_checks`）とルールセット（`gh api repos/<o>/<r>/rules/branches/<b>` の
 *   `required_status_checks`）。どちらも読み取り権限で読める
 * - PR の head のコミットの `.github/workflows/*.yml` のうち、`pull_request` で動くワークフロー
 *
 * 判定：
 * - expected（来るはず）：必須チェックがある、または条件なしで pull_request で動くワークフローがある。必須チェックは
 *   名前ごとに現れて終わるまで、ワークフローはワークフローごとに head のコミットの実行（`gh run list`）が現れて
 *   完了するまで待つ
 * - none（来ないはず）：必須チェックが読めて空で、pull_request で動くワークフローも、外部の CI の定義もない。待たない。
 *   ワークフローは、動かないと読み取れたときだけ「動かない」に数える（読み取れなければ unknown。#453）
 * - unknown（分からない）：必須チェックが読めない・ワークフローに条件がある・読めない・head のコミットのメッセージに
 *   `[skip ci]` などがある・外部の CI の定義がある（そのうえで expected の材料がない）。チェックか実行が現れるまで
 *   待ち、現れたら expected と同じに終わるまで待つ。現れないまま時間の上限を過ぎたら、merge.ts が人に回す
 *
 * CI の定義の読み方は置き場所ごと（CiDefinitions。置き場所の口 forge.ts の ForgeCi.definitions）。GitHub は上のとおり
 * （GITHUB_ACTIONS）。GitLab は gitlab.ts（プロジェクトの「パイプラインが成功しないとマージできない」と .gitlab-ci.yml。
 * docs/decisions.md「M7 #231」）
 */
import type { PullRequestCheck } from "./forge.ts";

export const CI_VERDICTS = ["expected", "none", "unknown"] as const;
export type CiVerdict = (typeof CI_VERDICTS)[number];

/** CI が来るはずかの判定と、その根拠（run.json の merge.rounds[].ci に残す） */
export type CiExpectation = {
  readonly verdict: CiVerdict;
  /** 名前ごとに現れて終わるまで待つ必須チェック */
  readonly requiredChecks: readonly string[];
  /** 実行が現れて完了するまで待つワークフローの名前（`name:` がなければファイルのパス） */
  readonly workflows: readonly string[];
  /** 判定の根拠（端末にも出す） */
  readonly reasons: readonly string[];
};

/** ワークフロー 1 つが、この PR の pull_request で動くか */
export type WorkflowTrigger = {
  /** リポジトリのルートからのパス */
  readonly file: string;
  /** `gh run list` の workflowName と同じ名前（`name:` がなければファイルのパス） */
  readonly name: string;
  /** always：条件なしで動く。never：動かない。conditional：条件があるか読めず、分からない */
  readonly pullRequest: "always" | "never" | "conditional";
  /** conditional・never の理由（always では GitHub Actions は空、GitLab CI は根拠の文） */
  readonly detail: string;
};

/** head のコミットに付いたワークフローの実行（`gh run list --commit`） */
export type WorkflowRun = {
  readonly workflowName: string;
  readonly event: string;
  /** completed・in_progress・queued など */
  readonly status: string;
  /** success・failure・cancelled など。終わっていなければ空 */
  readonly conclusion: string;
};

export type RequiredChecksRead =
  | { readonly ok: true; readonly names: readonly string[] }
  | { readonly ok: false; readonly error: string };

/** ワークフローのファイルの置き場所 */
export const WORKFLOWS_DIR = ".github/workflows";

/** GitHub Actions 以外の CI の定義（リポジトリのルートからのパス。ディレクトリは末尾に /） */
export const EXTERNAL_CI_FILES: readonly string[] = [
  ".circleci/",
  ".travis.yml",
  "azure-pipelines.yml",
  ".azure-pipelines/",
  ".buildkite/",
  "Jenkinsfile",
  ".drone.yml",
  "appveyor.yml",
  ".appveyor.yml",
  ".cirrus.yml",
  ".semaphore/",
  "codemagic.yaml",
  "bitrise.yml",
  ".woodpecker.yml",
  ".woodpecker/",
];

/** リポジトリのファイルの一覧から、外部の CI の定義を拾う */
export function externalCiFiles(files: readonly string[]): string[] {
  return EXTERNAL_CI_FILES.filter((entry) =>
    entry.endsWith("/") ? files.some((file) => file.startsWith(entry)) : files.includes(entry),
  );
}

/**
 * GitHub Actions のワークフローを動かさない印（https://docs.github.com/actions/managing-workflow-runs/skipping-workflow-runs）。
 * head のコミットのメッセージにあれば、印を返す
 */
export function skipCiMarker(message: string): string | null {
  const marker = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/i.exec(message);
  if (marker !== null) return marker[0];
  const trailer = /^skip-checks:\s*true\s*$/im.exec(message);
  return trailer === null ? null : "skip-checks: true";
}

// ---- ワークフローの読み取り（YAML の読み取り器は持たず、字下げで読む） ----
//
// never にするのは、来ないと読み取れたときだけ。並びの中身・キーの名前を 1 つでも読めなければ（空の並び・アンカーと
// 別名・タグ・複数の行に分けた書き方など）conditional にする（docs/decisions.md「#453」）

type Line = { readonly indent: number; readonly text: string };

function linesOf(source: string): Line[] {
  const lines: Line[] = [];
  for (const raw of source.split(/\r?\n/)) {
    // 行の頭か空白の後の # からはコメント（引用符の中の # は扱わない。引用符が閉じなくなり、読めない値になる）
    const text = raw.replace(/(^|\s)#.*$/, "").trimEnd();
    if (text.trim() === "") continue;
    lines.push({ indent: text.length - text.trimStart().length, text: text.trim() });
  }
  return lines;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && (v.startsWith('"') || v.startsWith("'")) && v.endsWith(v[0] ?? "")) {
    return v.slice(1, -1);
  }
  return v;
}

/** `key: value` を分ける。キーでなければ null */
function keyOf(text: string): { readonly key: string; readonly value: string } | null {
  const match = /^("[^"]*"|'[^']*'|[^\s:'"[\]{}][^:]*?)\s*:(?:\s+(.*))?$/.exec(text);
  if (match === null) return null;
  return { key: unquote(match[1] ?? ""), value: (match[2] ?? "").trim() };
}

const isItem = (line: Line): boolean => line.text === "-" || line.text.startsWith("- ");

/**
 * index のキーの子の行（ブロック）。キーより深い行と、キーのすぐ次からキーと同じ字下げで続く `- ` の並び（YAML では
 * どちらも同じ意味）
 */
function blockAfter(lines: readonly Line[], index: number): Line[] {
  const parent = lines[index]?.indent ?? 0;
  const next = lines[index + 1];
  const sameIndent = next !== undefined && next.indent === parent && isItem(next);
  const block: Line[] = [];
  for (const line of lines.slice(index + 1)) {
    if (line.indent < parent) break;
    if (line.indent === parent && !(sameIndent && isItem(line))) break;
    block.push(line);
  }
  return block;
}

/** 1 つの値。中に引用符も \ もない引用符付きの値か、記号で始まらない 1 語だけを読む。ほかは null */
function scalarOf(text: string): string | null {
  const quoted = /^"([^"\\]*)"$|^'([^']*)'$/.exec(text);
  if (quoted !== null) return quoted[1] ?? quoted[2] ?? "";
  return /^[^\s'"\\,:[\]{}&*!|>%@`#?~-][^\s'"\\,:[\]{}]*$/.test(text) ? text : null;
}

/** `[a, b]` の形か、1 つの値か、ブロックの `- a` の並び。空か、1 つでも読めなければ null */
function listOf(value: string, block: readonly Line[]): string[] | null {
  let texts: string[];
  if (value !== "") {
    // 値の続きが次の行にある書き方は読まない
    if (block.length > 0) return null;
    const flow = /^\[(.*?),?\s*\]$/.exec(value);
    texts = flow === null ? [value] : (flow[1] ?? "").split(",").map((text) => text.trim());
  } else {
    if (block.some((line) => line.indent !== block[0]?.indent || !isItem(line))) return null;
    texts = block.map((line) => line.text.slice(1).trim());
  }
  const items: string[] = [];
  for (const text of texts) {
    const item = scalarOf(text);
    if (item === null || item === "") return null;
    items.push(item);
  }
  return items.length === 0 ? null : items;
}

type Entry = { readonly key: string; readonly value: string; readonly block: readonly Line[] };

/** イベントと絞り込みの名前（pull_request・branches-ignore など。どれも小文字） */
const PLAIN_NAME = /^[a-z][a-z_-]*$/;

/** ブロックを `key: value` の並びとして読む。名前として読めないキー（`<<`・アンカーなど）が 1 つでもあれば null */
function entriesOf(block: readonly Line[]): Entry[] | null {
  const indent = block[0]?.indent ?? 0;
  const entries: Entry[] = [];
  for (let i = 0; i < block.length; ) {
    const line = block[i];
    const entry = line === undefined || line.indent !== indent ? null : keyOf(line.text);
    if (entry === null || !PLAIN_NAME.test(entry.key)) return null;
    const children = blockAfter(block, i);
    entries.push({ ...entry, block: children });
    i += 1 + children.length;
  }
  return entries;
}

const GLOB = /[*?[\]!+]/;

/** pull_request の下の絞り込み（branches・paths・types など）から、この PR で動くかを決める */
function judgeFilters(
  block: readonly Line[],
  baseBranch: string,
): Pick<WorkflowTrigger, "pullRequest" | "detail"> {
  if (block.length === 0) return { pullRequest: "always", detail: "" };
  const entries = entriesOf(block);
  if (entries === null) {
    return { pullRequest: "conditional", detail: "pull_request の下を読めません" };
  }
  for (const entry of entries) {
    const list = listOf(entry.value, entry.block);
    switch (entry.key) {
      case "types": {
        if (list === null) return { pullRequest: "conditional", detail: "types を読めません" };
        // Okloom の PR の head は、PR を作ったとき（opened）か push したとき（synchronize）に付く
        if (list.includes("opened") && list.includes("synchronize")) break;
        return {
          pullRequest: "conditional",
          detail: `types が opened と synchronize の両方を含みません（${list.join(", ")}）`,
        };
      }
      case "branches":
      case "branches-ignore": {
        if (list === null || list.some((pattern) => GLOB.test(pattern))) {
          return {
            pullRequest: "conditional",
            detail: `${entry.key} にワイルドカードがあるか、読めません`,
          };
        }
        const listed = list.includes(baseBranch);
        if (entry.key === "branches" ? !listed : listed) {
          return {
            pullRequest: "never",
            detail: `${entry.key} により、ベースブランチ ${baseBranch} への PR では動きません`,
          };
        }
        break;
      }
      case "paths":
      case "paths-ignore":
        return {
          pullRequest: "conditional",
          detail: `${entry.key} があり、変えたファイルで動くかが決まります`,
        };
      default:
        return {
          pullRequest: "conditional",
          detail: `pull_request の下の ${entry.key} を読めません`,
        };
    }
  }
  return { pullRequest: "always", detail: "" };
}

/**
 * ワークフローのファイル 1 つを読み、ベースブランチへの PR の pull_request で動くかを決める。
 * pull_request_target は head のコミットに実行が付くとは限らないので、conditional にする
 */
export function readWorkflowTrigger(
  file: string,
  source: string,
  baseBranch: string,
): WorkflowTrigger {
  const lines = linesOf(source);
  let name = file;
  const onIndexes: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.indent !== 0) continue;
    const entry = keyOf(line.text);
    if (entry === null) continue;
    if (entry.key === "name" && entry.value !== "") name = unquote(entry.value);
    if (entry.key === "on" || entry.key === "true") onIndexes.push(index);
  }
  const result = (
    pullRequest: WorkflowTrigger["pullRequest"],
    detail: string,
  ): WorkflowTrigger => ({ file, name, pullRequest, detail });
  const [onIndex] = onIndexes;
  if (onIndex === undefined || onIndexes.length > 1) {
    return result("conditional", "on: を読めません");
  }
  const onLine = lines[onIndex];
  const onValue = onLine === undefined ? "" : (keyOf(onLine.text)?.value ?? "");
  const block = blockAfter(lines, onIndex);

  const targetOnly = "pull_request_target は head のコミットに実行が付くとは限りません";

  // on: pull_request・on: [push, pull_request]・on: のブロックの - pull_request
  if (onValue !== "" || block.every(isItem)) {
    const events = listOf(onValue, block);
    if (events === null || !events.every((event) => PLAIN_NAME.test(event))) {
      return result("conditional", "on: を読めません");
    }
    if (events.includes("pull_request")) return result("always", "");
    if (events.includes("pull_request_target")) return result("conditional", targetOnly);
    return result("never", "pull_request で動きません");
  }

  const entries = entriesOf(block);
  if (entries === null) return result("conditional", "on: の下を読めません");
  const target = entries.some((entry) => entry.key === "pull_request_target");
  const pullRequest = entries.find((entry) => entry.key === "pull_request");
  if (pullRequest !== undefined) {
    const { value } = pullRequest;
    const empty = value === "" || value === "{}" || value === "null" || value === "~";
    if (!empty || (value !== "" && pullRequest.block.length > 0)) {
      return result("conditional", "pull_request の下を読めません");
    }
    const judged = judgeFilters(pullRequest.block, baseBranch);
    if (judged.pullRequest !== "never" || !target) {
      return result(judged.pullRequest, judged.detail);
    }
  }
  if (target) return result("conditional", targetOnly);
  return result("never", "pull_request で動きません");
}

/**
 * head のコミットの CI の定義の読み方（置き場所ごと。forge.ts の ForgeCi.definitions）。merge.ts が git で
 * paths の下のファイルの一覧と中身を読み、ここに渡す
 */
export type CiDefinitions = {
  /** 表示に使う CI の名前（GitHub Actions・GitLab CI） */
  readonly name: string;
  /** git ls-tree で一覧を読むパス（ディレクトリは末尾の / なし） */
  paths(): readonly string[];
  /** 一覧のファイルから、この PR で CI が動くかを読む。read はそのコミットのファイルの中身 */
  triggers(
    files: readonly string[],
    read: (file: string) => string,
    baseBranch: string,
  ): WorkflowTrigger[];
  /** この置き場所の CI 以外の CI の定義 */
  externalCi(files: readonly string[]): string[];
  /** head のコミットのメッセージの、CI を動かさない印 */
  skipCi(message: string): string | null;
  /** CI の定義が 1 つもないときの根拠の文 */
  readonly noDefinitions: string;
};

/** GitHub Actions（.github/workflows/*.yml） */
export const GITHUB_ACTIONS: CiDefinitions = {
  name: "GitHub Actions",
  paths: () => [WORKFLOWS_DIR, ...EXTERNAL_CI_FILES.map((entry) => entry.replace(/\/$/, ""))],
  triggers: (files, read, baseBranch) =>
    files
      .filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))
      .map((file) => readWorkflowTrigger(file, read(file), baseBranch)),
  externalCi: externalCiFiles,
  skipCi: skipCiMarker,
  noDefinitions: `${WORKFLOWS_DIR} にワークフローはありません`,
};

// ---- 判定 ----

export function judgeCiExpectation(input: {
  readonly required: RequiredChecksRead;
  readonly workflows: readonly WorkflowTrigger[];
  readonly externalCi: readonly string[];
  readonly skipCi: string | null;
  /** CI の定義の読み方（根拠の文に使う）。既定は GitHub Actions */
  readonly definitions?: Pick<CiDefinitions, "name" | "noDefinitions">;
}): CiExpectation {
  const definitions = input.definitions ?? GITHUB_ACTIONS;
  const requiredChecks = input.required.ok ? [...new Set(input.required.names)] : [];
  const always = input.workflows.filter((w) => w.pullRequest === "always");
  const workflows = [...new Set(always.map((w) => w.name))];
  const reasons: string[] = [];
  const uncertain: string[] = [];
  if (input.required.ok) {
    reasons.push(
      requiredChecks.length > 0
        ? `ベースブランチの必須チェック：${requiredChecks.join("、")}`
        : "ベースブランチに必須チェックはありません",
    );
  } else {
    uncertain.push(`ベースブランチの必須チェックを読めません（${input.required.error}）`);
  }
  for (const w of always) {
    reasons.push(
      w.detail === ""
        ? `ワークフロー ${w.name}（${w.file}）が pull_request で動きます`
        : `${w.name}（${w.file}）：${w.detail}`,
    );
  }
  for (const w of input.workflows) {
    if (w.pullRequest === "conditional") {
      uncertain.push(`ワークフロー ${w.name}（${w.file}）は動くかが分かりません：${w.detail}`);
    }
  }
  if (input.workflows.every((w) => w.pullRequest === "never")) {
    reasons.push(
      input.workflows.length === 0
        ? definitions.noDefinitions
        : "pull_request で動くワークフローはありません",
    );
  }
  if (input.externalCi.length > 0) {
    uncertain.push(
      `${definitions.name} 以外の CI の定義があります：${input.externalCi.join("、")}`,
    );
  }
  if (input.skipCi !== null) {
    uncertain.push(
      `head のコミットのメッセージに ${input.skipCi} があり、ワークフローが動かないことがあります`,
    );
  }
  const definite = requiredChecks.length > 0 || workflows.length > 0;
  const verdict: CiVerdict = definite ? "expected" : uncertain.length > 0 ? "unknown" : "none";
  return { verdict, requiredChecks, workflows, reasons: [...reasons, ...uncertain] };
}

/** 判定を端末に出す 1 行 */
export function formatCiExpectation(expectation: CiExpectation): string {
  const head =
    expectation.verdict === "expected"
      ? "CI が来るはずなので、そろって終わるまで待ちます"
      : expectation.verdict === "none"
        ? "CI は来ないはずなので、待たずに進みます"
        : "CI が来るかが分からないので、チェックが現れるまで待ちます（現れないまま時間の上限を過ぎたら人に回します）";
  return `${head}（根拠：${expectation.reasons.join("。")}）`;
}

export type CiProgress =
  | { readonly kind: "done" }
  | { readonly kind: "wait"; readonly reason: string }
  | { readonly kind: "fail"; readonly reason: string };

/** pull_request（と pull_request_target）の実行だけを見る。push などで動いた実行は、この PR の CI ではない */
const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);
const PASSED_RUN_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/**
 * 判定と、いまのチェック・ワークフローの実行から、CI がそろって終わったかを決める。落ちたチェックとブランチ保護は
 * merge.ts の nextMergeStep が見る。ここは、来るはずのものが現れて終わったかだけを見る
 */
export function ciProgress(
  expectation: CiExpectation,
  checks: readonly PullRequestCheck[],
  runs: readonly WorkflowRun[],
): CiProgress {
  const prRuns = runs.filter((run) => PR_EVENTS.has(run.event));
  const failed = prRuns.filter(
    (run) => run.status === "completed" && !PASSED_RUN_CONCLUSIONS.has(run.conclusion),
  );
  if (failed.length > 0) {
    return {
      kind: "fail",
      reason: `GitHub のワークフローが落ちました: ${failed.map((run) => `${run.workflowName}（${run.conclusion}）`).join("、")}`,
    };
  }
  if (expectation.verdict === "none") return { kind: "done" };
  const names = new Set(checks.map((check) => check.name));
  const missing = expectation.requiredChecks.filter((name) => !names.has(name));
  if (missing.length > 0) {
    return { kind: "wait", reason: `必須チェックが現れるのを待っています: ${missing.join("、")}` };
  }
  const notStarted = expectation.workflows.filter(
    (name) => !prRuns.some((run) => run.workflowName === name),
  );
  if (notStarted.length > 0) {
    return {
      kind: "wait",
      reason: `ワークフローの実行が現れるのを待っています: ${notStarted.join("、")}`,
    };
  }
  const running = prRuns.filter((run) => run.status !== "completed");
  if (running.length > 0) {
    return {
      kind: "wait",
      reason: `ワークフローの実行が終わるのを待っています: ${[...new Set(running.map((run) => run.workflowName))].join("、")}`,
    };
  }
  if (expectation.verdict === "unknown" && checks.length === 0 && prRuns.length === 0) {
    return {
      kind: "wait",
      reason: "CI が来るかが分からないので、チェックが現れるのを待っています",
    };
  }
  return { kind: "done" };
}
