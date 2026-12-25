/**
 * `pack.ts` の `fetchPack` が、手元のパスのパックのリポジトリをファイルの写しではなく git の転送の仕組みで取ることを
 * 確かめる（Issue #369）。手元のパスからの既定の clone はオブジェクトのファイルを写すので、そのリポジトリで git が裏で
 * 動かした自動の整理が元のファイルを消すと `fatal: failed to copy file` で落ちる。転送の仕組みなら、取った側の
 * オブジェクトはパックにまとまって届き、元のばらばらのオブジェクトのファイルを写さない。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { packEntryProblem } from "./config.ts";
import { fetchPack, packCommand, packContentProblems } from "./pack.ts";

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

/** okloom pack をその場で動かし、終了コードと標準エラーを返す */
function pack(cwd: string, ...args: string[]): { status: number; out: string; err: string } {
  let out = "";
  let err = "";
  const status = packCommand(
    args,
    {
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    { cwd },
  );
  return { status, out, err };
}

const source = (copiedAt: string): string =>
  JSON.stringify({ version: 1, url: "https://example.invalid/p", ref: "x", commit: "a", copiedAt });

function repoWithPacks(top: string): string {
  const repo = join(top, "repo");
  git(["init", "--quiet", "--initial-branch=main", repo], top);
  for (const [version, record] of [
    ["1.0.0", source("2026-01-01T00:00:00Z")],
    ["2.0.0", source("2026-01-02T00:00:00Z")],
    ["mine", null],
  ] as const) {
    const dir = join(repo, ".okloom", "packs", "acme", version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "okloom-pack.json"), "{}");
    if (record !== null) writeFileSync(join(dir, "source.json"), record);
  }
  mkdirSync(join(repo, ".okloom", "evals"));
  writeFileSync(join(repo, ".okloom", "evals", "keep.txt"), "keep");
  writeFileSync(
    join(repo, ".okloom", "config.json"),
    JSON.stringify({ version: 1, packs: ["acme@1.0.0"] }),
  );
  return repo;
}

test("okloom pack：名前や版の形が違えば、何も変えずに断る（#439）", () => {
  const top = mkdtempSync(join(tmpdir(), "okloom-pack-names-"));
  try {
    const repo = repoWithPacks(top);
    const kept = (): boolean =>
      existsSync(join(repo, ".git", "HEAD")) &&
      existsSync(join(repo, ".okloom", "evals", "keep.txt")) &&
      existsSync(join(repo, ".okloom", "packs", "acme", "2.0.0", "source.json"));
    for (const name of [".", "..", "../..", "acme/..", "acme\\..", "Acme", "acme ", ""]) {
      for (const args of [
        ["prune", name],
        ["update", name],
        ["rollback", name],
      ]) {
        const result = pack(repo, ...args);
        assert.equal(result.status, 1, `${args.join(" ")}: ${result.out}${result.err}`);
        assert.match(result.err, /名前/, args.join(" "));
        assert.ok(kept(), args.join(" "));
      }
    }
    const device = pack(repo, "update", "con");
    assert.equal(device.status, 1);
    assert.match(device.err, /装置の名前/);
    const to = pack(repo, "rollback", "acme", "--to", "../../..");
    assert.equal(to.status, 1);
    assert.match(to.err, /版/);
    assert.ok(kept());
  } finally {
    rmSync(top, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("okloom pack update：写してある版と大文字と小文字だけが違う版は、写さずに断る（#439）", () => {
  const top = mkdtempSync(join(tmpdir(), "okloom-pack-case-"));
  try {
    const repo = repoWithPacks(top);
    const from = join(top, "source");
    git(["init", "--quiet", "--initial-branch=main", from], top);
    for (const release of ["3.0.0-rc", "3.0.0-RC"]) {
      writeFileSync(
        join(from, "okloom-pack.json"),
        JSON.stringify({ version: 1, name: "acme", release, layer: "company", settings: {} }),
      );
      git(["add", "."], from);
      git(
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", release],
        from,
      );
      git(["branch", release === "3.0.0-rc" ? "lower" : "upper"], from);
    }
    const recorded = join(repo, ".okloom", "packs", "acme", "2.0.0", "source.json");
    writeFileSync(
      recorded,
      JSON.stringify({ ...JSON.parse(source("2026-01-02T00:00:00Z")), url: from }),
    );
    const lower = pack(repo, "update", "acme", "--ref", "lower");
    assert.equal(lower.status, 0, lower.err);
    const config = readFileSync(join(repo, ".okloom", "config.json"), "utf8");
    const upper = pack(repo, "update", "acme", "--ref", "upper");
    assert.equal(upper.status, 1, upper.out);
    assert.match(upper.err, /3\.0\.0-rc と大文字と小文字だけが違います/);
    assert.equal(readFileSync(join(repo, ".okloom", "config.json"), "utf8"), config);
    assert.deepEqual(
      readdirSync(join(repo, ".okloom", "packs", "acme")).filter((name) => /rc/i.test(name)),
      ["3.0.0-rc"],
    );
    // 前の版が並べて写したものがあっても、写し直さない更新は断らない
    const packs = join(repo, ".okloom", "packs", "acme");
    if (!existsSync(join(packs, "3.0.0-RC"))) {
      cpSync(join(packs, "3.0.0-rc"), join(packs, "3.0.0-RC"), { recursive: true });
      const again = pack(repo, "update", "acme", "--ref", "lower");
      assert.equal(again.status, 0, again.err);
      assert.match(again.out, /3\.0\.0-rc に同じコミットの/);
    }
  } finally {
    rmSync(top, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("okloom pack prune：出どころの記録のない写しと、リンクの先を残す（#439）", () => {
  const top = mkdtempSync(join(tmpdir(), "okloom-pack-prune-"));
  try {
    const repo = repoWithPacks(top);
    const result = pack(repo, "prune", "acme");
    assert.equal(result.status, 0, result.err);
    assert.match(result.err, /acme\/mine/);
    const dir = join(repo, ".okloom", "packs");
    assert.deepEqual(
      ["1.0.0", "2.0.0", "mine"].map((v) => existsSync(join(dir, "acme", v))),
      [true, false, true],
    );
    // 置き場所の途中がリンク
    const outside = join(top, "outside");
    mkdirSync(join(outside, "3.0.0"), { recursive: true });
    writeFileSync(join(outside, "3.0.0", "source.json"), source("2026-01-03T00:00:00Z"));
    symlinkSync(outside, join(dir, "other"), "junction");
    const linked = pack(repo, "prune", "other");
    assert.equal(linked.status, 1, linked.out);
    assert.match(linked.err, /リンク/);
    assert.equal(
      readFileSync(join(outside, "3.0.0", "source.json"), "utf8"),
      source("2026-01-03T00:00:00Z"),
    );
  } finally {
    rmSync(top, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("packContentProblems：どの OS でも同じに写せないファイル名を断る（#439）", () => {
  const manifest = Buffer.from(JSON.stringify({ version: 1, name: "acme", settings: {} }));
  const problems = (...paths: string[]): readonly string[] =>
    packContentProblems(
      new Map([["okloom-pack.json", manifest], ...paths.map((p) => [p, manifest] as const)]),
      true,
    ).problems;
  assert.deepEqual(problems("docs/説明.md", ".gitattributes", "a b.md"), []);
  for (const path of [
    "x\\..\\..\\out.txt",
    "readme.md:stream",
    "../out.txt",
    "/abs.txt",
    "a//b",
    "docs/./x",
    "nul",
    "docs/CON.txt",
    "com1.md",
    "end.",
    "end ",
    "what?.md",
    "tab\t.md",
    ".git/config",
    "docs/.GIT/config",
  ]) {
    assert.ok(problems(path).length > 0, JSON.stringify(path));
  }
  assert.ok(problems("README.md", "readme.md").length > 0, "大文字小文字だけの違い");
  assert.ok(problems("Docs/a.md", "docs/b.md").length > 0, "ディレクトリの大文字小文字だけの違い");
  assert.ok(problems("Source.json").length > 0, "出どころの記録と重なる名前");
  // パックの名前と版も、取り込む前だけ確かめる。すでに取り込んだものは、これまでどおり読める
  const device = (portable: boolean): readonly string[] =>
    packContentProblems(
      new Map([
        [
          "okloom-pack.json",
          Buffer.from(JSON.stringify({ version: 1, name: "con", release: "1.", settings: {} })),
        ],
        ["Readme.md", manifest],
        ["README.md", manifest],
      ]),
      portable,
    ).problems;
  assert.match(device(true).join("\n"), /name: con[\s\S]*release: 1\./);
  assert.deepEqual(device(false), []);
  assert.equal(packEntryProblem("con@1."), undefined);
});
