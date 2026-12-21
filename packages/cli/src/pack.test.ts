/**
 * `pack.ts` の `fetchPack` が、手元のパスのパックのリポジトリをファイルの写しではなく git の転送の仕組みで取ることを
 * 確かめる（Issue #369）。手元のパスからの既定の clone はオブジェクトのファイルを写すので、そのリポジトリで git が裏で
 * 動かした自動の整理が元のファイルを消すと `fatal: failed to copy file` で落ちる。転送の仕組みなら、取った側の
 * オブジェクトはパックにまとまって届き、元のばらばらのオブジェクトのファイルを写さない。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fetchPack } from "./pack.ts";

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function looseAndPacked(repo: string): { loose: number; packed: number } {
  const counts = Object.fromEntries(
    git(["count-objects", "-v"], repo)
      .trim()
      .split("\n")
      .map((line) => line.split(": ") as [string, string]),
  );
  return { loose: Number(counts.count), packed: Number(counts["in-pack"]) };
}

test("fetchPack：手元のパスのリポジトリを、オブジェクトのファイルを写さず git の転送の仕組みで取る（Issue #369）", () => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-pack-fetch-"));
  try {
    const source = join(dir, "source");
    git(["init", "--quiet", "--initial-branch=main", source], dir);
    writeFileSync(join(source, "README.md"), "# pack\n");
    git(["add", "README.md"], source);
    git(
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "x"],
      source,
    );
    // 元のリポジトリのオブジェクトは、ばらばらのファイルのまま（テストの環境では裏の自動の整理が止まっている）
    assert.deepEqual(looseAndPacked(source), { loose: 3, packed: 0 });

    const seen: Array<{
      args: readonly string[];
      objects: { loose: number; packed: number } | undefined;
    }> = [];
    const result = fetchPack(source, "main", (args, cwd) => {
      const output = git(args, cwd);
      // clone の直後の最初の読み取りで、取った側のオブジェクトの置かれ方を見る
      const objects = args[0] === "rev-parse" ? looseAndPacked(cwd) : undefined;
      seen.push({ args, objects });
      return output;
    });

    const clone = seen.find((call) => call.args[0] === "clone");
    assert.ok(clone, JSON.stringify(seen));
    assert.ok(clone.args.includes("--no-local"), JSON.stringify(clone.args));
    const read = seen.find((call) => call.objects !== undefined);
    assert.deepEqual(read?.objects, { loose: 0, packed: 3 }, JSON.stringify(seen));
    // パックの形ではないので中身の確かめで断るが、取得そのものはできている
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /パックの中身が正しくありません/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
