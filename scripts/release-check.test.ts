import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkManifest,
  checkTarball,
  checkVersionAndTag,
  expectedDistFiles,
  githubRepoOf,
  packedFiles,
  releaseProblems,
} from "./release-check.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

test("版番号は X.Y.Z の形だけを受け付け、タグは v<版番号>", () => {
  assert.deepEqual(checkVersionAndTag("0.1.0", "v0.1.0"), []);
  assert.deepEqual(checkVersionAndTag("0.1.0"), []);
  assert.equal(checkVersionAndTag("0.1.0-rc.1").length, 1);
  assert.equal(checkVersionAndTag("01.0.0").length, 1);
  assert.equal(checkVersionAndTag(undefined).length, 1);
  assert.match(
    checkVersionAndTag("0.1.0", "v0.1.1")[0] ?? "",
    /タグ v0\.1\.1 が版番号と合いません/,
  );
  assert.equal(checkVersionAndTag("0.1.0", "0.1.0").length, 1);
});

test("repository の URL から owner/repo を取り出す", () => {
  assert.equal(
    githubRepoOf("git+https://github.com/satoh-y-0323/okloom.git"),
    "satoh-y-0323/okloom",
  );
  assert.equal(githubRepoOf("https://github.com/satoh-y-0323/okloom"), "satoh-y-0323/okloom");
  assert.equal(githubRepoOf("https://gitlab.com/a/b"), undefined);
});

const goodManifest = {
  name: "okloom",
  version: "0.1.0",
  license: "MIT",
  bin: { okloom: "dist/okloom.js" },
  engines: { node: ">=22" },
  repository: { type: "git", url: "git+https://github.com/satoh-y-0323/okloom.git" },
};

test("公開できる package.json は通り、足りないものと違うリポジトリを挙げる", () => {
  assert.deepEqual(checkManifest(goodManifest, "satoh-y-0323/okloom", "satoh-y-0323/okloom"), []);
  const bad = checkManifest(
    { ...goodManifest, name: "x", private: true, license: "ISC", bin: {}, engines: undefined },
    "satoh-y-0323/okloom",
  );
  assert.equal(bad.length, 5);
  assert.match(
    checkManifest(goodManifest, "someone/fork")[0] ?? "",
    /プラグインの repository（someone\/fork）と違います/,
  );
  assert.match(
    checkManifest(goodManifest, "satoh-y-0323/okloom", "someone/fork")[0] ?? "",
    /公開を動かしているリポジトリ/,
  );
  assert.equal(checkManifest({ ...goodManifest, repository: undefined }, undefined).length, 1);
});

const expectation = {
  bin: "dist/okloom.js",
  dist: ["dist/cli.js", "dist/okloom.js"],
  packs: ["packs/node-typescript.json"],
};

test("tarball の中身が入るべきものだけなら通る", () => {
  const files = [
    "LICENSE",
    "README.md",
    "dist/cli.js",
    "dist/okloom.js",
    "package.json",
    "packs/node-typescript.json",
  ];
  assert.deepEqual(checkTarball(files, expectation), []);
});

test("tarball に足りないファイルと余計なファイルを挙げる", () => {
  const problems = checkTarball(
    [
      "dist/cli.js",
      "dist/okloom.js",
      "dist/removed.js",
      "dist/cli.test.js",
      "package.json",
      "packs/node-typescript.json",
    ],
    expectation,
  );
  assert.deepEqual(problems.length, 4);
  assert.match(problems[0] ?? "", /LICENSE がありません/);
  assert.match(problems[1] ?? "", /README\.md がありません/);
  assert.match(problems[2] ?? "", /余計なファイル dist\/removed\.js/);
  assert.match(problems[3] ?? "", /余計なファイル dist\/cli\.test\.js/);
});

test("dist に入るべきファイルは、テストと src/testing を除いた src の .ts と .json", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "okloom-release-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "testing"));
  await mkdir(join(dir, "sub"));
  for (const path of [
    "a.ts",
    "a.test.ts",
    "a.e2e.test.ts",
    "testing/fake.ts",
    "sub/b.ts",
    "c.json",
    "testing/d.json",
  ]) {
    await writeFile(join(dir, path), "");
  }
  assert.deepEqual(await expectedDistFiles(dir), ["dist/a.js", "dist/c.json", "dist/sub/b.js"]);
});

test("npm pack --json の出力からファイルの一覧を取り出す", () => {
  assert.deepEqual(packedFiles(JSON.stringify([{ files: [{ path: "b" }, { path: "a" }] }])), [
    "a",
    "b",
  ]);
  assert.throws(() => packedFiles("[]"), /files がありません/);
});

// ビルドした後のこのリポジトリを、本物の npm pack で確かめる（npm run check はビルドの後にテストを動かす）
test("このリポジトリは公開の前の確かめを通る", async () => {
  assert.deepEqual(await releaseProblems(repoRoot), []);
});
