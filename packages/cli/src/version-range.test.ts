import assert from "node:assert/strict";
import { test } from "node:test";
import { parseNodeRange, parsePythonSpecifier, reconcileVersions } from "./version-range.ts";

function nodeAccepts(range: string, version: string): boolean {
  const predicate = parseNodeRange(range);
  assert.notEqual(predicate, null, range);
  return predicate?.(version.split(".").map(Number)) ?? false;
}

function pythonAccepts(spec: string, version: string): boolean {
  const predicate = parsePythonSpecifier(spec);
  assert.notEqual(predicate, null, spec);
  return predicate?.(version.split(".").map(Number)) ?? false;
}

test("Node.js の版の範囲（semver）を読む", () => {
  const engines = ">=22.24.0 <23 || >=24.24.0 <25 || >=26.15.1";
  assert.equal(nodeAccepts(engines, "22.24.0"), true);
  assert.equal(nodeAccepts(engines, "22.23.9"), false);
  assert.equal(nodeAccepts(engines, "23.1.0"), false);
  assert.equal(nodeAccepts(engines, "24.24.1"), true);
  assert.equal(nodeAccepts(engines, "26.15.1"), true);
  assert.equal(nodeAccepts(engines, "26.15.0"), false);
  assert.equal(nodeAccepts("^1.2.3", "1.9.0"), true);
  assert.equal(nodeAccepts("^1.2.3", "2.0.0"), false);
  assert.equal(nodeAccepts("^0.2.3", "0.3.0"), false);
  assert.equal(nodeAccepts("~1.2.3", "1.2.9"), true);
  assert.equal(nodeAccepts("~1.2.3", "1.3.0"), false);
  assert.equal(nodeAccepts("22", "22.9.1"), true);
  assert.equal(nodeAccepts("22.x", "23.0.0"), false);
  assert.equal(nodeAccepts(">= 22", "22.0.0"), true);
  assert.equal(nodeAccepts(">22", "22.5.0"), false);
  assert.equal(nodeAccepts("<=22", "22.5.0"), true);
  assert.equal(nodeAccepts("20.0.0 - 22", "22.9.0"), true);
  assert.equal(nodeAccepts("*", "1.0.0"), true);
  assert.equal(parseNodeRange("lts/*"), null);
  assert.equal(parseNodeRange("^1.2.3-beta.1"), null);
});

test("Python の版の指定（PEP 440）を読む", () => {
  assert.equal(pythonAccepts(">=3.14.11", "3.14.11"), true);
  assert.equal(pythonAccepts(">=3.14.11", "3.14.10"), false);
  assert.equal(pythonAccepts(">=3.11,<3.13", "3.12.4"), true);
  assert.equal(pythonAccepts(">=3.11,<3.13", "3.13.0"), false);
  assert.equal(pythonAccepts("==3.12.*", "3.12.7"), true);
  assert.equal(pythonAccepts("!=3.12.*", "3.12.7"), false);
  assert.equal(pythonAccepts("~=3.12.1", "3.12.9"), true);
  assert.equal(pythonAccepts("~=3.12.1", "3.13.0"), false);
  assert.equal(pythonAccepts("3.14", "3.14.2"), true);
  assert.equal(parsePythonSpecifier("^3.11"), null);
});

test("版の値を照らし合わせる：同じ値・版とそれを含む範囲は一致、それ以外は食い違い", () => {
  assert.equal(reconcileVersions(["22.24.0", "v22.24.0"], "node"), "22.24.0");
  assert.equal(reconcileVersions([">=22.24.0 <23", "22.24.1"], "node"), "22.24.1");
  assert.equal(reconcileVersions([">=22.24.0 <23", "20.1.0"], "node"), null);
  assert.equal(reconcileVersions([">=22", "22"], "node"), null, "範囲どうしは食い違いとする");
  assert.equal(reconcileVersions(["22.1.0", "22.2.0"], "node"), null);
  assert.equal(reconcileVersions(["lts/*", ">=22"], "node"), null);
  assert.equal(reconcileVersions(["3.14.11", ">=3.14.11", ">=3.14.11"], "python"), "3.14.11");
  assert.equal(reconcileVersions(["3.12.1", ">=3.13"], "python"), null);
  assert.equal(reconcileVersions(["3.12.1", "^3.12"], "python"), null, "読めない書き方は食い違い");
  assert.equal(reconcileVersions([], "python"), null);
});
