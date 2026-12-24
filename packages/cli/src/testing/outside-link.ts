/** worktree の外のディレクトリと、管理しているディレクトリをそこへのリンクに替えるコード（#435 のテストの部品） */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";

/** リンクの行き先の書き方。volume は Windows だけにある、ドライブ文字を使わない書き方 */
export type LinkKind = "plain" | "volume";
export const LINK_KINDS: readonly LinkKind[] =
  process.platform === "win32" ? ["plain", "volume"] : ["plain"];

let volume: { readonly root: string; readonly name: string } | null = null;

/** dir へのリンクに書く行き先 */
export function linkTarget(dir: string, kind: LinkKind): string {
  if (kind === "plain") return dir;
  const { root } = parse(dir);
  if (volume?.root !== root) {
    const name = execFileSync("mountvol", [root, "/L"], { encoding: "utf8" }).trim();
    volume = { root, name };
  }
  return `${volume.name}${dir.slice(root.length)}`;
}

export type Outside = {
  readonly dir: string;
  /** リンクに書く行き先 */
  readonly target: string;
  /** node の CommonJS のコード。作業ディレクトリの中の path を、外へのリンクに替える（Windows はジャンクション） */
  linkCode(path: string): string;
  /** 外の中身が作ったときのままかを確かめる */
  assertKept(message?: string): void;
};

export function makeOutside(
  dir: string,
  files: Readonly<Record<string, string>>,
  kind: LinkKind = "plain",
): Outside {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const target = linkTarget(dir, kind);
  const read = (): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]),
    );
  return {
    dir,
    target,
    linkCode: (path) =>
      [
        `require("node:fs").rmSync(${JSON.stringify(path)}, { recursive: true, force: true });`,
        `require("node:fs").symlinkSync(${JSON.stringify(target)}, ${JSON.stringify(path)}, "junction");`,
      ].join("\n"),
    assertKept: (message) => assert.deepEqual(read(), files, message),
  };
}
