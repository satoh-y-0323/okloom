/**
 * ランナーがファイルを書く・写す所が、決めた場所の外のファイルを変えないこと（docs/decisions.md「#439」）。
 * ディレクトリのリンクは権限なしで作れる種類（Windows はジャンクション）を使う
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type BaselineFile, writeBaselineFile } from "./baseline.ts";
import { REWRITES_REASON } from "./command-discovery.ts";
import { formatInitFiles } from "./init-format.ts";
import { commonEvalTemplates, installCommonEvals } from "./scaffold.ts";
import { type StackFile, writeStackFile } from "./stack.ts";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-safe-callers-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

/** `.okloom` が外のディレクトリへのリンクになった作業ツリーと、その外 */
function linkedTree(name: string): { readonly tree: string; readonly outside: string } {
  const tree = join(root, name, "tree");
  const outside = join(root, name, "outside");
  mkdirSync(tree, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "readiness.json"), "keep\n");
  symlinkSync(outside, join(tree, ".okloom"), "junction");
  return { tree, outside };
}

function assertUntouched(outside: string): void {
  assert.deepEqual(readdirSync(outside), ["readiness.json"]);
  assert.equal(readFileSync(join(outside, "readiness.json"), "utf8"), "keep\n");
}

test("現在の動作の記録・構成のファイル：.okloom がリンクなら、理由を示して書かない", () => {
  const { tree, outside } = linkedTree("json");
  assert.throws(() => writeBaselineFile(tree, {} as BaselineFile), /リンク/);
  assert.throws(() => writeStackFile(tree, {} as StackFile), /リンク/);
  assertUntouched(outside);
});

test("init の整形：一時的な worktree の .okloom がリンクなら、理由を示して書かない", async () => {
  const { tree, outside } = linkedTree("format");
  const local = join(root, "format", "local");
  mkdirSync(join(local, ".okloom"), { recursive: true });
  writeFileSync(join(local, ".okloom", "readiness.json"), "{}\n");
  await assert.rejects(
    formatInitFiles({
      localDir: local,
      worktreeDir: tree,
      worktreeRoot: tree,
      files: [".okloom/readiness.json"],
      projects: [{ path: ".", excluded: [{ command: "x", reason: REWRITES_REASON }] as never }],
      execute: () => assert.fail("整形を動かさない"),
      timeoutMs: 1_000,
      say: () => {},
    }),
    /リンク/,
  );
  assertUntouched(outside);
});

test("init の整形：プロジェクトのディレクトリが中へのリンクなら従い、外へのリンクなら整形せずに理由を示す", async () => {
  const [local, tree] = ["local", "tree"].map((name) => join(root, "format-link", name)) as [
    string,
    string,
  ];
  const outside = join(root, "format-link", "outside");
  mkdirSync(outside, { recursive: true });
  for (const dir of [local, tree]) {
    mkdirSync(join(dir, "real", ".okloom"), { recursive: true });
    symlinkSync(join(dir, "real"), join(dir, "in"), "junction");
    symlinkSync(outside, join(dir, "out"), "junction");
  }
  const run = (path: string, seen: string[], more: string[] = []): Promise<string> =>
    formatInitFiles({
      localDir: local,
      worktreeDir: tree,
      worktreeRoot: tree,
      files: [path, ...more].map((name) => `${name}/.okloom/baseline.json`),
      projects: [path, ...more].map((name) => ({
        path: name,
        excluded: [{ command: `fmt ${name}`, reason: REWRITES_REASON }] as never,
      })),
      execute: async (command) => {
        seen.push(command);
        writeFileSync(join(tree, path, ".okloom", "baseline.json"), '{ "a": 1 }\n');
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          spawnError: null,
          durationMs: 1,
          outputTail: "",
        } as never;
      },
      timeoutMs: 1_000,
      say: () => {},
    });
  const recorded = join(local, "real", ".okloom", "baseline.json");
  writeFileSync(recorded, '{"a":1}\n');
  assert.match(await run("in", []), /整えました/);
  assert.equal(readFileSync(recorded, "utf8"), '{ "a": 1 }\n');

  mkdirSync(join(outside, ".okloom"));
  writeFileSync(join(outside, ".okloom", "baseline.json"), '{"a":1}\n');
  const seen: string[] = [];
  assert.match(await run("out", seen), /リポジトリの外へのリンクなので整形せず/);
  assert.deepEqual(seen, []);
  // 中のプロジェクトと一緒でも、外では整形のコマンドを動かさない
  assert.match(await run("in", seen, ["out"]), /リポジトリの外へのリンクなので整形せず/);
  assert.deepEqual(seen, ["fmt in"]);
  assert.equal(readFileSync(join(outside, ".okloom", "baseline.json"), "utf8"), '{"a":1}\n');
});

test("共通の評価セット：.okloom がリンクなら、理由を示して写さない", () => {
  const { tree, outside } = linkedTree("evals");
  assert.ok(commonEvalTemplates().length > 0);
  assert.throws(() => installCommonEvals(tree, "0".repeat(40)), /リンク/);
  assertUntouched(outside);
});
