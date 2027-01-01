/**
 * `okloom run` の結果を人に見せる文章：合格したときの PR の本文、人に回すときの Issue のコメント、
 * 自動マージをやめて人に回すときの PR のコメント、マージ後に落ちたときの Issue。
 *
 * PR の本文は `.github/pull_request_template.md` の見出し（関連 Issue・変えたこと・何で検証したか・
 * 追加した依存とその理由）に沿う。判定の中身は検証ゲート（formatGateReport）・評価役
 * （formatEvaluationReport）・承認判定（formatApprovalReport）の文章をそのまま使い、ここでは並べるだけにする。
 */

import { type ApprovalDecision, dependencyFiles, formatApprovalReport } from "./approval.ts";
import { type BaseCheckRecord, baseCheckPullRequestLines } from "./base-check.ts";
import { formatDuration } from "./budget.ts";
import { type EvaluationResult, formatEvaluationReport } from "./evaluator.ts";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import {
  type BaselineUpdate,
  formatBaselineChanges,
  formatGateReport,
  type GateResult,
  type GateStage,
  STAGE_LABELS,
} from "./gate.ts";
import { type HiddenChanges, hiddenSkippedLine } from "./hidden-changes.ts";
import { formatSeverity } from "./incident.ts";
import type { LoginRefreshRecord } from "./login-refresh.ts";
import { formatPerfSection, type PerfRecord } from "./perf.ts";
import { formatReportsSection, isEvaluatorDispute, type ProblemReport } from "./problem-report.ts";
import { verdictLabel } from "./readiness.ts";
import {
  type AttemptOutcome,
  type AttemptRecord,
  type CostedRun,
  type IncidentRecord,
  type MergeRoundOutcome,
  type MergeRoundRecord,
  totalCostUsd,
} from "./records.ts";
import { redactBeforeCut } from "./redact.ts";
import { formatFindingsSection, type ReviewFindingsRecord } from "./review-findings.ts";
import { formatSandboxSection, type SandboxRecord } from "./sandbox.ts";
import { formatStagingSection, type StagingRecord } from "./staging.ts";
import { formatTestQualitySection, type TestQualityResult } from "./test-quality.ts";
import { formatTestTimesSection, type TestTimesReport } from "./test-times.ts";
import { formatVerificationSection, type VerificationRecord } from "./verification.ts";
import { formatVulnerabilityUpdate, type VulnerabilityRecord } from "./vulnerability.ts";

/** PR の本文の上限。GitHub の上限（65,536 文字）より少し小さくする */
export const PR_BODY_MAX_CHARS = 60_000;
const WORKER_SUMMARY_MAX_CHARS = 4_000;
const FEEDBACK_MAX_CHARS = 6_000;
const COMMITS_SHOWN = 30;

/** 中身に含まれる ` の並びより長いフェンスで囲む */
export function fence(text: string, info = "text"): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const mark = "`".repeat(longest + 1);
  return `${mark}${info}\n${text.replace(/\n$/, "")}\n${mark}`;
}

/** 長い文を切る。切ると秘密の途中で切れて見分けられなくなるので、先に伏せる */
export function clip(text: string, max: number): string {
  const redacted = redactBeforeCut(text);
  return redacted.length > max ? `${redacted.slice(0, max)}\n…（以下省略）` : redacted;
}

export function cell(text: string): string {
  return text.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

const OUTCOME_LABELS: Readonly<Record<AttemptOutcome, string>> = {
  passed: "合格",
  gate_failed: "不合格（①②）",
  evaluator_failed: "不合格（③）",
  blocked: "中断（作業役には直せない）",
  worker_failed: "中断（作業役が終わらなかった）",
  no_changes: "中断（作業役がコミットを作らなかった）",
  evaluator_needs_human: "人に回す（③ が Issue のままでは決められないと判定）",
  perf_failed: "不合格（性能の比較）",
  staging_failed: "不合格（ステージング）",
  test_quality_failed: "不合格（テストの品質）",
  first_e2e_failed: "不合格（最初の E2E の確かめ）",
  commit_message_failed: "不合格（コミットのメッセージ）",
  evaluator_disputed: "人に回す（作業役が、③ の判定は Issue と食い違うと報告）",
};

/**
 * 作業役がベースからコミットを 1 件も作らなかった回の、人に向けた文章（decisions.md「M4 #86」）。
 * 作業役の最後の応答は判定に使っていない申告として添える（Issue がもう片付いている、と書くことが多い）
 */
export function formatNoChangesFeedback(workerSummary: string): string {
  const summary = workerSummary.trim();
  return [
    "作業役はベースからコミットを 1 件も作らずに終えたので、検証ゲートと評価役を起動しませんでした。",
    "",
    "作業役の最後の応答（判定には使っていない申告）:",
    summary === "" ? "（応答はありませんでした）" : clip(summary, WORKER_SUMMARY_MAX_CHARS),
  ].join("\n");
}

/**
 * 評価役が不合格にしたコミットのまま、作業役が、判定は Issue と食い違うと報告した回の、人に向けた文章（decisions.md「#479」）。
 * 報告の件数と長さは、読むとき（parseReports）に上限で切ってある
 */
export function formatDisputeFeedback(reports: readonly ProblemReport[]): string {
  return [
    "コミットは評価役が不合格にしたもののままで、作業役が、その判定は Issue と食い違うと報告したので、検証ゲートと評価役を起動しませんでした。",
    "",
    "作業役の報告（合格の根拠には使っていない申告）:",
    ...reports.filter(isEvaluatorDispute).map((r) => `- ${r.detail.replaceAll("\n", "\n  ")}`),
  ].join("\n");
}

function gateCell(attempt: AttemptRecord): string {
  if (attempt.gate === null) return "—";
  const retry = attempt.gate.e2eRetry ?? null;
  // E2E を同じコミットでやり直したこと（M4 #149）
  const retried =
    retry === null
      ? ""
      : retry.passed
        ? `（E2E が 1 回落ち、やり直して通った：${retry.kind}）`
        : "（E2E をやり直しても落ちた）";
  if (attempt.gate.ok) return `合格${retried}`;
  const { stage, kind } = attempt.gate;
  const label =
    stage !== null && Object.hasOwn(STAGE_LABELS, stage)
      ? STAGE_LABELS[stage as GateStage]
      : (stage ?? "");
  return `不合格：${label}（${kind ?? ""}）${retried}`;
}

function evaluatorCell(attempt: AttemptRecord): string {
  if (attempt.evaluator === null) return "—";
  if (attempt.evaluator.status === "pass") return "合格";
  const observed = attempt.observed.some((o) => o.target === "evaluator");
  return `不合格（${attempt.evaluator.status}）${observed ? "：observe なので止めず" : ""}`;
}

/** 各回の結果の表 */
export function formatAttemptsTable(attempts: readonly AttemptRecord[]): string {
  const lines = ["| 回 | 作業役 | ①② 検証ゲート | ③ 評価役 | 結果 |", "|---|---|---|---|---|"];
  for (const a of attempts) {
    const worker = a.worker.outcome === "ok" ? "完了" : `失敗（${a.worker.outcome}）`;
    const gateObserved = a.observed.filter((o) => o.target !== "evaluator").map((o) => o.kind);
    const gate =
      gateObserved.length === 0
        ? gateCell(a)
        : `${gateCell(a)}（observe で止めず：${gateObserved.join("、")}）`;
    lines.push(
      `| ${a.attempt} | ${worker} \`${a.headCommit.slice(0, 7)}\` | ${cell(gate)} | ${cell(evaluatorCell(a))} | ${OUTCOME_LABELS[a.outcome]} |`,
    );
  }
  return lines.join("\n");
}

/**
 * 各回の Okloom への報告の節（problem-report.ts）。なければ空文字。評価役の判定への異議で人に回した回の異議は、
 * その回の理由（formatDisputeFeedback）に載せるので除く
 */
export function formatAttemptReports(attempts: readonly AttemptRecord[]): string {
  return formatReportsSection(
    attempts.flatMap((a) =>
      a.reports
        .filter((report) => a.outcome !== "evaluator_disputed" || !isEvaluatorDispute(report))
        .map((report) => ({ ...report, attempt: a.attempt })),
    ),
  );
}

function costLine(run: CostedRun): string {
  const total = totalCostUsd(run);
  return `claude の費用（claude が返した値の合計）: $${total.toFixed(2)}`;
}

export type PullRequestInput = {
  readonly runId: string;
  readonly issue: { readonly number: number; readonly title: string };
  readonly attempts: readonly AttemptRecord[];
  /** 起動の前のログインの更新（run.json の loginRefreshes）。費用に数える */
  readonly loginRefreshes?: readonly LoginRefreshRecord[];
  /** 合格した回の ①② の結果 */
  readonly gate: GateResult;
  /** 合格した回の ③ の結果。評価役が off なら null */
  readonly evaluation: EvaluationResult | null;
  /** 検証の記録（verification.ts）。PR の本文に機械で読める形で載せる */
  readonly verification: VerificationRecord;
  /** 合格した回の作業役の最後の応答 */
  readonly workerSummary: string;
  /** ベースからのコミット（古い順）。`<ID> <題名>` */
  readonly commits: readonly string[];
  /** ベースから変わったファイル（リポジトリのルートから） */
  readonly changedFiles: readonly string[];
  /** 承認判定（approval.ts） */
  readonly approval: ApprovalDecision;
  /** 見えない文字の確かめの結果（run.json の hiddenCharacters）。省略時は何も書かない */
  readonly hiddenCharacters?: HiddenChanges | undefined;
  /** Okloom が記録し直した現在の動作の記録。記録し直していなければ null か省略 */
  readonly baselineUpdate?: BaselineUpdate | null;
  /** 障害の Issue なら、その印と重大度（run.json の incident）。障害でなければ null か省略 */
  readonly incident?: IncidentRecord | null;
  /** 依存の脆弱性の対応なら、アラートの印と lock ファイルで確かめた上げ幅（run.json の vulnerability）。ほかは null か省略 */
  readonly vulnerability?: VulnerabilityRecord | null;
  /** 性能の改善の Issue なら、新旧の比較（run.json の perf）。ほかは null か省略 */
  readonly perf?: PerfRecord | null;
  /** ステージングへのデプロイの段を動かしたなら、その結果（run.json の staging）。ほかは null か省略（#311） */
  readonly staging?: StagingRecord | null;
  /** テストの品質の硬いルールの結果（#347）。動かしていなければ null か省略 */
  readonly testQuality?: TestQualityResult | null;
  /** 合格の後の指摘（run.json の reviewFindings。#487）。聞いていなければ省略 */
  readonly reviewFindings?: ReviewFindingsRecord;
  /** check と E2E の時間を過去の実行と比べた結果（#466）。比べていなければ省略 */
  readonly testTimes?: TestTimesReport;
  /** 作業役を起動する前のベースの check（decisions.md「#321」）。明示で飛ばしたら、そのことを本文に残す */
  readonly baseCheck?: BaseCheckRecord | null;
  /** 作業役・評価役・検証ゲートのサンドボックス（run.json の sandbox。#348）。off なら null か省略 */
  readonly sandbox?: SandboxRecord | null;
};

/** 依存の脆弱性の対応の節（#298）。ほかの実行なら空 */
function vulnerabilitySection(vulnerability: VulnerabilityRecord | null | undefined): string[] {
  if (vulnerability === undefined || vulnerability === null) return [];
  const ids =
    vulnerability.cveId === null
      ? vulnerability.ghsaId
      : `${vulnerability.ghsaId}・${vulnerability.cveId}`;
  return [
    "## 依存の脆弱性",
    "",
    `この PR は Dependabot alert #${vulnerability.alert}（${ids}、重大度 ${vulnerability.severity}）の対応です。`,
    "",
    `- パッケージ：\`${vulnerability.package}\`（${vulnerability.ecosystem}、マニフェスト \`${vulnerability.manifest}\`、依存の関係 ${vulnerability.relationship ?? "不明"}、使いどころ ${vulnerability.scope ?? "不明"}）`,
    `- 脆弱な版の範囲：\`${vulnerability.vulnerableRange}\`、直した最初の版：\`${vulnerability.patched}\``,
    `- lock ファイルで確かめた更新：${vulnerability.update === null ? "（確かめていません）" : formatVulnerabilityUpdate(vulnerability, vulnerability.update)}`,
    "",
  ];
}

/** 障害の Issue の節。障害でなければ空 */
function incidentSection(incident: IncidentRecord | null | undefined): string[] {
  if (incident === undefined || incident === null) return [];
  return [
    "## 障害",
    "",
    `この PR は障害の Issue（ラベル ${incident.labels.map((label) => `\`${label}\``).join("・")}）の修正です。重大度：**${formatSeverity({ severity: incident.severity, labels: incident.severityLabels })}**${incident.severity === "high" ? "。重大度が high なので、承認判定の規則に関係なく人に回します" : ""}`,
    "",
  ];
}

/** 記録し直した現在の動作の記録の節。記録し直していなければ空 */
function baselineUpdateSection(update: BaselineUpdate | null | undefined): string[] {
  if (update === undefined || update === null) return [];
  return [
    "### 現在の動作の記録の更新",
    "",
    `検証ゲートの差分テスト（\`okloom baseline\`）で、次の ${update.changes.length} 件の入力が記録と違いました。評価役が Issue の求める変化と判定したので（下の「評価役」の表）、Okloom がこの入力だけを記録し直し、\`${update.recorded.path}\` をコミット \`${update.commit.slice(0, 7)}\` で更新しました。ほかの入力の記録は変えていません。下の「検証ゲート」は、記録し直した後にもう一度回した結果です。`,
    "",
    formatBaselineChanges(update.changes),
    "",
    `整形：${update.formatting.note}${update.formatting.commands.length === 0 ? "" : `（${update.formatting.commands.map((run) => `\`${run.command}\`：${verdictLabel(run.outcome)}`).join("、")}）`}`,
    "",
  ];
}

export function pullRequestTitle(issue: {
  readonly number: number;
  readonly title: string;
}): string {
  return `${issue.title} (#${issue.number})`;
}

/** 合格したときの PR の本文。PR テンプレートの見出しに沿う */
export function formatPullRequestBody(input: PullRequestInput): string {
  const { gate, evaluation, attempts, verification } = input;
  const { modes } = verification;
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
    ...incidentSection(input.incident),
    ...vulnerabilitySection(input.vulnerability),
    ...(input.perf === undefined || input.perf === null ? [] : [formatPerfSection(input.perf), ""]),
    ...(input.staging === undefined || input.staging === null
      ? []
      : [formatStagingSection(input.staging), ""]),
    ...baseCheckPullRequestLines(input.baseCheck),
    "## 何で検証したか（証拠）",
    "",
    `- E2E：${stageLine(modes.e2e, verification.methods.includes("e2e"), `${code(e2e)} を Okloom が動かして`, `。証拠 ${gate.evidence.length} 件（下の「検証ゲート」の表）`)}`,
    `- テスト：${stageLine(modes.check, verification.methods.includes("tests"), `${code(checks)} を Okloom が動かして`, "")}`,
    `- その他：${stageLine(modes.evaluator, verification.methods.includes("evaluator"), "独立した評価役が完了条件ごとに判定して", "（下の「評価役」の表）")}。${attempts.length} 回目で合格`,
    "",
    formatVerificationSection(verification),
    "",
    formatApprovalReport(input.approval),
    "",
    ...(input.hiddenCharacters === undefined || input.hiddenCharacters.skipped.length === 0
      ? []
      : [hiddenSkippedLine(input.hiddenCharacters), ""]),
    ...(input.sandbox === undefined || input.sandbox === null
      ? []
      : [formatSandboxSection(input.sandbox), ""]),
    ...(input.testQuality === undefined || input.testQuality === null
      ? []
      : [formatTestQualitySection(input.testQuality), ""]),
    ...(input.testTimes === undefined ? [] : [formatTestTimesSection(input.testTimes), ""]),
    ...baselineUpdateSection(input.baselineUpdate),
  ];
  const tail = [
    "",
    "### 各回の結果",
    "",
    formatAttemptsTable(attempts),
    "",
    costLine(input),
    ...withBlank(formatAttemptReports(attempts)),
    "",
    "## 追加した依存とその理由",
    "",
    deps.length === 0
      ? "なし（依存の定義ファイルは変わっていません）"
      : [
          "依存の定義ファイルが変わっています。何を足したかと、その理由を確かめてください（Okloom には判定できないので、承認判定で人に回します）:",
          "",
          ...deps.map((path) => `- \`${path}\``),
        ].join("\n"),
    "",
    "---",
    "",
    `Okloom が作成しました（実行 ID \`${input.runId}\`）。`,
  ];
  const evaluationText = [
    evaluation === null
      ? "### 評価役：動かしていません（設定の modes.evaluator が off）"
      : formatEvaluationReport(evaluation),
    ...(input.reviewFindings === undefined
      ? []
      : ["", formatFindingsSection(input.reviewFindings)]),
  ].join("\n");
  const fixed = [...head, ...tail].join("\n").length + evaluationText.length + 4;
  const gateText = formatGateReport(gate, Math.max(2_000, PR_BODY_MAX_CHARS - fixed - 200));
  const body = redactBeforeCut([...head, gateText, "", evaluationText, ...tail].join("\n"));
  return body.length > PR_BODY_MAX_CHARS
    ? `${body.slice(0, PR_BODY_MAX_CHARS - 40)}\n\n…（上限を超えたので以下省略）`
    : body;
}

/** 空でなければ、前に空行を付けて返す */
function withBlank(section: string): string[] {
  return section === "" ? [] : ["", section];
}

/** 「何で検証したか」の 1 行。モードと、動かして合格したかで書き分ける */
function stageLine(mode: string, passed: boolean, what: string, after: string): string {
  if (mode === "off") return "動かしていません（設定の modes で off）";
  if (passed) return `${what}合格${mode === "observe" ? "（observe）" : ""}${after}`;
  return `${what}落ちましたが、observe なので止めませんでした${after}`;
}

export type HandOffInput = {
  readonly runId: string;
  readonly branch: string;
  readonly attempts: readonly AttemptRecord[];
  /** 起動の前のログインの更新（run.json の loginRefreshes）。費用に数える */
  readonly loginRefreshes?: readonly LoginRefreshRecord[];
  /** 合格の後の指摘（run.json の reviewFindings）。費用にだけ数える */
  readonly reviewFindings?: ReviewFindingsRecord;
  /** 人に回した理由の 1 文 */
  readonly headline: string;
  /** ブランチを push したか（PR の作成だけが失敗したとき true） */
  readonly pushed: boolean;
  /** 作業役のコミットがなく、ブランチも片付けた。残っているとは書かない */
  readonly noCommits?: boolean;
  /** Issue の種類。省略時は task。評価役の判定への異議の後の直し方を書き分ける（#479） */
  readonly issueKind?: "task" | "incident" | "deps";
};

/** 評価役の判定への異議で人に回したときの、Issue の直し方。次の実行に効くものを、Issue の種類ごとに示す（#479） */
const DISPUTE_NEXT_STEPS: Readonly<Record<NonNullable<HandOffInput["issueKind"]>, string>> = {
  task: "どちらの読み方が正しいかを Issue の完了条件に書き足してからラベルを外すと、次の実行では作業役も評価役もその条件で進めます。",
  // 完了条件は Okloom の決まった文で、報告の項目だけが作業役と評価役に渡る（incident.ts）
  incident:
    "どちらの読み方が正しいかを、Issue の報告の項目（期待した動きなど）に書き足してからラベルを外すと、次の実行では作業役も評価役もその項目を読んで進めます。障害の Issue の完了条件は Okloom が決めた文なので、完了条件の見出しを足しても使いません。",
  // ゴール・理由・完了条件は、取り込むたびにアラートから組む（vulnerability.ts）
  deps: "この Issue の完了条件は、取り込むたびにアラートから組み直すので、Issue に書き足しても次の実行には渡りません。評価役の理由と作業役の変更を読み比べ、人が更新を取り込むか直すかを決めてください。",
};

/** 人に回すときの Issue のコメント。各回の落ちた理由を並べる */
export function formatHandOffComment(input: HandOffInput): string {
  const lines = [
    `${input.headline}（実行 ID \`${input.runId}\`）`,
    "",
    formatAttemptsTable(input.attempts),
    "",
    costLine(input),
    "",
  ];
  const reports = formatAttemptReports(input.attempts);
  if (reports !== "") lines.push(reports, "");
  for (const a of input.attempts) {
    if (a.feedback === null) continue;
    lines.push(
      `### ${a.attempt} 回目：${OUTCOME_LABELS[a.outcome]}`,
      "",
      // 異議の報告は、ほかのどこにも載せないので切らない（件数と長さは、読むときの上限まで）
      fence(
        a.outcome === "evaluator_disputed"
          ? redactBeforeCut(a.feedback)
          : clip(a.feedback, FEEDBACK_MAX_CHARS),
      ),
      "",
    );
  }
  if (input.attempts.at(-1)?.outcome === "no_changes") {
    // 何も変えなかった。片付いているかを決めるのは人（decisions.md「M4 #86」）
    lines.push(
      "作業役はコミットを作っていません。この Issue がすでに片付いているなら、閉じてください。",
      "",
      `まだ片付いていないなら、作業役に足りなかった情報（どこがまだ違うか）を Issue に書き足してから \`${LABEL_NEEDS_HUMAN}\` ラベルを外すと、次の \`okloom run\` でベースの最新から取り込み直します。`,
    );
    return lines.join("\n");
  }
  if (input.attempts.at(-1)?.outcome === "evaluator_needs_human") {
    // 評価役が人が決めるべきと判定した。作業役にはやり直させていない（decisions.md「M5 #188」）
    lines.push(
      "評価役は、この Issue のままでは決められないこと（上の「人が決めること」）があると判定したので、作業役にやり直させずに人に回しました。作業役の変更はマージしていません。",
      "",
    );
  }
  const last = input.attempts.at(-1);
  if (last?.outcome === "evaluator_disputed") {
    // 評価役と作業役のどちらが正しいかは人が決める（decisions.md「#479」）
    const rejected = input.attempts.findLast((a) => a.outcome === "evaluator_failed");
    lines.push(
      `評価役の理由は上の「${rejected?.attempt} 回目」に、作業役の報告は「${last.attempt} 回目」にあります。Okloom はどちらが正しいかを決めていません。作業役の変更は合格にしておらず、マージしていません。`,
      "",
      DISPUTE_NEXT_STEPS[input.issueKind ?? "task"],
      "",
    );
  }
  if (input.noCommits !== true) {
    lines.push(
      input.pushed
        ? `作業役のコミットは、ブランチ \`${input.branch}\` に push してあります。`
        : `作業役のコミットは、手元のブランチ \`${input.branch}\` に残っています（push していません）。`,
      "",
    );
  }
  lines.push(
    `確かめてから \`${LABEL_NEEDS_HUMAN}\` ラベルを外すと、次の \`okloom run\` でベースの最新から取り込み直します。`,
  );
  return lines.join("\n");
}

/** ランナー自身の失敗（git・gh など）で止まり、PR がないときに Issue に書くコメント（#468） */
export function formatRunFailedComment(input: {
  readonly runId: string;
  readonly branch: string;
  readonly reason: string;
}): string {
  return [
    `Okloom はこの Issue の作業の途中で失敗したので、人に回しました（実行 ID \`${input.runId}\`）。`,
    "",
    "理由：",
    "",
    fence(clip(input.reason, FEEDBACK_MAX_CHARS)),
    "",
    `作業役のコミットがあれば、手元のブランチ \`${input.branch}\` に残っています。理由を確かめてから \`${LABEL_NEEDS_HUMAN}\` ラベルを外すと、次の \`okloom run\` でベースの最新から取り込み直します。`,
  ].join("\n");
}

/** ランナー自身の失敗で止まり、PR があるときに PR に書くコメント（#468） */
export function formatPullRequestFailedComment(input: {
  readonly runId: string;
  readonly reason: string;
}): string {
  return [
    `Okloom はこの PR を作った後に失敗したので、人に回しました。自動マージしません（実行 ID \`${input.runId}\`）。`,
    "",
    "理由：",
    "",
    fence(clip(input.reason, FEEDBACK_MAX_CHARS)),
    "",
    "PR の状態と中身を確かめて、人がマージするか閉じてください。",
  ].join("\n");
}

const MERGE_ROUND_LABELS: Readonly<Record<MergeRoundOutcome, string>> = {
  merged: "マージした",
  base_moved: "ベースが進んだので取り込み直し",
  conflict: "衝突",
  gate_failed: "①② で不合格",
  escalated: "承認判定で人に回す",
  checks_failed: "CI のチェックが落ちた",
  stopped: "人が止めた",
  timeout: "時間切れ",
  error: "失敗",
};

/** 自動マージの各巡の表 */
/**
 * 自動マージした後も開いていた Issue を Okloom が閉じる理由。
 * - `not_default`：既定のブランチ以外へのマージ。GitHub と GitLab は既定のブランチへのマージでしか PR の `Closes` で閉じない
 * - `not_closed`：既定のブランチへのマージなのに、待つ上限を過ぎても `Closes` で閉じられなかった（GitLab は後で閉じる）
 * - `unknown_default`：既定のブランチを読めず、`Closes` で閉じられるかが分からない
 */
export type MergedIssueCloseReason =
  | { readonly kind: "not_default" }
  | { readonly kind: "not_closed"; readonly waitedMs: number }
  | { readonly kind: "unknown_default" };

/** Okloom が Issue を閉じたときに標準出力に出す理由（括弧の中） */
export function formatMergedIssueCloseReason(reason: MergedIssueCloseReason): string {
  switch (reason.kind) {
    case "not_default":
      return "既定のブランチ以外へのマージのため";
    case "not_closed":
      return "既定のブランチへのマージだが、待つ上限を過ぎても Closes で閉じられなかったため";
    case "unknown_default":
      return "既定のブランチを読めず、Closes で閉じられるかが分からないため";
  }
}

/** 自動マージした後も開いていた Issue に付けるコメント。理由は事実（ベースが既定のブランチか・待ったか）に合わせる */
export function formatMergedIssueComment(input: {
  readonly runId: string;
  readonly pullRequest: string;
  readonly baseBranch: string;
  readonly mergeCommit: string;
  readonly reason: MergedIssueCloseReason;
}): string {
  const base = `\`${input.baseBranch}\``;
  const why =
    input.reason.kind === "not_default"
      ? `${base} はリポジトリの既定のブランチではないので、PR の \`Closes\` ではこの Issue が閉じられません。`
      : input.reason.kind === "not_closed"
        ? `${base} はリポジトリの既定のブランチなので PR の \`Closes\` でこの Issue が閉じられるはずですが、マージの後 ${formatDuration(input.reason.waitedMs)}待っても開いたままでした。`
        : "リポジトリの既定のブランチを読めなかったので、PR の `Closes` でこの Issue が閉じられるかが分かりません。";
  return [
    `Okloom が ${input.pullRequest} を ${base} に自動マージしました（\`${input.mergeCommit.slice(0, 7)}\`、実行 ID \`${input.runId}\`）。`,
    "",
    `${why}取り込み直さないよう、Okloom が閉じます。`,
  ].join("\n");
}

export function formatMergeRoundsTable(rounds: readonly MergeRoundRecord[]): string {
  const lines = ["| 巡 | ベース | 取り込んだコミット | ①② | 結末 |", "|---|---|---|---|---|"];
  for (const r of rounds) {
    const gate = r.gate === null ? "—" : r.gate.ok ? "合格" : `不合格（${r.gate.kind ?? ""}）`;
    const commit = r.commit === null ? "—" : `\`${r.commit.slice(0, 7)}\``;
    lines.push(
      `| ${r.round} | \`${r.base.slice(0, 7)}\` | ${commit} | ${gate} | ${MERGE_ROUND_LABELS[r.outcome]} |`,
    );
  }
  return lines.join("\n");
}

export type MergeHandOffInput = {
  readonly runId: string;
  /** 人に回した理由の 1 文 */
  readonly reason: string;
  /** 衝突したファイル・落ちた理由など。なければ空 */
  readonly details: string;
  readonly rounds: readonly MergeRoundRecord[];
};

/** 自動マージをやめて PR を人に回すときの、PR のコメント */
export function formatMergeHandOffComment(input: MergeHandOffInput): string {
  const lines = [
    `Okloom はこの PR を自動マージせず、人に回しました（実行 ID \`${input.runId}\`）。`,
    "",
    `理由：${input.reason}`,
    "",
  ];
  if (input.details.trim() !== "") {
    lines.push(clip(input.details, FEEDBACK_MAX_CHARS), "");
  }
  if (input.rounds.length > 0) {
    lines.push(formatMergeRoundsTable(input.rounds), "");
  }
  const issueClosed = input.rounds
    .at(-1)
    ?.approval?.hits.some((hit) => hit.rule === "issue_closed");
  lines.push(
    `\`${LABEL_NEEDS_REVIEW}\` を付けたので、Okloom はこの PR をもうマージしません。確かめて、人がマージするか閉じてください。${
      issueClosed === true
        ? "Issue は閉じられているので、開き直さなければ Okloom は取り込みません。"
        : "閉じると、次の `okloom run` が Issue をベースの最新から取り込み直します。"
    }`,
  );
  return lines.join("\n");
}

/** 自動マージの結果を確かめられなかったときの、PR のコメント（decisions.md「#467」） */
export function formatMergeUnknownComment(input: {
  readonly runId: string;
  readonly issueNumber: number;
  readonly reason: string;
  /** 失敗したマージの操作と、読み直して分かったこと */
  readonly details: string;
}): string {
  return [
    `Okloom はこの PR の自動マージを試み、結果を確かめられないまま人に回しました（実行 ID \`${input.runId}\`）。`,
    "",
    `理由：${input.reason}`,
    "",
    clip(input.details, FEEDBACK_MAX_CHARS),
    "",
    "この PR の状態を見て、次のとおりにしてください。",
    "",
    `- マージされていれば：Okloom はマージ後の検証をしていないので、ベースブランチで検証のコマンドが通ることを確かめ、Issue #${input.issueNumber} が開いたままなら閉じる`,
    "- マージキューに入っているか、マージの処理の途中なら：終わるのを待ってから、上か下のとおりにする",
    `- 開いていれば：中身を確かめて、マージするか閉じる。もう一度 Okloom に任せるなら、PR を閉じて、Issue の \`${LABEL_NEEDS_HUMAN}\` を外す`,
  ].join("\n");
}

/** PR が、判定と違うコミットかブランチでマージされていたときの、PR のコメント（decisions.md「#467」） */
export function formatMergedElsewhereComment(input: {
  readonly runId: string;
  readonly issueNumber: number;
  readonly reason: string;
}): string {
  return [
    `${input.reason}（実行 ID \`${input.runId}\`）。`,
    "",
    "Okloom は、このマージの中身を判定しておらず、マージ後の検証もしていません。",
    "",
    `中身と、マージ先のブランチで検証のコマンドが通ることを確かめ、Issue #${input.issueNumber} が片付いていれば閉じてください。もう一度 Okloom に任せるなら、Issue の \`${LABEL_NEEDS_HUMAN}\` を外してください。`,
  ].join("\n");
}

export type BaseFailedInput = {
  readonly runId: string;
  readonly baseBranch: string;
  /** 検証したベースブランチのコミット */
  readonly commit: string;
  /** Okloom のマージでできたコミット */
  readonly mergeCommit: string;
  readonly pullRequest: string;
  readonly issueNumber: number;
  /** 落ちた理由（formatGateFeedback の文章など） */
  readonly failure: string;
  /** 検証ゲートの判定が出たか。false なら、環境の失敗や git の設定の変化で動かせなかった（#446） */
  readonly judged: boolean;
};

/** マージ後のベースブランチの検証ゲートを動かせなかったときの Issue。変更が落ちたとは書かない（docs/decisions.md「#446」） */
function formatBaseUnverifiedIssue(
  input: BaseFailedInput,
  short: string,
): { title: string; body: string } {
  return {
    title: `${input.baseBranch} を、Okloom の自動マージの後に検証できませんでした（${short}）`,
    body: [
      "## ゴール",
      "",
      `検証ゲート（①型・lint・テスト、②E2E と証拠）を動かせなかった原因をなくし、ベースブランチ \`${input.baseBranch}\` が合格することを確かめる。`,
      "",
      "## 理由",
      "",
      `Okloom が ${input.pullRequest}（Issue #${input.issueNumber}）を自動マージした後、\`${input.baseBranch}\` の先端 \`${input.commit}\` で検証ゲートをもう一度回そうとしましたが、動かせませんでした（実行 ID \`${input.runId}\`）。変更が検証で落ちたのではありません。マージの前には、最新のベースを取り込んだ状態で合格していました。`,
      "",
      fence(clip(input.failure, FEEDBACK_MAX_CHARS)),
      "",
      "## 完了条件",
      "",
      "- 上の原因がなくなっている",
      `- \`${input.baseBranch}\` の先端で、検証ゲートの ①② が通ることを確かめた`,
      "",
      "## 参考",
      "",
      `- 実行記録：git の共通ディレクトリの下の \`okloom/runs/${input.runId}/\``,
    ].join("\n"),
  };
}

/**
 * マージ後のベースブランチの検証で落ちたか、検証できなかったときに作る Issue。「タスク」テンプレートの見出しで書く。
 * Okloom が取り込むラベルは付けない（直し方を人が決める）
 */
export function formatBaseFailedIssue(input: BaseFailedInput): { title: string; body: string } {
  const short = input.commit.slice(0, 7);
  if (!input.judged) return formatBaseUnverifiedIssue(input, short);
  return {
    title: `${input.baseBranch} が、Okloom の自動マージの後の検証で落ちました（${short}）`,
    body: [
      "## ゴール",
      "",
      `ベースブランチ \`${input.baseBranch}\` を、検証ゲート（①型・lint・テスト、②E2E と証拠）に合格する状態に戻す。`,
      "",
      "## 理由",
      "",
      `Okloom が ${input.pullRequest}（Issue #${input.issueNumber}）を自動マージした後、\`${input.baseBranch}\` の先端 \`${input.commit}\` で検証ゲートをもう一度回したところ、落ちました（実行 ID \`${input.runId}\`）。マージの前には、最新のベースを取り込んだ状態で合格していました。マージの直前にほかの変更が入ったか、テストが不安定な可能性があります。Okloom は自動ではリバートしません。`,
      "",
      fence(clip(input.failure, FEEDBACK_MAX_CHARS)),
      "",
      "## 完了条件",
      "",
      `- \`${input.baseBranch}\` の先端で、検証ゲートの ①② が通る（直すか、マージのコミット \`${input.mergeCommit}\` をリバートする）`,
      "- テストが不安定だったなら、原因を直すか、不安定なことを Issue に残す",
      "",
      "## 参考",
      "",
      `- 実行記録：git の共通ディレクトリの下の \`okloom/runs/${input.runId}/\`（\`after-merge/\` に検証ゲートのログ）`,
    ].join("\n"),
  };
}
