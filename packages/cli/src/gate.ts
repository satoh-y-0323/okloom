/**
 * 検証ゲートの ①型・lint・テスト（check）と ②E2E と証拠。
 *
 * 作業役が終わった worktree で、ベースのコミットから読んだ設定（.okloom/config.json）のコマンドを
 * ランナーが自分で動かして判定する。作業役の自己申告は使わない。段は次の順で、最初に落ちた段で止める。
 *
 * 1. config：設定をベースのコミットから読む（E2E のコマンドや証拠の置き場所がない設定もここで落ちる）
 * 2. worktree：コミットされていない変更がない（判定したものと PR に載るものを同じにする）。
 *    証拠の置き場所（e2e.evidence）の中の git の管理外のファイルは数えず、この段を通ったらすぐ消す
 *    （E2E のコマンドが毎回作る出力で、.gitignore にあるかはプロジェクトによる。decisions.md「M3 #105」）
 * 3. protected：ベースから保護されたパス（設定の protectedPaths と常に保護するパス、リポジトリのルートの REPO_PROTECTED_PATHS）を変えていない
 * 4. setup → 5. check → 6. e2e：設定のコマンドを、プロジェクトのディレクトリで shell を通して順に動かす
 * 7. evidence：E2E が作った証拠を集め、1 つもなければ不合格。HAR（`.har`）は中身を読み、応答の記録の形なら種類を http にして
 *    リクエストの数と状態コードの内訳を残す（http-evidence.ts。M7 #232）
 *
 * E2E のコマンドが落ちたら（enforce のときだけ）、同じコミットで E2E の段だけを 1 回やり直す。通れば環境の揺らぎ
 * （ブラウザがスクリーンショットを撮れないなど）とみなして合格にし、落ちたら不合格にする。出力の形では見分けない。
 * 落ちた回のコマンドとログ（`logs/e2e-<n>.log`）は結果の e2eRetry に残し、PR の本文にも出す（decisions.md「M4 #149」）。
 *
 * check の差分テスト（`okloom baseline`）が、記録と違う入力があるだけで落ちたときは、呼ぶ側が
 * baselineChanges: "allow" を渡していれば不合格にせず、違った入力を結果の baselineChanges に残して進む。
 * 違いが Issue の求めるものかは評価役が判定し、記録し直すのはランナー（decisions.md「M3 #103」）。
 * ランナーが記録し直した記録（recordedBaseline）は、中身が同じなら保護されたパスの変更に数えない。
 *
 * 設定の e2e.tests（E2E のテストの置き場所）の中の変更は、呼ぶ側が e2eTestChanges: "allow" を渡していれば
 * 保護されたパスの変更に数えず、追加・書き換え・削除を見分けて結果の e2eTestChanges に残す。Issue の求める変化かは
 * 評価役がファイルごとに判定する。評価役が判定した中身（judgedE2eTests）と同じものは、渡さなくても数えない
 * （decisions.md「M4 #88」）。
 *
 * 呼ぶ側が reproduction: true を渡したら（障害の Issue）、7 の後に 8. reproduce（再現テスト）を動かす。作業役の差分の
 * うちテストの置き場所（設定の e2e.tests と tests）の中で足した・書き換えたファイルを再現テストとし、ベースのコミットの
 * 一時的な worktree に再現テストだけを載せて setup → check → e2e を動かし、どれかが落ちることを確かめる。作業役の
 * コミットで通ることは 5〜7 が確かめる。再現テストがない・ベースでも通る・修正後も落ちる（check か e2e が observe で
 * 落ちた）ときは不合格。ベースで落ちた出力が報告の現象か（関係のない失敗でないか）は評価役が判定する。結果は
 * reproduction に残す（decisions.md「M6 #200」）。
 *
 * check（5）と e2e（6・7）は、設定の modes で off・observe・enforce を選べる（decisions.md「M2 #59」）。
 * off は動かさない（両方 off なら setup も動かさない）。observe は動かすが、落ちても不合格にせず、
 * 止めていたはずの理由を結果の observed に残して次の段に進む。1〜4 は常に enforce。
 *
 * コマンドの出力は UTF-8 として読み、UTF-8 として読めない行を OS とロケールの既定の文字コードで読み直す
 * （Windows は ANSI コードページ、Linux・macOS はロケールの環境変数から決める。output-encoding.ts）。
 * 結果・コマンドの出力・証拠は、呼ぶ側が渡した出力先のディレクトリ（実行記録の置き場所）に書く。
 * 使い方の誤り（出力先が空でないなど）は例外を投げ、それ以外の失敗は例外ではなく結果で返す。
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { BaselineFormatting } from "./baseline-format.ts";
import { type Bounds, boundChild, boundNote } from "./bounded-child.ts";
import { withheldTokensNote, withoutCloudCredentials } from "./cloud-env.ts";
import {
  assertHeadAt,
  type ContentMarks,
  captureSetupState,
  cleanState,
  commitIdsOf,
  judgedNameStatus,
  judgedNumstat,
  type RewrittenContent,
  refreshIdents,
  returnToSetup,
  type SetupState,
  setupChangesOf,
  verifyCommits,
} from "./commit-view.ts";
import {
  type BaselineChange,
  baselineReportChanges,
  CONFIG_FILE,
  commandTimeoutText,
  configPathInRepo,
  isBaselineCommand,
  isE2eTestPath,
  isEvidencePath,
  isProtectedPath,
  isTestPath,
  type MobilePlatform,
  type Mode,
  matchesAnyProtectedPattern,
  type OkloomConfig,
  outerStackFiles,
  projectCommandEnv,
  REPO_PROTECTED_PATHS,
  readConfigAtRef,
} from "./config.ts";
import { listEvidenceFiles, type SkippedEvidence } from "./evidence-files.ts";
import { GitObjectError } from "./git.ts";
import {
  formatHttpSummary,
  HAR_EXTENSION,
  type HttpSummary,
  summarizeHar,
} from "./http-evidence.ts";
import { type CommandTie, guardCommand, spawnShell } from "./leftover-processes.ts";
import {
  allPlatformCommands,
  PLATFORM_LABELS,
  platformAvailability,
  platformCommands,
  testsOnlyOnUnverified,
  type UnverifiedPlatform,
} from "./mobile-platforms.ts";
import { createOutputDecoder, systemFallbackEncoding } from "./output-encoding.ts";
import { productionCommandsIn } from "./production-commands.ts";
import { isLink, staysInside } from "./real-path.ts";
import { createOutputRedactor, StreamRedactor } from "./redact.ts";
import {
  type BaseRewrites,
  codePath,
  combineRewrites,
  listRewrites,
  pathsOf,
  REWRITE_STAGE_LABELS,
  type StageRewrites,
  splitSubmodules,
  stageRewrites,
  unexplainedRewrites,
} from "./rewrites.ts";
import {
  closeLog,
  LogWriteError,
  makeDirInside,
  openLog,
  UnsafePathError,
  writeInside,
  writeJsonRecord,
} from "./safe-write.ts";
import type { CommandWrapper, SandboxFailureNote, SandboxSession } from "./sandbox.ts";
import { type SandboxClue, sharedClues } from "./sandbox-signs.ts";
import { insideSubmodules } from "./submodules.ts";
import {
  assertWorktreeUnchanged,
  checkedCwd,
  guardWorktree,
  needsBaseSetup,
  runGit,
  WorktreeChangedError,
  withSetupTurn,
  worktreeContentStatus,
} from "./worktree-guard.ts";
import { discardScratchWorktree, pruneWorktrees } from "./worktree-removal.ts";

/** コマンドを動かす段 */
export type CommandStage = "setup" | "check" | "e2e";

export type GateStage =
  | "config"
  | "worktree"
  | "protected"
  | CommandStage
  | "evidence"
  | "reproduce";

export type GateFailureKind =
  /** 設定をベースのコミットから読めない、または不正（E2E のコマンドや証拠の置き場所がない場合を含む） */
  | "config_invalid"
  /** worktree にコミットされていない変更がある */
  | "uncommitted_changes"
  /** 保護されたパスが、ベースのコミットから変わっている */
  | "protected_path_changed"
  /** コマンドが 0 以外で終わった、または起動できなかった */
  | "command_failed"
  /** 実行の間に進んだベースの、ベースのコミットだけの worktree での setup が通らなかった（環境の失敗。#446） */
  | "base_setup_failed"
  /** コマンドが時間の上限を超えた */
  | "timeout"
  /** E2E は通ったが、証拠が 1 つもない */
  | "evidence_missing"
  /** git の操作に失敗した */
  | "git_error"
  /** 設定の setup・check・e2e のコマンドに、本番に触れるコマンド（デプロイなど）がある（M7 #233） */
  | "production_command"
  /** サンドボックスの中では動かないと分かっているもので、コマンドが落ちた（#407） */
  | "sandbox_unsupported"
  /** 障害の Issue で、テストの置き場所の中で足した・書き換えたファイル（再現テスト）がない */
  | "reproduction_missing"
  /** 再現テストを載せたベースのコミットで、check と e2e がすべて通った（障害を再現していない） */
  | "reproduction_passed_at_base"
  /** 作業役のコミットで、check か e2e が落ちた（observe で止めなかったもの。修正後も落ちる） */
  | "reproduction_failing_after_fix"
  /** ベースのコミットの setup が落ちた（再現テストを動かす前の環境の失敗） */
  | "reproduction_setup_failed"
  /**
   * 再現テストがベースのコミットで落ちるかを確かめられない（見張りが途中で終わった（#441）か、この機械で動かせない OS の E2E に
   * だけある（#469））
   */
  | "reproduction_unverified";

/**
 * 作業役には直せない検証ゲートの不合格。設定はベースのコミットから読むので作業役には直せず、
 * git の失敗は環境のせい。どちらも直させずに人に回す
 */
export const GATE_UNFIXABLE: ReadonlySet<GateFailureKind> = new Set([
  "config_invalid",
  "production_command",
  "git_error",
  "base_setup_failed",
  "reproduction_setup_failed",
  "reproduction_unverified",
  "sandbox_unsupported",
]);

/** 検証ゲートの要約が、通ったか落ちたかの判定か。環境や設定のせいで動かせなかったものは、変更が落ちたとは書かない（#446） */
export const isJudged = (gate: { readonly kind: string | null } | null): boolean =>
  gate !== null && !(GATE_UNFIXABLE as ReadonlySet<string | null>).has(gate.kind);

export type GateOptions = {
  /** 作業役の worktree（git の作業ディレクトリ）のパス */
  readonly worktreeDir: string;
  /** 作業を始めたときに確定した、ベースのコミット ID。設定はここから読む */
  readonly baseRef: string;
  /**
   * 判定するコミットの ID。worktree の HEAD がこのコミットでなければ WorktreeChangedError。省略時は、始めの HEAD のコミットに
   * 決める。段が終わるごとに、worktree がこのコミットのままかを確かめる（docs/decisions.md「#446」）
   */
  readonly headCommit?: string;
  /**
   * setup の段の後に、setup が変えたファイルの状態を受け取る。合格した後の worktree はこの状態なので、呼ぶ側は、後の段の
   * コマンドの後は returnToSetup で、評価役と push の前は returnToJudged で戻す（同「#446」）
   */
  readonly onSetupState?: (state: SetupState) => void;
  /**
   * 実行の間に進んだベースを取り込んだ後の判定か。setup が clone の git の設定か hook を書くプロジェクトでは、ベースの
   * コミットだけの一時的な worktree で先に setup を動かし、設定を控え直す（同「#446」）
   */
  readonly baseMoved?: boolean;
  /** リポジトリのルートから見たプロジェクトのディレクトリ（`/` 区切り）。ルートなら `.` */
  readonly projectDir: string;
  /**
   * 結果と証拠を書く出力先。worktree の外の、存在しないか空のディレクトリ。実行記録の置き場所
   * （git の共通ディレクトリの下の `okloom/runs/<実行 ID>/`。records.ts）の下に試行ごとに作る（例：`gate-1/`）
   */
  readonly outDir: string;
  /** 1 つのコマンドの時間の上限（ミリ秒）。段ごとに指定する。省略時は設定の commandTimeoutSeconds */
  readonly timeoutMs?: { readonly setup?: number; readonly check?: number; readonly e2e?: number };
  /** コマンドに渡す環境変数。省略時は process.env */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * コマンドの出力のうち、UTF-8 として読めない行を読み直す文字コード（WHATWG Encoding の名前。
   * 例：`shift_jis`）。null なら読み直さない。省略時は Windows では ANSI コードページ
   * （日本語の Windows なら `shift_jis`）、Linux・macOS ではロケールの文字コード（UTF-8 なら null。output-encoding.ts）
   */
  readonly outputEncoding?: string | null;
  /**
   * check の差分テスト（`okloom baseline`）が、記録と違う入力があるだけで落ちたときの扱い。
   * allow なら不合格にせず、違った入力を baselineChanges に残して次のコマンドに進む。省略時は fail（不合格）。
   * 違いを判定する評価役が enforce のときだけ allow にする（decisions.md「M3 #103」）
   */
  readonly baselineChanges?: "allow" | "fail";
  /**
   * ランナーが記録し直してコミットした記録。path（リポジトリのルートから）がベースから変わっていても、
   * HEAD のその blob が同じなら保護されたパスの変更に数えない（decisions.md「M3 #103」）
   */
  readonly recordedBaseline?: RecordedBaseline | null;
  /**
   * 設定の e2e.tests の中の、ベースからの変更の扱い。allow なら保護されたパスの変更に数えず、結果の
   * e2eTestChanges に残す。省略時は fail（これまでどおり保護されたパスなら不合格）。変更を判定する評価役が
   * enforce のときだけ allow にする（decisions.md「M4 #88」）
   */
  readonly e2eTestChanges?: "allow" | "fail";
  /**
   * 評価役が Issue の求める変化と判定した E2E のテストの変更。HEAD の中身が同じなら（消したものは HEAD にもない
   * なら）、e2eTestChanges が fail でも保護されたパスの変更に数えない（記録し直した後と、自動マージで最新の
   * ベースを取り込んだ後の ①②）
   */
  readonly judgedE2eTests?: readonly JudgedE2eTest[];
  /**
   * ② E2E の段（やり直しと証拠を集めるところまで）の順番を取る関数（decisions.md「M5 #168」）。1 回の okloom run
   * の中で同時に動く検証ゲートの E2E を 1 つずつ動かし、ポートなどの取り合いで落ちないようにする。省略時は
   * 順番を取らない
   */
  readonly e2eTurn?: E2eTurn | undefined;
  /**
   * 障害の Issue なら true。8. 再現テストの段を動かす（decisions.md「M6 #200」）。省略時は動かさない
   * （自動マージの前に最新のベースを取り込んだ後の ①② でも動かさない）
   */
  readonly reproduction?: boolean;
  /**
   * ランナーが組んだ設定（PoC の試作。poc.ts。decisions.md「#344」）。渡せば 1. でベースのコミットから読まずにこれを使う。
   * 作業役は書き換えられないので、ベースから読むのと同じく、変更が自分を判定するチェックを変えられない。省略時はベースから読む
   */
  readonly config?: OkloomConfig;
  /**
   * setup・check・e2e のコマンドを包むサンドボックス（sandbox.ts。docs/decisions.md「#348」）。null なら包まない。
   * 渡し忘れを型で見つけるため、省略できない（docs/decisions.md「#372」）
   */
  readonly sandbox: SandboxSession | null;
  /**
   * E2E がやり直しでも落ち、サンドボックスの中で動かないためかもしれない手がかり（sandbox-signs.ts）があるとき、ベースの
   * コミットの E2E を同じサンドボックスの中で動かして比べる（docs/decisions.md「#420」）。省略時は比べず、手がかりだけを
   * 理由に添える
   */
  readonly sandboxProbe?: SandboxProbe | undefined;
  /**
   * 段の書き換えと比べる、ベースのコミットの結果（rewrites.ts。docs/decisions.md「#446」）。渡せば、E2E が差分に含まれない
   * ファイルを書き換えたときに、ベースのコミットの E2E も動かして確かめる。baseMoved なら known は取り込む前のベースの結果で、
   * それで説明できない書き換えがあるときに、いまのベースの setup・check・E2E を動かす。remainingMs は、確かめ始めるときに
   * 1 回だけ呼び、使ってよい時間を返す（後の評価役などの分を除いたもの）。使い切ったら、確かめられなかったとする。
   * 省略時は確かめない
   */
  readonly baseRewrites?:
    | { readonly known: BaseRewrites | null; readonly remainingMs: () => number }
    | undefined;
  /** 上限の値と確かめ方の差し替え（テスト用。bounded-child.ts） */
  readonly limits?: ExecuteOptions["limits"];
};

/** ベースのコミットの E2E を、サンドボックスの中で動かした結果。1 回の実行で 1 度だけ動かして覚える */
export type SandboxProbeRecord = {
  readonly baseCommit: string;
  /**
   * same：作業役のコミットと同じ手がかりで落ちた。different：落ちたが手がかりが違う。passed：通った。
   * not_run：動かせなかった（reason に理由）
   */
  readonly outcome: "same" | "different" | "passed" | "not_run";
  /** 作業役のコミットの E2E の手がかり */
  readonly clues: readonly SandboxClue[];
  /** ベースのコミットの E2E の手がかり */
  readonly baseClues: readonly SandboxClue[];
  /** かかった時間。Issue の時間の上限に入る */
  readonly durationMs: number;
  /** 動かしたコマンド。ログは検証ゲートの出力先からの相対パス */
  readonly commands: readonly {
    readonly stage: "setup" | "e2e";
    readonly command: string;
    readonly exitCode: number | null;
    readonly timedOut: boolean;
    readonly logFile: string;
  }[];
  readonly reason: string | null;
};

/** 1 回の実行の、ベースとの比べの置き場所 */
export type SandboxProbe = {
  /** 動かした結果。まだなら null */
  record: SandboxProbeRecord | null;
  /** Issue の時間の上限の残り（ミリ秒） */
  remainingMs(): number;
};

/** 再現テスト 1 つ（作業役の差分で、テストの置き場所の中で足した・書き換えたファイル） */
export type ReproductionTest = {
  /** リポジトリのルートからのパス（`/` 区切り） */
  readonly path: string;
  readonly status: "added" | "modified";
};

/** 再現テストの結果（decisions.md「M6 #200」） */
export type Reproduction = {
  readonly tests: readonly ReproductionTest[];
  /** ベースのコミットに再現テストを載せて動かしたコマンド。ログは出力先の `logs/reproduce-*.log` */
  readonly baseCommands: readonly CommandRun[];
  /** ベースで最初に落ちたコマンド。落ちなければ null */
  readonly baseFailure: CommandRun | null;
  /** 作業役のコミットで、ベースで落ちたのと同じコマンドが通った記録（ゲートの commands の中のもの）。なければ null */
  readonly afterFix: CommandRun | null;
  /** ベースで落ち、作業役のコミットで通ったことを確かめたか */
  readonly confirmed: boolean;
};

/** E2E の順番を取る。順番が来たら、順番を放す関数を返す */
export type E2eTurn = () => Promise<() => void>;

/**
 * 来た順に 1 つずつ順番を渡す E2eTurn を作る（同じプロセスの中だけで効く）。放す関数は何度呼んでもよい
 */
export function createE2eTurn(): E2eTurn {
  let tail: Promise<void> = Promise.resolve();
  return async () => {
    let open: () => void = () => {};
    const done = new Promise<void>((resolve) => {
      open = resolve;
    });
    const previous = tail;
    tail = previous.then(() => done);
    await previous;
    return open;
  };
}

/** 順番を limitMs まで待つ。来なければ null を返し、後で来た順番はすぐ次に渡す */
async function turnWithin(turn: E2eTurn, limitMs: number): Promise<(() => void) | null> {
  const taken = turn();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.min(Math.max(0, limitMs), 2 ** 31 - 1));
  });
  const release = await Promise.race([taken, late]);
  clearTimeout(timer);
  if (release === null) void taken.then((open) => open());
  return release;
}

/** E2E のテストのファイル 1 つの、ベースからの変更 */
export type E2eTestChange = {
  /** リポジトリのルートからのパス（`/` 区切り） */
  readonly path: string;
  /** added：足した。modified：書き換えた。deleted：消した */
  readonly status: "added" | "modified" | "deleted";
  /**
   * 足した行と消した行の数（`git diff --numstat`）。バイナリなら null。ファイルの種類だけでは、書き換えが
   * テストを足しただけか、期待値を変えたかが見えないので、ランナーが差分から数えた事実として評価役に渡す（M4 #136）
   */
  readonly insertions: number | null;
  readonly deletions: number | null;
};

/** 評価役が Issue の求める変化と判定した、E2E のテストのファイル 1 つの中身 */
export type JudgedE2eTest = {
  /** リポジトリのルートからのパス（`/` 区切り） */
  readonly path: string;
  /** 判定したコミットの git の blob の ID。消したファイルなら null */
  readonly blob: string | null;
};

/** ランナーが記録し直した現在の動作の記録 */
export type RecordedBaseline = {
  /** リポジトリのルートからのパス（`/` 区切り） */
  readonly path: string;
  /** git の blob の ID */
  readonly blob: string;
};

/** Okloom が記録し直した現在の動作の記録（decisions.md「M3 #103」） */
export type BaselineUpdate = {
  /** 記録し直したコミット */
  readonly commit: string;
  /** 記録し直したファイル。git の blob で中身を指す */
  readonly recorded: RecordedBaseline;
  /** 記録し直した入力（①② で記録と違ったもの） */
  readonly changes: readonly BaselineChange[];
  /** プロジェクトの整形のコマンドで整えた結果（M3 #111） */
  readonly formatting: BaselineFormatting;
};

/** 出力先に書く判定結果のファイル名 */
export const GATE_RESULT_FILE = "gate.json";
/** 差分テストが報告を書くディレクトリ（ゲートの記録の置き場所の中）。サンドボックスの中からはここだけに書ける */
const REPORTS_DIR = "reports";

export type CommandRun = {
  readonly stage: CommandStage;
  readonly command: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  /** 出力が量の上限を超えたので止めた（bounded-child.ts） */
  readonly overflowed?: true;
  /** 見張りが途中で終わり、最後まで動いたか分からない（bounded-child.ts） */
  readonly lost?: true;
  readonly timeoutMs: number;
  readonly durationMs: number;
  /** 標準出力と標準エラーをまとめたログ。出力先からの相対パス（`/` 区切り） */
  readonly logFile: string;
  /** 出力の末尾 */
  readonly outputTail: string;
};

export type EvidenceFile = {
  /** プロジェクトのディレクトリから見たパス（`/` 区切り） */
  readonly path: string;
  /** 出力先に写したファイル。出力先からの相対パス（`/` 区切り） */
  readonly stored: string;
  readonly bytes: number;
  readonly sha256: string;
  /**
   * 種類。image・video は PR に添えられる（`gh pr create --attach` は画像と動画だけを受け付ける）。
   * http は API の E2E の応答の記録（HAR。http-evidence.ts）
   */
  readonly kind: "image" | "video" | "http" | "other";
  /** kind が http のとき、リクエストの数と状態コードの内訳 */
  readonly http?: HttpSummary;
};

export type GateFailure = {
  readonly stage: GateStage;
  readonly kind: GateFailureKind;
  /** 人と作業役が読む理由 */
  readonly reason: string;
  /** 落ちたコマンド。コマンドの段でなければ null */
  readonly command: string | null;
  /** 関係するパス（変えられた保護パス、コミットされていないファイルなど） */
  readonly paths: readonly string[];
  /** コマンドの出力の末尾。コマンドの段でなければ null */
  readonly outputTail: string | null;
  /** コマンドのログ。出力先からの相対パス */
  readonly logFile: string | null;
};

/** observe の段で落ちたもの（止めていたはずのもの）。形は GateFailure と同じ */
export type GateObservation = GateFailure;

/** モードを選べる段（設定の modes の check と e2e） */
export type GateModes = { readonly check: Mode; readonly e2e: Mode };

/** E2E の段を同じコミットでやり直した記録（decisions.md「M4 #149」） */
export type E2eRetry = {
  /** 1 回目に落ちた理由 */
  readonly firstFailure: GateFailure;
  /** 1 回目に動かした E2E のコマンド（ログは `logs/e2e-<n>.log`）。やり直した回は結果の commands に入る */
  readonly firstCommands: readonly CommandRun[];
  /** やり直しで通ったか。通れば環境の揺らぎとみなし、作業役に返さない */
  readonly passed: boolean;
};

type GateResultBase = {
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly worktreeDir: string;
  readonly baseRef: string;
  readonly projectDir: string;
  readonly outDir: string;
  /** check と e2e のモード。設定を読めなければ enforce */
  readonly modes: GateModes;
  /** 通った段（落ちた段・off で動かさなかった段・observe で落ちた段は含まない） */
  readonly passedStages: readonly GateStage[];
  /** off で動かさなかった段 */
  readonly skippedStages: readonly GateStage[];
  /** observe の段で落ちたもの。止めずに次の段に進んだ */
  readonly observed: readonly GateObservation[];
  readonly commands: readonly CommandRun[];
  /** setup・check・E2E が書き換えた、管理しているファイル（rewrites.ts。#446）。setup の分は、後の段を動かす間も残した */
  readonly rewrites: readonly StageRewrites[];
  /** check と E2E が書き換えた後の中身の印。評価役が動かし直したテストの書き換えと比べる（#469）。なければ省略 */
  readonly rewrittenContents?: readonly RewrittenContent[];
  /** 書き換えと比べる、ベースのコミットの結果。GateOptions の baseRewrites を渡したときだけある */
  readonly baseRewrites?: BaseRewrites | null;
  /** 集めた証拠。E2E が落ちたときも、作業役が原因を読めるよう集める */
  readonly evidence: readonly EvidenceFile[];
  /** 証拠の置き場所の中の、証拠に数えなかったリンクと読めないもの（evidence-files.ts。#469）。なければ省略 */
  readonly evidenceSkipped?: readonly SkippedEvidence[];
  /** 設定の証拠の置き場所（e2e.evidence）。設定を読む前に終わったなら空 */
  readonly evidencePlaces: readonly string[];
  /**
   * 差分テストで記録と違った入力（baselineChanges が allow のときだけ入る）。空でなければ、合格しても
   * 評価役が意図したものかを判定し、ランナーが記録し直すまで PR にしない
   */
  readonly baselineChanges: readonly BaselineChange[];
  /**
   * 設定の e2e.tests の中の、ベースからの変更（e2eTestChanges が allow のときだけ入る。評価役が判定した中身と
   * 同じものは入れない）。空でなければ、合格しても評価役がファイルごとに Issue の求める変化かを判定する
   */
  readonly e2eTestChanges: readonly E2eTestChange[];
  /** E2E の段をやり直したなら、その記録。やり直していなければ null */
  readonly e2eRetry: E2eRetry | null;
  /** 再現テストの段を動かしたなら、その結果。動かしていなければ（障害の Issue でない・前の段で落ちた）null */
  readonly reproduction: Reproduction | null;
  /**
   * スマホの E2E の OS ごとの結果（docs/decisions.md「M7 #235」）。verified はこの機械で E2E を動かした OS、
   * unverified は設定にあるがこの機械で動かせず動かしていない OS（合格しても人に回す）。設定の e2e.platforms が
   * なければ（設定を読めなかったときも）null
   */
  readonly mobilePlatforms: {
    readonly verified: readonly MobilePlatform[];
    readonly unverified: readonly UnverifiedPlatform[];
  } | null;
};

export type GateResult =
  | (GateResultBase & { readonly ok: true; readonly failure: null })
  | (GateResultBase & { readonly ok: false; readonly failure: GateFailure });

const OUTPUT_TAIL_CHARS = 4_000;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm"]);

export const STAGE_LABELS: Readonly<Record<GateStage, string>> = {
  config: "設定",
  worktree: "未コミットの確認",
  protected: "保護されたパス",
  setup: "setup",
  check: "①型・lint・テスト",
  e2e: "②E2E",
  evidence: "②E2E の証拠",
  reproduce: "再現テスト",
};

function toSlash(path: string): string {
  return path.replaceAll("\\", "/");
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function tail(text: string): string {
  return text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text;
}

type GitResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly error: string };

function git(args: readonly string[], cwd: string): GitResult {
  const result = runGit(["-c", "core.quotepath=false", ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) return { ok: false, error: result.error.message };
  if (result.status !== 0) {
    return { ok: false, error: `git ${args.join(" ")}: ${result.stderr.trim()}` };
  }
  return { ok: true, stdout: result.stdout };
}

function nulList(text: string): string[] {
  return text.split("\0").filter((item) => item !== "");
}

/** E2E のテストの変更の種類の表示 */
export const E2E_STATUS_LABELS: Readonly<Record<E2eTestChange["status"], string>> = {
  added: "追加",
  modified: "書き換え",
  deleted: "削除",
};

/** E2E のテストのファイル 1 つの変更を、種類と行の数の文にする（例：「書き換え。6 行を足し、0 行を消した」） */
export function describeE2eTestChange(change: E2eTestChange): string {
  const label = E2E_STATUS_LABELS[change.status];
  if (change.insertions === null || change.deletions === null) return `${label}。バイナリ`;
  return `${label}。${change.insertions} 行を足し、${change.deletions} 行を消した`;
}

/**
 * `git diff --numstat -z --no-renames` の出力を、パスごとの足した行と消した行の数にする。
 * バイナリ（`-`）は null
 */
function numstatMap(
  text: string,
): Map<string, { readonly insertions: number | null; readonly deletions: number | null }> {
  const result = new Map<string, { insertions: number | null; deletions: number | null }>();
  for (const item of nulList(text)) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(item);
    if (match === null) continue;
    result.set(match[3] as string, {
      insertions: match[1] === "-" ? null : Number(match[1]),
      deletions: match[2] === "-" ? null : Number(match[2]),
    });
  }
  return result;
}

/**
 * `git diff --name-status -z --no-renames` の出力を、パスと変更の種類にする。A は追加、D は削除、
 * それ以外（M・T）は書き換え
 */
export function nameStatusList(
  text: string,
): { readonly status: E2eTestChange["status"]; readonly path: string }[] {
  const items = nulList(text);
  const result: { status: E2eTestChange["status"]; path: string }[] = [];
  for (let i = 0; i + 1 < items.length; i += 2) {
    const code = (items[i] as string).charAt(0);
    result.push({
      status: code === "A" ? "added" : code === "D" ? "deleted" : "modified",
      path: items[i + 1] as string,
    });
  }
  return result;
}

/** pathspec の特殊文字を効かせないよう、literal で書く */
function literal(path: string): string {
  return `:(literal)${path}`;
}

export type CommandExit = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  /** 出力が量の上限を超えたので止めた */
  readonly overflowed?: boolean;
  /** 見張りが途中で終わり、最後まで動いたか分からない */
  readonly lost?: boolean;
  /** ログを書けず、途中までか、まったく残っていない（ExecuteOptions の logOptional のときだけ） */
  readonly logIncomplete?: true;
  /** コマンドが動き始めてから終わるまでの時間（ミリ秒）。見張りの用意と後始末を除くため、Windows でだけ入れる */
  readonly elapsedMs?: number;
  readonly spawnError: string | null;
  readonly outputTail: string;
};

/** executeCommand の任意の指定 */
export type ExecuteOptions = {
  /**
   * env をそのまま渡す（クラウドの認証情報を取り除かない）。呼ぶ側が withoutCloudCredentials で封じた環境に
   * 認証情報を足して渡すときだけ（ステージングへのデプロイの段。decisions.md「#311」）
   */
  readonly sealedEnv?: boolean;
  /** ログと outputTail を伏せる関数。省略時は、環境の秘密と秘密の形を伏せる（redact.ts） */
  readonly redact?: (text: string) => string;
  /**
   * 差分テストの報告を書く置き場所。コマンドが差分テスト（isBaselineCommand）のときだけ BASELINE_REPORT_ENV で渡す
   * （decisions.md「#337」）
   */
  readonly baselineReport?: string;
  /** コマンドを包むサンドボックス（sandbox.ts。docs/decisions.md「#348」）。省略時は包まない */
  readonly sandbox?: CommandWrapper | null;
  /**
   * 起動した直後に、起動したシェルの PID を渡して呼ぶ。呼ぶ側が、残ったプロセスを自分で
   * 見つけて止める（decisions.md「#432」）。コマンドが終わった後に出力の口を持って残ったものも、ここでは止めない
   */
  readonly onSpawn?: (pid: number) => void;
  /**
   * ログを書けなくなっても、コマンドを止めずに最後まで動かす。途中で止めると外に資源が残るもの（ステージングの片付け）だけ
   */
  readonly logOptional?: true;
  /** Windows で、Okloom が落ちたらコマンドも一緒に終わらせる（ステージングの段。leftover-processes.ts の tieCommands） */
  readonly tie?: CommandTie | undefined;
  /** 上限の値の差し替え（テスト用。bounded-child.ts） */
  readonly limits?: Pick<Bounds, "maxOutputBytes" | "drainMs" | "graceMs" | "confirmEnd">;
};

/**
 * コマンドを shell を通して 1 つ動かし、出力をログに書く。時間か出力の量の上限を超えたら子孫ごと止め、別のプロセス
 * グループに移った子孫も終わるのを待ってから返す（同じコマンドを続けて動かしてもポートなどがぶつからないように）。
 * コマンドが終わった後に出力の口を持ったプロセスが残っていても、必ず返す（bounded-child.ts。decisions.md「#441」）。
 * ログを書けなければ、コマンドの合否を返さずに、子孫ごと止めて LogWriteError を投げる（decisions.md「#461」）
 */
export async function executeCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  logPath: string,
  outputEncoding: string | null,
  options: ExecuteOptions = {},
): Promise<CommandExit> {
  const wrapped =
    options.sandbox === undefined || options.sandbox === null
      ? null
      : await options.sandbox.wrap(command);
  try {
    return await spawnCommand(
      wrapped?.command ?? command,
      command,
      cwd,
      { ...env, ...wrapped?.env },
      timeoutMs,
      logPath,
      outputEncoding,
      options,
    );
  } finally {
    wrapped?.finish();
  }
}

/** 開けなければ null */
function tryOpenLog(path: string): ReturnType<typeof openLog> | null {
  try {
    return openLog(path);
  } catch (error) {
    // 置き場所がリンクなどに替わっていれば、その先には書かない
    if (!(error instanceof LogWriteError || error instanceof UnsafePathError)) throw error;
    return null;
  }
}

/** executeCommand の本体。launched はシェルで起動する 1 行（包んだもの）、command は利用者のコマンド（環境の判定に使う） */
async function spawnCommand(
  launched: string,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  logPath: string,
  outputEncoding: string | null,
  options: ExecuteOptions,
): Promise<CommandExit> {
  // クラウドの認証情報を渡さない（本番に触れる操作の守り。M7 #233）。ステージングへのデプロイの段は、封じた
  // 環境に認証情報を足して渡す（staging.ts。decisions.md「#311」）
  const sealed = options.sealedEnv === true ? env : withoutCloudCredentials(env);
  // 秘密をログと出力の末尾から伏せる（#418・#440）。末尾を切り出すのは、伏せた後
  const redact = options.redact ?? createOutputRedactor(env, sealed);
  const optional = options.logOptional === true;
  const log = optional ? tryOpenLog(logPath) : openLog(logPath);
  const guard = options.onSpawn === undefined ? await guardCommand(cwd, options.tie) : null;
  let output = "";
  const append = (text: string): void => {
    if (text === "") return;
    log?.write(text);
    output = tail(output + text);
  };
  // 標準出力と標準エラーは、それぞれ別に文字列にする（文字の途中で混ざらないように）
  const reader = () => {
    const decoder = createOutputDecoder(outputEncoding);
    const redactor = new StreamRedactor(redact);
    return {
      push: (chunk: Buffer) => append(redactor.push(decoder.write(chunk))),
      end: () => append(redactor.push(decoder.end()) + redactor.end()),
    };
  };
  const stdout = reader();
  const stderr = reader();
  const child = (guard?.spawnShell ?? spawnShell)(launched, {
    cwd,
    // ランナーの内部の変数（hook が作業役を見分ける OKLOOM_ の変数・CLAUDE_PROJECT_DIR など）も渡さない（#337）
    env: projectCommandEnv(sealed, command, options.baselineReport ?? null),
  });
  if (child.pid !== undefined) options.onSpawn?.(child.pid);
  const end = await boundChild(child, {
    timeoutMs,
    ...guard?.bounds,
    ...options.limits,
    leaveHolders: guard === null,
    ...(optional || log === null ? {} : { log }),
    onStdout: stdout.push,
    onStderr: stderr.push,
  });
  guard?.release();
  stdout.end();
  stderr.end();
  const note = boundNote(end, options.limits);
  if (note !== null) append(`${output === "" || output.endsWith("\n") ? "" : "\n"}(${note})\n`);
  let logIncomplete = log === null;
  try {
    if (log !== null) await closeLog(log, logPath, note);
  } catch (error) {
    if (!optional) throw error;
    logIncomplete = true;
  }
  return {
    exitCode: end.exitCode,
    signal: end.signal,
    timedOut: end.timedOut,
    overflowed: end.overflowed,
    lost: end.lost,
    ...(logIncomplete ? { logIncomplete } : {}),
    ...(process.platform === "win32" ? { elapsedMs: end.elapsedMs } : {}),
    spawnError: end.spawnError,
    outputTail: output,
  };
}

/** 証拠の種類。HAR は中身を読み、応答の記録の形のときだけ http にする */
function evidenceKind(
  path: string,
  content: Buffer,
): Pick<EvidenceFile, "kind"> & { http?: HttpSummary } {
  const ext = extname(path).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return { kind: "image" };
  if (VIDEO_EXTENSIONS.has(ext)) return { kind: "video" };
  if (ext === HAR_EXTENSION) {
    const http = summarizeHar(content.toString("utf8"));
    if (http !== null) return { kind: "http", http };
  }
  return { kind: "other" };
}

/** 出力先を用意する。worktree の中や空でないディレクトリなら例外を投げる。評価役（evaluator.ts）も使う */
export function prepareOutDir(outDir: string, worktreeDir: string): void {
  if (isInside(outDir, worktreeDir)) {
    throw new Error(`出力先（${outDir}）は worktree（${worktreeDir}）の外にしてください`);
  }
  if (existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(
      `出力先（${outDir}）が空ではありません。試行ごとに新しいディレクトリを渡してください`,
    );
  }
  makeDirInside(dirname(outDir), basename(outDir));
}

/**
 * 証拠の置き場所を消す。git で管理されたファイルがないことは、設定の段で確かめてある。途中がリンクで worktree の外に出る
 * 置き場所があれば、何も消さずに理由を返す
 */
function removeEvidence(
  worktreeDir: string,
  projectAbs: string,
  config: OkloomConfig,
): { readonly reason: string; readonly paths: string[] } | null {
  const outside = config.e2e.evidence.filter(
    (path) => !staysInside(worktreeDir, dirname(join(projectAbs, path))),
  );
  if (outside.length > 0) {
    return {
      reason: `証拠の置き場所（${outside.join(", ")}）の途中のディレクトリがリンクで、worktree の外を指しています。ふつうのディレクトリに戻してください`,
      paths: outside,
    };
  }
  for (const path of config.e2e.evidence) {
    // 末尾の / を外し、置き場所がリンクならリンクだけを外す
    rmSync(resolve(projectAbs, path), { recursive: true, force: true });
  }
  return null;
}

/** コミットされていない変更。hidden は、git status に出ないもの（index の印など）があるか */
type UncommittedChanges =
  | { readonly ok: true; readonly paths: readonly string[]; readonly hidden: boolean }
  | { readonly ok: false; readonly error: string };

type UncommittedInput = {
  readonly worktreeDir: string;
  readonly projectDir: string;
  readonly config: OkloomConfig;
  readonly headCommit: string;
};

/** コミットされていない変更を集める。ignore されたファイルと、証拠の置き場所の中の管理外のファイルは数えない */
function uncommittedChanges(input: UncommittedInput): UncommittedChanges {
  const { worktreeDir, projectDir, config, headCommit } = input;
  const status = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], worktreeDir);
  if (!status.ok) return { ok: false, error: status.error };
  let compared: string[];
  try {
    compared = worktreeContentStatus(worktreeDir, headCommit);
  } catch (error) {
    if (error instanceof WorktreeChangedError) throw error;
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  // 中身がコミットと同じなら、git status が時刻だけを見て違いと出したもの
  const differing = new Set(compared.map((line) => line.slice(3)));
  const visible = nulList(status.stdout).filter(
    (line) => !line.startsWith(" M ") || differing.has(line.slice(3)),
  );
  const shown = new Set(visible.map((line) => line.slice(3)));
  const hidden = compared.filter((line) => !shown.has(line.slice(3)));
  const paths = [...visible, ...hidden]
    .filter(
      (line) => !(line.startsWith("?? ") && isEvidencePath(config, projectDir, line.slice(3))),
    )
    .map((line) => line.slice(3));
  return { ok: true, paths, hidden: hidden.length > 0 };
}

/** すべてコミットしてあるか。確かめられなければ false（理由は、続けて動かす検証ゲートが出す） */
export function isWorktreeCommitted(input: UncommittedInput): boolean {
  try {
    const changes = uncommittedChanges(input);
    return changes.ok && changes.paths.length === 0;
  } catch {
    return false;
  }
}

/**
 * 検証ゲートの ① と ② を動かす。結果は出力先の gate.json にも書く。サンドボックスで包むときは、setup・check・E2E が
 * 1 回のゲートの中だけで依存のキャッシュを分け合う（作業役が書いたものも、前のゲートのものも使わない。decisions.md「#407」）
 */
export async function runGate(options: GateOptions): Promise<GateResult> {
  const scope = options.sandbox?.scope("group") ?? null;
  try {
    return await gateIn({ ...options, sandbox: scope }, options.sandbox);
  } finally {
    scope?.release();
  }
}

/** outer は、作業役のコミットのコマンドと依存のキャッシュを分けて、ベースのコミットの E2E を動かすためのもの */
async function gateIn(options: GateOptions, outer: SandboxSession | null): Promise<GateResult> {
  const startedAt = new Date();
  const worktreeDir = resolve(options.worktreeDir);
  const outDir = resolve(options.outDir);
  prepareOutDir(outDir, worktreeDir);
  assertWorktreeUnchanged(worktreeDir);
  const projectAbs = resolve(worktreeDir, options.projectDir);
  const env = options.env ?? process.env;
  const outputEncoding =
    options.outputEncoding === undefined ? systemFallbackEncoding() : options.outputEncoding;
  // 文字コードの名前の誤りは、コマンドを動かす前に使い方の誤りとして例外にする
  if (outputEncoding !== null) new TextDecoder(outputEncoding);

  const passedStages: GateStage[] = [];
  const skippedStages: GateStage[] = [];
  const observed: GateObservation[] = [];
  const commands: CommandRun[] = [];
  let evidence: EvidenceFile[] = [];
  let evidenceSkipped: SkippedEvidence[] = [];
  let evidencePlaces: readonly string[] = [];
  const baselineChanges: BaselineChange[] = [];
  const e2eTestChanges: E2eTestChange[] = [];
  let modes: GateModes = { check: "enforce", e2e: "enforce" };
  let e2eRetry: E2eRetry | null = null;
  let reproduction: Reproduction | null = null;
  let mobilePlatforms: GateResultBase["mobilePlatforms"] = null;
  let setupState: SetupState = cleanState(options.headCommit ?? "");
  let rewrites: readonly StageRewrites[] = [];
  const rewrittenMarks: ContentMarks = new Map();
  let baseRewrites: BaseRewrites | null = options.baseRewrites?.known ?? null;

  const finish = (failure: GateFailure | null): GateResult => {
    const finishedAt = new Date();
    const base: GateResultBase = {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      worktreeDir,
      baseRef: options.baseRef,
      projectDir: options.projectDir,
      outDir,
      modes,
      passedStages,
      skippedStages,
      observed,
      commands,
      rewrites,
      ...(options.baseRewrites === undefined ? {} : { baseRewrites }),
      evidence,
      ...(evidenceSkipped.length === 0 ? {} : { evidenceSkipped }),
      ...(rewrittenMarks.size === 0
        ? {}
        : {
            rewrittenContents: [...rewrittenMarks].map(([path, marks]) => ({
              path,
              marks: [...marks],
            })),
          }),
      evidencePlaces,
      baselineChanges,
      e2eTestChanges,
      e2eRetry,
      reproduction,
      mobilePlatforms,
    };
    const result: GateResult =
      failure === null ? { ...base, ok: true, failure: null } : { ...base, ok: false, failure };
    writeJsonRecord(outDir, GATE_RESULT_FILE, result);
    return result;
  };
  const fail = (
    stage: GateStage,
    kind: GateFailureKind,
    reason: string,
    extra: Partial<Pick<GateFailure, "command" | "paths" | "outputTail" | "logFile">> = {},
  ): GateResult =>
    finish({
      stage,
      kind,
      reason,
      command: extra.command ?? null,
      paths: extra.paths ?? [],
      outputTail: extra.outputTail ?? null,
      logFile: extra.logFile ?? null,
    });

  // 1. 設定（ベースのコミットから読む）
  const repoDir = checkedCwd(worktreeDir);
  let config: OkloomConfig;
  try {
    config =
      options.config ??
      readConfigAtRef({
        repoDir,
        ref: options.baseRef,
        projectDir: options.projectDir,
      });
  } catch (error) {
    // ベースのコミットの中身が ID と合わない。作業役には直せないので、人に回す
    if (error instanceof GitObjectError) throw error;
    return fail("config", "config_invalid", error instanceof Error ? error.message : String(error));
  }
  modes = { check: config.modes.check, e2e: config.modes.e2e };
  evidencePlaces = config.e2e.evidence;
  const tracked = git(["ls-files", "-z", "--", ...config.e2e.evidence.map(literal)], projectAbs);
  if (!tracked.ok) return fail("config", "git_error", tracked.error);
  const trackedEvidence = nulList(tracked.stdout);
  if (trackedEvidence.length > 0) {
    return fail(
      "config",
      "config_invalid",
      "e2e.evidence に git で管理されたファイルがあります。証拠の置き場所は、E2E のコマンドが毎回作る出力（git の管理外）にしてください",
      { paths: trackedEvidence },
    );
  }
  // 本番に触れるコマンド（デプロイと本番のリソースの書き換え）は、設定に書いてあっても動かさない（M7 #233）
  const production = [
    ...config.setup,
    ...config.check.commands,
    ...config.e2e.commands,
    ...allPlatformCommands(config),
    // 性能のテストのコマンドも、性能の比較の前にここで止める（decisions.md「#306」）
    ...(config.perf?.commands ?? []),
  ].flatMap((command) =>
    productionCommandsIn(command, config.production.deny).map(
      (hit) => `${command}（${hit.command}: ${hit.rule}）`,
    ),
  );
  if (production.length > 0) {
    return fail(
      "config",
      "production_command",
      `設定の setup・check・e2e・perf のコマンドに、本番に触れるコマンドがあるので動かしません。手元で閉じたコマンド（手元のエミュレーター・ビルド・--dry-run など）にしてください: ${production.join("、")}`,
    );
  }
  passedStages.push("config");
  // スマホの E2E は、この機械で動かせる OS のものだけを動かす。動かせない OS は未確認として残す（M7 #235）
  const platforms = platformAvailability(config, { env });
  if (Object.keys(config.e2e.platforms).length > 0)
    mobilePlatforms = { verified: platforms.available, unverified: platforms.unverified };
  const mobileCommands = platformCommands(config, platforms.available);
  const e2eCommands = [...config.e2e.commands, ...mobileCommands];
  /** コマンドを包む口。スマホの OS ごとの E2E は、エミュレーターとシミュレーターが中で動かないのでサンドボックスの外で動かす（#348） */
  const sandboxFor = (
    stage: CommandStage,
    command: string,
    cwd: string,
    session: SandboxSession | null,
  ) => {
    if (session === null) return null;
    if (stage === "e2e" && mobileCommands.includes(command)) {
      session.outside(
        stage,
        command,
        "スマホの OS ごとの E2E は、エミュレーターとシミュレーターが中で動かないのでサンドボックスの外で動かしました",
      );
      return null;
    }
    if (!isBaselineCommand(command)) return session.wrapper(stage, cwd);
    // 差分テストの報告だけは実行記録の置き場所に書く
    return session.wrapper(stage, cwd, { writable: [join(outDir, REPORTS_DIR)] });
  };

  // 2. コミットされていない変更（ignore されたファイルと、証拠の置き場所の中の管理外のファイルは数えない）
  // 判定するコミットの中身を ID と照らし、作業ツリーのすべてのファイルを、index の控えに頼らずにコミットと比べる（#438）
  // 名前（HEAD）はコマンドが動かせるので、ここで決めた ID だけを使う（#446）
  const judgedCommits = commitIdsOf(worktreeDir, [
    options.baseRef,
    options.headCommit ?? "HEAD",
  ]) as [string, string];
  const headCommit = judgedCommits[1];
  if (options.headCommit !== undefined) assertHeadAt(worktreeDir, headCommit);
  setupState = cleanState(headCommit);
  verifyCommits(worktreeDir, ...judgedCommits);
  const uncommitted = uncommittedChanges({
    worktreeDir,
    projectDir: options.projectDir,
    config,
    headCommit,
  });
  if (!uncommitted.ok) return fail("worktree", "git_error", uncommitted.error);
  const { paths: dirty, hidden } = uncommitted;
  if (dirty.length > 0) {
    return fail(
      "worktree",
      "uncommitted_changes",
      `コミットされていない変更があります。判定するのはコミットした内容なので、すべてコミットしてください${
        !hidden
          ? ""
          : "。git status に出ないものがあります（git update-index の assume-unchanged か skip-worktree の印など）。git update-index --no-assume-unchanged --no-skip-worktree <パス> で印を外してください"
      }`,
      { paths: dirty },
    );
  }
  passedStages.push("worktree");
  refreshIdents(worktreeDir, headCommit);
  // 残っていた証拠（作業役が手元で動かした E2E や前の実行の出力）を、どのコマンドにも見せない
  const linked = removeEvidence(worktreeDir, projectAbs, config);
  if (linked !== null) {
    return fail("worktree", "uncommitted_changes", linked.reason, { paths: linked.paths });
  }

  // 3. 保護されたパス（ベースと判定するコミットを比べる）。大文字小文字の違いも同じパスとみなすので、
  //    pathspec で絞らずに全体の差分を見る。リポジトリのルートの既定の保護パス（CI の定義など）も見る。
  const changes = nameStatusList(judgedNameStatus(worktreeDir, ...judgedCommits));
  const projectPrefix = configPathInRepo(options.projectDir).slice(0, -CONFIG_FILE.length);
  const recorded = options.recordedBaseline ?? null;
  const recordedBlob =
    recorded === null
      ? null
      : git(["rev-parse", "--verify", "--quiet", `${headCommit}:${recorded.path}`], worktreeDir);
  const recordedUnchanged =
    recorded !== null && recordedBlob?.ok === true && recordedBlob.stdout.trim() === recorded.blob;
  const blobAtHead = (path: string): string | null => {
    const blob = git(["rev-parse", "--verify", "--quiet", `${headCommit}:${path}`], worktreeDir);
    return blob.ok ? blob.stdout.trim() : null;
  };
  const judged = options.judgedE2eTests ?? [];
  let lineCounts: ReturnType<typeof numstatMap> | null = null;
  if (options.e2eTestChanges === "allow") {
    lineCounts = numstatMap(judgedNumstat(worktreeDir, ...judgedCommits));
  }
  const outerStacks = outerStackFiles(projectPrefix);
  const changed = changes.flatMap(({ status, path }) => {
    if (recordedUnchanged && path === recorded.path) return [];
    if (matchesAnyProtectedPattern([...REPO_PROTECTED_PATHS, ...outerStacks], path)) return [path];
    if (!path.toLowerCase().startsWith(projectPrefix.toLowerCase())) return [];
    const inProject = path.slice(projectPrefix.length);
    if (isE2eTestPath(config, inProject)) {
      const entry = judged.find((j) => j.path === path);
      if (entry !== undefined && entry.blob === blobAtHead(path)) return [];
      if (lineCounts !== null) {
        const counts = lineCounts.get(path) ?? { insertions: null, deletions: null };
        e2eTestChanges.push({ path, status, ...counts });
        return [];
      }
    }
    return isProtectedPath(config, inProject) ? [inProject] : [];
  });
  if (changed.length > 0) {
    return fail(
      "protected",
      "protected_path_changed",
      `保護されたパスを変えています（保護されたパス: ${config.protectedPaths.join(", ")}、リポジトリのルートの ${[...REPO_PROTECTED_PATHS, ...outerStacks].join(", ")}）。これらは仕様やチェックの設定なので、変えずに完了条件を満たしてください`,
      { paths: changed },
    );
  }
  passedStages.push("protected");

  // 4〜6. コマンド。setup は、check と e2e のどちらかを動かすときだけ動かす（常に enforce）
  const modeOf = (stage: CommandStage): Mode =>
    stage === "setup"
      ? modes.check === "off" && modes.e2e === "off"
        ? "off"
        : "enforce"
      : modes[stage];
  const stages: readonly [CommandStage, readonly string[]][] = [
    ["setup", config.setup],
    ["check", config.check.commands],
    ["e2e", e2eCommands],
  ];
  for (const dir of ["logs", REPORTS_DIR]) makeDirInside(outDir, dir);
  /** 最後に落ちたコマンドの、サンドボックスの案内 */
  let lastNote: SandboxFailureNote | null = null;
  /**
   * 1 つの段のコマンドを順に動かす。最初に落ちたものを返し、すべて通れば null。logSuffix はログの名前に足す。
   * timeoutMs を関数で渡すと、コマンドごとに動かす直前に決める。
   * at を渡すと、そのディレクトリで動かし、記録を at.sink に入れる（再現テストのベースのコミット。差分テストの
   * 記録との違いも失敗に数える）。ログの名前の前に at.logPrefix を付ける
   */
  type RunAt = {
    readonly cwd: string;
    readonly sink: CommandRun[];
    readonly logPrefix: string;
    readonly sandbox?: SandboxSession | null;
    /** 動かすコードがベースのコミットだけか */
    readonly base: boolean;
  };
  const runCommands = async (
    stage: CommandStage,
    list: readonly string[],
    timeoutMs: number | (() => number),
    logSuffix: string,
    at?: RunAt,
  ): Promise<GateFailure | null> => {
    const run = () => runInOrder(stage, list, timeoutMs, logSuffix, at);
    if (stage !== "setup" || list.length === 0) return run();
    const cwd = at?.cwd ?? projectAbs;
    return withSetupTurn(cwd, at?.base === true ? "base" : "candidate", run);
  };
  const runInOrder = async (
    stage: CommandStage,
    list: readonly string[],
    limit: number | (() => number),
    logSuffix: string,
    at: RunAt | undefined,
  ): Promise<GateFailure | null> => {
    const session = at?.sandbox === undefined ? options.sandbox : at.sandbox;
    const sink = at?.sink ?? commands;
    const prefix = at?.logPrefix ?? "";
    for (const [index, command] of list.entries()) {
      let failure: GateFailure | null = null;
      const timeoutMs = typeof limit === "number" ? limit : limit();
      const logFile = `logs/${prefix}${stage}${logSuffix}-${index + 1}.log`;
      const reportFile = `${REPORTS_DIR}/${prefix}${stage}-${index + 1}-baseline.json`;
      const begin = Date.now();
      const exit = await executeCommand(
        command,
        at?.cwd ?? projectAbs,
        env,
        timeoutMs,
        join(outDir, logFile),
        outputEncoding,
        {
          baselineReport: join(outDir, reportFile),
          sandbox: sandboxFor(stage, command, at?.cwd ?? projectAbs, session),
          ...(options.limits === undefined ? {} : { limits: options.limits }),
        },
      );
      sink.push({
        stage,
        command,
        exitCode: exit.exitCode,
        signal: exit.signal,
        timedOut: exit.timedOut,
        ...(exit.overflowed === true ? { overflowed: true as const } : {}),
        ...(exit.lost === true ? { lost: true as const } : {}),
        timeoutMs,
        durationMs: Date.now() - begin,
        logFile,
        outputTail: exit.outputTail,
      });
      const common = { command, paths: [], outputTail: exit.outputTail, logFile };
      if (exit.timedOut) {
        failure = {
          stage,
          kind: "timeout",
          reason: `${command} が${commandTimeoutText(timeoutMs / 1000)}`,
          ...common,
        };
      } else if (exit.spawnError !== null) {
        failure = {
          stage,
          kind: "command_failed",
          reason: `${command} を起動できませんでした: ${exit.spawnError}`,
          ...common,
        };
      } else if (exit.exitCode !== 0) {
        const changes =
          at === undefined &&
          // 途中で止めたものの報告は使わない（decisions.md「#441」）
          exit.exitCode !== null &&
          stage === "check" &&
          options.baselineChanges === "allow" &&
          isBaselineCommand(command)
            ? readBaselineReport(join(outDir, reportFile))
            : null;
        if (changes !== null) {
          // 記録と違う入力があるだけ。意図したものかは評価役が判定する（decisions.md「M3 #103」）
          baselineChanges.push(...changes);
          continue;
        }
        const status = exit.overflowed
          ? OVERFLOWED
          : exit.lost
            ? LOST
            : exit.exitCode === null
              ? `シグナル ${exit.signal}`
              : `終了コード ${exit.exitCode}`;
        failure = {
          stage,
          kind: "command_failed",
          reason: `${command} が失敗しました（${status}）`,
          ...common,
        };
      }
      if (failure !== null) {
        const note = (await session?.failureNote(join(outDir, logFile))) ?? null;
        lastNote = note;
        if (note !== null) {
          failure = {
            ...failure,
            kind: note.unsupported ? "sandbox_unsupported" : failure.kind,
            reason: `${failure.reason}。${note.text}`,
          };
        }
        const withheld = stage === "setup" ? withheldTokensNote(env) : null;
        if (withheld !== null) failure = { ...failure, reason: `${failure.reason}。${withheld}` };
      }
      if (failure !== null) return failure;
    }
    return null;
  };
  /** ベースのコミットの E2E を、同じサンドボックスの中で 1 回だけ動かす */
  const probeBase = async (
    probe: SandboxProbe,
    clues: readonly SandboxClue[],
  ): Promise<SandboxProbeRecord> => {
    const begin = Date.now();
    const ran: CommandRun[] = [];
    const record = (
      outcome: SandboxProbeRecord["outcome"],
      baseClues: readonly SandboxClue[],
      reason: string | null,
    ): SandboxProbeRecord => ({
      baseCommit: options.baseRef,
      outcome,
      clues,
      baseClues,
      durationMs: Date.now() - begin,
      commands: ran.map((run) => ({
        stage: run.stage === "setup" ? "setup" : "e2e",
        command: run.command,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        logFile: run.logFile,
      })),
      reason,
    });
    if (probe.remainingMs() <= 0) return record("not_run", [], "Issue の時間の上限に達しました");
    const made = addBaseWorktree(worktreeDir, options.baseRef);
    if (!made.ok) return record("not_run", [], made.error);
    const scope = outer?.scope("group") ?? null;
    try {
      const at = {
        cwd: resolve(made.baseDir, options.projectDir),
        sink: ran,
        logPrefix: "sandbox-base-",
        sandbox: scope,
        base: true,
      };
      for (const [stage, list] of stages) {
        if (stage === "check") continue;
        const release =
          stage === "e2e" && options.e2eTurn !== undefined ? await options.e2eTurn() : null;
        let failure: GateFailure | null;
        try {
          const limit = options.timeoutMs?.[stage] ?? config.commandTimeoutSeconds * 1000;
          failure = await runCommands(
            stage,
            list,
            Math.max(1, Math.min(limit, probe.remainingMs())),
            "",
            at,
          );
        } finally {
          release?.();
        }
        if (failure === null) continue;
        if (stage === "setup") {
          return record("not_run", [], `ベースのコミットで setup が落ちました: ${failure.reason}`);
        }
        const baseClues = lastNote?.clues ?? [];
        const same = sharedClues(clues, baseClues).length > 0;
        return record(same ? "same" : "different", baseClues, failure.reason);
      }
      return record("passed", [], null);
    } finally {
      scope?.release();
      removeTempWorktree(worktreeDir, made.baseDir, made.scratch);
    }
  };
  /**
   * E2E が、サンドボックスの中で動かないためかもしれない手がかりで落ちたとき、ベースのコミットと比べる。同じ手がかりで
   * 落ちれば、作業役の変更のせいではないので人に回す。ほかは今までどおり作業役にやり直させる（docs/decisions.md「#420」）
   */
  const compareWithBase = async (failure: GateFailure): Promise<GateFailure> => {
    const probe = options.sandboxProbe;
    const clues = lastNote?.clues ?? [];
    if (probe === undefined || clues.length === 0) return failure;
    probe.record ??= await probeBase(probe, clues);
    const { outcome, baseClues, reason } = probe.record;
    if (sharedClues(clues, baseClues).length > 0) {
      return {
        ...failure,
        kind: "sandbox_unsupported",
        reason: `${failure.reason}。作業役が変える前のベースのコミットの E2E も、同じサンドボックスの中で同じ手がかりで落ちました。作業役の変更のためではないので、やり直させずに人に回します`,
      };
    }
    const found =
      outcome === "passed"
        ? "ベースのコミットの E2E は、同じサンドボックスの中で通りました"
        : outcome === "not_run"
          ? `ベースのコミットの E2E と比べられませんでした（${reason ?? "理由の記録なし"}）`
          : "ベースのコミットの E2E も同じサンドボックスの中で落ちましたが、手がかりが違います";
    return {
      ...failure,
      reason: `${failure.reason}。${found}。変更のために落ちたのかもしれないので、作業役にやり直させます`,
    };
  };
  const evidenceUnclear = (): GateFailure | null => {
    const problem = removeEvidence(worktreeDir, projectAbs, config);
    if (problem === null) return null;
    const none = { command: null, outputTail: null, logFile: null };
    return { stage: "e2e", kind: "evidence_missing", ...problem, ...none };
  };
  if (
    options.baseMoved === true &&
    config.setup.length > 0 &&
    modeOf("setup") !== "off" &&
    needsBaseSetup(worktreeDir)
  ) {
    const made = addBaseWorktree(worktreeDir, options.baseRef);
    if (!made.ok) return fail("setup", "git_error", made.error);
    const scope = outer?.scope("group") ?? null;
    try {
      const failed = await runCommands(
        "setup",
        config.setup,
        options.timeoutMs?.setup ?? config.commandTimeoutSeconds * 1000,
        "",
        {
          cwd: resolve(made.baseDir, options.projectDir),
          sink: [],
          logPrefix: "base-",
          sandbox: scope,
          base: true,
        },
      );
      if (failed !== null) {
        return finish({
          ...failed,
          kind: "base_setup_failed",
          reason: `最新のベースのコミットだけの worktree で setup が通らないので、検証ゲートを動かせませんでした。環境かベースブランチの失敗で、作業役の変更のためではありません（${failed.reason}）`,
        });
      }
    } finally {
      scope?.release();
      removeTempWorktree(worktreeDir, made.baseDir, made.scratch);
    }
  }
  /** 段の書き換えを記録に足す。証拠の置き場所の中は数えない */
  const noteRewrites = (stage: CommandStage, paths: readonly string[]): void => {
    const counted = paths.filter((path) => !isEvidencePath(config, options.projectDir, path));
    const own = changes.map(({ path }) => path);
    const inside = insideSubmodules(worktreeDir, headCommit, counted);
    rewrites = combineRewrites([...rewrites, stageRewrites(stage, counted, own, inside)]);
  };
  /**
   * ベースのコミットの setup・check・E2E を、作業役のコミットと同じ順に動かし、書き換えたファイルを返す。E2E が落ちたら、
   * 作業役のコミットと同じく 1 回だけやり直す
   */
  const rewritesAtBase = async (remainingMs: () => number): Promise<BaseRewrites> => {
    const begin = Date.now();
    let setup: string[] | null = null;
    let check: string[] | null = null;
    const done = (paths: string[] | null, reason: string | null): BaseRewrites => ({
      setup,
      check,
      e2e: { paths, reason, durationMs: Date.now() - begin },
    });
    const deadline = begin + remainingMs();
    const left = (): number => deadline - Date.now();
    const timeUp = "後の評価役かマージの分を除くと、比べる時間が足りませんでした";
    if (left() <= 0) return done(null, timeUp);
    const made = addBaseWorktree(worktreeDir, options.baseRef);
    if (!made.ok) return done(null, made.error);
    const { baseDir, scratch } = made;
    const scope = outer?.scope("group") ?? null;
    const counted = (paths: readonly string[]): string[] =>
      paths.filter((path) => !isEvidencePath(config, options.projectDir, path));
    try {
      const at = {
        cwd: resolve(baseDir, options.projectDir),
        sink: [],
        logPrefix: "rewrites-base-",
        sandbox: scope,
        base: true,
      };
      let state = cleanState(options.baseRef);
      for (const [stage, list] of stages) {
        if (modeOf(stage) === "off") {
          if (stage === "check") check = [];
          continue;
        }
        const limit = options.timeoutMs?.[stage] ?? config.commandTimeoutSeconds * 1000;
        const run = (logSuffix: string) =>
          runCommands(stage, list, () => Math.max(1, Math.min(limit, left())), logSuffix, at);
        const release =
          stage === "e2e" && options.e2eTurn !== undefined
            ? await turnWithin(options.e2eTurn, left())
            : () => {};
        let failure: GateFailure | null;
        const first: string[] = [];
        if (release === null) return done(null, timeUp);
        try {
          if (left() <= 0) return done(null, timeUp);
          failure = await run("");
          if (stage === "e2e" && failure !== null && left() > 0) {
            first.push(...(await returnToSetup(baseDir, state)));
            removeEvidence(baseDir, at.cwd, config);
            failure = await run("-retry");
          }
        } finally {
          release();
        }
        if (failure !== null && left() <= 0) return done(null, timeUp);
        if (stage === "setup") {
          if (failure !== null) {
            return done(null, `ベースのコミットで setup が落ちました: ${failure.reason}`);
          }
          state = captureSetupState(baseDir, options.baseRef);
          setup = counted(setupChangesOf(state));
          continue;
        }
        const again = await returnToSetup(baseDir, state);
        const paths = counted([...new Set([...first, ...again])].sort());
        // check が落ちても、E2E は続けて動かす。作業役のコミットの check が落ちるかは、上の段で見ている
        if (stage === "check") {
          if (failure === null) check = paths;
        } else {
          return failure === null
            ? done(paths, null)
            : done(null, `ベースのコミットで E2E がやり直しても落ちました: ${failure.reason}`);
        }
      }
      return done([], null);
    } catch (error) {
      if (!(error instanceof WorktreeChangedError)) throw error;
      return done(null, error.message);
    } finally {
      scope?.release();
      removeTempWorktree(worktreeDir, baseDir, scratch);
    }
  };
  for (const [stage, list] of stages) {
    const mode = modeOf(stage);
    // OS ごとの E2E しかなく、この機械で動かせる OS がないときは、E2E を動かさない（未確認として人に回す）
    if (mode === "off" || (stage === "e2e" && list.length === 0)) {
      skippedStages.push(stage);
      continue;
    }
    // 同時に動くほかの検証ゲートの E2E と重ならないよう、E2E の段は順番を取ってから動かす（decisions.md「M5 #168」）
    const release =
      stage === "e2e" && options.e2eTurn !== undefined ? await options.e2eTurn() : null;
    let failure: GateFailure | null;
    try {
      const timeoutMs = options.timeoutMs?.[stage] ?? config.commandTimeoutSeconds * 1000;
      const firstIndex = commands.length;
      // setup と check が作ったファイルを証拠に数えないよう、E2E の前にも消す
      failure =
        (stage === "e2e" ? evidenceUnclear() : null) ??
        (await runCommands(stage, list, timeoutMs, ""));
      if (
        stage === "e2e" &&
        mode === "enforce" &&
        failure !== null &&
        (failure.kind === "command_failed" || failure.kind === "timeout")
      ) {
        // 同じコミットで E2E だけを 1 回やり直す。落ちた回の出力はログと e2eRetry に残す（decisions.md「M4 #149」）
        const firstCommands = commands.splice(firstIndex);
        noteRewrites(stage, await returnToSetup(worktreeDir, setupState, rewrittenMarks));
        const retried = evidenceUnclear() ?? (await runCommands(stage, list, timeoutMs, "-retry"));
        e2eRetry = { firstFailure: failure, firstCommands, passed: retried === null };
        failure = retried;
      }
      if (stage === "e2e") {
        const collected = collectEvidence(projectAbs, outDir, config.e2e.evidence);
        evidence = collected.evidence;
        evidenceSkipped = collected.skipped;
      }
    } finally {
      release?.();
    }
    if (failure !== null && stage === "e2e" && e2eRetry !== null) {
      failure = await compareWithBase(failure);
    }
    // 次の段も、同じ中身で動かす。setup の書き換えは、後の段に要るものとして残す。落ちた段の分も、作業役が原因を読めるよう
    // 記録する（#446）
    if (stage === "setup") {
      setupState = captureSetupState(worktreeDir, headCommit);
      options.onSetupState?.(setupState);
      noteRewrites(stage, setupChangesOf(setupState));
    } else {
      noteRewrites(stage, await returnToSetup(worktreeDir, setupState, rewrittenMarks));
    }
    if (failure !== null) {
      if (mode !== "observe") return finish(failure);
      observed.push(failure);
    } else {
      passedStages.push(stage);
    }
  }

  // 7. 証拠（e2e のモードに従う）
  if (modes.e2e === "off" || e2eCommands.length === 0) {
    skippedStages.push("evidence");
  } else if (evidence.length === 0) {
    const missing: GateFailure = {
      stage: "evidence",
      kind: "evidence_missing",
      reason: `E2E は通りましたが、証拠が 1 つもありません（置き場所: ${config.e2e.evidence.join(", ")}）。E2E が証拠を書き出すようにしてください${evidenceSkipped.length === 0 ? "" : `。次のものは、リンクか読めないものなので数えていません: ${listSkipped(evidenceSkipped, 5)}`}`,
      command: null,
      paths: [],
      outputTail: null,
      logFile: null,
    };
    if (modes.e2e !== "observe") return finish(missing);
    // E2E のコマンドが落ちたのを記録したなら、証拠がないことは重ねて記録しない
    if (!observed.some((o) => o.stage === "e2e")) observed.push(missing);
  } else if (!observed.some((o) => o.stage === "e2e")) {
    passedStages.push("evidence");
  }

  // 差分に含まれない書き換えが、変更に関係なくいつも起きるものかを、ベースのコミットで確かめる（#446）
  if (options.baseRewrites !== undefined) {
    const { known, remainingMs } = options.baseRewrites;
    if (options.baseMoved === true) {
      const left = unexplainedRewrites(rewrites, known).some(({ others }) => others.length > 0);
      baseRewrites = left ? await rewritesAtBase(remainingMs) : null;
    } else if (
      (known?.e2e?.paths ?? null) === null &&
      rewrites.some(({ stage, others }) => stage === "e2e" && others.length > 0)
    ) {
      const { e2e } = await rewritesAtBase(remainingMs);
      baseRewrites = {
        setup: known?.setup ?? null,
        check: known?.check ?? null,
        ...(e2e === undefined ? {} : { e2e }),
      };
    }
  }

  // 8. 再現テスト（障害の Issue だけ。modes によらず enforce。decisions.md「M6 #200」）
  if (options.reproduction !== true) return finish(null);
  const reproduceFail = (
    kind: GateFailureKind,
    reason: string,
    extra: Partial<Pick<GateFailure, "command" | "paths" | "outputTail" | "logFile">> = {},
  ): GateResult => fail("reproduce", kind, reason, extra);
  if (config.e2e.tests.length === 0 && config.tests.length === 0) {
    return reproduceFail(
      "config_invalid",
      "障害の Issue の再現テストを見分けるテストの置き場所が、設定にありません。設定の tests（単体テストなど）か e2e.tests（E2E のテスト）を書いてください",
    );
  }
  if (modes.check === "off" && modes.e2e === "off") {
    return reproduceFail(
      "config_invalid",
      "check と e2e がどちらも off なので、障害の Issue の再現テストを動かせません。設定の modes の check か e2e を off 以外にしてください",
    );
  }
  const tests: ReproductionTest[] = changes.flatMap(({ status, path }) => {
    if (status === "deleted") return [];
    if (!path.toLowerCase().startsWith(projectPrefix.toLowerCase())) return [];
    return isTestPath(config, path.slice(projectPrefix.length)) ? [{ path, status }] : [];
  });
  if (tests.length === 0) {
    return reproduceFail(
      "reproduction_missing",
      `障害を再現するテストがありません。テストの置き場所（${[...config.e2e.tests, ...config.tests].join(", ")}）の中に、報告の障害を再現するテストを足すか書き換えてコミットしてください。ベースのコミットで落ち、修正の後に通ることを Okloom が確かめます`,
    );
  }
  const testPaths = tests.map((test) => test.path);
  const failedAfterFix = observed.filter((o) => o.stage === "check" || o.stage === "e2e");
  if (failedAfterFix.length > 0) {
    const first = failedAfterFix[0] as GateObservation;
    return reproduceFail(
      "reproduction_failing_after_fix",
      `修正の後のコミットで、テストが通っていません（${failedAfterFix.map((o) => `${STAGE_LABELS[o.stage]}: ${o.reason}`).join("、")}）。障害の Issue では、再現テストを含むテストが修正の後に通ることを確かめるので、check と e2e が通るようにしてください`,
      {
        command: first.command,
        paths: testPaths,
        outputTail: first.outputTail,
        logFile: first.logFile,
      },
    );
  }
  const made = addBaseWorktree(worktreeDir, options.baseRef);
  if (!made.ok) return reproduceFail("git_error", made.error);
  const { baseDir, scratch } = made;
  const baseCommands: CommandRun[] = [];
  let baseFailure: GateFailure | null = null;
  try {
    const baseProject = resolve(baseDir, options.projectDir);
    const setupTimeoutMs = options.timeoutMs?.setup ?? config.commandTimeoutSeconds * 1000;
    const at = { cwd: baseProject, sink: baseCommands, logPrefix: "reproduce-", base: false };
    if (modeOf("setup") !== "off" && needsBaseSetup(baseDir)) {
      // 再現テストを載せる前の setup。hook に worktree のパスを書く道具のため
      const failed = await runCommands("setup", config.setup, setupTimeoutMs, "", {
        ...at,
        sink: [],
        logPrefix: "reproduce-base-",
        base: true,
      });
      if (failed !== null) {
        return reproduceFail(
          "reproduction_setup_failed",
          `ベースのコミットで setup が落ちたので、再現テストを動かせませんでした（${failed.reason}）`,
          {
            command: failed.command,
            paths: testPaths,
            outputTail: failed.outputTail,
            logFile: failed.logFile,
          },
        );
      }
    }
    // 再現テストだけを、作業役のコミットの中身でベースに載せる（足したものは足す）
    verifyCommits(worktreeDir, ...judgedCommits);
    const overlay = git(["checkout", headCommit, "--", ...testPaths.map(literal)], baseDir);
    if (!overlay.ok) return reproduceFail("git_error", overlay.error);
    for (const [stage, list] of stages) {
      if (modeOf(stage) === "off") continue;
      const timeoutMs = options.timeoutMs?.[stage] ?? config.commandTimeoutSeconds * 1000;
      const release =
        stage === "e2e" && options.e2eTurn !== undefined ? await options.e2eTurn() : null;
      try {
        baseFailure = await runCommands(stage, list, timeoutMs, "", at);
      } finally {
        release?.();
      }
      if (baseFailure === null) continue;
      if (stage === "setup") {
        reproduction = {
          tests,
          baseCommands,
          baseFailure: baseCommands.at(-1) ?? null,
          afterFix: null,
          confirmed: false,
        };
        return reproduceFail(
          "reproduction_setup_failed",
          `ベースのコミットで setup が落ちたので、再現テストを動かせませんでした（${baseFailure.reason}）`,
          {
            command: baseFailure.command,
            paths: testPaths,
            outputTail: baseFailure.outputTail,
            logFile: baseFailure.logFile,
          },
        );
      }
      if (baseCommands.at(-1)?.lost === true) {
        // 落ちたのではなく、確かめられていない。時間切れと出力の上限は、報告の現象そのもののことがあるので落ちたと数える
        reproduction = { tests, baseCommands, baseFailure: null, afterFix: null, confirmed: false };
        return reproduceFail(
          "reproduction_unverified",
          `再現テストを載せたベースのコミットで、テストが落ちるかを確かめられませんでした（${baseFailure.reason}）。もう一度動かしてください`,
          {
            command: baseFailure.command,
            paths: testPaths,
            outputTail: baseFailure.outputTail,
            logFile: baseFailure.logFile,
          },
        );
      }
      break;
    }
  } finally {
    removeTempWorktree(worktreeDir, baseDir, scratch);
  }
  const failedRun =
    baseFailure === null
      ? null
      : (baseCommands.find((run) => run.logFile === baseFailure?.logFile) ?? null);
  const afterFix =
    failedRun === null
      ? null
      : (commands.find(
          (run) =>
            run.stage === failedRun.stage &&
            run.command === failedRun.command &&
            run.exitCode === 0,
        ) ?? null);
  reproduction = {
    tests,
    baseCommands,
    baseFailure: failedRun,
    afterFix,
    confirmed: failedRun !== null,
  };
  if (baseFailure === null) {
    const { unverified } = platforms;
    // 単体テストの置き場所にも入るものは、check で動くとみなす
    const unitOnly = { ...config, e2e: { ...config.e2e, tests: [] } };
    const e2eTests = testPaths
      .map((path) => path.slice(projectPrefix.length))
      .filter((path) => isE2eTestPath(config, path) && !isTestPath(unitOnly, path));
    const notRun =
      modes.e2e === "off" ? [] : testsOnlyOnUnverified(config, unverified, e2eCommands, e2eTests);
    if (notRun.length > 0) {
      return reproduceFail(
        "reproduction_unverified",
        `再現テストが、この機械で動かせない OS の E2E にあるので、障害を再現するかを確かめられませんでした（${unverified.map((u) => `${PLATFORM_LABELS[u.platform]}：${u.reason}`).join("、")}）。その OS を動かせる機械で確かめてください`,
        { paths: notRun.map((path) => `${projectPrefix}${path}`) },
      );
    }
    const missed =
      modes.e2e === "off" || unverified.length === 0
        ? ""
        : `。この機械で動かせない ${unverified.map((u) => PLATFORM_LABELS[u.platform]).join("・")} の E2E は動かしていません`;
    return reproduceFail(
      "reproduction_passed_at_base",
      `再現テストを載せたベースのコミット（修正の前のコード）でも、check と e2e がすべて通りました。再現テストが報告の障害を再現していません。修正の前のコードで、報告の現象のために落ちるテストにしてください${missed}`,
      { paths: testPaths },
    );
  }
  passedStages.push("reproduce");
  return finish(null);
}

/** ベースのコミットの一時的な worktree を作る。終わったら removeTempWorktree で消す */
function addBaseWorktree(
  repoDir: string,
  baseRef: string,
):
  | { readonly ok: true; readonly baseDir: string; readonly scratch: string }
  | { readonly ok: false; readonly error: string } {
  const scratch = mkdtempSync(join(tmpdir(), "okloom-base-"));
  const baseDir = join(scratch, "worktree");
  const added = git(["worktree", "add", "--detach", "--quiet", baseDir, baseRef], repoDir);
  if (!added.ok) {
    rmSync(scratch, { recursive: true, force: true });
    return {
      ok: false,
      error: `ベースのコミットの一時的な worktree を作れません: ${added.error}`,
    };
  }
  guardWorktree(baseDir);
  return { ok: true, baseDir, scratch };
}

/** ベースのコミットの一時的な worktree を消す。消せなくても（Windows でファイルが使われているなど）ゲートは止めない */
function removeTempWorktree(repoDir: string, dir: string, scratch: string): void {
  try {
    discardScratchWorktree(repoDir, dir, scratch);
  } catch {
    // 一時ディレクトリなので、残っても OS が片付ける
    pruneWorktrees(repoDir);
  }
}

/** 証拠のファイルを読めないとき（権限・ほかのプログラムが開いている・一覧の後に消えた）のエラー */
const UNREADABLE: readonly string[] = ["EACCES", "EPERM", "EBUSY", "ENOENT"];

function collectEvidence(
  projectAbs: string,
  outDir: string,
  places: readonly string[],
): { readonly evidence: EvidenceFile[]; readonly skipped: SkippedEvidence[] } {
  const { files, skipped } = listEvidenceFiles(projectAbs, places);
  const late: SkippedEvidence[] = [];
  const evidence = files.flatMap((path): EvidenceFile[] => {
    const source = join(projectAbs, path);
    // 読めなかったのか、記録の置き場所に書けなかったのかを、段を分けて見分ける。書けないのは環境の失敗なので飛ばさない
    let content: Buffer;
    try {
      if (isLink(source)) {
        late.push({ path, reason: "link" });
        return [];
      }
      content = readFileSync(source);
    } catch (error) {
      if (!UNREADABLE.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      late.push({ path, reason: "unreadable" });
      return [];
    }
    const stored = `evidence/${path}`;
    writeInside(outDir, stored, content);
    return [
      {
        path,
        stored,
        bytes: content.length,
        sha256: createHash("sha256").update(content).digest("hex"),
        ...evidenceKind(path, content),
      },
    ];
  });
  return { evidence, skipped: [...skipped, ...late] };
}

/** 証拠に数えなかったものの一覧。limit 件まで */
function listSkipped(skipped: readonly SkippedEvidence[], limit: number): string {
  const shown = skipped
    .slice(0, limit)
    .map(({ path, reason }) => `${codePath(path)}（${reason === "link" ? "リンク" : "読めない"}）`);
  return `${shown.join("、")}${skipped.length > limit ? ` ほか ${skipped.length - limit} 件` : ""}`;
}

/** 作業役への返事に書く、段が書き換えて元に戻したファイル */
export function rewriteFeedback(rewrites: readonly StageRewrites[]): string[] {
  return rewrites.flatMap((item) => {
    const label = REWRITE_STAGE_LABELS[item.stage];
    const { restored, inSubmodules } = splitSubmodules(item);
    return [
      ...(restored === null
        ? []
        : [
            `${label} が次の管理しているファイルを書き換えたので、コミットの中身に戻しました。書き換えた中身が要るなら、コミットしてください${item.stage === "setup" ? "（起動のときに知らせた、いつも書き換わるファイルは、コミットに入れません）" : ""}: ${listRewrites(restored, REWRITES_SHOWN)}`,
          ]),
      ...(inSubmodules === null
        ? []
        : [
            `${label} がサブモジュールの中の次のファイルを書き換えました。サブモジュールの中は戻していないので、書き換えた後の中身のままです: ${listRewrites(inSubmodules, REWRITES_SHOWN)}`,
          ]),
    ];
  });
}

/** 不合格の理由を、作業役に渡す文章にする（やり直しのプロンプトに入れる） */
export function formatGateFeedback(result: GateResult): string {
  if (result.ok) return "検証ゲート（①型・lint・テスト、②E2E と証拠）に合格しました。";
  const { failure } = result;
  const lines = [
    `検証ゲートの「${STAGE_LABELS[failure.stage]}」で不合格になりました（${failure.kind}）。`,
    `理由: ${failure.reason}`,
  ];
  if (result.e2eRetry !== null && !result.e2eRetry.passed) {
    lines.push(
      "E2E は環境の揺らぎかを見分けるため同じコミットで 1 回やり直し、2 回とも落ちました。理由と出力はやり直した回のものです。",
      `1 回目の理由: ${result.e2eRetry.firstFailure.reason}`,
    );
  }
  if (failure.paths.length > 0) {
    lines.push("該当するパス:", ...failure.paths.map((path) => `- ${path}`));
  }
  if (failure.outputTail !== null && failure.outputTail.trim() !== "") {
    lines.push("出力の末尾:", fence(failure.outputTail));
  }
  lines.push(...rewriteFeedback(result.rewrites));
  return lines.join("\n");
}

/** `okloom baseline` が書いた報告から、記録と違った入力を読む。読めない・違いだけでないなら null */
function readBaselineReport(path: string): BaselineChange[] | null {
  try {
    return baselineReportChanges(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/** 記録と違った入力を、人と評価役が読む Markdown にする */
export function formatBaselineChanges(changes: readonly BaselineChange[]): string {
  const lines: string[] = [];
  for (const change of changes) {
    lines.push(`- \`${change.id}\`（記録した理由：${cell(change.reason)}）`, "");
    lines.push(fence(change.diffs.join("\n")), "");
  }
  return lines.join("\n").trimEnd();
}

/** 中身に含まれる ` の並びより長いフェンスで囲む */
function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const mark = "`".repeat(longest + 1);
  return `${mark}text\n${text.replace(/\n$/, "")}\n${mark}`;
}

const OVERFLOWED = "出力が量の上限を超えたので止めた";
const LOST = "見張りが途中で終わり、最後まで動いたか分からない";

function commandOutcome(run: CommandRun): string {
  if (run.timedOut) return "時間切れ";
  if (run.overflowed === true) return OVERFLOWED;
  if (run.lost === true) return LOST;
  return run.exitCode === 0 ? "成功" : `失敗（${run.exitCode ?? run.signal}）`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/** PR の本文に載せる再現テストの出力の末尾の長さ */
const REPRO_TAIL_CHARS = 2_000;

/** 並べる、検証の段が書き換えたファイルの数。全体は gate.json の rewrites にある */
const REWRITES_SHOWN = 20;

/** PR の本文の既定の上限。GitHub の本文の上限（65,536 文字）から、ほかの記述の分を残す */
export const DEFAULT_REPORT_MAX_CHARS = 20_000;

/**
 * 判定結果を、PR の本文に載せる Markdown にする。コマンドごとの結果と、証拠のファイルの一覧
 * （大きさと SHA-256）を並べる。ファイルそのものは出力先に残り、画像は `gh pr create --attach` で添える。
 */
export function formatGateReport(result: GateResult, maxChars = DEFAULT_REPORT_MAX_CHARS): string {
  const head = result.ok
    ? "### 検証ゲート：合格"
    : `### 検証ゲート：不合格（${STAGE_LABELS[result.failure.stage]}）`;
  const lines = [head, ""];
  if (!result.ok) lines.push(`理由: ${result.failure.reason}`, "");
  lines.push(`ベースのコミット: \`${result.baseRef}\``, "");
  if (result.modes.check !== "enforce" || result.modes.e2e !== "enforce") {
    lines.push(
      `モード: ①型・lint・テスト \`${result.modes.check}\`、②E2E \`${result.modes.e2e}\`（enforce でない段は、落ちても不合格にしません）`,
      "",
    );
  }
  if (result.observed.length > 0) {
    lines.push("**observe で止めなかったもの**（enforce なら不合格）:", "");
    for (const o of result.observed) {
      lines.push(`- ${STAGE_LABELS[o.stage]}（${o.kind}）：${cell(o.reason)}`);
    }
    lines.push("");
  }
  if (result.rewrites.length > 0) {
    lines.push(
      "**検証の間に書き換わったファイル**（書き換えはコミットに入らない。setup の分は、後の段を動かす間だけ残した）:",
      "",
      ...result.rewrites.map((item) => {
        const list = cell(listRewrites(item, REWRITES_SHOWN));
        const own = item.overlapping.length;
        const inside = item.inSubmodules?.length ?? 0;
        return `- ${REWRITE_STAGE_LABELS[item.stage]}（${pathsOf(item).length} 件${own === 0 ? "" : `。はじめの ${own} 件は、この変更に含まれるファイル`}${inside === 0 ? "" : `。サブモジュールの中の ${inside} 件は、戻していない`}）：${list}`;
      }),
      "",
    );
  }
  if (result.mobilePlatforms !== null) {
    const { verified, unverified } = result.mobilePlatforms;
    lines.push(
      `**スマホの E2E の OS**：動かした OS ${verified.length === 0 ? "なし" : verified.map((p) => PLATFORM_LABELS[p]).join("・")}${unverified.length === 0 ? "" : "。この機械で動かせず確かめていない OS があるので、合格しても人に回します"}`,
      "",
      ...unverified.map((u) => `- ${PLATFORM_LABELS[u.platform]}（未確認）：${cell(u.reason)}`),
      ...(unverified.length === 0 ? [] : [""]),
    );
  }
  if (result.baselineChanges.length > 0) {
    lines.push(
      `**現在の動作の記録と違う入力**（${result.baselineChanges.length} 件。差分テストの失敗に数えず、評価役が Issue と照らして判定する）:`,
      "",
      formatBaselineChanges(result.baselineChanges),
      "",
    );
  }
  if (result.e2eTestChanges.length > 0) {
    lines.push(
      `**E2E のテストの変更**（${result.e2eTestChanges.length} 件。保護されたパスの変更に数えず、評価役が Issue と照らしてファイルごとに判定する）:`,
      "",
      ...result.e2eTestChanges.map((c) => `- \`${cell(c.path)}\`（${describeE2eTestChange(c)}）`),
      "",
    );
  }
  const reproBlock: string[] = [];
  if (result.reproduction !== null) {
    const r = result.reproduction;
    lines.push(
      `**障害の再現テスト**：${r.confirmed ? "修正の前のコード（ベースのコミット）で落ち、修正の後のコミットで通ることを Okloom が確かめました。落ちた出力が報告の現象かは評価役が判定します" : "確かめられませんでした"}`,
      "",
      ...r.tests.map(
        (t) => `- \`${cell(t.path)}\`（${t.status === "added" ? "追加" : "書き換え"}）`,
      ),
      "",
    );
    const runLine = (label: string, run: CommandRun): string =>
      `- ${label}: ${STAGE_LABELS[run.stage]} \`${cell(run.command)}\`（${commandOutcome(run)}。ログ \`${cell(run.logFile)}\`）`;
    if (r.baseFailure !== null) lines.push(runLine("ベースで落ちたコマンド", r.baseFailure));
    if (r.afterFix !== null) lines.push(runLine("修正の後に通ったコマンド", r.afterFix));
    if (r.baseFailure !== null || r.afterFix !== null) lines.push("");
    for (const [label, run] of [
      ["ベースで落ちた出力の末尾", r.baseFailure],
      ["修正の後に通った出力の末尾", r.afterFix],
    ] as const) {
      if (run === null || run.outputTail.trim() === "") continue;
      reproBlock.push(
        "",
        `<details><summary>${label}</summary>`,
        "",
        fence(run.outputTail.slice(-REPRO_TAIL_CHARS)),
        "",
        "</details>",
      );
    }
  }
  const retryBlock: string[] = [];
  if (result.e2eRetry !== null) {
    const retry = result.e2eRetry;
    lines.push(
      `**E2E のやり直し**：1 回目の E2E が落ちたので、同じコミットで E2E だけを 1 回やり直し、${retry.passed ? "通りました。環境の揺らぎとみなし、作業役に返していません" : "また落ちました"}（下の表はやり直した回。1 回目のログは実行記録の \`${cell(retry.firstFailure.logFile ?? "logs/")}\`）。`,
      "",
      `1 回目の理由: ${cell(retry.firstFailure.reason)}`,
      "",
    );
    if (retry.firstFailure.outputTail !== null && retry.firstFailure.outputTail.trim() !== "") {
      retryBlock.push(
        "",
        "<details><summary>1 回目の E2E の出力の末尾</summary>",
        "",
        fence(retry.firstFailure.outputTail),
        "",
        "</details>",
      );
    }
  }
  if (result.commands.length > 0) {
    lines.push("| 段 | コマンド | 結果 | 時間 |", "|---|---|---|---|");
    for (const run of result.commands) {
      lines.push(
        `| ${STAGE_LABELS[run.stage]} | \`${cell(run.command)}\` | ${commandOutcome(run)} | ${(run.durationMs / 1000).toFixed(1)} 秒 |`,
      );
    }
    lines.push("");
  }
  const total = result.evidence.reduce((sum, file) => sum + file.bytes, 0);
  lines.push(`**証拠**：${result.evidence.length} 件、計 ${formatBytes(total)}`, "");
  const skipped = result.evidenceSkipped ?? [];
  if (skipped.length > 0) {
    lines.push(`証拠に数えなかったもの: ${listSkipped(skipped, REWRITES_SHOWN)}`, "");
  }
  const evidenceRows = result.evidence.map(
    (file) =>
      `| ${cell(codePath(file.path))} | ${file.http === undefined ? file.kind : `${file.kind}：${formatHttpSummary(file.http)}`} | ${formatBytes(file.bytes)} | \`${file.sha256.slice(0, 12)}\` |`,
  );
  const tailBlock =
    !result.ok && result.failure.outputTail !== null && result.failure.outputTail.trim() !== ""
      ? [
          "",
          "<details><summary>出力の末尾</summary>",
          "",
          fence(result.failure.outputTail),
          "",
          "</details>",
        ]
      : [];
  const budget =
    maxChars -
    lines.join("\n").length -
    tailBlock.join("\n").length -
    retryBlock.join("\n").length -
    reproBlock.join("\n").length -
    200;
  if (evidenceRows.length > 0) {
    const shown: string[] = [];
    let used = 0;
    for (const row of evidenceRows) {
      if (used + row.length + 1 > budget) break;
      shown.push(row);
      used += row.length + 1;
    }
    lines.push("| ファイル | 種類 | 大きさ | SHA-256 |", "|---|---|---|---|", ...shown);
    if (shown.length < evidenceRows.length) {
      lines.push(
        "",
        `ほか ${evidenceRows.length - shown.length} 件（実行記録の evidence/ にあります）`,
      );
    }
  }
  const text = [...lines, ...tailBlock, ...retryBlock, ...reproBlock].join("\n");
  return text.length > maxChars ? `${text.slice(0, maxChars - 20)}\n\n（以下省略）` : text;
}
