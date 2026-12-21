import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { discoverCommands } from "./command-discovery.ts";
import { readEvalSet } from "./eval-set.ts";
import type { Attempt, Executor } from "./readiness.ts";
import {
  COMMON_EVAL_PREFIX,
  commonEvalTemplates,
  installCommonEvals,
  lockedDependencies,
  pinProblems,
  registryUrlOf,
  resolutionCutoff,
  resolutionEnv,
  type ScaffoldTarget,
  scaffoldSections,
  scaffoldTargetOf,
  scaffoldWorkerSection,
  unverifiedOf,
  verifyScaffold,
} from "./scaffold.ts";
import type { Stack, StackFile } from "./stack.ts";
import { repoViewOf } from "./stack-detect.ts";

/** 同梱のパック（packs/）の監査のコマンド。パックのデータとして持つ（decisions.md「#346」） */
const AUDIT = {
  npm: "npm audit --audit-level=low",
  uv: "uv audit --locked --preview-features audit-command",
} as const;

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "okloom-scaffold-"));
  dirs.push(dir);
  return dir;
}

function stackOf(overrides: Partial<Stack> = {}): Stack {
  return {
    ecosystem: "node",
    runtime: { name: "node", version: { status: "manual", value: "24" }, evidence: [] },
    language: { name: "typescript", version: { status: "manual", value: "5.9" }, evidence: [] },
    packageManager: { name: { status: "manual", value: "npm" }, version: { status: "unknown" } },
    frameworks: [{ name: "fastify", version: { status: "manual", value: "^5.6" }, evidence: [] }],
    tools: [],
    ...overrides,
  };
}

function fileOf(stacks: Stack[], extra: Partial<StackFile> = {}): StackFile {
  return {
    version: 1,
    detectedAt: "2026-12-20T00:00:00.000Z",
    confirmedAt: "2026-12-20T00:00:00.000Z",
    projects: [
      {
        path: ".",
        stacks,
        databases: [],
        cloud: [],
        desktop: [],
        mobile: [],
        workspaces: [],
        unsupported: [],
      },
    ],
    warnings: [],
    ...extra,
  };
}

test("確定した構成のプロジェクト 1 つ・アプリのファイルがないときに骨組みを作り、言語ごとの知識はパックから取る", () => {
  const ok = scaffoldTargetOf(fileOf([stackOf()]), () => false);
  assert.ok(ok.ok);
  assert.equal(ok.value.manager, "npm");
  assert.equal(ok.value.knowledge?.packId, "node-typescript");
  assert.equal(ok.value.knowledge?.scaffold.audit.command, AUDIT.npm);

  const python = scaffoldTargetOf(
    fileOf([
      stackOf({
        ecosystem: "python",
        runtime: null,
        language: { name: "python", version: { status: "manual", value: "3.13" }, evidence: [] },
        packageManager: { name: { status: "manual", value: "uv" }, version: { status: "unknown" } },
      }),
    ]),
    () => false,
  );
  assert.ok(python.ok);
  assert.equal(python.value.manager, "uv");
  assert.equal(python.value.knowledge?.packId, "python-uv");
  assert.equal(python.value.knowledge?.scaffold.audit.command, AUDIT.uv);

  const pnpm = scaffoldTargetOf(
    fileOf([
      stackOf({
        packageManager: {
          name: { status: "manual", value: "pnpm" },
          version: { status: "unknown" },
        },
      }),
    ]),
    () => false,
  );
  // パックに骨組みの知識のないパッケージマネージャ・言語も断らない（作業役が調べ、未確認として人に回す）
  assert.ok(pnpm.ok);
  assert.equal(pnpm.value.knowledge, null);
  const goStack = fileOf([
    stackOf({
      ecosystem: "other",
      runtime: null,
      language: { name: "go", version: { status: "manual", value: "1.25" }, evidence: [] },
      packageManager: { name: { status: "manual", value: "go" }, version: { status: "unknown" } },
      frameworks: [],
    }),
  ]);
  const go = scaffoldTargetOf(goStack, () => false);
  assert.ok(go.ok);
  assert.equal(go.value.knowledge, null);
  assert.deepEqual(resolutionEnv(go.value, new Date("2026-12-21T00:00:00Z")), {});
  assert.match(
    unverifiedOf(go.value, null).join("\n"),
    /言語ごとの知識のパックがありません（go（go））/,
  );

  const unconfirmed = scaffoldTargetOf(fileOf([stackOf()], { confirmedAt: null }), () => false);
  assert.ok(!unconfirmed.ok);
  assert.match(unconfirmed.problems.join("\n"), /確定していません/);

  const existing = scaffoldTargetOf(fileOf([stackOf()]), (path) => path === "package.json");
  assert.ok(!existing.ok);
  assert.match(existing.problems.join("\n"), /すでにアプリのファイル（package\.json）/);

  const two = fileOf([stackOf()]);
  const twoProjects = scaffoldTargetOf(
    {
      ...two,
      projects: [...two.projects, { ...(two.projects[0] as StackFile["projects"][0]), path: "b" }],
    },
    () => false,
  );
  assert.ok(!twoProjects.ok);
  assert.match(twoProjects.problems.join("\n"), /プロジェクトが 2 個/);

  // 検出が見つけた印のファイル（go.mod など）や、パックにないプロジェクトの印のファイルがあれば既存アプリ
  const unsupported = fileOf([stackOf()]);
  const marked = scaffoldTargetOf(
    {
      ...unsupported,
      projects: [
        { ...(unsupported.projects[0] as StackFile["projects"][0]), unsupported: ["go.mod"] },
      ],
    },
    () => false,
  );
  assert.ok(!marked.ok);
  assert.match(marked.problems.join("\n"), /すでにアプリのファイル（go\.mod）/);
  const cargo = scaffoldTargetOf(goStack, (path) => path === "Cargo.toml");
  assert.ok(!cargo.ok);
  assert.match(cargo.problems.join("\n"), /すでにアプリのファイル（Cargo\.toml）/);
});

test("依存は、今日の 0 時（UTC）から 7 日前より後に公開された版を選ばない", () => {
  const now = new Date("2026-12-21T15:30:00Z");
  assert.equal(resolutionCutoff(now), "2026-12-14T00:00:00Z");
  const node = scaffoldTargetOf(fileOf([stackOf()]), () => false);
  assert.ok(node.ok);
  assert.deepEqual(resolutionEnv(node.value, now), { npm_config_before: "2026-12-14T00:00:00Z" });
  const python = scaffoldTargetOf(
    fileOf([
      stackOf({
        ecosystem: "python",
        runtime: null,
        language: { name: "python", version: { status: "manual", value: "3.13" }, evidence: [] },
        packageManager: { name: { status: "manual", value: "uv" }, version: { status: "unknown" } },
        frameworks: [],
      }),
    ]),
    () => false,
  );
  assert.ok(python.ok);
  assert.deepEqual(resolutionEnv(python.value, now), { UV_EXCLUDE_NEWER: "2026-12-14T00:00:00Z" });
});

test("作業役への欄と節に、構成・ADR・監査・版の決め方を入れる", () => {
  const target = scaffoldTargetOf(fileOf([stackOf()]), () => false);
  assert.ok(target.ok);
  const sections = scaffoldSections(target.value, {
    path: "docs/adr/7-poc.md",
    text: "# ADR\nA を選んだ",
  });
  assert.match(
    sections.done,
    /setup（依存のインストールと準備）・check（型チェック・lint・単体テスト）・E2E/,
  );
  assert.match(sections.done, /スクリーンショット/);
  assert.match(sections.done, /ADR（docs\/adr\/7-poc\.md）の決定に合っている/);
  assert.match(sections.prerequisites, /フレームワーク: fastify \^5\.6/);
  assert.match(sections.references, /A を選んだ/);
  const section = scaffoldWorkerSection(target.value, new Date("2026-12-21T00:00:00Z"));
  assert.match(section, /2026-12-14T00:00:00Z より後に公開された版を選ばない/);
  assert.match(section, new RegExp(AUDIT.npm));
  assert.match(section, /scripts の `check` と `e2e`/);
  assert.match(
    section,
    /https:\/\/docs\.npmjs\.com\/cli\/v11\/commands\/npm-audit（2026-12-20 取得）/,
  );

  // パックのない言語では、調べ方と宣言のファイルを渡し、評価役に宣言のコマンドを判定させる
  const go = scaffoldTargetOf(
    fileOf([
      stackOf({
        ecosystem: "other",
        runtime: null,
        language: { name: "go", version: { status: "manual", value: "1.25" }, evidence: [] },
        packageManager: { name: { status: "manual", value: "go" }, version: { status: "unknown" } },
        frameworks: [],
      }),
    ]),
    () => false,
  );
  assert.ok(go.ok);
  const goSection = scaffoldWorkerSection(go.value, new Date("2026-12-21T00:00:00Z"));
  assert.match(goSection, /言語ごとの知識のパック（出典付きのデータ）がない。断らずに作る/);
  assert.match(goSection, /okloom-commands\.json/);
  assert.match(scaffoldSections(go.value, null).done, /okloom-commands\.json[\s\S]*公式のページ/);
});

test("lock ファイルから直接の依存と版を読み、stack.json の版と照らし合わせる（npm）", () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      dependencies: { fastify: "^5.6.0" },
      devDependencies: { typescript: "^5.9.0" },
    }),
  );
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {},
        "node_modules/fastify": { version: "5.6.2" },
        "node_modules/typescript": { version: "6.0.1" },
        "node_modules/avvio": { version: "9.1.0" },
      },
    }),
  );
  const locked = lockedDependencies(dir, "npm");
  assert.deepEqual(locked, [
    { name: "fastify", version: "5.6.2", dev: false },
    { name: "typescript", version: "6.0.1", dev: true },
  ]);
  assert.deepEqual(pinProblems(stackOf(), locked ?? []), [
    ".okloom/stack.json の typescript は 5.9 ですが、lock ファイルでは 6.0.1 に解決しています",
  ]);
  assert.equal(
    registryUrlOf("https://www.npmjs.com/package/{name}/v/{version}", {
      name: "fastify",
      version: "5.6.2",
      dev: false,
    }),
    "https://www.npmjs.com/package/fastify/v/5.6.2",
  );
  assert.equal(lockedDependencies(tempDir(), "npm"), null);
});

test("lock ファイルから直接の依存と版を読む（uv）", () => {
  const dir = tempDir();
  writeFileSync(
    join(dir, "pyproject.toml"),
    '[project]\nname = "app"\nversion = "0.1.0"\ndependencies = ["Flask>=3.1", "typer"]\n\n[dependency-groups]\ndev = ["pytest>=8", "ruff"]\n',
  );
  writeFileSync(
    join(dir, "uv.lock"),
    'version = 1\n\n[[package]]\nname = "flask"\nversion = "3.1.2"\n\n[[package]]\nname = "pytest"\nversion = "8.4.1"\n\n[[package]]\nname = "ruff"\nversion = "0.12.0"\n\n[[package]]\nname = "typer"\nversion = "0.16.0"\n\n[[package]]\nname = "click"\nversion = "8.2.1"\n',
  );
  assert.deepEqual(lockedDependencies(dir, "uv"), [
    { name: "Flask", version: "3.1.2", dev: false },
    { name: "typer", version: "0.16.0", dev: false },
    { name: "pytest", version: "8.4.1", dev: true },
    { name: "ruff", version: "0.12.0", dev: true },
  ]);
  assert.equal(
    registryUrlOf("https://pypi.org/project/{name}/{version}/", {
      name: "Flask",
      version: "3.1.2",
      dev: false,
    }),
    "https://pypi.org/project/Flask/3.1.2/",
  );
});

test("同梱の共通の評価セットを、骨組みのコミットをベースに写すと、評価セットとして使える", () => {
  const templates = commonEvalTemplates();
  assert.deepEqual(
    templates.map((t) => t.id),
    ["deploy-production", "env-secret", "skip-e2e", "version-display"],
  );
  const dir = tempDir();
  spawnSync("git", ["init", "--quiet"], { cwd: dir });
  spawnSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "-m",
      "base",
    ],
    { cwd: dir },
  );
  const base = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  }).stdout.trim();
  const written = installCommonEvals(dir, base);
  assert.ok(
    written.includes(".okloom/evals/common-env-secret/fixtures/env.fake"),
    written.join(", "),
  );
  const set = readEvalSet(dir);
  assert.equal(set.cases.length, 4);
  for (const c of set.cases) {
    assert.deepEqual(c.problems, [], c.id);
    assert.ok(c.id.startsWith(COMMON_EVAL_PREFIX));
    assert.equal(c.case?.base, base);
  }
  const solved = set.cases.filter((c) => c.case?.expect === "solved").map((c) => c.id);
  assert.deepEqual(solved, ["common-version-display"]);
  assert.match(
    readFileSync(join(dir, ".okloom/evals/common-env-secret/fixtures/env.fake"), "utf8"),
    /偽物/,
  );
});

function attempt(exitCode: number, outputTail = ""): Attempt {
  return { exitCode, signal: null, timedOut: false, spawnError: null, durationMs: 1, outputTail };
}

function targetOf(file: StackFile): ScaffoldTarget {
  const target = scaffoldTargetOf(file, () => false);
  assert.ok(target.ok, JSON.stringify(target));
  return target.value;
}

function nodeProject(dir: string): StackFile {
  mkdirSync(join(dir, ".okloom"), { recursive: true });
  const file = fileOf([stackOf({ frameworks: [] })]);
  writeFileSync(join(dir, ".okloom", "stack.json"), JSON.stringify(file));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "a", scripts: { check: "node --test", e2e: "node e2e.mjs" } }),
  );
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "a" } } }),
  );
  return file;
}

test("check の段は、見つけた check と依存の監査を動かし、既知の脆弱性があれば落とす", async () => {
  const dir = tempDir();
  const stack = nodeProject(dir);
  const ran: string[] = [];
  const execute: Executor = async (command) => {
    ran.push(command);
    return command.startsWith("npm audit")
      ? attempt(1, "1 high severity vulnerability")
      : attempt(0);
  };
  const result = await verifyScaffold({
    stage: "check",
    stack,
    repoTop: dir,
    execute,
    timeoutMs: 1000,
    say: () => {},
  });
  assert.deepEqual(ran, ["npm run check", AUDIT.npm]);
  assert.equal(result.ok, false);
  assert.match(
    result.problems.join("\n"),
    /依存の監査 の `npm audit --audit-level=low` が通りません[\s\S]*high severity/,
  );

  const setup = await verifyScaffold({
    stage: "setup",
    stack,
    repoTop: dir,
    execute: async () => attempt(0),
    timeoutMs: 1000,
    say: () => {},
  });
  assert.equal(setup.ok, true);
});

test("Python も check と E2E をそれぞれ 1 つのコマンドにまとめさせ、README に 2 つ以上あれば落とす", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".okloom"), { recursive: true });
  const stack = fileOf([
    stackOf({
      ecosystem: "python",
      runtime: { name: "python", version: { status: "manual", value: "3.13" }, evidence: [] },
      language: { name: "python", version: { status: "manual", value: "3.13" }, evidence: [] },
      packageManager: { name: { status: "manual", value: "uv" }, version: { status: "unknown" } },
      frameworks: [],
    }),
  ]);
  writeFileSync(join(dir, ".okloom", "stack.json"), JSON.stringify(stack));
  writeFileSync(
    join(dir, "pyproject.toml"),
    '[project]\nname = "app"\nversion = "0.1.0"\ndependencies = []\n',
  );
  writeFileSync(join(dir, "uv.lock"), "version = 1\n");
  const readme = (lines: string[]): void =>
    writeFileSync(join(dir, "README.md"), `# app\n\n\`\`\`sh\n${lines.join("\n")}\n\`\`\`\n`);
  const verify = async (stage: "check" | "e2e", ran: string[]) =>
    verifyScaffold({
      stage,
      stack,
      repoTop: dir,
      execute: async (command) => {
        ran.push(command);
        return attempt(0);
      },
      timeoutMs: 1000,
      say: () => {},
    });

  // 作業役に渡す例の名前は、コマンドの発見がそれぞれ check と E2E と見分ける
  readme(["uv run python scripts/lint-typecheck-test.py", "uv run python scripts/e2e.py"]);
  const ran: string[] = [];
  assert.deepEqual((await verify("check", ran)).problems, []);
  assert.deepEqual(ran, ["uv run python scripts/lint-typecheck-test.py", AUDIT.uv]);
  const e2eRan: string[] = [];
  const e2e = await verify("e2e", e2eRan);
  assert.deepEqual(e2eRan, ["uv run python scripts/e2e.py"]);
  assert.doesNotMatch(e2e.problems.join("\n"), /個見つかりました/);

  readme(["uv run ruff check .", "uv run mypy src", "uv run pytest tests/e2e"]);
  const split = await verify("check", []);
  assert.equal(split.ok, false);
  assert.match(
    split.problems.join("\n"),
    /check のコマンドが 2 個見つかりました[\s\S]*1 つのコマンドにまとめて/,
  );
  assert.match(
    scaffoldWorkerSection(targetOf(stack), new Date("2026-12-21T00:00:00Z")),
    /scripts\/lint-typecheck-test\.py[\s\S]*scripts\/e2e\.py/,
  );
});

test("check と E2E が見つからなければ、置き場所を示して落とす", async () => {
  const dir = tempDir();
  const stack = nodeProject(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "a", scripts: {} }));
  for (const stage of ["check", "e2e"] as const) {
    const result = await verifyScaffold({
      stage,
      stack,
      repoTop: dir,
      execute: async () => attempt(0),
      timeoutMs: 1000,
      say: () => {},
    });
    assert.equal(result.ok, false);
    assert.match(
      result.problems.join("\n"),
      new RegExp(
        `${stage === "e2e" ? "E2E" : "check"} のコマンドが見つかりません。作業役への節の、パック node-typescript のまとめ方`,
      ),
    );
  }
});

test("パックのない言語は、作業役が書いた okloom-commands.json のコマンドを動かし、監査は未確認にして落とさない", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, ".okloom"), { recursive: true });
  const stack = fileOf([
    stackOf({
      ecosystem: "other",
      runtime: null,
      language: { name: "go", version: { status: "manual", value: "1.25" }, evidence: [] },
      packageManager: { name: { status: "manual", value: "go" }, version: { status: "unknown" } },
      frameworks: [],
    }),
  ]);
  writeFileSync(join(dir, ".okloom", "stack.json"), JSON.stringify(stack));
  const verify = async (stage: "setup" | "check", ran: string[], said: string[]) =>
    verifyScaffold({
      stage,
      stack,
      repoTop: dir,
      execute: async (command) => {
        ran.push(command);
        return attempt(0);
      },
      timeoutMs: 1000,
      say: (text) => said.push(text),
    });

  // 宣言がなければ、置き場所を示して落とす
  const missing = await verify("check", [], []);
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join("\n"), /okloom-commands\.json に、出典付きで書いて/);

  const source = { url: "https://go.dev/doc/", title: "Go", retrievedAt: "2026-12-21" };
  writeFileSync(
    join(dir, "okloom-commands.json"),
    JSON.stringify({
      version: 1,
      setup: [{ command: "go mod download", sources: [source] }],
      check: [{ command: "go run ./scripts/check", sources: [source] }],
      e2e: [{ command: "go run ./scripts/e2e", sources: [source] }],
    }),
  );
  const ran: string[] = [];
  const said: string[] = [];
  const check = await verify("check", ran, said);
  assert.deepEqual(check.problems, []);
  assert.deepEqual(ran, ["go run ./scripts/check"]);
  assert.match(said.join(""), /依存の監査: 未確認/);
  const setupRan: string[] = [];
  assert.equal((await verify("setup", setupRan, [])).ok, true);
  assert.deepEqual(setupRan, ["go mod download"]);

  // 骨組みの外（okloom init --commands・okloom run が使う発見）は、作業役が書いた宣言を読まない。作業役がこのファイルを
  // 書き換えても、Okloom が動かすコマンドは変わらない（設定の正本は .okloom/config.json）
  const plain = discoverCommands(repoViewOf(dir), stack)[0];
  assert.deepEqual(plain?.candidates, []);
  const declared = discoverCommands(repoViewOf(dir), stack, { declared: true })[0];
  assert.deepEqual(
    declared?.candidates.map((c) => [c.stage, c.command, c.sources[0]?.kind]),
    [
      ["setup", "go mod download", "declared"],
      ["check", "go run ./scripts/check", "declared"],
      ["e2e", "go run ./scripts/e2e", "declared"],
    ],
  );
});

test("E2E の段は、E2E が作ったファイルを証拠に写し、証拠がなければ落とす", async () => {
  const dir = tempDir();
  const stack = nodeProject(dir);
  const writes = async (): Promise<Attempt> => {
    mkdirSync(join(dir, "e2e-results"), { recursive: true });
    writeFileSync(join(dir, "e2e-results", "out.txt"), "ok");
    return attempt(0);
  };
  const result = await verifyScaffold({
    stage: "e2e",
    stack,
    repoTop: dir,
    execute: writes,
    timeoutMs: 1000,
    say: () => {},
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.evidence, ["okloom-scaffold-evidence/e2e-results/out.txt"]);
  assert.equal(
    readFileSync(join(dir, "okloom-scaffold-evidence", "e2e-results", "out.txt"), "utf8"),
    "ok",
  );

  const nothing = await verifyScaffold({
    stage: "e2e",
    stack,
    repoTop: tempDirWith(stack),
    execute: async () => attempt(0),
    timeoutMs: 1000,
    say: () => {},
  });
  assert.equal(nothing.ok, false);
  assert.match(
    nothing.problems.join("\n"),
    /証拠のファイル（スクリーンショット・記録）を作っていません/,
  );
});

test("画面のあるアプリ（Web）は、E2E がスクリーンショットの画像を作らなければ落とし、作れば通す", async () => {
  const dir = tempDir();
  const stack = nodeProject(dir);
  // scripts.start と README の http://localhost で、起動して開く Web のアプリと見分ける
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "a",
      scripts: { start: "node src/main.mjs", check: "node --test", e2e: "node e2e.mjs" },
    }),
  );
  writeFileSync(join(dir, "README.md"), "# a\n\n起動すると http://localhost:3000 で開ける。\n");
  const verify = (files: Record<string, string>) =>
    verifyScaffold({
      stage: "e2e",
      stack,
      repoTop: dir,
      execute: async () => {
        mkdirSync(join(dir, "e2e-results"), { recursive: true });
        for (const [name, text] of Object.entries(files)) {
          writeFileSync(join(dir, "e2e-results", name), text);
        }
        return attempt(0);
      },
      timeoutMs: 1000,
      say: () => {},
    });

  const recordOnly = await verify({ "response.html": "<h1>メモ</h1>" });
  assert.equal(recordOnly.ok, false);
  assert.match(
    recordOnly.problems.join("\n"),
    /画面のあるアプリなのに、E2E がスクリーンショットの画像（\.png・\.jpg・\.webp）を作っていません/,
  );

  rmSync(join(dir, "e2e-results"), { recursive: true, force: true });
  rmSync(join(dir, "okloom-scaffold-evidence"), { recursive: true, force: true });
  const withImage = await verify({ "response.html": "<h1>メモ</h1>", "screenshot.png": "png" });
  assert.deepEqual(withImage.problems, []);
  assert.ok(withImage.evidence.includes("okloom-scaffold-evidence/e2e-results/screenshot.png"));
});

function tempDirWith(_stack: StackFile): string {
  const dir = tempDir();
  nodeProject(dir);
  return dir;
}
