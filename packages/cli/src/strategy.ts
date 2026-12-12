/**
 * 1 回の実行の構成（単一か並列か）と、作業役・評価役の effort を決め、決めた理由と一緒に実行記録（run.json の
 * `strategy`）に残す（docs/decisions.md「M5 #165」）。
 *
 * いまの選び方は「設定の値か既定」だけ：設定（`.okloom/config.json` の `effort`）で固定した役はその値、固定して
 * いない役は null（`--effort` を渡さず、claude の既定）。構成はいつも single。戦略セレクタ（M5 #167）は、固定して
 * いない役の effort と構成を選ぶところに入り、source に自分の値を足す。設定の固定はセレクタより優先する
 */
import { EFFORT_ROLES, type Effort, type EffortRole, type OkloomConfig } from "./config.ts";

/** 構成。single：Issue を 1 つずつ進める。parallel：ほかの Issue と同時に進める（M5 #168 で使う） */
export const STRUCTURES = ["single", "parallel"] as const;
export type Structure = (typeof STRUCTURES)[number];

/** 値の出どころ。config：設定で固定した。default：何も選ばず既定（effort なら claude の既定） */
export const STRATEGY_SOURCES = ["config", "default"] as const;
export type StrategySource = (typeof STRATEGY_SOURCES)[number];

/** 役 1 つの effort。effort が null なら `--effort` を渡さない（claude の既定） */
export type RoleEffort = {
  readonly effort: Effort | null;
  readonly source: StrategySource;
};

/** run.json に残す、構成と effort と理由 */
export type StrategyRecord = {
  readonly structure: Structure;
  readonly worker: RoleEffort;
  readonly evaluator: RoleEffort;
  /** そう選んだ理由（人が読む文） */
  readonly reason: string;
};

const ROLE_LABELS: Readonly<Record<EffortRole, string>> = {
  worker: "作業役",
  evaluator: "評価役",
};

/** 設定から、この実行の構成と effort を決める。純粋な関数 */
export function chooseStrategy(config: Pick<OkloomConfig, "effort">): StrategyRecord {
  const roleOf = (role: EffortRole): RoleEffort => {
    const fixed = config.effort[role];
    return fixed === null
      ? { effort: null, source: "default" }
      : { effort: fixed, source: "config" };
  };
  const roles = { worker: roleOf("worker"), evaluator: roleOf("evaluator") };
  const parts = EFFORT_ROLES.map((role) =>
    roles[role].source === "config"
      ? `${ROLE_LABELS[role]}の effort は設定（effort.${role}）で ${roles[role].effort} に固定`
      : `${ROLE_LABELS[role]}の effort は設定で固定していないので claude の既定`,
  );
  return {
    structure: "single",
    ...roles,
    reason: `構成は single（Issue を 1 つずつ進める）。${parts.join("。")}`,
  };
}

/** claude の起動に渡す effort（runClaude の options に広げる）。null なら何も渡さない */
export function effortOption(role: RoleEffort): { readonly effort?: Effort } {
  return role.effort === null ? {} : { effort: role.effort };
}

const effortText = (role: RoleEffort): string =>
  role.effort === null ? "既定" : `${role.effort}${role.source === "config" ? "（設定）" : ""}`;

/** 人が読む短い形。例：「single・作業役 high（設定）・評価役 既定」。記録がなければ「記録なし」 */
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
