/**
 * 作業役・評価役・検証ゲート・ベースの check・性能の比較・テストの品質の道具・現在の動作の記録し直し・
 * `okloom eval` の採点のコマンドを、Anthropic の sandbox-runtime（srt）で包む（docs/decisions.md「#348」「#372」「#383」）。
 * srt を呼ぶのはこのファイルだけ。外への書き込みと、許していない接続先への接続を、macOS は Seatbelt、Linux は bubblewrap と
 * ネットワーク名前空間とプロキシで止める。Windows のネイティブと、道具が足りない Linux では効かない理由を記録して、
 * いまの守り（hook・ゲート・認証情報を渡さない環境）だけで動く。
 *
 * 許す接続先は段ごとに決める。作業役と評価役の claude は Anthropic の API、作業役と setup とミューテーションはスタックパックの
 * レジストリと lock ファイルの取得先のホスト（lock-hosts.ts）、テストの品質の道具はパックがその道具に書いたレジストリ、どの段も設定の
 * `sandbox.allow`。書き込みは、コマンドの作業ディレクトリ・worktree・git の
 * 共通ディレクトリ（hooks と config を除く）・一時ディレクトリ・設定の `sandbox.allowWrite` と、claude の段は `~/.claude`。
 * 依存のキャッシュは、利用者の家に書かせず、実行ごとの場所に移す（sandbox-cache.ts。docs/decisions.md「#407」）。
 * observe は止めずに、止めるはずだった接続先と書き込みを記録する（Linux。macOS は接続先だけ）。
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { boundChild } from "./bounded-child.ts";
import type { Mode, SandboxOutsideStage, SandboxSettings } from "./config.ts";
import { HOOK_RECORDS_DIR } from "./config.ts";
import { markLeftOpen } from "./left-open.ts";
import {
  type LockFiles,
  type LockReader,
  type LockRecord,
  lockHosts,
  lockNotes,
  lockReaderOf,
  readLockFiles,
} from "./lock-hosts.ts";
import { isLink } from "./real-path.ts";
import { makeDirInside } from "./safe-write.ts";
import {
  type CacheStore,
  type CacheUse,
  type CacheVar,
  cacheRootOf,
  openCacheStore,
  RUNTIME_DIR_ENV,
  userCacheDir,
} from "./sandbox-cache.ts";
import {
  clueNote,
  cluesOf,
  type NetCounts,
  OUTSIDE,
  type OutsideProbe,
  readNetCounts,
  type SandboxClue,
  UNWRITABLE,
  withNetCounts,
} from "./sandbox-signs.ts";
import { scratchRoot } from "./scratch-dir.ts";
import type {
  CacheShare,
  PackCachedEnv,
  PackDownload,
  PackKnownFailure,
  StackPack,
} from "./stack-pack.ts";
import { GIT_DIR_FILES, worktreeOf } from "./worktree-guard.ts";

/** 包む段。claude の 2 つと、検証ゲートの 3 つ（ベースの check も check）、性能の比較、テストの品質の道具の 2 つ */
export const SANDBOX_STAGES = [
  "worker",
  "evaluator",
  "setup",
  "check",
  "e2e",
  "perf",
  "complexity",
  "mutation",
] as const;
export type SandboxStage = (typeof SANDBOX_STAGES)[number];

/**
 * claude（Claude Code）が動くのに要る接続先。出典：Claude Code「Enterprise network configuration」の
 * Network access requirements（https://code.claude.com/docs/en/network-config 。取得日 2026-12-21）。
 * モデルの呼び出し（api.anthropic.com）と、claude.ai のアカウントの認証とトークンの更新（claude.ai・platform.claude.com）
 */
export const CLAUDE_HOSTS = ["api.anthropic.com", "claude.ai", "platform.claude.com"] as const;

/** claude の段で書き込みを許す、利用者の Claude Code の場所のうち、書き換えさせないもの（設定・拡張・指示） */
const CLAUDE_PROTECTED = [
  "settings.json",
  "settings.local.json",
  "CLAUDE.md",
  "plugins",
  "commands",
  "agents",
  "skills",
  "hooks",
  "keybindings.json",
];

/**
 * claude の段で書き込みを許す、利用者の Claude Code の場所の中のディレクトリ。起動ごとに、その起動が使うものだけにする
 * （docs/decisions.md「#441」）。
 * - 会話の記録：`projects/<作業ディレクトリの名前>`。worktree は実行ごとに違うので、ほかの実行とほかのプロジェクトの記録は
 *   読むだけになる。名前は、作業ディレクトリのパスの英数字以外を `-` に置き換えたもの
 *   （https://code.claude.com/docs/en/sessions 、取得日 2026-12-25）。長いパスの名前は、作り方が文書にないので書かせない。
 *   名前が claude の決めたものとずれたときも、記録が残らないだけで、claude は動く（残ったかは transcriptSaved で確かめる）。
 *   前からあって、中に何かある場所は、この実行が作ったものでなければ書かせない（利用者のメモリなどかもしれない）
 * - 起動ごとの状態：`session-env/<起動の ID>`。ID はランナーが `--session-id` で決める
 * 作業役は、自分に許した場所そのものを別のものに置き換えうるので、起動のたびに確かめる。どちらかがリンクか、ディレクトリでなければ
 * ClaudePlaceError を投げ、claude を起動しない（人に回す）。リンクの行き先は許可に入れない。利用者が `projects` などの親をリンクに
 * しているときは、その中を使わない。
 * ほか（直下・`sessions`・`shell-snapshots` など）は読むだけにする。ログインの更新・設定のバックアップ・使った回数の記録は
 * 書けないが、claude は動く。
 * observe は止めないので確かめず、記録で「止めるはずだった」に数えない範囲としてだけ使う。
 * 作業役と評価役は同じディレクトリで動き、名前は claude が決めるので、`projects` の下は分けられない
 */
function claudeLaunchDirs(
  claudeDir: string,
  cwd: string,
  sessionId: string | undefined,
  enforce: boolean,
): string[] {
  const slug = realOrSelf(cwd).replace(/[^A-Za-z0-9]/g, "-");
  return [
    ...(slug.length <= PROJECT_NAME_MAX ? [["projects", slug] as const] : []),
    ...(sessionId === undefined ? [] : [["session-env", sessionId] as const]),
  ]
    .filter(([parent]) => !isLink(join(claudeDir, parent)))
    .map(([parent, name]) => join(claudeDir, parent, name))
    .filter((dir) => {
      if (enforce) assertRealDir(dir);
      return !enforce || ownLaunchDirs.has(dir) || !existsSync(dir) || isEmptyDir(dir);
    });
}
/** このプロセスが claude の起動のために作った場所。次の起動（やり直しの作業役・評価役）でも使う */
const ownLaunchDirs = new Set<string>();

/** claude が記録を書く場所が、別のものに置き換わっているか作れない。claude を起動せずに人に回す */
export class ClaudePlaceError extends Error {
  override name = "ClaudePlaceError";
}

/** あるなら、リンクではない本物のディレクトリか */
function assertRealDir(dir: string): void {
  if (!isLink(dir)) {
    const found = lstatSync(dir, { throwIfNoEntry: false });
    if (found === undefined || found.isDirectory()) return;
  }
  throw new ClaudePlaceError(
    `claude が記録を書く場所が、ふつうのディレクトリではありません（リンクか、別のものに置き換わっています）: ${dir} 。claude を起動せずに止めました。中身と行き先を確かめ、要らなければこの場所を消してから、もう一度動かしてください`,
  );
}

/** 起動の場所を作る。srt は、ない場所への許可を飛ばすので、先に作る */
function makeLaunchDirs(dirs: readonly string[]): void {
  for (const dir of dirs) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch (error) {
      assertRealDir(dir);
      throw new ClaudePlaceError(
        `claude が記録を書く場所を作れません: ${dir}（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
    assertRealDir(dir);
    ownLaunchDirs.add(dir);
  }
}

function isEmptyDir(dir: string): boolean {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

/**
 * claude がこの起動の会話の記録を残したか。記録の場所の名前は claude が決めるので、起動の ID のファイルを、名前に頼らずに
 * 探す（中身は読まない）
 */
export function transcriptSaved(env: NodeJS.ProcessEnv, sessionId: string): boolean {
  const projects = join(claudeHome(env), "projects");
  try {
    return readdirSync(projects).some((name) =>
      existsSync(join(projects, name, `${sessionId}.jsonl`)),
    );
  } catch {
    return false;
  }
}
/** これを超えると、claude は会話の記録の名前を切ってハッシュを足す */
const PROJECT_NAME_MAX = 200;

/**
 * claude の一時ファイルの置き場所を決める環境変数（https://code.claude.com/docs/en/env-vars 、取得日 2026-12-25）。
 * Unix では、その下の `claude-<ユーザー ID>/` を使う。起動ごとに空の場所に向け、終わったら消す
 */
const CLAUDE_TMPDIR_ENV = "CLAUDE_CODE_TMPDIR";

/**
 * 書かせない、利用者のふだんの claude の一時ファイルの場所（許した一時ディレクトリの中にあっても、どの段からも書かせない）。
 * 中から作らせないよう、create のときは、なければ作る。リンクの行き先には作らず、自分のリンクなら行き先だけを書かせない。
 * ほかの人のもの・ディレクトリでないもの・作れない場所は使わない
 */
export function claudeTempDirs(bases: readonly string[], uid: number, create: boolean): string[] {
  const found = bases.flatMap((base) => {
    try {
      if (create) mkdirSync(base, { recursive: true });
      const dir = join(realOrSelf(base), `claude-${uid}`);
      if (create && lstatSync(dir, { throwIfNoEntry: false }) === undefined) {
        mkdirSync(dir, { mode: 0o700 });
      }
      const own = lstatSync(dir, { throwIfNoEntry: false });
      if (own === undefined) return [dir];
      if (own.uid !== uid) return [];
      const target = isLink(dir) ? statSync(dir, { throwIfNoEntry: false }) : own;
      return target?.isDirectory() === true && target.uid === uid ? [realOrSelf(dir)] : [];
    } catch {
      return [];
    }
  });
  return [...new Set(found)];
}

/**
 * claude が、`--plugin-dir` のプラグイン（okloom）の hook を起動する前に作るディレクトリ。直下を読むだけにするので先に作る。
 * ないと hook を起動できず、作業役と評価役のツールがすべて止まる
 */
const PLUGIN_DATA_DIR = join("plugins", "data", "okloom-inline");

/**
 * git の共通ディレクトリの中で書き込みを許す場所。コミットに要る、オブジェクトと、Okloom のブランチ（`okloom/…`）とその記録
 * だけ。直下（設定・hook・まとめた参照）と、ほかのブランチ・タグ・リモートの参照は読むだけにする（docs/decisions.md「#438」）
 */
const GIT_WRITABLE = ["objects", "refs/heads/okloom", "logs/refs/heads/okloom"] as const;
/** 書ける objects の中で、読むだけにする場所。まとめたオブジェクトと、読み方を変えるファイル */
const GIT_OBJECTS_PROTECTED = ["objects/pack", "objects/info"] as const;
/**
 * git は空になったディレクトリを消し（pack-refs など）、消えると中で書けなくなるので、残すために置く空のディレクトリ
 * （git は . で始まる名前を参照と見なさず、fsck も何も言わない）
 */
const KEEP_DIR = ".okloom-keep";

/** 終わったときに中の名前空間の数を控える段（検証のコマンド。手がかりを読む） */
const COUNTED_STAGES: readonly SandboxStage[] = ["setup", "check", "e2e"];

/** 記録に残すコマンドの長さ */
const COMMAND_CHARS = 300;
/** 1 つのコマンドの記録に残す、止めた（止めるはずだった）操作の数 */
const DENIED_LIMIT = 50;
/** settle が、届かない印を起こし直すまでの間と、あきらめる安全の上限（ミリ秒） */
const MARK_RETRY_MS = 1_000;
const SETTLE_LIMIT_MS = 15_000;
/** srt の片付けを待つ安全の上限。終わらない片付けで、閉じる Issue と次に開く Issue を止めない（docs/decisions.md「#461」） */
const RELEASE_LIMIT_MS = 60_000;

/** run.json の sandbox の、1 つのコマンドの記録 */
export type SandboxCommandRecord = {
  readonly stage: SandboxStage;
  readonly command: string;
  /** sandboxed：包んで動かした。outside：設定や道具の都合でサンドボックスの外で動かした */
  readonly status: "sandboxed" | "outside";
  /** outside の理由 */
  readonly reason: string | null;
  /** enforce は止めた操作、observe は止めるはずだった操作（srt の違反の文） */
  readonly denied: readonly string[];
  /** 現在の動作の記録し直し（baseline-rounds.ts。#383）。止めた接続があれば、記録が正しいとは限らない */
  readonly rerecord?: true;
  /** 記録し直しで、経路がなくて届かなかった送信の数（Linux だけ。unrouted.ts）。0 なら省略。数を読めなければ null */
  readonly unrouted?: number | null;
  /** 記録し直しで、macOS のログを読めているかを確かめられなかった（enforce。確かめられたら省略。docs/decisions.md「#407」） */
  readonly unsettled?: true;
};

/** 使おうとした srt の版（docs/decisions.md「#382」） */
export type SrtUse = {
  /** 入っていた版。読み取れなければ null */
  readonly version: string | null;
  /** そのときの Okloom が確かめた版（SRT_VERSION） */
  readonly required: string;
};

/** run.json の sandbox（docs/decisions.md「#348」） */
export type SandboxRecord = {
  readonly mode: Mode;
  /** active：包んで動かした。unavailable：効かないのでサンドボックスの外で動かした（reason に理由）。off：設定で切っている */
  readonly status: "active" | "unavailable" | "off";
  readonly platform: string;
  readonly reason: string | null;
  /**
   * この OS と道具で srt を使おうとしたときの版（#382）。使おうとしていない（srt がない・効かない OS・道具が足りない）
   * ときと、この項目を足す前の記録では省略
   */
  readonly srt?: SrtUse;
  /** 段ごとに許した接続先 */
  readonly network: readonly { readonly stage: SandboxStage; readonly hosts: readonly string[] }[];
  /** 書き込みを許した場所（コマンドの作業ディレクトリと、claude の段の claude と hook の記録の場所のほか） */
  readonly writable: readonly string[];
  /**
   * 依存のキャッシュの置き場所を決める環境変数（#407）。moved：実行ごとの場所に移した。user：設定の sandbox.allowWrite が
   * 利用者の置き場所を許しているので移していない。この項目を足す前の記録では省略
   */
  readonly caches?: readonly { readonly env: string; readonly place: "moved" | "user" }[];
  /** lock ファイルの取得先から決めたこと（#421）。3 つとも空のときと、この項目を足す前の記録では省略 */
  readonly lock?: LockRecord;
  /**
   * 同じ okloom の実行の中で使えていた srt を、この実行では使えなかった（status は unavailable。違うときと、この項目を
   * 足す前の記録では省略。#461）
   */
  readonly lost?: true;
  /** okloom を動かしたディレクトリが、書き込みを許した場所の中にある（Linux。違うときと、この項目を足す前の記録では省略） */
  readonly cwdWritable?: true;
  readonly commands: readonly SandboxCommandRecord[];
  /** observe で、許していないのに接続した先 */
  readonly observedHosts: readonly string[];
  /** サンドボックスがあっても防げていないこと（docs/architecture.md 7 章） */
  readonly unverified: readonly string[];
};

/** 包んだコマンド。command を、env を足した環境でシェルで起動し、終わったら finish を呼ぶ */
export type WrappedCommand = {
  readonly command: string;
  /** コマンドの環境に足すもの（依存のキャッシュの置き場所。#407） */
  readonly env: Readonly<Record<string, string>>;
  finish(): void;
};

/** 1 つの段の、コマンドを包む口 */
export type CommandWrapper = {
  /** サンドボックスの中で動かすか。設定の sandbox.outside の段なら false（包まずに、サンドボックスの外で動かしたことだけを記録する） */
  readonly inside: boolean;
  /** 書ける場所を絞るか（enforce）。省略時は絞らない */
  readonly limitsWrites?: boolean;
  /** sessionId は、claude の起動の ID（`--session-id` に渡したもの）。claude の段だけ */
  wrap(command: string, launch?: { readonly sessionId?: string }): Promise<WrappedCommand>;
};

/** 段の許可に、起動ごとに足すもの */
export type WrapperExtra = {
  /** 足す接続先（パックがその道具に書いたレジストリ） */
  readonly hosts?: readonly string[];
  /** 足す書き込みの場所（性能の比較でベースのコミットを測る worktree） */
  readonly writable?: readonly string[];
  /** 現在の動作の記録し直し */
  readonly rerecord?: true;
  /**
   * 道具だけを動かす段（テストの品質の道具）で、空から始めて起動ごとに消す置き場所の環境変数（#372）。プロジェクトの
   * 依存も使う段では、足すとその変数だけ空になる
   */
  readonly toolCacheEnv?: readonly string[];
};

/** 依存のキャッシュを分け合うコマンドの範囲（#407）。wrapper で包んだコマンドが、release まで同じ置き場所を使う */
export type SandboxScope = SandboxSession & { release(): void };

export type SandboxSession = {
  readonly status: SandboxRecord["status"];
  /**
   * 段のコマンドを包む口。cwd はコマンドの作業ディレクトリ（書き込みを許す）。off・unavailable と、設定の
   * sandbox.outside の段は null（outside の段は、包まなかったことを記録する）
   */
  wrapper(stage: SandboxStage, cwd: string, extra?: WrapperExtra): CommandWrapper | null;
  /**
   * 依存のキャッシュを分け合う範囲を始める（#407）。base-setup は作業役の起動の前の setup だけが使い、release すると、
   * その後の段に渡す「元」になる。group は元からの写しで始め、release で消す。範囲を使わないコマンドは起動ごとの写しを使う
   */
  scope(kind: "base-setup" | "group"): SandboxScope;
  /**
   * 最後に包んだコマンドが落ちたとき、サンドボックスが止めたものと、出力のログ（logPath）に出た既知の印と手がかりから、
   * 直し方を書いた文を作る。止めた書き込みの記録がなければ、出力から書けなかった場所を推測する。心当たりがなければ、中で
   * 動いたことと確かめ方だけを書く（docs/decisions.md「#420」）。enforce の中で動かしたのでなければ null
   */
  failureNote(logPath: string): Promise<SandboxFailureNote | null>;
  /** 作業役に前もって伝える、サンドボックスの中では動かないもの（enforce で効いていて、当てはまる OS のときだけ） */
  workerNotes(): readonly string[];
  /** 包まずにサンドボックスの外で動かしたコマンドを記録する（中で動かない道具。スマホの OS ごとの E2E など） */
  outside(stage: SandboxStage, command: string, reason: string): void;
  /** 最後に包んだ記録し直しに、経路がなくて届かなかった送信の数を残す。数を読めなければ null（docs/decisions.md「#383」） */
  unrouted(count: number | null): void;
  record(): SandboxRecord;
  /**
   * ここまでに終わったコマンドの違反の記録が、遅れて届くのを待つ。macOS の記録は OS のログから届くので、止まると
   * 分かっている書き込みを印として起こし、印が届くのを待つ。印が届いても、OS のログにはじめから残らなかった違反は
   * 分からない。印を起動できないか届かなければ、防げていないことに残す。
   * ほかの OS と observe（macOS では書き込みの記録が出ない）では何もしない
   */
  settle(): Promise<void>;
  /**
   * 使えていた srt を使えなかったか（record の lost）を、ここで決める。承認判定の前に呼び、判定と run.json の値を同じに
   * する。呼ぶまでは、後からほかの Issue で使えたと分かれば変わる（docs/decisions.md「#461」）
   */
  decideLost(): void;
  /**
   * 終わりに 1 回。違反の記録を写してから、最後のセッションなら srt を片付ける。srt を片付けられなくても例外にせず、理由を
   * 返す。片付けたか、ほかのセッションが使っていれば null
   */
  close(): Promise<string | null>;
};

/** 中で落ちたコマンドの直し方。unsupported なら、サンドボックスの中では動かないと分かっている（作業役には直せない） */
export type SandboxFailureNote = {
  readonly text: string;
  readonly unsupported: boolean;
  /** 原因の心当たりがあるか。false なら、text は中で動いたことと確かめ方だけ */
  readonly known: boolean;
  /** 記録に残らない失敗の手がかり（sandbox-signs.ts）。検証ゲートがベースのコミットと比べる */
  readonly clues: readonly SandboxClue[];
};

/** 心当たりのない失敗に添える文 */
export const SANDBOX_UNKNOWN_FAILURE =
  "このコマンドは、サンドボックス（modes.sandbox が enforce）の中で動かしました。サンドボックスのために落ちたのかは分かりません。確かめるには、同じコミットで同じコマンドをサンドボックスの外（ふつうの端末）で動かしてください。外では通るなら、中では動かない道具です";

export type OpenSandboxOptions = {
  readonly mode: Mode;
  readonly settings: SandboxSettings;
  /** 作業役の worktree */
  readonly worktreeDir: string;
  /** worktree の中のプロジェクトのディレクトリ（絶対パス） */
  readonly projectAbs: string;
  /** git の共通ディレクトリ（絶対パス） */
  readonly gitCommonDir: string;
  readonly packs: readonly StackPack[];
  /** パックの lock ファイルを読む口（#421）。省略時は projectAbs のディスクの上のもの */
  readonly readLock?: LockReader;
  readonly env: NodeJS.ProcessEnv;
  /** 実行記録の置き場所。作業役と評価役の hook の記録（中の hooks/）だけを、中から書けるようにする */
  readonly runDir?: string;
  /** 前のセッションが残した依存のキャッシュの元を使う（`okloom eval` の採点。#407） */
  readonly reuseCache?: boolean;
  /** close で依存のキャッシュを消さずに残す（`okloom eval` の採点に渡すため。呼ぶ側が消す） */
  readonly keepCache?: boolean;
  /** observe で、許していない接続先に接続するたびに呼ぶ（`okloom init --commands --run` の案。docs/decisions.md「#374」） */
  readonly onObservedHost?: (host: string) => void;
  /** テスト用。省略時は process.platform */
  readonly platform?: NodeJS.Platform;
  /** テスト用。省略時は process.cwd() */
  readonly cwd?: string;
  /** テスト用に srt を差し替える。省略時は入っている srt を読み込む */
  readonly loadSrt?: () => Promise<Srt>;
  /** テスト用に、入っている srt の版を差し替える。省略時は installedSrtVersion */
  readonly srtVersion?: () => string | null;
  /** テスト用。サンドボックスの外の様子（手がかりの確かめ）を差し替える */
  readonly outside?: OutsideProbe;
  /** テスト用。settle が印を待つ安全の上限（ミリ秒） */
  readonly settleLimitMs?: number;
  /** テスト用。srt の片付けを待つ安全の上限（ミリ秒） */
  readonly releaseLimitMs?: number;
};

/** 作業役のコマンドから防げていないこと。enforce・observe の記録と docs/architecture.md 7 章に同じことを書く */
export const SANDBOX_UNVERIFIED = [
  "作業役のコマンドから、claude のログイン情報（~/.claude/.credentials.json と、claude のプロセスの環境変数）が読める（未確認（未対策）。サンドボックスのない形でも同じように読める。Linux で /proc/<PID>/environ から読めたことを確かめた。docs/decisions.md「#348」）",
  "ステージングの段は、クラウドの認証情報と接続先が要るので、サンドボックスの外で動く（作業役のコードを、ステージングの認証情報のある環境でビルドしてデプロイする）",
] as const;

/** macOS だけの、防げていないこと。サーバーを起動する check・E2E を中で動かすために許す（docs/decisions.md「#372」「#383」） */
export const SANDBOX_UNVERIFIED_MACOS =
  "macOS では、中のコマンドが、このマシンの localhost で動いているほかのサービス（開発用のデータベースなど）に接続できる。中で待ち受けたポートには外からも接続できる（Linux は段ごとに別の localhost なので届かない）。止めた操作が OS のログに残らず、記録が実際より少ないことがある。プロキシを使わない外への接続は、止めても見分けられないことがある。現在の動作の記録し直しで見分けられなければ、その失敗の動きが正解として残る（サンドボックスの外の CI や手元で okloom baseline を動かしていれば、食い違いで落ちる）";

/** Linux だけの、防げていないこと。段ごとに別の localhost があるため */
export const SANDBOX_UNVERIFIED_LINUX =
  "Linux では、中のコマンドが、このマシンの localhost で動いているサービスに接続しようとして失敗しても、つながらないふつうの失敗と見分けられず、止めた操作に残らない。現在の動作の記録し直しでも、その失敗の動きが正解として残りうる（サンドボックスの外の CI や手元で okloom baseline を動かしていれば、食い違いで落ちる。docs/decisions.md「#383」）";

/** okloom を動かしたディレクトリが、書き込みを許した場所の中にあるとき */
export const SANDBOX_CWD_WRITABLE =
  "okloom を動かしたディレクトリが、サンドボックスで書き込みを許した場所（一時ディレクトリか設定の sandbox.allowWrite）の中にあるので、守りが効いているかを確かめられません。プロジェクトを一時ディレクトリの外に置くか、sandbox.allowWrite からプロジェクトの場所を外してください";

/** settle の印を起動できなかったか、印が届かなかったとき */
const SANDBOX_UNSETTLED =
  "止めた操作の記録（macOS のログ）を読めているかを確かめられなかった。止めた操作は、記録より多いかもしれない";

/**
 * 誰でも中身を置ける（作業役が中身を外へ持ち出せる）ホスト。設定の sandbox.allow がこれを許すと、防げていないことに
 * 残して警告する（docs/decisions.md「#348」）
 */
export const BROAD_HOSTS = [
  "github.com",
  "gist.github.com",
  "api.github.com",
  "raw.githubusercontent.com",
  "gitlab.com",
  "bitbucket.org",
  "s3.amazonaws.com",
  "storage.googleapis.com",
  "blob.core.windows.net",
  "pastebin.com",
] as const;

/** 許した接続先のうち、誰でも中身を置けるホストに当たるもの */
export function broadAllowed(allow: readonly string[]): string[] {
  return allow.filter((entry) => {
    const host = entry.replace(/:\d{1,5}$/, "").toLowerCase();
    const suffix = host.startsWith("*.") ? host.slice(1) : null;
    return BROAD_HOSTS.some((broad) =>
      suffix === null ? broad === host : broad.endsWith(suffix) || `.${broad}` === suffix,
    );
  });
}

/** 使えていた srt を使えなくなったときの説明（#461） */
export const SANDBOX_LOST =
  "同じ okloom の実行の中では使えていたサンドボックスを、この Issue では使えず、包まずに動かしました";

/** enforce で、使えていた srt を使えなくなったので、何も動かさずに止めた。record は、包まずに動かしたとは書かない記録（#461） */
export class SandboxLostError extends Error {
  override name = "SandboxLostError";
  readonly record: SandboxRecord;
  constructor(record: SandboxRecord) {
    super(
      `同じ okloom の実行の中では使えていたサンドボックスを使えなくなったので、包まずには動かさず、ここで止めました: ${record.reason ?? "理由の記録なし"}`,
    );
    this.record = {
      ...record,
      unverified: record.unverified.filter((item) => item !== SANDBOX_LOST),
    };
  }
}

/** 防げていないこと（確かめていない版の srt・共通のもの・広すぎる許可） */
function unverifiedOf(
  settings: SandboxSettings,
  platform: NodeJS.Platform,
  srt: SrtUse | null,
): string[] {
  const version = srtVersionProblem(srt);
  return [
    ...(version === null ? [] : [version]),
    ...SANDBOX_UNVERIFIED,
    ...(platform === "darwin" ? [SANDBOX_UNVERIFIED_MACOS] : []),
    ...(platform === "linux" ? [SANDBOX_UNVERIFIED_LINUX] : []),
    ...broadAllowed(settings.allow).map(
      (host) =>
        `設定の sandbox.allow の ${host} は誰でも中身を置ける場所なので、作業役が中身を外に出せる`,
    ),
  ];
}

/** POSIX のシェルの 1 語に引用する */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/** 起動するプログラムと引数を、シェルに渡す 1 行にする（claude の起動を包むため） */
export function quoteArgv(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}

const HOST_PATTERN = /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/;

/** 文字列に書かれた URL のホスト（http・https） */
export function urlHostsIn(text: string): string[] {
  const hosts = new Set<string>();
  for (const match of text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?/g)) {
    const host = (match[1] ?? "").toLowerCase().replace(/\.$/, "");
    const entry = match[2] === undefined ? host : `${host}:${match[2]}`;
    if (HOST_PATTERN.test(entry)) hosts.add(entry);
  }
  return [...hosts].sort();
}

/**
 * スタックパックのレジストリ。プロジェクトにパックの lock ファイルがあれば、パックの既定のレジストリと、依存がレジストリの
 * ほかから取ってくるものの取得先を返す。lock ファイルの取得先のホスト（社内のミラーなど）は lockHosts が決める
 */
export function registryHosts(locks: LockFiles, packs: readonly StackPack[]): string[] {
  const hosts = new Set<string>();
  for (const pack of packs) {
    if (!usesPack(locks, pack)) continue;
    for (const host of pack.sandbox?.registries ?? []) hosts.add(host);
    for (const download of usedDownloads(locks, pack)) {
      for (const host of download.hosts) hosts.add(host);
    }
  }
  return [...hosts].sort();
}

/** プロジェクトに、パックの lock ファイルがあるか */
const usesPack = (locks: LockFiles, pack: StackPack): boolean =>
  (pack.sandbox?.lockFiles ?? []).some((file) => locks.has(file));

/** プロジェクトの lock ファイルの依存が、レジストリのほかから取ってくるもの */
function usedDownloads(locks: LockFiles, pack: StackPack): PackDownload[] {
  const texts = (pack.sandbox?.lockFiles ?? []).map((file) => locks.get(file) ?? "");
  return (pack.sandbox?.downloads ?? []).filter((download) =>
    texts.some((text) => text.includes(download.lockMarker)),
  );
}

/** 依存の道具が取ってくるもののうち、作業役の起動の前の setup にだけ許す取得先（#407） */
export function baseSetupHosts(locks: LockFiles, packs: readonly StackPack[]): string[] {
  const hosts = packs.flatMap((pack) =>
    usedDownloads(locks, pack).flatMap((download) => download.baseSetupHosts),
  );
  return [...new Set(hosts)].sort();
}

/**
 * 依存のキャッシュの置き場所のうち、実行ごとの場所に移すものと、決まった値で渡す環境変数（#407）。スタックパックの知識
 * （プロジェクトに lock ファイルがあるパックだけ）と、設定の sandbox.cacheEnv から決める。利用者の置き場所を設定の
 * sandbox.allowWrite が許しているもの（user）と、環境変数にパスでない値が入っているもの（道具ごとの特別な指定）は移さない
 */
export function cachePlan(options: {
  readonly locks: LockFiles;
  readonly packs: readonly StackPack[];
  readonly cacheEnv: readonly string[];
  readonly allowed: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): {
  readonly moved: readonly CacheVar[];
  readonly user: readonly string[];
  readonly fixedEnv: Readonly<Record<string, string>>;
} {
  const { locks, packs, allowed, env, platform } = options;
  const used = packs.filter((pack) => usesPack(locks, pack));
  const known: { env: string; share: CacheShare; userDir: string | null }[] = used.flatMap((pack) =>
    [
      ...(pack.sandbox?.caches ?? []),
      ...usedDownloads(locks, pack).flatMap((download) => download.caches),
    ].map((cache) => ({
      env: cache.env,
      share: cache.share,
      userDir: platform === "darwin" ? cache.userDir.darwin : cache.userDir.linux,
    })),
  );
  for (const name of options.cacheEnv) known.push({ env: name, share: "copy", userDir: null });
  const moved: CacheVar[] = [];
  const user: string[] = [];
  const seen = new Set<string>();
  for (const cache of known) {
    if (seen.has(cache.env)) continue;
    seen.add(cache.env);
    const value = env[cache.env];
    if (value !== undefined && value !== "" && !isAbsolute(value)) continue;
    const dir = userCacheDir(cache.env, cache.userDir, env, platform);
    if (dir !== null && allowed.some((root) => isInsidePath(realOrSelf(dir), root))) {
      user.push(cache.env);
    } else moved.push({ env: cache.env, share: cache.share, userDir: dir });
  }
  return { moved, user, fixedEnv: Object.assign({}, ...used.map((pack) => pack.sandbox?.env)) };
}

/**
 * サンドボックスの中で動かすときだけ渡す環境変数（スタックパックの insideEnv。#407。lock ファイルの取得先から決まる
 * cachedEnv。#421）。利用者の環境に関係する指定があれば、それを優先して渡さない
 */
export function insideEnvOf(
  packs: readonly StackPack[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cachedEnv: readonly PackCachedEnv[] = [],
): Record<string, string> {
  return Object.fromEntries(
    [
      ...packs
        .flatMap((pack) => pack.sandbox?.insideEnv ?? [])
        .filter((item) => (item.platforms as readonly string[]).includes(platform)),
      ...cachedEnv,
    ]
      .filter((item) => [item.name, ...item.unless].every((name) => (env[name] ?? "") === ""))
      .map((item) => [item.name, item.value]),
  );
}

/** claude の接続先。ANTHROPIC_BASE_URL（LLM のゲートウェイ）があれば、そのホストも */
export function claudeHosts(env: NodeJS.ProcessEnv): string[] {
  const hosts = new Set<string>(CLAUDE_HOSTS);
  for (const host of urlHostsIn(env.ANTHROPIC_BASE_URL ?? "")) hosts.add(host);
  return [...hosts].sort();
}

/** 段ごとに許す接続先 */
export function stageHosts(
  stage: SandboxStage,
  parts: {
    readonly claude: readonly string[];
    readonly registries: readonly string[];
    readonly allow: readonly string[];
  },
): string[] {
  const claude = stage === "worker" || stage === "evaluator" ? parts.claude : [];
  // ミューテーションの道具はプロジェクトの環境でテストを動かし、依存をそろえ直すことがある（uv run など）
  const registries =
    stage === "worker" || stage === "setup" || stage === "mutation" ? parts.registries : [];
  return [...new Set([...claude, ...registries, ...parts.allow])].sort();
}

/** 効かない理由。効くなら null */
export function unsupportedReason(platform: NodeJS.Platform): string | null {
  if (platform === "linux" || platform === "darwin") return null;
  if (platform === "win32") {
    return "Windows のネイティブでは効きません（srt の Windows 対応はアルファで、管理者による導入が要るため。WSL2 の中なら Linux として効きます）";
  }
  return `この OS（${platform}）では効きません（srt が対応するのは macOS と Linux）`;
}

/**
 * 実体のパス。worktree-guard.ts と同じく native で、シンボリックリンク・Windows の短い名前・大文字小文字の違いを解く
 * （比べる 2 つのパスの書き方をそろえる）。まだない場所は、ある所までの親を解いて残りを足す
 */
function realOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realOrSelf(parent), basename(path));
  }
}

/** 利用者の Claude Code の場所。claude と同じく、環境変数 CLAUDE_CONFIG_DIR があればそこ */
function claudeHome(env: NodeJS.ProcessEnv): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  return realOrSelf(dir === undefined || dir === "" ? join(homedir(), ".claude") : resolve(dir));
}

/**
 * git の共通ディレクトリの中の、書き込みを許す場所。まだない場所は作る（srt は、ない場所への許可を飛ばす）。参照を reftable で
 * 持つリポジトリでは、参照の場所は reftable/ だけで、refs/heads は git が置いた目印のファイルなので、触らない
 */
export function gitWritable(common: string): string[] {
  const reftable = join(common, "reftable");
  const names = existsSync(reftable)
    ? GIT_WRITABLE.filter((name) => !/^(?:refs|logs)\//.test(name))
    : GIT_WRITABLE;
  const dirs = names.map((name) => join(common, name));
  for (const dir of [...dirs, ...GIT_OBJECTS_PROTECTED.map((name) => join(common, name))]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const dir of dirs.slice(1)) mkdirSync(join(dir, KEEP_DIR), { recursive: true });
  return existsSync(reftable) ? [...dirs, reftable] : dirs;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function isInsidePath(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * srt で包んだ `true` を起動できなかったときの理由。ユーザー名前空間で権限を持てない失敗（Ubuntu 24.04 以降の AppArmor。
 * sysctl の kernel.apparmor_restrict_unprivileged_userns と、bwrap の中の名前空間から権限を外すプロファイル
 * bwrap-userns-restrict）なら、原因と直し方を添える（docs/decisions.md「#348」）
 */
export function probeFailureReason(code: number | null, stderr: string): string {
  const last = stderr.trim().split("\n").pop() ?? "";
  const base = `srt でコマンドを起動できません（終了コード ${code}: ${last}）`;
  if (!/userns|setgroups|uid_map|capabilit/i.test(stderr)) return base;
  return `${base}。ユーザー名前空間で権限を持てません。Ubuntu 24.04 以降の AppArmor が止めています（sysctl の kernel.apparmor_restrict_unprivileged_userns と、/etc/apparmor.d/bwrap-userns-restrict のプロファイル）。直し方は docs/guide の「サンドボックス」`;
}

/** srt の違反の文が伝える、止めた操作 */
type DeniedOperation = {
  readonly kind: "connect" | "write" | "other";
  /** 接続先。接続でないか、文に接続先がなければ null */
  readonly host: string | null;
  /** ファイルのパス（`..` は畳む）。対象がパスでなければ null */
  readonly path: string | null;
};

/** macOS のカーネルの文の頭。プロセス名（実行ファイルの名前なので `/` は入らない）には空白や括弧も入る */
const MAC_DENIAL = /^[^/]*?\(\d+\) deny\(\d+\) (?=\S)/;
/** ポートの待ち受け。接続ではない */
const LISTEN_OPERATION = /^network-(bind|inbound)/;

/**
 * 違反の文を、操作の種類と対象に分ける。操作の位置は srt の文の形で決まっているので、パスやプロセス名の中の文字では
 * 見分けない（docs/decisions.md「#401」）。srt 0.0.83 の文の形は次の 3 つ。
 * - macOS のカーネル：`<プロセス名>(<PID>) deny(<数字>) <操作> [対象]`
 * - Linux の見張り：`deny <syscall> <絶対パス>`（書き込みだけ。パスは文の終わりまで）
 * - プロキシ（どの OS も）：`deny network-outbound <ホスト>:<ポート> (<理由>)`
 * 1 つに決められない文と、どれでもない文は other（記録には残し、接続と書き込みには数えない）
 */
function readDenied(line: string): DeniedOperation {
  const other: DeniedOperation = { kind: "other", host: null, path: null };
  const head = MAC_DENIAL.exec(line)?.[0];
  const mac = head !== undefined;
  const rest = mac ? line.slice(head.length) : /^deny (.*)$/.exec(line)?.[1];
  if (rest === undefined) return other;
  // プロセス名そのものがカーネルの文の形をしていると、どちらが操作か決められない
  if (mac && MAC_DENIAL.test(rest)) return other;
  const [, operation = "", target = ""] = /^(\S+)\s*(.*)$/.exec(rest) ?? [];
  if (operation.startsWith("network")) {
    if (LISTEN_OPERATION.test(operation)) return other;
    const host = /^[A-Za-z0-9.*:[\]-]+/.exec(target)?.[0] ?? null;
    return { kind: "connect", host, path: null };
  }
  const path = target.startsWith("/") ? posix.normalize(target) : null;
  const isWrite = mac ? operation.startsWith("file-write") : path !== null;
  return { kind: isWrite ? "write" : "other", host: null, path };
}

/**
 * Okloom が使う srt の API の形（srt 0.0.83 の型定義から写した、使う部分だけ）。srt は任意の peerDependency で、
 * 型チェックの時に入っているとは限らないので、型を import しない
 */
type SrtConfig = {
  network: { allowedDomains: string[]; deniedDomains: string[]; allowLocalBinding?: boolean };
  filesystem: { disabled?: boolean; denyRead: string[]; allowWrite: string[]; denyWrite: string[] };
};
type SrtAsk = (params: {
  host: string;
  port?: number;
}) => Promise<boolean | { allow: false; reason: string }>;
type Manager = {
  initialize(config: SrtConfig, ask?: SrtAsk, enableLogMonitor?: boolean): Promise<void>;
  isSupportedPlatform(): boolean;
  checkDependencies(): { warnings: string[]; errors: string[] };
  wrapWithSandbox(
    command: string,
    binShell?: string,
    customConfig?: Partial<SrtConfig>,
    abortSignal?: AbortSignal,
    options?: { commandId?: string; commandText?: string },
  ): Promise<string>;
  registerCommandNetworkLists(commandId: string, lists: { allowedDomains: string[] }): void;
  unregisterCommandNetworkLists(commandId: string): void;
  getSandboxViolationStore(): {
    getViolationsForCommand(command: string): Violation[];
    /** 足されるたびに、いま持っている全件（最新の 100 件まで）を渡す。返すのは解除の関数 */
    subscribe(listener: (violations: Violation[]) => void): () => void;
  };
  getConfig(): SrtConfig | undefined;
  updateConfig(config: SrtConfig): void;
  cleanupAfterCommand(): void;
  reset(): Promise<void>;
};
type Violation = { line: string; encodedCommand?: string };
export type Srt = { SandboxManager: Manager };

/** プロセスに 1 つの srt。並べて進める Issue のセッションで分け合う */
type Shared = {
  readonly manager: Manager;
  readonly mode: Mode;
  readonly srt: SrtUse;
  readonly sessions: Set<SessionState>;
  denied: Set<string>;
};

type SessionState = {
  observedHosts: Set<string>;
  onObservedHost?: ((host: string) => void) | undefined;
};

/**
 * srt を始められなかった理由。srt は、この OS と道具で使おうとしたときだけ。manager は、読み込めたときと、前の片付けが
 * 終わらずに始めなかったとき（片付けている srt）だけ
 */
type StartFailure = {
  readonly reason: string;
  readonly srt: SrtUse | null;
  readonly manager?: Manager | undefined;
};

/**
 * いま使っている srt と、その利用者（開いている途中のものも数える）。最後の利用者が外れたら片付ける。片付けと次の開始が
 * どの順番で重なっても、利用者のいる srt は片付けず、片付けの途中の srt は使わない（docs/decisions.md「#461」）
 */
type SharedUse = {
  readonly users: Set<object>;
  readonly started: Promise<Shared | StartFailure>;
};
let current: SharedUse | null = null;
/** 前の srt の片付けの終わり。失敗しても、次に開くものは始め直す（使えるかは開くときに確かめる）。終わらない間は始めない */
let released: Promise<void> = Promise.resolve();
/** 最後に片付け始めた srt */
let releasing: Manager | undefined;
/** このプロセスで一度は包めた srt。ここにあるのに包めなければ、環境のせいではない */
const workedManagers = new WeakSet<Manager>();

/** 終わりを、上限まで待つ。上限を過ぎたら false。失敗は投げる */
async function endsWithin(work: Promise<void>, limitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), limitMs);
  });
  try {
    return await Promise.race([work.then(() => true as const), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** 前の片付けが終わってから始める。上限までに終わらなければ、重ねて始めずに、使えないことにする */
async function startAfter(
  before: Promise<void>,
  limitMs: number,
  srt: () => SrtUse,
  start: () => Promise<Shared | StartFailure>,
): Promise<Shared | StartFailure> {
  if (await endsWithin(before, limitMs)) return start();
  return {
    reason: `前の Issue のサンドボックスの片付けが ${limitMs / 1000} 秒を過ぎても終わらないので、srt を始められません`,
    srt: srt(),
    manager: releasing,
  };
}

/** 利用者として加わる。待たずに数えるので、この後にほかの利用者が外れても片付かない */
function joinShared(
  user: object,
  start: (before: Promise<void>) => Promise<Shared | StartFailure>,
): SharedUse {
  current ??= { users: new Set(), started: start(released) };
  current.users.add(user);
  return current;
}

/**
 * 利用者から外れ、最後の 1 件なら片付けの終わりを上限まで待つ。同じ利用者が 2 回外れても、1 回と数える。片付けられなくても
 * 例外にせず、その理由を返す（この Issue の結末は決まっている）
 */
async function leaveShared(use: SharedUse, user: object, limitMs: number): Promise<string | null> {
  if (!use.users.delete(user) || use.users.size > 0) return null;
  // 片付けの終わりを控えてから待つ。ここまでの間に、ほかの利用者は加われない
  current = null;
  const done = use.started.then((srt) => {
    if ("reason" in srt) return undefined;
    releasing = srt.manager;
    return srt.manager.reset();
  });
  // 前の片付けが終わらずに始められなかったときは、その片付けの終わりを引き続き待たせる
  const before = released;
  released = done.catch(() => {}).then(() => before);
  try {
    if (await endsWithin(done, limitMs)) return null;
  } catch (error) {
    // 途中まで片付けた srt の残りが、CLI を終わらせないことがある
    markLeftOpen();
    return `サンドボックスの片付けに失敗しました: ${messageOf(error)}`;
  }
  markLeftOpen();
  return `サンドボックスの片付けが ${limitMs / 1000} 秒を過ぎても終わらないので、待つのをやめました`;
}

/** openSandbox が使う SandboxManager の関数。1 つでもなければ、形の違う版として使わない */
const MANAGER_METHODS = [
  "initialize",
  "isSupportedPlatform",
  "checkDependencies",
  "wrapWithSandbox",
  "registerCommandNetworkLists",
  "unregisterCommandNetworkLists",
  "getSandboxViolationStore",
  "getConfig",
  "updateConfig",
  "cleanupAfterCommand",
  "reset",
] as const satisfies readonly (keyof Manager)[];

/**
 * srt は任意の peerDependency（#348）。npm の okloom には入れず、サンドボックスを使う人だけが入れる。
 * srt 0.0.83 が使う zod 3 に、Okloom の使い方では届かない脆弱性の警告が出るため（docs/decisions.md「#348」）。
 * 版は packages/cli/package.json の peerDependencies と同じにする（sandbox.test.ts が確かめる）
 */
export const SRT_PACKAGE = "@anthropic-ai/sandbox-runtime";
export const SRT_VERSION = "0.0.83";

/** 確かめた版の srt を入れる（入れ直す）コマンド */
const installCommand = (version: string): string => `npm install ${SRT_PACKAGE}@${version}`;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function isModuleNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

/**
 * 使おうとした srt の版が、Okloom の確かめた版と同じだと言えないときの説明（入っている版・確かめた版・入れ直すコマンド）。
 * 同じか、使おうとしていなければ null。包んで動かしたときにも、使えなかったときにも合う文にする（#382）
 */
export function srtVersionProblem(srt: SrtUse | null | undefined): string | null {
  if (srt === null || srt === undefined || srt.version === srt.required) return null;
  const state =
    srt.version === null
      ? `入っている sandbox-runtime の版を読み取れません（Okloom が確かめた版は ${srt.required}）`
      : `入っている sandbox-runtime は ${srt.version} で、Okloom が確かめた ${srt.required} と版が違います`;
  return `${state}。この版で守りが効くかは確かめていません。okloom と同じ場所に \`${installCommand(srt.required)}\` で入れ直してください`;
}

/**
 * srt を読み込めなかったときの理由。入っていなければ入れ方を添える。installed は入っている版で、確かめた版と違うなら
 * （中の部品が見つからないだけなので）入っていないとは言わない
 */
export function srtLoadProblem(error: unknown, installed: string | null = null): string {
  if (isModuleNotFound(error) && (installed === null || installed === SRT_VERSION)) {
    return `${SRT_PACKAGE} が入っていません。サンドボックスを使うには、okloom と同じ場所に \`${installCommand(SRT_VERSION)}\` で入れてください（入れると npm audit に zod の警告が出ます。docs/guide の「サンドボックス」）`;
  }
  return `${SRT_PACKAGE} を読み込めません: ${messageOf(error)}`;
}

/**
 * 入っている srt の版（読み込まずに package.json から読む）。入っていないか読み取れなければ null。from は探し始める場所（テスト用）
 */
export function installedSrtVersion(from: string = import.meta.url): string | null {
  try {
    const path = createRequire(from).resolve(`${SRT_PACKAGE}/package.json`);
    const version = JSON.parse(readFileSync(path, "utf8")).version;
    // 端末と PR に出すので、版の形でない文字列は読み取れなかったことにする
    return typeof version === "string" && /^\d[0-9A-Za-z.+-]{0,63}$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

/**
 * srt が入っているか・版が合うか・入れ方の案内（`okloom ready` と `okloom init --commands`。docs/decisions.md「#374」）。
 * Okloom は何も入れない。brief は 1 行だけ
 */
export function srtGuide(options: {
  readonly installed: string | null;
  readonly platform: NodeJS.Platform;
  readonly brief: boolean;
}): string {
  const { installed, platform, brief } = options;
  const state =
    installed === null
      ? "入っていない"
      : installed === SRT_VERSION
        ? `${installed} が入っている`
        : `${installed} が入っている（Okloom が使う ${SRT_VERSION} と版が違う）`;
  if (brief) {
    return `サンドボックス（modes.sandbox。いまは off）: sandbox-runtime は${installed === null ? "" : " "}${state}。入れ方と説明は okloom init --commands で示す\n`;
  }
  const lines = [`サンドボックスの sandbox-runtime（${SRT_PACKAGE}）: ${state}`];
  const unsupported = unsupportedReason(platform);
  if (unsupported !== null) lines.push(`  ${unsupported}`);
  if (installed !== SRT_VERSION) {
    const spec = `${SRT_PACKAGE}@${SRT_VERSION}`;
    lines.push(
      `  使うなら、okloom と同じ場所に入れる（Okloom は入れない${unsupported === null ? "" : "。効く環境で入れる"}）。okloom の入れ方に合わせて、どれか 1 つ:`,
      `    npm install ${spec}`,
      `    npm install -g ${spec}`,
      `    npx --package=okloom --package=${spec} okloom run`,
      `  入れると zod 3 も入り、npm audit に zod の警告（GHSA-mrhx-c7xc-m3w5）が出る。srt ${SRT_VERSION} が使う zod 3 に`,
      "  直った版がないため。Okloom が使う部分は zod で何も検証しないので、脆弱な検証に入力は届かない",
    );
  }
  return `${lines.join("\n")}\n`;
}

async function loadSrt(): Promise<Srt> {
  return (await import(SRT_PACKAGE)) as Srt;
}

/** srt の入っている場所（書き換えさせない。srt の README の注意） */
function packageDirs(): string[] {
  const dirs = [dirname(dirname(fileURLToPath(import.meta.url)))];
  try {
    const require = createRequire(import.meta.url);
    dirs.push(dirname(dirname(require.resolve(SRT_PACKAGE))));
  } catch {
    // 見つからなければ、読み込みの段で効かない理由になる
  }
  return dirs.map(realOrSelf);
}

async function startShared(
  mode: Mode,
  deny: readonly string[],
  platform: NodeJS.Platform,
  load: () => Promise<Srt>,
  readVersion: () => string | null,
): Promise<Shared | StartFailure> {
  const use: SrtUse = { version: readVersion(), required: SRT_VERSION };
  let manager: Manager;
  try {
    manager = (await load()).SandboxManager;
  } catch (error) {
    const missing = isModuleNotFound(error) && use.version === null;
    return { reason: srtLoadProblem(error, use.version), srt: missing ? null : use };
  }
  const failed = (reason: string, srt: SrtUse | null): StartFailure => ({ reason, srt, manager });
  try {
    const lacking = MANAGER_METHODS.filter((name) => typeof manager?.[name] !== "function");
    if (lacking.length > 0) throw new Error(`${lacking.join("・")} がありません`);
    if (!manager.isSupportedPlatform()) {
      return failed("srt がこの環境に対応していません", null);
    }
    const deps = manager.checkDependencies();
    if (deps.errors.length > 0) {
      return failed(
        `srt に要る道具が足りません（${deps.errors.join("、")}）。Linux は bubblewrap・socat・ripgrep を入れてください`,
        null,
      );
    }
  } catch (error) {
    return failed(srtUseProblem(error), use);
  }
  const state: Shared = { manager, mode, srt: use, sessions: new Set(), denied: new Set(deny) };
  try {
    await manager.initialize(
      {
        network: {
          allowedDomains: [],
          deniedDomains: [...deny],
          // サーバーを起動するコマンドのため。Linux は段ごとに別の localhost があり、いつも待ち受けできる
          ...(platform === "darwin" ? { allowLocalBinding: true } : {}),
        },
        filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
      },
      async ({ host, port }) => {
        if (state.mode !== "observe") {
          return { allow: false, reason: "Okloom のサンドボックスで許していない接続先" };
        }
        const entry = port === undefined || port === 443 || port === 80 ? host : `${host}:${port}`;
        for (const session of state.sessions) {
          session.observedHosts.add(entry);
          session.onObservedHost?.(entry);
        }
        return true;
      },
      true,
    );
  } catch (error) {
    return failed(`srt を始められません: ${messageOf(error)}`, use);
  }
  return state;
}

/** srt の呼び出しが例外になったときの理由 */
const srtUseProblem = (error: unknown): string => `srt を使えません: ${messageOf(error)}`;

/** 何もしない、包まない記録を返すセッション */
function plainSession(
  mode: Mode,
  status: "off" | "unavailable",
  platform: NodeJS.Platform,
  reason: string | null,
  settings: SandboxSettings,
  srt: SrtUse | null = null,
  /** 同じプロセスで一度は包めた srt か。後から包めたと分かることもあるので、記録するときに見る */
  worked: () => boolean = () => false,
): SandboxSession {
  const record: SandboxRecord = {
    mode,
    status,
    platform,
    reason,
    ...(srt === null ? {} : { srt }),
    network: [],
    writable: [],
    commands: [],
    observedHosts: [],
    unverified: status === "off" ? [] : unverifiedOf(settings, platform, srt),
  };
  let lost: boolean | null = null;
  return {
    status,
    wrapper: () => null,
    scope() {
      return { ...this, release: () => {} };
    },
    failureNote: async () => null,
    workerNotes: () => [],
    outside: () => {},
    unrouted: () => {},
    record: () =>
      (lost ?? worked())
        ? { ...record, lost: true, unverified: [SANDBOX_LOST, ...record.unverified] }
        : record,
    settle: async () => {},
    decideLost: () => {
      lost ??= worked();
    },
    close: async () => null,
  };
}

/**
 * srt は、中のコマンドの TMPDIR をこの場所に向けるが、なければ作らない。一時ディレクトリを使うコマンド（E2E など）が
 * 落ちないように、包む前に作る。作れなければ、いままでどおり中のコマンドの失敗として出る（docs/decisions.md「#432」）
 */
function srtTmpdir(): string {
  return process.env.CLAUDE_CODE_TMPDIR || process.env.CLAUDE_TMPDIR || "/tmp/claude";
}

function ensureSrtTmpdir(): void {
  if (process.platform === "win32") return;
  try {
    mkdirSync(srtTmpdir(), { recursive: true });
  } catch {
    // 中のコマンドが使わなければ困らない
  }
}

/** 確かめのコマンドの安全の上限 */
const PROBE_TIMEOUT_MS = 60_000;

/** 包んだコマンドを 1 回動かし、終わるまで待つ。終了コードと標準エラーを返す（効くかの確かめ） */
/** 起動できなければ started が false（作業ディレクトリがないなど） */
function runProbe(
  command: string,
  cwd: string,
): Promise<{ started: boolean; code: number | null; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["ignore", "ignore", "pipe"],
      detached: process.platform !== "win32",
    });
    let stderr = "";
    void boundChild(child, {
      timeoutMs: PROBE_TIMEOUT_MS,
      onStderr: (chunk) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
      },
    }).then((end) =>
      resolvePromise({
        started: end.spawnError === null,
        code: end.exitCode,
        stderr: end.spawnError ?? stderr,
      }),
    );
  });
}

/**
 * 1 回の実行（Issue 1 件）のサンドボックスを開く。モードが off なら何もしない。効かなければ理由を持った
 * unavailable のセッションを返す（srt の失敗では例外を投げない）
 */
export async function openSandbox(options: OpenSandboxOptions): Promise<SandboxSession> {
  const platform = options.platform ?? process.platform;
  const { mode, settings } = options;
  if (mode === "off") return plainSession(mode, "off", platform, null, settings);
  const unsupported = unsupportedReason(platform);
  if (unsupported !== null)
    return plainSession(mode, "unavailable", platform, unsupported, settings);

  const user = {};
  const limitMs = options.releaseLimitMs ?? RELEASE_LIMIT_MS;
  const readVersion = options.srtVersion ?? installedSrtVersion;
  const use = joinShared(user, (before) =>
    startAfter(
      before,
      limitMs,
      () => ({ version: readVersion(), required: SRT_VERSION }),
      () => startShared(mode, settings.deny, platform, options.loadSrt ?? loadSrt, readVersion),
    ),
  );
  /** srt を使わないことにして、利用者から外れる。片付けられなかった理由は、使えなかった理由を隠さないように捨てる */
  const leave = (): Promise<string | null> => leaveShared(use, user, limitMs);
  try {
    const srt = await use.started;
    /** 一度も包めていない srt なら、どの理由で使えなくても、初めから使えない機械と同じに扱う */
    const worked = (): boolean => srt.manager !== undefined && workedManagers.has(srt.manager);
    const unusable = async (reason: string): Promise<SandboxSession> => {
      await leave();
      return plainSession(mode, "unavailable", platform, reason, settings, srt.srt, worked);
    };
    if ("reason" in srt) return await unusable(srt.reason);
    if (srt.mode !== mode) {
      return await unusable(
        `同じ実行の中で、ほかの Issue がサンドボックスを ${srt.mode} で動かしています`,
      );
    }
    return await openShared(options, srt, unusable, leave);
  } catch (error) {
    await leave();
    throw error;
  }
}

/** 動いている srt で、セッションを開く。unusable は srt を使えなかったとき、release はセッションを閉じるときに呼ぶ */
async function openShared(
  options: OpenSandboxOptions,
  srt: Shared,
  unusable: (reason: string) => Promise<SandboxSession>,
  release: () => Promise<string | null>,
): Promise<SandboxSession> {
  const platform = options.platform ?? process.platform;
  const { mode, settings } = options;
  const newDeny = settings.deny.filter((host) => !srt.denied.has(host));
  if (newDeny.length > 0) {
    for (const host of newDeny) srt.denied.add(host);
    try {
      const current = srt.manager.getConfig();
      if (current !== undefined) {
        srt.manager.updateConfig({
          ...current,
          network: { ...current.network, deniedDomains: [...srt.denied] },
        });
      }
    } catch (error) {
      return unusable(srtUseProblem(error));
    }
  }

  const common = realOrSelf(options.gitCommonDir);
  const temps = [...new Set([tmpdir(), "/tmp", ...(platform === "darwin" ? ["/private/tmp"] : [])])]
    .filter((dir) => existsSync(dir))
    .map(realOrSelf);
  const allowedByUser = settings.allowWrite.map((path) =>
    realOrSelf(isAbsolute(expandHome(path)) ? expandHome(path) : resolve(options.projectAbs, path)),
  );
  const writable = [
    realOrSelf(options.worktreeDir),
    ...gitWritable(common),
    ...temps,
    ...allowedByUser,
  ];
  const locks = readLockFiles(options.packs, options.readLock ?? lockReaderOf(options.projectAbs));
  const fromLock = lockHosts({
    locks,
    packs: options.packs,
    broad: (host) => broadAllowed([host]).length > 0,
    settings,
  });
  const plan = cachePlan({
    locks,
    packs: options.packs,
    cacheEnv: settings.cacheEnv,
    allowed: allowedByUser,
    env: options.env,
    platform,
  });
  const insideEnv = insideEnvOf(options.packs, options.env, platform, fromLock.cachedEnv);
  const caches: CacheStore = openCacheStore({
    root: cacheRootOf(realOrSelf(options.worktreeDir)),
    vars: plan.moved,
    fixedEnv: plan.fixedEnv,
    reuse: options.reuseCache === true,
  });
  const uid = process.getuid?.();
  const ownTmp = options.env[CLAUDE_TMPDIR_ENV] ?? "";
  // worktree や、中のコマンドの一時ディレクトリなどがその中にあるとき（claude の中から Okloom を動かしたときなど）は、
  // 止めると何も書けないので外す
  const claudeTemps = (
    uid === undefined
      ? []
      : claudeTempDirs(
          ["/tmp", ...(ownTmp === "" ? [] : [resolve(ownTmp)])],
          uid,
          mode === "enforce",
        )
  ).filter(
    (dir) =>
      ![
        options.worktreeDir,
        common,
        ...allowedByUser,
        tmpdir(),
        srtTmpdir(),
        ...(options.runDir === undefined ? [] : [options.runDir]),
      ].some((path) => isInsidePath(realOrSelf(path), dir)),
  );
  const denyWrite = [
    join(common, "hooks"),
    join(common, "config"),
    ...GIT_OBJECTS_PROTECTED.map((name) => join(common, name)),
    // ランナーの git の一時ファイル（#446）。clone が一時ディレクトリの中にあっても書かせない
    scratchRoot(common),
    ...packageDirs(),
    // 許した一時ディレクトリの中に worktree があっても、キャッシュの元は書かせない
    caches.base,
    ...claudeTemps,
  ];
  const cwdWritable =
    platform === "linux" &&
    mode === "enforce" &&
    writable.some((root) => isInsidePath(realOrSelf(options.cwd ?? process.cwd()), root));
  const claudeDir = claudeHome(options.env);
  // 実行記録のうち、中から書けるのは hook の記録だけ（#439）。srt はまだない場所への許可を飛ばすので、先に作る。
  // claude の場所は、起動ごとに足す（claudeLaunchDirs。#441）
  const claudeWritable =
    options.runDir === undefined
      ? []
      : [realOrSelf(makeDirInside(options.runDir, HOOK_RECORDS_DIR))];
  const claudeDenyWrite = CLAUDE_PROTECTED.map((name) => join(claudeDir, name));

  const parts = {
    claude: claudeHosts(options.env),
    registries: [...registryHosts(locks, options.packs), ...fromLock.hosts],
    allow: settings.allow.filter((host) => !srt.denied.has(host)),
  };
  const baseOnlyHosts = [
    ...new Set([...baseSetupHosts(locks, options.packs), ...fromLock.record.baseSetupOnly]),
  ].filter((host) => !srt.denied.has(host) && !parts.registries.includes(host));
  const network = SANDBOX_STAGES.map((stage) => ({ stage, hosts: stageHosts(stage, parts) }));
  /** 段ごとに、起動のときに足した接続先（パックがその道具に書いたレジストリ） */
  const extraHosts = new Map<SandboxStage, Set<string>>();
  const state: SessionState = {
    observedHosts: new Set(),
    onObservedHost: options.onObservedHost,
  };
  type Entry = {
    stage: SandboxStage;
    command: string;
    status: "sandboxed" | "outside";
    reason: string | null;
    id: string | null;
    roots: string[];
    denies: string[];
    /** 止めた操作（接続・書き込み・そのほかの順）。それぞれ DENIED_LIMIT 件まで */
    denied: readonly [Set<string>, Set<string>, Set<string>];
    rerecord?: boolean;
    /** 終わった後に起こした印が届いた */
    settled?: boolean;
    unrouted?: number | null;
    /** 終わったときの、中の名前空間の数（Linux の enforce。sandbox-signs.ts） */
    counts?: NetCounts | null;
  };
  const entries: Entry[] = [];

  const scopeOf = (stage: SandboxStage, cwd: string, extra: readonly string[]) => {
    const claude = stage === "worker" || stage === "evaluator";
    const worktrees = [options.worktreeDir, cwd, ...extra]
      .map(worktreeOf)
      .filter((found) => found !== null)
      .filter((found) => found.commonDir === common);
    const gitDirs = [...new Set(worktrees.map((found) => found.gitDir))];
    return {
      roots: [
        realOrSelf(cwd),
        ...extra.map(realOrSelf),
        ...writable,
        ...gitDirs,
        ...(claude ? claudeWritable : []),
      ],
      denies: [
        ...denyWrite,
        ...new Set(worktrees.map((found) => join(found.root, ".git"))),
        ...gitDirs.flatMap((dir) => GIT_DIR_FILES.map((name) => join(dir, name))),
        ...(claude ? claudeDenyWrite : []),
      ],
    };
  };
  const noDenied = (): Entry["denied"] => [new Set(), new Set(), new Set()];
  /** macOS の記録には、止めても道具が動く操作が多く入る。それに埋もれないよう、接続と書き込みを先に残す */
  const deniedOf = (entry: Entry): string[] =>
    entry.denied.flatMap((lines) => [...lines]).slice(0, DENIED_LIMIT);
  const isKept = (entry: Entry, line: string): boolean => {
    const { path } = readDenied(line);
    if (path === null) return true;
    // 開いたディレクトリからの相対の操作は、Linux の見張りがパスを決められない（許した一時ディレクトリの中などで、
    // 実際には止めていない）ので数えない
    if (path.startsWith("/proc/self/fd/")) return false;
    return isBlocked(entry, path);
  };
  const isBlocked = (entry: Entry, path: string): boolean => {
    // Linux の見張りは、起動ごとに許した範囲の中の書き込みも報告する。範囲の外か、書き換えさせない場所だけを残す
    const inDeny = entry.denies.some((root) => isInsidePath(path, root));
    return inDeny || !entry.roots.some((root) => isInsidePath(path, root));
  };

  // srt は違反を全体で最新の 100 件しか持たないので、押し出される前に、足されるたびに起動ごとに控える
  // （docs/decisions.md「#372」）
  let store: ReturnType<Manager["getSandboxViolationStore"]>;
  const seen = new WeakSet<Violation>();
  /** srt の起動の印（encodedCommand）から、このセッションの起動か settle の印。どちらでもなければ null */
  const owners = new Map<string, Entry | (() => void) | null>();
  /** settle が待っている印（起動の ID → 届いたときに呼ぶ） */
  const marks = new Map<string, () => void>();
  const ownerOf = (violation: Violation): Entry | (() => void) | null => {
    const key = violation.encodedCommand;
    if (key === undefined) return null;
    const known = owners.get(key);
    if (known !== undefined) return known;
    const isOf = (id: string) => store.getViolationsForCommand(id).includes(violation);
    const mark = [...marks].find(([id]) => isOf(id));
    const owner = mark?.[1] ?? entries.find((entry) => entry.id !== null && isOf(entry.id)) ?? null;
    owners.set(key, owner);
    return owner;
  };
  const onViolations = (violations: Violation[]): void => {
    // 新しいものは後ろに足される。見たものに当たるまで後ろから戻る
    const fresh: Violation[] = [];
    for (let i = violations.length - 1; i >= 0; i--) {
      const violation = violations[i];
      if (violation === undefined || seen.has(violation)) break;
      seen.add(violation);
      fresh.unshift(violation);
    }
    for (const violation of fresh) {
      const owner = ownerOf(violation);
      if (typeof owner === "function") owner();
      else if (owner !== null && isKept(owner, violation.line)) {
        const { line } = violation;
        const lines = owner.denied[deniedHost(line) !== null ? 0 : isDeniedWrite(line) ? 1 : 2];
        if (lines.size < DENIED_LIMIT) lines.add(line);
      }
    }
  };
  let unsubscribe: () => void;
  try {
    store = srt.manager.getSandboxViolationStore();
    unsubscribe = store.subscribe(onViolations);
  } catch (error) {
    return unusable(srtUseProblem(error));
  }
  let closed = false;
  let settled = true;
  const settle = async (): Promise<void> => {
    if (platform !== "darwin" || mode !== "enforce" || closed) return;
    if (!entries.some((entry) => entry.status === "sandboxed")) return;
    try {
      await readUpToNow();
    } catch {
      // 印を起こせなかった。記録を読めているかを確かめられなかったことにして、片付けは続ける（#461）
      settled = false;
    }
  };
  /** OS のログを、いままでに止めた分まで読む。読めたかを settled に残す */
  const readUpToNow = async (): Promise<void> => {
    const waiting = [...entries];
    const limit = Date.now() + (options.settleLimitMs ?? SETTLE_LIMIT_MS);
    let arrived = false;
    const ids: string[] = [];
    let wake = (): void => {};
    const arrive = (): void => {
      arrived = true;
      wake();
    };
    // OS のログを読み始める前の印は届かないことがあるので、届くまで印を起こし直す
    while (!arrived && Date.now() < limit) {
      const id = randomBytes(16).toString("base64url");
      const path = join(common, `okloom-sandbox-mark-${id}`);
      marks.set(id, arrive);
      ids.push(id);
      const command = await srt.manager.wrapWithSandbox(
        `: > ${shellQuote(path)}`,
        undefined,
        { filesystem: { denyRead: [], allowWrite: [], denyWrite: [common] } },
        undefined,
        { commandId: id, commandText: "okloom-sandbox-mark" },
      );
      // 落ちた実行は close の前に worktree を消すので、印は消えない場所で動かす
      const { started } = await runProbe(command, common);
      srt.manager.cleanupAfterCommand();
      rmSync(path, { force: true });
      // 起動できなければ印は起きないので、待たずに、確かめられなかったことにする
      if (arrived || !started) break;
      await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(
          resolvePromise,
          Math.max(0, Math.min(MARK_RETRY_MS, limit - Date.now())),
        );
        wake = () => {
          clearTimeout(timer);
          resolvePromise();
        };
      });
    }
    for (const id of ids) marks.delete(id);
    settled = arrived;
    if (arrived) for (const entry of waiting) entry.settled = true;
  };

  // 効くかを確かめる（Ubuntu の AppArmor などで、道具がそろっていても起動できないことがある）
  let probe: string;
  try {
    probe = await srt.manager.wrapWithSandbox("true", undefined, {
      filesystem: { denyRead: [], allowWrite: [realOrSelf(options.worktreeDir)], denyWrite: [] },
    });
  } catch (error) {
    unsubscribe();
    return unusable(srtUseProblem(error));
  }
  const probed = await runProbe(probe, options.worktreeDir);
  if (probed.code !== 0) {
    unsubscribe();
    return unusable(probeFailureReason(probed.code, probed.stderr));
  }
  srt.sessions.add(state);
  workedManagers.add(srt.manager);

  /** cache は、範囲の置き場所。なければ起動ごとに作って消す */
  const wrapperIn = (
    stage: SandboxStage,
    cwd: string,
    extra: WrapperExtra,
    cache: (() => CacheUse) | null,
    baseSetup: boolean,
  ): CommandWrapper => {
    /** 起動 1 回の置き場所。複雑さの道具は、プロジェクトの依存を使わない */
    const openCaches = (
      inside: boolean,
    ): { uses: CacheUse[]; env: Record<string, string>; done: () => void } => {
      const own: CacheUse[] = [];
      const uses: CacheUse[] = [];
      // 利用者の実行中の場所には書けず、ソケットにもつながらない。外で動かす段には渡さない（docs/decisions.md「#420」）
      if (inside && (options.env[RUNTIME_DIR_ENV] ?? "") !== "") {
        const use = caches.runtime();
        own.push(use);
        uses.push(use);
      }
      if (stage !== "complexity" && plan.moved.length > 0) {
        const use = cache === null ? caches.open("use") : cache();
        if (cache === null) own.push(use);
        uses.push(use);
      }
      const names = [
        ...(extra.toolCacheEnv ?? []),
        ...(inside && (stage === "worker" || stage === "evaluator") ? [CLAUDE_TMPDIR_ENV] : []),
      ];
      if (names.length > 0) {
        const use = caches.empty(names);
        own.push(use);
        uses.push(use);
      }
      return {
        uses,
        env: Object.assign({ ...plan.fixedEnv }, ...uses.map((use) => use.env)),
        done: () => {
          for (const use of own) use.release();
        },
      };
    };
    if ((settings.outside as readonly string[]).includes(stage)) {
      return {
        inside: false,
        wrap: async (command) => {
          const opened = openCaches(false);
          entries.push({
            stage,
            command: command.slice(0, COMMAND_CHARS),
            status: "outside",
            reason: `設定の sandbox.outside に ${stage as SandboxOutsideStage} があるのでサンドボックスの外で動かしました`,
            id: null,
            roots: [],
            denies: [],
            denied: noDenied(),
          });
          return { command, env: opened.env, finish: opened.done };
        },
      };
    }
    const added = [...(extra.hosts ?? []), ...(baseSetup ? baseOnlyHosts : [])].filter(
      (host) => !srt.denied.has(host),
    );
    extraHosts.set(stage, new Set([...(extraHosts.get(stage) ?? []), ...added]));
    const hosts = [
      ...new Set([...(network.find((n) => n.stage === stage)?.hosts ?? []), ...added]),
    ];
    return {
      inside: true,
      limitsWrites: mode === "enforce",
      wrap: async (command, launch = {}) => {
        const id = randomBytes(16).toString("base64url");
        if (mode === "enforce") ensureSrtTmpdir();
        const claude = stage === "worker" || stage === "evaluator";
        const launchDirs = claude
          ? claudeLaunchDirs(claudeDir, cwd, launch.sessionId, mode === "enforce")
          : [];
        if (claude && mode === "enforce") {
          makeLaunchDirs(launchDirs);
          mkdirSync(join(claudeDir, PLUGIN_DATA_DIR), { recursive: true });
        }
        const opened = openCaches(true);
        const counters =
          mode === "enforce" && platform === "linux" && COUNTED_STAGES.includes(stage)
            ? caches.runtime()
            : null;
        const countsFile = counters === null ? null : join(counters.dir, "net");
        try {
          const scope = scopeOf(stage, cwd, [
            ...(extra.writable ?? []),
            ...opened.uses.map((use) => use.dir),
            ...(counters === null ? [] : [counters.dir]),
          ]);
          // リンクを解かずに、確かめたパスのまま許す
          scope.roots.push(...launchDirs);
          const wrapped = await srt.manager.wrapWithSandbox(
            countsFile === null ? command : withNetCounts(command, shellQuote(countsFile)),
            undefined,
            {
              // observe は止めずに記録だけを残す
              filesystem:
                mode === "observe"
                  ? { disabled: true, denyRead: [], allowWrite: [], denyWrite: [] }
                  : { denyRead: [], allowWrite: scope.roots, denyWrite: scope.denies },
            },
            undefined,
            { commandId: id, commandText: command.slice(0, COMMAND_CHARS) },
          );
          // srt が許可を組み立てた後も、同じ場所のままか
          if (mode === "enforce") for (const dir of launchDirs) assertRealDir(dir);
          if (hosts.length > 0)
            srt.manager.registerCommandNetworkLists(id, { allowedDomains: hosts });
          const entry: Entry = {
            stage,
            command: command.slice(0, COMMAND_CHARS),
            status: "sandboxed",
            reason: null,
            id,
            ...scope,
            denied: noDenied(),
            rerecord: extra.rerecord === true,
          };
          entries.push(entry);
          return {
            command: wrapped,
            env: { ...insideEnv, ...opened.env },
            finish: () => {
              srt.manager.unregisterCommandNetworkLists(id);
              srt.manager.cleanupAfterCommand();
              if (countsFile !== null) entry.counts = readNetCounts(countsFile);
              counters?.release();
              opened.done();
            },
          };
        } catch (error) {
          counters?.release();
          opened.done();
          throw error;
        }
      },
    };
  };

  const session: SandboxSession = {
    status: "active",
    wrapper: (stage, cwd, extra = {}) => wrapperIn(stage, cwd, extra, null, false),
    scope(kind) {
      const baseSetup = kind === "base-setup";
      // 番号は範囲を始めた順に取る。同時に使う範囲のうち、先に始めたものがほかの段と同じパスで動く
      const slot = caches.reserve();
      let use: CacheUse | null = null;
      const cache = (): CacheUse => {
        use ??= caches.open(baseSetup ? "base" : "use", slot);
        return use;
      };
      return {
        ...session,
        // 範囲の中で始めた範囲は、外の範囲と同じ置き場所を使う（外の範囲が終わるときに片付く）
        scope() {
          return { ...this, release: () => {} };
        },
        wrapper: (stage, cwd, extra = {}) => wrapperIn(stage, cwd, extra, cache, baseSetup),
        release: () => (use === null ? slot.free() : use.release()),
      };
    },
    async failureNote(logPath) {
      if (mode !== "enforce") return null;
      await settle();
      const entry = entries.at(-1);
      if (entry === undefined || entry.status === "outside") return null;
      const log = readLog(logPath);
      const known = knownFailuresIn(log, options.packs, platform);
      const unsupported = known.filter((item) => item.effect === "unsupported");
      // 中では動かないと分かっていれば、止めた操作からの推測は添えない
      if (unsupported.length > 0) {
        return {
          text: unsupported.map((item) => item.message).join("。"),
          unsupported: true,
          known: true,
          clues: [],
        };
      }
      const denied = deniedNote(
        deniedOf(entry),
        baseOnlyHosts,
        unwritableIn(log)
          .filter((path) => isBlocked(entry, realOrSelf(path)))
          .filter((path) => !(options.outside ?? OUTSIDE).isSocket(path)),
      );
      const clues = await cluesOf(
        log.replace(TERMINAL_CONTROL, ""),
        entry.counts ?? null,
        options.outside,
      );
      const notes = [
        ...known.map((item) => item.message),
        ...(denied === null ? [] : [denied]),
        // 許していない取得先と読めない lock ファイルは、接続を止めたときだけ、心当たりとして添える
        ...(deniedCounts(deniedOf(entry)).hosts.length === 0
          ? []
          : lockNotes({ ...fromLock.record, baseSetupOnly: [] })),
        ...(clues.length === 0 ? [] : [clueNote(clues)]),
      ];
      return {
        text: notes.length === 0 ? SANDBOX_UNKNOWN_FAILURE : notes.join("。"),
        unsupported: false,
        known: notes.length > 0,
        clues,
      };
    },
    workerNotes: () =>
      mode !== "enforce"
        ? []
        : options.packs
            .flatMap((pack) => pack.sandbox?.knownFailures ?? [])
            .filter((item) => item.platform === platform)
            .flatMap((item) => (item.workerNote === undefined ? [] : [item.workerNote])),
    outside(stage, command, reason) {
      entries.push({
        stage,
        command: command.slice(0, COMMAND_CHARS),
        status: "outside",
        reason,
        id: null,
        roots: [],
        denies: [],
        denied: noDenied(),
      });
    },
    unrouted(count) {
      const entry = entries.findLast((e) => e.rerecord === true);
      if (entry !== undefined) entry.unrouted = count;
    },
    record() {
      return {
        mode,
        status: "active",
        platform,
        reason: null,
        srt: srt.srt,
        network: network.map(({ stage, hosts }) => ({
          stage,
          hosts: [...new Set([...hosts, ...(extraHosts.get(stage) ?? [])])].sort(),
        })),
        writable,
        caches: [
          ...plan.moved.map((v) => ({ env: v.env, place: "moved" as const })),
          ...plan.user.map((env) => ({ env, place: "user" as const })),
        ],
        ...(lockNotes(fromLock.record).length === 0 ? {} : { lock: fromLock.record }),
        ...(cwdWritable ? { cwdWritable: true as const } : {}),
        commands: entries.map((entry) => ({
          stage: entry.stage,
          command: entry.command,
          status: entry.status,
          reason: entry.reason,
          denied: deniedOf(entry),
          ...(entry.rerecord === true ? { rerecord: true as const } : {}),
          ...(entry.unrouted === undefined || entry.unrouted === 0
            ? {}
            : { unrouted: entry.unrouted }),
          ...(platform === "darwin" &&
          mode === "enforce" &&
          entry.rerecord === true &&
          entry.status === "sandboxed" &&
          entry.settled !== true
            ? { unsettled: true as const }
            : {}),
        })),
        observedHosts: [...state.observedHosts].sort(),
        unverified: [
          ...unverifiedOf(settings, platform, srt.srt),
          ...(settled ? [] : [SANDBOX_UNSETTLED]),
        ],
      };
    },
    settle,
    // 包めているので、決めることはない
    decideLost: () => {},
    async close() {
      if (closed) return null;
      await settle();
      closed = true;
      srt.sessions.delete(state);
      try {
        unsubscribe();
      } catch {
        // 形の違う版の srt でも、利用者から必ず外れる
      }
      if (options.keepCache !== true) {
        try {
          caches.remove();
        } catch {
          // 片付けられなくても結末は変えない（okloom clean が消す）
        }
      }
      return release();
    },
  };
  return session;
}

function readLog(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** 中で落ちたコマンドの出力に出た、落ちると分かっているものの印（スタックパックの knownFailures。#407） */
export function knownFailuresIn(
  output: string,
  packs: readonly StackPack[],
  platform: NodeJS.Platform,
): PackKnownFailure[] {
  const text = output.replace(TERMINAL_CONTROL, "");
  return packs
    .flatMap((pack) => pack.sandbox?.knownFailures ?? [])
    .filter((item) => item.platform === platform)
    .filter((item) => new RegExp(item.pattern, "m").test(text));
}

/** 記録に書く、書き込みを止めた場所の数 */
const PLACES_LIMIT = 5;

/**
 * 止めた書き込みのうち家の中のものを、道具の置き場所の単位（`~/.cache/<名前>`・`~/.<名前>` など）にまとめる。
 * 公開されるコメントにも書くので、利用者の名前の入る絶対パスと、家の外のパスは書かない
 */
export function deniedPlaces(denied: readonly string[], home: string = homedir()): string[] {
  return homePlaces(
    denied.flatMap((line) => {
      const { kind, path } = readDenied(line);
      return kind === "write" && path !== null ? [path] : [];
    }),
    home,
  );
}

/** 色などの端末の制御 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 端末の制御の始まりは制御文字
const TERMINAL_CONTROL = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * 落ちたコマンドの出力で、書けないときの文（sandbox-signs.ts）と同じ行に出た、家の中の絶対パス。止めた操作の記録は欠けることが
 * あるので、案内の文を作るときだけに使う。出力は作業役のコードが自由に書けるので、合否・承認判定・記録には使わない
 */
export function unwritableIn(output: string, home: string = homedir()): string[] {
  const homes = [...new Set([home, realOrSelf(home)])];
  const found = new Set<string>();
  for (const raw of output.split(/\r?\n/)) {
    if (!UNWRITABLE.test(raw)) continue;
    const line = raw.replace(TERMINAL_CONTROL, "");
    for (const root of homes) {
      const prefix = `${root}/`;
      for (let at = line.indexOf(prefix); at >= 0; at = line.indexOf(prefix, at + 1)) {
        // 別のパスの途中（/mnt/home/… など）は数えない
        if (/[\p{L}\p{N}_./~-]/u.test(line[at - 1] ?? " ")) continue;
        const rest = /^[\p{L}\p{N}_.@+/-]+/u.exec(line.slice(at + prefix.length))?.[0] ?? "";
        // 文の終わりの点と、ディレクトリの終わりの区切りは、パスに含めない
        const path = posix.normalize(`${home}/${rest}`).replace(/[./]+$/, "");
        if (isInsidePath(path, home) && path !== home) found.add(path);
      }
    }
  }
  return [...found];
}

function homePlaces(paths: readonly string[], home: string): string[] {
  const places = new Set<string>();
  for (const path of paths) {
    if (!isInsidePath(path, home) || path === home) continue;
    const parts = path.slice(home.length + 1).split("/");
    const depth =
      parts[0] === ".cache" || parts[0] === ".config"
        ? 2
        : (parts[0] === ".local" && ["share", "state"].includes(parts[1] ?? "")) ||
            (parts[0] === "Library" && parts[1] === "Caches")
          ? 3
          : 1;
    places.add(`~/${parts.slice(0, depth).join("/")}`);
  }
  return [...places].slice(0, PLACES_LIMIT);
}

/**
 * 落ちたコマンドで止めた操作から、作業役と人の両方に分かる直し方の文を作る。家の中の止めた書き込みが記録になければ、
 * 出力から読んだ、書けなかったパス（unwritable）で補う。心当たりがなければ null
 */
export function deniedNote(
  denied: readonly string[],
  baseOnlyHosts: readonly string[],
  unwritable: readonly string[] = [],
): string | null {
  const { hosts } = deniedCounts(denied);
  const isBaseOnly = (host: string): boolean =>
    baseOnlyHosts.includes(host) || baseOnlyHosts.includes(host.replace(/:\d+$/, ""));
  const baseOnly = hosts.filter(isBaseOnly);
  const others = hosts.filter((host) => !isBaseOnly(host));
  const recorded = deniedPlaces(denied);
  const places = recorded.length > 0 ? recorded : homePlaces(unwritable, homedir());
  const list = (items: readonly string[]): string => items.map((i) => `\`${i}\``).join("、");
  const notes = [
    ...(baseOnly.length === 0
      ? []
      : [
          `サンドボックスが取得を止めました（${list(baseOnly)}）。誰でも中身を置ける取得先なので、作業役の起動の前の setup にだけ許し、作業役のコードが動いた後の段には許していません。ブラウザや git の依存など、ここから取るものを足したり版を変えたりしたときに起きます。作業役は、依存を元に戻して完了条件を満たせるならそうしてください。変える必要があるなら、人が依存の変更だけを先にベースのブランチに入れて、Issue をもう一度動かしてください`,
        ]),
    ...(others.length === 0
      ? []
      : [
          `サンドボックスが、許していない接続先への接続を止めました（${list(others)}）。要る接続先なら（依存のレジストリなら、道具の設定に書いた URL のホストか、その転送先です）、ここに出た名前をそのまま、人が設定の sandbox.allow に足してください`,
        ]),
    ...(places.length === 0
      ? []
      : [
          `${recorded.length > 0 ? "サンドボックスが、家のディレクトリへの書き込みを止めました" : "出力によると、家のディレクトリに書けませんでした。サンドボックスが止めたのかもしれません"}（${list(places)}。落ちた原因とは限りません）。依存のキャッシュなら、その道具の置き場所を決める環境変数の名前を、人が設定の sandbox.cacheEnv に足すと、実行ごとの場所に移ります。利用者の場所に書かせてよいなら sandbox.allowWrite に足してください`,
        ]),
    ...(denied.some((line) => line.includes("com.apple.trustd"))
      ? [
          "サンドボックスが、macOS の証明書の確かめ（trustd）への接続を止めました（落ちた原因とは限りません）。証明書の検証で落ちているなら、証明書のファイルを自分で読む設定（`SSL_CERT_FILE` など）がその道具にあれば使ってください。なければ、人がその段を設定の sandbox.outside に足すとサンドボックスの外で動きます",
        ]
      : []),
  ];
  return notes.length === 0 ? null : notes.join("。");
}

const STAGE_LABELS: Record<SandboxStage, string> = {
  worker: "作業役",
  evaluator: "評価役",
  setup: "setup",
  check: "check",
  e2e: "E2E",
  perf: "性能の比較",
  complexity: "複雑さの道具",
  mutation: "ミューテーションの道具",
};

/** いつも動くとは限らない段。PR の本文には、動かしたときだけ許した接続先を書く */
const OPTIONAL_STAGES: readonly SandboxStage[] = ["perf", "complexity", "mutation"];

/** 承認判定の規則 sandbox_outside に渡す、enforce のサンドボックスの外で動かしたコマンド */
export function sandboxOutsideItems(record: SandboxRecord | null | undefined): string[] {
  if (record === null || record === undefined) return [];
  if (record.mode !== "enforce" || record.status !== "active") return [];
  return record.commands
    .filter((c) => c.status === "outside")
    .map((c) => `${c.stage}: ${c.command}（${c.reason ?? "理由の記録なし"}）`);
}

/**
 * 承認判定の規則 sandbox_unverified に渡す、確かめられなかったこと。
 * - enforce で使おうとした srt の版の問題（#382）。効いたかどうかではなく版だけで決める：違う版で壊れて使えなかったときを
 *   通すと、違う版で動いたときより守りが弱いのに自動マージへ進む
 * - enforce で、同じ実行の中で使えていた srt を使えなかった（#461）
 * - Linux の enforce で、okloom を動かしたディレクトリが書き込みを許した場所の中にある
 * - 現在の動作の記録し直しの間に止めた接続（#383）。つながらないときの動きが正解として残り、同じように止まる
 *   検証ゲートの差分テストでは見つからない。経路のない送信は observe でも届かないので、observe でも数える
 * - 記録し直しの間に止めた接続があったかを確かめられなかった（Linux はカーネルの数、macOS は OS のログ）
 */
export function sandboxUnverifiedItems(record: SandboxRecord | null | undefined): string[] {
  if (record === null || record === undefined) return [];
  const version = record.mode === "enforce" ? srtVersionProblem(record.srt) : null;
  return [
    ...(version === null ? [] : [version]),
    ...(record.mode === "enforce" && record.lost === true ? [SANDBOX_LOST] : []),
    ...(record.cwdWritable === true ? [SANDBOX_CWD_WRITABLE] : []),
    ...blockedRerecordItems(record),
  ];
}

function blockedRerecordItems(record: SandboxRecord): string[] {
  const rerecords = record.commands.filter((c) => c.rerecord === true);
  const hosts =
    record.mode === "enforce" ? deniedCounts(rerecords.flatMap((c) => c.denied)).hosts : [];
  const unrouted = rerecords.reduce((sum, c) => sum + (c.unrouted ?? 0), 0);
  const why =
    "つながらないときの動きを、現在の動作の正解として記録したかもしれません。要る接続先なら設定の sandbox.allow に足してください";
  const unknown = (cause: string): string =>
    `現在の動作の記録し直しの間に止めた接続があったかを確かめられませんでした（${cause}）。つながらないときの動きを正解として記録していないか、記録の差分を確かめてください`;
  return [
    ...(hosts.length === 0
      ? []
      : [
          `現在の動作の記録し直しの間に、許していない接続先への接続を止めました（${hosts.join("、")}）。${why}`,
        ]),
    ...(unrouted === 0
      ? []
      : [
          `現在の動作の記録し直しの間に、プロキシを使わない接続が外に届きませんでした（送信 ${unrouted} 件。接続先は分かりません）。${why}（プロキシの環境変数を見ない接続は、許しても届きません）`,
        ]),
    ...(rerecords.some((c) => c.unrouted === null) ? [unknown("カーネルの数を読めない")] : []),
    ...(rerecords.some((c) => c.unsettled === true)
      ? [unknown("macOS のログを読めているかが分からない")]
      : []),
  ];
}

/** 止めた操作のうち、接続先と書き込みの数。macOS の記録に入る、止めても道具が動く操作は数えない */
export function deniedCounts(denied: readonly string[]): {
  readonly hosts: string[];
  readonly writes: number;
} {
  return {
    hosts: [...new Set(denied.map(deniedHost).filter((h): h is string => h !== null))],
    writes: denied.filter(isDeniedWrite).length,
  };
}

/**
 * 止めた書き込みの違反の文か。macOS の記録には、書き込みでも接続でもない操作（sysctl-read・mach-lookup など。止めても
 * 道具はふつう動く）も入るので、それは数えない
 */
export function isDeniedWrite(line: string): boolean {
  return readDenied(line).kind === "write";
}

/** 止めた接続の違反の文から、接続先を取り出す（接続でないか、文に接続先がなければ null） */
export function deniedHost(line: string): string | null {
  return readDenied(line).host;
}

/**
 * 効かない理由の中の手元のパスを隠す。srt の例外の文（「…が見つからない。/home/… から」など）に入る。直し方に書く
 * /etc と /proc のパスは残す。元の文は run.json にある（#382）
 */
function hidePaths(reason: string): string {
  return reason
    .replaceAll(homedir(), "/~")
    .replace(
      /(?<![\w.~:/-])(?:file:\/\/)?(?:\/?[A-Za-z]:[\\/]|\/(?!etc\/|proc\/))[^\s'"`（）]+/g,
      "（手元のパス）",
    );
}

/**
 * PR の本文の節。公開されるので、手元のパス（書き込みを許した場所・止めたファイルのパス）は書かず、数と接続先だけを書く
 */
export function formatSandboxSection(record: SandboxRecord): string {
  const lines = ["### サンドボックス", ""];
  if (record.status === "unavailable") {
    lines.push(
      `- モード ${record.mode}。この環境（${record.platform}）では効かないので、いまの守り（hook・検証ゲート・認証情報を渡さない環境）だけで動かしました: ${hidePaths(record.reason ?? "理由の記録なし")}`,
    );
  } else {
    lines.push(`- モード ${record.mode}（${record.platform}）`);
    for (const { stage, hosts } of record.network) {
      if (OPTIONAL_STAGES.includes(stage) && !record.commands.some((c) => c.stage === stage))
        continue;
      lines.push(
        `- 許した接続先（${STAGE_LABELS[stage]}）：${hosts.length === 0 ? "なし" : hosts.map((h) => `\`${h}\``).join("、")}`,
      );
    }
    const cachesAt = (place: "moved" | "user"): string =>
      (record.caches ?? [])
        .filter((c) => c.place === place)
        .map((c) => `\`${c.env}\``)
        .join("、");
    if (cachesAt("moved") !== "") {
      lines.push(`- 依存のキャッシュ：実行ごとの場所に移しました（${cachesAt("moved")}）`);
    }
    if (cachesAt("user") !== "") {
      lines.push(
        `- 依存のキャッシュ：設定の sandbox.allowWrite が許しているので、利用者の場所をそのまま使いました（${cachesAt("user")}。中のコマンドが書いたものを、ほかの実行と利用者の道具も使います）`,
      );
    }
    lines.push(...lockNotes(record.lock).map((note) => `- ${note}`));
    const sandboxed = record.commands.filter((c) => c.status === "sandboxed");
    const outside = record.commands.filter((c) => c.status === "outside");
    lines.push(
      `- 包んで動かしたコマンド ${sandboxed.length} 件、サンドボックスの外で動かしたコマンド ${outside.length} 件`,
    );
    for (const c of outside) {
      lines.push(
        `  - ${STAGE_LABELS[c.stage]}：\`${c.command}\`（${c.reason ?? "理由の記録なし"}）`,
      );
    }
    const denied = record.commands.flatMap((c) => c.denied);
    const { hosts, writes: files } = deniedCounts(denied);
    const verb = record.mode === "observe" ? "止めるはずだった" : "止めた";
    lines.push(
      `- ${verb}接続先：${hosts.length === 0 ? "なし" : hosts.map((h) => `\`${h}\``).join("、")}。${verb}書き込み ${files} 件（パスは実行記録の run.json の sandbox）`,
    );
    const rerecords = record.commands.filter((c) => c.rerecord === true);
    if (rerecords.length > 0) {
      const { hosts: blocked, writes } = deniedCounts(rerecords.flatMap((c) => c.denied));
      const unrouted = rerecords.reduce((sum, c) => sum + (c.unrouted ?? 0), 0);
      lines.push(
        `- 現在の動作の記録し直しの間に${verb}接続先：${blocked.length === 0 ? "なし" : blocked.map((h) => `\`${h}\``).join("、")}${unrouted === 0 ? "" : `（ほかに、プロキシを使わず届かなかった送信 ${unrouted} 件）`}。${verb}書き込み ${writes} 件`,
      );
    }
    if (record.observedHosts.length > 0) {
      lines.push(
        `- 許していないのに接続した先（observe）：${record.observedHosts.map((h) => `\`${h}\``).join("、")}`,
      );
    }
  }
  lines.push("- 防げていないこと：", ...record.unverified.map((text) => `  - ${text}`));
  return lines.join("\n");
}
