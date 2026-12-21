/**
 * 検証の記録：Okloom が作る PR とコミットに、どう検証したかを機械で読める形で残す（docs/decisions.md「M2 #59」）。
 *
 * 形は git のトレーラー（`キー: 値` の行）。同じ行を、PR の本文（report.ts）と、Okloom が自動マージするときの
 * squash のコミットの本文（merge.ts）の両方に書く。読むときは `parseVerificationTrailers` で、本文のどこに
 * あっても（Markdown のコードブロックの中でも）行の頭から読む。
 *
 * - `Okloom-Run`：実行 ID（実行記録 `okloom/runs/<実行 ID>/` の場所）
 * - `Okloom-Verified-By`：動かして合格した検証の方法（`tests`・`e2e`・`evaluator`）。1 つもなければ `none`
 * - `Okloom-Modes`：段と hook ごとのモード（`check=enforce` のように、MODE_TARGETS の順に空白で区切る）
 * - `Okloom-Observed`：observe で止めなかったもの（止めていたはずのもの）があった段と hook。なければ `none`
 *
 * 「なし」も残す（`Okloom-Verified-By: none`）。後から `git log --grep '^Okloom-Verified-By: none'` や
 * PR の本文の検索で、検証されていない変更を探せる。
 */
import {
  DEFAULT_MODES,
  MODE_TARGETS,
  MODES,
  type Mode,
  type ModeTarget,
  relaxedModeTargets,
  type VerificationModes,
} from "./config.ts";
import type { EvaluationResult } from "./evaluator.ts";
import type { GateResult } from "./gate.ts";

/** 検証の方法。tests：①型・lint・テスト（check）。e2e：②E2E と証拠。evaluator：③評価役 */
export const VERIFICATION_METHODS = ["tests", "e2e", "evaluator"] as const;
export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];

export const TRAILER_RUN = "Okloom-Run";
export const TRAILER_VERIFIED_BY = "Okloom-Verified-By";
export const TRAILER_MODES = "Okloom-Modes";
export const TRAILER_OBSERVED = "Okloom-Observed";

export type VerificationRecord = {
  readonly runId: string;
  /** 動かして合格した方法（VERIFICATION_METHODS の順）。空なら「なし」 */
  readonly methods: readonly VerificationMethod[];
  readonly modes: VerificationModes;
  /** observe で止めなかったものがあった段と hook（MODE_TARGETS の順） */
  readonly observed: readonly ModeTarget[];
};

/** 段や hook 1 つで、observe のために止めなかったもの。run.json の attempts[].observed に入る */
export type Observation = {
  readonly target: ModeTarget;
  /** 落ちた種類（gate.ts の GateFailureKind、evaluator.ts の EvaluationStatus） */
  readonly kind: string;
  readonly reason: string;
};

/** 合格した回の ①②③ の結果から、observe で止めなかったものを並べる */
export function observationsOf(
  gate: GateResult,
  evaluation: EvaluationResult | null,
  evaluatorMode: Mode,
): Observation[] {
  const list: Observation[] = gate.observed.map((o) => ({
    target: o.stage === "check" ? "check" : "e2e",
    kind: o.kind,
    reason: o.reason,
  }));
  if (evaluatorMode === "observe" && evaluation !== null && !evaluation.passed) {
    list.push({ target: "evaluator", kind: evaluation.status, reason: evaluation.reason });
  }
  return list;
}

/**
 * 動かして合格した方法。observe の段も、動かして落ちなかったなら数える（落ちたら Observed に出る）。
 * off の段と、落ちた段は数えない
 */
export function verificationMethodsOf(
  gate: GateResult,
  evaluation: EvaluationResult | null,
): VerificationMethod[] {
  const methods: VerificationMethod[] = [];
  if (gate.passedStages.includes("check")) methods.push("tests");
  if (gate.passedStages.includes("e2e") && gate.passedStages.includes("evidence")) {
    methods.push("e2e");
  }
  if (evaluation?.passed === true) methods.push("evaluator");
  return methods;
}

/** observe で止めなかったものがあった段と hook を、MODE_TARGETS の順に並べる */
export function observedTargets(observations: readonly { readonly target: ModeTarget }[]) {
  const targets = new Set(observations.map((o) => o.target));
  return MODE_TARGETS.filter((target) => targets.has(target));
}

/** トレーラーの行（最後に改行を付けない）。PR の本文とコミットの本文に、そのまま入れる */
export function formatVerificationTrailers(record: VerificationRecord): string {
  const list = (items: readonly string[]): string =>
    items.length === 0 ? "none" : items.join(", ");
  return [
    `${TRAILER_RUN}: ${record.runId}`,
    `${TRAILER_VERIFIED_BY}: ${list(record.methods)}`,
    `${TRAILER_MODES}: ${MODE_TARGETS.map((target) => `${target}=${record.modes[target]}`).join(" ")}`,
    `${TRAILER_OBSERVED}: ${list(record.observed)}`,
  ].join("\n");
}

function lastValue(text: string, key: string): string | undefined {
  const pattern = new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*\\r?$`, "gm");
  let value: string | undefined;
  for (const match of text.matchAll(pattern)) value = match[1];
  return value;
}

function listOf<T extends string>(value: string, allowed: readonly T[]): T[] | null {
  if (value === "none") return [];
  const items = value.split(",").map((item) => item.trim());
  if (items.some((item) => !(allowed as readonly string[]).includes(item))) return null;
  return items as T[];
}

/**
 * PR の本文かコミットのメッセージから、検証の記録を読む。同じキーが何度もあれば最後の行を使う。
 * 4 つのキーがそろっていない、または値が読めなければ null
 */
export function parseVerificationTrailers(text: string): VerificationRecord | null {
  const runId = lastValue(text, TRAILER_RUN);
  const verifiedBy = lastValue(text, TRAILER_VERIFIED_BY);
  const modesText = lastValue(text, TRAILER_MODES);
  const observedText = lastValue(text, TRAILER_OBSERVED);
  if (
    runId === undefined ||
    runId === "" ||
    verifiedBy === undefined ||
    modesText === undefined ||
    observedText === undefined
  ) {
    return null;
  }
  const methods = listOf(verifiedBy, VERIFICATION_METHODS);
  const observed = listOf(observedText, MODE_TARGETS);
  if (methods === null || observed === null) return null;
  const modes: Record<ModeTarget, Mode> = { ...DEFAULT_MODES };
  const seen = new Set<string>();
  for (const pair of modesText.split(/\s+/).filter((item) => item !== "")) {
    const [target = "", mode = ""] = pair.split("=");
    if (
      !(MODE_TARGETS as readonly string[]).includes(target) ||
      !(MODES as readonly string[]).includes(mode)
    ) {
      return null;
    }
    modes[target as ModeTarget] = mode as Mode;
    seen.add(target);
  }
  // testQuality（#347）より前のトレーラーにはない。その段はなかったので off として読む
  if (!seen.has("testQuality")) modes.testQuality = "off";
  // sandbox（#348）より前のトレーラーにもない。同じく off として読む
  if (!seen.has("sandbox")) modes.sandbox = "off";
  if (
    MODE_TARGETS.some(
      (target) => target !== "testQuality" && target !== "sandbox" && !seen.has(target),
    )
  ) {
    return null;
  }
  return { runId, methods, modes, observed };
}

/** PR の本文に載せる「検証の記録」の節 */
export function formatVerificationSection(record: VerificationRecord): string {
  const relaxed = relaxedModeTargets(record.modes);
  return [
    "### 検証の記録",
    "",
    record.methods.length === 0
      ? "**検証されていません**（合格した検証の方法がありません）。"
      : `合格した検証の方法：${record.methods.join("、")}`,
    relaxed.length === 0
      ? "すべての段と hook が enforce です。"
      : `enforce でない段と hook：${relaxed.map((target) => `${target}（${record.modes[target]}）`).join("、")}。enforce でない段があるので、自動マージせずに人に回します。`,
    record.observed.length === 0
      ? ""
      : `observe で止めなかったものがあります：${record.observed.join("、")}（実行記録の run.json の attempts[].observed と hook の記録）。`,
    "",
    "機械で読む形（コミットのトレーラーと同じ。Okloom が自動マージするときは、squash のコミットにも同じ行を書きます）:",
    "",
    "```text",
    formatVerificationTrailers(record),
    "```",
  ]
    .filter((line, index, lines) => !(line === "" && lines[index - 1] === ""))
    .join("\n");
}
