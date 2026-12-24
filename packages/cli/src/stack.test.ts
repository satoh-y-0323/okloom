import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  conflictsOf,
  diffStacks,
  type Project,
  parseStackFile,
  readStackFile,
  STACK_FILE_VERSION,
  type StackFile,
  stackFilePath,
  writeStackFile,
} from "./stack.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-stack-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const project: Project = {
  path: ".",
  stacks: [
    {
      ecosystem: "node",
      runtime: {
        name: "node",
        version: {
          status: "conflict",
          candidates: [
            { value: ">=22", evidence: [{ file: "package.json", detail: "engines.node" }] },
            { value: "20.1.0", evidence: [{ file: ".nvmrc", detail: "20.1.0" }] },
          ],
        },
        evidence: [{ file: "package.json", detail: "あり" }],
      },
      language: {
        name: "typescript",
        version: {
          status: "detected",
          value: "7.0.2",
          evidence: [{ file: "package.json", detail: "devDependencies.typescript" }],
        },
        evidence: [{ file: "package.json", detail: "devDependencies.typescript" }],
      },
      packageManager: { name: { status: "unknown" }, version: { status: "unknown" } },
      frameworks: [],
      tools: [],
    },
  ],
  databases: [],
  cloud: [],
  desktop: [],
  mobile: [],
  workspaces: [],
  unsupported: [],
};

const file: StackFile = {
  version: STACK_FILE_VERSION,
  detectedAt: "2026-12-11T00:00:00.000Z",
  confirmedAt: null,
  projects: [project],
  warnings: [],
};

test("書いたファイルを読み戻せる", () => {
  writeStackFile(dir, file);
  assert.deepEqual(readStackFile(dir), { ok: true, value: file });
});

test("ファイルがない・JSON でない・形が違うときは理由を返す", () => {
  const empty = mkdtempSync(join(dir, "empty-"));
  const missing = readStackFile(empty);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.reason, /ありません/);

  writeStackFile(empty, file);
  writeFileSync(stackFilePath(empty), "{");
  const broken = readStackFile(empty);
  assert.match(broken.ok ? "" : broken.reason, /JSON として読めません/);

  for (const [value, pattern] of [
    [{ ...file, version: 2 }, /version/],
    [{ ...file, projects: [{ ...project, stacks: [{ ecosystem: "go" }] }] }, /ecosystem/],
    [
      {
        ...file,
        projects: [
          {
            ...project,
            databases: [{ name: "postgresql", version: { status: "manual", value: "" } }],
          },
        ],
      },
      /projects\[0\]\.databases\[0\]\.version\.value/,
    ],
    [
      {
        ...file,
        projects: [{ ...project, databases: [{ name: "x", version: { status: "guess" } }] }],
      },
      /status/,
    ],
  ] as const) {
    const result = parseStackFile(JSON.parse(JSON.stringify(value)));
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, pattern);
  }
});

test("人が足した項目は evidence を省いてよい", () => {
  const result = parseStackFile({
    ...file,
    projects: [
      {
        ...project,
        databases: [{ name: "postgresql", version: { status: "manual", value: "16" } }],
      },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok ? result.value.projects[0]?.databases[0]?.evidence : null, []);
});

test("ecosystem other（パックのない言語）は、人が書いた値（manual・unknown）だけを受け付ける（#346）", () => {
  const goStack = {
    ecosystem: "other",
    runtime: null,
    language: { name: "go", version: { status: "manual", value: "1.25" } },
    packageManager: { name: { status: "manual", value: "go" }, version: { status: "unknown" } },
    frameworks: [{ name: "echo", version: { status: "manual", value: "4" } }],
    tools: [],
  };
  const ok = parseStackFile({ ...file, projects: [{ ...project, stacks: [goStack] }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok ? ok.value.projects[0]?.stacks[0]?.language.name : null, "go");
  const detected = parseStackFile({
    ...file,
    projects: [
      {
        ...project,
        stacks: [
          {
            ...goStack,
            language: {
              name: "go",
              version: { status: "detected", value: "1.25", evidence: [] },
              evidence: [],
            },
          },
        ],
      },
    ],
  });
  assert.equal(detected.ok, false);
  assert.match(detected.ok ? "" : detected.reason, /other は人が書いて確定するもの/);
});

test("食い違いの場所を挙げる", () => {
  assert.deepEqual(conflictsOf(file), [". の node の実行環境 node の版"]);
});

test("検出との違い：変わった値・増えたもの・消えたものを出し、人が直した値は出さない", () => {
  const [stack] = project.stacks;
  assert.ok(stack);
  const corrected: Project = {
    ...project,
    stacks: [
      {
        ...stack,
        runtime: { name: "node", version: { status: "manual", value: "22.4.1" }, evidence: [] },
        tools: [{ name: "jest", version: { status: "unknown" }, evidence: [] }],
      },
    ],
  };
  const redetected: Project = {
    ...project,
    stacks: [
      {
        ...stack,
        language: {
          ...stack.language,
          version: { status: "detected", value: "7.1.0", evidence: [] },
        },
        frameworks: [
          {
            name: "react",
            version: { status: "unknown" },
            evidence: [{ file: "package.json", detail: "x" }],
          },
        ],
      },
    ],
  };
  assert.deepEqual(diffStacks([corrected], [redetected]), [
    "~ . の node の言語 typescript の版: 7.0.2 → 7.1.0",
    "+ . の node のフレームワーク react の版: 不明",
  ]);
  assert.deepEqual(diffStacks([project], [{ ...project, path: "app" }]).slice(-2), [
    "+ プロジェクト app",
    "- プロジェクト .",
  ]);
});

test("人が書く commands（#409）：stage と証拠の場所を確かめ、空の stage は何を書けばよいかを返す", () => {
  const parse = (commands: unknown) =>
    parseStackFile({
      version: STACK_FILE_VERSION,
      detectedAt: "2026-12-24T00:00:00.000Z",
      confirmedAt: null,
      warnings: [],
      projects: [
        { path: ".", stacks: [], databases: [], workspaces: [], unsupported: [], commands },
      ],
    });
  const ok = parse([
    { command: " tool test ", stage: "check" },
    { command: "tool e2e", stage: "e2e", evidence: ["./out/"] },
    { command: "tool clean", stage: "skip" },
  ]);
  assert.ok(ok.ok);
  assert.deepEqual(ok.value.projects[0]?.commands, [
    { command: "tool test", stage: "check" },
    { command: "tool e2e", stage: "e2e", evidence: ["out/"] },
    { command: "tool clean", stage: "skip" },
  ]);
  const reason = (commands: unknown): string => {
    const result = parse(commands);
    assert.equal(result.ok, false);
    return result.ok ? "" : result.reason;
  };
  assert.match(reason([{ command: "tool x", stage: "" }]), /setup・check・e2e・skip.*tool x/);
  assert.match(reason([{ stage: "check" }]), /command/);
  assert.match(reason([{ command: "a\nb", stage: "check" }]), /1 行/);
  assert.match(reason([{ command: "a", stage: "check", evidence: ["out/"] }]), /e2e/);
  for (const place of ["../out/", "/out", "C:/out", "./", ""]) {
    assert.match(reason([{ command: "a", stage: "e2e", evidence: [place] }]), /相対パス/, place);
  }
});
