/** worktree の外のディレクトリと、管理しているディレクトリをそこへのリンクに替えるコード（#435 のテストの部品） */
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Outside = {
  readonly dir: string;
  /** node の CommonJS のコード。作業ディレクトリの中の path を、外へのリンクに替える（Windows はジャンクション） */
  linkCode(path: string): string;
  /** 外の中身が作ったときのままかを確かめる */
  assertKept(message?: string): void;
};

export function makeOutside(dir: string, files: Readonly<Record<string, string>>): Outside {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const read = (): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]),
    );
  return {
    dir,
    linkCode: (path) =>
      [
        `require("node:fs").rmSync(${JSON.stringify(path)}, { recursive: true, force: true });`,
        `require("node:fs").symlinkSync(${JSON.stringify(dir)}, ${JSON.stringify(path)}, "junction");`,
      ].join("\n"),
    assertKept: (message) => assert.deepEqual(read(), files, message),
  };
}
