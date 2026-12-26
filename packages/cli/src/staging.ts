/**
 * ステージングへのデプロイの段（docs/decisions.md「#311」、docs/architecture.md 9 章）。
 *
 * 評価役の合格と性能の比較の後、PR を作る前に 1 回、候補のコミットを実行ごとの一時環境にデプロイして起動を確かめ、
 * 成否にかかわらず片付ける。本番に触れる操作の 3 層の守り（M7 #233）は外さない：
 *
 * - 認証情報：ステージングの認証情報は、ランナーの環境に `OKLOOM_STAGING_` で始まる別名で置き、設定の
 *   `staging.credentials` の名前に写して、この段のコマンドにだけ渡す。段の環境は、ほかの段と同じく
 *   withoutCloudCredentials で封じたうえで写した名前だけを足すので、ランナーにある本物の認証情報は渡らない。
 *   別名は cloud-env.ts がどこでも除くので、作業役・評価役・検証ゲート・hook には渡らない
 * - 身元の確かめ：デプロイの前に `staging.identity.command` を段の環境で動かし、標準出力が `expect` のどれかと
 *   ちょうど同じときだけデプロイする。照合した値は記録にも残さない
 * - 字句の判定：段のコマンドはデプロイそのものなので組み込みの規則には当てず、設定の `production.deny` だけを
 *   当てる。当たれば設定の誤りとして何も動かさない。ほかの段と hook の判定は今のまま
 *
 * 時間の上限は、デプロイと確かめが `timeoutMinutes` と Issue の時間の残りの短いほう、片付けが
 * `cleanupTimeoutMinutes`（Issue の上限の外）。出力は認証情報の値と秘密の形を伏せてから実行記録に書く。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { boundChild, boundNote } from "./bounded-child.ts";
import { withoutCloudCredentials } from "./cloud-env.ts";
import {
  STAGING_CREDENTIAL_PREFIX,
  STAGING_EVIDENCE_ENV,
  STAGING_NAME_ENV,
  type StagingSettings,
} from "./config.ts";
import { type CommandExit, executeCommand } from "./gate.ts";
import { HAR_EXTENSION, type HttpSummary, summarizeHar } from "./http-evidence.ts";
import { type CommandTie, guardCommand } from "./leftover-processes.ts";
import { createOutputDecoder, systemFallbackEncoding } from "./output-encoding.ts";
import { deniedCommandsIn } from "./production-commands.ts";
import { createRedactor } from "./redact.ts";
import { logWriteErrorOf, makeDirInside, writeInside, writeJsonRecord } from "./safe-write.ts";

/** 段の結末 */
export const STAGING_OUTCOMES = [
  /** デプロイして起動を確かめた */
  "passed",
  /** 段のコマンドが設定の production.deny に当たった。何も動かさない */
  "denied",
  /** 認証情報の別名がない・身元が合わない・身元のコマンドが落ちた。デプロイしない */
  "identity_failed",
  /** デプロイのコマンドが落ちた */
  "deploy_failed",
  /** 起動を確かめるコマンドが落ちた */
  "verify_failed",
  /** Issue の時間の上限で止めた */
  "budget_exceeded",
] as const;
export type StagingOutcome = (typeof STAGING_OUTCOMES)[number];

/**
 * run.json の `staging` の結末。interrupted は、デプロイを始めて、まだ終わっていない。動いている間と、途中で止まった実行の
 * 記録にだけ残り、試行の結末にはならない（#468）
 */
export const STAGING_RECORD_OUTCOMES = [...STAGING_OUTCOMES, "interrupted"] as const;
export type StagingRecordOutcome = (typeof STAGING_RECORD_OUTCOMES)[number];

/** 身元の確かめ。not_run は確かめる前に止まった（production.deny） */
export const STAGING_IDENTITY_STATUSES = [
  "matched",
  "mismatched",
  "failed",
  "missing_credentials",
  "not_run",
] as const;
export type StagingIdentityStatus = (typeof STAGING_IDENTITY_STATUSES)[number];

/** 片付け。not_needed はデプロイのコマンドを 1 つも動かさなかった。pending はデプロイを始めて、まだ片付けていない（#468） */
export const STAGING_CLEANUP_STATUSES = ["done", "failed", "not_needed", "pending"] as const;
export type StagingCleanupStatus = (typeof STAGING_CLEANUP_STATUSES)[number];

export const STAGING_PHASES = ["identity", "deploy", "verify", "cleanup"] as const;
export type StagingPhase = (typeof STAGING_PHASES)[number];

/** 動かしたコマンド 1 つ */
export type StagingStep = {
  readonly phase: StagingPhase;
  readonly command: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  /** 伏せた出力のログ。段の出力先からの相対パス */
  readonly log: string;
  /** ログを書けず、途中までか、まったく残っていない片付け（全部残っているときは省略。#461） */
  readonly logIncomplete?: true;
};

/** 確かめのコマンドが残した証拠のファイル */
export type StagingEvidence = {
  /** 証拠のディレクトリからの相対パス（区切りは /） */
  readonly path: string;
  readonly bytes: number;
  /** HAR（応答の記録）なら件数と状態コードの内訳。ほかは null */
  readonly http: HttpSummary | null;
};

/** run.json の `staging`（最後に動かした段）。照合した身元の値と認証情報の値は残さない */
export type StagingRecord = {
  /** 出力先。実行記録のディレクトリからの相対パス（`staging-<回>`） */
  readonly dir: string;
  /** 一時環境の名前（段に OKLOOM_STAGING_NAME で渡したもの） */
  readonly name: string;
  readonly headCommit: string;
  readonly outcome: StagingRecordOutcome;
  /** 合格でないときの理由。合格なら null */
  readonly reason: string | null;
  readonly identity: StagingIdentityStatus;
  readonly steps: readonly StagingStep[];
  readonly cleanup: {
    readonly status: StagingCleanupStatus;
    /** 落ちた片付けのコマンド（段のとき） */
    readonly failedCommands: readonly string[];
    /**
     * `okloom clean --staging` での片付けのやり直し（#311 の 2 つ目で足した項目）。古い順。やり直して片付けたら
     * status を done にする。やり直していなければ省略（読むときは、無ければ空とみなす）
     */
    readonly retries?: readonly StagingCleanupRetry[];
  };
  readonly evidence: readonly StagingEvidence[];
  readonly startedAt: string;
  readonly durationMs: number;
};

/** 試行ごとの要約（run.json の attempts[].staging） */
export type StagingAttemptSummary = {
  readonly dir: string;
  readonly outcome: StagingOutcome;
  readonly cleanup: StagingCleanupStatus;
};

/** 段の出力先の中の、証拠のディレクトリの名前（段に OKLOOM_STAGING_EVIDENCE で渡す） */
export const STAGING_EVIDENCE_DIR = "evidence";
/** 段の出力先に書く記録のファイル */
export const STAGING_RESULT_FILE = "staging.json";
/** 作業役に返す出力の末尾の長さ */
const FEEDBACK_TAIL_CHARS = 4000;

export type StagingOptions = {
  readonly settings: StagingSettings;
  /** 設定の production.deny */
  readonly deny: readonly string[];
  /** 候補のコミットの worktree のプロジェクトのディレクトリ */
  readonly workDir: string;
  /** 段の出力先（実行記録の置き場所の `staging-<回>`） */
  readonly outDir: string;
  /** 実行記録の置き場所からの相対の出力先 */
  readonly dir: string;
  /** ランナーの環境（ステージングの認証情報の別名を含む） */
  readonly runnerEnv: NodeJS.ProcessEnv;
  /** 一時環境の名前 */
  readonly name: string;
  readonly headCommit: string;
  /** Issue の時間の残り（ミリ秒）。呼ぶたびに今の残りを返す */
  readonly remainingMs: () => number;
  /**
   * 最初のデプロイのコマンドの直前に 1 回だけ呼ぶ。渡した記録（名前・コミット・片付けは pending）を呼ぶ側が残す。途中で
   * 止まっても、後から見つけて片付けられるようにするため（#468）。投げたらデプロイせず、結果の error で返す
   */
  readonly onDeploy?: (record: StagingRecord) => void;
  /** デプロイから片付けまでのコマンドを、Okloom が落ちたら一緒に終わらせる（Windows。#468） */
  readonly tie?: CommandTie | undefined;
  /**
   * 段のコマンドの出力のうち、UTF-8 として読めない行を読み直す文字コード（WHATWG Encoding の名前）。null なら
   * 読み直さない。省略時はこの OS の文字コード（Windows は ANSI コードページ、Linux・macOS はロケール。
   * output-encoding.ts の systemFallbackEncoding）。UTF-8 として読める行はどちらでもそのまま残す
   */
  readonly outputEncoding?: string | null;
  readonly now?: () => number;
};

export type StagingResult = {
  readonly record: StagingRecord & { readonly outcome: StagingOutcome };
  /** 落ちたコマンドの伏せた出力の末尾（作業役に返す材料）。なければ null */
  readonly failureOutput: string | null;
  /**
   * デプロイを始めてから段の記録を書くまでに起きた例外（片付けは動かした）。ログか記録を書けなかったときは LogWriteError。
   * 投げると片付けの結果が呼ぶ側に伝わらないので、ここで返す。作業役には直せない
   */
  readonly error: Error | null;
};

/** 環境変数の名前を比べる形。Windows の環境変数の名前は大文字小文字を区別しない */
const envKey = (name: string): string => (process.platform === "win32" ? name.toUpperCase() : name);

/** ランナーの環境から別名の値を読む。ないもの（空を含む）の別名を missing に返す */
export function stagingCredentials(
  settings: StagingSettings,
  runnerEnv: NodeJS.ProcessEnv,
): { readonly values: Record<string, string>; readonly missing: readonly string[] } {
  const lookup = new Map(Object.entries(runnerEnv).map(([key, value]) => [envKey(key), value]));
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const [name, alias] of Object.entries(settings.credentials)) {
    const value = lookup.get(envKey(alias));
    if (value === undefined || value === "") missing.push(alias);
    else values[name] = value;
  }
  return { values, missing };
}

/**
 * 段のコマンドに渡す環境。ほかの段と同じく封じた環境（クラウドの認証情報と別名を除き、設定ファイルの置き場所を
 * ない場所に向けたもの）に、写した認証情報と一時環境の名前・証拠のディレクトリだけを足す
 */
export function stagingEnv(
  credentials: Readonly<Record<string, string>>,
  runnerEnv: NodeJS.ProcessEnv,
  name: string,
  evidenceDir: string,
): NodeJS.ProcessEnv {
  const sealed = withoutCloudCredentials(runnerEnv);
  const added: Record<string, string> = {
    ...credentials,
    [STAGING_NAME_ENV]: name,
    [STAGING_EVIDENCE_ENV]: evidenceDir,
  };
  const addedKeys = new Set(Object.keys(added).map(envKey));
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sealed))
    if (!addedKeys.has(envKey(key))) result[key] = value;
  return { ...result, ...added };
}

/**
 * ステージングの認証情報の別名（`OKLOOM_STAGING_` で始まる環境変数）を除いた環境。作業役・評価役・検証ゲート・
 * 自動マージに渡す環境のもとにする。コマンドと claude を起動するところ（cloud-env.ts）でも除くので、二重の守り
 */
export function withoutStagingAliases(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !envKey(key).startsWith(STAGING_CREDENTIAL_PREFIX)),
  );
}

/** 伏せる関数。envs は、コマンドに渡す環境と、git の認証情報などを除く前のランナーの環境。認証情報の値は名前によらず伏せ（4 文字以上）、秘密らしい名前の値と秘密の形も伏せる */
function stagingRedactor(
  credentials: Readonly<Record<string, string>>,
  ...envs: readonly NodeJS.ProcessEnv[]
): (text: string) => string {
  const base = createRedactor(...envs);
  const values = [...new Set(Object.values(credentials).filter((v) => v.length >= 4))].sort(
    (a, b) => b.length - a.length,
  );
  return (text: string): string => {
    let out = text;
    for (const value of values) out = out.split(value).join("[REDACTED:staging-credential]");
    return base(out);
  };
}

/** 一時環境の名前。実行 ID の先頭から作る（クラウドの資源の名前に使えるよう、英小文字と数字とハイフンだけ） */
export function stagingName(runId: string): string {
  const id = runId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `okloom-${id}`.slice(0, 40).replace(/-+$/, "");
}

/**
 * 段のコマンドの出力を読み直す文字コード。Windows の Python などは OS の文字コード（日本語なら cp932）で書くので、
 * 検証ゲートと同じく、UTF-8 として読めない行だけをこの OS の文字コードで読み直す（docs/decisions.md「#315」）
 */
function outputEncodingOf(options: { readonly outputEncoding?: string | null }): string | null {
  return options.outputEncoding === undefined ? systemFallbackEncoding() : options.outputEncoding;
}

/** 段を 1 回動かす：字句の判定 → 認証情報 → 身元 → デプロイ → 確かめ → 片付け */
export async function runStaging(options: StagingOptions): Promise<StagingResult> {
  const { settings, workDir, outDir, runnerEnv, name } = options;
  const now = options.now ?? Date.now;
  const encoding = outputEncodingOf(options);
  const startedAtMs = now();
  const startedAt = new Date(startedAtMs).toISOString();
  const evidenceDir = makeDirInside(outDir, STAGING_EVIDENCE_DIR);
  const steps: StagingStep[] = [];
  let identity: StagingIdentityStatus = "not_run";
  let cleanup: StagingRecord["cleanup"] = { status: "not_needed", failedCommands: [] };
  let failureOutput: string | null = null;
  let problem: Error | null = null;

  const recordOf = <T extends StagingRecordOutcome>(
    outcome: T,
    reason: string | null,
    evidence: readonly StagingEvidence[],
  ): StagingRecord & { readonly outcome: T } => ({
    dir: options.dir,
    name,
    headCommit: options.headCommit,
    outcome,
    reason,
    identity,
    steps: [...steps],
    cleanup,
    evidence,
    startedAt,
    durationMs: Math.max(0, now() - startedAtMs),
  });
  const finish = (outcome: StagingOutcome, reason: string | null): StagingResult => {
    let evidence: StagingEvidence[] = [];
    try {
      evidence = listEvidence(evidenceDir);
    } catch (error) {
      problem ??= problemOf(error);
    }
    const record = recordOf(outcome, reason, evidence);
    try {
      writeJsonRecord(outDir, STAGING_RESULT_FILE, record);
    } catch (error) {
      problem ??= problemOf(error);
    }
    return { record, failureOutput, error: problem };
  };

  // 字句の判定（設定の production.deny だけ）。当たれば何も動かさない
  const commands = [
    settings.identity.command,
    ...settings.deploy,
    ...settings.verify,
    ...settings.cleanup,
  ];
  const denied = commands.flatMap((command) =>
    deniedCommandsIn(command, options.deny).map((hit) => `${command}（${hit.command}）`),
  );
  if (denied.length > 0) {
    return finish(
      "denied",
      `ステージングの段のコマンドが、設定の production.deny に当たりました: ${denied.join("、")}`,
    );
  }

  const { values, missing } = stagingCredentials(settings, runnerEnv);
  if (missing.length > 0) {
    identity = "missing_credentials";
    return finish(
      "identity_failed",
      `ステージングの認証情報の別名がランナーの環境にありません: ${missing.join("、")}`,
    );
  }
  const env = stagingEnv(values, runnerEnv, name, evidenceDir);
  const redact = stagingRedactor(values, env, runnerEnv);
  const stageLimitMs = settings.timeoutMinutes * 60_000;
  /** デプロイと確かめのコマンドに渡す上限と、それが Issue の残りで決まったか */
  const stageTimeout = (): { readonly ms: number; readonly byBudget: boolean } => {
    const stageLeft = Math.max(0, stageLimitMs - (now() - startedAtMs));
    const budgetLeft = Math.max(0, options.remainingMs());
    return budgetLeft < stageLeft
      ? { ms: budgetLeft, byBudget: true }
      : { ms: stageLeft, byBudget: false };
  };

  // 身元の確かめ。標準出力は照合にだけ使い、ログには書かない
  {
    const limit = stageTimeout();
    if (limit.ms <= 0) {
      return finish(
        "budget_exceeded",
        "時間の上限に達したので、ステージングの段を動かしませんでした",
      );
    }
    const begun = now();
    const log = "identity.log";
    const exit = await captureStdout(settings.identity.command, workDir, env, limit.ms, encoding);
    writeInside(
      outDir,
      log,
      `${redact(exit.stderr)}\n（標準出力は照合にだけ使い、記録しません）\n`,
    );
    steps.push({
      phase: "identity",
      command: settings.identity.command,
      exitCode: exit.exitCode,
      signal: exit.signal,
      timedOut: exit.timedOut,
      durationMs: Math.max(0, now() - begun),
      log,
    });
    if (exit.timedOut && limit.byBudget) {
      identity = "failed";
      return finish("budget_exceeded", "時間の上限に達したので、身元の確かめの途中で止めました");
    }
    if (exit.exitCode !== 0 || exit.spawnError !== null) {
      identity = "failed";
      return finish(
        "identity_failed",
        `身元を確かめるコマンドが落ちました（${describeExit(exit)}）`,
      );
    }
    if (!settings.identity.expect.includes(exit.stdout.trim())) {
      identity = "mismatched";
      return finish(
        "identity_failed",
        "身元を確かめるコマンドの出力が、設定の staging.identity.expect のどれとも合いませんでした。本番か別の環境の認証情報かもしれないので、デプロイしませんでした",
      );
    }
    identity = "matched";
  }

  let outcome: StagingOutcome = "passed";
  let reason: string | null = null;
  let deployed = false;
  const phases: readonly (readonly [StagingPhase, readonly string[]])[] = [
    ["deploy", settings.deploy],
    ["verify", settings.verify],
  ];
  run: for (const [phase, list] of phases) {
    for (const [index, command] of list.entries()) {
      const limit = stageTimeout();
      if (limit.ms <= 0) {
        outcome = limit.byBudget ? "budget_exceeded" : failedOutcome(phase);
        reason = limit.byBudget
          ? "Issue の時間の上限に達したので、ステージングの段を止めました"
          : `ステージングの段の時間の上限（${settings.timeoutMinutes} 分）に達しました`;
        break run;
      }
      if (phase === "deploy" && !deployed) {
        cleanup = { status: "pending", failedCommands: [] };
        try {
          options.onDeploy?.(
            recordOf("interrupted", "デプロイを始めましたが、段の終わりの記録がまだありません", []),
          );
        } catch (error) {
          // 残せないままデプロイすると、途中で止まったときに一時環境を見失う
          cleanup = { status: "not_needed", failedCommands: [] };
          problem = problemOf(error);
          outcome = "deploy_failed";
          reason = `デプロイの前の記録を書けなかったので、デプロイしませんでした: ${problem.message}`;
          break run;
        }
        deployed = true;
      }
      const log = `${phase}-${index + 1}.log`;
      const begun = now();
      let exit: CommandExit;
      try {
        exit = await executeCommand(command, workDir, env, limit.ms, join(outDir, log), encoding, {
          sealedEnv: true,
          redact,
          tie: options.tie,
        });
      } catch (error) {
        // 投げたままにせず、デプロイしたものを片付ける
        problem = problemOf(error);
        outcome = failedOutcome(phase);
        reason = problem.message;
        break run;
      }
      steps.push(stepOf(phase, command, exit, Math.max(0, now() - begun), log));
      if (exit.exitCode === 0 && !exit.timedOut && exit.spawnError === null) continue;
      if (exit.timedOut && limit.byBudget) {
        outcome = "budget_exceeded";
        reason = `Issue の時間の上限に達したので、${PHASE_LABELS[phase]}のコマンド（${command}）を止めました`;
      } else {
        outcome = failedOutcome(phase);
        reason = `${PHASE_LABELS[phase]}のコマンド（${command}）が落ちました（${describeExit(exit)}）`;
        failureOutput = exit.outputTail.slice(-FEEDBACK_TAIL_CHARS);
      }
      break run;
    }
  }

  if (deployed) {
    cleanup = await runCleanup(
      settings,
      workDir,
      env,
      outDir,
      redact,
      steps,
      now,
      encoding,
      options.tie,
    );
    try {
      await options.tie?.end();
    } catch (error) {
      problem ??= problemOf(error);
    }
  }
  return finish(outcome, reason);
}

const PHASE_LABELS: Readonly<Record<StagingPhase, string>> = {
  identity: "身元の確かめ",
  deploy: "デプロイ",
  verify: "起動の確かめ",
  cleanup: "片付け",
};

function failedOutcome(phase: StagingPhase): StagingOutcome {
  return phase === "verify" ? "verify_failed" : "deploy_failed";
}

/** 呼ぶ側に返すエラー。ディスクの側の理由なら LogWriteError */
const problemOf = (error: unknown): Error =>
  logWriteErrorOf(error) ?? (error instanceof Error ? error : new Error(String(error)));

/** 片付けのコマンドを、1 つが落ちても（起動や記録の失敗で例外になっても）残りも順に動かす。上限は Issue の上限の外で数える */
async function runCleanup(
  settings: StagingSettings,
  workDir: string,
  env: NodeJS.ProcessEnv,
  outDir: string,
  redact: (text: string) => string,
  steps: StagingStep[],
  now: () => number,
  encoding: string | null,
  tie?: CommandTie,
): Promise<StagingRecord["cleanup"]> {
  const limitMs = settings.cleanupTimeoutMinutes * 60_000;
  const begunAll = now();
  const failedCommands: string[] = [];
  for (const [index, command] of settings.cleanup.entries()) {
    const left = limitMs - (now() - begunAll);
    if (left <= 0) {
      failedCommands.push(command);
      continue;
    }
    const log = `cleanup-${index + 1}.log`;
    const begun = now();
    let exit: CommandExit;
    try {
      exit = await executeCommand(command, workDir, env, left, join(outDir, log), encoding, {
        sealedEnv: true,
        redact,
        // 途中で止めると、クラウドに資源が残る（decisions.md「#461」）
        logOptional: true,
        tie: tie === undefined ? undefined : unfailing(tie),
      });
    } catch (error) {
      exit = {
        exitCode: null,
        signal: null,
        timedOut: false,
        logIncomplete: true,
        spawnError: error instanceof Error ? error.message : String(error),
        outputTail: "",
      };
    }
    steps.push(stepOf("cleanup", command, exit, Math.max(0, now() - begun), log));
    if (exit.exitCode !== 0 || exit.timedOut || exit.spawnError !== null)
      failedCommands.push(command);
  }
  return { status: failedCommands.length === 0 ? "done" : "failed", failedCommands };
}

/** 印を残せなくても、片付けは動かす */
const unfailing = (tie: CommandTie): CommandTie => ({
  ...tie,
  starting: () => {
    try {
      tie.starting();
    } catch (error) {
      if (logWriteErrorOf(error) === null) throw error;
    }
  },
});

function stepOf(
  phase: StagingPhase,
  command: string,
  exit: CommandExit,
  durationMs: number,
  log: string,
): StagingStep {
  return {
    phase,
    command,
    exitCode: exit.exitCode,
    signal: exit.signal,
    timedOut: exit.timedOut,
    durationMs,
    log,
    ...(exit.logIncomplete === true ? { logIncomplete: true } : {}),
  };
}

function describeExit(exit: {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
}): string {
  if (exit.spawnError !== null) return `起動できませんでした: ${exit.spawnError}`;
  if (exit.timedOut) return "時間の上限で止めました";
  if (exit.signal !== null) return `シグナル ${exit.signal}`;
  return `終了コード ${exit.exitCode}`;
}

type CapturedExit = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
  readonly stdout: string;
  readonly stderr: string;
};

/** 標準出力と標準エラーを分けて受け取って、コマンドを 1 つ動かす（身元の確かめ） */
async function captureStdout(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  encoding: string | null,
): Promise<CapturedExit> {
  const guard = await guardCommand(cwd);
  let stdout = "";
  let stderr = "";
  const child = guard.spawnShell(command, { cwd, env });
  const out = createOutputDecoder(encoding);
  const err = createOutputDecoder(encoding);
  const end = await boundChild(child, {
    timeoutMs,
    ...guard.bounds,
    onStdout: (chunk) => {
      stdout += out.write(chunk);
    },
    onStderr: (chunk) => {
      stderr += err.write(chunk);
    },
  });
  guard.release();
  stdout += out.end();
  stderr += err.end();
  const note = boundNote(end);
  if (note !== null) stderr += `\n(${note})\n`;
  return { ...end, stdout, stderr };
}

/** 証拠のディレクトリの中のファイル */
function listEvidence(dir: string): StagingEvidence[] {
  const result: StagingEvidence[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat === undefined) continue;
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      const rel = relative(dir, path).split("\\").join("/");
      const http = rel.toLowerCase().endsWith(HAR_EXTENSION)
        ? summarizeHar(readFileSync(path, "utf8"))
        : null;
      result.push({ path: rel, bytes: stat.size, http });
    }
  };
  walk(dir);
  return result;
}

/** 作業役に返す、デプロイか確かめが落ちたときのやり直しの材料 */
export function formatStagingFeedback(record: StagingRecord, failureOutput: string | null): string {
  const lines = [
    `ステージングへのデプロイの段で落ちました: ${record.reason ?? record.outcome}`,
    "検証ゲートと評価役には合格しましたが、ステージング（本番と切り離した検証用の環境）にデプロイして起動を確かめたところ、落ちました。手元のエミュレーターでは再現しにくい違い（権限・ネットワーク・資源の設定）を疑ってください。",
  ];
  if (failureOutput !== null && failureOutput.trim() !== "") {
    lines.push(
      "",
      "落ちたコマンドの出力の末尾（認証情報と秘密は伏せてあります）:",
      "```",
      failureOutput.trimEnd(),
      "```",
    );
  }
  return lines.join("\n");
}

/** PR の本文の「ステージング」の節。公開されうるので、結果と数だけを書く（URL やログの中身は書かない） */
export function formatStagingSection(record: StagingRecord): string {
  const lines = ["## ステージング", ""];
  const result =
    record.outcome === "passed"
      ? "デプロイして起動を確かめました"
      : `落ちました（${record.outcome}）`;
  lines.push(`- 結果：${result}`);
  const count = (phase: StagingPhase): string => {
    const ran = record.steps.filter((s) => s.phase === phase);
    const ok = ran.filter((s) => s.exitCode === 0 && !s.timedOut).length;
    return `${ok}/${ran.length}`;
  };
  lines.push(`- 身元の確かめ：${IDENTITY_LABELS[record.identity]}`);
  lines.push(
    `- 通ったコマンド：デプロイ ${count("deploy")}・起動の確かめ ${count("verify")}・片付け ${count("cleanup")}`,
  );
  lines.push(`- 片付け：${CLEANUP_LABELS[record.cleanup.status]}`);
  if (record.cleanup.status === "failed") {
    lines.push(
      `  - 一時環境 \`${record.name}\` が残っているかもしれません。落ちた片付けのコマンド：${record.cleanup.failedCommands.map((c) => `\`${c}\``).join("、")}`,
    );
  }
  const http = record.evidence.filter((e) => e.http !== null);
  lines.push(
    `- 証拠：ファイル ${record.evidence.length} 件（実行記録の \`${record.dir}/${STAGING_EVIDENCE_DIR}/\`）`,
  );
  for (const item of http) {
    const summary = item.http as HttpSummary;
    const parts = Object.entries(summary.statuses).map(([status, n]) => `${status}×${n}`);
    lines.push(
      `  - \`${item.path}\`：リクエスト ${summary.requests} 件${parts.length === 0 ? "" : `（${parts.join("・")}）`}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

const IDENTITY_LABELS: Readonly<Record<StagingIdentityStatus, string>> = {
  matched: "設定の値と合いました",
  mismatched: "設定の値と合いませんでした",
  failed: "コマンドが落ちました",
  missing_credentials: "認証情報の別名がありません",
  not_run: "動かしていません",
};

const CLEANUP_LABELS: Readonly<Record<StagingCleanupStatus, string>> = {
  done: "済みました",
  failed: "落ちました（人が片付けてください）",
  not_needed: "デプロイしていないので要りません",
  pending: "まだ終わっていません",
};

/** 片付けのやり直しの結果。done：片付けた。failed：片付けのコマンドが落ちた。skipped：身元・別名・production.deny で動かさなかった */
export const STAGING_CLEANUP_RETRY_STATUSES = ["done", "failed", "skipped"] as const;
export type StagingCleanupRetryStatus = (typeof STAGING_CLEANUP_RETRY_STATUSES)[number];

/** 片付けのやり直し（`okloom clean --staging`）の結果。run.json の staging.cleanup.retries の 1 つ */
export type StagingCleanupRetry = {
  readonly at: string;
  readonly status: StagingCleanupRetryStatus;
  readonly failedCommands: readonly string[];
  /** 動かさなかった・落ちた理由。片付けたら null */
  readonly reason: string | null;
  /** ログの置き場所。段の出力先からの相対（`cleanup-retry-<k>`） */
  readonly dir: string;
};

export type StagingCleanupRetryOptions = {
  readonly settings: StagingSettings;
  readonly deny: readonly string[];
  /** 段を動かしたコミットの一時的な worktree のプロジェクトのディレクトリ */
  readonly workDir: string;
  /** ログを書く場所（段の出力先の `cleanup-retry-<k>`） */
  readonly outDir: string;
  readonly dir: string;
  readonly runnerEnv: NodeJS.ProcessEnv;
  /** 一時環境の名前（run.json の staging.name） */
  readonly name: string;
  /**
   * 段のコマンドの出力のうち、UTF-8 として読めない行を読み直す文字コード（WHATWG Encoding の名前）。null なら
   * 読み直さない。省略時はこの OS の文字コード（Windows は ANSI コードページ、Linux・macOS はロケール。
   * output-encoding.ts の systemFallbackEncoding）。UTF-8 として読める行はどちらでもそのまま残す
   */
  readonly outputEncoding?: string | null;
  readonly now?: () => number;
};

/**
 * 片付けが落ちた段の、片付けだけをやり直す（docs/decisions.md「#311」）。段と同じく、production.deny・別名・身元を
 * 確かめてから、封じた環境に写した認証情報で片付けのコマンドを順に動かす。上限は cleanupTimeoutMinutes
 */
export async function retryStagingCleanup(
  options: StagingCleanupRetryOptions,
): Promise<StagingCleanupRetry> {
  const { settings, workDir, outDir, runnerEnv, name } = options;
  const now = options.now ?? Date.now;
  const at = new Date(now()).toISOString();
  makeDirInside(dirname(outDir), outDir);
  const skipped = (reason: string): StagingCleanupRetry => ({
    at,
    status: "skipped",
    failedCommands: [],
    reason,
    dir: options.dir,
  });
  const denied = [settings.identity.command, ...settings.cleanup].flatMap((command) =>
    deniedCommandsIn(command, options.deny).map((hit) => `${command}（${hit.command}）`),
  );
  if (denied.length > 0) {
    return skipped(
      `片付けのコマンドが、設定の production.deny に当たりました: ${denied.join("、")}`,
    );
  }
  const { values, missing } = stagingCredentials(settings, runnerEnv);
  if (missing.length > 0) {
    return skipped(
      `ステージングの認証情報の別名がランナーの環境にありません: ${missing.join("、")}`,
    );
  }
  const evidenceDir = makeDirInside(outDir, STAGING_EVIDENCE_DIR);
  const env = stagingEnv(values, runnerEnv, name, evidenceDir);
  const redact = stagingRedactor(values, env, runnerEnv);
  const encoding = outputEncodingOf(options);
  const exit = await captureStdout(
    settings.identity.command,
    workDir,
    env,
    settings.cleanupTimeoutMinutes * 60_000,
    encoding,
  );
  writeInside(
    outDir,
    "identity.log",
    `${redact(exit.stderr)}\n（標準出力は照合にだけ使い、記録しません）\n`,
  );
  if (exit.exitCode !== 0 || exit.spawnError !== null || exit.timedOut) {
    return skipped(`身元を確かめるコマンドが落ちました（${describeExit(exit)}）`);
  }
  if (!settings.identity.expect.includes(exit.stdout.trim())) {
    return skipped(
      "身元を確かめるコマンドの出力が、設定の staging.identity.expect のどれとも合いませんでした。別の環境の認証情報かもしれないので、片付けませんでした",
    );
  }
  const steps: StagingStep[] = [];
  const cleanup = await runCleanup(settings, workDir, env, outDir, redact, steps, now, encoding);
  return cleanup.status === "done"
    ? { at, status: "done", failedCommands: [], reason: null, dir: options.dir }
    : {
        at,
        status: "failed",
        failedCommands: cleanup.failedCommands,
        reason: `片付けのコマンドが落ちました: ${cleanup.failedCommands.join("、")}`,
        dir: options.dir,
      };
}
