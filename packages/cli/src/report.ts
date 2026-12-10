/**
 * `okloom run` の結果を人に見せる文章：合格したときの PR の本文と、人に回すときの Issue のコメント。
 *
 * PR の本文は `.github/pull_request_template.md` の見出し（関連 Issue・変えたこと・何で検証したか・
 * 追加した依存とその理由）に沿う。判定の中身は検証ゲート（formatGateReport）と評価役
 * （formatEvaluationReport）の文章をそのまま使い、ここでは並べるだけにする。
 */
import { type EvaluationResult, formatEvaluationReport } from "./evaluator.ts";
import {
  formatGateReport,
  type GateFailureKind,
  type GateResult,
  type GateStage,
  STAGE_LABELS,
} from "./gate.ts";
import { LABEL_NEEDS_HUMAN } from "./github.ts";

/** 1 回の試行（作業役 → ①② → ③）の結末 */
export type AttemptOutcome =
  /** ①②③ に合格した */
  | "passed"
  /** ①② で落ちた。作業役に直させる */
  | "gate_failed"
  /** ③ で落ちた。作業役に直させる */
  | "evaluator_failed"
  /** 作業役には直せない理由で止まった（設定・git・評価役の起動など）。人に回す */
  | "blocked"
  /** 作業役が最後まで動かなかった（claude の失敗・時間切れなど）。人に回す */
  | "worker_failed";

/** 1 回の試行の記録。実行記録（run.json）の attempts に入り、PR とコメントにも使う */
export type AttemptRecord = {
  readonly attempt: number;
  readonly worker: {
    /** 実行記録のディレクトリからの相対パス */
    readonly record: string;
    readonly outcome: string;
    readonly reason: string | null;
    readonly costUsd: number | null;
    readonly sessionId: string | null;
  };
  /** 作業役が終わったときの HEAD */
  readonly headCommit: string;
  readonly gate: {
    readonly dir: string;
    readonly ok: boolean;
    readonly stage: GateStage | null;
    readonly kind: GateFailureKind | null;
    readonly reason: string | null;
  } | null;
  readonly evaluator: {
    readonly dir: string;
    readonly status: string;
    readonly reason: string;
    readonly costUsd: number | null;
  } | null;
  readonly outcome: AttemptOutcome;
  /** 落ちた理由を作業役・人に向けて書いた文章。合格なら null */
  readonly feedback: string | null;
};

/** PR の本文の上限。GitHub の上限（65,536 文字）より少し小さくする */
export const PR_BODY_MAX_CHARS = 60_000;
const WORKER_SUMMARY_MAX_CHARS = 4_000;
const FEEDBACK_MAX_CHARS = 6_000;
const COMMITS_SHOWN = 30;

/** 依存の定義ファイル。変わっていれば、PR の「追加した依存」に挙げる */
const DEPENDENCY_FILES =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?)$/;

export function dependencyFiles(paths: readonly string[]): string[] {
  return paths.filter((path) => DEPENDENCY_FILES.test(path));
}

/** 中身に含まれる ` の並びより長いフェンスで囲む */
function fence(text: string, info = "text"): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const mark = "`".repeat(longest + 1);
  return `${mark}${info}\n${text.replace(/\n$/, "")}\n${mark}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n…（以下省略）` : text;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

const OUTCOME_LABELS: Readonly<Record<AttemptOutcome, string>> = {
  passed: "合格",
  gate_failed: "不合格（①②）",
  evaluator_failed: "不合格（③）",
  blocked: "中断（作業役には直せない）",
  worker_failed: "中断（作業役が終わらなかった）",
};

function gateCell(attempt: AttemptRecord): string {
  if (attempt.gate === null) return "—";
  if (attempt.gate.ok) return "合格";
  const { stage, kind } = attempt.gate;
  return `不合格：${stage === null ? "" : STAGE_LABELS[stage]}（${kind ?? ""}）`;
}

function evaluatorCell(attempt: AttemptRecord): string {
  if (attempt.evaluator === null) return "—";
  return attempt.evaluator.status === "pass" ? "合格" : `不合格（${attempt.evaluator.status}）`;
}

/** 各回の結果の表 */
export function formatAttemptsTable(attempts: readonly AttemptRecord[]): string {
  const lines = ["| 回 | 作業役 | ①② 検証ゲート | ③ 評価役 | 結果 |", "|---|---|---|---|---|"];
  for (const a of attempts) {
    const worker = a.worker.outcome === "ok" ? "完了" : `失敗（${a.worker.outcome}）`;
    lines.push(
      `| ${a.attempt} | ${worker} \`${a.headCommit.slice(0, 7)}\` | ${cell(gateCell(a))} | ${cell(evaluatorCell(a))} | ${OUTCOME_LABELS[a.outcome]} |`,
    );
  }
  return lines.join("\n");
}

function costLine(attempts: readonly AttemptRecord[]): string {
  const total = attempts.reduce(
    (sum, a) => sum + (a.worker.costUsd ?? 0) + (a.evaluator?.costUsd ?? 0),
    0,
  );
  return `claude の費用（claude が返した値の合計）: $${total.toFixed(2)}`;
}

export type PullRequestInput = {
  readonly runId: string;
  readonly issue: { readonly number: number; readonly title: string };
  readonly attempts: readonly AttemptRecord[];
  /** 合格した回の ①② の結果 */
  readonly gate: GateResult;
  /** 合格した回の ③ の結果 */
  readonly evaluation: EvaluationResult;
  /** 合格した回の作業役の最後の応答 */
  readonly workerSummary: string;
  /** ベースからのコミット（古い順）。`<ID> <題名>` */
  readonly commits: readonly string[];
  /** ベースから変わったファイル（リポジトリのルートから） */
  readonly changedFiles: readonly string[];
};

export function pullRequestTitle(issue: {
  readonly number: number;
  readonly title: string;
}): string {
  return `${issue.title} (#${issue.number})`;
}

/** 合格したときの PR の本文。PR テンプレートの見出しに沿う */
export function formatPullRequestBody(input: PullRequestInput): string {
  const { gate, evaluation, attempts } = input;
  const checks = gate.commands.filter((run) => run.stage === "check").map((run) => run.command);
  const e2e = gate.commands.filter((run) => run.stage === "e2e").map((run) => run.command);
  const code = (items: readonly string[]): string =>
    items.length === 0 ? "なし" : items.map((item) => `\`${item}\``).join("、");
  const commits = input.commits.slice(0, COMMITS_SHOWN).map((line) => {
    const [id = "", ...subject] = line.split(" ");
    return `- \`${id.slice(0, 7)}\` ${subject.join(" ")}`;
  });
  if (input.commits.length > COMMITS_SHOWN) {
    commits.push(`- ほか ${input.commits.length - COMMITS_SHOWN} 件`);
  }
  const deps = dependencyFiles(input.changedFiles);

  const head = [
    "## 関連 Issue",
    "",
    `Closes #${input.issue.number}`,
    "",
    "## 変えたこと",
    "",
    "作業役の最後の応答（作業役の申告で、合否の判定には使っていません）:",
    "",
    fence(clip(input.workerSummary.trim() || "（応答なし）", WORKER_SUMMARY_MAX_CHARS)),
    "",
    "コミット:",
    "",
    ...commits,
    "",
    "## 何で検証したか（証拠）",
    "",
    `- E2E：${code(e2e)} を Okloom が動かして合格。証拠 ${gate.evidence.length} 件（下の「検証ゲート」の表）`,
    `- テスト：${code(checks)} を Okloom が動かして合格`,
    `- その他：独立した評価役が完了条件ごとに判定して合格（下の「評価役」の表）。${attempts.length} 回目で合格`,
    "",
  ];
  const tail = [
    "",
    "### 各回の結果",
    "",
    formatAttemptsTable(attempts),
    "",
    costLine(attempts),
    "",
    "## 追加した依存とその理由",
    "",
    deps.length === 0
      ? "なし（依存の定義ファイルは変わっていません）"
      : [
          "依存の定義ファイルが変わっています。何を足したかと、その理由を確かめてください（Okloom は判定していません）:",
          "",
          ...deps.map((path) => `- \`${path}\``),
        ].join("\n"),
    "",
    "---",
    "",
    `Okloom が作成しました（実行 ID \`${input.runId}\`）。`,
  ];
  const evaluationText = formatEvaluationReport(evaluation);
  const fixed = [...head, ...tail].join("\n").length + evaluationText.length + 4;
  const gateText = formatGateReport(gate, Math.max(2_000, PR_BODY_MAX_CHARS - fixed - 200));
  const body = [...head, gateText, "", evaluationText, ...tail].join("\n");
  return body.length > PR_BODY_MAX_CHARS
    ? `${body.slice(0, PR_BODY_MAX_CHARS - 40)}\n\n…（上限を超えたので以下省略）`
    : body;
}

export type HandOffInput = {
  readonly runId: string;
  readonly branch: string;
  readonly attempts: readonly AttemptRecord[];
  /** 人に回した理由の 1 文 */
  readonly headline: string;
  /** ブランチを push したか（PR の作成だけが失敗したとき true） */
  readonly pushed: boolean;
};

/** 人に回すときの Issue のコメント。各回の落ちた理由を並べる */
export function formatHandOffComment(input: HandOffInput): string {
  const lines = [
    `${input.headline}（実行 ID \`${input.runId}\`）`,
    "",
    formatAttemptsTable(input.attempts),
    "",
  ];
  for (const a of input.attempts) {
    if (a.feedback === null) continue;
    lines.push(
      `### ${a.attempt} 回目：${OUTCOME_LABELS[a.outcome]}`,
      "",
      fence(clip(a.feedback, FEEDBACK_MAX_CHARS)),
      "",
    );
  }
  lines.push(
    input.pushed
      ? `作業役のコミットは、ブランチ \`${input.branch}\` に push してあります。`
      : `作業役のコミットは、手元のブランチ \`${input.branch}\` に残っています（push していません）。`,
    "",
    `確かめてから \`${LABEL_NEEDS_HUMAN}\` ラベルを外すと、次の \`okloom run\` でベースの最新から取り込み直します。`,
  );
  return lines.join("\n");
}
