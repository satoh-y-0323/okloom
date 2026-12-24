/**
 * `okloom clean`：終わった実行の worktree（と、指定すればブランチ）を片付ける（docs/decisions.md「M2 #60」）。
 *
 * 対象は実行記録（records.ts）を読める実行のうち、終わったもの（status が running でない）。
 * worktree は worktree-removal.ts で消す。コミットされていない変更や、追跡していないファイルがあれば
 * 断られるので、その worktree は残して理由を出す（--force で消す）。ブランチは --branches のときだけ
 * 消す（人に回した実行のコミットは、push していなければ手元のブランチにしかない）。
 * 残っているのが E2E の証拠の置き場所（ベースのコミットの設定の e2e.evidence）の中の管理外のファイルだけなら、
 * 先にそれを消す。.gitignore になくても、ゲートの E2E が毎回作る出力なので（docs/decisions.md「M3 #105」）。リモートのブランチ・
 * 実行記録・PR と Issue には触れない。
 *
 * 評価セットの採点（`okloom eval`。`okloom compare` の中の採点も同じ）の worktree とブランチ
 * （`okloom/eval-<事例>-<実行 ID>`）も片付ける（docs/decisions.md「M4 #148」）。採点はふだん自分で片付けるので、
 * 残るのは途中で止まったときか `--keep-worktrees` のとき。採点の実行記録の status は結末を書いた後も worktree を
 * 使う（checks を確かめる）ので、採点ごとに見分ける：`result.json` があれば終わった、なければ `process.json`
 * （liveness.ts）で止まったか動いているかを決める。動いている・分からない採点のものは消さない。
 * 採点のブランチは採点の使い捨てなので、--branches がなくても消す。
 *
 * worktree を消す前に、その中で起動されたまま残ったプロセス（作業役のテストが起動したサーバーなど）を止める
 * （leftover-processes.ts。docs/decisions.md「M5 #185」）。見つけ方は作業ディレクトリとコマンドラインで、
 * Windows はコマンドラインだけ（ジョブは Okloom が終われば OS が片付けている）。
 *
 * ステージングの段で片付けが落ちた実行は、`--staging` を付けたときだけ片付けをやり直す（staging-cleanup.ts。
 * docs/decisions.md「#311」）。付けなければ、片付けが残っている実行と、やり直し方を示すだけにする。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import { isEvidencePath, readConfigAtRef } from "./config.ts";
import { findProcessesIn, formatSweep, sweepLeftoverProcesses } from "./leftover-processes.ts";
import { type Liveness, livenessOf } from "./liveness.ts";
import { staysInside } from "./real-path.ts";
import { evalsDirOf, type RunRecord, readRunRecords, runsDirOf } from "./records.ts";
import {
  claimLockName,
  formatOwner,
  LockError,
  localLocks,
  MERGE_LOCK_NAME,
  originLocks,
} from "./remote-lock.ts";
import { leftCacheOf, removeTree } from "./sandbox-cache.ts";
import { hasPendingStagingCleanup, retryRunStagingCleanup } from "./staging-cleanup.ts";
import { checkedCwd, guardLeftWorktree, worktreeGit } from "./worktree-guard.ts";
import { pruneWorktrees, removeWorktree, WorktreeRemovalError } from "./worktree-removal.ts";

/** eval.ts の EVAL_RESULT_FILE の写し（eval.ts → run.ts → clean.ts の循環を避ける。clean.test.ts が食い違いを検出する） */
export const EVAL_RESULT_FILE_COPY = "result.json";

export const CLEAN_HELP = `使い方: okloom clean [オプション]

終わった okloom run の worktree を片付ける。対象は、git の共通ディレクトリの下の okloom/runs/ に
実行記録があり、終わった（実行中でない）実行。実行記録・リモートのブランチ・PR・Issue には触れない。
コミットされていない変更や、追跡していないファイル（.gitignore で除いたものと、E2E の証拠の置き場所の
中のものは除く）が残る worktree は、消さずに理由を出す。

worktree を消す前に、その中で起動されたまま残ったプロセス（テストが起動したサーバーなど）を止める。

okloom eval・okloom compare の採点（okloom/evals/）が残した worktree と手元のブランチ
（okloom/eval-<事例>-<実行 ID>）も片付ける。対象は、終わった採点（result.json がある）と、途中で止まった
採点（PC の再起動より前に始めたか、採点のプロセスがもうない）。動いている採点と、動いているか
分からない採点（別の機械で動かした・この版より前の okloom で動かした）のものは消さない。

ステージングの段（設定の staging）で一時環境の片付けが落ちた実行は、--staging を付けたときだけ
片付けをやり直す。段を動かしたコミットの一時的な worktree を作り、ベースのコミットの設定の setup を
動かしてから、段と同じく production.deny・認証情報の別名（OKLOOM_STAGING_）・身元を確かめて、
片付けのコマンドを動かす。結果は run.json の staging.cleanup.retries に残す。付けなければ、
片付けが残っている実行を示すだけにする。

チームで使う印（origin の参照 refs/okloom/。docs/decisions.md「#334」）は、止まった実行が残したときだけ人が
消す。--merge-lock は自動マージの順番の印を、--claim <番号> はその Issue の取り込みの印を、持ち主を表示して
から消す（origin がなければ、お試しモードの git の共通ディレクトリの下の印）。どちらかを付けたときは、印だけを
消して worktree は片付けない。まだ動いている実行の印を消すと、マージが重なったり Issue を二重に取り込んだり
するので、持ち主の実行が止まっていることを確かめてから使う。

終了コード: 0 = 片付けた（片付けるものがなかった）、1 = 消せないもの・片付けられない一時環境があった

オプション:
  --branches   worktree に加えて、手元のブランチ（okloom/issue-<番号>-<実行 ID>）も消す。
               push していないコミットは消える（採点のブランチは、これがなくても消す）
  --force      コミットされていない変更があっても worktree を消す
  --staging    ステージングの一時環境の片付けが落ちた実行の、片付けをやり直す
  --merge-lock 止まった実行が残した、自動マージの順番の印（origin の refs/okloom/merge-lock）を消す
  --claim <番号>
               止まった実行が残した、Issue の取り込みの印（origin の refs/okloom/claims/issue-<番号>）を消す
  --dry-run    消さずに、消すものを表示する
  -h, --help   この説明を表示する
`;

function git(args: readonly string[], cwd: string): { ok: boolean; out: string } {
  const result = spawnSync("git", worktreeGit(args, cwd), {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error !== undefined) {
    return { ok: false, out: `git を起動できません: ${result.error.message}` };
  }
  return {
    ok: result.status === 0,
    out: (result.status === 0 ? result.stdout : result.stderr || result.stdout).trim(),
  };
}

export type CleanOptions = {
  /** 手元のブランチも消す */
  readonly branches: boolean;
  /** コミットされていない変更があっても worktree を消す */
  readonly force: boolean;
  /** 消さずに、消すものだけを返す */
  readonly dryRun: boolean;
  /** ステージングの一時環境の片付けをやり直す（`okloom clean` の入口だけが使う。省けばやり直さない） */
  readonly staging?: boolean;
};

/** 1 つの実行の片付けの結果 */
export type CleanResult = {
  /** 消した（dryRun なら消すはずの）もの。「worktree <パス>」「ブランチ <名前>」 */
  readonly removed: readonly string[];
  /** 消せなかったものと理由 */
  readonly failed: readonly string[];
  /** worktree に残ったプロセスを止めた（dryRun なら止めるはずの）ことの説明。なければ空 */
  readonly processes: readonly string[];
};

/**
 * worktree に残っているのが証拠の置き場所の中の管理外のファイルだけなら、置き場所を消す。
 * ほかの変更があるか、設定を読めなければ何もしない（removeWorktree が断る）
 */
function removeLeftoverEvidence(run: RunRecord): void {
  const status = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], run.worktree);
  if (!status.ok || status.out === "") return;
  let config: ReturnType<typeof readConfigAtRef>;
  try {
    config = readConfigAtRef({
      repoDir: checkedCwd(run.worktree),
      ref: run.base.commit,
      projectDir: run.projectDir,
    });
  } catch {
    return;
  }
  const entries = status.out.split("\0").filter((entry) => entry !== "");
  const onlyEvidence = entries.every(
    (entry) => entry.startsWith("?? ") && isEvidencePath(config, run.projectDir, entry.slice(3)),
  );
  if (!onlyEvidence) return;
  // 途中がリンクで worktree の外に出る置き場所には触れない（removeWorktree が未コミットとして断る）
  const inside = (path: string): boolean =>
    staysInside(run.worktree, dirname(join(run.worktree, run.projectDir, path)));
  if (!config.e2e.evidence.every(inside)) return;
  for (const path of config.e2e.evidence) {
    rmSync(join(run.worktree, run.projectDir, path), { recursive: true, force: true });
  }
}

/** 1 つの実行の worktree と、指定すればブランチを消す。もう無いものは何もしない */
export async function cleanRun(
  repoDir: string,
  run: RunRecord,
  options: CleanOptions,
): Promise<CleanResult> {
  const removed: string[] = [];
  const failed: string[] = [];
  const processes: string[] = [];
  let worktreeRemains = false;
  if (existsSync(run.worktree)) {
    const label = `worktree ${run.worktree}`;
    // 残ったプロセスが worktree を使っていると消せないので、先に止める（decisions.md「M5 #185」）
    if (options.dryRun) {
      const { found } = findProcessesIn(run.worktree);
      for (const item of found) processes.push(`止めるプロセス PID ${item.pid}`);
    } else {
      const sweep = await sweepLeftoverProcesses({
        dir: run.worktree,
        job: null,
        env: process.env,
      });
      const text = formatSweep(sweep, "実行");
      if (text !== null) processes.push(...text.split("\n"));
    }
    // 作業役の動いた worktree の中では、git の設定が作ったときのままのときだけ git を動かす（--force は中を見ない）
    const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir);
    const unchanged = options.force || (common.ok && guardLeftWorktree(run.worktree, common.out));
    if (!options.dryRun && !options.force && unchanged) removeLeftoverEvidence(run);
    try {
      if (!unchanged) {
        throw new WorktreeRemovalError("worktree の git の設定が、作ったときから変わっています");
      }
      if (!options.dryRun) removeWorktree(repoDir, run.worktree, { force: options.force });
      removed.push(label);
    } catch (error) {
      worktreeRemains = true;
      const reason = error instanceof Error ? error.message : String(error);
      failed.push(`${label}: ${reason}（変更を確かめてから --force で消せます）`);
    }
  }
  // 途中で止まった実行の依存のキャッシュ（sandbox-cache.ts。decisions.md「#407」）
  const cache = leftCacheOf(run.worktree);
  if (cache !== null && !worktreeRemains) {
    const label = `依存のキャッシュ ${cache}`;
    try {
      if (!options.dryRun) removeTree(cache);
      removed.push(label);
    } catch (error) {
      failed.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (options.branches) {
    const ref = `refs/heads/${run.branch}`;
    if (git(["show-ref", "--verify", "--quiet", ref], repoDir).ok) {
      const label = `ブランチ ${run.branch}`;
      if (worktreeRemains) {
        failed.push(`${label}: worktree が残っているので消しません`);
      } else {
        const result = options.dryRun
          ? { ok: true, out: "" }
          : git(["branch", "-D", run.branch], repoDir);
        if (result.ok) removed.push(label);
        else failed.push(`${label}: ${result.out}`);
      }
    }
  }
  return { removed, failed, processes };
}

/** `okloom clean` の入口。終了コードを返す */
export function cleanCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
): number | Promise<number> {
  let values: {
    branches?: boolean;
    force?: boolean;
    "dry-run"?: boolean;
    staging?: boolean;
    "merge-lock"?: boolean;
    claim?: string[];
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        branches: { type: "boolean" },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
        staging: { type: "boolean" },
        "merge-lock": { type: "boolean" },
        claim: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    output.stderr(
      `okloom clean: ${error instanceof Error ? error.message : String(error)}\n\n${CLEAN_HELP}`,
    );
    return 1;
  }
  if (values.help === true) {
    output.stdout(CLEAN_HELP);
    return 0;
  }
  if (values["merge-lock"] === true || values.claim !== undefined) {
    return cleanLocks(
      { mergeLock: values["merge-lock"] === true, claims: values.claim ?? [] },
      values["dry-run"] === true,
      output,
      cwd,
    );
  }
  const options: CleanOptions = {
    branches: values.branches === true,
    force: values.force === true,
    dryRun: values["dry-run"] === true,
    staging: values.staging === true,
  };
  let runsDir: string;
  try {
    runsDir = runsDirOf(cwd);
  } catch (error) {
    output.stderr(`okloom clean: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  return cleanAll(runsDir, options, output, cwd);
}

/** チームで使う印を消す（decisions.md「#334」）。持ち主を表示してから消す */
function cleanLocks(
  target: { readonly mergeLock: boolean; readonly claims: readonly string[] },
  dryRun: boolean,
  output: Output,
  cwd: string,
): number {
  const numbers: number[] = [];
  for (const text of target.claims) {
    if (!/^[1-9][0-9]*$/.test(text)) {
      output.stderr(`okloom clean: --claim には Issue の番号を指定してください: ${text}\n`);
      return 1;
    }
    numbers.push(Number(text));
  }
  const names = [
    ...(target.mergeLock ? [MERGE_LOCK_NAME] : []),
    ...numbers.map((n) => claimLockName(n)),
  ];
  try {
    const top = git(["rev-parse", "--show-toplevel"], cwd);
    if (!top.ok) throw new LockError(top.out);
    const locks = git(["remote", "get-url", "origin"], top.out).ok
      ? originLocks(top.out)
      : localLocks(top.out);
    for (const name of names) {
      const owner = locks.holder(name);
      const where = locks.where(name);
      if (owner === undefined) {
        output.stdout(`印はありません: ${where}\n`);
        continue;
      }
      if (dryRun) {
        output.stdout(`消す印: ${where}（${formatOwner(owner)}）\n`);
        continue;
      }
      output.stdout(
        locks.remove(name)
          ? `印を消しました: ${where}（${formatOwner(owner)}）\n`
          : `印はもうありませんでした: ${where}\n`,
      );
    }
  } catch (error) {
    if (!(error instanceof LockError)) throw error;
    output.stderr(`okloom clean: ${error.message}\n`);
    return 1;
  }
  return 0;
}

async function cleanAll(
  runsDir: string,
  options: CleanOptions,
  output: Output,
  cwd: string,
): Promise<number> {
  const { runs } = readRunRecords(runsDir);
  let removedCount = 0;
  let failedCount = 0;
  // 片付けのやり直しは、実行の worktree を消す前に済ませる（どちらも互いに使わないが、出力の順をそろえる）
  for (const { run, dir } of runs) {
    if (!hasPendingStagingCleanup(run)) continue;
    const label = `${run.runId}（Issue #${run.issue.number}）のステージングの一時環境 ${run.staging?.name ?? "?"}`;
    if (options.staging !== true) {
      output.stdout(
        `片付けが残っています: ${label}。okloom clean --staging で片付けをやり直せます\n`,
      );
      continue;
    }
    const outcome = await retryRunStagingCleanup({
      repoDir: cwd,
      runDir: dir,
      run,
      env: process.env,
      dryRun: options.dryRun,
      output,
    });
    if (outcome.ok) {
      output.stdout(`${label}: ${outcome.message}\n`);
      removedCount += 1;
    } else {
      output.stderr(`片付けられません: ${label}: ${outcome.message}\n`);
      failedCount += 1;
    }
  }
  for (const { run } of runs) {
    if (run.status === "running") continue;
    const result = await cleanRun(cwd, run, options);
    for (const item of result.processes) {
      output.stdout(`${run.runId}（Issue #${run.issue.number}）の ${item}\n`);
    }
    for (const item of result.removed) {
      output.stdout(
        `${options.dryRun ? "消すもの" : "消しました"}: ${run.runId}（Issue #${run.issue.number}、${run.status}）の ${item}\n`,
      );
    }
    for (const item of result.failed) {
      output.stderr(`消せません: ${run.runId}（Issue #${run.issue.number}）の ${item}\n`);
    }
    removedCount += result.removed.length;
    failedCount += result.failed.length;
  }
  const evals = await cleanEvals(cwd, options, output);
  removedCount += evals.removed;
  failedCount += evals.failed;
  if (!options.dryRun) pruneWorktrees(cwd);
  if (removedCount === 0 && failedCount === 0) {
    output.stdout("片付けるものはありません\n");
  }
  return failedCount === 0 ? 0 : 1;
}

/** 採点が終わったか・止まったか・動いているかを、採点の置き場所（okloom/evals/<採点 ID>/）から決める */
export function evalLiveness(evalDir: string): Liveness | { readonly state: "finished" } {
  if (existsSync(join(evalDir, EVAL_RESULT_FILE_COPY))) return { state: "finished" };
  return livenessOf(evalDir);
}

/** 採点の worktree とブランチを片付ける。消したものと消せなかったものの数を返す */
async function cleanEvals(
  cwd: string,
  options: CleanOptions,
  output: Output,
): Promise<{ removed: number; failed: number }> {
  const evalsDir = evalsDirOf(cwd);
  if (!existsSync(evalsDir)) return { removed: 0, failed: 0 };
  let removed = 0;
  let failed = 0;
  const evalIds = readdirSync(evalsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const evalId of evalIds) {
    const evalDir = join(evalsDir, evalId);
    const leftovers = readRunRecords(join(evalDir, "runs")).runs.filter(
      ({ run }) =>
        existsSync(run.worktree) ||
        leftCacheOf(run.worktree) !== null ||
        git(["show-ref", "--verify", "--quiet", `refs/heads/${run.branch}`], cwd).ok,
    );
    if (leftovers.length === 0) continue;
    const liveness = evalLiveness(evalDir);
    if (liveness.state === "alive") {
      output.stdout(
        `残します: 採点 ${evalId} の worktree とブランチ ${leftovers.length} 件（${liveness.reason}）\n`,
      );
      continue;
    }
    if (liveness.state === "unknown") {
      output.stderr(
        `消せません: 採点 ${evalId} の worktree とブランチ ${leftovers.length} 件（${liveness.reason}。止まっていると確かめてから git worktree remove と git branch -D で消してください）\n`,
      );
      failed += 1;
      continue;
    }
    const state =
      liveness.state === "finished" ? "終わった採点" : `止まった採点。${liveness.reason}`;
    for (const { run } of leftovers) {
      const label = `採点 ${evalId}（${state}）の ${run.runId}（事例 ${run.eval?.caseId ?? "?"}）`;
      const result = await cleanRun(cwd, run, { ...options, branches: true });
      for (const item of result.processes) output.stdout(`${label}の ${item}\n`);
      for (const item of result.removed) {
        output.stdout(`${options.dryRun ? "消すもの" : "消しました"}: ${label}の ${item}\n`);
      }
      for (const item of result.failed) {
        output.stderr(`消せません: ${label}の ${item}\n`);
      }
      removed += result.removed.length;
      failed += result.failed.length;
    }
  }
  return { removed, failed };
}
