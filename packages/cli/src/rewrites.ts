/**
 * 検証の段が書き換えた、管理しているファイルの一覧（docs/decisions.md「#446」）。
 *
 * setup の書き換えは後の段のために残し、ほかの段の書き換えは元に戻す。どちらも判定するコミットには入らないので、実行記録・
 * 標準出力・PR の本文・評価役・作業役への返事に、段ごとに残す。作業役の差分と重なるものは、分けて先に、省かずに出す。
 * 重なるものか、ベースのコミットの同じ段でも変わると確かめていないものがあれば、承認判定の規則 files_rewritten で人に回す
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
  /** 上の 2 つのうち、サブモジュールの中のもの。git では元に戻せない。なければ省略 */
  readonly inSubmodules?: readonly string[];
};

/** ベースのコミットの E2E が書き換えたファイル */
export type BaseE2eRewrites = {
  /** 確かめられなければ null（reason に理由） */
  readonly paths: readonly string[] | null;
  readonly reason: string | null;
  readonly durationMs: number;
};

/** ベースのコミットの段が書き換えたファイル。動かしていないか、最後まで動かなかった段は null */
export type BaseRewrites = {
  readonly setup: readonly string[] | null;
  readonly check: readonly string[] | null;
  /** 作業役のコミットの E2E が、差分に含まれないファイルを書き換えたときだけ動かす（gate.ts）。動かしていなければ省略 */
  readonly e2e?: BaseE2eRewrites;
};

const unique = (paths: readonly string[]): string[] => [...new Set(paths)].sort();

/** 段が書き換えたパスを、作業役の差分（changed）と重なるかで分ける。サブモジュールの中は、そのサブモジュールの変更と重なる */
export function stageRewrites(
  stage: RewriteStage,
  paths: readonly string[],
  changed: readonly string[],
  inSubmodules: readonly string[] = [],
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
    ...(inSubmodules.length === 0 ? {} : { inSubmodules: unique(inSubmodules) }),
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
    const inSubmodules = unique(same.flatMap((item) => item.inSubmodules ?? []));
    return overlapping.length + others.length === 0
      ? []
      : [
          {
            stage,
            overlapping,
            others,
            ...(inSubmodules.length === 0 ? {} : { inSubmodules }),
          },
        ];
  });
}

/** 端末と Markdown に出すパス。改行・制御文字・向きを変える文字は、`\u001b` の形の文字にする */
export function visiblePath(path: string): string {
  return path.replace(
    /[\p{Cc}\p{Cf}\u2028\u2029]/gu,
    (char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );
}

/** Markdown に出すファイルの名前。中の ` より長い囲みのコードにして、名前の中の書き方を働かせない */
export function codePath(path: string): string {
  const shown = visiblePath(path);
  const longest = Math.max(0, ...[...shown.matchAll(/`+/g)].map((match) => match[0].length));
  const mark = "`".repeat(longest + 1);
  const pad = /^[ `]|[ `]$/.test(shown) ? " " : "";
  return `${mark}${pad}${shown}${pad}${mark}`;
}

/** 段の書き換えと比べる、ベースのコミットの段 */
const BASE_STAGES = { setup: "setup", check: "check", e2e: "E2E" } as const;

/** 段の書き換えを比べるベースの段と、そこで変わるパス。確かめられていない段があれば confirmed が false */
function atBase(stage: RewriteStage, base: BaseRewrites | null) {
  const e2e = base?.e2e;
  const compared: (keyof typeof BASE_STAGES)[] =
    stage === "e2e"
      ? ["e2e"]
      : stage === "setup" || stage === "check" || e2e === undefined
        ? ["setup", "check"]
        : ["setup", "check", "e2e"];
  const found = compared.map((at) => (at === "e2e" ? e2e?.paths : base?.[at]) ?? null);
  return {
    usual: new Set(found.flatMap((paths) => paths ?? [])),
    confirmed: found.every((paths) => paths !== null),
    label:
      compared.length === 1
        ? BASE_STAGES.e2e
        : compared.length === 2
          ? "setup と check"
          : "setup・check・E2E",
  };
}

/** 差分に含まれない書き換えのうち、ベースのコミットでも変わると確かめたものを除いた残り。重なるものはそのまま */
export function unexplainedRewrites(
  rewrites: readonly StageRewrites[],
  base: BaseRewrites | null,
): StageRewrites[] {
  return combineRewrites(
    rewrites.map((item) => {
      const { usual } = atBase(item.stage, base);
      return { ...item, others: item.others.filter((path) => !usual.has(path)) };
    }),
  );
}

/**
 * 承認判定で人に回す書き換え（段とパスの 1 行ずつ）。base はベースのコミットで動かした結果で、動かしていなければ null。
 * 比べられない書き換えは、人に回す
 */
export function rewritesToReview(
  rewrites: readonly StageRewrites[],
  base: BaseRewrites | null,
): string[] {
  return unexplainedRewrites(rewrites, base).flatMap(({ stage, overlapping, others }) => {
    const label = REWRITE_STAGE_LABELS[stage];
    const at = atBase(stage, base);
    const why = at.confirmed
      ? `ベースのコミットの ${at.label} では変わらないファイル`
      : "ベースのコミットでも変わるかを確かめられなかったファイル";
    return [
      ...overlapping.map((path) => `${label}: ${visiblePath(path)}（この変更に含まれるファイル）`),
      ...others.map((path) => `${label}: ${visiblePath(path)}（${why}）`),
    ];
  });
}

/** 人と作業役に見せる一覧。重なるものを先に、limit 件まで */
export function listRewrites(rewrites: StageRewrites, limit: number): string {
  const all = pathsOf(rewrites);
  const shown = all.slice(0, limit).map(visiblePath);
  return `${shown.join("、")}${all.length > limit ? ` ほか ${all.length - limit} 件` : ""}`;
}

/** サブモジュールの中のものと、ほかのものに分ける。どちらも、なければ null */
export function splitSubmodules(item: StageRewrites): {
  readonly restored: StageRewrites | null;
  readonly inSubmodules: StageRewrites | null;
} {
  const inside = new Set(item.inSubmodules ?? []);
  const only = (keep: (path: string) => boolean): StageRewrites | null =>
    combineRewrites([
      {
        stage: item.stage,
        overlapping: item.overlapping.filter(keep),
        others: item.others.filter(keep),
      },
    ])[0] ?? null;
  return {
    restored: only((path) => !inside.has(path)),
    inSubmodules: only((path) => inside.has(path)),
  };
}

/** 標準出力に出す 1 行ずつ */
export function announceRewrites(rewrites: readonly StageRewrites[]): string[] {
  return rewrites.flatMap((item) => {
    const label = REWRITE_STAGE_LABELS[item.stage];
    const { restored, inSubmodules } = splitSubmodules(item);
    return [
      ...(restored === null
        ? []
        : [
            item.stage === "setup"
              ? `setup が書き換えたファイルは、判定するコミットに入りません（${listRewrites(restored, 5)}）`
              : `${label} が書き換えたファイルを、元に戻しました（${listRewrites(restored, 5)}）`,
          ]),
      ...(inSubmodules === null
        ? []
        : [
            `${label} がサブモジュールの中を書き換えました。サブモジュールの中は戻していません（${listRewrites(inSubmodules, 5)}）`,
          ]),
    ];
  });
}
