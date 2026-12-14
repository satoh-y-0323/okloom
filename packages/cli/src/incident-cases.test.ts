import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { GATE_RESULT_FILE } from "./gate.ts";
import { INCIDENT_FIELDS, type IncidentFields, parseIncidentBody } from "./incident.ts";
import {
  confirmedReproduction,
  incidentCaseBranch,
  incidentCaseId,
  investigationLeaks,
  MIN_LEAK_LINE,
  renderIncidentIssue,
  reproFileNames,
} from "./incident-cases.ts";
import type { LoadedRun } from "./records.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-incident-cases-"));
after(() => rmSync(root, { recursive: true, force: true }));

const fields = Object.fromEntries(
  INCIDENT_FIELDS.map((field) => [field.id, field.required ? `${field.label}の中身` : ""]),
) as IncidentFields;

test("事例の ID と作業ブランチは Issue の番号で決まる", () => {
  assert.equal(incidentCaseId(12), "incident-12");
  assert.equal(incidentCaseBranch(12), "okloom/incident-case-12");
});

test("issue.md は報告の項目の見出しで書き、読み直すと同じ項目になる。空の欄は書かない", () => {
  const text = renderIncidentIssue({ ...fields, logs: "```\nError: boom\n```" });
  const parsed = parseIncidentBody(text);
  assert.deepEqual(parsed.missing, []);
  assert.deepEqual(parsed.fields, { ...fields, logs: "```\nError: boom\n```" });
  assert.doesNotMatch(text, /### 補足/);
});

test("再現テストは事例の repro/ に .txt を付けて置き、同じ名前は番号で分ける", () => {
  assert.deepEqual(reproFileNames(["tests/a.test.ts", "e2e/a.test.ts", "tests/b.py"]), [
    "repro/a.test.ts.txt",
    "repro/2-a.test.ts.txt",
    "repro/b.py.txt",
  ]);
});

test("調査キットの出力の行が事例に混ざったかを照合する。短い行と Issue の本文にある行は数えない", () => {
  const long = "2026-12-14T10:30:00Z ERROR user=[REDACTED:email] save failed";
  assert.ok(long.replace(/\s+/g, "").length >= MIN_LEAK_LINE);
  const kitTexts = [
    `${long}\nERROR\n\n  起きたことの中身はここにも書いてある行です、二十文字を超える\n`,
  ];
  // 混ざった（空白の違いは問わない）
  assert.deepEqual(
    investigationLeaks({
      kitTexts,
      issueText: "### 起きたこと\n\n保存できない\n",
      caseTexts: [`// ${long.replace(/ /g, "  ")}\nassert(true)\n`],
    }),
    [long],
  );
  // 短い行は照合しない
  assert.deepEqual(investigationLeaks({ kitTexts, issueText: "", caseTexts: ["ERROR\n"] }), []);
  // Issue の本文にもとからある行は数えない
  const reported = "起きたことの中身はここにも書いてある行です、二十文字を超える";
  assert.deepEqual(
    investigationLeaks({ kitTexts, issueText: reported, caseTexts: [reported] }),
    [],
  );
  assert.deepEqual(investigationLeaks({ kitTexts: [], issueText: "", caseTexts: [long] }), []);
});

function loadedRun(name: string, gates: ({ confirmed: boolean } | null)[]): LoadedRun {
  const dir = join(root, name);
  return {
    dir,
    run: {
      attempts: gates.map((g, i) => ({
        gate:
          g === null
            ? null
            : {
                dir: `gate-${i + 1}`,
                reproduction: {
                  confirmed: g.confirmed,
                  tests: [],
                  baseLogFile: null,
                  afterFixLogFile: null,
                },
              },
      })),
    },
  } as unknown as LoadedRun;
}

test("再現テストとベースで落ちたコマンドは、確かめた最後の試行の gate.json から読む", () => {
  const loaded = loadedRun("repro", [{ confirmed: true }, null, { confirmed: false }]);
  const missing = confirmedReproduction(loaded);
  assert.ok("problem" in missing);
  assert.match(missing.problem, /ゲートの結果（gate-1\/gate.json）を読めない/);
  mkdirSync(join(loaded.dir, "gate-1"), { recursive: true });
  writeFileSync(
    join(loaded.dir, "gate-1", GATE_RESULT_FILE),
    JSON.stringify({
      reproduction: {
        tests: [{ path: "app/tests/a.mjs", status: "added" }],
        baseFailure: { stage: "check", command: "node check.mjs" },
        confirmed: true,
      },
    }),
  );
  assert.deepEqual(confirmedReproduction(loaded), {
    tests: ["app/tests/a.mjs"],
    command: "node check.mjs",
  });
  assert.deepEqual(confirmedReproduction(loadedRun("none", [{ confirmed: false }, null])), {
    problem: "検証ゲートで再現テストを確かめた試行がない",
  });
});
