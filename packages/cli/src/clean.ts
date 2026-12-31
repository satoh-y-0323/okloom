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
 * worktree を消してよいと確かめてから、その中で起動されたまま残ったプロセス（作業役のテストが起動したサーバーなど）を止める
 * （leftover-processes.ts。docs/decisions.md「M5 #185」）。見つけ方は作業ディレクトリとコマンドラインで、
 * Windows はコマンドラインだけ（ジョブは Okloom が終われば OS が片付けている）。
 *
 * `--worktree <パス>` は、上の対象にならないものも含めて、Okloom が作った worktree を 1 つだけ片付ける（骨組み・
 * セキュリティ事案・動いているか分からない採点。docs/decisions.md「#435」）。
 *
 * ステージングの段で片付けが落ちたか、片付けの前に止まった実行は、`--staging` を付けたときだけ片付けをやり直す（staging-cleanup.ts。
 * docs/decisions.md「#311」）。付けなければ、片付けが残っている実行と、やり直し方を示すだけにする。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import { isEvidencePath, type OkloomConfig, readConfigAtRef } from "./config.ts";
import { findProcessesIn, formatSweep, sweepLeftoverProcesses } from "./leftover-processes.ts";
import { type Liveness, livenessOf } from "./liveness.ts";
import { leftMutationScratch } from "./mutation-scratch.ts";
import { staysInside } from "./real-path.ts";
import {
  evalsDirOf,
  parseRunRecord,
  RUN_RECORD_FILE,
  type RunRecord,
  readRunRecords,
  runsDirOf,
} from "./records.ts";
import {
  claimLockName,
  formatOwner,
  LockError,
  localLocks,
  MERGE_LOCK_NAME,
  originLocks,
} from "./remote-lock.ts";
import { leftCacheOf, removeTree } from "./sandbox-cache.ts";
import { scratchRoot } from "./scratch-dir.ts";
import { leftStagingOf, retryRunStagingCleanup } from "./staging-cleanup.ts";
import { checkedCwd, guardLeftWorktree, runGit } from "./worktree-guard.ts";
import {
  assertRemovable,
  canonical,
  isEmptyDir,
  isInside,
  isRegisteredWorktree,
  pruneWorktrees,
  removeWorktree,
  WorktreeRemovalError,
} from "./worktree-removal.ts";

/** eval.ts の EVAL_RESULT_FILE の写し（eval.ts → run.ts → clean.ts の循環を避ける。clean.test.ts が食い違いを検出する） */
export const EVAL_RESULT_FILE_COPY = "result.json";

export const CLEAN_HELP = `使い方: okloom clean [オプション]

終わった okloom run の worktree を片付ける。対象は、git の共通ディレクトリの下の okloom/runs/ に
実行記録があり、終わった（実行中でない）実行。実行記録・リモートのブランチ・PR・Issue には触れない。
コミットされていない変更や、追跡していないファイル（.gitignore で除いたものと、E2E の証拠の置き場所の
中のもの、途中で止まったミューテーションテストの作業用の場所は除く）が残る worktree は、消さずに理由を出す。

消すと決めた worktree の中で起動されたまま残ったプロセス（テストが起動したサーバーなど）は、消す前に止める。

okloom eval・okloom compare の採点（okloom/evals/）が残した worktree と手元のブランチ
（okloom/eval-<事例>-<実行 ID>）も片付ける。対象は、終わった採点（result.json がある）と、途中で止まった
採点（PC の再起動より前に始めたか、採点のプロセスがもうない）。動いている採点と、動いているか
分からない採点（別の機械で動かした・この版より前の okloom で動かした）のものは消さない。

ステージングの段（設定の staging）で一時環境の片付けが落ちたか、片付ける前に途中で止まった実行は、
--staging を付けたときだけ片付けをやり直す。段を動かしたコミットの一時的な worktree を作り、ベースのコミットの設定の setup を
動かしてから、段と同じく production.deny・認証情報の別名（OKLOOM_STAGING_）・身元を確かめて、
片付けのコマンドを動かす。結果は run.json の staging.cleanup.retries に残す。付けなければ、
片付けが残っている実行を示すだけにする。途中で止まった実行は、始めたプロセスが止まり、その worktree で
起動されたプロセスも残っていないと確かめられたときだけ片付ける。確かめられなければ、名前と理由を示すだけにする
（別の機械で動かした実行など。--force でも片付けない）。

チームで使う印（origin の参照 refs/okloom/。docs/decisions.md「#334」）は、止まった実行が残したときだけ人が
消す。--merge-lock は自動マージの順番の印を、--claim <番号> はその Issue の取り込みの印を、持ち主を表示して
から消す。お試しモードの Issue は origin の Issue と番号が重なるので、その印は --claim <番号> --local で消す。
どちらかを付けたときは、印だけを消して worktree は片付けない。まだ動いている実行の印を消すと、マージが重なったり Issue を二重に取り込んだり
するので、持ち主の実行が止まっていることを確かめてから使う。

--worktree で消すのは、このリポジトリに登録された worktree のうち、Okloom が作ったもの（Okloom のホームの
worktree の置き場所の中か、使った実行の記録があるもの）だけ。ロックした worktree は消さない。動いている採点の
worktree も消さない。実行記録が実行中（running）か読めないものは、止まっていることを確かめてから --force を
付ける。--branches で消すのは、実行記録に書いたブランチが worktree のブランチと同じときだけ。

終了コード: 0 = 片付けた（片付けるものがなかった）、1 = 消せないもの・片付けられない一時環境があった

オプション:
  --branches   worktree に加えて、手元のブランチ（okloom/issue-<番号>-<実行 ID>）も消す。
               push していないコミットは消える（採点のブランチは、これがなくても消す）
  --force      コミットされていない変更があっても worktree を消す
  --staging    ステージングの一時環境の片付けが落ちたか途中で止まった実行の、片付けをやり直す
  --worktree <パス>
               指定した worktree を 1 つだけ片付ける。調べられるよう残した骨組み・セキュリティ事案の worktree や、
               動いているか分からない採点のものに使う。--force・--branches・--dry-run と組み合わせられる
  --merge-lock 止まった実行が残した、自動マージの順番の印（origin の refs/okloom/merge-lock）を消す
  --claim <番号>
               止まった実行が残した、Issue の取り込みの印（origin の refs/okloom/claims/issue-<番号>）を消す
  --local      --claim と一緒に使い、origin ではなくお試しモードの Issue の印を消す
  --dry-run    消さずに、消すものを表示する
  -h, --help   この説明を表示する
`;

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
 * worktree に残っているのが、証拠の置き場所の中の管理外のファイルと、途中で止まったミューテーションテストの作業用の
 * 場所（mutation-scratch.ts）だけなら、消してよい置き場所を返す。何も残っていない・ほかの変更がある・設定を
 * 読めないなら空（変更があれば assertRemovable が断る）。run が null（記録を読めない）なら、証拠は見分けない
 */
function removableLeftovers(
  worktree: string,
  run: RunRecord | null,
  configOf?: () => OkloomConfig,
): string[] {
  const status = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], worktree);
  if (!status.ok || status.out === "") return [];
  const scratch = leftMutationScratch(worktree);
  const entries = status.out
    .split("\0")
    .filter((entry) => entry !== "")
    .filter((entry) => !scratch.some((name) => entry.startsWith(`?? ${name}/`)));
  const scratchPaths = scratch.map((name) => join(worktree, name));
  if (entries.length === 0) return scratchPaths;
  if (run === null) return [];
  let config: OkloomConfig;
  try {
    config =
      configOf?.() ??
      readConfigAtRef({
        repoDir: checkedCwd(run.worktree),
        ref: run.base.commit,
        projectDir: run.projectDir,
      });
  } catch {
    return [];
  }
  const onlyEvidence = entries.every(
    (entry) => entry.startsWith("?? ") && isEvidencePath(config, run.projectDir, entry.slice(3)),
  );
  if (!onlyEvidence) return [];
  // 途中がリンクで worktree の外に出る置き場所には触れない（未コミットとして断る）
  const inside = (path: string): boolean =>
    staysInside(run.worktree, dirname(join(run.worktree, run.projectDir, path)));
  if (!config.e2e.evidence.every(inside)) return [];
  // 末尾の / を外し、置き場所がリンクならリンクだけを外す
  return [
    ...scratchPaths,
    ...config.e2e.evidence.map((path) => resolve(run.worktree, run.projectDir, path)),
  ];
}

/**
 * 終わった実行の worktree に、コミットしていない変更がないかを確かめる。あれば WorktreeRemovalError を投げる。証拠の置き場所の
 * 出力とミューテーションテストの作業用の場所だけなら、その置き場所を返す。configOf は、置き場所を決める設定（省略時はベースのコミットのもの）
 */
export function assertUnchanged(
  repoDir: string,
  worktree: string,
  record: RunRecord | null,
  configOf?: () => OkloomConfig,
): string[] {
  // 作業役の動いた worktree の中では、git の設定が作ったときのままのときだけ git を動かす
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir);
  if (!common.ok || !guardLeftWorktree(worktree, common.out)) {
    throw new WorktreeRemovalError("worktree の git の設定が、作ったときから変わっています", {
      next: "force",
    });
  }
  const leftovers = removableLeftovers(worktree, record, configOf);
  assertRemovable(repoDir, worktree, { force: false, ignoreChanges: leftovers.length > 0 });
  return leftovers;
}

/** 片付ける worktree とブランチ。record は、証拠の置き場所を決めるのに使う実行記録 */
type CleanTarget = {
  readonly worktree: string;
  readonly branch: string | null;
  readonly record: RunRecord | null;
};

/** 1 つの実行の worktree と、指定すればブランチを消す。もう無いものは何もしない */
export function cleanRun(
  repoDir: string,
  run: RunRecord,
  options: CleanOptions,
): Promise<CleanResult> {
  return cleanTarget(repoDir, { worktree: run.worktree, branch: run.branch, record: run }, options);
}

async function cleanTarget(
  repoDir: string,
  run: CleanTarget,
  options: CleanOptions,
): Promise<CleanResult> {
  const removed: string[] = [];
  const failed: string[] = [];
  const processes: string[] = [];
  let worktreeRemains = false;
  const present = existsSync(run.worktree);
  if (present || isRegisteredWorktree(repoDir, run.worktree)) {
    const label = present
      ? `worktree ${run.worktree}`
      : `worktree の登録 ${run.worktree}（ディレクトリはもうない）`;
    /** 消してよいかを確かめ、先に消す置き場所（証拠など）を返す。何も変えない */
    const check = (): string[] => {
      const here = canonical(repoDir);
      const root = canonical(run.worktree);
      if (here !== null && root !== null && isInside(root, here)) {
        throw new WorktreeRemovalError(
          "カレントディレクトリがこの worktree の中なので消しません。外のディレクトリから動かしてください",
        );
      }
      // 登録・ロック・.git の確かめは、--force でも同じ。worktree の中で git を動かさない
      assertRemovable(repoDir, run.worktree, { force: true });
      let leftovers: string[] = [];
      if (present && !options.force && !isEmptyDir(run.worktree)) {
        // --force は中を見ない
        leftovers = assertUnchanged(repoDir, run.worktree, run.record);
      } else assertRemovable(repoDir, run.worktree, { force: options.force });
      return leftovers;
    };
    try {
      check();
      // 残ったプロセスが worktree を使っていると消せないので、消すと決まってから止める（decisions.md「M5 #185」「#435」）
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
        // 止めるまでの間に、プロセスが何か書いたかもしれない
        for (const path of check()) removeTree(path);
        removeWorktree(repoDir, run.worktree, { force: options.force, keepForRetry: true });
      }
      removed.push(label);
    } catch (error) {
      worktreeRemains = true;
      const reason = error instanceof Error ? error.message : String(error);
      const next = error instanceof WorktreeRemovalError ? error.next : null;
      const hint =
        next === "force"
          ? "（変更を確かめてから --force で消せます）"
          : next === "retry"
            ? "（使っているプログラムや端末を閉じてから、--force を付けてもう一度動かしてください）"
            : "";
      failed.push(`${label}: ${reason}${hint}`);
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
  if (options.branches && run.branch !== null) {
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
    local?: boolean;
    worktree?: string;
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
        local: { type: "boolean" },
        worktree: { type: "string" },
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
  if (
    values.worktree !== undefined &&
    (values["merge-lock"] === true || values.claim !== undefined || values.staging === true)
  ) {
    output.stderr(
      "okloom clean: --worktree は --staging・--merge-lock・--claim と一緒に使えません\n",
    );
    return 1;
  }
  if (values.local === true && values.claim === undefined) {
    output.stderr("okloom clean: --local は --claim と一緒に使ってください\n");
    return 1;
  }
  if (values["merge-lock"] === true || values.claim !== undefined) {
    return cleanLocks(
      {
        mergeLock: values["merge-lock"] === true,
        claims: values.claim ?? [],
        local: values.local === true,
      },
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
  if (values.worktree !== undefined) {
    return cleanOneWorktree(resolve(cwd, values.worktree), options, output, cwd);
  }
  let runsDir: string;
  try {
    runsDir = runsDirOf(cwd);
  } catch (error) {
    output.stderr(`okloom clean: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  // 途中で止まった okloom が残した、git の一時ファイルも片付ける（docs/decisions.md「#446」）
  if (!options.dryRun && existsSync(dirname(runsDir))) scratchRoot(dirname(dirname(runsDir)));
  return cleanAll(runsDir, options, output, cwd);
}

/** チームで使う印を消す（decisions.md「#334」）。持ち主を表示してから消す */
function cleanLocks(
  target: {
    readonly mergeLock: boolean;
    readonly claims: readonly string[];
    /** 取り込みの印を、お試しモードの手元のものにする */
    readonly local: boolean;
  },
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
    const hasOrigin = git(["remote", "get-url", "origin"], top.out).ok;
    if (numbers.length > 0 && !target.local && !hasOrigin) {
      throw new LockError(
        "origin がないので、取り込みの印を消せません。お試しモードの印なら、--claim に --local を付けてください",
      );
    }
    const origin = hasOrigin ? [originLocks(top.out)] : [];
    const local = [localLocks(top.out)];
    let failed = false;
    for (const name of names) {
      // 順番の印は 1 つのものなので、手元に残ったものも見る。取り込みの印は、お試しモードと origin で同じ番号が別の Issue を指す
      const stores =
        name === MERGE_LOCK_NAME ? [...origin, ...local] : target.local ? local : origin;
      for (const locks of stores) {
        const where = locks.where(name);
        try {
          const owner = locks.holder(name);
          if (owner === undefined) {
            if (locks === stores[0]) output.stdout(`印はありません: ${where}\n`);
            continue;
          }
          if (dryRun) {
            output.stdout(`消す印: ${where}（${formatOwner(owner)}）\n`);
            continue;
          }
          output.stdout(
            locks.remove(name, owner)
              ? `印を消しました: ${where}（${formatOwner(owner)}）\n`
              : locks.holder(name) === undefined
                ? `印はもうありませんでした: ${where}\n`
                : `印は別の実行のものに変わっていたので、消していません: ${where}\n`,
          );
        } catch (error) {
          if (!(error instanceof LockError)) throw error;
          output.stderr(`okloom clean: ${error.message}\n`);
          failed = true;
        }
      }
    }
    if (failed) return 1;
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
    const left = leftStagingOf(run, dir);
    if (left.kind === "none") continue;
    const label = `${run.runId}（Issue #${run.issue.number}）のステージングの一時環境 ${run.staging?.name ?? "?"}`;
    if (left.kind === "unsure") {
      const text = `実行が止まったと確かめられないので、片付けません: ${label}（${left.reason}）\n`;
      if (options.staging !== true) {
        output.stdout(text);
      } else {
        output.stderr(text);
        failedCount += 1;
      }
      continue;
    }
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

/** このリポジトリに登録された worktree（本体を除く）のうち、path のもの */
function registeredWorktree(
  path: string,
  cwd: string,
): { readonly path: string; readonly branch: string | null } | null {
  const list = git(["worktree", "list", "--porcelain"], cwd);
  if (!list.ok) throw new WorktreeRemovalError(list.out);
  const wanted = canonical(path);
  // 最初の項目は、リポジトリの本体
  for (const entry of list.out.split(/\r?\n\r?\n/).slice(1)) {
    const found = /^worktree (.+)$/m.exec(entry)?.[1];
    if (found === undefined || wanted === null || canonical(found) !== wanted) continue;
    return {
      path: resolve(found),
      branch: /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1] ?? null,
    };
  }
  return null;
}

/** Okloom のホームの、worktree の置き場所（<ホーム>/repos/<リポジトリ>/worktrees/）の中か。run.ts の repoStateDir と同じ */
export function inOkloomHome(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const home = canonical(resolve(env.OKLOOM_HOME || join(homedir(), ".okloom")));
  const real = canonical(path);
  if (home === null || real === null || !isInside(join(home, "repos"), real)) return false;
  const parts = relative(join(home, "repos"), real).split(sep);
  return parts.length === 3 && parts[1] === "worktrees";
}

type FoundRecord = {
  readonly dir: string;
  /** 記録の status。run.json がないか読めなければ null */
  readonly status: unknown;
  /** この worktree そのものの記録か。false は、`<実行の worktree>-<用途>` の補助の worktree を作った実行の記録 */
  readonly own: boolean;
  readonly branch: string | null;
  readonly record: RunRecord | null;
};

/**
 * worktree を使った実行の記録（run.json）。okloom/ の下の、実行・採点・骨組み・PoC・事案の記録から探す。記録のディレクトリと
 * worktree はどちらも実行 ID の名前なので、run.json を読めなくても名前が合えば、分からない記録として返す
 */
function recordsOfWorktree(stateDir: string, worktree: string): FoundRecord[] {
  const wanted = canonical(worktree) ?? resolve(worktree);
  const relationOf = (path: string): "own" | "helper" | null =>
    path === wanted ? "own" : wanted.startsWith(`${path}-`) ? "helper" : null;
  const found: FoundRecord[] = [];
  const visit = (dir: string, depth: number): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const named = relationOf(join(dirname(wanted), basename(dir)));
    const hasRecord = entries.some((entry) => entry.name === RUN_RECORD_FILE);
    if (hasRecord || named !== null) {
      let value: { worktree?: unknown; status?: unknown; branch?: unknown } | null = null;
      try {
        value = JSON.parse(readFileSync(join(dir, RUN_RECORD_FILE), "utf8"));
      } catch {
        // 読めない記録は、名前で決める
      }
      if (typeof value?.worktree !== "string") {
        if (named !== null)
          found.push({ dir, status: null, own: named === "own", branch: null, record: null });
        return;
      }
      const relation = relationOf(canonical(value.worktree) ?? resolve(value.worktree));
      if (relation === null) return;
      const parsed = parseRunRecord(value);
      found.push({
        dir,
        status: value.status ?? null,
        own: relation === "own",
        branch: typeof value.branch === "string" ? value.branch : null,
        record: parsed.ok ? parsed.value : null,
      });
      return;
    }
    if (depth === 0) return;
    for (const entry of entries) if (entry.isDirectory()) visit(join(dir, entry.name), depth - 1);
  };
  // いちばん深いのは evals/<採点 ID>/runs/<実行 ID>/
  if (existsSync(stateDir)) visit(stateDir, 4);
  return found;
}

/** `okloom clean --worktree`：Okloom が作った worktree を 1 つだけ片付ける（docs/decisions.md「#435」） */
async function cleanOneWorktree(
  path: string,
  options: CleanOptions,
  output: Output,
  cwd: string,
): Promise<number> {
  const refuse = (reason: string): number => {
    output.stderr(`消せません: worktree ${path}: ${reason}\n`);
    return 1;
  };
  let target: ReturnType<typeof registeredWorktree>;
  let records: FoundRecord[];
  try {
    target = registeredWorktree(path, cwd);
    if (target === null) {
      return refuse("このリポジトリに登録された worktree ではありません（本体は消しません）");
    }
    records = recordsOfWorktree(join(runsDirOf(cwd), ".."), target.path);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  if (!inOkloomHome(target.path) && !records.some((found) => found.status !== null)) {
    return refuse(
      "Okloom が作った worktree ではありません（Okloom の置き場所の中になく、使った実行の記録もありません）",
    );
  }
  for (const { dir, status } of records) {
    const evalDir = join(dir, "..", "..");
    if (basename(join(evalDir, "..")) === "evals") {
      const liveness = evalLiveness(evalDir);
      if (liveness.state === "alive") return refuse(`採点が動いています（${liveness.reason}）`);
      if (liveness.state !== "unknown") continue;
    }
    if (options.force || (status !== "running" && status !== null)) continue;
    return refuse(
      `${status === null ? "実行記録を読めないので、終わったか分かりません" : "実行記録が実行中（running）です"}。止まっていることを確かめてから、--force を付けてください`,
    );
  }
  // 消すブランチは、この worktree の実行の記録で決める。worktree のいまのブランチは、後から替えられる
  const own = records.filter((found) => found.own);
  const recorded = own.length === 1 ? (own[0]?.branch ?? null) : null;
  const branch =
    recorded?.startsWith("okloom/") === true && recorded === target.branch ? recorded : null;
  const result = await cleanTarget(
    cwd,
    {
      worktree: target.path,
      branch,
      record: own.find((found) => found.record !== null)?.record ?? null,
    },
    options,
  );
  for (const item of result.processes) output.stdout(`${item}\n`);
  for (const item of result.removed) {
    output.stdout(`${options.dryRun ? "消すもの" : "消しました"}: ${item}\n`);
  }
  for (const item of result.failed) output.stderr(`消せません: ${item}\n`);
  if (options.branches && branch === null && (target.branch ?? recorded) !== null) {
    const kept = [...new Set([target.branch, recorded])].filter((name) => name !== null);
    output.stdout(
      `残します: ブランチ ${kept.join("・")}（${recorded === null ? "この worktree の実行の記録から、消してよいブランチを決められません" : "worktree のブランチが、実行の記録と違います"}。要らなければ、中身を確かめてから git branch -D で消してください）\n`,
    );
  }
  return result.failed.length === 0 ? 0 : 1;
}

/** 採点が終わったか・止まったか・動いているかを、採点の置き場所（okloom/evals/<採点 ID>/）から決める */
export function evalLiveness(evalDir: string): Liveness | { readonly state: "finished" } {
  if (existsSync(join(evalDir, EVAL_RESULT_FILE_COPY))) return { state: "finished" };
  return livenessOf(evalDir);
}

/** 動いているか分からない採点のものを、利用者が消すコマンド */
function removalHint(run: RunRecord): string {
  return existsSync(run.worktree)
    ? `  okloom clean --worktree "${run.worktree}" --branches --force\n`
    : `  git branch -D ${run.branch}\n`;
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
        `消せません: 採点 ${evalId} の worktree とブランチ ${leftovers.length} 件（${liveness.reason}。止まっていると確かめてから、次のコマンドで消してください）\n${leftovers.map(({ run }) => removalHint(run)).join("")}`,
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
