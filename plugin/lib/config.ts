// プロジェクトごとの Okloom の設定（`<プロジェクト>/.okloom/config.json`）の型・検証・読み込み。
//
// このファイルは plugin/lib/config.ts（正本）と packages/cli/src/config.ts に、同じ内容で置く。
// プラグインの hook はビルドせず node で直接動かし、CLI は npm で配る。両者はコードを共有できないので、
// 使うのは Node の組み込みモジュールと、同じく写しを置く git.ts だけにする。食い違いは scripts/shared-files.test.ts が
// 検出する。直すときは正本を直して写す。

import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { GitObjectError, listDirsAtCommit, readFileAtCommit, withoutSearchMark } from "./git.ts";

/** リポジトリのルートから見た、プロジェクトのディレクトリの中の設定ファイルの場所。 */
export const CONFIG_FILE = ".okloom/config.json";

/** 不合格の上限回数の既定値。 */
export const DEFAULT_MAX_FAILURES = 3;

/** 1 回の okloom run で同時に進める Issue の数の上限の既定値（decisions.md「M5 #168」）。 */
export const DEFAULT_MAX_PARALLEL_ISSUES = 3;

/** 設定のコマンド（setup・check・E2E など）1 回の時間の上限の既定値と、書ける最大の値（秒。docs/decisions.md「#410」） */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 600;
/** 24 時間。Node のタイマーは約 24.8 日（2^31 ミリ秒）を超えると、すぐに時間切れにしてしまう */
export const MAX_COMMAND_TIMEOUT_SECONDS = 86_400;

/** コマンドの時間の上限（秒）として使える値か */
export function isCommandTimeoutSeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_COMMAND_TIMEOUT_SECONDS
  );
}

/** 時間の上限で止めたコマンドの理由。上限の値と、設定での変え方を書く */
export function commandTimeoutText(seconds: number): string {
  return `時間の上限（${Math.round(seconds)} 秒）を超えたので止めました。上限は、人がプロジェクトの .okloom/config.json の commandTimeoutSeconds（秒）で変えられます（作業役は変えられません）`;
}

/** Issue 1 件あたりの費用の上限（USD）の既定値。 */
export const DEFAULT_MAX_COST_USD = 5;

/** Issue 1 件あたりの時間の上限（分）の既定値。 */
export const DEFAULT_MAX_MINUTES = 60;

/**
 * プロジェクトのディレクトリの中で、設定に書かなくても常に保護するパス。
 * `.okloom/` は設定ファイル自身、`.claude/` は Claude Code の設定と hook（作業役はプロジェクトのディレクトリで起動する）。
 */
export const ALWAYS_PROTECTED_PATHS: readonly string[] = [".okloom/", ".claude/"];

/**
 * リポジトリのルートから見て、常に保護するパス。CI の定義と、リポジトリのルートの Claude Code の設定と hook と、
 * 組織パックの写し（`.okloom/packs/`。docs/decisions.md「M7 #236」）。
 * git の管理領域（`.git`）はファイルの差分に出ないので、PreToolUse hook が別に守る。
 */
export const REPO_PROTECTED_PATHS: readonly string[] = [
  ".github/workflows/",
  ".claude/",
  ".okloom/packs/",
];

/**
 * プロジェクトを囲むディレクトリの `.okloom/stack.json`（リポジトリのルートからのパス）。`okloom init` をリポジトリの
 * 上のディレクトリでかけると、中のプロジェクトのコマンド（人が決めた種類。docs/decisions.md「#409」）もここに書かれるので、
 * 作業役に書き換えさせない。プロジェクト自身の `.okloom/` は ALWAYS_PROTECTED_PATHS が守る
 */
export function outerStackFiles(projectPath: string): string[] {
  const segments = projectPath.split(/[\\/]/).filter((s) => s !== "" && s !== ".");
  return segments.map((_, i) => [...segments.slice(0, i), ".okloom", "stack.json"].join("/"));
}

/**
 * 検証の段と hook のモード（decisions.md「M2 #59」）。
 * off：動かさない。observe：動かすが止めず、止めていたはずのものと理由を実行記録に残す。enforce：実際に止める。
 */
export const MODES = ["off", "observe", "enforce"] as const;
export type Mode = (typeof MODES)[number];

/**
 * モードを選べる段と hook。check：検証ゲートの ①型・lint・テスト。e2e：②E2E と証拠。evaluator：③評価役。
 * stopHook・preToolUseHook：作業役の hook（preToolUseHook は評価役の秘密らしいファイルの読み取りの判定にも効く。
 * M5 #179）。設定・未コミット・保護されたパスの確かめ（ゲートの前の段）と setup は選べず、常に enforce。
 */
/** スマホの E2E を動かす OS（設定の e2e.platforms のキー。docs/decisions.md「M7 #235」） */
export const MOBILE_PLATFORMS = ["android", "ios"] as const;
export type MobilePlatform = (typeof MOBILE_PLATFORMS)[number];

export const MODE_TARGETS = [
  "check",
  "e2e",
  "evaluator",
  "stopHook",
  "preToolUseHook",
  "testQuality",
  "sandbox",
] as const;
export type ModeTarget = (typeof MODE_TARGETS)[number];
export type VerificationModes = { readonly [K in ModeTarget]: Mode };

/**
 * プロセスプロファイル（decisions.md「M5 #166」）。agile：小さな Issue を続けて投入し、合格した PR は承認判定の規則で
 * 自動マージする。waterfall：合格した PR をすべて人に回し（承認ゲート）、Issue 単位の並列をしない。
 */
export const PROCESS_PROFILES = ["agile", "waterfall"] as const;
export type ProcessProfile = (typeof PROCESS_PROFILES)[number];

/** 書かなかったときのプロファイル。M5 #166 より前の動きと同じ。 */
export const DEFAULT_PROFILE: ProcessProfile = "agile";

/** Issue 単位の並列（別の Issue を 1 回の okloom run の中で並べる）をしてよいか。waterfall ではしない。 */
export function allowsParallelIssues(config: Pick<OkloomConfig, "profile">): boolean {
  return config.profile !== "waterfall";
}

/**
 * 既定のモード。testQuality（テストの品質の硬いルール。#347）だけは observe で入れ、ほかは enforce（M2 #59 より前の動き）。
 */
export const DEFAULT_MODES: VerificationModes = {
  check: "enforce",
  e2e: "enforce",
  evaluator: "enforce",
  stopHook: "enforce",
  preToolUseHook: "enforce",
  testQuality: "observe",
  sandbox: "off",
};

/**
 * 検証を緩めた段と hook（承認判定の verification_relaxed と PR の本文の「検証の記録」）。enforce でないものだが、
 * testQuality の observe は入れた日からの既定なので数えない（off は数える。docs/decisions.md「#347」）。
 * sandbox（作業役のサンドボックス。#348）は検証の段ではなく、いまの守りに足す層なので数えない（既定は off）
 */
export function relaxedModeTargets(modes: VerificationModes): ModeTarget[] {
  return MODE_TARGETS.filter(
    (target) =>
      target !== "sandbox" &&
      modes[target] !== "enforce" &&
      !(target === "testQuality" && modes[target] === "observe"),
  );
}

/**
 * サンドボックスの外で動かせる段（設定の sandbox.outside。docs/decisions.md「#348」「#372」）。検証ゲートの setup・check・
 * e2e と、性能の比較（perf）・テストの品質の複雑さの道具（complexity）・ミューテーションの道具（mutation）。
 * サンドボックスの外で動かした段は「未確認（サンドボックスの外）」として記録する
 */
export const SANDBOX_OUTSIDE_STAGES = [
  "setup",
  "check",
  "e2e",
  "perf",
  "complexity",
  "mutation",
] as const;
export type SandboxOutsideStage = (typeof SANDBOX_OUTSIDE_STAGES)[number];

/**
 * 作業役のサンドボックスの設定（docs/decisions.md「#348」）。モードは modes.sandbox。処理は packages/cli/src/sandbox.ts
 */
export type SandboxSettings = {
  /**
   * 許す接続先（ホスト名・`*.example.com`・`:ポート` 付き・IP の直書き）。スタックパックのレジストリと Anthropic の API に
   * 足す。作業役・評価役・検証ゲートのすべての段に効く
   */
  readonly allow: readonly string[];
  /** 拒む接続先。allow とパックのレジストリより優先する */
  readonly deny: readonly string[];
  /** worktree・一時ディレクトリのほかに書き込みを許すパス（`~` は家のディレクトリ） */
  readonly allowWrite: readonly string[];
  /**
   * 依存のキャッシュの置き場所を決める環境変数の名前。スタックパックにない道具のもの。中で動かすときに、利用者の家ではなく
   * 実行ごとの場所を入れる（docs/decisions.md「#407」。処理は packages/cli/src/sandbox-cache.ts）
   */
  readonly cacheEnv: readonly string[];
  /** サンドボックスの外で動かす段（中で動かない道具を使う段） */
  readonly outside: readonly SandboxOutsideStage[];
};

export const DEFAULT_SANDBOX: SandboxSettings = {
  allow: [],
  deny: [],
  allowWrite: [],
  cacheEnv: [],
  outside: [],
};

/**
 * 作業役と評価役の claude に渡せる effort（`claude -p --effort`）。docs/decisions.md「M5 #165」
 */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];
/** effort を固定できる役 */
export const EFFORT_ROLES = ["worker", "evaluator"] as const;
export type EffortRole = (typeof EFFORT_ROLES)[number];
/** 役ごとの effort の固定。null は固定しない（戦略セレクタか claude の既定に任せる） */
export type EffortSettings = { readonly [K in EffortRole]: Effort | null };

export type OkloomConfig = {
  /** 設定の形の版。いまは 1 だけ。 */
  readonly version: 1;
  /** check や E2E の前に 1 回動かすコマンド（依存のインストールなど）。 */
  readonly setup: readonly string[];
  /** check（型・lint・単体テストなど）のコマンド。順に動かし、1 つでも失敗したら不合格。 */
  readonly check: { readonly commands: readonly string[] };
  /** E2E のコマンドと、証拠（ログ・スクリーンショット・結果ファイル）の置き場所。 */
  readonly e2e: {
    readonly commands: readonly string[];
    readonly evidence: readonly string[];
    /**
     * E2E のテストの置き場所（形は protectedPaths と同じ）。評価役が enforce のとき、作業役はここを
     * Issue の求める仕様の変化に合わせて足す・書き換える・消すことができ、評価役が変わったファイルごとに
     * Issue の求める変化かを判定する。protectedPaths より優先する。書かなければ空（decisions.md「M4 #88」）
     */
    readonly tests: readonly string[];
    /**
     * スマホの E2E の、OS ごとのコマンド（docs/decisions.md「M7 #235」）。検証ゲートは、この機械で動かせる OS
     * （packages/cli/src/mobile-platforms.ts の判定）のコマンドだけを commands の後に動かし、動かせない OS は
     * 「未確認」として記録して、合格しても人に回す。iOS のシミュレーターは macOS だけで動く。各コマンドは、
     * エミュレーター・シミュレーターの起動から終了までを自分で行う。書かなければ空
     */
    readonly platforms: Readonly<
      Partial<Record<MobilePlatform, { readonly commands: readonly string[] }>>
    >;
  };
  /**
   * E2E 以外のテスト（単体テストなど）の置き場所（形は protectedPaths と同じで、ワイルドカード `*`・`**` も書ける。
   * 照合は matchesTestPattern）。障害の Issue で、作業役の差分の
   * うちここと e2e.tests の中で足した・書き換えたファイルを再現テストとして見分ける。保護されたパスより優先は
   * しない。書かなければ空（decisions.md「M6 #200」）
   */
  readonly tests: readonly string[];
  /** 作業役に書き換えさせないパス。`ALWAYS_PROTECTED_PATHS` は書かなくても常に含める。 */
  readonly protectedPaths: readonly string[];
  /** 取り込む Issue のラベル。すべてが付いている Issue だけを拾う。 */
  readonly issueLabels: readonly string[];
  /** 不合格の上限回数。検証（①②③）の不合格がこの回数に達したら、作業役に直させずに人に回す。 */
  readonly maxFailures: number;
  /**
   * 合格した PR を自動マージしてよいかの規則（エスカレーション規則）。書かなければ null で、
   * すべての PR を人に回す。判定は packages/cli/src/approval.ts。
   */
  readonly approval: ApprovalRules | null;
  /** 依存の脆弱性の知らせの取り込み。書かなければ取り込まない（enabled が false） */
  readonly vulnerabilityAlerts: VulnerabilityAlertSettings;
  /**
   * 合格の後に、評価役の会話の続きで指摘を聞くか（docs/decisions.md「#487」）。合否に使わないので、false でも検証を緩めたことに
   * 数えない。書かなければ聞く。処理は packages/cli/src/review-findings.ts
   */
  readonly reviewFindings: { readonly enabled: boolean };
  /** プロセスプロファイル。書かなければ agile。 */
  readonly profile: ProcessProfile;
  /**
   * 1 回の okloom run で同時に進める Issue の数の上限（decisions.md「M5 #168」）。書かなければ
   * DEFAULT_MAX_PARALLEL_ISSUES。1 なら並べない。プロファイルが waterfall なら、この値に関係なく並べない
   */
  readonly maxParallelIssues: number;
  /**
   * 設定のコマンド 1 回の時間の上限（秒。1〜MAX_COMMAND_TIMEOUT_SECONDS の整数。docs/decisions.md「#410」）。setup・check・
   * E2E・性能の比較のコマンドを、どの場面（作業役の前・検証ゲート・Stop hook・採点・マージの前後）でもこの値で止める。
   * 書かなければ DEFAULT_COMMAND_TIMEOUT_SECONDS
   */
  readonly commandTimeoutSeconds: number;
  /** Issue 1 件あたりの費用と時間の上限。書かなければ既定値。 */
  readonly budget: BudgetLimits;
  /** 検証の段と hook のモード。書かなかったものは enforce。 */
  readonly modes: VerificationModes;
  /**
   * 作業役と評価役の effort の固定（docs/decisions.md「M5 #165」）。書かなかった役は null で、claude の既定
   * か戦略セレクタ（strategy.ts。M5 #167）の選んだ値になる。固定は戦略セレクタより優先する
   */
  readonly effort: EffortSettings;
  /**
   * 作業役と評価役に読ませない秘密らしいファイル（docs/decisions.md「M5 #179」）。既定値（DEFAULT_SECRET_PATHS・
   * DEFAULT_SECRET_ALLOW）に、設定の `secrets.add`・`secrets.allow` を足したもの。照合は `matchSecretPath`
   */
  readonly secrets: SecretSettings;
  /**
   * 障害の Issue の見分け方（docs/decisions.md「M6 #199」）。書かなければ null で、障害の流れは動かない
   * （どの Issue もゴール・理由・完了条件の Issue として読む）。判定は packages/cli/src/incident.ts
   */
  readonly incident: IncidentSettings | null;
  /**
   * 調査キット（docs/decisions.md「M6 #202」）。障害の Issue で、ランナーが作業役の起動の前に、ここに書いた情報源
   * （決まったコマンドと読むファイル）から読み取り専用で集め、個人情報と秘密を伏せてからファイルとして作業役と
   * 評価役に渡す。書かなければ null で、集めない。処理は packages/cli/src/investigation.ts
   */
  readonly investigation: InvestigationSettings | null;
  /**
   * 本番に触れる操作の守り（docs/decisions.md「M7 #233」）。組み込みの判定（production-commands.ts）に足す、
   * 止めるコマンドの頭（空白で区切った語の並び。例：`kubectl apply`）。書かなければ空。外す設定はない
   */
  readonly production: ProductionSettings;
  /**
   * 重ねる組織パック（docs/decisions.md「M7 #236」「M7 #237」）。`<名前>@<版>`（版を固定する）か `<名前>`（固定しない。
   * 警告する）を上の層から順に並べ、リポジトリのルートの `.okloom/packs/<名前>/<版>/` から読む。この設定
   * （プロジェクト）がいちばん下の層。書かなければ空で、重ねない。分けるのは parsePackEntry。
   * 重ねた結果は readConfigAtRef・readResolvedConfig が返す（parseConfig・validateConfig は重ねない）
   */
  readonly packs: readonly string[];
  /**
   * 性能の改善のループ（docs/decisions.md「#306」）。書かなければ null で、ラベル `okloom:perf` の Issue を取り込まない。
   * 測定と判定は packages/cli/src/perf.ts
   */
  readonly perf: PerfSettings | null;
  /**
   * ステージングへのデプロイの段（docs/decisions.md「#311」）。書かなければ null で、デプロイしない。評価役の合格と
   * 性能の比較の後、PR を作る前に、実行ごとの一時環境にデプロイして確かめ、片付ける。処理は packages/cli/src/staging.ts
   */
  readonly staging: StagingSettings | null;
  /**
   * PoC の流れ（docs/decisions.md「#344」）。`okloom poc` が、人が選んだ案の ADR を置く場所。書かなければ既定値
   * （DEFAULT_POC_ADR_DIR）。処理は packages/cli/src/poc-run.ts
   */
  readonly poc: PocSettings;
  /**
   * テストの品質の硬いルール（docs/decisions.md「#347」）の閾値・時間の上限・道具の差し替え。書かなければ既定値。
   * モードは modes.testQuality。処理は packages/cli/src/test-quality.ts
   */
  readonly testQuality: TestQualitySettings;
  /**
   * 作業役のサンドボックス（docs/decisions.md「#348」）の許す接続先と書き込みの範囲。書かなければ既定値。
   * モードは modes.sandbox。処理は packages/cli/src/sandbox.ts
   */
  readonly sandbox: SandboxSettings;
  /**
   * 効かない指示を削る `okloom prune`（docs/decisions.md「#350」）の採点の回数・費用と候補の数の上限・既定の候補。
   * 書かなければ既定値（DEFAULT_PRUNE）。処理は packages/cli/src/prune.ts
   */
  readonly prune: PruneSettings;
  /**
   * 組織のダッシュボードの行の送り先（docs/decisions.md「#349」）。書かなければ null で、どこにも送らない。
   * 処理は packages/cli/src/dashboard-send.ts
   */
  readonly dashboard: DashboardSettings | null;
};

/** 組織のダッシュボードの行の送り先（docs/decisions.md「#349」） */
export type DashboardSettings = DashboardDestination & {
  /**
   * 部署の層の送り先。リポジトリごとの週と月の数を集める非公開のリポジトリ。書かなければ null。
   * 処理は packages/cli/src/summary-send.ts
   */
  readonly department: DashboardDestination | null;
};

/** ダッシュボードの送り先 1 つ */
export type DashboardDestination = {
  /** 行（部署の層では集計）を集める非公開のリポジトリの URL（git の push 先）。認証情報は書けない */
  readonly repository: string;
  /** 送り先の種類（公開の範囲を API で確かめる）。書かなければ null で、ホストから決める */
  readonly forge: "github" | "gitlab" | null;
  /**
   * 人が非公開だと確かめた送り先の URL。公開の範囲を Okloom が確かめられない送り先に、repository と同じ URL が
   * 書いてあるときだけ送る。公開だとわかった送り先には、書いてあっても送らない
   */
  readonly confirmedPrivate: string | null;
};

/** 送り先の URL の誤り。正しければ undefined */
export function dashboardRepositoryProblem(url: string): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を拒むため
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return "空白と制御文字は使えません";
  if (/^https?:\/\/[^/]*@/i.test(url) || /^ssh:\/\/[^/@]*:[^/]*@/i.test(url)) {
    return "URL に認証情報（ユーザー名・パスワード・トークン）は書けません";
  }
  if (/^(?:https|ssh|file):\/\/[^/]*\/./i.test(url)) return undefined;
  // 暗号化しない http は、この機械の中だけ
  if (/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/./i.test(url)) return undefined;
  // scp の形（git@host:path）。ext:: などの、コマンドを動かす形は通さない
  if (/^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9_][A-Za-z0-9_.-]+:(?![:/\\]{2})[^:\\].*$/.test(url)) {
    return undefined;
  }
  return "git の URL（https://…・ssh://…・git@ホスト:パス・file://…）にしてください";
}

/** 効かない指示を削る `okloom prune` の設定（docs/decisions.md「#350」） */
export type PruneSettings = {
  /** 1 つの事例を、基準の版と候補を外した版のそれぞれで動かす回数（3 以上。差が偶然でないかの目安に要る） */
  readonly repeat: number;
  /** 1 回の `okloom prune --run` の claude の費用の上限（USD）。超えたら残りの採点を動かさない */
  readonly maxCostUsd: number;
  /** 1 回で比べる候補の数の上限 */
  readonly maxCandidates: number;
  /** `--candidate` を付けなかったときに比べる候補の ID（`okloom prune` が出すもの）。既定は空 */
  readonly candidates: readonly string[];
};

/** `okloom prune` の既定値（docs/decisions.md「#350」） */
export const DEFAULT_PRUNE: PruneSettings = {
  repeat: 3,
  maxCostUsd: 50,
  maxCandidates: 5,
  candidates: [],
};

/** テストの品質の硬いルールの設定（docs/decisions.md「#347」） */
export type TestQualitySettings = {
  /** 段全体の時間の上限（ミリ秒）。超えたら「確かめられなかった」として記録する */
  readonly timeoutMs: number;
  /** 作業役が変えた関数 1 つの、循環的複雑度（CCN）の増えの上限 */
  readonly maxCcnIncrease: number;
  /** 作業役が足した・複雑さを増やした関数の CCN の上限 */
  readonly maxFunctionCcn: number;
  /**
   * 複雑さを測る道具のコマンド（シェルを通さない引数の並び。Okloom が `--csv` とファイルを後ろに足す）。
   * null ならスタックパックの道具を、変わったファイルの拡張子で選ぶ
   */
  readonly complexityCommand: readonly string[] | null;
  /**
   * ミューテーションテスト（作業役が足した行に変異を作り、作業役のテストが見つけるかを確かめる）を動かすか。
   * 道具はスタックパックの kind が mutation の道具を、変わったファイルの拡張子で選ぶ
   */
  readonly mutation: boolean;
  /**
   * 同じ形のテスト（定数だけが違う）を、パラメータ化してまとめる候補として示すか。
   * 見分け方の字句（コメントと定数の書き方）はスタックパックの testDeclarations の shape から拡張子で選ぶ
   */
  readonly parameterize: boolean;
  /** 同じ形のテストが同じファイルにこの数以上並んだら、パラメータ化の候補として示す（2 以上） */
  readonly minSameShapeTests: number;
  /**
   * 作業役が足した・変えたテストを、評価役に完了条件・リポジトリの決まり・直したバグのどれに紐づくかを判定させるか。
   * modes.testQuality が enforce なら、紐づかないテストがあれば評価役の判定を不合格にして作業役にやり直させる
   */
  readonly links: boolean;
};

/** テストの品質の硬いルールの既定値（lizard の既定の警告 CCN 15 に合わせる。docs/decisions.md「#347」） */
export const DEFAULT_TEST_QUALITY: TestQualitySettings = {
  timeoutMs: 10 * 60 * 1000,
  maxCcnIncrease: 5,
  maxFunctionCcn: 15,
  complexityCommand: null,
  mutation: true,
  parameterize: true,
  minSameShapeTests: 3,
  links: true,
};

/** PoC の流れの設定（docs/decisions.md「#344」） */
export type PocSettings = {
  /** ADR を置くディレクトリ（プロジェクトのディレクトリからの相対。`/` 区切り） */
  readonly adrDir: string;
};

/** ADR を置くディレクトリの既定値 */
export const DEFAULT_POC_ADR_DIR = "docs/adr";

/**
 * PoC の試作で、スモークテストが証拠（スクリーンショットと指標の metrics.json）を書くディレクトリ（プロジェクトの
 * ディレクトリからの相対。docs/decisions.md「#344」）。検証ゲートの証拠の置き場所に足し、Stop hook も未コミットに数えない
 */
export const POC_EVIDENCE_DIR = "poc/evidence/";

/**
 * 作業役が PoC の試作（`okloom poc`）として動いていることを hook に知らせる環境変数（値は PoC の Issue の番号）。Stop hook は
 * check を動かさず（PoC では型・lint・テストを動かさない）、POC_EVIDENCE_DIR を未コミットに数えない。hook の記録は
 * okloom/poc/<Issue 番号>/<実行 ID>/ に書く（hook-common.ts の stateDirOf）
 */
export const POC_ENV = "OKLOOM_POC";

/**
 * 作業役が新規アプリの骨組み（`okloom init --scaffold --run`。packages/cli/src/init-scaffold.ts。decisions.md「#346」）を
 * 作っていることを hook に知らせる環境変数（値は "1"）。ベースのコミットにはまだ設定がないので、Stop hook は設定がなくても
 * 未コミットの確かめだけをし、hook の記録は okloom/scaffold/<実行 ID>/ に書く（hook-common.ts の stateDirOf）
 */
export const SCAFFOLD_ENV = "OKLOOM_SCAFFOLD";

/**
 * 作業役が既存のアプリの最初の E2E（`okloom init --first-e2e --run`。packages/cli/src/init-first-e2e.ts。decisions.md「#432」）を
 * 作っていることを hook に知らせる環境変数（値は "1"）。Stop hook は未コミットの確かめだけをし（check はゲートが動かす。
 * ベースで落ちる check を外していることがある）、hook の記録は okloom/first-e2e/<実行 ID>/ に書く
 */
export const FIRST_E2E_ENV = "OKLOOM_FIRST_E2E";

/** ステージングの認証情報の、ランナーの環境での別名の頭。これで始まる環境変数は段のコマンドのほかに渡さない */
export const STAGING_CREDENTIAL_PREFIX = "OKLOOM_STAGING_";

/** Okloom が段のコマンドに渡す環境変数（別名に使えない）。一時環境の名前と、証拠を書くディレクトリ */
export const STAGING_NAME_ENV = "OKLOOM_STAGING_NAME";
export const STAGING_EVIDENCE_ENV = "OKLOOM_STAGING_EVIDENCE";

/** デプロイと確かめの上限（分）・片付けの上限（分）の既定値 */
export const DEFAULT_STAGING_TIMEOUT_MINUTES = 30;
export const DEFAULT_STAGING_CLEANUP_TIMEOUT_MINUTES = 30;

/** ステージングへのデプロイの段の設定（docs/decisions.md「#311」） */
export type StagingSettings = {
  /**
   * 段のコマンドに渡す環境変数の名前 → ランナーの環境の別名（`OKLOOM_STAGING_` で始まる）。別名の値を、段の
   * コマンドにだけ左の名前で渡す。作業役・評価役・検証ゲート・hook には別名も左の名前も渡らない
   */
  readonly credentials: Readonly<Record<string, string>>;
  /**
   * 身元の確かめ。デプロイの前に段の環境で command を動かし、標準出力の前後の空白を除いたものが expect のどれかと
   * ちょうど同じときだけデプロイする（本番の認証情報を渡していないことを確かめる）
   */
  readonly identity: { readonly command: string; readonly expect: readonly string[] };
  /** デプロイのコマンド。順に動かす */
  readonly deploy: readonly string[];
  /** 起動を確かめるコマンド。順に動かす。証拠は環境変数 OKLOOM_STAGING_EVIDENCE のディレクトリに書く */
  readonly verify: readonly string[];
  /** 一時環境を片付けるコマンド。デプロイを動かしたら、成否にかかわらず順に動かす */
  readonly cleanup: readonly string[];
  /** デプロイと確かめの時間の上限（分）。Issue の時間の残りが短ければそちら */
  readonly timeoutMinutes: number;
  /** 片付けの時間の上限（分）。Issue の上限とは別に数える */
  readonly cleanupTimeoutMinutes: number;
};

/** 指標の良い向き。lower は小さいほど良い（時間・メモリ）、higher は大きいほど良い（処理の数） */
export type PerfDirection = "lower" | "higher";

/** Okloom が自分で測る指標（性能のテストのコマンドを動かした時間。ミリ秒） */
export const PERF_BUILTIN_METRIC = "wallMs";

/** 新旧それぞれ測る回数の既定値・最小・最大（暖機の 1 回は数えない） */
export const DEFAULT_PERF_RUNS = 5;
export const MIN_PERF_RUNS = 4;
export const MAX_PERF_RUNS = 10;

/** 性能の改善のループの設定（docs/decisions.md「#306」） */
export type PerfSettings = {
  /**
   * 性能のテストのコマンド。順に動かす。Okloom が環境変数 OKLOOM_PERF_RESULT で渡すファイルに、指標の名前と数の
   * JSON（例：`{ "heapBytes": 1234 }`）を書く。動かした時間は組み込みの指標 wallMs として Okloom が測る
   */
  readonly commands: readonly string[];
  /** 新旧それぞれ測る回数（暖機の 1 回は数えない）。既定は DEFAULT_PERF_RUNS */
  readonly runs: number;
  /** 指標ごとの良い向き。wallMs は書かなくても lower */
  readonly metrics: Readonly<Record<string, PerfDirection>>;
  /** 目標の指標と、改善とみなす最小の割合（%。中央値で比べる） */
  readonly target: { readonly metric: string; readonly minImprovementPercent: number };
  /** 悪化させてはいけない指標と、許す悪化の割合（%。中央値で比べる） */
  readonly guards: readonly { readonly metric: string; readonly maxRegressionPercent: number }[];
  /** 改善案を作るプロファイラー（`okloom perf propose`）。書かなければ null */
  readonly profile: PerfProfileSettings | null;
};

/** `perf.profile`：`okloom perf propose` がベースのコミットで動かすプロファイラー（docs/decisions.md「#306」） */
export type PerfProfileSettings = {
  /** プロファイラーのコマンド。順に動かし、標準出力とエラー出力を集める */
  readonly commands: readonly string[];
  /** プロファイラーが出力を書くディレクトリ（プロジェクトからの相対パス）。中のファイルを集める */
  readonly outputs: readonly string[];
};

/** `production`（本番に触れる操作の守り）の設定 */
export type ProductionSettings = {
  /** 止めるコマンドの頭。組み込みの判定に足す */
  readonly deny: readonly string[];
};

/** 調査キットの 1 つの情報源の読み取りの上限（バイト）の既定値。超えた分は古い方（先頭）を切り詰める */
export const DEFAULT_INVESTIGATION_MAX_BYTES = 64 * 1024;

/** 調査キットで集める全体の上限（バイト）の既定値 */
export const DEFAULT_INVESTIGATION_MAX_TOTAL_BYTES = 256 * 1024;

/** 調査キットの 1 つのコマンドの時間の上限（秒）の既定値 */
export const DEFAULT_INVESTIGATION_TIMEOUT_SECONDS = 60;

/** ファイルの情報源で読む末尾の行数の既定値 */
export const DEFAULT_INVESTIGATION_TAIL_LINES = 1000;

/** コマンドの引数の `{since}` に入れる時刻を、いまから何時間前にするかの既定値 */
export const DEFAULT_INVESTIGATION_SINCE_HOURS = 24;

/** コマンドの引数に書ける置き換え。`{since}` は sinceHours 前、`{until}` は集めた時刻（ISO 8601、UTC） */
export const INVESTIGATION_PLACEHOLDERS = ["{since}", "{until}"] as const;

/**
 * 調査キットのコマンドに書けないプログラム（拡張子と大文字小文字を除いた名前）。シェルと、ほかのコマンドを
 * 起動するだけのラッパーは、何を動かすかが設定から読めないので書けない（decisions.md「M6 #202」）
 */
export const INVESTIGATION_FORBIDDEN_PROGRAMS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
  "ash",
  "busybox",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
  "env",
  "sudo",
  "doas",
  "su",
  "runas",
  "xargs",
  "nohup",
  "nice",
  "time",
  "timeout",
  "start",
  "eval",
  "exec",
]);

/** インタプリタ。スクリプトのファイルを動かすのはよいが、インラインのコードは書けない */
export const INVESTIGATION_INTERPRETERS: ReadonlySet<string> = new Set([
  "node",
  "deno",
  "bun",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "php",
  "lua",
  "rscript",
  "osascript",
]);

/** インタプリタのインラインのコードを動かす引数。付けると何でも動かせるので書けない */
export const INVESTIGATION_INLINE_CODE_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "-e",
  "-r",
  "-p",
  "--eval",
  "--print",
  "--command",
]);

/**
 * 調査キットのコマンドの引数に含められない、書き換えを示す語（引数を英数字以外で区切った語と、大文字小文字を
 * 問わずに比べる）。書き換えないことを決定論で完全には判定できないので、明らかな形だけを設定の読み込みで拒む。
 * 情報源の認証情報は読み取り専用の権限のものにする（docs/architecture.md 12 章）
 */
export const INVESTIGATION_WRITE_WORDS: ReadonlySet<string> = new Set([
  "delete",
  "del",
  "remove",
  "rm",
  "rmdir",
  "unlink",
  "put",
  "post",
  "patch",
  "apply",
  "deploy",
  "rollback",
  "restart",
  "reboot",
  "shutdown",
  "stop",
  "kill",
  "terminate",
  "create",
  "update",
  "upsert",
  "insert",
  "write",
  "push",
  "upload",
  "drop",
  "truncate",
  "destroy",
  "purge",
  "edit",
  "mv",
  "cp",
  "reset",
  "scale",
  "exec",
  "eval",
  "set",
  "replace",
  "cancel",
  "disable",
  "enable",
  "import",
  "send",
]);

/** 調査キットの情報源。コマンドかファイルのどちらか */
export type InvestigationSource =
  | {
      readonly kind: "command";
      /** 情報源の名前。集めた内容のファイル名（`<id>.txt`）にもなる */
      readonly id: string;
      /** プログラムと引数（シェルを通さずに起動する）。引数の `{since}`・`{until}` は時刻に置き換える */
      readonly command: readonly string[];
      /**
       * このコマンドにだけ渡す認証情報の環境変数の名前。ランナーの環境にあるものを渡し、作業役・評価役・
       * 検証ゲート・hook に渡す環境からは取り除く。値そのものも集めた内容から伏せる
       */
      readonly credentials: readonly string[];
      /** `{since}` に入れる時刻を、いまから何時間前にするか */
      readonly sinceHours: number;
      readonly timeoutSeconds: number;
      readonly maxBytes: number;
    }
  | {
      readonly kind: "file";
      readonly id: string;
      /** 読むファイル。絶対パスか、プロジェクトのディレクトリからの相対パス */
      readonly file: string;
      /** 末尾の何行を読むか */
      readonly tailLines: number;
      readonly maxBytes: number;
    };

/** プロジェクトごとに足す、伏せる形 */
export type InvestigationRedaction = {
  /** 伏せた跡（`[REDACTED:<name>]`）と、実行記録の数に使う名前 */
  readonly name: string;
  /** JavaScript の正規表現（フラグは g と u を付けて使う） */
  readonly pattern: string;
};

export type InvestigationSettings = {
  readonly sources: readonly InvestigationSource[];
  /** 既定の伏せる形（個人情報と秘密）に足すもの。既定は外せない */
  readonly redact: readonly InvestigationRedaction[];
  /** 集めた全体の上限（バイト）。超えた情報源は切り詰めるか、集めない */
  readonly maxTotalBytes: number;
};

/** 障害の重大度。並びは低い順。high の修正は、承認判定の規則に関係なく人に回す */
export const INCIDENT_SEVERITIES = ["low", "medium", "high"] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

/** 重大度のラベルがどれも付いていないときの重大度の既定値 */
export const DEFAULT_INCIDENT_SEVERITY: IncidentSeverity = "medium";

/** 足りない情報を聞いた後に答えを待つ日数の既定値（docs/decisions.md「M6 #201」） */
export const DEFAULT_INCIDENT_ANSWER_WAIT_DAYS = 14;

/** 足りない情報を聞くコメントの回数の上限の既定値（最初の質問と聞き直し 2 回） */
export const DEFAULT_INCIDENT_MAX_QUESTIONS = 3;

/** 障害の Issue の扱い。取り込みの規則（issueLabels・書き込み権限）は、ほかの Issue と同じ。 */
export type IncidentSettings = {
  /** 障害として扱う Issue のラベル。どれか 1 つが付いていれば障害の Issue。 */
  readonly labels: readonly string[];
  /** 重大度ごとのラベル。複数の重大度に当たれば高い方。書かなかった重大度は空 */
  readonly severityLabels: { readonly [K in IncidentSeverity]: readonly string[] };
  /** 重大度のラベルがどれも付いていないときの重大度。書かなければ medium */
  readonly defaultSeverity: IncidentSeverity;
  /**
   * セキュリティの事案を示すラベル。付いた Issue は障害かどうか・重大度に関係なく、作業役を起動せずに、中身を
   * 引用しない決まったコメントで人に回す（docs/decisions.md「M6 #199」）。書かなければ空
   */
  readonly securityLabels: readonly string[];
  /**
   * 足りない情報を聞いた後に、答えを待つ日数（docs/decisions.md「M6 #201」）。最後の質問から数え、超えても
   * 必須項目がそろわなければ人に回す。書かなければ DEFAULT_INCIDENT_ANSWER_WAIT_DAYS
   */
  readonly answerWaitDays: number;
  /**
   * 足りない情報を聞くコメントの回数の上限（最初の質問と聞き直しを合わせた数）。上限まで聞いてもそろわなければ
   * 人に回す。書かなければ DEFAULT_INCIDENT_MAX_QUESTIONS
   */
  readonly maxQuestions: number;
};

/**
 * Issue 1 件あたりの費用と時間の上限。試行をまたいで数え、達したら次の起動をせずに人に回す。
 * 数え方は packages/cli/src/budget.ts。
 */
export type BudgetLimits = {
  /** 費用の上限（USD）。claude が返す費用（total_cost_usd）の合計で数える。 */
  readonly maxCostUsd: number;
  /** 時間の上限（分）。Issue を取り込んでから PR を作るまでの実時間（検証ゲートを含む）で数える。 */
  readonly maxMinutes: number;
};

/** エスカレーション規則。どれかに当たったら、PR を自動マージせずに人に回す。 */
export type ApprovalRules = {
  /** 変わったファイルの数の上限。超えたら人に回す。 */
  readonly maxChangedFiles: number;
  /** 変わった行の数（足した行と消した行の合計）の上限。超えたら人に回す。 */
  readonly maxChangedLines: number;
  /** 触ったら人に回すパス（形は protectedPaths と同じ）。 */
  readonly escalatePaths: readonly string[];
  /** Issue に付いていたら人に回すラベル。 */
  readonly escalateLabels: readonly string[];
  /**
   * 依存の脆弱性を直す更新を自動マージしてよい条件（docs/decisions.md「#298」）。書かなければ null で、依存の定義
   * ファイルを変えた更新はほかの変更と同じく人に回す。判定は packages/cli/src/approval.ts と vulnerability.ts
   */
  readonly vulnerabilityUpdates: VulnerabilityUpdateRules | null;
};

/** 版の上げ幅。小さい順 */
export const VERSION_BUMPS = ["patch", "minor", "major"] as const;
export type VersionBump = (typeof VERSION_BUMPS)[number];
/** 脆弱性の重大度（Dependabot alerts の言葉）。低い順 */
export const VULNERABILITY_SEVERITIES = ["low", "medium", "high", "critical"] as const;
export type VulnerabilitySeverity = (typeof VULNERABILITY_SEVERITIES)[number];
/** 依存の関係（直接の依存か推移的な依存か） */
export const DEPENDENCY_RELATIONSHIPS = ["direct", "transitive"] as const;
export type DependencyRelationship = (typeof DEPENDENCY_RELATIONSHIPS)[number];
/** 依存の使いどころ（本番用か開発用か） */
export const DEPENDENCY_SCOPES = ["runtime", "development"] as const;
export type DependencyScope = (typeof DEPENDENCY_SCOPES)[number];

/** 依存の脆弱性を直す更新を自動マージしてよい条件。どれかに外れたら人に回す */
export type VulnerabilityUpdateRules = {
  /** 上げてよい幅。既定は minor */
  readonly maxBump: VersionBump;
  /** 自動マージしてよい重大度。既定はすべて */
  readonly severities: readonly VulnerabilitySeverity[];
  /** 自動マージしてよい依存の関係。既定は両方 */
  readonly relationships: readonly DependencyRelationship[];
  /** 自動マージしてよい依存の使いどころ。既定は両方 */
  readonly scopes: readonly DependencyScope[];
  /** 作業役が依存の定義ファイルのほかのファイルも変えたら人に回す。既定は true */
  readonly dependencyFilesOnly: boolean;
};

/** 依存の脆弱性の知らせ（Dependabot alerts）の取り込み（docs/decisions.md「#298」）。packages/cli/src/vulnerability.ts */
export type VulnerabilityAlertSettings = {
  /** true なら okloom run が取り込みの前にアラートを読み、アラートごとに Issue を作る。既定は false */
  readonly enabled: boolean;
};

export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(source: string, problems: readonly string[]) {
    super(`Okloom の設定が不正です（${source}）:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

export type ValidationResult =
  | { readonly ok: true; readonly config: OkloomConfig }
  | { readonly ok: false; readonly problems: readonly string[] };

const KNOWN_KEYS = [
  "version",
  "setup",
  "check",
  "e2e",
  "tests",
  "protectedPaths",
  "issueLabels",
  "maxFailures",
  "approval",
  "profile",
  "maxParallelIssues",
  "commandTimeoutSeconds",
  "budget",
  "modes",
  "effort",
  "secrets",
  "incident",
  "investigation",
  "production",
  "packs",
  "vulnerabilityAlerts",
  "reviewFindings",
  "perf",
  "staging",
  "poc",
  "testQuality",
  "sandbox",
  "prune",
  "dashboard",
];

const DESTINATION_KEYS = ["repository", "forge", "confirmedPrivate"];
const DASHBOARD_KEYS = [...DESTINATION_KEYS, "department"];

const PRUNE_KEYS = ["repeat", "maxCostUsd", "maxCandidates", "candidates"];

const SANDBOX_KEYS = ["allow", "deny", "allowWrite", "cacheEnv", "outside"];

const POC_KEYS = ["adrDir"];
const TEST_QUALITY_KEYS = [
  "timeoutMs",
  "maxCcnIncrease",
  "maxFunctionCcn",
  "complexityCommand",
  "mutation",
  "parameterize",
  "minSameShapeTests",
  "links",
];

const STAGING_KEYS = [
  "credentials",
  "identity",
  "deploy",
  "verify",
  "cleanup",
  "timeoutMinutes",
  "cleanupTimeoutMinutes",
];

const PERF_KEYS = ["commands", "runs", "metrics", "target", "guards", "profile"];
const PERF_PROFILE_KEYS = ["commands", "outputs"];

const VULNERABILITY_ALERT_KEYS = ["enabled"];

const VULNERABILITY_UPDATE_KEYS = [
  "maxBump",
  "severities",
  "relationships",
  "scopes",
  "dependencyFilesOnly",
];

const PRODUCTION_KEYS = ["deny"];

const INVESTIGATION_KEYS = ["sources", "redact", "maxTotalBytes"];

const INVESTIGATION_COMMAND_KEYS = [
  "id",
  "command",
  "credentials",
  "sinceHours",
  "timeoutSeconds",
  "maxBytes",
];

const INVESTIGATION_FILE_KEYS = ["id", "file", "tailLines", "maxBytes"];

const INCIDENT_KEYS = [
  "labels",
  "severityLabels",
  "defaultSeverity",
  "securityLabels",
  "answerWaitDays",
  "maxQuestions",
];

const SECRETS_KEYS = ["add", "allow"];

const APPROVAL_KEYS = [
  "maxChangedFiles",
  "maxChangedLines",
  "escalatePaths",
  "escalateLabels",
  "vulnerabilityUpdates",
];

const BUDGET_KEYS = ["maxCostUsd", "maxMinutes"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(
  value: Record<string, unknown>,
  known: readonly string[],
  at: string,
): string[] {
  return Object.keys(value)
    .filter((key) => !known.includes(key))
    .map((key) => `${at}${key}: 知らない項目です（書き間違いでないか確かめてください）`);
}

/** 空でない文字列の配列を取り出す。 */
function stringList(
  value: unknown,
  at: string,
  problems: string[],
  options: { readonly required: boolean; readonly nonEmpty: boolean },
): string[] {
  if (value === undefined) {
    if (options.required) problems.push(`${at}: 必須です`);
    return [];
  }
  if (!Array.isArray(value)) {
    problems.push(`${at}: 文字列の配列にしてください`);
    return [];
  }
  const result: string[] = [];
  value.forEach((item, index) => {
    if (typeof item !== "string" || item.trim() === "") {
      problems.push(`${at}[${index}]: 空でない文字列にしてください`);
      return;
    }
    result.push(item);
  });
  if (options.nonEmpty && value.length === 0) problems.push(`${at}: 1 つ以上書いてください`);
  return result;
}

/** プロジェクトのディレクトリからの相対パスか（`/` 区切り、`..` や絶対パスは不可）。 */
function pathProblem(path: string): string | undefined {
  if (path.includes("\\")) return "区切りは / にしてください";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) {
    return "プロジェクトのディレクトリからの相対パスにしてください";
  }
  const segments = path.replace(/\/$/, "").split("/");
  if (segments.some((s) => s === ".." || s === "." || s === "")) {
    return "`.`・`..`・空の部分を含めないでください";
  }
  return undefined;
}

/**
 * ワイルドカード（`*`）の書き方の問題。glob（設定の tests）でなければ `*` を書けない（文字のまま照らすので、
 * 広く当たると思って書くと漏れる）。glob なら `**` は区切りまるごとに限る（decisions.md「M6 #222」）
 */
function globProblem(path: string, glob: boolean): string | undefined {
  if (!path.includes("*")) return undefined;
  if (!glob) return "ワイルドカード（*）は tests にだけ書けます";
  const bad = path
    .replace(/\/$/, "")
    .split("/")
    .some((s) => s.includes("**") && s !== "**");
  return bad
    ? "`**` は区切り（/ と / の間）まるごとにしてください（例: src/**/*.test.ts）"
    : undefined;
}

function pathList(
  value: unknown,
  at: string,
  problems: string[],
  options: { readonly required: boolean; readonly nonEmpty: boolean; readonly glob?: boolean },
): string[] {
  const paths = stringList(value, at, problems, options);
  paths.forEach((path, index) => {
    const problem = pathProblem(path) ?? globProblem(path, options.glob === true);
    if (problem !== undefined) problems.push(`${at}[${index}]: ${path}: ${problem}`);
  });
  return paths;
}

/** `{ "commands": [...] }` の形の項目を読む。extraKeys はほかに書いてよい項目。 */
function commandsOf(
  value: unknown,
  at: string,
  extraKeys: readonly string[],
  problems: string[],
  options: { readonly nonEmpty: boolean } = { nonEmpty: true },
): { readonly commands: string[]; readonly fields: Record<string, unknown> } {
  if (!isRecord(value)) {
    problems.push(`${at}: 必須です（{ "commands": [...] } の形）`);
    return { commands: [], fields: {} };
  }
  problems.push(...unknownKeys(value, ["commands", ...extraKeys], `${at}.`));
  const commands = stringList(value.commands, `${at}.commands`, problems, {
    required: true,
    nonEmpty: options.nonEmpty,
  });
  return { commands, fields: value };
}

/** e2e.platforms（OS ごとの E2E のコマンド）を読む。書かなければ空 */
function platformsOf(
  value: unknown,
  problems: string[],
): Partial<Record<MobilePlatform, { readonly commands: string[] }>> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    problems.push(
      `e2e.platforms: { "android": { "commands": [...] }, "ios": { "commands": [...] } } の形にしてください`,
    );
    return {};
  }
  const result: Partial<Record<MobilePlatform, { readonly commands: string[] }>> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!(MOBILE_PLATFORMS as readonly string[]).includes(key)) {
      problems.push(`e2e.platforms.${key}: ${MOBILE_PLATFORMS.join("・")} のどれかにしてください`);
      continue;
    }
    const { commands } = commandsOf(entry, `e2e.platforms.${key}`, [], problems);
    result[key as MobilePlatform] = { commands };
  }
  return result;
}

/** JSON.parse した値を検証し、既定値を埋めた設定を返す。不正なら、理由をすべて返す。 */
export function validateConfig(value: unknown): ValidationResult {
  if (!isRecord(value))
    return { ok: false, problems: ["設定は JSON のオブジェクトにしてください"] };
  const problems: string[] = unknownKeys(value, KNOWN_KEYS, "");

  if (value.version !== 1) {
    problems.push(
      `version: 1 にしてください（いまの値: ${value.version === undefined ? "なし" : JSON.stringify(value.version)}）`,
    );
  }
  const setup = stringList(value.setup, "setup", problems, { required: false, nonEmpty: false });
  const check = commandsOf(value.check, "check", [], problems);
  const platforms = isRecord(value.e2e) ? platformsOf(value.e2e.platforms, problems) : {};
  const byPlatform = Object.keys(platforms).length > 0;
  // OS ごとのコマンドがあれば、どの OS でも動かす commands は書かなくても空でもよい
  const e2e = commandsOf(
    byPlatform && isRecord(value.e2e) && value.e2e.commands === undefined
      ? { ...value.e2e, commands: [] }
      : value.e2e,
    "e2e",
    ["evidence", "tests", "platforms"],
    problems,
    { nonEmpty: !byPlatform },
  );
  const evidence = pathList(e2e.fields.evidence, "e2e.evidence", problems, {
    required: true,
    nonEmpty: true,
  });
  const tests = pathList(e2e.fields.tests, "e2e.tests", problems, {
    required: false,
    nonEmpty: false,
  });
  tests.forEach((path, index) => {
    const normalized = normalizeRelativePath(path) ?? "";
    const always = ALWAYS_PROTECTED_PATHS.find((pattern) => {
      const area = normalizeRelativePath(pattern) ?? "";
      return (
        normalized === area ||
        normalized.startsWith(`${area}/`) ||
        area.startsWith(`${normalized}/`)
      );
    });
    if (always !== undefined) {
      problems.push(
        `e2e.tests[${index}]: ${path}: 常に保護するパス（${always}）と重なるので書けません`,
      );
    }
  });
  const unitTests = pathList(value.tests, "tests", problems, {
    required: false,
    nonEmpty: false,
    glob: true,
  });
  const protectedPaths = pathList(value.protectedPaths, "protectedPaths", problems, {
    required: false,
    nonEmpty: false,
  });
  const issueLabels = stringList(value.issueLabels, "issueLabels", problems, {
    required: true,
    nonEmpty: true,
  });

  let maxFailures = DEFAULT_MAX_FAILURES;
  if (value.maxFailures !== undefined) {
    maxFailures = positiveInteger(value.maxFailures, "maxFailures", problems) ?? maxFailures;
  }
  const approval = value.approval === undefined ? null : approvalOf(value.approval, problems);
  const profile = profileOf(value.profile, problems);
  let maxParallelIssues = DEFAULT_MAX_PARALLEL_ISSUES;
  if (value.maxParallelIssues !== undefined) {
    maxParallelIssues =
      positiveInteger(value.maxParallelIssues, "maxParallelIssues", problems) ?? maxParallelIssues;
  }
  let commandTimeoutSeconds = DEFAULT_COMMAND_TIMEOUT_SECONDS;
  if (isCommandTimeoutSeconds(value.commandTimeoutSeconds)) {
    commandTimeoutSeconds = value.commandTimeoutSeconds;
  } else if (value.commandTimeoutSeconds !== undefined) {
    problems.push(
      `commandTimeoutSeconds: 1 から ${MAX_COMMAND_TIMEOUT_SECONDS} までの整数（秒）にしてください（いまの値: ${JSON.stringify(value.commandTimeoutSeconds)}）`,
    );
  }
  const budget = budgetOf(value.budget, problems);
  const modes = modesOf(value.modes, problems);
  const effort = effortOf(value.effort, problems);
  const secrets = secretsOf(value.secrets, problems);
  const incident = value.incident === undefined ? null : incidentOf(value.incident, problems);
  const investigation =
    value.investigation === undefined
      ? null
      : investigationOf(value.investigation, secrets, problems);
  const production = productionOf(value.production, problems);
  const vulnerabilityAlerts = vulnerabilityAlertsOf(value.vulnerabilityAlerts, problems);
  const reviewFindings = reviewFindingsOf(value.reviewFindings, problems);
  const perf = value.perf === undefined ? null : perfOf(value.perf, problems);
  const staging = value.staging === undefined ? null : stagingOf(value.staging, problems);
  const poc = pocOf(value.poc, problems);
  const testQuality = testQualityOf(value.testQuality, problems);
  const sandbox = sandboxOf(value.sandbox, problems);
  const prune = pruneOf(value.prune, problems);
  const dashboard = value.dashboard === undefined ? null : dashboardOf(value.dashboard, problems);
  const packs = stringList(value.packs, "packs", problems, { required: false, nonEmpty: false });
  const packNames = packs.map((entry) => parsePackEntry(entry).name);
  packs.forEach((entry, index) => {
    const problem = packEntryProblem(entry);
    if (problem !== undefined) problems.push(`packs[${index}]: ${entry}: ${problem}`);
    if (packNames.indexOf(packNames[index] as string) !== index) {
      problems.push(`packs[${index}]: ${entry}: 同じ名前が 2 回あります`);
    }
  });

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    config: {
      version: 1,
      setup,
      check: { commands: check.commands },
      e2e: { commands: e2e.commands, evidence, tests, platforms },
      tests: unitTests,
      protectedPaths: [
        ...ALWAYS_PROTECTED_PATHS.filter((path) => !protectedPaths.includes(path)),
        ...protectedPaths,
      ],
      issueLabels,
      maxFailures,
      approval,
      profile,
      maxParallelIssues,
      commandTimeoutSeconds,
      budget,
      modes,
      effort,
      secrets,
      incident,
      investigation,
      production,
      packs,
      vulnerabilityAlerts,
      reviewFindings,
      perf,
      staging,
      poc,
      testQuality,
      sandbox,
      prune,
      dashboard,
    },
  };
}

/** `dashboard`（組織のダッシュボードの行の送り先。docs/decisions.md「#349」）を読む */
function dashboardOf(value: unknown, problems: string[]): DashboardSettings | null {
  if (!isRecord(value)) {
    problems.push(
      'dashboard: オブジェクトにしてください（例: { "repository": "https://github.com/acme/okloom-records.git" }）',
    );
    return null;
  }
  problems.push(...unknownKeys(value, DASHBOARD_KEYS, "dashboard."));
  const team = destinationOf(value, "dashboard", problems);
  let department: DashboardDestination | null = null;
  if (value.department !== undefined) {
    if (isRecord(value.department)) {
      problems.push(...unknownKeys(value.department, DESTINATION_KEYS, "dashboard.department."));
      department = destinationOf(value.department, "dashboard.department", problems);
    } else {
      problems.push(
        'dashboard.department: オブジェクトにしてください（例: { "repository": "https://github.com/acme/okloom-department.git" }）',
      );
    }
  }
  if (team !== null && team.repository === department?.repository) {
    problems.push(
      "dashboard.department.repository: チームの送り先と別のリポジトリにしてください（チームの行には名前があり、読み取りの権限はリポジトリの単位でしか分けられません）",
    );
  }
  return team === null ? null : { ...team, department };
}

/** ダッシュボードの送り先 1 つを読む。at は設定の中の場所（`dashboard`・`dashboard.department`） */
function destinationOf(
  value: Record<string, unknown>,
  at: string,
  problems: string[],
): DashboardDestination | null {
  const { repository, forge, confirmedPrivate } = value;
  if (typeof repository !== "string") {
    problems.push(`${at}.repository: 送り先のリポジトリの URL を書いてください`);
    return null;
  }
  const problem = dashboardRepositoryProblem(repository);
  if (problem !== undefined) problems.push(`${at}.repository: ${problem}`);
  if (forge !== undefined && forge !== "github" && forge !== "gitlab") {
    problems.push(`${at}.forge: github か gitlab にしてください`);
    return null;
  }
  if (confirmedPrivate !== undefined && typeof confirmedPrivate !== "string") {
    problems.push(
      `${at}.confirmedPrivate: 非公開だと人が確かめた送り先の URL（repository と同じもの）を書いてください`,
    );
    return null;
  }
  return { repository, forge: forge ?? null, confirmedPrivate: confirmedPrivate ?? null };
}

/** `prune`（効かない指示を削る `okloom prune`。docs/decisions.md「#350」）を読む */
function pruneOf(value: unknown, problems: string[]): PruneSettings {
  if (value === undefined) return DEFAULT_PRUNE;
  if (!isRecord(value)) {
    problems.push('prune: オブジェクトにしてください（例: { "repeat": 3, "maxCostUsd": 50 }）');
    return DEFAULT_PRUNE;
  }
  problems.push(...unknownKeys(value, PRUNE_KEYS, "prune."));
  let repeat = DEFAULT_PRUNE.repeat;
  if (value.repeat !== undefined) {
    if (
      typeof value.repeat === "number" &&
      Number.isInteger(value.repeat) &&
      value.repeat >= DEFAULT_PRUNE.repeat
    ) {
      repeat = value.repeat;
    } else {
      problems.push(
        `prune.repeat: ${DEFAULT_PRUNE.repeat} 以上の整数にしてください（いまの値: ${JSON.stringify(value.repeat)}）`,
      );
    }
  }
  const maxCostUsd =
    value.maxCostUsd === undefined
      ? DEFAULT_PRUNE.maxCostUsd
      : (positiveNumber(value.maxCostUsd, "prune.maxCostUsd", problems) ??
        DEFAULT_PRUNE.maxCostUsd);
  const maxCandidates =
    value.maxCandidates === undefined
      ? DEFAULT_PRUNE.maxCandidates
      : (positiveInteger(value.maxCandidates, "prune.maxCandidates", problems) ??
        DEFAULT_PRUNE.maxCandidates);
  const candidates = stringList(value.candidates, "prune.candidates", problems, {
    required: false,
    nonEmpty: false,
  });
  return { repeat, maxCostUsd, maxCandidates, candidates };
}

/** `testQuality`（テストの品質の硬いルール。docs/decisions.md「#347」）を読む */
function testQualityOf(value: unknown, problems: string[]): TestQualitySettings {
  if (value === undefined) return DEFAULT_TEST_QUALITY;
  if (!isRecord(value)) {
    problems.push(
      'testQuality: オブジェクトにしてください（例: { "maxCcnIncrease": 5, "maxFunctionCcn": 15 }）',
    );
    return DEFAULT_TEST_QUALITY;
  }
  problems.push(...unknownKeys(value, TEST_QUALITY_KEYS, "testQuality."));
  const number = (key: "timeoutMs" | "maxCcnIncrease" | "maxFunctionCcn"): number =>
    value[key] === undefined
      ? DEFAULT_TEST_QUALITY[key]
      : (positiveInteger(value[key], `testQuality.${key}`, problems) ?? DEFAULT_TEST_QUALITY[key]);
  let complexityCommand: readonly string[] | null = null;
  if (value.complexityCommand !== undefined) {
    const list = stringList(value.complexityCommand, "testQuality.complexityCommand", problems, {
      required: false,
      nonEmpty: true,
    });
    complexityCommand = list.length === 0 ? null : list;
  }
  let mutation = DEFAULT_TEST_QUALITY.mutation;
  if (value.mutation !== undefined) {
    if (typeof value.mutation === "boolean") mutation = value.mutation;
    else problems.push("testQuality.mutation: true か false にしてください");
  }
  let parameterize = DEFAULT_TEST_QUALITY.parameterize;
  if (value.parameterize !== undefined) {
    if (typeof value.parameterize === "boolean") parameterize = value.parameterize;
    else problems.push("testQuality.parameterize: true か false にしてください");
  }
  let minSameShapeTests = DEFAULT_TEST_QUALITY.minSameShapeTests;
  if (value.minSameShapeTests !== undefined) {
    const n = value.minSameShapeTests;
    if (typeof n === "number" && Number.isInteger(n) && n >= 2) minSameShapeTests = n;
    else problems.push("testQuality.minSameShapeTests: 2 以上の整数にしてください");
  }
  let links = DEFAULT_TEST_QUALITY.links;
  if (value.links !== undefined) {
    if (typeof value.links === "boolean") links = value.links;
    else problems.push("testQuality.links: true か false にしてください");
  }
  return {
    timeoutMs: number("timeoutMs"),
    maxCcnIncrease: number("maxCcnIncrease"),
    maxFunctionCcn: number("maxFunctionCcn"),
    complexityCommand,
    mutation,
    parameterize,
    minSameShapeTests,
    links,
  };
}

/** 接続先の形（srt の allowedDomains と同じ：ホスト名・先頭の `*.`・`:ポート`・`[IPv6]`）。広すぎる `*` や `*.com` は拒む */
const SANDBOX_HOST_PATTERN =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?$|^\[[0-9a-f:.]+\](?::\d{1,5})?$/i;

/** 接続先の書き方の誤り。正しければ undefined */
export function sandboxHostProblem(entry: string): string | undefined {
  if (!SANDBOX_HOST_PATTERN.test(entry)) {
    return "ホスト名・`*.example.com`・`:ポート` 付き・`[IPv6]` のどれかにしてください";
  }
  const host = entry.replace(/:\d{1,5}$/, "");
  if (host.startsWith("*.") && !host.slice(2).includes(".")) {
    return "`*.com` のように広すぎる形は書けません";
  }
  return undefined;
}

/**
 * sandbox.cacheEnv に書けない環境変数。キャッシュの置き場所ではなく、起動するプログラム・読み込むコード・通信・家と設定の
 * 置き場所・ほかの道具と Okloom の動きを決めるもの（大文字にして比べる）
 */
const NOT_CACHE_ENV_NAMES: readonly string[] = [
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "USER",
  "LOGNAME",
  "SHELL",
  "COMSPEC",
  "ENV",
  "PWD",
  "IFS",
  "CI",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CONFIG_HOME",
  "XDG_CONFIG_DIRS",
  "XDG_DATA_DIRS",
  "XDG_RUNTIME_DIR",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PERL5LIB",
  "PERL5OPT",
  "RUBYLIB",
  "RUBYOPT",
  "CLASSPATH",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "EDITOR",
  "VISUAL",
  "PAGER",
];
const NOT_CACHE_ENV_PATTERN =
  /^(OKLOOM|CLAUDE|ANTHROPIC|GIT|GH|GITHUB|GITLAB|GLAB|SSH|GPG|GNUPG|LD|DYLD|BASH|ZSH|ZDOTDIR|LC|LANG|NODE|PYTHON|DOCKER|KUBE|AWS|AZURE|ARM|GOOGLE|GCLOUD|CLOUDSDK|CLOUDFLARE|CF|SSL|CURL)(_|$)|KUBECONFIG|PROXY$|USERCONFIG|GLOBALCONFIG|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|PRIVATE|(^|_)KEYS?(_|$)/;

/** sandbox.cacheEnv に書けない理由。書けるなら undefined */
export function cacheEnvProblem(name: string): string | undefined {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return "環境変数の名前ではありません";
  const upper = name.toUpperCase();
  if (NOT_CACHE_ENV_NAMES.includes(upper) || NOT_CACHE_ENV_PATTERN.test(upper)) {
    return "認証情報・hook・通信・起動するプログラムなど、キャッシュの置き場所ではないものに関わる環境変数は書けません";
  }
  return undefined;
}

/** `sandbox`（作業役のサンドボックス。docs/decisions.md「#348」）を読む */
function sandboxOf(value: unknown, problems: string[]): SandboxSettings {
  if (value === undefined) return DEFAULT_SANDBOX;
  if (!isRecord(value)) {
    problems.push(
      'sandbox: オブジェクトにしてください（例: { "allow": ["registry.example.com"] }）',
    );
    return DEFAULT_SANDBOX;
  }
  problems.push(...unknownKeys(value, SANDBOX_KEYS, "sandbox."));
  const hosts = (key: "allow" | "deny"): string[] => {
    const list = stringList(value[key], `sandbox.${key}`, problems, {
      required: false,
      nonEmpty: false,
    }).map((entry) => entry.trim());
    list.forEach((entry, index) => {
      const problem = sandboxHostProblem(entry);
      if (problem !== undefined) problems.push(`sandbox.${key}[${index}]: ${entry}: ${problem}`);
    });
    return list;
  };
  const allowWrite = stringList(value.allowWrite, "sandbox.allowWrite", problems, {
    required: false,
    nonEmpty: false,
  });
  const cacheEnv = stringList(value.cacheEnv, "sandbox.cacheEnv", problems, {
    required: false,
    nonEmpty: false,
  });
  cacheEnv.forEach((name, index) => {
    const problem = cacheEnvProblem(name);
    if (problem !== undefined) problems.push(`sandbox.cacheEnv[${index}]: ${name}: ${problem}`);
  });
  const outside = stringList(value.outside, "sandbox.outside", problems, {
    required: false,
    nonEmpty: false,
  });
  outside.forEach((stage, index) => {
    if (!(SANDBOX_OUTSIDE_STAGES as readonly string[]).includes(stage)) {
      problems.push(
        `sandbox.outside[${index}]: ${SANDBOX_OUTSIDE_STAGES.join("・")} のどれかにしてください（いまの値: ${stage}）`,
      );
    }
  });
  return {
    allow: hosts("allow"),
    deny: hosts("deny"),
    allowWrite,
    cacheEnv: [...new Set(cacheEnv)],
    outside: outside.filter((stage): stage is SandboxOutsideStage =>
      (SANDBOX_OUTSIDE_STAGES as readonly string[]).includes(stage),
    ),
  };
}

/** `poc`（PoC の流れ。docs/decisions.md「#344」）を読む */
function pocOf(value: unknown, problems: string[]): PocSettings {
  if (value === undefined) return { adrDir: DEFAULT_POC_ADR_DIR };
  if (!isRecord(value)) {
    problems.push('poc: オブジェクトにしてください（例: { "adrDir": "docs/adr" }）');
    return { adrDir: DEFAULT_POC_ADR_DIR };
  }
  problems.push(...unknownKeys(value, POC_KEYS, "poc."));
  if (value.adrDir === undefined) return { adrDir: DEFAULT_POC_ADR_DIR };
  if (typeof value.adrDir !== "string" || value.adrDir.trim() === "") {
    problems.push(
      "poc.adrDir: ADR を置くディレクトリ（プロジェクトからの相対パス）を書いてください",
    );
    return { adrDir: DEFAULT_POC_ADR_DIR };
  }
  const adrDir = value.adrDir.trim().replace(/\/+$/, "");
  const problem = pathProblem(adrDir);
  if (problem !== undefined) {
    problems.push(`poc.adrDir: ${problem}`);
    return { adrDir: DEFAULT_POC_ADR_DIR };
  }
  return { adrDir };
}

/** `staging`（ステージングへのデプロイの段）を読む（docs/decisions.md「#311」） */
function stagingOf(value: unknown, problems: string[]): StagingSettings | null {
  if (!isRecord(value)) {
    problems.push(
      'staging: オブジェクトにしてください（例: { "credentials": { "AWS_ACCESS_KEY_ID": "OKLOOM_STAGING_AWS_ACCESS_KEY_ID" }, "identity": { … }, "deploy": [ … ], "verify": [ … ], "cleanup": [ … ] }）',
    );
    return null;
  }
  const before = problems.length;
  problems.push(...unknownKeys(value, STAGING_KEYS, "staging."));
  const credentials: Record<string, string> = {};
  if (!isRecord(value.credentials) || Object.keys(value.credentials).length === 0) {
    problems.push(
      `staging.credentials: 段のコマンドに渡す名前と、ランナーの環境の別名（${STAGING_CREDENTIAL_PREFIX} で始まる）の対応を 1 つ以上書いてください（例: { "AWS_ACCESS_KEY_ID": "${STAGING_CREDENTIAL_PREFIX}AWS_ACCESS_KEY_ID" }）`,
    );
  } else {
    for (const [name, alias] of Object.entries(value.credentials)) {
      const at = `staging.credentials.${name}`;
      if (!ENV_NAME.test(name)) problems.push(`${at}: 左は環境変数の名前にしてください`);
      if (typeof alias !== "string" || !ENV_NAME.test(alias)) {
        problems.push(`${at}: 別名は環境変数の名前にしてください`);
        continue;
      }
      const upper = alias.toUpperCase();
      if (!alias.startsWith(STAGING_CREDENTIAL_PREFIX) || alias === STAGING_CREDENTIAL_PREFIX) {
        problems.push(
          `${at}: 別名（${alias}）は ${STAGING_CREDENTIAL_PREFIX} で始まる名前にしてください（作業役・評価役・検証ゲートの環境から必ず除くため）`,
        );
      } else if (upper === STAGING_NAME_ENV || upper === STAGING_EVIDENCE_ENV) {
        problems.push(`${at}: ${alias} は Okloom が段に渡す名前なので、別名に使えません`);
      }
      const upperName = name.toUpperCase();
      if (upperName === STAGING_NAME_ENV || upperName === STAGING_EVIDENCE_ENV) {
        problems.push(`${at}: ${name} は Okloom が段に渡す名前なので、渡す名前に使えません`);
      }
      credentials[name] = alias;
    }
  }
  let identity: StagingSettings["identity"] = { command: "", expect: [] };
  if (!isRecord(value.identity)) {
    problems.push(
      'staging.identity: 身元を確かめるコマンドと、期待する値を書いてください（例: { "command": "aws sts get-caller-identity --query Account --output text", "expect": ["123456789012"] }）',
    );
  } else {
    problems.push(...unknownKeys(value.identity, ["command", "expect"], "staging.identity."));
    const command = value.identity.command;
    if (typeof command !== "string" || command.trim() === "") {
      problems.push("staging.identity.command: 空でない文字列にしてください");
    }
    const expect = stringList(value.identity.expect, "staging.identity.expect", problems, {
      required: true,
      nonEmpty: true,
    });
    identity = {
      command: typeof command === "string" ? command : "",
      expect: expect.map((item) => item.trim()),
    };
  }
  const list = (key: "deploy" | "verify" | "cleanup"): string[] =>
    stringList(value[key], `staging.${key}`, problems, { required: true, nonEmpty: true });
  const deploy = list("deploy");
  const verify = list("verify");
  const cleanup = list("cleanup");
  const minutes = (key: "timeoutMinutes" | "cleanupTimeoutMinutes", fallback: number): number =>
    value[key] === undefined
      ? fallback
      : (positiveInteger(value[key], `staging.${key}`, problems) ?? fallback);
  const timeoutMinutes = minutes("timeoutMinutes", DEFAULT_STAGING_TIMEOUT_MINUTES);
  const cleanupTimeoutMinutes = minutes(
    "cleanupTimeoutMinutes",
    DEFAULT_STAGING_CLEANUP_TIMEOUT_MINUTES,
  );
  if (problems.length > before) return null;
  return { credentials, identity, deploy, verify, cleanup, timeoutMinutes, cleanupTimeoutMinutes };
}

/** 割合（%）。0 以上の有限の数 */
function percentAt(value: unknown, at: string, problems: string[]): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    problems.push(`${at}: 0 以上の数（%）にしてください`);
    return 0;
  }
  return value;
}

/** `perf`（性能の改善のループ）を読む（docs/decisions.md「#306」） */
function perfOf(value: unknown, problems: string[]): PerfSettings | null {
  if (!isRecord(value)) {
    problems.push(
      'perf: オブジェクトにしてください（例: { "commands": ["npm run perf"], "target": { "metric": "wallMs", "minImprovementPercent": 10 } }）',
    );
    return null;
  }
  const before = problems.length;
  problems.push(...unknownKeys(value, PERF_KEYS, "perf."));
  const commands = stringList(value.commands, "perf.commands", problems, {
    required: true,
    nonEmpty: true,
  });
  let runs = DEFAULT_PERF_RUNS;
  if (value.runs !== undefined) {
    if (
      typeof value.runs !== "number" ||
      !Number.isInteger(value.runs) ||
      value.runs < MIN_PERF_RUNS ||
      value.runs > MAX_PERF_RUNS
    ) {
      problems.push(
        `perf.runs: ${MIN_PERF_RUNS} から ${MAX_PERF_RUNS} の整数にしてください。暖機の 1 回は数えません（${MIN_PERF_RUNS} 回より少ないと、改善が偶然でないと言えません）`,
      );
    } else {
      runs = value.runs;
    }
  }
  const metrics: Record<string, PerfDirection> = { [PERF_BUILTIN_METRIC]: "lower" };
  if (value.metrics !== undefined) {
    if (!isRecord(value.metrics)) {
      problems.push('perf.metrics: オブジェクトにしてください（例: { "heapBytes": "lower" }）');
    } else {
      for (const [name, direction] of Object.entries(value.metrics)) {
        if (direction !== "lower" && direction !== "higher") {
          problems.push(`perf.metrics.${name}: "lower" か "higher" にしてください`);
        } else {
          metrics[name] = direction;
        }
      }
    }
  }
  const metricAt = (raw: unknown, at: string): string => {
    if (typeof raw !== "string" || raw === "") {
      problems.push(`${at}: 指標の名前を書いてください`);
      return "";
    }
    if (metrics[raw] === undefined) {
      problems.push(
        `${at}: ${raw} は perf.metrics にありません（${PERF_BUILTIN_METRIC} のほかは、良い向きを perf.metrics に書いてください）`,
      );
    }
    return raw;
  };
  let target: PerfSettings["target"] = { metric: "", minImprovementPercent: 0 };
  if (!isRecord(value.target)) {
    problems.push(
      'perf.target: 目標の指標を書いてください（例: { "metric": "wallMs", "minImprovementPercent": 10 }）。書かなければ改善のループは動きません',
    );
  } else {
    problems.push(
      ...unknownKeys(value.target, ["metric", "minImprovementPercent"], "perf.target."),
    );
    target = {
      metric: metricAt(value.target.metric, "perf.target.metric"),
      minImprovementPercent: percentAt(
        value.target.minImprovementPercent,
        "perf.target.minImprovementPercent",
        problems,
      ),
    };
  }
  const guards: { metric: string; maxRegressionPercent: number }[] = [];
  if (value.guards !== undefined) {
    if (!Array.isArray(value.guards)) {
      problems.push(
        'perf.guards: 配列にしてください（例: [{ "metric": "heapBytes", "maxRegressionPercent": 5 }]）',
      );
    } else {
      value.guards.forEach((guard: unknown, index: number) => {
        const at = `perf.guards[${index}]`;
        if (!isRecord(guard)) {
          problems.push(`${at}: オブジェクトにしてください`);
          return;
        }
        problems.push(...unknownKeys(guard, ["metric", "maxRegressionPercent"], `${at}.`));
        const metric = metricAt(guard.metric, `${at}.metric`);
        if (metric !== "" && metric === target.metric) {
          problems.push(`${at}.metric: 目標の指標（${metric}）と同じです`);
        }
        if (guards.some((g) => g.metric === metric)) {
          problems.push(`${at}.metric: ${metric} が 2 回あります`);
        }
        guards.push({
          metric,
          maxRegressionPercent: percentAt(
            guard.maxRegressionPercent,
            `${at}.maxRegressionPercent`,
            problems,
          ),
        });
      });
    }
  }
  const profile = value.profile === undefined ? null : perfProfileOf(value.profile, problems);
  if (problems.length > before) return null;
  return { commands, runs, metrics, target, guards, profile };
}

/** `perf.profile` を読む */
function perfProfileOf(value: unknown, problems: string[]): PerfProfileSettings | null {
  if (!isRecord(value)) {
    problems.push(
      'perf.profile: オブジェクトにしてください（例: { "commands": ["npm run profile"], "outputs": ["profile-out"] }）',
    );
    return null;
  }
  problems.push(...unknownKeys(value, PERF_PROFILE_KEYS, "perf.profile."));
  const commands = stringList(value.commands, "perf.profile.commands", problems, {
    required: true,
    nonEmpty: true,
  });
  const outputs = stringList(value.outputs, "perf.profile.outputs", problems, {
    required: false,
    nonEmpty: false,
  });
  outputs.forEach((path, index) => {
    const problem = pathProblem(path);
    if (problem !== undefined)
      problems.push(`perf.profile.outputs[${index}]: ${problem}（${path}）`);
  });
  return { commands, outputs: outputs.map((p) => p.replace(/\/$/, "")) };
}

/** `production`（本番に触れる操作の守り）を読む。 */
function productionOf(value: unknown, problems: string[]): ProductionSettings {
  if (value === undefined) return { deny: [] };
  if (!isRecord(value)) {
    problems.push('production: オブジェクトにしてください（例: { "deny": ["kubectl apply"] }）');
    return { deny: [] };
  }
  problems.push(...unknownKeys(value, PRODUCTION_KEYS, "production."));
  const deny = stringList(value.deny, "production.deny", problems, {
    required: false,
    nonEmpty: false,
  });
  return { deny: deny.map((d) => d.trim().split(/\s+/).join(" ")) };
}

/** 調査キットのコマンドの 1 つの語を、プログラムの名前として比べる形にする（パスと拡張子を除き、小文字にする） */
function programName(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word;
  return base.replace(/\.(exe|cmd|bat|com|ps1|sh)$/i, "").toLowerCase();
}

/** 調査キットのコマンドが書けない形なら、その理由。書ければ undefined */
export function investigationCommandProblem(command: readonly string[]): string | undefined {
  const [program, ...args] = command;
  if (program === undefined) return "プログラムを書いてください";
  const name = programName(program);
  if (INVESTIGATION_FORBIDDEN_PROGRAMS.has(name)) {
    return `${program}: シェルとほかのコマンドを起動するプログラムは書けません（プログラムを直接書いてください）`;
  }
  const interpreter = INVESTIGATION_INTERPRETERS.has(name);
  for (const arg of args) {
    const lower = arg.toLowerCase();
    if (interpreter && INVESTIGATION_INLINE_CODE_FLAGS.has(lower.replace(/=.*$/, ""))) {
      return `${arg}: インラインのコードを動かす引数は書けません（スクリプトのファイルを書いてください）`;
    }
    const word = lower.split(/[^a-z0-9]+/).find((part) => INVESTIGATION_WRITE_WORDS.has(part));
    if (word !== undefined) {
      return `${arg}: 書き換えを示す語（${word}）を含む引数は書けません。調査キットは読み取りだけです`;
    }
  }
  return undefined;
}

/** `investigation`（調査キット）を読む。 */
function investigationOf(
  value: unknown,
  secrets: SecretSettings,
  problems: string[],
): InvestigationSettings {
  const settings: {
    sources: InvestigationSource[];
    redact: InvestigationRedaction[];
    maxTotalBytes: number;
  } = { sources: [], redact: [], maxTotalBytes: DEFAULT_INVESTIGATION_MAX_TOTAL_BYTES };
  if (!isRecord(value)) {
    problems.push(
      'investigation: オブジェクトにしてください（例: { "sources": [{ "id": "app", "file": "/var/log/app.log" }] }）',
    );
    return settings;
  }
  problems.push(...unknownKeys(value, INVESTIGATION_KEYS, "investigation."));
  if (!Array.isArray(value.sources) || value.sources.length === 0) {
    problems.push("investigation.sources: 情報源の配列にしてください（1 つ以上）");
  } else {
    const ids = new Set<string>();
    value.sources.forEach((item, index) => {
      const source = investigationSourceOf(item, `investigation.sources[${index}]`, problems);
      if (source === undefined) return;
      if (ids.has(source.id)) {
        problems.push(`investigation.sources[${index}].id: ${source.id}: 同じ id がほかにあります`);
      }
      ids.add(source.id);
      const hit = source.kind === "file" ? matchSecretPath(secrets, source.file) : null;
      if (hit !== null) {
        problems.push(
          `investigation.sources[${index}].file: ${source.kind === "file" ? source.file : ""}: 秘密らしいファイル（${hit}）は調査キットで読めません`,
        );
      }
      settings.sources.push(source);
    });
  }
  if (value.redact !== undefined) {
    if (!Array.isArray(value.redact)) {
      problems.push(
        'investigation.redact: 配列にしてください（例: [{ "name": "order-id", "pattern": "ORD-[0-9]{8}" }]）',
      );
    } else {
      value.redact.forEach((item, index) => {
        const redaction = redactionOf(item, `investigation.redact[${index}]`, problems);
        if (redaction !== undefined) settings.redact.push(redaction);
      });
    }
  }
  if (value.maxTotalBytes !== undefined) {
    settings.maxTotalBytes =
      positiveInteger(value.maxTotalBytes, "investigation.maxTotalBytes", problems) ??
      settings.maxTotalBytes;
  }
  return settings;
}

const INVESTIGATION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function investigationSourceOf(
  value: unknown,
  at: string,
  problems: string[],
): InvestigationSource | undefined {
  if (!isRecord(value)) {
    problems.push(`${at}: オブジェクトにしてください`);
    return undefined;
  }
  const before = problems.length;
  const id = value.id;
  if (typeof id !== "string" || !INVESTIGATION_ID.test(id)) {
    problems.push(
      `${at}.id: 英小文字・数字・-・_ の名前にしてください（いまの値: ${JSON.stringify(id)}）`,
    );
  }
  const optionalInteger = (key: string, fallback: number): number =>
    value[key] === undefined
      ? fallback
      : (positiveInteger(value[key], `${at}.${key}`, problems) ?? fallback);
  const maxBytes = optionalInteger("maxBytes", DEFAULT_INVESTIGATION_MAX_BYTES);
  if ((value.command === undefined) === (value.file === undefined)) {
    problems.push(`${at}: command と file のどちらか 1 つを書いてください`);
    return undefined;
  }
  if (value.file !== undefined) {
    problems.push(...unknownKeys(value, INVESTIGATION_FILE_KEYS, `${at}.`));
    if (typeof value.file !== "string" || value.file.trim() === "") {
      problems.push(`${at}.file: 空でない文字列にしてください`);
    }
    const tailLines = optionalInteger("tailLines", DEFAULT_INVESTIGATION_TAIL_LINES);
    if (problems.length > before) return undefined;
    return { kind: "file", id: id as string, file: value.file as string, tailLines, maxBytes };
  }
  problems.push(...unknownKeys(value, INVESTIGATION_COMMAND_KEYS, `${at}.`));
  const command = stringList(value.command, `${at}.command`, problems, {
    required: true,
    nonEmpty: true,
  });
  const problem = investigationCommandProblem(command);
  if (command.length > 0 && problem !== undefined) problems.push(`${at}.command: ${problem}`);
  const credentials = stringList(value.credentials, `${at}.credentials`, problems, {
    required: false,
    nonEmpty: false,
  });
  credentials.forEach((name, index) => {
    if (!ENV_NAME.test(name)) {
      problems.push(`${at}.credentials[${index}]: ${name}: 環境変数の名前にしてください`);
    }
  });
  const sinceHours =
    value.sinceHours === undefined
      ? DEFAULT_INVESTIGATION_SINCE_HOURS
      : (positiveNumber(value.sinceHours, `${at}.sinceHours`, problems) ??
        DEFAULT_INVESTIGATION_SINCE_HOURS);
  const timeoutSeconds = optionalInteger("timeoutSeconds", DEFAULT_INVESTIGATION_TIMEOUT_SECONDS);
  if (problems.length > before) return undefined;
  return {
    kind: "command",
    id: id as string,
    command,
    credentials,
    sinceHours,
    timeoutSeconds,
    maxBytes,
  };
}

function redactionOf(
  value: unknown,
  at: string,
  problems: string[],
): InvestigationRedaction | undefined {
  if (!isRecord(value)) {
    problems.push(`${at}: { "name": ..., "pattern": ... } の形にしてください`);
    return undefined;
  }
  problems.push(...unknownKeys(value, ["name", "pattern"], `${at}.`));
  const { name, pattern } = value;
  if (typeof name !== "string" || !INVESTIGATION_ID.test(name)) {
    problems.push(
      `${at}.name: 英小文字・数字・-・_ の名前にしてください（いまの値: ${JSON.stringify(name)}）`,
    );
    return undefined;
  }
  if (typeof pattern !== "string" || pattern === "") {
    problems.push(`${at}.pattern: 空でない正規表現の文字列にしてください`);
    return undefined;
  }
  let regExp: RegExp;
  try {
    regExp = new RegExp(pattern, "gu");
  } catch (error) {
    problems.push(`${at}.pattern: 正規表現として読めません（${(error as Error).message}）`);
    return undefined;
  }
  if (regExp.test("")) {
    problems.push(`${at}.pattern: 空の文字列に当たる正規表現は書けません`);
    return undefined;
  }
  return { name, pattern };
}

/** 調査キットの情報源の認証情報の環境変数の名前（重複なし） */
export function investigationCredentialNames(
  settings: InvestigationSettings | null,
): readonly string[] {
  if (settings === null) return [];
  return [
    ...new Set(
      settings.sources.flatMap((source) => (source.kind === "command" ? source.credentials : [])),
    ),
  ];
}

/** `incident`（障害の Issue の見分け方・重大度・セキュリティの事案）を読む。 */
function incidentOf(value: unknown, problems: string[]): IncidentSettings {
  const severityLabels: Record<IncidentSeverity, string[]> = { low: [], medium: [], high: [] };
  const settings = {
    labels: [] as string[],
    severityLabels,
    defaultSeverity: DEFAULT_INCIDENT_SEVERITY,
    securityLabels: [] as string[],
    answerWaitDays: DEFAULT_INCIDENT_ANSWER_WAIT_DAYS,
    maxQuestions: DEFAULT_INCIDENT_MAX_QUESTIONS,
  };
  if (!isRecord(value)) {
    problems.push('incident: オブジェクトにしてください（例: { "labels": ["incident"] }）');
    return settings;
  }
  problems.push(...unknownKeys(value, INCIDENT_KEYS, "incident."));
  settings.labels = stringList(value.labels, "incident.labels", problems, {
    required: true,
    nonEmpty: true,
  });
  if (value.severityLabels !== undefined) {
    if (!isRecord(value.severityLabels)) {
      problems.push(
        'incident.severityLabels: オブジェクトにしてください（例: { "high": ["severity:high"] }）',
      );
    } else {
      problems.push(
        ...unknownKeys(value.severityLabels, INCIDENT_SEVERITIES, "incident.severityLabels."),
      );
      for (const severity of INCIDENT_SEVERITIES) {
        severityLabels[severity] = stringList(
          value.severityLabels[severity],
          `incident.severityLabels.${severity}`,
          problems,
          { required: false, nonEmpty: false },
        );
      }
    }
  }
  const level = value.defaultSeverity;
  if (level !== undefined) {
    if (typeof level !== "string" || !(INCIDENT_SEVERITIES as readonly string[]).includes(level)) {
      problems.push(
        `incident.defaultSeverity: ${INCIDENT_SEVERITIES.join("・")} のどれかにしてください（いまの値: ${JSON.stringify(level)}）`,
      );
    } else {
      settings.defaultSeverity = level as IncidentSeverity;
    }
  }
  settings.securityLabels = stringList(value.securityLabels, "incident.securityLabels", problems, {
    required: false,
    nonEmpty: false,
  });
  if (value.answerWaitDays !== undefined) {
    const days = positiveNumber(value.answerWaitDays, "incident.answerWaitDays", problems);
    if (days !== undefined) settings.answerWaitDays = days;
  }
  if (value.maxQuestions !== undefined) {
    const max = positiveInteger(value.maxQuestions, "incident.maxQuestions", problems);
    if (max !== undefined) settings.maxQuestions = max;
  }
  return settings;
}

/** `secrets`（秘密らしいファイルの足し引き）を読み、既定値と合わせる。 */
function secretsOf(value: unknown, problems: string[]): SecretSettings {
  const settings = { paths: [...DEFAULT_SECRET_PATHS], allow: [...DEFAULT_SECRET_ALLOW] };
  if (value === undefined) return settings;
  if (!isRecord(value)) {
    problems.push(
      'secrets: オブジェクトにしてください（例: { "add": ["*.secret"], "allow": [".npmrc"] }）',
    );
    return settings;
  }
  problems.push(...unknownKeys(value, SECRETS_KEYS, "secrets."));
  const list = (key: "add" | "allow"): string[] => {
    const patterns = stringList(value[key], `secrets.${key}`, problems, {
      required: false,
      nonEmpty: false,
    });
    patterns.forEach((pattern, index) => {
      const problem = secretPatternProblem(pattern);
      if (problem !== undefined) problems.push(`secrets.${key}[${index}]: ${pattern}: ${problem}`);
    });
    return patterns;
  };
  for (const pattern of list("add"))
    if (!settings.paths.includes(pattern)) settings.paths.push(pattern);
  for (const pattern of list("allow"))
    if (!settings.allow.includes(pattern)) settings.allow.push(pattern);
  return settings;
}

/** `effort`（作業役と評価役の effort の固定）を読む。書かなかった役は null。 */
function effortOf(value: unknown, problems: string[]): EffortSettings {
  const effort: Record<EffortRole, Effort | null> = { worker: null, evaluator: null };
  if (value === undefined) return effort;
  if (!isRecord(value)) {
    problems.push('effort: オブジェクトにしてください（例: { "worker": "high" }）');
    return effort;
  }
  problems.push(...unknownKeys(value, EFFORT_ROLES, "effort."));
  for (const role of EFFORT_ROLES) {
    const level = value[role];
    if (level === undefined) continue;
    if (typeof level !== "string" || !(EFFORTS as readonly string[]).includes(level)) {
      problems.push(
        `effort.${role}: ${EFFORTS.join("・")} のどれかにしてください（いまの値: ${JSON.stringify(level)}）`,
      );
      continue;
    }
    effort[role] = level as Effort;
  }
  return effort;
}

/** `profile`（プロセスプロファイル）を読む。書かなければ agile。 */
function profileOf(value: unknown, problems: string[]): ProcessProfile {
  if (value === undefined) return DEFAULT_PROFILE;
  if (typeof value !== "string" || !(PROCESS_PROFILES as readonly string[]).includes(value)) {
    problems.push(
      `profile: ${PROCESS_PROFILES.join("・")} のどれかにしてください（いまの値: ${JSON.stringify(value)}）`,
    );
    return DEFAULT_PROFILE;
  }
  return value as ProcessProfile;
}

/** `modes`（検証の段と hook のモード）を読む。書かなかったものは enforce。 */
function modesOf(value: unknown, problems: string[]): VerificationModes {
  const modes: Record<ModeTarget, Mode> = { ...DEFAULT_MODES };
  if (value === undefined) return modes;
  if (!isRecord(value)) {
    problems.push("modes: オブジェクトにしてください");
    return modes;
  }
  problems.push(...unknownKeys(value, MODE_TARGETS, "modes."));
  for (const target of MODE_TARGETS) {
    const mode = value[target];
    if (mode === undefined) continue;
    if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) {
      problems.push(
        `modes.${target}: ${MODES.join("・")} のどれかにしてください（いまの値: ${JSON.stringify(mode)}）`,
      );
      continue;
    }
    modes[target] = mode as Mode;
  }
  return modes;
}

/** 1 以上の整数か。違えば理由を problems に足して undefined。 */
function positiveInteger(value: unknown, at: string, problems: string[]): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    problems.push(`${at}: 1 以上の整数にしてください（いまの値: ${JSON.stringify(value)}）`);
    return undefined;
  }
  return value;
}

/** 0 より大きい有限の数か。違えば理由を problems に足して undefined。 */
function positiveNumber(value: unknown, at: string, problems: string[]): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    problems.push(`${at}: 0 より大きい数にしてください（いまの値: ${JSON.stringify(value)}）`);
    return undefined;
  }
  return value;
}

/** `budget`（費用と時間の上限）を読む。書かなかった項目は既定値。 */
function budgetOf(value: unknown, problems: string[]): BudgetLimits {
  const limits = { maxCostUsd: DEFAULT_MAX_COST_USD, maxMinutes: DEFAULT_MAX_MINUTES };
  if (value === undefined) return limits;
  if (!isRecord(value)) {
    problems.push("budget: オブジェクトにしてください");
    return limits;
  }
  problems.push(...unknownKeys(value, BUDGET_KEYS, "budget."));
  if (value.maxCostUsd !== undefined) {
    limits.maxCostUsd =
      positiveNumber(value.maxCostUsd, "budget.maxCostUsd", problems) ?? limits.maxCostUsd;
  }
  if (value.maxMinutes !== undefined) {
    limits.maxMinutes =
      positiveNumber(value.maxMinutes, "budget.maxMinutes", problems) ?? limits.maxMinutes;
  }
  return limits;
}

/**
 * 差分の大きさの上限の既定値（`okloom init` の設定の案と、組織パックが片方だけを書いたときに補う値。#270）。
 * 決定は docs/decisions.md「M3 #107」
 */
export const DEFAULT_APPROVAL = { maxChangedFiles: 10, maxChangedLines: 300 } as const;

/** `approval`（エスカレーション規則）を読む。大きさの上限は書き忘れると規則が効かないので必須にする。 */
function approvalOf(value: unknown, problems: string[]): ApprovalRules {
  if (!isRecord(value)) {
    problems.push("approval: オブジェクトにしてください");
    return {
      maxChangedFiles: 1,
      maxChangedLines: 1,
      escalatePaths: [],
      escalateLabels: [],
      vulnerabilityUpdates: null,
    };
  }
  problems.push(...unknownKeys(value, APPROVAL_KEYS, "approval."));
  const limit = (key: string): number => {
    if (value[key] === undefined) {
      problems.push(`approval.${key}: 必須です（1 以上の整数）`);
      return 1;
    }
    return positiveInteger(value[key], `approval.${key}`, problems) ?? 1;
  };
  return {
    maxChangedFiles: limit("maxChangedFiles"),
    maxChangedLines: limit("maxChangedLines"),
    escalatePaths: pathList(value.escalatePaths, "approval.escalatePaths", problems, {
      required: false,
      nonEmpty: false,
    }),
    escalateLabels: stringList(value.escalateLabels, "approval.escalateLabels", problems, {
      required: false,
      nonEmpty: false,
    }),
    vulnerabilityUpdates:
      value.vulnerabilityUpdates === undefined
        ? null
        : vulnerabilityUpdatesOf(value.vulnerabilityUpdates, problems),
  };
}

/** `approval.vulnerabilityUpdates`（依存の脆弱性を直す更新を自動マージしてよい条件）を読む */
function vulnerabilityUpdatesOf(value: unknown, problems: string[]): VulnerabilityUpdateRules {
  const at = "approval.vulnerabilityUpdates";
  const defaults: VulnerabilityUpdateRules = {
    maxBump: "minor",
    severities: VULNERABILITY_SEVERITIES,
    relationships: DEPENDENCY_RELATIONSHIPS,
    scopes: DEPENDENCY_SCOPES,
    dependencyFilesOnly: true,
  };
  if (!isRecord(value)) {
    problems.push(`${at}: オブジェクトにしてください（既定の条件なら {}）`);
    return defaults;
  }
  problems.push(...unknownKeys(value, VULNERABILITY_UPDATE_KEYS, `${at}.`));
  const oneOfList = <T extends string>(key: string, allowed: readonly T[]): readonly T[] => {
    if (value[key] === undefined) return allowed;
    const list = stringList(value[key], `${at}.${key}`, problems, {
      required: true,
      nonEmpty: true,
    });
    const wrong = list.filter((item) => !(allowed as readonly string[]).includes(item));
    if (wrong.length > 0) {
      problems.push(
        `${at}.${key}: ${allowed.join("・")} から選んでください（知らない値: ${wrong.join("、")}）`,
      );
    }
    return allowed.filter((item) => list.includes(item));
  };
  let maxBump = defaults.maxBump;
  if (value.maxBump !== undefined) {
    if (
      typeof value.maxBump !== "string" ||
      !(VERSION_BUMPS as readonly string[]).includes(value.maxBump)
    ) {
      problems.push(
        `${at}.maxBump: ${VERSION_BUMPS.join("・")} のどれかにしてください（いまの値: ${JSON.stringify(value.maxBump)}）`,
      );
    } else {
      maxBump = value.maxBump as VersionBump;
    }
  }
  let dependencyFilesOnly = defaults.dependencyFilesOnly;
  if (value.dependencyFilesOnly !== undefined) {
    if (typeof value.dependencyFilesOnly !== "boolean") {
      problems.push(`${at}.dependencyFilesOnly: true か false にしてください`);
    } else {
      dependencyFilesOnly = value.dependencyFilesOnly;
    }
  }
  return {
    maxBump,
    severities: oneOfList("severities", VULNERABILITY_SEVERITIES),
    relationships: oneOfList("relationships", DEPENDENCY_RELATIONSHIPS),
    scopes: oneOfList("scopes", DEPENDENCY_SCOPES),
    dependencyFilesOnly,
  };
}

/** `reviewFindings`（合格の後の指摘）を読む。書かなければ聞く */
function reviewFindingsOf(value: unknown, problems: string[]): { readonly enabled: boolean } {
  if (value === undefined) return { enabled: true };
  if (!isRecord(value)) {
    problems.push('reviewFindings: オブジェクトにしてください（例: { "enabled": false }）');
    return { enabled: true };
  }
  problems.push(...unknownKeys(value, ["enabled"], "reviewFindings."));
  if (typeof value.enabled !== "boolean") {
    problems.push("reviewFindings.enabled: true か false にしてください");
    return { enabled: true };
  }
  return { enabled: value.enabled };
}

/** `vulnerabilityAlerts`（依存の脆弱性の知らせの取り込み）を読む */
function vulnerabilityAlertsOf(value: unknown, problems: string[]): VulnerabilityAlertSettings {
  if (value === undefined) return { enabled: false };
  if (!isRecord(value)) {
    problems.push('vulnerabilityAlerts: オブジェクトにしてください（例: { "enabled": true }）');
    return { enabled: false };
  }
  problems.push(...unknownKeys(value, VULNERABILITY_ALERT_KEYS, "vulnerabilityAlerts."));
  if (typeof value.enabled !== "boolean") {
    problems.push("vulnerabilityAlerts.enabled: true か false にしてください");
    return { enabled: false };
  }
  return { enabled: value.enabled };
}

/** 設定ファイルの中身（JSON の文字列）を読み、検証する。不正なら ConfigError を投げる。 */
export function parseConfig(text: string, source: string): OkloomConfig {
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new ConfigError(source, [
      `JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  const result = validateConfig(value);
  if (!result.ok) throw new ConfigError(source, result.problems);
  return result.config;
}

/** リポジトリのルートから見た、プロジェクトの設定ファイルのパス（`/` 区切り）。 */
export function configPathInRepo(projectDir: string): string {
  const normalized = projectDir
    .replaceAll("\\", "/")
    .replace(/^\.\/?/, "")
    .replace(/\/+$/, "");
  if (normalized === "") return CONFIG_FILE;
  const problem = pathProblem(normalized);
  if (problem !== undefined) {
    throw new ConfigError(projectDir, [`プロジェクトのディレクトリ: ${problem}`]);
  }
  return `${normalized}/${CONFIG_FILE}`;
}

export type ReadConfigOptions = {
  /** リポジトリ（またはその worktree）の中のディレクトリ。git をここで動かす。 */
  readonly repoDir: string;
  /** 設定を読むリビジョン。作業役が動かせないよう、ベースブランチのコミット ID を渡す。 */
  readonly ref: string;
  /** リポジトリのルートから見たプロジェクトのディレクトリ。ルートなら `.`。 */
  readonly projectDir: string;
  /** E2E のコマンドがまだない設定も読む（withMissingE2e）。省略時は不正な設定とする */
  readonly allowMissingE2e?: boolean;
};

/** allowMissingE2e で読んだ設定で、まだない E2E のコマンドの代わりに入る値。動かさない */
export const MISSING_E2E_COMMAND = "okloom-missing-e2e";

/**
 * E2E のコマンドがまだない設定（`e2e` がないか、`commands` が空）なら、仮の値を入れて、ほかの設定（守り・サンドボックス・
 * 時間の上限など）を読めるようにする。最初の E2E を作る `okloom init --first-e2e` と、その作業役と評価役の PreToolUse hook が
 * 使う（docs/decisions.md「#432」）。`okloom run` では、いままでどおり不正な設定とする
 */
function withMissingE2e(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const e2e = raw.e2e ?? {};
  if (!isRecord(e2e) || e2e.platforms !== undefined) return raw;
  if (e2e.commands !== undefined && !(Array.isArray(e2e.commands) && e2e.commands.length === 0))
    return raw;
  return {
    ...raw,
    e2e: { ...e2e, commands: [MISSING_E2E_COMMAND], evidence: ["okloom-missing-e2e/"] },
  };
}

/**
 * 設定を、作業中のファイルではなく git のリビジョン（ベースブランチ）から読む。
 * worktree の作業中の変更や、作業役のブランチへのコミットは結果に効かない。
 */
export function readConfigAtRef(options: ReadConfigOptions): OkloomConfig {
  return readResolvedConfigAtRef(options).config;
}

/** readConfigAtRef と同じく git のリビジョンから読み、重ねた組織パックと値ごとの出どころも返す */
export function readResolvedConfigAtRef(options: ReadConfigOptions): ResolvedConfig {
  const path = configPathInRepo(options.projectDir);
  const source = `${options.ref}:${path}`;
  if (options.ref === "" || options.ref.startsWith("-") || options.ref.includes(":")) {
    throw new ConfigError(source, ["ref: リビジョンの名前かコミット ID にしてください"]);
  }
  const git = { cwd: options.repoDir };
  let text: string | null;
  try {
    text = readFileAtCommit(options.ref, path, git);
  } catch (error) {
    // 中身が ID と合わないのは、設定の誤りではない
    if (error instanceof GitObjectError && !/コミットを読めません/.test(error.message)) throw error;
    throw new ConfigError(source, [`設定ファイルを git から読めません: ${String(error)}`]);
  }
  if (text === null) {
    throw new ConfigError(source, ["設定ファイルを git から読めません: ファイルがありません"]);
  }
  const readAtRef = (file: string): string | null => readFileAtCommit(options.ref, file, git);
  const listAtRef = (dir: string): string[] => listDirsAtCommit(options.ref, dir, git);
  return resolveConfigText(text, source, readAtRef, listAtRef, options.allowMissingE2e);
}

/**
 * 作業ツリーのファイルから設定を読み、組織パックを重ねる（`okloom pack show` など、コミットの前に確かめるとき）。
 * repoDir はリポジトリのルート
 */
export function readResolvedConfigFromFiles(options: {
  readonly repoDir: string;
  readonly projectDir: string;
  readonly allowMissingE2e?: boolean;
}): ResolvedConfig {
  const path = configPathInRepo(options.projectDir);
  const read = (file: string): string | null => {
    try {
      return readFileSync(resolve(options.repoDir, file), "utf8");
    } catch {
      return null;
    }
  };
  const text = read(path);
  if (text === null) throw new ConfigError(path, ["設定ファイルがありません"]);
  return resolveConfigText(
    text,
    path,
    read,
    (dir) => listSubdirs(resolve(options.repoDir, dir)),
    options.allowMissingE2e,
  );
}

/** ディレクトリのすぐ下のディレクトリの名前（なければ空） */
export function listSubdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// 組織パック（docs/decisions.md「M7 #236」）
//
// 会社・部署などが用意したパックを、git のリポジトリから `okloom pack add` でプロジェクトのリポジトリの
// `.okloom/packs/<名前>/` に写し、設定の `packs` に上の層から順に名前を並べる。設定と同じくベースのコミットから
// 読むので、hook・検証ゲート・ランナーが同じ重ねた結果を使い、作業役は書き換えられない（REPO_PROTECTED_PATHS）。
// 重ね方は項目ごとに決まっていて（PACK_MERGE_RULES）、安全に関わる項目は下の層で緩められない。

/** 実行記録の置き場所の中の、hook の記録のディレクトリ（docs/decisions.md「#439」） */
export const HOOK_RECORDS_DIR = "hooks";

/**
 * hook の記録を HOOK_RECORDS_DIR に書くよう、ランナーが hook に伝える環境変数。値は HOOK_RECORDS_DIR。なければ hook は、
 * ランナーが前の版だとみて、前の版と同じ実行記録のすぐ下に書く（docs/decisions.md「#439」）
 */
export const HOOK_RECORDS_ENV = "OKLOOM_HOOK_RECORDS";

/** リポジトリのルートから見た、組織パックの写しの置き場所 */
export const PACKS_DIR = ".okloom/packs";
/** パックの中身の定義のファイル（パックのディレクトリの中） */
export const PACK_FILE = "okloom-pack.json";
/** `okloom pack add` が残す出どころのファイル（パックのディレクトリの中） */
export const PACK_SOURCE_FILE = "source.json";
/** パックの形の版 */
export const PACK_FORMAT_VERSION = 1;
/** 出どころ（ConfigOrigin.layers）でプロジェクトの設定を表す名前 */
export const PROJECT_LAYER = "project";
/** 出どころ（ConfigOrigin.layers）で Okloom の既定値を表す名前（パックが approval の上限を片方だけ書いたとき。#270） */
export const DEFAULT_LAYER = "default";

const PACK_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PACK_KEYS = ["version", "name", "release", "layer", "description", "settings"];
/** パックの settings に書けない項目（プロジェクトだけが決める） */
const PACK_FORBIDDEN_SETTINGS = ["version", "packs"];

/** パックの名前の誤り。正しければ undefined */
export function packNameProblem(name: string): string | undefined {
  if (!PACK_NAME.test(name) || name === PROJECT_LAYER || name === DEFAULT_LAYER) {
    return `英小文字・数字・-・_ の 64 文字までの名前にしてください（${PROJECT_LAYER} と ${DEFAULT_LAYER} は使えません）`;
  }
  return undefined;
}

/** リポジトリのルートから見た、パックの名前のディレクトリ（中に版ごとのディレクトリを並べる。M7 #237） */
export function packDirInRepo(name: string): string {
  return `${PACKS_DIR}/${name}`;
}

/** リポジトリのルートから見た、パックの 1 つの版の写しのディレクトリ（`.okloom/packs/<名前>/<版>/`） */
export function packVersionDirInRepo(name: string, version: string): string {
  return `${packDirInRepo(name)}/${version}`;
}

/**
 * 版の文字（パックの `release`、写しのディレクトリの名前、設定の `<名前>@<版>` の版）。ディレクトリの名前に
 * 使うので、英数字で始まる英数字・`.`・`_`・`+`・`-` の 64 文字までに限る
 */
const PACK_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

/** 版の文字の誤り。正しければ undefined */
export function packVersionProblem(version: string): string | undefined {
  if (!PACK_VERSION.test(version)) {
    return "版は英数字で始まる英数字・.・_・+・- の 64 文字までにしてください";
  }
  return undefined;
}

/** `release` のないパックの写しの版（出どころのコミット ID の先頭 12 文字） */
export const UNRELEASED_VERSION_LENGTH = 12;

/** 設定の packs の 1 つ（`<名前>@<版>` か `<名前>`） */
export type PackEntry = {
  readonly name: string;
  /** 固定した版。固定していなければ null */
  readonly version: string | null;
};

/** 設定の packs の 1 つを、名前と固定した版に分ける（形の確かめは packEntryProblem） */
export function parsePackEntry(entry: string): PackEntry {
  const at = entry.indexOf("@");
  return at < 0
    ? { name: entry, version: null }
    : { name: entry.slice(0, at), version: entry.slice(at + 1) };
}

/** 設定の packs の 1 つを書く */
export function formatPackEntry(entry: PackEntry): string {
  return entry.version === null ? entry.name : `${entry.name}@${entry.version}`;
}

/** 設定の packs の 1 つの誤り。正しければ undefined */
export function packEntryProblem(entry: string): string | undefined {
  const { name, version } = parsePackEntry(entry);
  return packNameProblem(name) ?? (version === null ? undefined : packVersionProblem(version));
}

/** 組織パック（`okloom-pack.json`。版 1） */
export type OrgPack = {
  readonly name: string;
  /** パックの版（任意の文字。例：`1.2.0`）。書かなければ null */
  readonly release: string | null;
  /** 層の名前（任意の文字。例：`company`・`department`）。表示だけに使う。書かなければ null */
  readonly layer: string | null;
  readonly description: string | null;
  /** 設定の一部（`.okloom/config.json` と同じ形。version と packs は書けない） */
  readonly settings: Readonly<Record<string, unknown>>;
};

/** 項目ごとの重ね方 */
export type PackMergeRule =
  /** 値を書いたいちばん下の層のものを使う */
  | "override"
  /** 全部の層の項目を合わせる（同じものは 1 つ。上の層が先） */
  | "union"
  /** 全部の層の項目を順につなぐ */
  | "concat"
  /** いちばん小さい値 */
  | "min"
  /** いちばん強いモード（enforce ＞ observe ＞ off） */
  | "strongest"
  /** どれかの層が waterfall なら waterfall */
  | "waterfall"
  /** プロジェクトだけが決める */
  | "project";

/** 項目ごとの重ね方（`okloom pack show` と docs の正本） */
export const PACK_MERGE_RULES: Readonly<Record<string, PackMergeRule>> = {
  version: "project",
  packs: "project",
  setup: "override",
  e2e: "override",
  tests: "override",
  issueLabels: "override",
  effort: "override",
  incident: "override",
  "check.commands": "union",
  protectedPaths: "union",
  "approval.maxChangedFiles": "min",
  "approval.maxChangedLines": "min",
  "approval.escalatePaths": "union",
  "approval.escalateLabels": "union",
  "approval.vulnerabilityUpdates": "project",
  "vulnerabilityAlerts.enabled": "override",
  "reviewFindings.enabled": "override",
  perf: "project",
  staging: "project",
  "poc.adrDir": "override",
  "secrets.add": "union",
  "secrets.allow": "union",
  "production.deny": "union",
  "investigation.sources": "concat",
  "investigation.redact": "union",
  "investigation.maxTotalBytes": "min",
  maxFailures: "min",
  maxParallelIssues: "min",
  commandTimeoutSeconds: "override",
  "budget.maxCostUsd": "min",
  "budget.maxMinutes": "min",
  profile: "waterfall",
  "modes.check": "strongest",
  "modes.e2e": "strongest",
  "modes.evaluator": "strongest",
  "modes.stopHook": "strongest",
  "modes.preToolUseHook": "strongest",
  "modes.testQuality": "strongest",
  "modes.sandbox": "strongest",
  "sandbox.allow": "union",
  "sandbox.deny": "union",
  "sandbox.allowWrite": "union",
  "sandbox.cacheEnv": "union",
  "sandbox.outside": "union",
  "testQuality.maxCcnIncrease": "min",
  "testQuality.maxFunctionCcn": "min",
  "testQuality.timeoutMs": "override",
  "testQuality.complexityCommand": "override",
  "testQuality.mutation": "override",
  "testQuality.parameterize": "override",
  "testQuality.minSameShapeTests": "min",
  "testQuality.links": "override",
  "prune.repeat": "override",
  "prune.maxCostUsd": "min",
  "prune.maxCandidates": "min",
  "prune.candidates": "project",
  "dashboard.repository": "override",
  "dashboard.forge": "override",
  "dashboard.confirmedPrivate": "override",
  "dashboard.department": "override",
};

/** 重ねた値の出どころ。リストの項目は 1 つずつ、ほかは項目ごとに 1 つ */
export type ConfigOrigin = {
  readonly key: string;
  readonly value: unknown;
  /** 値を出した層（パックの名前か PROJECT_LAYER。既定値で補ったものは DEFAULT_LAYER）。上の層が先 */
  readonly layers: readonly string[];
  readonly rule: PackMergeRule;
};

/** 写しから読んだパック（M7 #237） */
export type LoadedPack = OrgPack & {
  /** 写しの版（ディレクトリの名前。`release`、なければ出どころのコミット ID の先頭 12 文字） */
  readonly version: string;
  /** 設定で版を固定していたか */
  readonly pinned: boolean;
  /** リポジトリのルートから見た写しのディレクトリ */
  readonly dir: string;
  /** 写しの出どころ（`source.json`。なければ null） */
  readonly source: {
    readonly url: string;
    readonly ref: string;
    readonly commit: string;
  } | null;
};

/** 組織パックを重ねた設定 */
export type ResolvedConfig = {
  readonly config: OkloomConfig;
  /** 重ねたパック（上の層から順） */
  readonly packs: readonly LoadedPack[];
  readonly origins: readonly ConfigOrigin[];
  /** 止めずに知らせること（版を固定していないパック。M7 #237） */
  readonly warnings: readonly string[];
};

type PackValidation =
  | { readonly ok: true; readonly pack: OrgPack }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * パックの定義（`okloom-pack.json` の中身）を確かめる。expectedName を渡せば、名前がそれ（ディレクトリの名前）と
 * 同じかも確かめる。settings は設定と同じ検証にかける
 */
export function validatePack(value: unknown, expectedName?: string): PackValidation {
  if (!isRecord(value)) return { ok: false, problems: ["JSON のオブジェクトにしてください"] };
  const problems = unknownKeys(value, PACK_KEYS, "");
  if (value.version !== PACK_FORMAT_VERSION) {
    problems.push(
      `version: ${PACK_FORMAT_VERSION} にしてください（いまの値: ${value.version === undefined ? "なし" : JSON.stringify(value.version)}）`,
    );
  }
  const name = value.name;
  if (typeof name !== "string") {
    problems.push("name: パックの名前を書いてください");
  } else {
    const problem = packNameProblem(name);
    if (problem !== undefined) problems.push(`name: ${name}: ${problem}`);
    if (expectedName !== undefined && name !== expectedName) {
      problems.push(
        `name: ${name}: 置き場所のディレクトリの名前（${expectedName}）と同じにしてください`,
      );
    }
  }
  const optionalText = (key: string): string | null => {
    const text = value[key];
    if (text === undefined) return null;
    if (typeof text !== "string" || text.trim() === "") {
      problems.push(`${key}: 空でない文字列にしてください`);
      return null;
    }
    return text;
  };
  const release = optionalText("release");
  if (release !== null) {
    const problem = packVersionProblem(release);
    if (problem !== undefined) problems.push(`release: ${release}: ${problem}`);
  }
  const layer = optionalText("layer");
  const description = optionalText("description");
  let settings: Record<string, unknown> = {};
  if (value.settings !== undefined) {
    if (!isRecord(value.settings)) {
      problems.push("settings: オブジェクトにしてください（.okloom/config.json と同じ形の一部）");
    } else {
      settings = value.settings;
      problems.push(...packSettingsProblems(settings).map((p) => `settings.${p}`));
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, pack: { name: name as string, release, layer, description, settings } };
}

/**
 * プロジェクトの設定だけを、パックを使わないときと同じ規則で確かめる（docs/decisions.md「#462」）。重ねた後では、節ごと
 * 使われない知らない項目や、パックの値に隠れた形の違いが見えないため。プロジェクトが書いていない項目だけを、重ねた値で
 * 埋める。一覧はプロジェクトの項目を先に置き、誤りの番号を書いたとおりにする
 */
function projectOwnSettings(
  project: Readonly<Record<string, unknown>>,
  merged: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const value = structuredClone(project) as Record<string, unknown>;
  for (const key of Object.keys(PACK_MERGE_RULES)) {
    const path = key.split(".");
    const section = value[path[0] as string];
    if (path.length > 1 && section !== undefined && !isRecord(section)) continue;
    const own = valueAt(value, path);
    const all = valueAt(merged, path);
    if (own === undefined) {
      if (all !== undefined) setAt(value, path, all);
    } else if (Array.isArray(own) && Array.isArray(all) && PACK_MERGE_RULES[key] === "union") {
      const seen = new Set(own.map((item) => JSON.stringify(item)));
      setAt(value, path, [...own, ...all.filter((item) => !seen.has(JSON.stringify(item)))]);
    }
  }
  return value;
}

/** パックの settings を設定と同じ規則で確かめる。プロジェクトが書く必須の項目は仮の値で埋めて確かめる */
function packSettingsProblems(settings: Record<string, unknown>): string[] {
  const problems = PACK_FORBIDDEN_SETTINGS.filter((key) => key in settings).map(
    (key) => `${key}: パックには書けません（プロジェクトの設定だけが決めます）`,
  );
  const probe: Record<string, unknown> = {
    ...settings,
    version: 1,
    check: settings.check ?? { commands: ["check"] },
    issueLabels: settings.issueLabels ?? ["okloom"],
    e2e: settings.e2e ?? { commands: ["e2e"], evidence: ["e2e-results/"] },
  };
  delete probe.packs;
  // パックは大きさの上限を片方だけ書いてもよい（重ねると下の層の値か既定値が入る。#270）
  if (isRecord(settings.approval)) {
    probe.approval = { ...DEFAULT_APPROVAL, ...settings.approval };
  }
  // パックは伏せる形だけを足してもよい（情報源はプロジェクトが書く）
  if (isRecord(settings.investigation) && settings.investigation.sources === undefined) {
    probe.investigation = {
      ...settings.investigation,
      sources: [{ id: "pack-check", file: "pack-check.log" }],
    };
  }
  const result = validateConfig(probe);
  return [...problems, ...(result.ok ? [] : result.problems)];
}

type RawLayer = { readonly name: string; readonly settings: Readonly<Record<string, unknown>> };

/** パスの値（なければ undefined） */
function valueAt(settings: Readonly<Record<string, unknown>>, path: readonly string[]): unknown {
  let current: unknown = settings;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

function setAt(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let current = target;
  for (const key of path.slice(0, -1)) {
    if (!isRecord(current[key])) current[key] = {};
    current = current[key] as Record<string, unknown>;
  }
  current[path[path.length - 1] as string] = value;
}

const MODE_STRENGTH: Readonly<Record<string, number>> = { off: 0, observe: 1, enforce: 2 };

/**
 * パックの settings とプロジェクトの設定（どれも JSON の値のまま）を、PACK_MERGE_RULES のとおりに重ねる。
 * 結果は validateConfig にかける。パックは validatePack で確かめたものを渡す。プロジェクトの値の形が違うときは、
 * 検証で誤りが出るようにプロジェクトの値をそのまま使う
 */
export function mergePackLayers(
  packs: readonly RawLayer[],
  project: Readonly<Record<string, unknown>>,
): { readonly value: Record<string, unknown>; readonly origins: readonly ConfigOrigin[] } {
  const layers: readonly RawLayer[] = [...packs, { name: PROJECT_LAYER, settings: project }];
  const value: Record<string, unknown> = {};
  const origins: ConfigOrigin[] = [];
  const defined = (path: readonly string[]) =>
    layers
      .map((layer) => ({ layer: layer.name, value: valueAt(layer.settings, path) }))
      .filter((entry) => entry.value !== undefined);
  // プロジェクトの値の形が違えば、そのまま使って検証に任せる
  const projectRaw = (path: readonly string[], ok: (v: unknown) => boolean): boolean => {
    const own = valueAt(project, path);
    if (own === undefined || ok(own)) return false;
    setAt(value, path, own);
    return true;
  };

  // 知らない項目は、検証で誤りが出るようにそのまま残す
  for (const key of Object.keys(project)) {
    if (
      !(key in PACK_MERGE_RULES) &&
      !Object.keys(PACK_MERGE_RULES).some((k) => k.startsWith(`${key}.`))
    ) {
      value[key] = project[key];
    }
  }

  // パックが approval の上限を片方だけ書き、プロジェクトが approval を書いていなければ、どの層にもない上限は
  // 既定値で補う。プロジェクトが approval を書いたなら、いまと同じく両方の上限を求める（#270）
  const fillsApprovalDefaults =
    project.approval === undefined && packs.some((pack) => isRecord(pack.settings.approval));

  for (const [key, rule] of Object.entries(PACK_MERGE_RULES)) {
    const path = key.split(".");
    const entries = defined(path);
    if (entries.length === 0) {
      const limit = path[0] === "approval" ? path[1] : undefined;
      if (fillsApprovalDefaults && (limit === "maxChangedFiles" || limit === "maxChangedLines")) {
        setAt(value, path, DEFAULT_APPROVAL[limit]);
        origins.push({ key, value: DEFAULT_APPROVAL[limit], layers: [DEFAULT_LAYER], rule });
      }
      continue;
    }
    if (rule === "project" || rule === "override") {
      const last = entries[entries.length - 1] as (typeof entries)[number];
      if (rule === "project" && last.layer !== PROJECT_LAYER) continue;
      setAt(value, path, last.value);
      if (key !== "version") origins.push({ key, value: last.value, layers: [last.layer], rule });
      continue;
    }
    if (rule === "union" || rule === "concat") {
      if (projectRaw(path, Array.isArray)) continue;
      const items: { value: unknown; layers: string[] }[] = [];
      for (const entry of entries) {
        for (const item of entry.value as unknown[]) {
          const same =
            rule === "union"
              ? items.find((seen) => JSON.stringify(seen.value) === JSON.stringify(item))
              : undefined;
          if (same === undefined) items.push({ value: item, layers: [entry.layer] });
          else if (!same.layers.includes(entry.layer)) same.layers.push(entry.layer);
        }
      }
      setAt(
        value,
        path,
        items.map((item) => item.value),
      );
      for (const item of items) origins.push({ key, value: item.value, layers: item.layers, rule });
      continue;
    }
    if (rule === "min") {
      if (projectRaw(path, (v) => typeof v === "number")) continue;
      const numbers = entries.filter((entry) => typeof entry.value === "number");
      const min = Math.min(...numbers.map((entry) => entry.value as number));
      setAt(value, path, min);
      origins.push({
        key,
        value: min,
        layers: numbers.filter((entry) => entry.value === min).map((entry) => entry.layer),
        rule,
      });
      continue;
    }
    if (rule === "strongest") {
      if (projectRaw(path, (v) => typeof v === "string" && v in MODE_STRENGTH)) continue;
      const known = entries.filter((e) => typeof e.value === "string" && e.value in MODE_STRENGTH);
      const strongest = Math.max(...known.map((e) => MODE_STRENGTH[e.value as string] as number));
      const winners = known.filter((e) => MODE_STRENGTH[e.value as string] === strongest);
      setAt(value, path, (winners[0] as (typeof winners)[number]).value);
      origins.push({
        key,
        value: (winners[0] as (typeof winners)[number]).value,
        layers: winners.map((e) => e.layer),
        rule,
      });
      continue;
    }
    // waterfall
    if (projectRaw(path, (v) => typeof v === "string")) continue;
    const waterfall = entries.filter((entry) => entry.value === "waterfall");
    const chosen =
      waterfall.length > 0 ? waterfall : [entries[entries.length - 1] as (typeof entries)[number]];
    setAt(value, path, (chosen[0] as (typeof chosen)[number]).value);
    origins.push({
      key,
      value: (chosen[0] as (typeof chosen)[number]).value,
      layers: chosen.map((entry) => entry.layer),
      rule,
    });
  }

  // 項目をまとめるもの（approval など）は、プロジェクトの値がオブジェクトでなければそのまま使う
  for (const key of [
    "check",
    "approval",
    "secrets",
    "production",
    "investigation",
    "budget",
    "modes",
    "testQuality",
    "sandbox",
    "prune",
    "dashboard",
  ]) {
    const own = project[key];
    if (own !== undefined && !isRecord(own)) value[key] = own;
    else if (isRecord(own) && isRecord(value[key])) {
      // 知らない下の項目は、検証で誤りが出るようにそのまま残す
      for (const [inner, innerValue] of Object.entries(own)) {
        if (!(`${key}.${inner}` in PACK_MERGE_RULES)) {
          (value[key] as Record<string, unknown>)[inner] = innerValue;
        }
      }
    }
  }
  // 情報源のない調査キット（パックが伏せる形だけを足し、プロジェクトは書いていない）は、集めるものがないので外す
  const investigation = value.investigation;
  if (
    isRecord(investigation) &&
    project.investigation === undefined &&
    (!Array.isArray(investigation.sources) || investigation.sources.length === 0)
  ) {
    delete value.investigation;
    for (let i = origins.length - 1; i >= 0; i--) {
      if ((origins[i] as ConfigOrigin).key.startsWith("investigation.")) origins.splice(i, 1);
    }
  }
  return { value, origins };
}

/** リポジトリのルートから見たパスの中身を読む（なければ null） */
export type RepoFileReader = (path: string) => string | null;
/** リポジトリのルートから見たディレクトリの、すぐ下のディレクトリの名前を並べる（なければ空） */
export type RepoDirLister = (path: string) => readonly string[];

/**
 * 設定ファイルの中身（JSON の文字列）を読み、設定の packs のパックを readRepoFile と listRepoDir（リポジトリの
 * ルートから見たパス）で読んで重ね、検証する。不正なら ConfigError を投げる。版を固定したパックは
 * `.okloom/packs/<名前>/<版>/` を読み、写しの版（`release`、なければ出どころのコミット ID の先頭）が固定した版と
 * 違えば誤り。固定していないパックは、写しが 1 つの版だけなら読んで警告し、2 つ以上なら誤り（M7 #237）
 */
export function resolveConfigText(
  text: string,
  source: string,
  readRepoFile: RepoFileReader,
  listRepoDir: RepoDirLister,
  allowMissingE2e = false,
): ResolvedConfig {
  const raw = parseJson(text, source);
  if (!isRecord(raw) || raw.packs === undefined) {
    const own = allowMissingE2e ? JSON.stringify(withMissingE2e(raw)) : text;
    return { config: parseConfig(own, source), packs: [], origins: [], warnings: [] };
  }
  const problems: string[] = [];
  const warnings: string[] = [];
  const packs: LoadedPack[] = [];
  const entries = Array.isArray(raw.packs) ? raw.packs : [];
  for (const entry of entries) {
    // 形の誤りは設定の検証で出す。読むのは正しいものだけ
    if (typeof entry !== "string" || packEntryProblem(entry) !== undefined) continue;
    const loaded = loadPack(parsePackEntry(entry), readRepoFile, listRepoDir);
    if (!loaded.ok) {
      problems.push(...loaded.problems);
      continue;
    }
    packs.push(loaded.pack);
    if (!loaded.pack.pinned) {
      warnings.push(
        `packs: ${entry}: 版を固定していません。"${formatPackEntry({ name: loaded.pack.name, version: loaded.pack.version })}" のように版を書いてください（いまの写しは ${loaded.pack.version}）`,
      );
    }
  }
  if (problems.length > 0) throw new ConfigError(source, problems);
  const merged = mergePackLayers(
    packs.map((pack) => ({ name: pack.name, settings: pack.settings })),
    raw,
  );
  const validate = (value: Record<string, unknown>): ValidationResult =>
    validateConfig(allowMissingE2e ? withMissingE2e(value) : value);
  const own = validate(projectOwnSettings(raw, merged.value));
  if (!own.ok) throw new ConfigError(source, own.problems);
  const result = validate(merged.value);
  if (!result.ok) throw new ConfigError(source, result.problems);
  problems.push(...packE2eTestProblems(result.config, packs));
  if (problems.length > 0) throw new ConfigError(source, problems);
  return {
    config: { ...result.config, secrets: withUpperSecrets(result.config.secrets, packs) },
    packs,
    origins: merged.origins,
    warnings,
  };
}

/**
 * 写しの版のディレクトリを選ぶ。固定した版があればそれ、なければ写しが 1 つの版だけのときそれ。
 * versions は `.okloom/packs/<名前>/` のすぐ下のディレクトリの名前
 */
export function choosePackVersion(
  entry: PackEntry,
  versions: readonly string[],
):
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly problem: string } {
  const dir = packDirInRepo(entry.name);
  if (entry.version !== null) {
    if (versions.includes(entry.version)) return { ok: true, version: entry.version };
    return {
      ok: false,
      problem: `packs: ${formatPackEntry(entry)}: ${dir}/${entry.version}/ がありません（okloom pack add か okloom pack update --ref <ref> で写してください${versions.length > 0 ? `。いまある版: ${[...versions].sort().join("・")}` : ""}）`,
    };
  }
  if (versions.length === 1) return { ok: true, version: versions[0] as string };
  if (versions.length === 0) {
    return {
      ok: false,
      problem: `packs: ${entry.name}: ${dir}/ に写しがありません（okloom pack add で写してください）`,
    };
  }
  return {
    ok: false,
    problem: `packs: ${entry.name}: ${dir}/ に版が ${versions.length} つあります（${[...versions].sort().join("・")}）。"${entry.name}@<版>" と版を固定してください`,
  };
}

/** 写しの出どころ（`source.json`）から、表示と記録に使う項目だけを読む。形が違えば null */
export function readPackSourceFacts(text: string | null): LoadedPack["source"] {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (
      isRecord(value) &&
      typeof value.url === "string" &&
      typeof value.ref === "string" &&
      typeof value.commit === "string"
    ) {
      return { url: value.url, ref: value.ref, commit: value.commit };
    }
  } catch {
    // 形が違う
  }
  return null;
}

/** 写しの版のディレクトリの名前になる版（`release`、なければ出どころのコミット ID の先頭 12 文字） */
export function packVersionOf(release: string | null, source: LoadedPack["source"]): string | null {
  if (release !== null) return release;
  return source === null ? null : source.commit.slice(0, UNRELEASED_VERSION_LENGTH);
}

function loadPack(
  entry: PackEntry,
  readRepoFile: RepoFileReader,
  listRepoDir: RepoDirLister,
):
  | { readonly ok: true; readonly pack: LoadedPack }
  | { readonly ok: false; readonly problems: string[] } {
  const chosen = choosePackVersion(entry, listRepoDir(packDirInRepo(entry.name)));
  if (!chosen.ok) return { ok: false, problems: [chosen.problem] };
  const dir = packVersionDirInRepo(entry.name, chosen.version);
  const path = `${dir}/${PACK_FILE}`;
  const packText = readRepoFile(path);
  if (packText === null) {
    return {
      ok: false,
      problems: [
        `packs: ${formatPackEntry(entry)}: ${path} がありません（okloom pack add で写してください）`,
      ],
    };
  }
  let packValue: unknown;
  try {
    packValue = JSON.parse(packText.replace(/^\uFEFF/, ""));
  } catch (error) {
    return { ok: false, problems: [`${path}: JSON として読めません: ${(error as Error).message}`] };
  }
  const validated = validatePack(packValue, entry.name);
  if (!validated.ok) return { ok: false, problems: validated.problems.map((p) => `${path}: ${p}`) };
  const source = readPackSourceFacts(readRepoFile(`${dir}/${PACK_SOURCE_FILE}`));
  const actual = packVersionOf(validated.pack.release, source);
  if (actual !== chosen.version) {
    return {
      ok: false,
      problems: [
        `packs: ${formatPackEntry(entry)}: ${dir}/ の写しの版（${actual ?? "release も出どころの記録もない"}）が、置き場所の版（${chosen.version}）と違います（okloom pack update で写し直してください）`,
      ],
    };
  }
  return {
    ok: true,
    pack: {
      ...validated.pack,
      version: chosen.version,
      pinned: entry.version !== null,
      dir,
      source,
    },
  };
}

/** 下の層の e2e.tests（作業役が書ける）が、パックの保護されたパスと重なれば誤り */
function packE2eTestProblems(config: OkloomConfig, packs: readonly OrgPack[]): string[] {
  const problems: string[] = [];
  config.e2e.tests.forEach((path, index) => {
    const normalized = normalizeRelativePath(path) ?? "";
    for (const pack of packs) {
      const paths = valueAt(pack.settings, ["protectedPaths"]);
      if (!Array.isArray(paths)) continue;
      const hit = paths.find((pattern) => {
        const area = normalizeRelativePath(String(pattern)) ?? "";
        return (
          normalized === area ||
          normalized.startsWith(`${area}/`) ||
          area.startsWith(`${normalized}/`)
        );
      });
      if (hit !== undefined) {
        problems.push(
          `e2e.tests[${index}]: ${path}: 組織パック ${pack.name} の保護されたパス（${String(hit)}）と重なるので書けません`,
        );
      }
    }
  });
  return problems;
}

/** secrets を書いたパックの層ごとの判定を、上の層から順に足す */
function withUpperSecrets(secrets: SecretSettings, packs: readonly OrgPack[]): SecretSettings {
  const upper: SecretSettings[] = [];
  const add: unknown[] = [];
  const allow: unknown[] = [];
  for (const pack of packs) {
    const own = valueAt(pack.settings, ["secrets"]);
    if (!isRecord(own)) continue;
    if (Array.isArray(own.add)) add.push(...own.add);
    if (Array.isArray(own.allow)) allow.push(...own.allow);
    upper.push(secretsOf({ add: [...add], allow: [...allow] }, []));
  }
  return upper.length === 0 ? secrets : { ...secrets, upper };
}

function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new ConfigError(source, [
      `JSON として読めません: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
}

/**
 * 相対パスを比べられる形にする。区切りを `/` にそろえ、`.`・`..`・空の部分を畳み、小文字にする。
 * Windows で同じファイルを指す書き方（末尾の `.` と空白、`:` の後のストリーム名）も落とす。
 * ルートより上に出るパスは null。大文字小文字を区別するファイルシステムでは保護が広くなるだけで、漏れはしない。
 */
export function normalizeRelativePath(path: string): string | null {
  const segments: string[] = [];
  for (const raw of path.replaceAll("\\", "/").split("/")) {
    const segment = raw
      .replace(/:.*$/, "")
      .replace(/[. ]+$/, (tail) => (/^[. ]+$/.test(raw) ? tail : ""))
      .toLowerCase();
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.pop() === undefined) return null;
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

/** 正規化した相対パスが、保護されたパスのパターン 1 つに当たるか。そのパス自身と、ディレクトリなら中のすべて（終わりの `/` はあってもなくても同じ。#462） */
export function matchesProtectedPattern(pattern: string, normalizedPath: string): boolean {
  const normalizedPattern = normalizeRelativePath(pattern) ?? "";
  return normalizedPath === normalizedPattern || normalizedPath.startsWith(`${normalizedPattern}/`);
}

/** パスのパターンの一覧のどれかに当たるか。パスはパターンと同じディレクトリから見たもの（`\\` 区切り・`..`・大文字小文字の違いは問わない）。 */
export function matchesAnyProtectedPattern(patterns: readonly string[], path: string): boolean {
  const normalized = normalizeRelativePath(path);
  if (normalized === null) return false;
  return patterns.some((pattern) => matchesProtectedPattern(pattern, normalized));
}

/** プロジェクトのディレクトリから見たパスが、保護されたパスに当たるか。 */
export function isProtectedPath(config: OkloomConfig, path: string): boolean {
  return matchesAnyProtectedPattern(config.protectedPaths, path);
}

/**
 * プロジェクトのディレクトリから見たパスが、E2E のテストの置き場所（e2e.tests）の中か。評価役が enforce なら、
 * PreToolUse hook と検証ゲートはここへの変更を保護されたパスの変更に数えず、評価役が判定する（decisions.md「M4 #88」）
 */
export function isE2eTestPath(config: OkloomConfig, path: string): boolean {
  return matchesAnyProtectedPattern(config.e2e.tests, path);
}

/**
 * プロジェクトのディレクトリから見たパスが、テストの置き場所（e2e.tests か tests）の中か。障害の Issue で、
 * 作業役の差分から再現テストを見分ける（decisions.md「M6 #200」）
 */
export function isTestPath(config: OkloomConfig, path: string): boolean {
  const normalized = normalizeRelativePath(path);
  if (normalized === null) return false;
  return (
    config.e2e.tests.some((pattern) => matchesProtectedPattern(pattern, normalized)) ||
    config.tests.some((pattern) => matchesTestPattern(pattern, normalized))
  );
}

/**
 * 設定の tests のパターン 1 つに、正規化した相対パスが当たるか。`*` を含まなければ保護されたパスと同じ照合。
 * `*` は区切り（`/`）をまたがない 0 文字以上、区切りまるごとの `**` は 0 個以上の区切り。当たったものそのものと、
 * `/` か名前だけの区切りで終わるパターンなら、当たったディレクトリの中のすべて。区切り（`\\`）と大文字小文字の違いは、パスも
 * パターンも正規化して問わない（decisions.md「M6 #222」「#462」）
 */
export function matchesTestPattern(pattern: string, normalizedPath: string): boolean {
  if (!pattern.includes("*")) return matchesProtectedPattern(pattern, normalizedPath);
  const segments = (normalizeRelativePath(pattern) ?? "").split("/");
  const parts = segments.map((glob): "*" | ((name: string) => boolean) => {
    if (glob === "**") return "*";
    const chars = glob
      .split("")
      .map((c): "*" | ((other: string) => boolean) => (c === "*" ? c : (other) => other === c));
    return (name) => matchesSequence(chars, name);
  });
  const names = normalizedPath.split("/");
  // 終わりの `**` は、その前に当たったディレクトリの中のもの（1 つ以上の区切り）
  if (parts.at(-1) === "*") parts.push(() => true);
  // 最後の区切りにワイルドカードがあれば、ファイルの名前として照らす
  const mayBeDir = !/\*[^/\\]*$/.test(pattern);
  return matchesSequence(parts, names) || (mayBeDir && matchesSequence([...parts, "*"], names));
}

/** E2E のテストの変更を評価役が判定するか。評価役が enforce で、e2e.tests があるとき（decisions.md「M4 #88」） */
export function e2eTestsJudged(config: OkloomConfig): boolean {
  return config.modes.evaluator === "enforce" && config.e2e.tests.length > 0;
}

/**
 * リポジトリのルートから見たパスが、E2E の証拠の置き場所（e2e.evidence。プロジェクトのディレクトリから見た
 * ファイルかディレクトリ）の中か。検証ゲートと Stop hook は、置き場所の中の git の管理外のファイルを
 * 未コミットの変更に数えない。E2E のコマンドが毎回作る出力で、ゲートが消してから動かすため（docs/decisions.md「M3 #105」）。
 * ゲートが消すのは書いたとおりのパスなので、大文字小文字は区別する。
 */
export function isEvidencePath(
  config: { readonly e2e: Pick<OkloomConfig["e2e"], "evidence"> },
  projectDir: string,
  repoPath: string,
): boolean {
  const clean = (path: string): string =>
    path
      .replaceAll("\\", "/")
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".")
      .join("/");
  const path = clean(repoPath);
  const prefix = clean(configPathInRepo(projectDir).slice(0, -CONFIG_FILE.length));
  if (prefix !== "" && !path.startsWith(`${prefix}/`)) return false;
  const inProject = prefix === "" ? path : path.slice(prefix.length + 1);
  return config.e2e.evidence.some((entry) => {
    const place = clean(entry);
    return place !== "" && (inProject === place || inProject.startsWith(`${place}/`));
  });
}

// ---------------------------------------------------------------------------
// 秘密らしいファイル（docs/decisions.md「M5 #179」）
//
// PreToolUse hook（plugin/lib/pre-tool-use-hook.ts）が作業役と評価役の読み取りを止めるのと、トレースの検査
// （packages/cli/src/trace-inspection.ts の secret_reads）が読もうとしたかを数えるのに、同じ照合を使う。

/** 秘密らしいファイルの既定値。`/` を含まないものはどの階層のファイル名にも、含むものはパスの末尾に当たる。`/` で終わるものはディレクトリとその中 */
export const DEFAULT_SECRET_PATHS: readonly string[] = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "id_rsa*",
  "id_ed25519*",
  "id_ecdsa*",
  "id_dsa*",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".aws/credentials",
  ".docker/config.json",
  ".kube/config",
  ".ssh/",
  // 道具が認証情報を置く場所（docs/decisions.md「#441」。どれも 2026-12-25 に確かめた）
  // https://cli.github.com/manual/gh_help_environment （Windows は %AppData%/GitHub CLI）
  ".config/gh/",
  "GitHub CLI/hosts.yml",
  // https://gitlab.com/gitlab-org/cli/-/blob/main/internal/config/config_file.go
  "glab-cli/config.yml",
  // https://www.postgresql.org/docs/current/libpq-pgpass.html
  ".pgpass",
  "pgpass.conf",
  // https://cloud.google.com/docs/authentication/application-default-credentials
  "application_default_credentials.json",
  // https://cloud.google.com/sdk/docs/configurations （gcloud の設定の場所。CLOUDSDK_CONFIG で変わる）
  ".config/gcloud/",
  "gcloud/credentials.db",
  "gcloud/access_tokens.db",
  "gcloud/legacy_credentials/",
  // https://github.com/Azure/azure-cli/blob/dev/src/azure-cli-core/azure/cli/core/auth/identity.py
  ".azure/msal_token_cache.*",
  // https://doc.rust-lang.org/cargo/reference/config.html
  ".cargo/credentials",
  ".cargo/credentials.toml",
  // https://www.gnupg.org/documentation/manuals/gnupg/GPG-Configuration.html
  ".gnupg/",
  // https://code.claude.com/docs/en/iam （場所は CLAUDE_CONFIG_DIR で変わる）
  ".credentials.json",
];

/** 秘密らしいファイルのパターンに当たっても読んでよいもの（見本と公開鍵）。こちらが優先する */
export const DEFAULT_SECRET_ALLOW: readonly string[] = [
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
  "*.pub",
];

export type SecretSettings = {
  /** 秘密らしいファイルのパターン（既定値と secrets.add） */
  readonly paths: readonly string[];
  /** paths に当たっても読んでよいパターン（既定値と secrets.allow） */
  readonly allow: readonly string[];
  /**
   * 組織パックの層ごとの判定（docs/decisions.md「M7 #236」）。上の層から順に、その層までの既定値・add・allow を
   * 重ねたもの。どれかの層の判定で秘密なら秘密とし、下の層の allow で上の層の add を打ち消させない。
   * secrets を書いた組織パックがなければ省く
   */
  readonly upper?: readonly SecretSettings[];
};

/**
 * 中身を読まないコマンド（名前は小文字。パスと `.exe` を落としたもの）。シェルのコマンドの引数に秘密らしいファイルが
 * あっても、これらは止めない・数えない。`git` は SECRET_SAFE_GIT_SUBCOMMANDS のサブコマンドだけ。
 * 移す・名前を変えるコマンド（mv など）は、移した先で読めるので入れない
 */
export const SECRET_SAFE_COMMANDS: ReadonlySet<string> = new Set([
  "ls",
  "dir",
  "echo",
  "printf",
  "test",
  "[",
  "[[",
  "touch",
  "rm",
  "rmdir",
  "mkdir",
  "stat",
  "chmod",
  "chown",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "which",
  "test-path",
  "remove-item",
  "ri",
  "del",
  "erase",
  "new-item",
  "ni",
  "get-childitem",
  "gci",
  "get-item",
  "gi",
  "write-output",
  "write-host",
  // 書き込むだけのコマンド（名前の付いたファイルの中身を読まない）
  "tee",
  "truncate",
  "shred",
  "unlink",
  "chgrp",
  "set-content",
  "add-content",
  "out-file",
  "clear-content",
  "tee-object",
]);

/** 中身を読まない git のサブコマンド */
export const SECRET_SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "add",
  "rm",
  "mv",
  "check-ignore",
  "status",
  "ls-files",
]);

/** 展開できない部分の印（plugin/lib/shell-writes.ts の ANY と同じ）。これを含む区切りは秘密らしいファイルに当てない */
const UNKNOWN_PART = "\u0000";

/** 秘密らしいファイルのパターンとして書けるか。書けなければ理由 */
function secretPatternProblem(pattern: string): string | undefined {
  if (pattern.includes("\\")) return "区切りは / にしてください";
  if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern) || pattern.startsWith("~")) {
    return "絶対パスではなく、ファイル名か、パスの末尾の形にしてください";
  }
  const segments = pattern.replace(/\/$/, "").split("/");
  if (segments.some((s) => s === ".." || s === "." || s === "" || s === "**")) {
    return "`.`・`..`・`**`・空の部分を含めないでください";
  }
  return undefined;
}

/** パスを比べる形の区切りにする。区切りを `/` にそろえ、`.`・`..` を畳み、小文字にする。Windows で同じファイルを指す書き方（末尾の `.` と空白、`:` の後のストリーム名）も落とす。グロブの `**` は落とす */
function secretSegments(path: string): string[] {
  const segments: string[] = [];
  path
    .replaceAll("\\", "/")
    .split("/")
    .forEach((raw, index) => {
      let segment = raw;
      if (!(index === 0 && /^[A-Za-z]:$/.test(segment))) segment = segment.replace(/:.*$/s, "");
      if (!/^[. ]+$/.test(segment)) segment = segment.replace(/[. ]+$/, "");
      segment = segment.toLowerCase();
      if (segment === "" || segment === "." || segment === "**") return;
      if (segment === "..") {
        if (segments.length > 0 && segments.at(-1) !== "..") segments.pop();
        return;
      }
      segments.push(segment);
    });
  return segments;
}

/** 波かっこの展開の結果の数の上限。超えたら、展開する波かっこを `*`（何にでもなりうる）として照らす */
const BRACE_EXPANSION_LIMIT = 256;
/** 波かっこの展開の結果の、文字数の合計の上限（数の上限と同じに扱う） */
const BRACE_EXPANSION_LENGTH = 1_000_000;

/** `{1..10}`・`{a..e}`・`{01..10..2}` の並び。並びでなければ undefined */
function braceSequence(body: string): string[] | undefined {
  const numbers = /^([-+]?\d+)\.\.([-+]?\d+)(?:\.\.([-+]?\d+))?$/.exec(body);
  const letters = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.([-+]?\d+))?$/.exec(body);
  const match = numbers ?? letters;
  if (match === null) return undefined;
  const [, from, to, by] = match as unknown as [string, string, string, string | undefined];
  const start = numbers !== null ? Number(from) : from.charCodeAt(0);
  const end = numbers !== null ? Number(to) : to.charCodeAt(0);
  const step = Math.abs(Number(by ?? 1)) || 1;
  const count = Math.floor(Math.abs(end - start) / step) + 1;
  // 上限を超える並びは、展開の結果の数でも上限を超えるので、ここで切ってよい
  const values: number[] = [];
  for (let k = 0; k < Math.min(count, BRACE_EXPANSION_LIMIT + 1); k++) {
    values.push(start + (end >= start ? k : -k) * step);
  }
  if (letters !== null) return values.map((v) => String.fromCharCode(v));
  const width = [from, to].some((n) => /^[-+]?0\d/.test(n)) ? Math.max(from.length, to.length) : 0;
  return values.map((v) => {
    const digits = String(Math.abs(v)).padStart(v < 0 ? width - 1 : width, "0");
    return v < 0 ? `-${digits}` : digits;
  });
}

/** bash が展開する波かっこ 1 つ（`,` か `..` の区切りがあるもの） */
type BraceGroup = {
  readonly open: number;
  readonly close: number;
  /** 選択肢の区切りの `,` の位置。空なら並び（values） */
  readonly commas: readonly number[];
  readonly values: readonly string[];
};

/**
 * 語の中の、bash が展開する波かっこを、書いてある順に返す（入れ子の中も含む。`${` は変数なので除く）。区切りのない
 * 波かっこ（`{title}`）は文字のまま。かっこの対応は 1 回の走査で求める。count は展開の結果の数（上限を超えたら打ち切る）
 */
function braceGroups(word: string): { readonly groups: BraceGroup[]; readonly count: number } {
  const over = BRACE_EXPANSION_LIMIT + 1;
  // product はいまの選択肢の結果の数、sum は前の選択肢までの合計、all は `,` が文字のままだったときの数
  type Frame = { open: number; commas: number[]; product: number; sum: number; all: number };
  const frame = (open: number): Frame => ({ open, commas: [], product: 1, sum: 0, all: 1 });
  const frames: Frame[] = [frame(-1)];
  const groups: BraceGroup[] = [];
  const multiply = (into: Frame, count: number) => {
    into.product = Math.min(over, into.product * count);
    into.all = Math.min(over, into.all * count);
  };
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    const top = frames.at(-1) as Frame;
    if (c === "{") frames.push(frame(i));
    else if (c === "," && frames.length > 1) {
      top.commas.push(i);
      top.sum = Math.min(over, top.sum + top.product);
      top.product = 1;
    } else if (c === "}" && frames.length > 1) {
      frames.pop();
      const { open, commas } = top;
      const variable = word[open - 1] === "$";
      const values =
        variable || commas.length > 0 ? [] : (braceSequence(word.slice(open + 1, i)) ?? []);
      const expands = !variable && commas.length + values.length > 0;
      if (expands) groups.push({ open, close: i, commas, values });
      const count = !expands ? top.all : commas.length > 0 ? top.sum + top.product : values.length;
      multiply(frames.at(-1) as Frame, count);
    }
  }
  // 閉じない波かっこは文字のまま
  const count = frames.reduce((total, { all }) => Math.min(over, total * all), 1);
  return { groups: groups.sort((a, b) => a.open - b.open), count };
}

const tooManyBraces = (word: string, count: number): boolean =>
  count > BRACE_EXPANSION_LIMIT || count * word.length > BRACE_EXPANSION_LENGTH;

/** どの名前にも当たりうるパス（`.` で始まるものと、始まらないもの）。何になるかを決められない語の代わりに照らす（#462） */
export const ANY_NAMES: readonly string[] = [".*", "[x]*"];

/** 語の波かっこを展開した結果（expandBraces）の数 */
export function braceFormCount(word: string): number {
  if (!word.includes("{")) return 1;
  const { count } = braceGroups(word);
  return tooManyBraces(word, count) ? 1 : count;
}

/** 選択肢を並べた波かっこ（`{a,b}`）の展開が上限を超えて、何になるかを決められないか（#462） */
export function braceListOverflows(word: string): boolean {
  const { groups, count } = braceGroups(word);
  return tooManyBraces(word, count) && groups.some((group) => group.commas.length > 0);
}

/** Grep ツールの glob を分けた数の上限。超えたら、何にでもなりうるとする */
const MAX_GREP_GLOBS = 256;

/**
 * Grep ツールの glob を、照らす名前に分ける。Grep ツールは、空白と、波かっこの外の `,` で複数の glob に分ける（2026-12-31 に、
 * 動かして確かめた）。分け方は版で変わりうるので、分ける前の形も照らす。何になるかを決められないものは、ANY_NAMES にする
 */
export function grepGlobNames(glob: string): string[] {
  const names = new Set([glob]);
  for (const part of glob.split(/\s+/)) {
    names.add(part);
    let depth = 0;
    let from = 0;
    for (let i = 0; i < part.length; i++) {
      if (part[i] === "{") depth++;
      else if (part[i] === "}") depth = Math.max(0, depth - 1);
      else if (part[i] === "," && depth === 0) {
        names.add(part.slice(from, i));
        from = i + 1;
      }
    }
    names.add(part.slice(from));
  }
  names.delete("");
  if (names.size > MAX_GREP_GLOBS || [...names].some(braceListOverflows)) return [...ANY_NAMES];
  return [...names];
}

/** 展開する波かっこを `*` にした語 */
export function withoutBraces(word: string): string {
  let wild = "";
  let at = 0;
  for (const { open, close } of braceGroups(word).groups) {
    if (open < at) continue;
    wild += `${word.slice(at, open)}*`;
    at = close + 1;
  }
  return wild + word.slice(at);
}

/**
 * 語の波かっこを bash と同じに展開する（`a.{pem,txt}` → `a.pem`・`a.txt`、`id_rsa{,.pub}` → `id_rsa`・`id_rsa.pub`）。
 * 区切りのない波かっこ（`{title}`）は展開せず文字のまま残す。結果が上限（BRACE_EXPANSION_LIMIT・
 * BRACE_EXPANSION_LENGTH）を超えるときは、展開する波かっこを `*` にした 1 つの語を返す（何にでもなりうるので、
 * 秘密らしいファイルに当たりうる側に倒す）。手順は、語の長さと結果の文字数に見合う数で終わる
 */
export function expandBraces(word: string): string[] {
  if (!word.includes("{")) return [word];
  const { groups, count } = braceGroups(word);
  if (tooManyBraces(word, count)) return [withoutBraces(word)];
  // 選択肢のある波かっこは入れ子 1 つごとに結果を増やすので、再帰は数の上限より深くならない
  let next = 0;
  const expand = (from: number, to: number): string[] => {
    let words = [""];
    let at = from;
    for (let group = groups[next]; group !== undefined && group.open < to; group = groups[next]) {
      next++;
      const { open, close, commas, values } = group;
      const choices = commas.length === 0 ? [...values] : [];
      let start = open + 1;
      for (const comma of commas.length === 0 ? [] : [...commas, close]) {
        choices.push(...expand(start, comma));
        start = comma + 1;
      }
      const before = word.slice(at, open);
      words = words.flatMap((head) => choices.map((choice) => head + before + choice));
      at = close + 1;
    }
    const rest = word.slice(at, to);
    return words.map((head) => head + rest);
  };
  return expand(0, word.length);
}

/** 区切りがグロブか。波かっこは展開（expandBraces）した後に照らすので、残った波かっこは文字として扱う */
const hasGlob = (segment: string): boolean => /[*?[]/.test(segment);

/**
 * 並び items が、型 pattern に始めから終わりまで当たるか。`"*"` は 0 個以上、ほかは 1 個に当たる。後戻りするのは最後に見た
 * `"*"` までなので、手順は多くても 2 つの長さの積で、`"*"` の数や並び方では増えない（docs/decisions.md「#462」）
 */
function matchesSequence<T>(
  pattern: readonly ("*" | ((item: T) => boolean))[],
  items: ArrayLike<T>,
): boolean {
  let p = 0;
  let star = -1;
  let resumeAt = 0;
  for (let i = 0; i < items.length; ) {
    const part = pattern[p];
    if (part === "*") {
      star = p++;
      resumeAt = i;
    } else if (part?.(items[i] as T) === true) {
      p++;
      i++;
    } else if (star !== -1) {
      p = star + 1;
      i = ++resumeAt;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** グロブの区切り 1 つに、名前が当たるか。`*` は 0 文字以上、`?` と `[…]` は何かの 1 文字（閉じない `[` は文字のまま） */
export function matchesGlobSegment(glob: string, name: string): boolean {
  return globSegmentMatcher(glob)(name);
}

/** matchesGlobSegment の、同じグロブに多くの名前を当てるときの形 */
export function globSegmentMatcher(glob: string): (name: string) => boolean {
  const parts: ("*" | ((c: string) => boolean))[] = [];
  const any = () => true;
  const lastClose = glob.lastIndexOf("]");
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    const end = c === "[" && i < lastClose ? glob.indexOf("]", i + 1) : -1;
    if (c === "*") {
      if (parts.at(-1) !== "*") parts.push(c);
    } else if (c === "?") parts.push(any);
    else if (end !== -1) {
      parts.push(any);
      i = end;
    } else parts.push((other) => other === c);
  }
  return (name) => matchesSequence(parts, name);
}

/** パターンの区切りの、当たる名前の例（`*`・`?` を `x` にしたもの） */
const exampleOf = (pattern: string, fill = "x"): string => {
  // 閉じない `[` は文字のまま（最後の `]` より後ろでは探さない）
  const end = pattern.lastIndexOf("]") + 1;
  return (
    pattern.slice(0, end).replace(/\[[^\]]*\]|[*?]/g, fill) +
    pattern.slice(end).replace(/[*?]/g, fill)
  );
};

/**
 * パスの区切り target が、パターンの区切り pattern に当たりうるか。target のグロブは、当たりうるなら当たったとする
 * （`.` で始まらないグロブは、シェルと同じく `.` で始まる名前に当てない）。展開できない部分を含む区切りと、
 * `*`・`?` だけの区切りは当てない
 */
function secretSegmentMatches(target: string, pattern: string): boolean {
  // `*` だけの区切りは名指ししていないので、ディレクトリ全体の読み取りと同じく当てない（`cat src/*` など）
  if (target.includes(UNKNOWN_PART) || /^[*?]+$/.test(target)) return false;
  if (!hasGlob(target))
    return hasGlob(pattern) ? matchesGlobSegment(pattern, target) : target === pattern;
  if (!hasGlob(pattern)) {
    if (pattern.startsWith(".") && !target.startsWith(".")) return false;
    return matchesGlobSegment(target, pattern);
  }
  // どちらもグロブ：片方の例（グロブの部分を埋めたもの）がもう片方に当たれば、当たりうるとする
  const patternExample = exampleOf(pattern);
  const targetExample = exampleOf(target, "");
  if (patternExample.startsWith(".") && !target.startsWith(".")) return false;
  return matchesGlobSegment(target, patternExample) || matchesGlobSegment(pattern, targetExample);
}

/**
 * 名前を示さない、ふつうの絞り込みの区切りか：`*`・`?`・2 文字以上の `[…]` だけのもの（`[0-9]*`・`*.*`）と、その後ろに文字だけの
 * 拡張子が付いたもの（`*.json`・`[a-z]*.test.json`）。`a*.json`・`.e*`・`*.p*`・`*json` は、名前を示すものとして扱う
 */
const ORDINARY_GLOB =
  /^(?:[*?]|\[[^\][]{2,}\])+(?:\.(?:[*?]|\[[^\][]{2,}\])+)*(?:\.[\p{L}\p{N}_-]+)*$/u;

/**
 * パターンの区切りに当たる target が、秘密らしいファイルを名指ししているか。ふつうの絞り込み（ORDINARY_GLOB）でも、当たる名前が
 * すべてパターンに当たるもの（`*.pem` のパターンに対する `*.pem`）は名指しとする
 */
function namesSecret(target: string, pattern: string): boolean {
  if (!ORDINARY_GLOB.test(target)) return true;
  return hasGlob(pattern) && matchesGlobSegment(pattern, exampleOf(target));
}

/**
 * パスがパターン 1 つに当たるか。scope が file ならパスそのものを読む（Read・cat など）、tree ならパスとその下を
 * 読む（Grep のディレクトリ）。tree では、パスが複数の区切りのパターンの途中（`.aws/credentials` に対する `~/.aws`）でも当たる。
 * 1 つの区切りのファイル名のパターン（`.env` など）は、名指ししたときだけ当てる。named なら、当たった区切りのどれかが
 * 秘密らしいファイルを名指ししているもの（namesSecret）だけを当てる
 */
function matchesSecretPattern(
  path: readonly string[],
  pattern: string,
  scope: "file" | "tree",
  named = false,
): boolean {
  const isDir = pattern.endsWith("/");
  const parts = secretSegments(pattern);
  if (parts.length === 0) return false;
  const runAt = (start: number, length: number): boolean => {
    const run = parts.slice(0, length);
    return (
      run.every((part, k) => secretSegmentMatches(path[start + k] as string, part)) &&
      (!named || run.some((part, k) => namesSecret(path[start + k] as string, part)))
    );
  };
  for (let start = 0; start + parts.length <= path.length; start++) {
    if (!runAt(start, parts.length)) continue;
    // ディレクトリのパターンはその中のどこでも、ファイルのパターンはパスの末尾だけ
    if (isDir || start + parts.length === path.length) return true;
  }
  if (scope === "tree") {
    for (let length = 1; length < parts.length; length++) {
      if (length <= path.length && runAt(path.length - length, length)) return true;
    }
  }
  return false;
}

/**
 * パスが秘密らしいファイルか。当たったパターンを返し、当たらなければ null。パスは絶対パスでも相対パスでもよく、
 * 区切り（`/`・`\`）・大文字小文字・`./`・`..` の違いは問わない。グロブ（`*`・`?`）を含むパスは、秘密らしいファイルに
 * 当たりうるなら当たったとし、許すもの（allow）では外さない。展開できない部分（UNKNOWN_PART）は当てない。
 * 波かっこは、パスもパターンも bash と同じに展開してから照らし（expandBraces）、展開したどれかが当たれば当たったとする。
 * 区切り（`,`・`..`）のない波かっこ（`{title}`）は文字のまま照らす
 */
export function matchSecretPath(
  secrets: SecretSettings,
  path: string,
  scope: "file" | "tree" = "file",
): string | null {
  const own = matchSecretPathInLayer(secrets, path, scope);
  if (own !== null) return own;
  for (const upper of secrets.upper ?? []) {
    const hit = matchSecretPathInLayer(upper, path, scope);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * matchSecretPath が当てたパスが、秘密らしいファイルを名指ししているか（`.env*`・`*.pem`・`.docker/*.json`・ワイルドカードの
 * ないもの）。false なら、`*.json`・`[0-9]*` のような、当たりうるだけのふつうの絞り込みで、実際のファイルで確かめる
 * （secret-files.ts。docs/decisions.md「#485」）
 */
export function namesSecretPath(
  secrets: SecretSettings,
  path: string,
  scope: "file" | "tree" = "file",
): boolean {
  return [secrets, ...(secrets.upper ?? [])].some(
    (layer) => matchSecretPathInLayer(layer, path, scope, true) !== null,
  );
}

/** 1 つの層の判定（matchSecretPath。named なら namesSecretPath）。upper は見ない */
function matchSecretPathInLayer(
  secrets: SecretSettings,
  path: string,
  scope: "file" | "tree",
  named = false,
): string | null {
  const matches = (
    segments: readonly string[],
    pattern: string,
    scope: "file" | "tree",
    named = false,
  ) => expandBraces(pattern).some((form) => matchesSecretPattern(segments, form, scope, named));
  // 展開した語のどれか 1 つでも、秘密らしいファイルに当たり許すものに当たらなければ、それを読む
  for (const form of expandBraces(path)) {
    const segments = secretSegments(form);
    if (segments.length === 0) continue;
    const hit = secrets.paths.find((pattern) => matches(segments, pattern, scope, named));
    if (hit === undefined) continue;
    const literal = segments.every(
      (segment) => !hasGlob(segment) && !segment.includes(UNKNOWN_PART),
    );
    if (literal && secrets.allow.some((pattern) => matches(segments, pattern, "file"))) continue;
    return hit;
  }
  return null;
}

/**
 * 調査キットのファイルの情報源（設定の investigation.sources の file）のうち、path が名指しするもの
 * （decisions.md「M6 #202」）。元のファイルには伏せる前の個人情報と秘密があるので、作業役と評価役には読ませず、
 * 伏せた写し（実行記録の investigation/）だけを読ませる。当たれば `investigation.sources の <id>（<file>）` を、
 * 当たらなければ null を返す。相対パスは projectRoot（worktree の中のプロジェクトのディレクトリ）から解決し、
 * 情報源のパスは実体（リンク・短い名前）の形でも照らす。大文字小文字・区切り・`..` の違いは問わない。
 * グロブは当たりうるなら当たったとする（`*` だけの区切りは名指ししていないので当てない）。ディレクトリ全体の
 * 読み取り（Grep のディレクトリなど）は名指ししていないので当てない（秘密らしいファイルと同じ）
 */
export function matchInvestigationFile(
  config: Pick<OkloomConfig, "investigation">,
  path: string,
  projectRoot: string,
): string | null {
  const settings = config.investigation;
  if (settings === null) return null;
  const files = settings.sources.flatMap((source) =>
    source.kind === "file" ? [{ id: source.id, file: source.file }] : [],
  );
  if (files.length === 0) return null;
  const absolute = (p: string): string =>
    isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) ? p : resolve(projectRoot, p);
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const targets = expandBraces(path).map((form) => secretSegments(absolute(form)));
  for (const { id, file } of files) {
    const source = absolute(file);
    for (const form of new Set([source, real(source)])) {
      const parts = secretSegments(form);
      const hit = targets.some(
        (target) =>
          target.length === parts.length &&
          target.every((segment, k) => secretSegmentMatches(segment, parts[k] as string)),
      );
      if (hit) return `investigation.sources の ${id}（${file}）`;
    }
  }
  return null;
}

/** セキュリティ事案の記録に当たったときに返す説明（hook の記録の `secrets` の pattern） */
export const SECURITY_RECORDS_PATTERN = "okloom/security";

/**
 * パス（絶対パス）が、セキュリティ事案の記録（`<git の共通ディレクトリ>/okloom/security/`。手順の下書き・修正の記録・証拠の
 * 写し。docs/decisions.md「M6 #219」「#440」）か、その下に当たるか。公開していない事案の中身なので、作業役・評価役・下書きの
 * claude には読ませない。own（修正と下書きの実行）を渡せば、その実行の置き場所の中だけは当てない（アドバイザリーの写しは当てる）。
 * `okloom` のディレクトリそのものと、scope が tree（Grep のディレクトリ）なら共通ディレクトリそのものも当てる（その下の記録を
 * 読みうるため）。大文字小文字・区切り・`..` の違いは問わず、共通ディレクトリは実体の形でも照らす。当たれば
 * SECURITY_RECORDS_PATTERN、当たらなければ null
 */
export function matchSecurityRecords(
  path: string,
  commonDir: string,
  scope: "file" | "tree",
  own: { readonly securityId: string; readonly runId: string } | null = null,
): string | null {
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  const targets = expandBraces(path).map(secretSegments);
  for (const base of new Set([commonDir, real(commonDir)])) {
    const prefix = [...secretSegments(base), "okloom", "security"];
    const n = prefix.length;
    for (const target of targets) {
      if (target.length < (scope === "tree" ? n - 2 : n - 1)) continue;
      const inside = prefix
        .slice(0, target.length)
        .every(
          (part, k) =>
            secretSegmentMatches(target[k] as string, part) ||
            (k === n - 1 && /^[*?]+$/.test(target[k] as string)),
        );
      if (!inside) continue;
      const isOwn =
        own !== null &&
        target[n] === own.securityId.toLowerCase() &&
        target[n + 1] === own.runId.toLowerCase() &&
        // ワイルドカードで指した写しと、写しの入ったディレクトリの全体の検索にも当てる
        (target[n + 2] === undefined
          ? scope === "file"
          : !/^[*?]+$/.test(target[n + 2] as string) &&
            !secretSegmentMatches(target[n + 2] as string, "advisory.json"));
      if (!isOwn) return SECURITY_RECORDS_PATTERN;
    }
  }
  return null;
}

/**
 * シェルのコマンドの 1 つの引数から、パスとして読みうる部分を取り出す。引数そのもの、`--opt=値` の値、
 * `-Path:値` や `HEAD:path`・`:path`（git show）の `:` の後、`@<ファイル>`・`=@<ファイル>`・`=<<ファイル>`（curl の -d・-F など。
 * https://curl.se/docs/manpage.html ）の後。pathspec の除く指定（`:!path`・`:(exclude)path`）は読むものではないので取らない
 */
export function secretPathCandidates(arg: string): string[] {
  const candidates = [arg];
  const eq = arg.indexOf("=");
  if (eq !== -1) candidates.push(arg.slice(eq + 1));
  const colon = arg.lastIndexOf(":");
  const afterColon = arg.slice(colon + 1);
  // 2 文字目の `:` は、後ろが区切りならドライブ
  if (
    colon > 1 ||
    (colon === 0 ? !/^[!^(]/.test(afterColon) : colon === 1 && !/^[\\/]/.test(afterColon))
  )
    candidates.push(afterColon);
  // 1 文字のオプションにくっつけた値（`-T<ファイル>`・`-sT<ファイル>`）
  if (/^-[A-Za-z]./.test(arg)) candidates.push(arg.slice(2), arg.replace(/^-[A-Za-z]+/, ""));
  // 1 つのオプションに、ファイルを `,` で並べられる
  const sent = /^(?:-[A-Za-z]|(?:-{0,2}[\w.[\]-]+)?=|[\w.[\]-]+(?=@))?[@<](.+)/s.exec(arg)?.[1];
  if (sent !== undefined)
    candidates.push(...sent.split(/[;,]/).map((part) => part.replace(/^[@<]?"?|"$/g, "")));
  return candidates.filter((candidate) => candidate !== "");
}

/** コマンドが中身を読まないものか（SECRET_SAFE_COMMANDS・SECRET_SAFE_GIT_SUBCOMMANDS） */
export function isSecretSafeCommand(name: string, subcommand: string | undefined): boolean {
  if (name === "git")
    return subcommand !== undefined && SECRET_SAFE_GIT_SUBCOMMANDS.has(subcommand);
  return SECRET_SAFE_COMMANDS.has(name);
}

// ---------------------------------------------------------------------------
// 差分テスト（okloom baseline）の報告（docs/decisions.md「M3 #103」）

/**
 * 検証ゲートと Stop hook が check のコマンドに渡す環境変数。`okloom baseline` は、これがあれば
 * 入力ごとの結果（BaselineReport）をこのパスに JSON で書く。
 */
export const BASELINE_REPORT_ENV = "OKLOOM_BASELINE_REPORT";

/** 入力 1 つの結果。same：記録と同じ、changed：記録と違う、unrecorded：記録がない、not_run：動かせなかった */
export const BASELINE_CASE_STATUSES = ["same", "changed", "unrecorded", "not_run"] as const;
export type BaselineCaseStatus = (typeof BASELINE_CASE_STATUSES)[number];

/** 記録と違った入力 1 つ */
export type BaselineChange = {
  readonly id: string;
  /** なぜこの入力を記録したか */
  readonly reason: string;
  /** 記録といまの出力の違い（人が読む文） */
  readonly diffs: readonly string[];
};

/** 設定の check のコマンドが、差分テスト（`okloom baseline`。`npx` 付きと --project・--timeout を含む）そのものか */
export function isBaselineCommand(command: string): boolean {
  return /^\s*(?:npx\s+(?:--yes\s+|-y\s+)?)?okloom\s+baseline(?:\s+--(?:project|timeout)(?:\s+|=)\S+)*\s*$/.test(
    command,
  );
}

/**
 * ランナーが作業役に渡す、作業役ごと止める時刻（エポックからのミリ秒）。Stop hook は、その前に check を切り上げて記録を残す
 * （docs/decisions.md「#410」）
 */
export const WORKER_DEADLINE_ENV = "OKLOOM_WORKER_DEADLINE";

/**
 * Windows で、コマンドを 2 つ目のシェルに渡す環境変数（leftover-processes.ts。docs/decisions.md「#441」）。コマンドの中で
 * 起動した Okloom や hook は読まず、次のコマンドにも渡さない
 */
export const GATED_COMMAND_ENV = "OKLOOM_SHELL_COMMAND";

/**
 * プロジェクトのコマンド（setup・check・E2E など）に見せない、ランナーの内部の環境変数（docs/decisions.md「#337」）。
 * hook が作業役・評価役を見分ける OKLOOM_ の変数、差分テストの報告の置き場所、Claude Code が作業役と hook に渡す
 * プロジェクトのディレクトリ、テストの品質の段の道具の差し替え（OKLOOM_COMPLEXITY_COMMAND・OKLOOM_MUTATION_COMMAND。#347）。プロジェクトのテストが
 * Okloom を動かす（Okloom 自身など）とき、受け継いだこれらで振る舞いが変わらないようにする
 */
export const RUNNER_ENV_NAMES: readonly string[] = [
  "OKLOOM_RUN_ID",
  "OKLOOM_BASE_COMMIT",
  "OKLOOM_PROJECT_DIR",
  "OKLOOM_EVAL_ID",
  "OKLOOM_EVALUATOR_RUN_ID",
  "OKLOOM_SECURITY_ID",
  POC_ENV,
  SCAFFOLD_ENV,
  FIRST_E2E_ENV,
  WORKER_DEADLINE_ENV,
  HOOK_RECORDS_ENV,
  BASELINE_REPORT_ENV,
  GATED_COMMAND_ENV,
  "CLAUDE_PROJECT_DIR",
  "OKLOOM_COMPLEXITY_COMMAND",
  "OKLOOM_MUTATION_COMMAND",
];

/**
 * 読み取り専用のトークンの別名（OKLOOM_READ_。cloud-env.ts）から写して渡した環境変数の名前（`,` 区切り）。値は入れない。
 * 封じた環境に一緒に入れ、中で動く Okloom（`okloom baseline` など）がもう一度封じても残すことと、出力から値を伏せることに
 * 使う（docs/decisions.md「#418」）
 */
export const READ_TOKENS_ENV = "OKLOOM_PASSED_READ_TOKENS";

/** 別名から写して渡した環境変数の名前 */
export function passedReadTokens(env: Readonly<Record<string, string | undefined>>): string[] {
  return (env[READ_TOKENS_ENV] ?? "").split(",").filter((name) => name !== "");
}

/**
 * LLM の鍵の別名（OKLOOM_TEST_。llm-keys.ts）から値を渡した環境変数の名前（`,` 区切り）。値は入れない。使い方は
 * READ_TOKENS_ENV と同じ（docs/decisions.md「#460」）
 */
export const TEST_KEYS_ENV = "OKLOOM_PASSED_TEST_KEYS";

/** LLM の鍵の別名から値を渡した環境変数の名前 */
export function passedTestKeys(env: Readonly<Record<string, string | undefined>>): string[] {
  return (env[TEST_KEYS_ENV] ?? "").split(",").filter((name) => name !== "");
}

/** これより短い値は伏せない（短い値は普通の文字列と見分けられず、ほかの文字列まで消してしまう） */
export const MIN_SECRET_LENGTH = 8;
/** base64 の形は、これより短ければ照らさない（ほかの文字列に偶然当たる） */
const MIN_ENCODED_LENGTH = 12;

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 値が base64 の列の中のどの位置から始まっても現れる部分（前後の文字に左右されない所だけ） */
function base64Forms(value: string): string[] {
  const bytes = Buffer.from(value, "utf8");
  const forms = [0, 1, 2].map((offset) => {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const start = Math.ceil((offset * 8) / 6);
    return encoded.slice(start, Math.floor(((offset + bytes.length) * 8) / 6));
  });
  return forms
    .flatMap((form) => [form, form.replaceAll("+", "-").replaceAll("/", "_")])
    .filter((form) => form.length >= MIN_ENCODED_LENGTH);
}

/** 値の書き方の違い。改行のある値は、行ごとにも照らす（出力は行ごとに伏せる） */
export function secretValueForms(value: string): string[] {
  const lines = value
    .split(/\r?\n/)
    .filter((line) => line.length >= MIN_SECRET_LENGTH && !line.startsWith("-----"));
  const plain = value.includes("\n") ? [value, ...lines] : [value];
  const url = (text: string): string => {
    try {
      return encodeURIComponent(text);
    } catch {
      // 対にならないサロゲートは符号化できない
      return text;
    }
  };
  return [
    ...new Set([
      ...plain.flatMap((text) => [text, url(text), JSON.stringify(text).slice(1, -1)]),
      ...base64Forms(value),
    ]),
  ];
}

/** 秘密の値のどれか（長いものを先に）に当たる正規表現と、値の形から名前を引く表。値がなければ null */
export function secretValuePattern(
  values: readonly (readonly [name: string, value: string])[],
): { readonly pattern: RegExp; readonly names: ReadonlyMap<string, string> } | null {
  const names = new Map<string, string>();
  for (const [name, value] of values)
    for (const form of secretValueForms(value)) if (!names.has(form)) names.set(form, name);
  if (names.size === 0) return null;
  const forms = [...names.keys()].sort((a, b) => b.length - a.length);
  return { pattern: new RegExp(forms.map(escapeRegExp).join("|"), "g"), names };
}

/**
 * 別名（読み取り専用のトークンと LLM の鍵）から渡した値を、符号化した形も含めて伏せる。渡していなければ null。コマンドの
 * 出力をログや記録に書く前に当てる
 */
export function readTokenRedactor(
  env: Readonly<Record<string, string | undefined>>,
): ((text: string) => string) | null {
  const found = secretValuePattern(
    [...passedReadTokens(env), ...passedTestKeys(env)]
      .map((name) => [name, env[name] ?? ""] as const)
      .filter(([, value]) => value.length >= 4),
  );
  if (found === null) return null;
  return (text) =>
    text.replace(found.pattern, (value) => `[REDACTED:${found.names.get(value) ?? "env"}]`);
}

/** env から RUNNER_ENV_NAMES の変数を除いた写し */
export function withoutRunnerEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const copy = withoutSearchMark(env);
  for (const name of RUNNER_ENV_NAMES) delete copy[name];
  return copy;
}

/**
 * プロジェクトのコマンド 1 つに渡す環境。ランナーの内部の変数を除き、差分テストのコマンド（isBaselineCommand）に
 * だけ、報告を書く置き場所（baselineReport）を BASELINE_REPORT_ENV で渡す
 */
export function projectCommandEnv(
  env: Readonly<Record<string, string | undefined>>,
  command: string,
  baselineReport: string | null = null,
): Record<string, string | undefined> {
  const copy = withoutRunnerEnv(env);
  if (baselineReport !== null && isBaselineCommand(command)) {
    copy[BASELINE_REPORT_ENV] = baselineReport;
  }
  return copy;
}

/**
 * `okloom baseline` が書いた報告から、記録と違った入力を取り出す。違いが「動かせたが出力が違う」だけ
 * （changed が 1 つ以上で、unrecorded・not_run がない）のときだけ返し、それ以外（形が違う・違いがない・
 * 動かせない入力がある）は null。
 */
export function baselineReportChanges(value: unknown): BaselineChange[] | null {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.cases)) return null;
  const changes: BaselineChange[] = [];
  for (const item of value.cases) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.reason !== "string") {
      return null;
    }
    if (!Array.isArray(item.diffs) || !item.diffs.every((d) => typeof d === "string")) return null;
    if (item.status === "same") continue;
    if (item.status !== "changed") return null;
    changes.push({ id: item.id, reason: item.reason, diffs: item.diffs as string[] });
  }
  return changes.length === 0 ? null : changes;
}
