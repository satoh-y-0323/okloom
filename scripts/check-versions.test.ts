import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { collectVersions, findProblems } from "./check-versions.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

type Files = Record<string, unknown>;

async function makeRepo(files: Files): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "okloom-versions-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), JSON.stringify(content));
  }
  return dir;
}

function repoFiles(cli: string, plugin: string, entryVersion?: string): Files {
  return {
    "packages/cli/package.json": { name: "okloom", version: cli },
    "plugin/.claude-plugin/plugin.json": { name: "okloom", version: plugin },
    ".claude-plugin/marketplace.json": {
      name: "okloom",
      owner: { name: "x" },
      plugins: [
        entryVersion === undefined
          ? { name: "okloom", source: "./plugin" }
          : { name: "okloom", source: "./plugin", version: entryVersion },
      ],
    },
  };
}

test("このリポジトリの版はそろっている", async () => {
  const sources = await collectVersions(repoRoot);
  assert.deepEqual(findProblems(sources), []);
  assert.equal(sources.length >= 2, true);
});

test("CLI とプラグインの版が同じなら問題なし", async () => {
  const dir = await makeRepo(repoFiles("1.2.3", "1.2.3"));
  try {
    assert.deepEqual(findProblems(await collectVersions(dir)), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI とプラグインの版が違えば、両方の値を示す", async () => {
  const dir = await makeRepo(repoFiles("1.2.3", "1.2.4"));
  try {
    const problems = findProblems(await collectVersions(dir));
    assert.match(problems.join("\n"), /食い違っています/);
    assert.match(problems.join("\n"), /packages\/cli\/package\.json の version: 1\.2\.3/);
    assert.match(problems.join("\n"), /plugin\.json の version: 1\.2\.4/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("marketplace.json の項目に書いた版も比べる", async () => {
  const dir = await makeRepo(repoFiles("1.2.3", "1.2.3", "1.0.0"));
  try {
    const problems = findProblems(await collectVersions(dir));
    assert.match(problems.join("\n"), /plugins\[0\]\.version: 1\.0\.0/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("版が書かれていなければ問題にする", () => {
  const problems = findProblems([
    { label: "a", version: "1.0.0" },
    { label: "b", version: undefined },
  ]);
  assert.match(problems.join("\n"), /b が文字列で書かれていません/);
});

test("スクリプトとして動かすと、そろっていれば終了コード 0 で版を表示する", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(repoRoot, "scripts/check-versions.ts"),
  ]);
  assert.match(stdout, /版番号はそろっています/);
});
