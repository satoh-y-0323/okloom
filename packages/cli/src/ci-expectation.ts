/**
 * 自動マージ（merge.ts）で、push した PR に「CI が来るはずか」を状態から決め、来るはずのものがそろって終わったかを
 * 確かめる（docs/decisions.md「M7 #244」）。経った時間では決めない。時間の上限は merge.ts が安全の上限としてだけ持つ。
 *
 * 材料は 2 つ。
 * - ベースブランチの必須チェック：ブランチ保護（`gh api repos/<o>/<r>/branches/<b>` の
 *   `protection.required_status_checks`）とルールセット（`gh api repos/<o>/<r>/rules/branches/<b>` の
 *   `required_status_checks`）。どちらも読み取り権限で読める
 * - PR の head のコミットの `.github/workflows/*.yml` のうち、`pull_request` か、Okloom の作業ブランチへの `push` で動く
 *   ワークフロー（どちらの実行も head のコミットに付く。#453）
 *
 * 判定：
 * - expected（来るはず）：必須チェックがある、または条件なしで pull_request か作業ブランチへの push で動くワークフローがある。必須チェックは
 *   名前ごとに現れて終わるまで、ワークフローはワークフローごとに head のコミットの実行が現れて
 *   完了するまで待つ
 * - none（来ないはず）：必須チェックが読めて空で、pull_request か作業ブランチへの push で動くワークフローも、外部の CI の定義もない。待たない。
 *   ワークフローは、動かないと読み取れたときだけ「動かない」に数える（読み取れなければ unknown。#453）
 * - unknown（分からない）：必須チェックが読めない・ワークフローに条件がある・読めない・head のコミットのメッセージに
 *   `[skip ci]` などがある・外部の CI の定義がある（そのうえで expected の材料がない）。チェックか実行が現れるまで
 *   待ち、現れたら expected と同じに終わるまで待つ。現れないまま時間の上限を過ぎたら、merge.ts が人に回す
 *
 * ベースのコミットにある CI の定義が head にないときは、判定によらず、待たずに人に回す（待っても、なくなった定義の CI は
 * 動かない。#453）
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
  /** 作業ブランチへの push の実行が現れて完了するまで待つワークフローの名前（#453） */
  readonly pushWorkflows: readonly string[];
  /**
   * head のコミットの push の実行を、この PR の CI に数えるか。作業ブランチへの push で動く（か、動くかが分からない）
   * ワークフローがあるとき
   */
  readonly countsPush: boolean;
  /**
   * 動くと読めたが `name:` を確かに読めないワークフローの数（出来事ごと）と、ほかのワークフローの読めた名前。読めた名前に
   * 当たらない実行が、この数の名前だけ現れて完了するまで待つ（#453）
   */
  readonly unnamed: {
    readonly pullRequest: number;
    readonly push: number;
    readonly knownNames: readonly string[];
  };
  /** ベースのコミットにあって、head のコミットにない CI の定義。あれば待たずに人に回す（#453） */
  readonly removed: readonly string[];
  /** 判定の根拠（端末にも出す） */
  readonly reasons: readonly string[];
};

/** ある出来事で動くか。detail は conditional・never の理由 */
export type EventTrigger = {
  readonly runs: "always" | "never" | "conditional";
  readonly detail: string;
};

/** ワークフロー 1 つが、この PR で動くか */
export type WorkflowTrigger = {
  /** リポジトリのルートからのパス */
  readonly file: string;
  /** 実行の一覧の workflowName と同じ名前（`name:` がなければファイルのパス） */
  readonly name: string;
  /** `name:` を確かに読めない（name はファイルのパスで、実行の名前とは限らない） */
  readonly nameUnreadable?: boolean;
  /** always：条件なしで動く。never：動かない。conditional：条件があるか読めず、分からない */
  readonly pullRequest: "always" | "never" | "conditional";
  /** conditional・never の理由（always では GitHub Actions は空、GitLab CI は根拠の文） */
  readonly detail: string;
  /** 作業ブランチへの push で動くか。分けて読まない置き場所（GitLab）では undefined で、動かないと同じに扱う */
  readonly push?: EventTrigger;
};

/** head のコミットに付いたワークフローの実行 */
export type WorkflowRun = {
  /** リポジトリになく、名前を読めなければ空 */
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
  for (const raw of source.split(/\r\n|\r|\n/)) {
    // 行の頭か空白の後の # からはコメント（引用符の中の # は扱わない。引用符が閉じなくなり、読めない値になる）
    const text = raw.replace(/(^|\s)#[\s\S]*$/, "").trimEnd();
    if (text.trim() === "") continue;
    lines.push({ indent: text.length - text.trimStart().length, text: text.trim() });
  }
  return lines;
}

/** `key: value` を分ける。キーでなければ null（長い空白でも遅くならないよう、正規表現でまとめて照らさない） */
function keyOf(text: string): { readonly key: string; readonly value: string } | null {
  const quote = text[0] ?? "";
  let key: string;
  let rest: string;
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, 1);
    if (close < 0) return null;
    key = text.slice(1, close);
    rest = text.slice(close + 1).trimStart();
  } else {
    const colon = text.indexOf(":");
    if (colon < 0) return null;
    key = text.slice(0, colon).trimEnd();
    rest = text.slice(colon);
    if (!/^[^\s[\]{}]/.test(key)) return null;
  }
  if (!/^:(?:\s|$)/.test(rest)) return null;
  return { key, value: rest.slice(1).trim() };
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

/**
 * 1 つの値。中に引用符も \ もない引用符付きの値か、記号で始まらない 1 語だけを読む。ほかは null。
 * 引用符のない `[`・`]`・`{`・`}` は、1 行の `[a, b]` の中では区切りなので読まない
 */
function scalarOf(text: string, inFlow: boolean): string | null {
  const quoted = /^"([^"\\]*)"$|^'([^']*)'$/.exec(text);
  if (quoted !== null) return quoted[1] ?? quoted[2] ?? "";
  if (!/^[^\s'"\\,:[\]{}&*!|>%@`#?~-][^\s'"\\,:]*$/.test(text)) return null;
  return inFlow && /[[\]{}]/.test(text) ? null : text;
}

/** `[a, b]` の形か、1 つの値か、ブロックの `- a` の並び。空か、1 つでも読めなければ null */
function listOf(value: string, block: readonly Line[]): string[] | null {
  let texts: string[];
  const inFlow = value.startsWith("[") && value.endsWith("]");
  if (value !== "") {
    // 値の続きが次の行にある書き方は読まない
    if (block.length > 0) return null;
    const inner = value.slice(1, -1).trim();
    texts = inFlow
      ? (inner.endsWith(",") ? inner.slice(0, -1) : inner).split(",").map((text) => text.trim())
      : [value];
  } else {
    if (block.some((line) => line.indent !== block[0]?.indent || !isItem(line))) return null;
    texts = block.map((line) => line.text.slice(1).trim());
  }
  const items: string[] = [];
  for (const text of texts) {
    const item = scalarOf(text, inFlow);
    if (item === null || item === "") return null;
    items.push(item);
  }
  return items.length === 0 ? null : items;
}

/**
 * `name:` の値。YAML で文字列以外に読まれる値（null・true・数）と、確かに読めない値（引用符のエスケープ・複数の行・
 * アンカーなど）は null
 */
function nameOf(value: string): string | null {
  if (/^["']/.test(value)) {
    const quoted = scalarOf(value, false);
    return quoted === "" ? null : quoted;
  }
  if (/^[\s,[\]{}&*!|>%@`#?~:-]/.test(value) || /:(?:\s|$)/.test(value)) return null;
  return /^(?:null|true|false|[\d.+][\d.eExXoO+_-]*)$/i.test(value) ? null : value;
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

/**
 * ブランチの名前が、絞り込みの項目（https://docs.github.com/actions/reference/workflows-and-actions/workflow-syntax の
 * filter pattern）のどれかに当たるか。ワイルドカードは、最初の特殊な文字の前までの決まった部分がブランチの先頭と
 * 違えば「当たらない」、`**` だけなら「当たる」と読む。`*` は `/` に当たらないので、特殊な文字が 1 つずつの `*` だけなら、
 * `/` の数がブランチの名前と違えば「当たらない」。ほかの決められない形は unknown
 */
function matchesBranch(patterns: readonly string[], branch: string): "yes" | "no" | "unknown" {
  if (patterns.some((pattern) => pattern.includes("\\"))) return "unknown";
  const positive = patterns.filter((pattern) => !pattern.startsWith("!"));
  if (positive.length === 0) return "unknown";
  const matches = positive.map((pattern) => {
    const special = pattern.search(/[*?[\]!+]/);
    if (special < 0) return pattern === branch ? "yes" : "no";
    if (pattern === "**") return "yes";
    const slashes = (text: string): number => text.split("/").length;
    if (!/\*\*|[?[\]!+]/.test(pattern) && slashes(pattern) !== slashes(branch)) return "no";
    // ? は直前の文字が 0 個でもよいので、直前の文字は決まった部分に入れない
    const fixed = pattern.slice(0, pattern[special] === "?" ? Math.max(special - 1, 0) : special);
    return branch.startsWith(fixed) ? "unknown" : "no";
  });
  if (matches.every((match) => match === "no")) return "no";
  // ! の項目は、当たったものを外すことがある
  return matches.includes("yes") && positive.length === patterns.length ? "yes" : "unknown";
}

const ALWAYS: EventTrigger = { runs: "always", detail: "" };
const conditional = (detail: string): EventTrigger => ({ runs: "conditional", detail });
const never = (detail: string): EventTrigger => ({ runs: "never", detail });

/**
 * pull_request・push の下の絞り込み（branches・paths・types など）から、この PR で動くかを決める。branch は、
 * pull_request ならベースブランチ、push なら作業ブランチ。キーの順番によらず、ブランチで外れると読めれば never
 */
function judgeFilters(
  event: "pull_request" | "push",
  block: readonly Line[],
  branch: string,
): EventTrigger {
  if (block.length === 0) return ALWAYS;
  const entries = entriesOf(block);
  if (entries === null) return conditional(`${event} の下を読めません`);
  const target =
    event === "push" ? `作業ブランチ ${branch} への push` : `ベースブランチ ${branch} への PR`;
  const unsure: string[] = [];
  for (const { key, value, block: children } of entries) {
    const list = listOf(value, children);
    if (key === "branches" || key === "branches-ignore") {
      const match = list === null ? "unknown" : matchesBranch(list, branch);
      if (match === (key === "branches" ? "no" : "yes")) {
        return never(`${key} により、${target}では動きません`);
      }
      if (match === "unknown") {
        unsure.push(`${key} を読めないか、${target}で動くかを決められません`);
      }
    } else if (key === "paths" || key === "paths-ignore") {
      unsure.push(`${key} があり、変えたファイルで動くかが決まります`);
    } else if (event === "pull_request" && key === "types") {
      // Okloom の PR の head は、PR を作ったとき（opened）か push したとき（synchronize）に付く
      if (list === null) unsure.push("types を読めません");
      else if (!list.includes("opened") || !list.includes("synchronize")) {
        unsure.push(`types が opened と synchronize の両方を含みません（${list.join(", ")}）`);
      }
    } else if (event === "push" && (key === "tags" || key === "tags-ignore")) {
      if (list === null) unsure.push(`${key} を読めません`);
    } else {
      unsure.push(`${event} の下の ${key} を読めません`);
    }
  }
  if (unsure.length > 0) return conditional(unsure.join("。"));
  // タグの絞り込みだけなら、ブランチへの push では動かない
  if (entries.every(({ key }) => key === "tags" || key === "tags-ignore")) {
    return never("タグの push だけで動きます");
  }
  return ALWAYS;
}

/** on: の値とブロックから、pull_request と作業ブランチへの push のそれぞれで動くかを決める */
function readEvents(
  onValue: string,
  block: readonly Line[],
  baseBranch: string,
  headBranch: string,
): { readonly pullRequest: EventTrigger; readonly push: EventTrigger } {
  const both = (trigger: EventTrigger) => ({ pullRequest: trigger, push: trigger });
  const targetOnly = conditional(
    "pull_request_target は head のコミットに実行が付くとは限りません",
  );
  const noPullRequest = never("pull_request で動きません");
  const noPush = never("push で動きません");

  // on: pull_request・on: [push, pull_request]・on: のブロックの - pull_request
  if (onValue !== "" || block.every(isItem)) {
    const events = listOf(onValue, block);
    if (events === null || !events.every((event) => PLAIN_NAME.test(event))) {
      return both(conditional("on: を読めません"));
    }
    return {
      pullRequest: events.includes("pull_request")
        ? ALWAYS
        : events.includes("pull_request_target")
          ? targetOnly
          : noPullRequest,
      push: events.includes("push") ? ALWAYS : noPush,
    };
  }

  const entries = entriesOf(block);
  if (entries === null) return both(conditional("on: の下を読めません"));
  const judge = (event: "pull_request" | "push", branch: string): EventTrigger | null => {
    const entry = entries.find(({ key }) => key === event);
    if (entry === undefined) return null;
    const { value } = entry;
    const empty = value === "" || value === "{}" || value === "null" || value === "~";
    if (!empty || (value !== "" && entry.block.length > 0)) {
      return conditional(`${event} の下を読めません`);
    }
    return judgeFilters(event, entry.block, branch);
  };
  const pullRequest = judge("pull_request", baseBranch) ?? noPullRequest;
  const target = entries.some(({ key }) => key === "pull_request_target");
  return {
    pullRequest: pullRequest.runs === "never" && target ? targetOnly : pullRequest,
    push: judge("push", headBranch) ?? noPush,
  };
}

/**
 * ワークフローのファイル 1 つを読み、ベースブランチへの PR の pull_request と、作業ブランチ（headBranch）への push で
 * 動くかを決める。pull_request_target は head のコミットに実行が付くとは限らないので、conditional にする
 */
export function readWorkflowTrigger(
  file: string,
  source: string,
  baseBranch: string,
  headBranch: string,
): WorkflowTrigger {
  const lines = linesOf(source);
  // name: がなければ（値が空でも）、実行の名前はファイルのパス
  let name: string | null = file;
  let names = 0;
  const onIndexes: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.indent !== 0) continue;
    const entry = keyOf(line.text);
    if (entry === null) continue;
    if (entry.key === "name") {
      const continued = blockAfter(lines, index).length > 0;
      names += 1;
      if (continued || names > 1) name = null;
      else if (entry.value !== "") name = nameOf(entry.value);
    }
    if (entry.key === "on" || entry.key === "true") onIndexes.push(index);
  }
  const [onIndex] = onIndexes;
  const onLine = onIndex === undefined ? undefined : lines[onIndex];
  const unreadable = conditional("on: を読めません");
  const events =
    onIndex === undefined || onLine === undefined || onIndexes.length > 1
      ? { pullRequest: unreadable, push: unreadable }
      : readEvents(
          keyOf(onLine.text)?.value ?? "",
          blockAfter(lines, onIndex),
          baseBranch,
          headBranch,
        );
  return {
    file,
    name: name ?? file,
    ...(name === null ? { nameUnreadable: true } : {}),
    pullRequest: events.pullRequest.runs,
    detail: events.pullRequest.detail,
    push: events.push,
  };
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
    /** Okloom の作業ブランチ（PR の head） */
    headBranch: string,
  ): WorkflowTrigger[];
  /** 一覧のファイルのうち、CI の定義（この置き場所のものと、ほかの CI のもの） */
  definitionFiles(files: readonly string[]): string[];
  /** この置き場所の CI 以外の CI の定義 */
  externalCi(files: readonly string[]): string[];
  /** head のコミットのメッセージの、CI を動かさない印 */
  skipCi(message: string): string | null;
  /** CI の定義が 1 つもないときの根拠の文 */
  readonly noDefinitions: string;
};

const isWorkflowFile = (file: string): boolean => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file);

/** 外部の CI の定義か、その置き場所の中のファイルか */
export const isExternalCiFile = (file: string): boolean => externalCiFiles([file]).length > 0;

/** GitHub Actions（.github/workflows/*.yml） */
export const GITHUB_ACTIONS: CiDefinitions = {
  name: "GitHub Actions",
  paths: () => [WORKFLOWS_DIR, ...EXTERNAL_CI_FILES.map((entry) => entry.replace(/\/$/, ""))],
  triggers: (files, read, baseBranch, headBranch) =>
    files
      .filter(isWorkflowFile)
      .map((file) => readWorkflowTrigger(file, read(file), baseBranch, headBranch)),
  definitionFiles: (files) =>
    files.filter((file) => isWorkflowFile(file) || isExternalCiFile(file)),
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
  /** ベースのコミットにあって、head のコミットにない CI の定義 */
  readonly removed: readonly string[];
  /** CI の定義の読み方（根拠の文に使う）。既定は GitHub Actions */
  readonly definitions?: Pick<CiDefinitions, "name" | "noDefinitions">;
}): CiExpectation {
  const definitions = input.definitions ?? GITHUB_ACTIONS;
  const requiredChecks = input.required.ok ? [...new Set(input.required.names)] : [];
  const always = input.workflows.filter((w) => w.pullRequest === "always");
  const named = (list: readonly WorkflowTrigger[]): string[] => [
    ...new Set(list.filter((w) => w.nameUnreadable !== true).map((w) => w.name)),
  ];
  const unnamedOf = (list: readonly WorkflowTrigger[]): number =>
    list.filter((w) => w.nameUnreadable === true).length;
  const workflows = named(always);
  const pushed = input.workflows.filter((w) => w.push?.runs === "always");
  const pushWorkflows = named(pushed);
  const unnamed = {
    pullRequest: unnamedOf(always),
    push: unnamedOf(pushed),
    knownNames: named(input.workflows),
  };
  const neverPushed = (w: WorkflowTrigger) => (w.push?.runs ?? "never") === "never";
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
  for (const w of pushed) {
    reasons.push(`ワークフロー ${w.name}（${w.file}）が作業ブランチへの push で動きます`);
  }
  for (const w of new Set([...always, ...pushed])) {
    if (w.nameUnreadable !== true) continue;
    reasons.push(
      `${w.file} の name: を読めないので、ほかのワークフローの名前ではない実行を待ちます`,
    );
  }
  for (const w of input.workflows) {
    const details = new Set([
      ...(w.pullRequest === "conditional" ? [w.detail] : []),
      ...(w.push?.runs === "conditional" ? [w.push.detail] : []),
    ]);
    if (details.size > 0) {
      uncertain.push(
        `ワークフロー ${w.name}（${w.file}）は動くかが分かりません：${[...details].join("。")}`,
      );
    }
  }
  if (input.workflows.every((w) => w.pullRequest === "never" && neverPushed(w))) {
    reasons.push(
      input.workflows.length === 0
        ? definitions.noDefinitions
        : "pull_request でも作業ブランチへの push でも動くワークフローはありません",
    );
  }
  if (input.externalCi.length > 0) {
    uncertain.push(
      `${definitions.name} 以外の CI の定義があります：${input.externalCi.join("、")}`,
    );
  }
  if (input.removed.length > 0) {
    uncertain.push(
      `ベースのコミットにある CI の定義が、head のコミットにありません：${input.removed.join("、")}`,
    );
  }
  if (input.skipCi !== null) {
    uncertain.push(
      `head のコミットのメッセージに ${input.skipCi} があり、ワークフローが動かないことがあります`,
    );
  }
  const definite = requiredChecks.length + always.length + pushed.length > 0;
  const verdict: CiVerdict = definite ? "expected" : uncertain.length > 0 ? "unknown" : "none";
  return {
    verdict,
    requiredChecks,
    workflows,
    pushWorkflows,
    countsPush: !input.workflows.every(neverPushed),
    unnamed,
    removed: input.removed,
    reasons: [...reasons, ...uncertain],
  };
}

/** 判定を端末に出す 1 行 */
export function formatCiExpectation(expectation: CiExpectation): string {
  const head =
    expectation.removed.length > 0
      ? "CI の定義がなくなっているので、待たずに PR を人に回します"
      : expectation.verdict === "expected"
        ? "CI が来るはずなので、そろって終わるまで待ちます"
        : expectation.verdict === "none"
          ? "CI は来ないはずなので、待たずに進みます"
          : "CI が来るかが分からないので、チェックが現れるまで待ちます（現れないまま時間の上限を過ぎたら人に回します）";
  return `${head}（根拠：${expectation.reasons.join("。")}）`;
}

export type CiProgress =
  | { readonly kind: "done" }
  /** uncertain は、来るかが分からない CI を待っているとき（来るはずのものは待っていない） */
  | { readonly kind: "wait"; readonly reason: string; readonly uncertain?: true }
  | { readonly kind: "fail"; readonly reason: string }
  /** CI の結果によらず人に回す */
  | { readonly kind: "hand_off"; readonly reason: string };

/**
 * この PR の CI に数える実行の出来事。push は、作業ブランチへの push で動く（か、動くかが分からない）ワークフローが
 * あるとき（CiExpectation の countsPush）だけ足す。ほかの出来事で動いた実行は、この PR の CI ではない
 */
const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);
const shownName = (run: WorkflowRun): string =>
  run.workflowName === "" ? "リポジトリにないワークフロー" : run.workflowName;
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
  if (expectation.removed.length > 0) {
    return {
      kind: "hand_off",
      reason: `ベースブランチにある CI の定義が、PR のコミットにありません: ${expectation.removed.join("、")}`,
    };
  }
  const prRuns = runs.filter(
    (run) => PR_EVENTS.has(run.event) || (expectation.countsPush && run.event === "push"),
  );
  const failed = prRuns.filter(
    (run) => run.status === "completed" && !PASSED_RUN_CONCLUSIONS.has(run.conclusion),
  );
  if (failed.length > 0) {
    return {
      kind: "fail",
      reason: `GitHub のワークフローが落ちました: ${failed.map((run) => `${shownName(run)}（${run.conclusion}）`).join("、")}`,
    };
  }
  if (expectation.verdict === "none") return { kind: "done" };
  // 名前が空の実行（リポジトリにないワークフロー）は、終わったかと合否にだけ使い、現れたものの数に入れない
  const namedRuns = prRuns.filter((run) => run.workflowName !== "");
  const names = new Set(checks.map((check) => check.name));
  const missing = expectation.requiredChecks.filter((name) => !names.has(name));
  if (missing.length > 0) {
    return { kind: "wait", reason: `必須チェックが現れるのを待っています: ${missing.join("、")}` };
  }
  const started = (name: string, isEvent: (event: string) => boolean): boolean =>
    prRuns.some((run) => run.workflowName === name && isEvent(run.event));
  const notStarted = [
    ...expectation.workflows.filter((name) => !started(name, (event) => PR_EVENTS.has(event))),
    ...expectation.pushWorkflows
      .filter((name) => !started(name, (event) => event === "push"))
      .map((name) => `${name}（push）`),
  ];
  if (notStarted.length > 0) {
    return {
      kind: "wait",
      reason: `ワークフローの実行が現れるのを待っています: ${notStarted.join("、")}`,
    };
  }
  // 名前を読めないワークフローの実行は、読めた名前に当たらないものとして数える（同じ名前の実行は 1 つに数える）
  const known = new Set(expectation.unnamed.knownNames);
  const others = (event: string): number =>
    new Set(
      namedRuns
        .filter((run) => run.event === event && !known.has(run.workflowName))
        .map((run) => run.workflowName),
    ).size;
  if (
    others("pull_request") < expectation.unnamed.pullRequest ||
    others("push") < expectation.unnamed.push
  ) {
    return {
      kind: "wait",
      reason: "name: を読めないワークフローの実行が現れるのを待っています",
    };
  }
  const running = prRuns.filter((run) => run.status !== "completed");
  if (running.length > 0) {
    return {
      kind: "wait",
      reason: `ワークフローの実行が終わるのを待っています: ${[...new Set(running.map(shownName))].join("、")}`,
    };
  }
  if (expectation.verdict === "unknown" && checks.length === 0 && namedRuns.length === 0) {
    return {
      kind: "wait",
      reason: "CI が来るかが分からないので、チェックが現れるのを待っています",
      uncertain: true,
    };
  }
  return { kind: "done" };
}
