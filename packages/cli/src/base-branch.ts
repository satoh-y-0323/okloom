/**
 * `okloom init --project-layer`・`okloom rules`・`okloom misses`・`okloom incident-cases`・`okloom run` が
 * ベースにするブランチを決める（docs/decisions.md「#194」「#212」）。
 *
 * `--base` がなければ、origin の既定のブランチを次の順に探し、最初に見つかったものを使う。
 *
 * 1. 手元の `refs/remotes/origin/HEAD`（clone したリポジトリにはある。ネットワークを使わない）
 * 2. `git ls-remote --symref origin HEAD`（`git init` から push したリポジトリには 1 がない。git だけで origin に聞く）
 * 3. 置き場所の既定のブランチ（2 で origin の HEAD が読めないとき。GitHub は `gh repo view`、GitLab は `glab api` で聞く）
 *
 * origin がなければ探さない。見つけた方法を表示に使い、見つからないときだけ `--base` を求める。
 */
import { spawnSync } from "node:child_process";
import type { Forge } from "./forge.ts";
import { openForge } from "./open-forge.ts";

const REMOTE = "origin";
/** git ls-remote の時間の上限（ミリ秒） */
const LS_REMOTE_TIMEOUT_MS = 60_000;

export type BaseBranch =
  | { readonly ok: true; readonly branch: string; readonly source: string }
  | { readonly ok: false; readonly reason: string };

export type BaseBranchOptions = {
  /** `--base` で指定したブランチ */
  readonly base?: string | undefined;
  /** 対象のリポジトリ（`OWNER/REPO`）。gh に渡す */
  readonly repo?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
};

function git(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeout?: number,
): { ok: boolean; out: string } {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    // 認証を求めて止まらないようにする
    env: { ...env, GIT_TERMINAL_PROMPT: "0" },
    ...(timeout === undefined ? {} : { timeout }),
  });
  return {
    ok: result.error === undefined && result.status === 0,
    out: (result.stdout ?? "").trim(),
  };
}

/** `git ls-remote --symref origin HEAD` の出力から、HEAD が指すブランチを読む */
export function parseSymref(output: string): string | null {
  for (const line of output.split("\n")) {
    const match = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line.trim());
    if (match?.[1] !== undefined) return match[1];
  }
  return null;
}

/** ベースのブランチを決める。top はリポジトリのルート */
export function resolveBaseBranch(top: string, options: BaseBranchOptions = {}): BaseBranch {
  if (options.base !== undefined) {
    return { ok: true, branch: options.base, source: "--base で指定" };
  }
  const env = options.env ?? process.env;
  if (!git(["remote", "get-url", REMOTE], top, env).ok) {
    return { ok: false, reason: `リモート ${REMOTE} がありません` };
  }
  const local = git(
    ["symbolic-ref", "--quiet", "--short", `refs/remotes/${REMOTE}/HEAD`],
    top,
    env,
  );
  if (local.ok && local.out.startsWith(`${REMOTE}/`)) {
    return {
      ok: true,
      branch: local.out.slice(`${REMOTE}/`.length),
      source: `手元の refs/remotes/${REMOTE}/HEAD から`,
    };
  }
  const remote = git(["ls-remote", "--symref", REMOTE, "HEAD"], top, env, LS_REMOTE_TIMEOUT_MS);
  const fromRemote = remote.ok ? parseSymref(remote.out) : null;
  if (fromRemote !== null) {
    return {
      ok: true,
      branch: fromRemote,
      source: `${REMOTE} の HEAD から（git ls-remote）`,
    };
  }
  try {
    const forge = openForge({ cwd: top, repo: options.repo, env });
    const branch = forge.defaultBranch();
    return {
      ok: true,
      branch,
      source:
        forge.kind === "gitlab"
          ? "GitLab のプロジェクトの設定から（glab api）"
          : "GitHub のリポジトリの設定から（gh repo view）",
    };
  } catch (error) {
    // gh の失敗は 1 行目だけを示す（起動できないときの出力は長い）
    const message = (error instanceof Error ? error.message : String(error)).split("\n")[0];
    return {
      ok: false,
      reason: `refs/remotes/${REMOTE}/HEAD がなく、git ls-remote でも置き場所（gh・glab）でもわかりませんでした（${message?.trim()}）`,
    };
  }
}

/** ベースのブランチがわからないときの案内 */
export function baseBranchHint(reason: string): string {
  return `${REMOTE} の既定のブランチがわかりません: ${reason}。--base でベースのブランチを指定するか、git remote set-head ${REMOTE} --auto を実行してください`;
}
