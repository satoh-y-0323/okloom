/**
 * `okloom run` が、ベースのブランチとコミットを決め、合格したコミットを PR の head のブランチとして置く先
 * （docs/architecture.md「お試しモード」。docs/decisions.md「M7 #230」）。置き場所の口（forge.ts）の外に置く。
 *
 * - origin（GitHub。後の GitLab も同じ）：ベースのブランチは base-branch.ts の順で探し、origin から fetch した
 *   先頭をベースのコミットにし、合格したコミットを origin に push する
 * - 手元（お試しモード）：ベースのブランチは `--base` か、利用者のチェックアウトのいまのブランチ。fetch はせず、
 *   手元のブランチの先頭をベースのコミットにする。合格したコミットは手元のブランチに残すだけで、push しない
 */
import { type BaseBranch, baseBranchHint, resolveBaseBranch } from "./base-branch.ts";
import { runGit } from "./worktree-guard.ts";

const REMOTE = "origin";

/** git を動かして標準出力を返す。失敗は呼ぶ側の例外にする */
export type GitRunner = (args: readonly string[], cwd: string) => string;

/**
 * origin のブランチを取ってきて、その先端のコミットを返す。同じ clone でほかの git（ほかの実行や、作業役の git fetch）が同じ
 * ブランチを同時に取ると、後になった側の fetch は、取ろうとしたコミットが手元に入っていても失敗で終わる。先端のコミットと
 * その履歴が手元にそろっていれば、取れたことにする（docs/decisions.md「#438」）
 */
export function fetchBranch(git: GitRunner, branch: string, repoRoot: string): string {
  try {
    git(["fetch", "--quiet", REMOTE, branch], repoRoot);
  } catch (error) {
    try {
      const tip = git(["ls-remote", REMOTE, `refs/heads/${branch}`], repoRoot).split(/\s/)[0] ?? "";
      if (tip === "") throw error;
      git(["rev-list", "--objects", "--quiet", tip, "--not", "--all"], repoRoot);
      return git(["rev-parse", "--verify", `${tip}^{commit}`], repoRoot);
    } catch {
      throw error;
    }
  }
  return git(["rev-parse", "--verify", `refs/remotes/${REMOTE}/${branch}^{commit}`], repoRoot);
}

export type RepoRemote = {
  readonly kind: "origin" | "local";
  /** ベースのブランチを決める */
  resolveBase(base: string | undefined): BaseBranch;
  /** ベースのブランチがわからないときの案内 */
  baseHint(reason: string): string;
  /** 表示に使うベースのブランチの名前 */
  baseLabel(branch: string): string;
  /** ベースのブランチの最新のコミット */
  baseCommit(branch: string): string;
  /** 合格したコミットを、PR の head のブランチ（branch）として置く。worktree は作業役の worktree */
  publish(input: {
    readonly worktree: string;
    readonly commit: string;
    readonly branch: string;
  }): void;
};

export function originRemote(
  repoRoot: string,
  options: {
    readonly repo: string | undefined;
    readonly env: NodeJS.ProcessEnv;
    readonly git: GitRunner;
  },
): RepoRemote {
  const { git } = options;
  return {
    kind: "origin",
    // origin の既定のブランチは、ほかのコマンドと同じ順（origin/HEAD → git ls-remote → gh）で探す（docs/decisions.md「#194」「#212」）
    resolveBase: (base) =>
      resolveBaseBranch(repoRoot, { base, repo: options.repo, env: options.env }),
    baseHint: baseBranchHint,
    baseLabel: (branch) => `${REMOTE}/${branch}`,
    baseCommit: (branch) => fetchBranch(git, branch, repoRoot),
    // 判定したコミットそのものを push する（worktree の HEAD がその後に動いていても載せない）
    publish: ({ worktree, commit, branch }) => {
      git(["push", "--quiet", REMOTE, `${commit}:refs/heads/${branch}`], worktree);
    },
  };
}

export function localRemote(repoRoot: string, options: { readonly git: GitRunner }): RepoRemote {
  const { git } = options;
  return {
    kind: "local",
    resolveBase: (base) => {
      if (base !== undefined) return { ok: true, branch: base, source: "--base で指定" };
      const head = runGit(["symbolic-ref", "--quiet", "--short", "HEAD"], {
        cwd: repoRoot,
      });
      const branch = (head.stdout ?? "").trim();
      if (head.error !== undefined || head.status !== 0 || branch === "") {
        return { ok: false, reason: "いまのチェックアウトがブランチを指していません" };
      }
      return { ok: true, branch, source: "手元のいまのブランチ" };
    },
    baseHint: (reason) =>
      `ベースのブランチがわかりません: ${reason}。--base でベースのブランチを指定してください`,
    baseLabel: (branch) => branch,
    baseCommit: (branch) =>
      git(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], repoRoot),
    // 判定したコミットを手元のブランチに残す（worktree の HEAD がその後に動いていれば、判定したコミットに戻す）
    publish: ({ worktree, commit, branch }) => {
      const current = git(["rev-parse", "--verify", `refs/heads/${branch}^{commit}`], worktree);
      if (current !== commit)
        git(["update-ref", `refs/heads/${branch}`, commit, current], worktree);
    },
  };
}
