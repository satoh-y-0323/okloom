import assert from "node:assert/strict";
import { test } from "node:test";
import { E2E_METHODS, E2E_PLATFORMS, e2eMethodsOf, e2ePlatformOf } from "./e2e-methods.ts";
import type { Item, Project } from "./stack.ts";

const base: Project = {
  path: ".",
  stacks: [],
  databases: [],
  cloud: [],
  desktop: [],
  mobile: [],
  workspaces: [],
  unsupported: [],
};

const item = (name: string): Item => ({ name, version: { status: "unknown" }, evidence: [] });

test("動かし方のデータは、ID が重ならず、https の出典と取得日があり、OS ごとに確かめたかが書いてある", () => {
  assert.equal(new Set(E2E_METHODS.map((m) => m.id)).size, E2E_METHODS.length);
  const matches = E2E_METHODS.flatMap((m) => m.match);
  assert.equal(new Set(matches).size, matches.length);
  for (const method of E2E_METHODS) {
    assert.ok(method.sources.length > 0, method.id);
    for (const source of method.sources) {
      assert.match(source.url, /^https:\/\//);
      assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
    }
    for (const [os, how] of Object.entries(method.platforms)) {
      assert.ok((E2E_PLATFORMS as readonly string[]).includes(os), `${method.id}: ${os}`);
      assert.ok(how.tools.length > 0 && how.run.length > 0 && how.data !== "", method.id);
      if (how.verified === null) {
        assert.ok(how.notVerified.length > 0, `${method.id}: ${os}`);
        continue;
      }
      const { version, date, how: way } = how.verified;
      assert.match(version, /\d/);
      assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(how.verified.os !== "" && way !== "", method.id);
    }
  }
});

test("Tauri は 3 つの OS の動かし方を持ち、確かめていない macOS は未確認のまま示す", () => {
  const [tauri] = e2eMethodsOf({ ...base, desktop: [item("tauri")] });
  assert.ok(tauri);
  assert.deepEqual(Object.keys(tauri.platforms).sort(), [...E2E_PLATFORMS].sort());
  assert.equal(tauri.platforms.macos?.verified, null);
  assert.notEqual(tauri.platforms.linux?.verified, null);
  assert.notEqual(tauri.platforms.windows?.verified, null);
});

test("画面の部品に Web の枠組みを使うデスクトップアプリには、ブラウザの動かし方を渡さない", () => {
  const stack = {
    ecosystem: "node" as const,
    language: item("typescript"),
    runtime: null,
    packageManager: null,
    frameworks: [item("react")],
    tools: [],
  };
  const web = { ...base, stacks: [stack] } as unknown as Project;
  assert.deepEqual(
    e2eMethodsOf(web).map((m) => m.id),
    ["web"],
  );
  assert.deepEqual(
    e2eMethodsOf({ ...web, desktop: [item("tauri")] }).map((m) => m.id),
    ["tauri"],
  );
  assert.deepEqual(e2eMethodsOf({ ...web, desktop: [item("unknown-ui")] }), []);
});

test("データにない枠組みは、断らずに空を返す", () => {
  assert.deepEqual(e2eMethodsOf({ ...base, desktop: [item("unknown-ui")] }), []);
  assert.equal(e2ePlatformOf("win32"), "windows");
  assert.equal(e2ePlatformOf("freebsd"), null);
});
