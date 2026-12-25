/**
 * 検証の段が書き換えた、管理しているファイルの一覧（docs/decisions.md「#446」）。
 *
 * setup の書き換えは後の段のために残し、ほかの段の書き換えは元に戻す。どちらも判定するコミットには入らないので、実行記録・
 * 標準出力・PR の本文・評価役・作業役への返事に、段ごとに残す。作業役の差分と重なるものは、分けて先に、省かずに出す。
 * 重なるものか、ベースのコミットの setup と check では変わらなかったものがあれば、承認判定の規則 files_rewritten で人に回す
 */

/** ファイルを書き換えうる段。並びは動かす順 */
export const REWRITE_STAGES = [
  "setup",
  "check",
  "e2e",
  "testQuality",
  "firstE2e",
  "perf",
  "staging",
  "baseline",
] as const;
export type RewriteStage = (typeof REWRITE_STAGES)[number];

export const REWRITE_STAGE_LABELS: Readonly<Record<RewriteStage, string>> = {
  setup: "setup",
  check: "check",
  e2e: "E2E",
  testQuality: "テストの品質の道具",
  firstE2e: "最初の E2E の確かめ",
  perf: "性能の比較",
  staging: "ステージング",
  baseline: "現在の動作の記録し直し",
};

/** 1 つの段が書き換えたファイル。パスはリポジトリのルートから */
export type StageRewrites = {
  readonly stage: RewriteStage;
  /** 作業役の差分と重なるもの */
  readonly overlapping: readonly string[];
  readonly others: readonly string[];
};

/** ベースのコミットの setup と check が書き換えたファイル。動かしていないか、最後まで動かなかった段は null */
export type BaseRewrites = {
  readonly setup: readonly string[] | null;
  readonly check: readonly string[] | null;
};

const unique = (paths: readonly string[]): string[] => [...new Set(paths)].sort();

/** 段が書き換えたパスを、作業役の差分（changed）と重なるかで分ける。サブモジュールの中は、そのサブモジュールの変更と重なる */
export function stageRewrites(
  stage: RewriteStage,
  paths: readonly string[],
  changed: readonly string[],
): StageRewrites {
  const own = new Set(changed);
  const overlaps = (path: string): boolean => {
    for (let at = path.length; at > 0; at = path.lastIndexOf("/", at - 1)) {
      if (own.has(path.slice(0, at))) return true;
    }
    return false;
  };
  const all = unique(paths);
  return {
    stage,
    overlapping: all.filter(overlaps),
    others: all.filter((path) => !overlaps(path)),
  };
}

export const pathsOf = (rewrites: StageRewrites): string[] => [
  ...rewrites.overlapping,
  ...rewrites.others,
];

/** 同じ段のものを 1 つにまとめ、動かす順に並べる。何も書き換えていない段は除く */
export function combineRewrites(list: readonly StageRewrites[]): StageRewrites[] {
  return REWRITE_STAGES.flatMap((stage) => {
    const same = list.filter((item) => item.stage === stage);
    const overlapping = unique(same.flatMap((item) => item.overlapping));
    const others = unique(same.flatMap((item) => item.others)).filter(
      (path) => !overlapping.includes(path),
    );
    return overlapping.length + others.length === 0 ? [] : [{ stage, overlapping, others }];
  });
}

/**
 * 承認判定で人に回す書き換え（段とパスの 1 行ずつ）。base はベースのコミットで動かした結果で、比べられなければ null
 */
export function rewritesToReview(
  rewrites: readonly StageRewrites[],
  base: BaseRewrites | null,
): string[] {
  return combineRewrites(rewrites).flatMap(({ stage, overlapping, others }) => {
    const label = REWRITE_STAGE_LABELS[stage];
    const compared = (stage === "setup" || stage === "check") && base?.[stage] != null;
    const usual = new Set([...(base?.setup ?? []), ...(base?.check ?? [])]);
    return [
      ...overlapping.map((path) => `${label}: ${path}（この変更に含まれるファイル）`),
      ...others
        .filter((path) => compared && !usual.has(path))
        .map(
          (path) => `${label}: ${path}（ベースのコミットの setup と check では変わらないファイル）`,
        ),
    ];
  });
}

/** 人と作業役に見せる一覧。重なるものはすべて、ほかは limit 件まで */
export function listRewrites(rewrites: StageRewrites, limit: number): string {
  const { overlapping, others } = rewrites;
  const shown = [...overlapping, ...others.slice(0, limit)];
  return `${shown.join("、")}${others.length > limit ? ` ほか ${others.length - limit} 件` : ""}`;
}

/** 標準出力に出す 1 行ずつ */
export function announceRewrites(rewrites: readonly StageRewrites[]): string[] {
  return rewrites.map((item) =>
    item.stage === "setup"
      ? `setup が書き換えたファイルは、判定するコミットに入りません（${listRewrites(item, 5)}）`
      : `${REWRITE_STAGE_LABELS[item.stage]} が書き換えたファイルを、元に戻しました（${listRewrites(item, 5)}）`,
  );
}
