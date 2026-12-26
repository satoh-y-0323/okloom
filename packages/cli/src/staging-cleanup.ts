/**
 * `okloom clean --staging`：ステージングの段で片付けが落ちた実行の、片付けだけをやり直す（docs/decisions.md「#311」）。
 *
 * 対象は、run.json の staging.cleanup.status が failed か pending（デプロイを始めて、片付けを終えていない）の実行。
 * status が running の実行は、始めたプロセスが止まったと確かめられ（liveness.ts の processStateOf）、実行の worktree で
 * 起動されたまま残ったプロセスもないときだけ片付ける。どちらかが分からなければ、理由を示すだけにする（docs/decisions.md「#468」）。
 * 段を動かしたコミット（staging.headCommit）の一時的な worktree（`<実行の worktree>-staging-cleanup`）を作り、
 * ベースのコミットの設定の setup を動かしてから、段と同じ守り（production.deny・別名・身元の確かめ）で片付けの
 * コマンドを動かす（staging.ts の retryStagingCleanup）。一時環境の名前は run.json の staging.name を渡す。
 * 結果は run.json の staging.cleanup.retries に足し、片付けたら status を done にする（試行の staging の要約も同じ）。
 * ログは実行記録の置き場所の `staging-<n>/cleanup-retry-<k>/` に伏せて書く。一時的な worktree は成否にかかわらず消す。
 * PR・Issue・監査ログには触れない。
 */

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Output } from "./cli.ts";
import { withheldTokensNote } from "./cloud-env.ts";
import { type OkloomConfig, readConfigAtRef } from "./config.ts";
import { executeCommand } from "./gate.ts";
import { withoutCredentials } from "./investigation.ts";
import { findProcessesIn } from "./leftover-processes.ts";
import { type Liveness, leftCommandsOf, processStateOf } from "./liveness.ts";
import { isLocalPullRequestUrl } from "./local-forge.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { parseRunRecord, RUN_RECORD_FILE, type RunRecord } from "./records.ts";
import { writeJsonRecord } from "./safe-write.ts";
import {
  retryStagingCleanup,
  type StagingCleanupRetry,
  stagingCredentials,
  stagingName,
  withoutStagingAliases,
} from "./staging.ts";
import {
  endWatch,
  guardWorktree,
  needsBaseSetup,
  runGit,
  watchWorker,
  withSetupTurn,
} from "./worktree-guard.ts";
import { dropLinks } from "./worktree-links.ts";
import { discardWorktree } from "./worktree-removal.ts";

/** 片付けのやり直しに使う一時的な worktree の、実行の worktree からの名前の後ろ */
export const STAGING_CLEANUP_WORKTREE_SUFFIX = "-staging-cleanup";

/** ステージングの一時環境が残っているか。none は残っていないか、実行がまだ動いている */
export type LeftStaging =
  | { readonly kind: "none" }
  /** 片付けてよい */
  | { readonly kind: "left" }
  /** 残っているかもしれないが、片付けてよいと確かめられない */
  | { readonly kind: "unsure"; readonly reason: string };

/** 片付けが残っている（段の片付けが落ちたか終わらず、やり直しでも片付いていない）実行か */
export function leftStagingOf(
  run: RunRecord,
  runDir: string,
  look: {
    readonly process: (runDir: string) => Liveness;
    readonly inWorktree: (dir: string) => ReturnType<typeof findProcessesIn>;
    /** 段のコマンドが残っていないと言えなければ理由。Windows だけで見る（ほかは作業ディレクトリで見つかる） */
    readonly commands: (runDir: string) => string | null;
  } = {
    process: processStateOf,
    inWorktree: findProcessesIn,
    commands: process.platform === "win32" ? leftCommandsOf : () => null,
  },
): LeftStaging {
  const status = run.staging?.cleanup.status;
  if (status !== "failed" && status !== "pending") return { kind: "none" };
  if (run.status !== "running") return { kind: "left" };
  const { state, reason } = look.process(runDir);
  if (state === "alive") return { kind: "none" };
  if (state === "unknown") return { kind: "unsure", reason };
  // 止まった実行のデプロイのコマンドだけが、まだ動いていることがある
  const { found, warning } = look.inWorktree(run.worktree);
  if (found.length > 0) {
    return {
      kind: "unsure",
      reason: `実行の worktree で起動されたプロセス（PID ${found.map((f) => f.pid).join("、")}）がまだ動いています。終わるのを待つか、確かめてから止めてください`,
    };
  }
  const problem = warning ?? look.commands(runDir);
  return problem === null ? { kind: "left" } : { kind: "unsure", reason: problem };
}

function git(args: readonly string[], cwd: string): { ok: boolean; out: string } {
  const result = runGit(args, {
    cwd,
  });
  if (result.error !== undefined) {
    return { ok: false, out: `git を起動できません: ${result.error.message}` };
  }
  return {
    ok: result.status === 0,
    out: (result.status === 0 ? result.stdout : result.stderr || result.stdout).trim(),
  };
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** 片付けに使う記録（一時環境の名前・コミット）が、この実行のものと言えなければ理由 */
export function recordMismatch(repoDir: string, runDir: string, run: RunRecord): string | null {
  const staging = run.staging;
  const attempt = /^staging-([1-9]\d*)$/.exec(staging?.dir ?? "")?.[1];
  if (
    run.runId !== basename(runDir) ||
    attempt === undefined ||
    staging?.name !== stagingName(`${run.runId}-${attempt}`)
  ) {
    return `記録の一時環境の名前（${staging?.name}）が、この実行のものと合わない`;
  }
  const { branch, commit } = run.base;
  if (!COMMIT_ID.test(commit) || !COMMIT_ID.test(staging.headCommit)) {
    return "記録のコミットの ID の形が違う";
  }
  // okloom/ のブランチには、人がまだ取り込んでいない作業役のコミットがある
  if (branch.startsWith("okloom/")) {
    return `記録のベースのブランチ（${branch}）が、Okloom の作ったブランチの`;
  }
  // お試しモードは手元のブランチ、ほかは origin のブランチから始める
  const local = isLocalPullRequestUrl(run.issue.url);
  const ref = `${local ? "refs/heads" : "refs/remotes/origin"}/${branch}`;
  const known = [ref, commit].every(
    (name) => git(["rev-parse", "--verify", "--quiet", `${name}^{commit}`], repoDir).ok,
  );
  if (!known) {
    const fetch =
      local || !/^[\w./-]+$/.test(branch)
        ? ""
        : `。git fetch origin +refs/heads/${branch}:${ref} で取ってから、もう一度動かしてください`;
    return `ベースのブランチ ${branch} か、記録のベースのコミット（${commit}）が手元になく、この実行のものか確かめられない（${ref}${fetch}）`;
  }
  return git(["merge-base", "--is-ancestor", commit, ref], repoDir).ok
    ? null
    : `記録のベースのコミット（${commit}）が、ベースのブランチ ${branch} の履歴にない`;
}

/** やり直しの結果。ok は片付けたとき。message は利用者に出す 1 行 */
export type StagingCleanupOutcome = {
  readonly ok: boolean;
  readonly message: string;
};

/**
 * 1 つの実行の片付けをやり直す。dryRun なら何も動かさず、動かすコマンドを返す。
 * env はランナーの環境（ステージングの認証情報の別名を含む）
 */
export async function retryRunStagingCleanup(options: {
  readonly repoDir: string;
  readonly runDir: string;
  readonly run: RunRecord;
  readonly env: NodeJS.ProcessEnv;
  readonly dryRun: boolean;
  readonly output: Output;
  readonly now?: () => number;
}): Promise<StagingCleanupOutcome> {
  const { repoDir, runDir, run, env, output } = options;
  const staging = run.staging;
  if (staging === undefined || staging === null) {
    return { ok: false, message: "ステージングの段の記録がありません" };
  }
  const mismatch = recordMismatch(repoDir, runDir, run);
  if (mismatch !== null) return { ok: false, message: `${mismatch}ので、触りません` };
  let config: OkloomConfig;
  try {
    config = readConfigAtRef({ repoDir, ref: run.base.commit, projectDir: run.projectDir });
  } catch (error) {
    return {
      ok: false,
      message: `ベースのコミットの設定を読めません: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const settings = config.staging;
  if (settings === null) {
    return { ok: false, message: "ベースのコミットの設定に staging がありません" };
  }
  if (options.dryRun) {
    return {
      ok: true,
      message: `片付けをやり直すコマンド（一時環境 ${staging.name}）: ${[...config.setup, settings.identity.command, ...settings.cleanup].join("、")}`,
    };
  }
  const runnerEnv = withoutCredentials(env, config.investigation);
  // worktree を作る前に、別名がそろっているかを確かめる
  const { missing } = stagingCredentials(settings, runnerEnv);
  if (missing.length > 0) {
    return {
      ok: false,
      message: `ステージングの認証情報の別名がランナーの環境にありません: ${missing.join("、")}`,
    };
  }
  const k = (staging.cleanup.retries?.length ?? 0) + 1;
  const dir = `cleanup-retry-${k}`;
  const outDir = join(runDir, staging.dir, dir);
  mkdirPrivate(outDir);
  const tmp = `${run.worktree}${STAGING_CLEANUP_WORKTREE_SUFFIX}`;
  discardWorktree(repoDir, tmp);
  const added = git(["worktree", "add", "--detach", tmp, staging.headCommit], repoDir);
  if (!added.ok) {
    return {
      ok: false,
      message: `段を動かしたコミット（${staging.headCommit}）の worktree を作れません: ${added.out}`,
    };
  }
  guardWorktree(tmp);
  // 作業役のコミットの setup を動かすので、始めから違いを認めない
  watchWorker(tmp, staging.headCommit);
  try {
    const workDir = join(tmp, run.projectDir);
    const childEnv = withoutStagingAliases(runnerEnv);
    const encoding = systemFallbackEncoding();
    const runSetup = async (prefix: string, code: "base" | "candidate") =>
      withSetupTurn(tmp, code, async () => {
        for (const [index, command] of config.setup.entries()) {
          output.stdout(`片付けの前に setup を動かします: ${command}\n`);
          const log = `${prefix}-${index + 1}.log`;
          const exit = await executeCommand(
            command,
            workDir,
            childEnv,
            config.commandTimeoutSeconds * 1000,
            join(outDir, log),
            encoding,
          );
          const ok = exit.exitCode === 0 && !exit.timedOut && exit.spawnError === null;
          if (!ok) return { command, log };
        }
        return null;
      });
    let failed: Awaited<ReturnType<typeof runSetup>> = null;
    if (config.setup.length > 0 && needsBaseSetup(tmp)) {
      // hook に worktree のパスを書く道具のため、ベースのコードの setup をここで動かしてから、段を動かしたコミットに移る
      const atBase = git(["checkout", "--quiet", "--detach", run.base.commit], tmp);
      if (!atBase.ok) {
        return { ok: false, message: `ベースのコミットを取り出せません: ${atBase.out}` };
      }
      failed = await runSetup("setup-base", "base");
      dropLinks(tmp);
      const moved = git(["checkout", "--quiet", "--force", "--detach", staging.headCommit], tmp);
      if (!moved.ok) {
        return { ok: false, message: `段を動かしたコミットを取り出せません: ${moved.out}` };
      }
    }
    failed ??= await runSetup("setup", "candidate");
    if (failed !== null) {
      const withheld = withheldTokensNote(childEnv);
      const retry: StagingCleanupRetry = {
        at: new Date((options.now ?? Date.now)()).toISOString(),
        status: "skipped",
        failedCommands: [],
        reason: `setup の ${failed.command} が落ちたので、片付けませんでした（ログ: ${staging.dir}/${dir}/${failed.log}）${withheld === null ? "" : `。${withheld}`}`,
        dir,
      };
      recordRetry(runDir, retry);
      return { ok: false, message: retry.reason ?? "" };
    }
    const retry = await retryStagingCleanup({
      settings,
      deny: config.production.deny,
      workDir,
      outDir,
      dir,
      runnerEnv,
      name: staging.name,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    recordRetry(runDir, retry);
    return retry.status === "done"
      ? { ok: true, message: `一時環境 ${staging.name} を片付けました` }
      : {
          ok: false,
          message: `一時環境 ${staging.name} を片付けられませんでした: ${retry.reason ?? retry.status}（ログ: ${staging.dir}/${dir}/）`,
        };
  } finally {
    endWatch(tmp);
    discardWorktree(repoDir, tmp);
  }
}

/**
 * やり直しの結果を run.json に足す。ほかの項目を落とさないよう、読んだ JSON の staging の片付けだけを書き換え、
 * 書く前に形を確かめる。片付けたら、記録と試行の要約の片付けを done にする
 */
function recordRetry(runDir: string, retry: StagingCleanupRetry): void {
  const file = join(runDir, RUN_RECORD_FILE);
  const raw = JSON.parse(readFileSync(file, "utf8")) as {
    staging: {
      dir: string;
      cleanup: { status: string; retries?: StagingCleanupRetry[] };
    };
    attempts: { staging?: { dir: string; cleanup: string } }[];
  };
  const cleanup = raw.staging.cleanup;
  cleanup.retries = [...(cleanup.retries ?? []), retry];
  if (retry.status === "done") {
    cleanup.status = "done";
    for (const attempt of raw.attempts) {
      if (attempt.staging?.dir === raw.staging.dir) attempt.staging.cleanup = "done";
    }
  }
  const parsed = parseRunRecord(raw);
  if (!parsed.ok) throw new Error(`書き換えた run.json の形が崩れました: ${parsed.reason}`);
  writeJsonRecord(runDir, RUN_RECORD_FILE, raw);
}
