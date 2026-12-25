// Okloom の hook（Stop・PreToolUse）が共通に使う処理。
//
// hook は Okloom のランナーが作業役を起動するときに渡す環境変数で動く。OKLOOM_RUN_ID がないとき（利用者がふだん
// Claude Code を使うとき）は何もしない。
// - OKLOOM_RUN_ID：実行の ID。回数と記録の置き場所に使う
// - OKLOOM_BASE_COMMIT：ベースのコミット ID。設定はここから読む（作業中のファイルは読まない）
// - OKLOOM_PROJECT_DIR：リポジトリのルートから見たプロジェクトのディレクトリ（既定は `.`）
// - OKLOOM_WORKER_DEADLINE：ランナーが作業役ごと止める時刻（エポックからのミリ秒）。Stop hook は、その前に check を切り上げる
//   （docs/decisions.md「#410」）
// - OKLOOM_HOOK_RECORDS：記録を書く、実行記録の中のディレクトリの名前（いつも hooks）。渡さない前の版のランナーでは、
//   実行記録のすぐ下に書く（docs/decisions.md「#439」）
// - OKLOOM_EVAL_ID：評価セットの採点（`okloom eval`）の ID。採点のときだけ渡し、記録を採点の置き場所に書く
// - OKLOOM_EVALUATOR_RUN_ID：評価役として起動したときの実行の ID（OKLOOM_RUN_ID の代わり）。PreToolUse hook は、
//   秘密らしいファイルの読み取りだけを判定する（docs/decisions.md「M5 #179」）。Stop hook は動かない
// - OKLOOM_SECURITY_ID：セキュリティ事案（`okloom security`）の ID（アドバイザリーの GHSA ID）。手順の下書きでは
//   OKLOOM_EVALUATOR_RUN_ID と、修正（`--fix`）では作業役の OKLOOM_RUN_ID・評価役の OKLOOM_EVALUATOR_RUN_ID と一緒に渡し、
//   記録を okloom/security/<ID>/<実行 ID>/ に書く（docs/decisions.md「M6 #205」「M6 #218」）

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { HOOK_RECORDS_DIR, HOOK_RECORDS_ENV } from "./config.ts";
import { execGit } from "./git.ts";

export type Env = Readonly<Record<string, string | undefined>>;

export type WorkerEnv = {
  readonly runId: string;
  readonly baseCommit: string;
  readonly projectDir: string;
  /** 評価セットの採点（`okloom eval`）の ID。採点でなければ null */
  readonly evalId: string | null;
  /** セキュリティ事案（OKLOOM_SECURITY_ID）の ID。なければ null */
  readonly securityId: string | null;
  /** PoC の試作（OKLOOM_POC）なら、PoC の Issue の番号。なければ null */
  readonly pocId: string | null;
  /** 新規アプリの骨組み（OKLOOM_SCAFFOLD）を作っているなら true */
  readonly scaffold: boolean;
  /** 既存のアプリの最初の E2E（OKLOOM_FIRST_E2E）を作っているなら true */
  readonly firstE2e: boolean;
  /** 記録を、実行記録の中の hooks/ に書くか（OKLOOM_HOOK_RECORDS）。false なら、すぐ下に書く前の版のランナー */
  readonly hookRecords: boolean;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** パスの 1 区切りとして使える ID か。 */
export function isSafeId(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,200}$/.test(value) && value !== "." && value !== "..";
}

/** 作業役として起動されていなければ undefined。値が不正なら例外。 */
export function workerEnvOf(env: Env): WorkerEnv | undefined {
  const runId = env.OKLOOM_RUN_ID ?? "";
  if (runId === "") return undefined;
  if (!isSafeId(runId)) throw new Error(`環境変数 OKLOOM_RUN_ID が不正です: ${runId}`);
  const evalId = env.OKLOOM_EVAL_ID ?? "";
  if (evalId !== "" && !isSafeId(evalId)) {
    throw new Error(`環境変数 OKLOOM_EVAL_ID が不正です: ${evalId}`);
  }
  const securityId = env.OKLOOM_SECURITY_ID ?? "";
  if (securityId !== "" && !isSafeId(securityId)) {
    throw new Error(`環境変数 OKLOOM_SECURITY_ID が不正です: ${securityId}`);
  }
  const pocId = env.OKLOOM_POC ?? "";
  if (pocId !== "" && !/^[1-9][0-9]{0,9}$/.test(pocId)) {
    throw new Error(`環境変数 OKLOOM_POC が不正です: ${pocId}`);
  }
  return {
    runId,
    baseCommit: env.OKLOOM_BASE_COMMIT ?? "",
    projectDir: env.OKLOOM_PROJECT_DIR || ".",
    evalId: evalId === "" ? null : evalId,
    securityId: securityId === "" ? null : securityId,
    pocId: pocId === "" ? null : pocId,
    scaffold: (env.OKLOOM_SCAFFOLD ?? "") !== "",
    firstE2e: (env.OKLOOM_FIRST_E2E ?? "") !== "",
    hookRecords: env[HOOK_RECORDS_ENV] === HOOK_RECORDS_DIR,
  };
}

export type GuardEnv = WorkerEnv & {
  /** worker：作業役（OKLOOM_RUN_ID）。evaluator：評価役（OKLOOM_EVALUATOR_RUN_ID） */
  readonly role: "worker" | "evaluator";
};

/**
 * PreToolUse hook が守る相手として起動されていなければ undefined。作業役（OKLOOM_RUN_ID）を評価役
 * （OKLOOM_EVALUATOR_RUN_ID）より優先する。値が不正なら例外。
 */
export function guardEnvOf(env: Env): GuardEnv | undefined {
  const worker = workerEnvOf(env);
  if (worker !== undefined) return { ...worker, role: "worker" };
  const runId = env.OKLOOM_EVALUATOR_RUN_ID ?? "";
  if (runId === "") return undefined;
  if (!isSafeId(runId)) throw new Error(`環境変数 OKLOOM_EVALUATOR_RUN_ID が不正です: ${runId}`);
  const evaluator = workerEnvOf({ ...env, OKLOOM_RUN_ID: runId });
  return evaluator === undefined ? undefined : { ...evaluator, role: "evaluator" };
}

/** PreToolUse hook が守る相手として起動されたか（OKLOOM_RUN_ID か OKLOOM_EVALUATOR_RUN_ID がある）。 */
export function isGuarded(env: Env): boolean {
  return (env.OKLOOM_RUN_ID ?? "") !== "" || (env.OKLOOM_EVALUATOR_RUN_ID ?? "") !== "";
}

export function git(cwd: string, args: readonly string[]): string {
  return execGit(args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * 回数と記録の置き場所。git の共通ディレクトリ（worktree をまたいで 1 つ）の下の okloom/runs/<実行 ID>/hooks/ で、
 * ランナーの実行記録（run.json など）の置き場所の中の、hook だけが書くディレクトリ（サンドボックスの中から書ける実行記録は
 * ここだけ。decisions.md「#439」。packages/cli/src/records.ts の runsDirOf。decisions.md「M2 #54」）。
 * 作業役の worktree の外で、git の管理にも入らず、作業役のコミットに混ざらない。ランナーの設定を知らなくても決まる。
 * 作業役からの書き込みは PreToolUse hook が止める（git の管理領域は常に保護する）。
 * 評価セットの採点（evalId がある）なら、採点の置き場所の okloom/evals/<採点 ID>/runs/<実行 ID>/ にする
 * （packages/cli/src/records.ts の evalRunsDirOf。decisions.md「M4 #116」）。指標の実行記録に混ざらない。
 * セキュリティ事案（securityId がある。手順の下書きと修正）なら、okloom/security/<ID>/<実行 ID>/ にする
 * （packages/cli/src/security.ts の securityDirOf。decisions.md「M6 #205」「M6 #218」）。
 * PoC の試作（pocId がある）なら、okloom/poc/<Issue 番号>/<実行 ID>/ にする（packages/cli/src/poc-run.ts の
 * pocRunsDirOf。decisions.md「#344」）。
 * 新規アプリの骨組み（scaffold が true）なら、okloom/scaffold/<実行 ID>/ にする（packages/cli/src/init-scaffold.ts の
 * scaffoldRunsDirOf。decisions.md「#346」）。
 * 既存のアプリの最初の E2E（firstE2e が true）なら、okloom/first-e2e/<実行 ID>/ にする（packages/cli/src/init-first-e2e.ts の
 * firstE2eRunsDirOf。decisions.md「#432」）。
 * hooks/ を分けない前の版のランナー（hookRecords が false）なら、実行記録のすぐ下にする。
 */
export function stateDirOf(
  cwd: string,
  runId: string,
  evalId: string | null = null,
  securityId: string | null = null,
  pocId: string | null = null,
  scaffold = false,
  firstE2e = false,
  hookRecords = true,
): string {
  const commonDir = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
  const kind =
    securityId !== null
      ? ["security", securityId]
      : pocId !== null
        ? ["poc", pocId]
        : scaffold
          ? ["scaffold"]
          : firstE2e
            ? ["first-e2e"]
            : evalId !== null
              ? ["evals", evalId, "runs"]
              : ["runs"];
  const runDir = join(commonDir, "okloom", ...kind, runId);
  return hookRecords ? join(runDir, HOOK_RECORDS_DIR) : runDir;
}

/** 記録のファイル（JSON Lines）に 1 行足す。 */
export function appendRecord(stateDir: string, file: string, line: unknown): void {
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(join(stateDir, file), `${JSON.stringify(line)}\n`);
}

export function messageOf(error: unknown): string {
  if (isRecord(error) && typeof error.stderr === "string" && error.stderr.trim() !== "") {
    return error.stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
