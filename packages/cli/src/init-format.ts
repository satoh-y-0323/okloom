/**
 * `okloom init --commands --run`・`okloom init --baseline --run` が手元に書いた JSON（`.okloom/readiness.json`・
 * `.okloom/baseline.json`）を、プロジェクトの整形のコマンドで整える（docs/decisions.md「#194」）。
 *
 * 書き直したファイルをそのままコミットしても、プロジェクトの check（整形の確かめ）が落ちないようにする。
 * 整形のコマンドは、コマンドの報告で「ファイルを書き換えるので check に入れない」として外したもの
 * （M3 #104 の init の PR、M3 #111 の記録し直した baseline と同じ）。
 *
 * 手元の作業ツリーではコマンドを動かさない。コマンドを動かした一時的な worktree（setup 済み）に書いたファイルを
 * 写して整形し、整形した後の値が Okloom の書いた値と同じときだけ、整形した中身を手元に書く。コマンドがない・
 * 落ちた・値が変わったときは、Okloom の書き方のまま残す。worktree の中のほかのファイルの変更は、worktree ごと消える。
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { REWRITES_REASON } from "./command-discovery.ts";
import { type Executor, outcomeOf, type ProjectReport, verdictLabel } from "./readiness.ts";
import { isPlainFileInside, staysInside } from "./real-path.ts";
import { realRoot, writeInside } from "./safe-write.ts";

export type FormatInitFilesOptions = {
  /** init をかけたディレクトリ（手元） */
  readonly localDir: string;
  /** init をかけたディレクトリに当たる、一時的な worktree の中の場所 */
  readonly worktreeDir: string;
  /** 一時的な worktree のルート */
  readonly worktreeRoot: string;
  /** 整えるファイル（init をかけたディレクトリからのパス、`/` 区切り）。手元に Okloom が書いた中身がある */
  readonly files: readonly string[];
  /** 整形のコマンドを読むプロジェクトの報告 */
  readonly projects: readonly Pick<ProjectReport, "path" | "excluded">[];
  readonly execute: Executor;
  readonly timeoutMs: number;
  readonly say: (text: string) => void;
};

function readJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** file（`<プロジェクト>/.okloom/<名前>`）の、プロジェクトのディレクトリ */
const projectDirOf = (root: string, file: string): string => dirname(dirname(join(root, file)));
const nameInProject = (file: string): string => join(basename(dirname(file)), basename(file));

/** プロジェクトのディレクトリは、利用者の決めた置き方（リンクも）に従って書く */
function writeInProject(root: string, file: string, text: string): void {
  writeInside(realRoot(projectDirOf(root, file)), nameInProject(file), text);
}

/** 整えた結果の 1 行の説明を返す */
export async function formatInitFiles(options: FormatInitFilesOptions): Promise<string> {
  const { localDir, worktreeDir, files, execute, timeoutMs, say } = options;
  const projects = options.projects
    .map((p) => ({
      path: p.path,
      commands: p.excluded.filter((e) => e.reason === REWRITES_REASON).map((e) => e.command),
    }))
    .filter((p) => p.commands.length > 0);
  const targets = files.filter((file) => existsSync(join(localDir, file)));
  if (targets.length === 0) return "";
  if (projects.length === 0) {
    return `整形のコマンドが見つからないので、${targets.join("・")} は Okloom の書き方のままです（プロジェクトの整形の確かめに合わなければ、整えてからコミットしてください）`;
  }
  const written = new Map<string, string>();
  const outside: string[] = [];
  for (const file of targets) {
    if (!staysInside(realRoot(options.worktreeRoot), projectDirOf(worktreeDir, file))) {
      outside.push(file);
      continue;
    }
    const text = readFileSync(join(localDir, file), "utf8");
    written.set(file, text);
    writeInProject(worktreeDir, file, text);
  }
  const unformatted = `${outside.join("・")} は、プロジェクトのディレクトリがリポジトリの外へのリンクなので整形せず、Okloom の書き方のままにしました`;
  if (written.size === 0) return unformatted;
  const failed: string[] = [];
  for (const project of projects) {
    // 外へのリンクのプロジェクトでは、コマンドも動かさない
    if (!staysInside(realRoot(options.worktreeRoot), join(worktreeDir, project.path))) continue;
    for (const command of project.commands) {
      say(`整形 ${command}（${project.path}）…`);
      const outcome = outcomeOf(await execute(command, join(worktreeDir, project.path), timeoutMs));
      say(` ${verdictLabel(outcome)}\n`);
      if (outcome !== "pass") failed.push(`${command}（${verdictLabel(outcome)}）`);
    }
  }
  const formatted: string[] = [];
  const kept: string[] = [];
  for (const [file, ours] of written) {
    // 整形のコマンドがリンクなどに替えたものは読まない
    const made = projectDirOf(worktreeDir, file);
    const plain =
      staysInside(realRoot(options.worktreeRoot), made) &&
      isPlainFileInside(realRoot(made), join(realRoot(made), nameInProject(file)));
    const theirs = plain ? readFileSync(join(worktreeDir, file), "utf8") : "";
    if (theirs === ours) continue;
    const a = readJson(ours);
    const b = readJson(theirs);
    if (a.ok && b.ok && isDeepStrictEqual(a.value, b.value)) {
      writeInProject(localDir, file, theirs);
      formatted.push(file);
    } else {
      kept.push(file);
    }
  }
  const parts: string[] = [];
  if (formatted.length > 0)
    parts.push(
      `${formatted.join("・")} をプロジェクトの整形のコマンドで整えました（値は変えていません）`,
    );
  if (kept.length > 0)
    parts.push(
      `${kept.join("・")} は整形すると値が変わる（または読めない）ので、Okloom の書き方のままにしました`,
    );
  if (formatted.length === 0 && kept.length === 0)
    parts.push(
      `整形のコマンドを動かしましたが、${[...written.keys()].join("・")} は変わりませんでした`,
    );
  if (outside.length > 0) parts.push(unformatted);
  if (failed.length > 0) parts.push(`落ちた整形のコマンド：${failed.join("、")}`);
  return parts.join("。");
}
