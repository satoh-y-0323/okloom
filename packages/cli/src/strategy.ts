/**
 * 戦略セレクタ：1 回の実行（Issue 1 件）の構成（単一か並列か）・並列で進めてよいか・作業役と評価役の effort を、
 * 決まったルールで決定論に選び、選んだ理由と一緒に実行記録（run.json の `strategy`）に残す
 * （docs/decisions.md「M5 #165」「M5 #167」）。
 *
 * 判定（`chooseStrategy`）は入力（Issue の題名と本文とラベル・設定・過去の実行記録の集計）だけから決める純粋な
 * 関数で、実行記録を読むのは呼ぶ側（run.ts）。過去の実行記録の集計（`summarizeHistory`）も、読んだ記録を渡す
 * 純粋な関数にする。
 *
 * ルール（docs/decisions.md「M5 #167」）：
 * - 大きい（完了条件が LARGE_CRITERIA 個以上か、本文が LARGE_BODY_CHARS 文字以上。障害の Issue は、本文のうち
 *   「起きたこと」と「期待した動き」だけを数える。docs/decisions.md「M6 #213」）・リスクがある（設定の
 *   approval.escalateLabels か、人に回した印のラベルか、人が自動マージをさせない合図の okloom:no-auto-merge（#288）が
 *   付いている）・過去に詰まった（同じ Issue の前の実行が
 *   不合格の上限で人に回った、または最近の実行のうち 2 回以上の試行が要った割合が HISTORY_RETRY_RATIO 以上）の
 *   どれかに当たれば、作業役と評価役の effort を high にする。ただし最近の 1 件あたりの平均費用が予算の上限の
 *   半分を超えていれば上げない。どれにも当たらなければ claude の既定（`--effort` を渡さない）
 * - 並列で進めてよいのは、プロファイルが並列を許し（waterfall でない）、大きくもリスクもないとき。構成
 *   （structure）は、chooseStrategy では single で、run.ts がほかの Issue と実際に並べたときだけ `withStructure` で
 *   parallel にする（M5 #168）
 * - 設定（`.okloom/config.json` の `effort`）で固定した役は、その値を優先する
 */
import {
  allowsParallelIssues,
  EFFORT_ROLES,
  EFFORTS,
  type Effort,
  type EffortRole,
  type OkloomConfig,
} from "./config.ts";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW, LABEL_NO_AUTO_MERGE } from "./forge.ts";
import type { RunRecord } from "./records.ts";

/** 構成。single：Issue を 1 つずつ進める。parallel：ほかの Issue と 1 回の okloom run の中で同時に進めた（M5 #168） */
export const STRUCTURES = ["single", "parallel"] as const;
export type Structure = (typeof STRUCTURES)[number];

/**
 * 値の出どころ。config：設定で固定した。selector：戦略セレクタが選んだ（M5 #167）。default：何も選ばず既定
 * （effort なら claude の既定）。eval：`okloom eval --effort` で採点のために固定した（M5 #169）
 */
export const STRATEGY_SOURCES = ["config", "selector", "default", "eval"] as const;
export type StrategySource = (typeof STRATEGY_SOURCES)[number];

/** 役 1 つの effort。effort が null なら `--effort` を渡さない（claude の既定） */
export type RoleEffort = {
  readonly effort: Effort | null;
  readonly source: StrategySource;
};

/** 大きいとみなす完了条件の数（以上） */
export const LARGE_CRITERIA = 9;
/** 大きいとみなす本文の文字数（以上。前後の空白を除き、文字は Unicode のコードポイントで数える） */
export const LARGE_BODY_CHARS = 650;
/**
 * 本文の文字数に数えたもの。body：Issue の本文の全体。incident：障害の Issue の報告の「起きたこと」と「期待した
 * 動き」だけ（再現手順・環境・ログなどは、ていねいに書くほど長くなり、直す範囲の広さを表さない。M6 #213）
 */
export const BODY_BASES = ["body", "incident"] as const;
export type BodyBasis = (typeof BODY_BASES)[number];
/** 過去の実行記録をさかのぼる日数 */
export const HISTORY_DAYS = 30;
/** 過去の実行記録を見る件数（新しい順） */
export const HISTORY_LIMIT = 20;
/** 2 回以上の試行が要った実行がこの割合以上なら、effort を上げる */
export const HISTORY_RETRY_RATIO = 0.3;
/** effort を上げるときの段 */
export const RAISED_EFFORT: Effort = "high";
/** 付いていたら、前に人に回ったとみなす Okloom のラベル */
export const ESCALATED_LABELS: readonly string[] = [LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW];
/** 人が付けると、リスクがあるとみなす Okloom のラベル（自動マージをさせない合図。#288） */
export const CAUTION_LABELS: readonly string[] = [LABEL_NO_AUTO_MERGE];

/** 過去の実行記録の集計（summarizeHistory）。okloom eval では使わない（null） */
export type HistorySummary = {
  /** 数えた実行の数（HISTORY_DAYS 日以内の、終わった実行を新しい順に HISTORY_LIMIT 件まで） */
  readonly runs: number;
  /** そのうち 2 回以上の試行が要った実行の数 */
  readonly retriedRuns: number;
  /** そのうち同じ Issue の実行が、不合格の上限で人に回った数 */
  readonly sameIssueExhausted: number;
  /** 1 件あたりの平均費用（USD。作業役と評価役が返した費用の合計を実行の数で割る）。数えた実行がなければ null */
  readonly averageCostUsd: number | null;
};

/** 判定に使った材料（run.json に残し、M5 #169 で選び方の良し悪しを比べるのに使う） */
export type StrategySignals = {
  /** 完了条件の数（完了条件の欄の、字下げのない箇条書きの項目の数） */
  readonly criteria: number;
  /** 本文の文字数（数えたものは bodyBasis） */
  readonly bodyChars: number;
  /** 本文の文字数に数えたもの（M6 #213 で足した項目。足す前の記録は body として読む） */
  readonly bodyBasis: BodyBasis;
  readonly large: boolean;
  /** リスクとみなしたラベル */
  readonly riskLabels: readonly string[];
  /** 過去の実行記録の集計。使わなかったら null（okloom eval） */
  readonly history: HistorySummary | null;
  /** 過去の実行記録から、詰まったとみなしたか */
  readonly struggled: boolean;
  /** 最近の平均費用が予算の上限の半分を超えたので、effort を上げなかったか */
  readonly costCapped: boolean;
};

/** run.json に残す、構成と effort と理由 */
export type StrategyRecord = {
  readonly structure: Structure;
  /**
   * ほかの Issue と同時に進めてよいか（M5 #167 で足した項目）。足す前の記録は null（読むときは、無ければ null と
   * みなす）
   */
  readonly parallelAllowed: boolean | null;
  readonly worker: RoleEffort;
  readonly evaluator: RoleEffort;
  /** 判定に使った材料（M5 #167 で足した項目）。足す前の記録は null */
  readonly signals: StrategySignals | null;
  /** そう選んだ理由（人が読む文） */
  readonly reason: string;
};

/** 判定に渡す Issue */
export type StrategyIssue = {
  readonly body: string;
  /** 完了条件の欄の中身（issue.ts の IssueSections の done） */
  readonly done: string;
  readonly labels: readonly string[];
  /**
   * 障害の Issue なら、報告の「起きたこと」と「期待した動き」（incident.ts の IncidentFields。質問の答えを取り込んだ
   * 後のもの）。大きさはこの 2 つだけで数える。障害の Issue でなければ null
   */
  readonly incident: { readonly what: string; readonly expected: string } | null;
};

export type StrategyInput = {
  readonly config: Pick<OkloomConfig, "effort" | "profile" | "approval" | "budget">;
  readonly issue: StrategyIssue;
  /** 過去の実行記録の集計。使わないときは null（okloom eval） */
  readonly history: HistorySummary | null;
};

const ROLE_LABELS: Readonly<Record<EffortRole, string>> = {
  worker: "作業役",
  evaluator: "評価役",
};

/** 完了条件の欄の、字下げのない箇条書き（`-`・`*`・`+`・`1.`・`1)`）の項目の数。コードブロックの中は数えない */
export function countCriteria(done: string): number {
  let count = 0;
  let fence: string | undefined;
  for (const line of done.replace(/\r\n?/g, "\n").split("\n")) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? "";
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence === undefined && /^ {0,1}([-*+]|\d{1,9}[.)])[ \t]+\S/.test(line)) count++;
  }
  return count;
}

/** 本文の文字数。改行を LF にそろえ、前後の空白を除いて、コードポイントで数える */
export function bodyChars(body: string): number {
  return [...body.replace(/\r\n?/g, "\n").trim()].length;
}

/**
 * 過去の実行記録を集計する。純粋な関数。数えるのは、同じプロジェクトの、終わった（running でない）実行のうち、
 * 環境のせいで戻した（returned）ものを除き、now から HISTORY_DAYS 日以内に始めたものを新しい順に
 * HISTORY_LIMIT 件まで。不合格の上限で人に回ったかは、needs_human で、作業役に直させる不合格
 * （gate_failed・evaluator_failed）の試行がその実行の maxFailures 回以上あるかで見分ける
 */
export function summarizeHistory(
  runs: readonly RunRecord[],
  target: { readonly projectDir: string; readonly issueNumber: number; readonly now: Date },
): HistorySummary {
  const since = target.now.getTime() - HISTORY_DAYS * 24 * 60 * 60 * 1000;
  const counted = runs
    .filter(
      (run) =>
        run.projectDir === target.projectDir &&
        run.status !== "running" &&
        run.status !== "returned" &&
        Date.parse(run.startedAt) >= since &&
        Date.parse(run.startedAt) <= target.now.getTime(),
    )
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    .slice(0, HISTORY_LIMIT);
  const cost = counted.reduce(
    (sum, run) =>
      sum +
      run.attempts.reduce((s, a) => s + (a.worker.costUsd ?? 0) + (a.evaluator?.costUsd ?? 0), 0),
    0,
  );
  return {
    runs: counted.length,
    retriedRuns: counted.filter((run) => run.attempts.length >= 2).length,
    sameIssueExhausted: counted.filter(
      (run) =>
        run.issue.number === target.issueNumber &&
        run.status === "needs_human" &&
        run.attempts.filter((a) => a.outcome === "gate_failed" || a.outcome === "evaluator_failed")
          .length >= run.maxFailures,
    ).length,
    averageCostUsd: counted.length === 0 ? null : cost / counted.length,
  };
}

const usd = (value: number): string => `$${value.toFixed(2)}`;

/** Issue の中身・設定・過去の実行記録の集計から、この実行の構成と effort を決める。純粋な関数 */
export function chooseStrategy(input: StrategyInput): StrategyRecord {
  const { config, issue, history } = input;
  const criteria = countCriteria(issue.done);
  const bodyBasis: BodyBasis = issue.incident === null ? "body" : "incident";
  const chars =
    issue.incident === null
      ? bodyChars(issue.body)
      : bodyChars(issue.incident.what) + bodyChars(issue.incident.expected);
  const charsText =
    bodyBasis === "body"
      ? `本文 ${chars} 文字`
      : `障害の報告の起きたことと期待した動き ${chars} 文字`;
  const large = criteria >= LARGE_CRITERIA || chars >= LARGE_BODY_CHARS;
  const riskSources = [
    ...(config.approval?.escalateLabels ?? []),
    ...ESCALATED_LABELS,
    ...CAUTION_LABELS,
  ];
  const riskLabels = issue.labels.filter((label) => riskSources.includes(label));
  const retryRatio =
    history === null || history.runs === 0 ? 0 : history.retriedRuns / history.runs;
  const struggled =
    history !== null && (history.sameIssueExhausted > 0 || retryRatio >= HISTORY_RETRY_RATIO);
  const costCapped =
    history?.averageCostUsd !== null &&
    history?.averageCostUsd !== undefined &&
    history.averageCostUsd > config.budget.maxCostUsd / 2;

  const raiseReasons: string[] = [];
  if (large) {
    raiseReasons.push(
      `大きい（完了条件 ${criteria} 個・${charsText}。${LARGE_CRITERIA} 個以上か ${LARGE_BODY_CHARS} 文字以上で大きいとみなす）`,
    );
  }
  if (riskLabels.length > 0) raiseReasons.push(`リスクがある（ラベル ${riskLabels.join(", ")}）`);
  if (history !== null && history.sameIssueExhausted > 0) {
    raiseReasons.push(
      `同じ Issue の前の実行が不合格の上限で人に回った（${history.sameIssueExhausted} 回）`,
    );
  }
  if (history !== null && history.runs > 0 && retryRatio >= HISTORY_RETRY_RATIO) {
    raiseReasons.push(
      `最近の実行 ${history.runs} 件のうち ${history.retriedRuns} 件で 2 回以上の試行が要った（${Math.round(HISTORY_RETRY_RATIO * 100)}% 以上）`,
    );
  }
  const raise = raiseReasons.length > 0 && !costCapped;

  const sizeText = `完了条件 ${criteria} 個・${charsText}`;
  const historyText =
    history === null
      ? "過去の実行記録は使わない"
      : history.runs === 0
        ? `過去の実行記録は ${HISTORY_DAYS} 日以内にない`
        : `過去の実行記録は ${HISTORY_DAYS} 日以内の ${history.runs} 件（2 回以上の試行 ${history.retriedRuns} 件、平均 ${usd(history.averageCostUsd ?? 0)}）`;
  const selected =
    raiseReasons.length === 0
      ? `大きくもリスクもなく、過去にも詰まっていない（${sizeText}。${historyText}）ので、effort は claude の既定`
      : raise
        ? `${raiseReasons.join("・")}ので、effort を ${RAISED_EFFORT} に上げる（${historyText}）`
        : `${raiseReasons.join("・")}が、最近の 1 件あたりの平均費用 ${usd(history?.averageCostUsd ?? 0)} が予算の上限 ${usd(config.budget.maxCostUsd)} の半分を超えているので、effort は上げずに claude の既定`;

  const roleOf = (role: EffortRole): RoleEffort => {
    const fixed = config.effort[role];
    if (fixed !== null) return { effort: fixed, source: "config" };
    return raise
      ? { effort: RAISED_EFFORT, source: "selector" }
      : { effort: null, source: "default" };
  };
  const roles = { worker: roleOf("worker"), evaluator: roleOf("evaluator") };
  const fixedText = EFFORT_ROLES.filter((role) => roles[role].source === "config").map(
    (role) => `${ROLE_LABELS[role]}は設定（effort.${role}）で ${roles[role].effort} に固定`,
  );

  const profileAllows = allowsParallelIssues(config);
  const parallelAllowed = profileAllows && !large && riskLabels.length === 0;
  const parallelText = parallelAllowed
    ? "ほかの Issue と同時に進めてよい"
    : `ほかの Issue と同時に進めない（${[
        ...(profileAllows ? [] : ["プロファイルが waterfall"]),
        ...(large ? ["大きい"] : []),
        ...(riskLabels.length > 0 ? ["リスクがある"] : []),
      ].join("・")}）`;

  return {
    structure: "single",
    parallelAllowed,
    ...roles,
    signals: {
      criteria,
      bodyChars: chars,
      bodyBasis,
      large,
      riskLabels,
      history,
      struggled,
      costCapped,
    },
    reason: [
      structureSentence("single", []),
      parallelText,
      selected,
      ...(fixedText.length > 0 ? [`${fixedText.join("、")}（設定を優先）`] : []),
    ].join("。"),
  };
}

/** 理由の先頭の、構成の文 */
function structureSentence(structure: Structure, together: readonly number[]): string {
  return structure === "single"
    ? "構成は single（Issue を 1 つずつ進める）"
    : `構成は parallel（Issue ${together.map((n) => `#${n}`).join("・")} を同時に進める）`;
}

/**
 * 実際の構成を記録に入れる（M5 #168）。run.ts が、ほかの Issue と同時に進めると決めたときに parallel にする。
 * together は同時に進める Issue の番号（この Issue を含む）。理由の先頭の構成の文も書き換える。純粋な関数
 */
export function withStructure(
  strategy: StrategyRecord,
  structure: Structure,
  together: readonly number[],
): StrategyRecord {
  const before = structureSentence(strategy.structure, together);
  const after = structureSentence(structure, together);
  const reason = strategy.reason.startsWith(before)
    ? `${after}${strategy.reason.slice(before.length)}`
    : `${after}。${strategy.reason}`;
  return { ...strategy, structure, reason };
}

/**
 * `okloom eval --effort` で選べる値（M5 #169）。selector：戦略セレクタの選び方（`okloom run` と同じ）。default：
 * 作業役と評価役に `--effort` を渡さない（claude の既定）。low〜max：作業役と評価役の両方をその段に固定する
 */
export const EFFORT_CHOICES = ["selector", "default", ...EFFORTS] as const;
export type EffortChoice = (typeof EFFORT_CHOICES)[number];

/**
 * 採点のために effort を固定する（M5 #169）。selector ならそのまま返す。それ以外は、作業役と評価役の両方を
 * choice（default なら claude の既定）にし、出どころを eval にする。設定（effort）の固定より優先する。判定の材料
 * （signals）と並列の可否はセレクタのものを残し、セレクタならどう選んだかを記録から比べられるようにする。構成は
 * 採点では single のまま（事例を 1 つずつ動かす）。純粋な関数
 */
export function withFixedEffort(strategy: StrategyRecord, choice: EffortChoice): StrategyRecord {
  if (choice === "selector") return strategy;
  const role: RoleEffort = { effort: choice === "default" ? null : choice, source: "eval" };
  const fixed =
    choice === "default"
      ? "採点で effort を固定した（okloom eval --effort default）。作業役と評価役に --effort を渡さず claude の既定"
      : `採点で effort を固定した（okloom eval --effort ${choice}）。作業役と評価役を ${choice}（設定の固定より優先）`;
  return {
    ...strategy,
    worker: role,
    evaluator: role,
    reason: `${fixed}。セレクタの判定は使わない（セレクタなら：${strategy.reason}）`,
  };
}

/** claude の起動に渡す effort（runClaude の options に広げる）。null なら何も渡さない */
export function effortOption(role: RoleEffort): { readonly effort?: Effort } {
  return role.effort === null ? {} : { effort: role.effort };
}

const SOURCE_SUFFIX: Readonly<Record<StrategySource, string>> = {
  config: "（設定）",
  selector: "（セレクタ）",
  default: "",
  eval: "（採点で固定）",
};

const effortText = (role: RoleEffort): string =>
  role.effort === null
    ? `既定${role.source === "eval" ? SOURCE_SUFFIX.eval : ""}`
    : `${role.effort}${SOURCE_SUFFIX[role.source]}`;

/**
 * 人が読む短い形。例：「single・作業役 high（セレクタ）・評価役 既定」。記録がなければ「記録なし」。並列の可否は
 * 入れない（#165 の記録と同じ組み合わせとして数えられるように）
 */
export function formatStrategy(strategy: StrategyRecord | null | undefined): string {
  if (strategy === null || strategy === undefined) return "記録なし";
  return `${strategy.structure}・作業役 ${effortText(strategy.worker)}・評価役 ${effortText(strategy.evaluator)}`;
}

/** 実行ごとの構成と effort を、組み合わせごとに数える（出てきた順） */
export type StrategyCount = {
  /** formatStrategy の形 */
  readonly strategy: string;
  readonly runs: number;
};

export function countStrategies(
  strategies: readonly (StrategyRecord | null | undefined)[],
): StrategyCount[] {
  const counts = new Map<string, number>();
  for (const strategy of strategies) {
    const key = formatStrategy(strategy);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([strategy, runs]) => ({ strategy, runs }));
}
