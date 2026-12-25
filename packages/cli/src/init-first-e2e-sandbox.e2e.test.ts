/**
 * 最初の E2E（`okloom init --first-e2e`。docs/decisions.md「#432」）の E2E のうち、設定の modes.sandbox が enforce の
 * プロジェクト。ベースの check・ゲートと確かめの check・合格した後の整形と check の、どれもサンドボックスの中で動くことを
 * 確かめる。サンドボックスが効かない機械では、断らずに「未確認」として人に回すことを確かめる（CI の Linux と macOS は
 * srt を入れて、必ず中で動かす）。
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LABEL_NEEDS_HUMAN, LABEL_NEEDS_REVIEW } from "./forge.ts";
import { firstE2eRunsDirOf } from "./init-first-e2e.ts";
import { describeRecords } from "./testing/cli-run.ts";
import { e2eProjectsDir } from "./testing/e2e-projects-dir.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";
import {
  APP,
  appStack,
  BREAK_ADD,
  breaker,
  evaluator,
  worker,
} from "./testing/first-e2e-fixture.ts";
import { scaffoldFixture } from "./testing/scaffold-e2e-fixture.ts";

const projects = e2eProjectsDir("okloom-first-e2e-sandbox-");
const fixture = scaffoldFixture("okloom-first-e2e-sandbox-", projects);
/** 記録は、サンドボックスの中からも書ける一時ディレクトリに置く */
const log = join(fixture.workDir, "probe.jsonl");
/** 書けてはいけない場所（プロジェクトの隣） */
const outside = join(projects, "outside.txt");

const probe = `import { appendFileSync, writeFileSync } from "node:fs";
let wrote = true;
try { writeFileSync(${JSON.stringify(outside)}, "x"); } catch { wrote = false; }
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ kind: process.argv[2], cwd: process.cwd(), inside: process.env.SANDBOX_RUNTIME === "1", wrote }) + "\\n");
`;
type Probe = { kind: string; cwd: string; inside: boolean; wrote: boolean };

// 設定は、E2E の欄だけがまだないもの（ほかの設定は効く）
test("enforce のプロジェクトでは、ベースの check と、合格した後の整形と check もサンドボックスで包む", () => {
  const { user } = fixture.repo("enforce", {
    "app.mjs": APP,
    "probe.mjs": probe,
    ".github/workflows/ci.yml":
      "on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node probe.mjs format --write\n",
    ".okloom/stack.json": appStack({
      desktop: "electron",
      commands: [{ command: "node probe.mjs check", stage: "check" }],
    }),
    ".okloom/config.json": `${JSON.stringify({
      version: 1,
      setup: [],
      check: { commands: ["node probe.mjs check"] },
      issueLabels: ["okloom"],
      modes: { sandbox: "enforce" },
    })}\n`,
  });
  const cli = fixture.cli("enforce", [worker({}), breaker([BREAK_ADD]), evaluator]);
  // srt が中のコマンドの TMPDIR にする場所。まだなくても、一時ディレクトリを使う E2E が動く
  cli.env.CLAUDE_CODE_TMPDIR = join(fixture.workDir, "srt-tmp");
  // 利用者の Claude Code の場所に、試験の会話の記録の場所を作らない
  cli.env.CLAUDE_CONFIG_DIR = join(fixture.workDir, "claude-config");
  const result = cli.run(user, "init", "--first-e2e", "--run");
  const runs = firstE2eRunsDirOf(user);
  const detail = `${result.detail}\n${describeRecords(runs)}`;
  assert.equal(result.status, 0, detail);
  const pr = (JSON.parse(readFileSync(cli.ghState, "utf8")) as FakeGhState).pullRequests?.[0];
  assert.ok(pr, detail);
  assert.match(pr.body, /`\.okloom\/config\.json` は書き換えていません/);
  const probes = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Probe);
  assert.match(probes[0]?.cwd ?? "", /-base$/, detail);
  assert.equal(probes.at(-1)?.kind, "check", detail);
  assert.ok(
    probes.some((p) => p.kind === "format"),
    detail,
  );

  if (/サンドボックスが効かないので外で動かしました/.test(pr.body)) {
    assert.ok(
      process.platform === "win32" || process.env.CI === undefined,
      `CI の Linux と macOS では効く\n${detail}`,
    );
    assert.match(pr.body, /ベースの setup と check：/);
    assert.match(pr.body, /作業役の起動から PR を作るまで：/);
    assert.deepEqual(pr.labels, [LABEL_NEEDS_REVIEW, LABEL_NEEDS_HUMAN]);
    return;
  }
  assert.deepEqual(
    probes.filter((p) => !p.inside || p.wrote),
    [],
    detail,
  );
  assert.equal(existsSync(outside), false);
});
