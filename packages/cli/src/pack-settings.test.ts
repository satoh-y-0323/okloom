import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseJsonc, planSettings } from "./pack-settings.ts";
import type {
  EvaluatedItem,
  EvaluatedPack,
  Setting,
  StackPack,
  TargetStatus,
} from "./stack-pack.ts";
import { parseToml } from "./toml.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-pack-settings-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const freshness = { oldest: "2026-12-11", ageDays: 0, maxAgeDays: 180, stale: false };
const inRange: TargetStatus = { kind: "in-range", version: "2.6.10" };

function setting(
  id: string,
  key: readonly string[],
  value: Setting["value"],
  files: readonly string[] = ["biome.json", "biome.jsonc"],
  status: TargetStatus = inRange,
): EvaluatedItem<Setting> {
  return {
    item: {
      id,
      target: { kind: "tool", name: "biome", range: ">=2.6.10 <3" },
      condition: null,
      files,
      format: files[0]?.endsWith(".toml") ? "toml" : "json",
      key,
      value,
      description: id,
      sources: [{ url: "https://example.org/", title: "t", retrievedAt: "2026-12-11" }],
    },
    status,
    freshness,
  };
}

function evaluated(settings: EvaluatedItem<Setting>[]): EvaluatedPack[] {
  return [
    {
      pack: {} as StackPack,
      ecosystem: "node",
      settings,
      notes: [],
      freshness,
    },
  ];
}

function project(name: string, files: Record<string, string>): string {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  return root;
}

const vcs = [
  setting("enabled", ["vcs", "enabled"], true),
  setting("client", ["vcs", "clientKind"], "git"),
  setting("schema", ["$schema"], "./schema.json"),
];

test("JSON with comments：注釈と余分な , を除いて読み、文字列の中はそのまま", () => {
  assert.deepEqual(
    parseJsonc(`{
  // 行の注釈
  "a": "http://x/*y*/", /* 範囲の注釈 */
  "b": [1, 2,],
  "c": "\\"// not a comment",
}`),
    { a: "http://x/*y*/", b: [1, 2], c: '"// not a comment' },
  );
  assert.throws(() => parseJsonc("{ broken"));
});

test("ファイルがない：推奨のキーだけで作る案（最初の候補の名前）", () => {
  const root = project("none", {});
  const [plan] = planSettings(root, evaluated(vcs));
  assert.equal(plan?.file, "biome.json");
  assert.equal(plan?.action, "create");
  assert.deepEqual(
    plan?.keys.map((k) => k.state.kind),
    ["missing", "missing", "missing"],
  );
  assert.deepEqual(JSON.parse(plan?.proposal ?? ""), {
    vcs: { enabled: true, clientKind: "git" },
    $schema: "./schema.json",
  });
});

test("ファイルがある：同じ・ない・違う値を見分け、ないキーだけを足す案にして、ファイルは変えない", () => {
  const text = `{
  // コメントのある biome.jsonc
  "vcs": { "enabled": false },
  "$schema": "./schema.json",
}
`;
  const root = project("jsonc", { "biome.jsonc": text });
  const [plan] = planSettings(root, evaluated(vcs));
  assert.equal(plan?.file, "biome.jsonc");
  assert.equal(plan?.action, "update");
  assert.deepEqual(
    plan?.keys.map((k) => k.state),
    [{ kind: "different", current: false }, { kind: "missing" }, { kind: "same" }],
  );
  assert.deepEqual(JSON.parse(plan?.proposal ?? ""), { vcs: { clientKind: "git" } });
  assert.equal(readFileSync(join(root, "biome.jsonc"), "utf8"), text);
});

test("全部同じなら案はなく、配列やオブジェクトはキーの順に左右されずに比べる", () => {
  const root = project("same", {
    "biome.json": JSON.stringify({ files: { includes: ["a", "b"] }, o: { y: 1, x: 2 } }),
  });
  const [plan] = planSettings(
    root,
    evaluated([
      setting("arr", ["files", "includes"], ["a", "b"]),
      setting("obj", ["o"], { x: 2, y: 1 }),
    ]),
  );
  assert.deepEqual(
    plan?.keys.map((k) => k.state.kind),
    ["same", "same"],
  );
  assert.equal(plan?.proposal, null);
  const [order] = planSettings(
    root,
    evaluated([setting("arr", ["files", "includes"], ["b", "a"])]),
  );
  assert.equal(order?.keys[0]?.state.kind, "different");
});

test("読めないファイル：案を作れないと示し、キーは足すものとして並べる", () => {
  const root = project("broken", { "biome.json": "{ broken" });
  const [plan] = planSettings(root, evaluated(vcs));
  assert.equal(plan?.action, "unreadable");
  assert.ok(plan?.unreadableReason);
  assert.deepEqual(
    plan?.keys.map((k) => k.state.kind),
    ["missing", "missing", "missing"],
  );
});

test("対象の版を外れたキーは案にしない", () => {
  const root = project("out", {});
  const [plan] = planSettings(
    root,
    evaluated([
      setting("old", ["vcs", "enabled"], true, ["biome.json"], {
        kind: "out-of-range",
        version: "3.0.0",
      }),
    ]),
  );
  assert.equal(plan?.keys[0]?.state.kind, "skipped");
  assert.match(
    plan?.keys[0]?.state.kind === "skipped" ? plan.keys[0].state.reason : "",
    /biome 3\.0\.0 は対象の版 >=2\.6\.10 <3 を外れている/,
  );
  assert.equal(plan?.proposal, null);
});

test("TOML：pyproject.toml の表を読み、ない表とキーを TOML の断片で示す", () => {
  const root = project("python", {
    "pyproject.toml": `[project]\nname = "x"\n\n[tool.mypy]\nstrict = false\n`,
  });
  const plans = planSettings(
    root,
    evaluated([
      setting("strict", ["tool", "mypy", "strict"], true, ["pyproject.toml"]),
      setting("version", ["tool", "mypy", "python_version"], "3.14", ["pyproject.toml"]),
      setting("ruff", ["tool", "ruff", "lint", "extend-select"], ["B", "UP"], ["pyproject.toml"]),
      setting("dotted", ["tool", "x.y", "a key"], 1, ["pyproject.toml"]),
    ]),
  );
  assert.equal(plans.length, 1);
  const [plan] = plans;
  assert.deepEqual(
    plan?.keys.map((k) => k.state.kind),
    ["different", "missing", "missing", "missing"],
  );
  assert.equal(
    plan?.proposal,
    `[tool.mypy]\npython_version = "3.14"\n\n[tool.ruff.lint]\nextend-select = ["B", "UP"]\n\n[tool."x.y"]\n"a key" = 1`,
  );
  // 案の断片は TOML として読める
  assert.deepEqual(parseToml(plan?.proposal ?? ""), {
    tool: {
      mypy: { python_version: "3.14" },
      ruff: { lint: { "extend-select": ["B", "UP"] } },
      "x.y": { "a key": 1 },
    },
  });
});
