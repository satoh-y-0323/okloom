/**
 * 決めたコミットの上に、決めたファイルだけを載せたコミットを作る（docs/decisions.md「#439」）。
 *
 * 作業役やプロジェクトのコマンドが動いた worktree では、`git add` と `git commit` は、使っている index に入っているほかの
 * 変更も一緒にコミットし、親もいまのブランチの先頭になる。ここでは一時的な index で親のコミットから組み立て、作った後に
 * 親との違いがそのファイルだけであることを確かめてから、ブランチがまだ親を指しているときだけ進める。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readObjects } from "./git.ts";
import { checkedCwd, mustRunGit, runGit } from "./worktree-guard.ts";

/** 決めたファイルだけのコミットを作れなかった。文は利用者に見せる */
export class CommitFilesError extends Error {
  override name = "CommitFilesError";
}

export type FileToCommit = {
  /** worktree のルートからのパス（`/` 区切り） */
  readonly path: string;
  readonly content: Buffer;
};

/**
 * 書いたオブジェクトが、渡した中身と同じかを確かめる。git の設定で変わってよいのは、改行（CRLF を LF に）と、Git LFS の
 * ポインターへの置き換えだけ
 */
function assertStored(worktree: string, id: string, file: FileToCommit): void {
  const [stored] = readObjects([id], { cwd: checkedCwd(worktree) });
  const lf = Buffer.from(file.content.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
  const pointer = Buffer.from(
    `version https://git-lfs.github.com/spec/v1\noid sha256:${createHash("sha256").update(file.content).digest("hex")}\nsize ${file.content.length}\n`,
  );
  const allowed = [file.content, lf, pointer];
  if (stored?.type !== "blob" || !allowed.some((data) => data.equals(stored.data))) {
    throw new CommitFilesError(
      `git の設定（.gitattributes など）でコミットの中身が変わるので、コミットしません: ${file.path}`,
    );
  }
}

/**
 * worktree のブランチを、parent に files を載せたコミットへ進め、その ID を返す。中身が親と同じなら、コミットを作らずに
 * parent を返す。作業ツリーのファイルは変えない。作者と署名は、git commit と同じく git の設定（user.*・commit.gpgSign）に従う
 */
export function commitFilesOn(input: {
  readonly worktree: string;
  /** 進めるブランチ（Okloom が作ったもの）。worktree がこのブランチを取り出していなければ、何もしないで投げる */
  readonly branch: string;
  /** 親にするコミットの ID（判定したコミット） */
  readonly parent: string;
  readonly files: readonly FileToCommit[];
  readonly message: string;
  /** コミットの作者。省略時は git の設定のもの */
  readonly identity?: { readonly name: string; readonly email: string };
}): string {
  const { worktree, parent, files } = input;
  const git = (args: readonly string[], options: { input?: string | Buffer } = {}): string =>
    mustRunGit(args, { cwd: worktree, ...options });
  const ref = `refs/heads/${input.branch}`;
  const assertOnBranch = (): void => {
    const now = runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd: worktree }).stdout.trim();
    if (now !== ref) {
      throw new CommitFilesError(
        `worktree が、Okloom の作ったブランチ（${input.branch}）を取り出していないので、進めません`,
      );
    }
  };
  assertOnBranch();
  const scratch = mkdtempSync(join(tmpdir(), "okloom-commit-"));
  let tree: string;
  const entries: string[] = [];
  try {
    const indexFile = join(scratch, "index");
    mustRunGit(["read-tree", parent], { cwd: worktree, indexFile });
    for (const file of files) {
      const { path, content } = file;
      const mode = /^(100755) /.exec(git(["ls-tree", parent, "--", `:(literal)${path}`]))?.[1];
      const id = git(["hash-object", "-w", "--stdin", `--path=${path}`], { input: content }).trim();
      assertStored(worktree, id, file);
      entries.push(`${mode ?? "100644"} ${id}\t${path}\0`);
    }
    const update = ["update-index", "--add", "--replace", "-z", "--index-info"];
    mustRunGit(update, { cwd: worktree, indexFile, input: entries.join("") });
    tree = mustRunGit(["write-tree"], { cwd: worktree, indexFile }).trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
  if (tree === git(["rev-parse", `${parent}^{tree}`]).trim()) return parent;
  const identity =
    input.identity === undefined
      ? []
      : ["-c", `user.name=${input.identity.name}`, "-c", `user.email=${input.identity.email}`];
  // commit-tree は commit.gpgSign を見ない
  const signed = runGit(["config", "--type=bool", "--get", "commit.gpgSign"], { cwd: worktree });
  const sign = signed.stdout.trim() === "true" ? ["-S"] : [];
  const commit = git([...identity, "commit-tree", ...sign, tree, "-p", parent, "-F", "-"], {
    input: input.message,
  }).trim();
  const allowed = new Set(files.map((file) => file.path));
  const changed = git(["diff-tree", "-r", "--no-renames", "--raw", "-z", parent, commit])
    .split("\0")
    .filter((part) => part !== "");
  for (let i = 0; i < changed.length; i += 2) {
    const mode = changed[i]?.split(" ")[1];
    const path = changed[i + 1] ?? "";
    if (!/^100(644|755)$/.test(mode ?? "") || !allowed.has(path))
      throw new CommitFilesError(`決めたファイルのほかの変更が入るので、コミットしません: ${path}`);
  }
  assertOnBranch();
  try {
    git(["update-ref", "--no-deref", "-m", "commit: okloom", ref, commit, parent]);
  } catch (error) {
    throw new CommitFilesError(
      `ブランチが判定したコミット（${parent.slice(0, 12)}）を指していないので、進めません: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // 使っている index にも、載せたファイルの分だけを入れる
  git(["update-index", "--add", "--replace", "-z", "--index-info"], { input: entries.join("") });
  return commit;
}
