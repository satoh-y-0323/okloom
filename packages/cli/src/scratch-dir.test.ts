/** ランナーの git の一時ファイルの置き場所（scratch-dir.ts。docs/decisions.md「#446」）の作り方と片付け */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { openScratch, scratchRoot } from "./scratch-dir.ts";

const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-scratch-test-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

test("起動ごとに別のディレクトリを共通ディレクトリの下に作り、閉じると消える", () => {
  const common = join(workDir, "open");
  mkdirSync(common);
  const [a, b] = [openScratch(common), openScratch(common)];
  assert.notEqual(a.dir, b.dir);
  assert.deepEqual(
    readdirSync(join(common, "okloom", "tmp")).sort(),
    [basename(a.dir), basename(b.dir)].sort(),
  );
  a.close();
  b.close();
  assert.deepEqual(readdirSync(join(common, "okloom", "tmp")), []);
});

test("持ち主が止まったものだけを片付け、動いているもの・ほかの機械のもの・知らない名前は残す", () => {
  // 名前の形（<PID>-<機械の印>-<乱数>）は、実際に作ったものから取る
  const sample = join(workDir, "sample");
  mkdirSync(sample);
  const scratch = openScratch(sample);
  const [, mark = ""] = basename(scratch.dir).split("-");
  scratch.close();
  // 起動して終わったプロセスの PID
  const ended = spawnSync(process.execPath, ["-e", ""]).pid;
  const common = join(workDir, "sweep");
  const root = join(common, "okloom", "tmp");
  const left = `${ended}-${mark}-aaaaaa`;
  const kept = [`${process.ppid}-${mark}-bbbbbb`, `${ended}-00000000-cccccc`, "note"];
  for (const name of [left, ...kept]) mkdirSync(join(root, name, "git"), { recursive: true });
  scratchRoot(common);
  assert.equal(existsSync(join(root, left)), false);
  assert.deepEqual(readdirSync(root).sort(), [...kept].sort());
});
