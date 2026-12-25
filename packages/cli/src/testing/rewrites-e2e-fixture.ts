/** 検証の段の書き換えの E2E（run-rewrites*.e2e.test.ts）の共通の部品 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LABEL_NEEDS_REVIEW } from "../forge.ts";
import type { CliRun } from "./cli-run.ts";
import type { FakeCall, FakeRun } from "./fake-claude.ts";
import { type Fixture, runOf, worker } from "./merge-e2e-fixture.ts";

/** value のほかに、ファイルを足す作業役 */
export const workerWith = (value: string, files: Record<string, string>): FakeRun => {
  const base = worker(value);
  return { ...base, writeFiles: { ...base.writeFiles, ...files } };
};
export const callsOf = (f: Fixture): FakeCall[] =>
  readFileSync(join(f.dir, "claude-script.json.calls.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall);

/** 合格したが、規則 files_rewritten で人に回り、マージしていない。当たった項目を返す */
export function rewrittenItems(f: Fixture, result: CliRun): readonly string[] {
  const record = runOf(f, 1);
  assert.equal(record.status, "pr_created", result.detail);
  assert.equal(record.merge, null, result.detail);
  const [pr] = f.state().pullRequests ?? [];
  assert.deepEqual(pr?.labels, [LABEL_NEEDS_REVIEW], result.detail);
  assert.deepEqual(
    record.approval?.hits.map((hit) => hit.rule),
    ["files_rewritten"],
    result.detail,
  );
  const items = record.approval?.hits[0]?.items ?? [];
  for (const item of items) assert.ok(pr?.body.includes(item), result.detail);
  return items;
}

export const write = (path: string, text: string) =>
  `require("node:fs").writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(text)});\n`;
