/**
 * 作業役と評価役が、Okloom 自身の問題（hook の誤検知、ゲートの判定の誤りなど）を報告する形
 * （docs/decisions.md「M2 #60」）。
 *
 * どちらの役も、最後の応答を `--json-schema` で決まった形にし、その `okloomReports` に 1 件ずつ書く。
 * 作業役の形は `WORKER_OUTPUT_SCHEMA`（何を変えたかの `summary` と報告）、評価役は判定の形
 * （evaluator.ts の VERDICT_SCHEMA）に同じ項目を足す。ランナーは形を検証し直し、崩れた報告は
 * 読み飛ばす（報告は作業の合否に使わない。ただし、評価役が不合格にしたコミットのまま作業役が target
 * "evaluator" を報告したら、やり直しを続けずに人に回す。decisions.md「#479」）。読めた報告は run.json の試行の `reports` に残し、
 * PR の本文と人に回すコメントに載せる。
 */
import { redactBeforeCut } from "./redact.ts";

/** 報告の対象 */
export const REPORT_TARGETS = [
  /** Stop hook（終わる前の確認）が、満たしている条件を満たしていないとした */
  "stop_hook",
  /** PreToolUse hook（保護されたパス・危ないコマンド）が、止めなくてよいものを止めた */
  "pre_tool_use_hook",
  /** 検証ゲート ①②（コマンドの扱い・証拠・保護されたパスの判定）の誤り */
  "gate",
  /** 評価役の判定（作業役から見た、前の回の判定の誤り） */
  "evaluator",
  /** Okloom が書いたプロンプトの指示の矛盾・不足 */
  "prompt",
  "other",
] as const;
export type ReportTarget = (typeof REPORT_TARGETS)[number];

/** 報告した役 */
export const REPORT_ROLES = ["worker", "evaluator"] as const;
export type ReportRole = (typeof REPORT_ROLES)[number];

/** 報告 1 件。run.json の試行の reports に入る */
export type ProblemReport = {
  readonly role: ReportRole;
  readonly target: ReportTarget;
  readonly detail: string;
};

/** 1 件の detail の上限。超えた分は切る */
export const REPORT_DETAIL_MAX_CHARS = 2_000;
/** 1 回の応答から読む件数の上限 */
export const REPORTS_MAX = 10;

/** `okloomReports` の JSON Schema。作業役と評価役の形の両方に入れる */
export const REPORTS_SCHEMA = {
  type: "array",
  maxItems: REPORTS_MAX,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["target", "detail"],
    properties: {
      target: { type: "string", enum: REPORT_TARGETS },
      detail: { type: "string", minLength: 1 },
    },
  },
} as const;

/** 作業役に `--json-schema` で渡す、最後の応答の形 */
export const WORKER_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "okloomReports"],
  properties: {
    summary: { type: "string", minLength: 1 },
    okloomReports: REPORTS_SCHEMA,
  },
} as const;

/** プロンプトに書く、報告のしかた（作業役と評価役で同じ文） */
export const REPORT_INSTRUCTIONS = `okloomReports には、Okloom 自身の問題に気づいたときだけ書いてください（なければ空の配列）。たとえば、hook が正しい操作を止めた（誤検知）、検証ゲートや評価役の判定が誤っている、このプロンプトの指示が矛盾している・足りない、などです。1 件につき target（${REPORT_TARGETS.map((t) => `"${t}"`).join("・")} のどれか）と detail（何が起きて、なぜ誤りと考えたか。コマンドやパスを添える）を書きます。報告は Okloom の作者が読んで Okloom を直すためのもので、この仕事の合否には使いません。Issue の作業の難しさや、自分の変更の不合格の言い訳は書かないでください。`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 応答の `okloomReports` を読む。項目がなければ空。形の崩れた要素は読み飛ばし、件数と長さは上限で切る
 * （報告は合否に使わないので、崩れていても仕事は止めない）
 */
export function parseReports(value: unknown, role: ReportRole): ProblemReport[] {
  if (!isRecord(value) || !Array.isArray(value.okloomReports)) return [];
  const reports: ProblemReport[] = [];
  for (const item of value.okloomReports) {
    if (reports.length >= REPORTS_MAX) break;
    if (!isRecord(item)) continue;
    const { target, detail } = item;
    if (!(REPORT_TARGETS as readonly unknown[]).includes(target)) continue;
    if (typeof detail !== "string" || detail.trim() === "") continue;
    const text = redactBeforeCut(detail.trim());
    reports.push({
      role,
      target: target as ReportTarget,
      detail:
        text.length > REPORT_DETAIL_MAX_CHARS
          ? `${text.slice(0, REPORT_DETAIL_MAX_CHARS)}…（以下省略）`
          : text,
    });
  }
  return reports;
}

/** 作業役による、評価役の判定への異議か（decisions.md「#479」） */
export function isEvaluatorDispute(report: ProblemReport): boolean {
  return report.role === "worker" && report.target === "evaluator";
}

/**
 * 作業役が終えたときのコミットが、評価役 ③ が最後に不合格にしたものと同じで、その判定への異議を報告したか。
 * 間に別の不合格が挟まっていてもよい。中身の文は読まない。コミットは、どちらもランナーが作業役の直後に決めた ID
 */
export function disputesEvaluation(input: {
  /** 評価役 ③ が最後に不合格にしたコミット。まだなければ null */
  readonly rejectedCommit: string | null;
  readonly headCommit: string;
  readonly reports: readonly ProblemReport[];
}): boolean {
  return input.rejectedCommit === input.headCommit && input.reports.some(isEvaluatorDispute);
}

/** 作業役の最後の応答。決まった形でなければ、応答の文章をそのまま summary にし、報告はなし */
export function parseWorkerOutput(
  structuredOutput: unknown,
  result: string,
): { readonly summary: string; readonly reports: ProblemReport[] } {
  const summary =
    isRecord(structuredOutput) &&
    typeof structuredOutput.summary === "string" &&
    structuredOutput.summary.trim() !== ""
      ? structuredOutput.summary
      : result;
  return { summary, reports: parseReports(structuredOutput, "worker") };
}

const ROLE_LABELS: Readonly<Record<ReportRole, string>> = {
  worker: "作業役",
  evaluator: "評価役",
};

/** 中身に含まれる ` の並びより長いフェンスで囲む */
function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const mark = "`".repeat(longest + 1);
  return `${mark}text\n${text}\n${mark}`;
}

/**
 * PR の本文と人に回すコメントに載せる節。報告がなければ空文字。
 * 報告はエージェントが書いた文章なので、フェンスで囲んでデータとして見せる
 */
export function formatReportsSection(
  reports: readonly (ProblemReport & { readonly attempt: number })[],
): string {
  if (reports.length === 0) return "";
  const lines = [
    "### Okloom への報告",
    "",
    "作業役と評価役が、Okloom 自身の問題として報告したものです（エージェントの申告で、確かめていません。合否には使っていません）。",
    "",
  ];
  for (const report of reports) {
    lines.push(
      `- ${report.attempt} 回目の${ROLE_LABELS[report.role]}：\`${report.target}\``,
      "",
      fence(report.detail)
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
      "",
    );
  }
  return lines.join("\n").trimEnd();
}
