import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Stack, StackFile, Value } from "./stack.ts";
import { detectStacks, repoViewOf } from "./stack-detect.ts";
import {
  ageInDays,
  BUNDLED_PACKS_DIR,
  evaluatePack,
  evaluateStacks,
  formatStackNotesSection,
  freshnessOf,
  loadPacks,
  notesForWorker,
  parseDate,
  parseStackPack,
  type StackPack,
  selectPacks,
  stackNotesAtRef,
  targetStatus,
} from "./stack-pack.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "okloom-stack-pack-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const NOW = new Date("2026-12-11T09:00:00Z");

const detected = (value: string): Value => ({
  status: "detected",
  value,
  evidence: [{ file: "package.json", detail: value }],
});
const item = (name: string, version: Value) => ({ name, version, evidence: [] });

function nodeStack(overrides: Partial<Stack> = {}): Stack {
  return {
    ecosystem: "node",
    runtime: item("node", detected("26.15.0")),
    language: item("typescript", detected("7.0.2")),
    packageManager: { name: detected("npm"), version: { status: "unknown" } },
    frameworks: [],
    tools: [item("biome", detected("2.6.10"))],
    ...overrides,
  };
}

const source = (retrievedAt = "2026-12-11") => ({
  url: "https://example.org/docs/",
  title: "docs",
  retrievedAt,
});

/** 形を確かめるための小さなパック */
function pack(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: "test-pack",
    title: "テスト",
    match: { ecosystem: "node", language: "typescript" },
    maxAgeDays: 30,
    settings: [
      {
        id: "s1",
        target: { kind: "tool", name: "biome", range: ">=2.6.0 <3" },
        files: ["biome.json"],
        format: "json",
        key: ["vcs", "enabled"],
        value: true,
        description: "説明",
        sources: [source()],
      },
    ],
    notes: [
      {
        id: "n1",
        target: { kind: "language", name: "typescript", range: ">=7.0.0 <8" },
        text: "TypeScript 7 の注意",
        sources: [source("2026-06-01")],
      },
      {
        id: "n2",
        target: { kind: "language", name: "typescript", range: ">=6.0.0 <7" },
        text: "TypeScript 6 の注意",
        sources: [source()],
      },
      {
        id: "n3",
        target: { kind: "runtime", name: "node", range: ">=22.18.0" },
        text: "Node.js の注意",
        sources: [source()],
      },
      {
        id: "n4",
        target: { kind: "tool", name: "eslint", range: ">=9.0.0" },
        text: "ESLint の注意",
        sources: [source()],
      },
    ],
    ...overrides,
  };
}

function parsed(value: Record<string, unknown> = pack()): StackPack {
  const result = parseStackPack(value);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.value;
}

test("パックの形：正しいものを読み、省いた condition と match の項目は null にする", () => {
  const p = parsed();
  assert.equal(p.id, "test-pack");
  assert.equal(p.match.packageManager, null);
  assert.equal(p.settings[0]?.condition, null);
  assert.deepEqual(p.settings[0]?.key, ["vcs", "enabled"]);
});

test("パックの形：違うところを場所つきで断る", () => {
  const reject = (value: Record<string, unknown>, pattern: RegExp): void => {
    const result = parseStackPack(value);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, pattern);
  };
  const note = (patch: Record<string, unknown>) => ({
    notes: [{ ...(pack().notes as Record<string, unknown>[])[0], ...patch }],
  });
  const setting = (patch: Record<string, unknown>) => ({
    settings: [{ ...(pack().settings as Record<string, unknown>[])[0], ...patch }],
  });
  reject(pack({ version: 2 }), /^version:/);
  reject(pack({ id: "Bad Id" }), /^id:/);
  reject(pack({ match: { ecosystem: "go" } }), /^match\.ecosystem:/);
  reject(pack({ maxAgeDays: 0 }), /^maxAgeDays:/);
  reject(pack(note({ sources: [] })), /notes\[0\]\.sources: 出典が 1 つもありません/);
  reject(pack(note({ sources: [{ ...source(), url: "http://example.org/" }] })), /https の URL/);
  reject(pack(note({ sources: [{ ...source(), url: "not a url" }] })), /URL として読めません/);
  reject(pack(note({ sources: [source("2026-02-30")] })), /retrievedAt: YYYY-MM-DD/);
  reject(pack(note({ sources: [source("11/12/2026")] })), /retrievedAt: YYYY-MM-DD/);
  reject(
    pack(note({ target: { kind: "language", name: "typescript", range: ">=3.14,<3.15" } })),
    /npm の semver の範囲として読めません/,
  );
  reject(pack(note({ target: { kind: "os", name: "x", range: "*" } })), /target\.kind:/);
  reject(pack(note({ text: "" })), /notes\[0\]\.text:/);
  reject(pack(setting({ files: ["../biome.json"] })), /相対パスではありません/);
  reject(pack(setting({ files: ["biome.toml"] })), /拡張子が format（json）と合いません/);
  reject(pack(setting({ format: "yaml" })), /format:/);
  reject(pack(setting({ value: null })), /value: 値がありません/);
  reject(pack(setting({ id: "n1" })), /id が重なっています（n1）/);
  reject(
    pack({
      settings: [
        ...(pack().settings as unknown[]),
        { ...(pack().settings as Record<string, unknown>[])[0], id: "s2" },
      ],
    }),
    /同じファイルの同じキーが重なっています（s2）/,
  );
  // Python のパックは PEP 440 で読む
  const python = pack({
    match: { ecosystem: "python", packageManager: "uv" },
    settings: [],
    notes: [
      {
        id: "p1",
        target: { kind: "language", name: "python", range: ">=22.0.0 <23" },
        text: "x",
        sources: [source()],
      },
    ],
  });
  reject(python, /PEP 440 の範囲として読めません/);
});

test("ミューテーションの道具の形：起動と結果の読み方・できること（capabilities）を読み、違うものは場所つきで断る（#347）", () => {
  const mutationTool = (
    patch: Record<string, unknown> = {},
    spec: Record<string, unknown> = {},
  ) => ({
    tools: [
      {
        id: "m1",
        kind: "mutation",
        name: "道具",
        version: "1.2.3",
        command: ["tool@1.2.3"],
        extensions: [".ts"],
        description: "説明",
        sources: [source()],
        mutation: {
          arguments: ["run", "{configFile}"],
          configFile: { name: "tool.json", content: { mutate: ["{mutate}"] } },
          mutateRange: "{path}:{start}-{end}",
          report: { format: "mutation-testing-report-schema", path: "{reportFile}" },
          capabilities: { killers: true, testUnit: "file" },
          outputs: [],
          projectSettings: "プロジェクトの設定の置き場所",
          ...spec,
        },
        ...patch,
      },
    ],
  });
  const tool = parsed(pack(mutationTool())).tools[0];
  assert.equal(tool?.kind, "mutation");
  assert.deepEqual(tool?.mutation?.capabilities, { killers: true, testUnit: "file" });
  assert.equal(tool?.mutation?.configFile?.name, "tool.json");
  // 範囲を絞れない道具・設定のファイルのない道具
  const plain = parsed(
    pack(mutationTool({}, { configFile: null, mutateRange: null, arguments: undefined })),
  );
  assert.equal(plain.tools[0]?.mutation?.mutateRange, null);
  assert.deepEqual(plain.tools[0]?.mutation?.arguments, []);

  const reject = (value: Record<string, unknown>, pattern: RegExp): void => {
    const result = parseStackPack(value);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, pattern);
  };
  reject(pack(mutationTool({}, { report: { format: "xml", path: "x" } })), /report\.format:/);
  reject(
    pack(mutationTool({}, { capabilities: { killers: "yes", testUnit: "file" } })),
    /capabilities\.killers:/,
  );
  reject(
    pack(mutationTool({}, { capabilities: { killers: true, testUnit: "suite" } })),
    /capabilities\.testUnit:/,
  );
  reject(pack(mutationTool({}, { mutateRange: "{path}" })), /mutateRange: \{start\} がありません/);
  reject(
    pack(mutationTool({}, { outputs: ["../out"] })),
    /outputs\[0\]: プロジェクトのディレクトリの中の相対パスではありません/,
  );
  reject(
    pack(mutationTool({}, { configFile: { name: "a/b.json", content: {} } })),
    /configFile\.name:/,
  );
  reject(pack(mutationTool({}, { projectSettings: "" })), /projectSettings:/);
  reject(
    pack(mutationTool({ mutation: undefined })),
    /tools\[0\]\.mutation: オブジェクトではありません/,
  );
  // 複雑さの道具は mutation を持てない
  reject(
    pack(mutationTool({ kind: "complexity" })),
    /tools\[0\]\.mutation: kind が mutation の道具だけが持てます/,
  );
});

test("日付：YYYY-MM-DD だけを UTC の 0 時として読み、古さを日数で数える", () => {
  assert.equal(parseDate("2026-12-11")?.toISOString(), "2026-12-11T00:00:00.000Z");
  assert.equal(parseDate("2026-13-01"), null);
  assert.equal(parseDate("2026-12-1"), null);
  assert.equal(ageInDays(source("2026-12-11"), NOW), 0);
  assert.equal(ageInDays(source("2026-06-14"), NOW), 180);
  const fresh = freshnessOf([source("2026-12-01"), source("2026-06-14")], 180, NOW);
  assert.deepEqual(fresh, { oldest: "2026-06-14", ageDays: 180, maxAgeDays: 180, stale: false });
  assert.equal(freshnessOf([source("2026-06-13")], 180, NOW)?.stale, true);
  assert.equal(freshnessOf([], 180, NOW), null);
});

test("選び方：エコシステムと、書いた言語・パッケージマネージャがすべて合うパックだけ", () => {
  const ts = parsed();
  const uv = parsed(
    pack({
      id: "uv-pack",
      match: { ecosystem: "python", packageManager: "uv" },
      settings: [],
      notes: [],
    }),
  );
  assert.deepEqual(
    selectPacks(nodeStack(), [ts, uv]).map((p) => p.id),
    ["test-pack"],
  );
  assert.deepEqual(
    selectPacks(nodeStack({ language: item("javascript", { status: "unknown" }) }), [ts, uv]),
    [],
  );
  const python: Stack = {
    ecosystem: "python",
    runtime: null,
    language: item("python", detected("3.14.11")),
    packageManager: { name: { status: "manual", value: "uv" }, version: { status: "unknown" } },
    frameworks: [],
    tools: [],
  };
  assert.deepEqual(
    selectPacks(python, [ts, uv]).map((p) => p.id),
    ["uv-pack"],
  );
  assert.deepEqual(
    selectPacks(
      { ...python, packageManager: { name: detected("poetry"), version: { status: "unknown" } } },
      [ts, uv],
    ),
    [],
  );
});

test("当てはまり：範囲に入る・外れる・版が 1 つに決まらない・使っていない", () => {
  const target = { kind: "language", name: "typescript", range: ">=7.0.0 <8" } as const;
  assert.deepEqual(targetStatus(nodeStack(), target), { kind: "in-range", version: "7.0.2" });
  assert.deepEqual(
    targetStatus(nodeStack({ language: item("typescript", detected("8.0.0")) }), target),
    { kind: "out-of-range", version: "8.0.0" },
  );
  assert.deepEqual(
    targetStatus(
      nodeStack({ language: item("typescript", { status: "manual", value: "8.1.0" }) }),
      target,
    ),
    { kind: "out-of-range", version: "8.1.0" },
  );
  assert.deepEqual(
    targetStatus(nodeStack({ language: item("typescript", detected("^7.0.0")) }), target),
    { kind: "unknown-version", version: "^7.0.0" },
  );
  assert.deepEqual(
    targetStatus(nodeStack({ language: item("typescript", { status: "unknown" }) }), target),
    { kind: "unknown-version", version: null },
  );
  assert.deepEqual(targetStatus(nodeStack(), { kind: "tool", name: "eslint", range: "*" }), {
    kind: "absent",
  });
  assert.deepEqual(
    targetStatus(nodeStack({ runtime: null }), { kind: "runtime", name: "node", range: "*" }),
    { kind: "absent" },
  );
  assert.deepEqual(
    targetStatus(nodeStack(), { kind: "packageManager", name: "npm", range: ">=10" }),
    { kind: "unknown-version", version: null },
  );
});

test("当てはめ：使っていないものは入れず、範囲を外れた注意点は作業役に渡さず、古さを示す", () => {
  const evaluated = evaluatePack(parsed(), nodeStack(), NOW);
  assert.deepEqual(
    evaluated.settings.map((s) => s.item.id),
    ["s1"],
  );
  assert.deepEqual(
    evaluated.notes.map((n) => [n.item.id, n.status.kind]),
    [
      ["n1", "in-range"],
      ["n2", "out-of-range"],
      ["n3", "in-range"],
    ],
  );
  assert.deepEqual(
    notesForWorker([evaluated]).map((n) => n.item.id),
    ["n1", "n3"],
  );
  // n1 の出典（2026-06-01）が上限 30 日を過ぎている
  assert.deepEqual(evaluated.freshness, {
    oldest: "2026-06-01",
    ageDays: 193,
    maxAgeDays: 30,
    stale: true,
  });
  const section = formatStackNotesSection([evaluated]);
  assert.ok(section);
  assert.match(section, /^## スタックの注意点（スタックパック）/);
  assert.match(
    section,
    /- \[typescript 7\.0\.2\] TypeScript 7 の注意（出典: https:\/\/example\.org\/docs\/（2026-06-01 取得）。取得から 193 日たっていて古い）/,
  );
  assert.match(
    section,
    /- \[node 26\.15\.0\] Node\.js の注意（出典: https:\/\/example\.org\/docs\/（2026-12-11 取得））/,
  );
  assert.doesNotMatch(section, /TypeScript 6 の注意|ESLint/);
  // 版が範囲で書かれていれば、確かめてから使うように書く
  const ranged = evaluatePack(
    parsed(),
    nodeStack({ runtime: item("node", detected(">=22")) }),
    NOW,
  );
  assert.match(
    formatStackNotesSection([ranged]) ?? "",
    /- \[node（版が 1 つに決まらないので、>=22\.18\.0 に当てはまるかを確かめてから使う）\] Node\.js の注意/,
  );
  // 渡すものがなければ節を作らない
  assert.equal(
    formatStackNotesSection([
      evaluatePack(
        parsed(),
        nodeStack({ language: item("typescript", detected("5.0.0")), runtime: null }),
        NOW,
      ),
    ]),
    undefined,
  );
});

test("テストの宣言の shape（同じ形のテストの見分け方）を読み、閉じ方・正規表現・まとめ方の説明を確かめる（#347）", () => {
  const declaration = (shape: unknown): Record<string, unknown> =>
    pack({
      testDeclarations: [
        {
          id: "d1",
          name: "宣言",
          extensions: [".ts"],
          pattern: "test\\(",
          description: "説明",
          sources: [source()],
          ...(shape === undefined ? {} : { shape }),
        },
      ],
    });
  const shape = {
    block: "closing-line",
    comments: ["//[^\\n]*"],
    literals: ['"[^"]*"', "\\d+"],
    parameterize: "まとめ方",
  };
  assert.deepEqual(parsed(declaration(shape)).testDeclarations[0]?.shape, shape);
  assert.equal(parsed(declaration(undefined)).testDeclarations[0]?.shape, null);
  const reject = (value: Record<string, unknown>, pattern: RegExp): void => {
    const result = parseStackPack(value);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, pattern);
  };
  reject(declaration({ ...shape, block: "braces" }), /shape\.block:/);
  reject(declaration({ ...shape, comments: [] }), /shape\.comments:/);
  reject(
    declaration({ ...shape, literals: ["("] }),
    /shape\.literals\[0\]: 正規表現として読めません/,
  );
  reject(
    declaration({ ...shape, literals: ["\\d*"] }),
    /shape\.literals\[0\]: 空の文字列に当たります/,
  );
  reject(declaration({ ...shape, parameterize: "" }), /shape\.parameterize:/);
});

test("同梱のパック：形が正しく、出典は公式のページの https の URL で、取得日は今日より前", () => {
  const packs = loadPacks();
  assert.deepEqual(
    packs.map((p) => p.id),
    ["node-typescript", "python-uv"],
  );
  // 出典にしてよい公式のページ（ここに足すときは、公式のドキュメントであることを PR で確かめる）
  const official = [
    "https://biomejs.dev/",
    "https://www.typescriptlang.org/",
    "https://devblogs.microsoft.com/typescript/",
    "https://nodejs.org/api/",
    "https://tc39.es/ecma262/",
    "https://docs.python.org/3/",
    "https://docs.astral.sh/ruff/",
    "https://docs.astral.sh/uv/",
    "https://raw.githubusercontent.com/astral-sh/ruff/",
    "https://mypy.readthedocs.io/",
    "https://docs.pytest.org/",
    "https://pypi.org/project/lizard/",
    "https://stryker-mutator.io/docs/",
    "https://www.npmjs.com/package/@stryker-mutator/",
    "https://www.npmjs.com/package/vitest/",
    "https://yarnpkg.com/features/",
    "https://mutmut.readthedocs.io/",
    "https://pypi.org/project/mutmut/",
    "https://docs.npmjs.com/cli/",
  ];
  for (const p of packs) {
    assert.ok(p.settings.length + p.notes.length > 0, p.id);
    // 新規アプリの骨組みの知識（#346）の出典も同じ決まりで確かめる
    const scaffold =
      p.scaffold === null
        ? []
        : [
            { id: "scaffold.resolutionEnv", sources: p.scaffold.resolutionEnv.sources },
            { id: "scaffold.audit", sources: p.scaffold.audit.sources },
            { id: "scaffold.guidance", sources: p.scaffold.guidance.sources },
          ];
    for (const entry of [
      ...p.settings,
      ...p.notes,
      ...p.tools,
      ...p.testDeclarations,
      ...(p.testTools === null ? [] : [{ id: "testTools", sources: p.testTools.sources }]),
      ...scaffold,
    ]) {
      for (const s of entry.sources) {
        assert.ok(
          official.some((prefix) => s.url.startsWith(prefix)),
          `${p.id} ${entry.id}: 公式のページではない出典 ${s.url}`,
        );
        assert.ok(
          ageInDays(s, new Date()) >= 0,
          `${p.id} ${entry.id}: 取得日が未来 ${s.retrievedAt}`,
        );
      }
    }
  }
});

test("同梱のパックの読み込み：id とファイル名が違う・形が違うものを断る", () => {
  const packsDir = join(dir, "packs");
  mkdirSync(packsDir, { recursive: true });
  writeFileSync(join(packsDir, "other.json"), JSON.stringify(pack()));
  assert.throws(() => loadPacks(packsDir), /other\.json の id（test-pack）がファイル名と違います/);
  writeFileSync(
    join(packsDir, "other.json"),
    JSON.stringify(pack({ id: "other", maxAgeDays: -1 })),
  );
  assert.throws(() => loadPacks(packsDir), /other\.json の形が違います: maxAgeDays/);
  assert.ok(BUNDLED_PACKS_DIR.replaceAll("\\", "/").endsWith("packages/cli/packs"));
});

test("examples の 2 つ：検出したスタックに合うパックを選び、注意点が範囲に入る", () => {
  const packs = loadPacks();
  const { projects } = detectStacks(repoViewOf(repoRoot));
  const stacksOf = (path: string) => projects.find((p) => p.path === path)?.stacks ?? [];

  const web = evaluateStacks(stacksOf("examples/web-ts"), packs, NOW);
  assert.deepEqual(
    web.map((e) => e.pack.id),
    ["node-typescript"],
  );
  const webNotes = Object.fromEntries(web[0]?.notes.map((n) => [n.item.id, n.status.kind]) ?? []);
  assert.equal(webNotes["typescript-7-removed-options"], "in-range");
  assert.equal(webNotes["biome-rules-preset"], "in-range");
  // engines は範囲で書かれているので、Node.js の注意点は版が 1 つに決まらない
  assert.equal(webNotes["node-type-stripping"], "unknown-version");
  assert.equal(web[0]?.freshness?.stale, false);

  const cli = evaluateStacks(stacksOf("examples/cli-py"), packs, NOW);
  assert.deepEqual(
    cli.map((e) => e.pack.id),
    ["python-uv"],
  );
  const cliNotes = Object.fromEntries(cli[0]?.notes.map((n) => [n.item.id, n.status.kind]) ?? []);
  assert.deepEqual(cliNotes, {
    "python-314-deferred-annotations": "in-range",
    "python-314-asyncio-get-event-loop": "in-range",
    "ruff-017-defaults": "in-range",
    "mypy-2-defaults": "in-range",
    "pytest-9-toml-config": "in-range",
    "uv-dependency-groups": "unknown-version",
  });
  // 取得日から 180 日を過ぎると古いと示す
  const later = evaluateStacks(
    stacksOf("examples/cli-py"),
    packs,
    new Date("2027-06-10T00:00:00Z"),
  );
  assert.equal(later[0]?.freshness?.stale, true);
});

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

test("okloom run の注意点：ベースのコミットの確定した stack.json から作り、未確定やないときは渡さない", () => {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  const stackFile = (confirmedAt: string | null, path: string): StackFile => ({
    version: 1,
    detectedAt: "2026-12-11T00:00:00.000Z",
    confirmedAt,
    projects: [
      {
        path,
        stacks: [nodeStack()],
        databases: [],
        cloud: [],
        desktop: [],
        mobile: [],
        workspaces: [],
        unsupported: [],
      },
    ],
    warnings: [],
  });
  const commit = (files: Record<string, unknown>): string => {
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), JSON.stringify(value));
    }
    git(["add", "-A"], repo);
    git(["commit", "--quiet", "-m", "c"], repo);
    return git(["rev-parse", "HEAD"], repo);
  };
  const packs = [parsed()];
  const notes = (ref: string, projectDir: string) =>
    stackNotesAtRef({ repoDir: repo, ref, projectDir, now: NOW, packs });

  writeFileSync(join(repo, "README.md"), "x\n");
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "init"], repo);
  const none = git(["rev-parse", "HEAD"], repo);
  assert.deepEqual(notes(none, "app"), {
    section: undefined,
    reason: "確定した .okloom/stack.json がありません",
  });

  const unconfirmed = commit({ "app/.okloom/stack.json": stackFile(null, ".") });
  assert.equal(notes(unconfirmed, "app").reason, "app/.okloom/stack.json が確定していません");

  // プロジェクトのディレクトリのファイル
  const confirmed = commit({
    "app/.okloom/stack.json": stackFile("2026-12-11T01:00:00.000Z", "."),
  });
  const own = notes(confirmed, "app");
  assert.equal(own.reason, "app/.okloom/stack.json のスタックに当てはまる注意点を 2 件渡します");
  assert.match(own.section ?? "", /TypeScript 7 の注意/);
  // 手元の作業ツリーではなく、ベースのコミットを読む
  writeFileSync(join(repo, "app/.okloom/stack.json"), "{ broken");
  assert.equal(notes(confirmed, "app").reason, own.reason);

  // ルートのファイルの、そのプロジェクトの項目
  const root = commit({ ".okloom/stack.json": stackFile("2026-12-11T01:00:00.000Z", "web") });
  assert.equal(
    notes(root, "web").reason,
    ".okloom/stack.json のスタックに当てはまる注意点を 2 件渡します",
  );
  assert.equal(notes(root, "other").reason, "確定した .okloom/stack.json がありません");

  const broken = commit({ ".okloom/stack.json": { version: 9 } });
  assert.equal(notes(broken, "web").reason, ".okloom/stack.json の形が違います");
});

test("道具の sandbox：レジストリと置き場所の環境変数を出典付きで読み、同梱のどの道具にもある（#372）", () => {
  for (const loaded of loadPacks()) {
    for (const tool of loaded.tools) {
      assert.ok(tool.sandbox, `${loaded.id} の ${tool.id} に sandbox がありません`);
      assert.ok(tool.sandbox.registries.length > 0 && tool.sandbox.cacheEnv.length > 0);
      assert.ok(tool.sandbox.sources.length > 0);
    }
  }
  const sources = [source()];
  const withSandbox = (sandbox: unknown) =>
    parseStackPack(
      pack({
        tools: [
          {
            id: "c1",
            kind: "complexity",
            name: "道具",
            version: "1.2.3",
            command: ["tool@1.2.3"],
            extensions: [".ts"],
            description: "説明",
            sources,
            sandbox,
          },
        ],
      }),
    );
  assert.equal(withSandbox({ registries: ["x.example"], cacheEnv: ["A"], sources }).ok, true);
  for (const [sandbox, problem] of [
    [{ registries: ["https://x"], cacheEnv: ["A"], sources }, /registries\[0\]: ホスト名/],
    [{ registries: ["x.example"], cacheEnv: ["A=B"], sources }, /cacheEnv\[0\]: 環境変数の名前/],
  ] as const) {
    const result = withSandbox(sandbox);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, problem);
  }
});

test("道具の suppressions：抑制のコメントの字句を出典付きで読み、同梱の複雑さの道具にある（#441）", () => {
  for (const loaded of loadPacks()) {
    for (const tool of loaded.tools.filter((t) => t.kind === "complexity")) {
      assert.ok(tool.suppressions, `${loaded.id} の ${tool.id} に suppressions がありません`);
      assert.ok(tool.suppressions.texts.length > 0 && tool.suppressions.sources.length > 0);
    }
  }
  const tool = {
    id: "c1",
    kind: "complexity",
    name: "道具",
    version: "1.2.3",
    command: ["tool@1.2.3"],
    extensions: [".ts"],
    description: "説明",
    sources: [source()],
  };
  const bad = parseStackPack(pack({ tools: [{ ...tool, suppressions: { texts: ["x"] } }] }));
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.reason, /suppressions\.sources/);
});

test("パックの sandbox：依存のキャッシュ・決まった値の環境変数・レジストリのほかの取得先を読み、形の違いを示す（#407）", () => {
  const sources = [source()];
  const cache = {
    env: "DEMO_CACHE",
    share: "copy",
    userDir: { linux: "~/.cache/demo", darwin: "~/Library/Caches/demo" },
  };
  const download = {
    name: "ブラウザ",
    lockMarker: "demo-browser",
    hosts: ["cdn.example"],
    baseSetupHosts: ["shared.example"],
    caches: [{ ...cache, env: "DEMO_BROWSERS", share: "link" }],
    sources,
  };
  const parse = (extra: Record<string, unknown>) =>
    parseStackPack(
      pack({ sandbox: { lockFiles: ["demo.lock"], registries: ["r.example"], sources, ...extra } }),
    );
  const inside = {
    name: "DEMO_CERTS",
    value: "bundled",
    platforms: ["darwin"],
    unless: ["DEMO_OWN_CERTS"],
    reason: "理由",
    sources,
  };
  const read = parse({
    caches: [cache],
    env: { DEMO_MODE: "copy" },
    insideEnv: [inside],
    downloads: [download],
  });
  assert.ok(read.ok, read.ok ? "" : read.reason);
  assert.deepEqual(read.value.sandbox?.caches, [cache]);
  assert.deepEqual(read.value.sandbox?.env, { DEMO_MODE: "copy" });
  assert.equal(read.value.sandbox?.downloads[0]?.caches[0]?.share, "link");
  assert.deepEqual(
    read.value.sandbox?.insideEnv.map((item) => [item.name, item.unless]),
    [["DEMO_CERTS", ["DEMO_OWN_CERTS"]]],
  );
  const known = {
    pattern: "cannot start \\d+",
    platform: "darwin",
    effect: "unsupported",
    message: "案内",
    workerNote: "作業役への注意",
    srtVersion: "0.0.1",
    sources,
  };
  const withKnown = parse({ knownFailures: [known] });
  assert.ok(withKnown.ok);
  assert.deepEqual(withKnown.value.sandbox?.knownFailures, [known]);
  const cachedEnv = { name: "DEMO_OFFLINE", value: "1", unless: [], reason: "理由", sources };
  const lockFetch = {
    file: "demo.lock",
    format: "json",
    paths: [
      ["packages", "*", "url"],
      [["deps", "*"], "url"],
    ],
    redirects: [{ host: "git.example", to: ["files.example"], sources }],
    cachedEnv: [cachedEnv],
    sources,
  };
  const withLock = parse({ lockFetch: [lockFetch] });
  assert.ok(withLock.ok, withLock.ok ? "" : withLock.reason);
  assert.deepEqual(withLock.value.sandbox?.lockFetch, [lockFetch]);
  // 書かなければ空
  const plain = parse({});
  assert.ok(plain.ok);
  assert.deepEqual(
    [plain.value.sandbox?.caches, plain.value.sandbox?.env, plain.value.sandbox?.downloads],
    [[], {}, []],
  );
  for (const [extra, problem] of [
    [{ caches: [{ ...cache, env: "A=B" }] }, /caches\[0\]\.env: 環境変数の名前/],
    [{ caches: [{ ...cache, share: "hardlink" }] }, /caches\[0\]\.share/],
    [{ caches: [{ ...cache, userDir: { linux: "/x", darwin: "~/x" } }] }, /userDir\.linux/],
    [{ env: { "A B": "x" } }, /環境変数の名前/],
    [{ insideEnv: [{ ...inside, platforms: ["win32"] }] }, /insideEnv\[0\]\.platforms\[0\]/],
    [{ insideEnv: [{ ...inside, unless: ["A B"] }] }, /insideEnv\[0\]\.unless\[0\]/],
    [{ insideEnv: [{ ...inside, sources: [] }] }, /insideEnv\[0\]\.sources/],
    [{ knownFailures: [{ ...known, pattern: "(" }] }, /knownFailures\[0\]\.pattern/],
    [{ knownFailures: [{ ...known, effect: "x" }] }, /knownFailures\[0\]\.effect/],
    [{ knownFailures: [{ ...known, platform: "win32" }] }, /knownFailures\[0\]\.platform/],
    [{ knownFailures: [{ ...known, workerNote: undefined }] }, /knownFailures\[0\]\.workerNote/],
    [{ knownFailures: [{ ...known, srtVersion: undefined }] }, /knownFailures\[0\]\.srtVersion/],
    [{ knownFailures: [{ ...known, sources: [] }] }, /knownFailures\[0\]\.sources/],
    [{ downloads: [{ ...download, baseSetupHosts: ["https://x"] }] }, /baseSetupHosts\[0\]/],
    [{ downloads: [{ ...download, sources: [] }] }, /downloads\[0\]\.sources/],
    [{ lockFetch: [{ ...lockFetch, file: "other.lock" }] }, /lockFetch\[0\]\.file: lockFiles/],
    [{ lockFetch: [{ ...lockFetch, format: "yaml" }] }, /lockFetch\[0\]\.format/],
    [{ lockFetch: [{ ...lockFetch, paths: [] }] }, /lockFetch\[0\]\.paths/],
    [{ lockFetch: [{ ...lockFetch, paths: [["a", []]] }] }, /lockFetch\[0\]\.paths\[0\]\[1\]/],
    [{ lockFetch: [{ ...lockFetch, sources: [] }] }, /lockFetch\[0\]\.sources/],
    [
      {
        lockFetch: [
          { ...lockFetch, redirects: [{ host: "https://x", to: ["y.example"], sources }] },
        ],
      },
      /lockFetch\[0\]\.redirects\[0\]\.host/,
    ],
    [
      { lockFetch: [{ ...lockFetch, cachedEnv: [{ ...cachedEnv, name: "A=B" }] }] },
      /lockFetch\[0\]\.cachedEnv\[0\]\.name/,
    ],
  ] as const) {
    const result = parse(extra);
    assert.equal(result.ok, false, JSON.stringify(extra));
    if (!result.ok) assert.match(result.reason, problem);
  }
});
