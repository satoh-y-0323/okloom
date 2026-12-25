/**
 * `okloom run` が記録し直した現在の動作の記録（`.okloom/baseline.json`）を、プロジェクトの整形のコマンドで
 * 整える（docs/decisions.md「M3 #111」）。
 *
 * 整形のコマンドは、`okloom init --commands --run` の報告（`.okloom/readiness.json`。保護されたパスで、
 * init の PR で人が承認したもの）で「ファイルを書き換えるので check に入れない」として外したもの。
 * M3 #104 で init が書くファイルを整えるのと同じコマンドを使う。
 *
 * 整形が効くのは記録のファイルだけにする。ほかのファイルへの変更は戻す。整形した後の記録を JSON として
 * 読み直し、Okloom が書いた値と同じときだけ整形したものを使う。コマンドがない・落ちた・値が変わったときは、
 * Okloom が書いた中身に戻して進む（回し直す ①② が判断する）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { normalizeDir } from "./ci-commands.ts";
import { REWRITES_REASON } from "./command-discovery.ts";
import {
  DEFAULT_TIMEOUT_SECONDS,
  type Executor,
  type Outcome,
  outcomeOf,
  READINESS_FILE,
  readReadinessFile,
} from "./readiness.ts";
import { isPlainFileInside } from "./real-path.ts";
import { writeInside } from "./safe-write.ts";
import { runGit } from "./worktree-guard.ts";
import { dropLinks, removeCreatedPath } from "./worktree-links.ts";

/** 整形のコマンドを動かした結果 */
export type FormatterRun = {
  readonly command: string;
  readonly outcome: Outcome;
};

/** 記録し直したファイルを整えた結果 */
export type BaselineFormatting = {
  /** 動かした整形のコマンド（なければ空） */
  readonly commands: readonly FormatterRun[];
  /** 整形した中身をコミットしたか。false なら Okloom が書いた中身のまま */
  readonly applied: boolean;
  /** どうなったかの説明（PR の本文と出力に載せる） */
  readonly note: string;
};

/** プロジェクトの整形のコマンド。見つからないときは空で、理由を添える */
export type FormatterCommands = {
  readonly commands: readonly string[];
  readonly timeoutMs: number;
  /** コマンドがないときの理由 */
  readonly reason: string | null;
};

/**
 * `.okloom/readiness.json`（リポジトリのルート）から、プロジェクトの整形のコマンドを読む。
 * projectDir はリポジトリのルートからのプロジェクトのパス
 */
export function formatterCommands(repoRoot: string, projectDir: string): FormatterCommands {
  const readiness = readReadinessFile(repoRoot);
  if (!readiness.ok) {
    return {
      commands: [],
      timeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000,
      reason: readiness.reason,
    };
  }
  const timeoutMs = readiness.value.timeoutSeconds * 1000;
  const path = normalizeDir(projectDir);
  const project = readiness.value.projects.find((p) => normalizeDir(p.path) === path);
  if (project === undefined) {
    return {
      commands: [],
      timeoutMs,
      reason: `${READINESS_FILE} にプロジェクト ${path} の報告がありません`,
    };
  }
  const commands = project.excluded
    .filter((entry) => entry.reason === REWRITES_REASON)
    .map((entry) => entry.command);
  return {
    commands,
    timeoutMs,
    reason:
      commands.length === 0
        ? `${READINESS_FILE} に、プロジェクト ${path} の整形のコマンドがありません`
        : null,
  };
}

function git(args: readonly string[], cwd: string): string {
  const result = runGit(["-c", "core.quotepath=off", ...args], {
    cwd,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} が失敗しました: ${result.stderr}`);
  }
  return result.stdout;
}

function readJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export type FormatBaselineOptions = {
  /** git の作業ツリー（worktree）のルート */
  readonly worktree: string;
  /** 整形のコマンドを動かすディレクトリ（プロジェクト） */
  readonly projectAbs: string;
  /** 記録のファイル（worktree のルートからのパス、`/` 区切り）。Okloom が書いた中身が置いてある */
  readonly path: string;
  readonly formatters: FormatterCommands;
  readonly execute: Executor;
};

/**
 * 記録し直したファイルを、プロジェクトの整形のコマンドで整える。HEAD から変わったファイルのうち、
 * 記録のファイル以外への変更は HEAD に戻し、新しく作られた git の管理外のファイルは消す
 * （呼ぶ前の作業ツリーは、記録のファイルのほかに変更がないこと）。
 * 整形した記録の値が Okloom が書いたものと違えば（読めないときも）、Okloom が書いた中身に戻す
 */
export async function formatRecordedBaseline(
  options: FormatBaselineOptions,
): Promise<BaselineFormatting> {
  const { worktree, projectAbs, path, formatters, execute } = options;
  if (formatters.commands.length === 0) {
    return {
      commands: [],
      applied: false,
      note: `整形のコマンドがないので、Okloom の書き方のまま記録しました（${formatters.reason ?? "理由なし"}）`,
    };
  }
  const file = join(worktree, path);
  const written = readFileSync(file, "utf8");
  const untracked = (): string[] =>
    git(["ls-files", "--others", "--exclude-standard", "-z"], worktree)
      .split("\0")
      .filter((f) => f !== "");
  const before = new Set(untracked());
  const commands: FormatterRun[] = [];
  for (const command of formatters.commands) {
    const attempt = await execute(command, projectAbs, formatters.timeoutMs);
    commands.push({ command, outcome: outcomeOf(attempt) });
  }
  // 記録のファイル以外への変更は戻す
  dropLinks(worktree);
  const others = git(["diff", "--name-only", "-z", "HEAD"], worktree)
    .split("\0")
    .filter((f) => f !== "" && f !== path);
  if (others.length > 0) git(["checkout", "HEAD", "--", ...others], worktree);
  // 整形のコマンドが新しく作った、git の管理外のファイルも消す（無視されたファイルはそのまま）
  for (const created of untracked().filter((f) => !before.has(f))) {
    removeCreatedPath(worktree, created, before);
  }

  // 整形のコマンドがリンクなどに替えていれば、読まずに書き直す
  const formatted = isPlainFileInside(worktree, file) ? readFileSync(file, "utf8") : "";
  const failed = commands.filter((run) => run.outcome !== "pass");
  const failure =
    failed.length === 0
      ? ""
      : `。落ちた整形のコマンド：${failed.map((run) => `${run.command}（${run.outcome}）`).join("、")}`;
  const ours = readJson(written);
  const theirs = readJson(formatted);
  if (!ours.ok || !theirs.ok || !isDeepStrictEqual(ours.value, theirs.value)) {
    writeInside(worktree, path, written);
    return {
      commands,
      applied: false,
      note: `整形した後の記録の値が Okloom の書いたものと違う（または読めない）ので、整形を捨てて Okloom の書き方のまま記録しました${failure}`,
    };
  }
  if (formatted === written) {
    return {
      commands,
      applied: false,
      note: `整形のコマンドを動かしましたが、記録は変わりませんでした${failure}`,
    };
  }
  return {
    commands,
    applied: true,
    note: `プロジェクトの整形のコマンドで記録を整えました（値は変えていません）${failure}`,
  };
}
