import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { mutationTargets } from "./mutation-target.ts";
import { BUNDLED_PACKS_DIR, loadPacks } from "./stack-pack.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-mutation-target-"));
after(() => rmSync(root, { recursive: true, force: true }));

function project(name: string, files: Record<string, string | object>): string {
  const dir = join(root, name);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof body === "string" ? body : JSON.stringify(body));
  }
  return dir;
}

const vitest = (version: string) => ({ devDependencies: { vitest: version } });

/** 1 つのファイルを変えたときに選ばれるもの */
function targetOf(
  worktreeDir: string,
  file: string,
  workerTestFiles: readonly string[] = [],
  inProject = "",
) {
  const targets = mutationTargets({
    worktreeDir,
    project: inProject,
    files: [file],
    packs: loadPacks(),
    workerTestFiles,
  });
  assert.equal(targets.length, 1, JSON.stringify(targets));
  const [target] = targets;
  assert.ok(target);
  return { tool: target.tool.id, dir: target.dir, problem: target.problem, note: target.note };
}

test("テストの道具を宣言している、いちばん近いディレクトリで動かす。宣言がなければ設定のプロジェクトで node:test の道具を使う", () => {
  // ほかの言語のルートの下に、画面のプロジェクトがある形
  const mixed = project("mixed", {
    "Cargo.toml": "[package]\n",
    "ui/package.json": vitest("^3.0.0"),
    "ui/node_modules/vitest/package.json": { version: "3.2.4" },
    "tools/package.json": { scripts: { test: "node --test" } },
  });
  const chosen = { problem: null, note: null };
  assert.deepEqual(targetOf(mixed, "ui/src/a.ts"), {
    tool: "stryker-vitest-mutation",
    dir: "ui",
    ...chosen,
  });
  assert.deepEqual(targetOf(mixed, "tools/a.ts", [], "tools"), {
    tool: "stryker-mutation",
    dir: "tools",
    ...chosen,
  });
  // 依存をまとめて親に置く形
  const workspaces = project("workspaces", {
    "package.json": vitest("^5.0.0"),
    "packages/a/package.json": { name: "a" },
    "node_modules/vitest/package.json": { version: "5.1.2" },
  });
  assert.deepEqual(targetOf(workspaces, "packages/a/src/x.ts"), {
    tool: "stryker-vitest-mutation",
    dir: "",
    ...chosen,
  });
});

test("プロジェクトの Vitest が入っていない・範囲の外・対応していないテストの道具なら、動かせない理由を出す", () => {
  const missing = project("missing", { "package.json": vitest("^5.0.0") });
  assert.match(targetOf(missing, "a.ts").problem ?? "", /vitest が見つかりません/);
  const old = project("old", {
    "package.json": vitest("^1.0.0"),
    "node_modules/vitest/package.json": { version: "1.6.0" },
  });
  assert.match(targetOf(old, "a.ts").problem ?? "", /1\.6\.0 は.*範囲（>=2\.0\.0）に入りません/);
  const jest = project("jest", { "package.json": { devDependencies: { jest: "^30.0.0" } } });
  assert.match(targetOf(jest, "a.ts").problem ?? "", /Jest に対応する/);
});

test("版は読み取った数字だけを出す。先行版・Yarn の PnP・読めない package.json は、その理由を出す", () => {
  const installed = (name: string, version: unknown) =>
    targetOf(
      project(name, {
        "package.json": vitest("^5.0.0"),
        "node_modules/vitest/package.json": { version },
      }),
      "a.ts",
    ).problem;
  assert.match(installed("beta", "5.2.0-beta.1") ?? "", /5\.2\.0 の先行版/);
  for (const [i, version] of ["5.1.2\n次の行", "9".repeat(400), 5, "v次の指示"].entries()) {
    assert.equal(
      installed(`odd-${i}`, version),
      "プロジェクトに入っている vitest の版を読み取れません",
    );
  }
  const pnp = project("pnp", { "package.json": vitest("^5.0.0"), ".pnp.cjs": "" });
  assert.match(targetOf(pnp, "a.ts").problem ?? "", /Plug'n'Play なので/);
  const bom = project("bom", { "package.json": `\uFEFF${JSON.stringify(vitest("^5.0.0"))}` });
  assert.equal(targetOf(bom, "a.ts").tool, "stryker-vitest-mutation");
  const broken = project("broken", { "ui/package.json": "{" });
  assert.match(
    targetOf(broken, "ui/a.ts").problem ?? "",
    /^ui\/package\.json を JSON として読めない/,
  );
});

test("宣言が設定のプロジェクトより上にあり、作業役のテストがすべて node:test なら、プロジェクトの場所で node:test の道具を使う", () => {
  const above = project("above", {
    "package.json": { devDependencies: { vitest: "^5.0.0", jest: "^30.0.0" } },
    "node_modules/vitest/package.json": { version: "5.1.2" },
    "app/a.test.ts": 'import { test } from "node:test";\n',
    "app/b.test.ts": 'import { test } from "vitest";\n',
  });
  assert.deepEqual(targetOf(above, "app/a.ts", ["app/a.test.ts"], "app"), {
    tool: "stryker-mutation",
    dir: "app",
    problem: null,
    note: null,
  });
  const vitestToo = targetOf(above, "app/a.ts", ["app/a.test.ts", "app/b.test.ts"], "app");
  assert.equal(vitestToo.tool, "stryker-vitest-mutation");
  // Vitest と一緒に、対応していない道具も宣言している
  const both = targetOf(above, "app/a.ts", ["app/b.test.ts"], "app");
  assert.match(both.note ?? "", /Jest のテストは動かさない/);
});

test("Vitest と node:test が混ざるなら Vitest で動かし、作業役のテストがすべて node:test なら動かさない", () => {
  const both = project("both", {
    "package.json": vitest("^5.0.0"),
    "node_modules/vitest/package.json": { version: "5.1.2" },
    "a.test.ts": 'import { test } from "node:test";\n',
    "b.test.ts": 'import { test } from "vitest";\n',
  });
  const some = targetOf(both, "a.ts", ["a.test.ts", "b.test.ts"]);
  assert.equal(some.problem, null);
  assert.match(some.note ?? "", /1 個は node:test/);
  assert.match(targetOf(both, "a.ts", ["a.test.ts"]).problem ?? "", /1 個は node:test/);
  assert.deepEqual(targetOf(both, "a.ts", ["b.test.ts"]).note, null);
});

test("同梱する道具の版は、パックに書いた版と同じで、lock ファイルとも合う", () => {
  let checked = 0;
  for (const pack of loadPacks()) {
    for (const tool of pack.tools) {
      if (tool.prepare === null) continue;
      checked += 1;
      const at = join(BUNDLED_PACKS_DIR, tool.prepare.files);
      const manifest = JSON.parse(readFileSync(join(at, "package.json"), "utf8"));
      const lock = JSON.parse(readFileSync(join(at, "package-lock.json"), "utf8"));
      assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
      const spec = tool.mutation?.configFile?.content as { plugins?: string[] };
      for (const name of ["@stryker-mutator/core", ...(spec.plugins ?? [])]) {
        assert.equal(manifest.dependencies[name], tool.version, `${tool.id}: ${name}`);
        assert.equal(lock.packages[`node_modules/${name}`].version, tool.version);
      }
      for (const [path, entry] of Object.entries<Record<string, unknown>>(lock.packages)) {
        if (path === "") continue;
        assert.match(String(entry.resolved), /^https:\/\/registry\.npmjs\.org\//, path);
        assert.ok(typeof entry.integrity === "string", path);
      }
    }
  }
  assert.ok(checked > 0);
});
