/**
 * ビルドした CLI の `okloom dashboard` で、集めた行（ほかの clone の実行）を合わせたチームのページを作る（docs/decisions.md
 * 「#349」の 2b）。集めるリポジトリは手元の bare リポジトリで、本物の GitHub・GitLab・claude には触れない。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { TeamDashboard } from "./dashboard.ts";
import {
  evaluator,
  git,
  issueOf,
  scenario,
  user,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";

const KEY = "okloom.dashboardRepository";
const refs = (dir: string): string[] =>
  git(["for-each-ref", "--format=%(refname)"], dir).split("\n").filter(Boolean);

test("okloom dashboard は、集めた行で全員の実行を合わせたページを作り、題名はその場で読む", () => {
  const dir = join(workDir, "team-records.git");
  git(["init", "--quiet", "--bare", dir], workDir);
  const to = { dir, url: pathToFileURL(dir).href };
  const s = scenario(
    "dashboard-team",
    [issueOf(911, "alice の Issue")],
    [worker("ok"), evaluator(true)],
    {
      viewer: "alice",
    },
  );
  git(["config", KEY, to.url], user);
  const approved = s.cli("dashboard", "send", "--approve", "--confirm-private");
  assert.equal(approved.status, 0, approved.detail);
  const done = s.run("--no-merge");
  assert.equal(done.status, 0, done.detail);
  // 手元の git の設定の送り先に、実行の終わりに送った
  assert.equal(refs(to.dir).length, 1, done.detail);

  // bob が別の clone から送った行を置く。1 行は、この版では読めない
  const [ref = ""] = refs(to.dir);
  const mine = JSON.parse(
    git(["cat-file", "blob", `${ref}:runs.jsonl`], to.dir)
      .split("\n")
      .at(-1) ?? "",
  );
  const bob = {
    ...mine,
    login: "bob",
    pullRequest: null,
    status: "needs_human",
    firstAttemptPassed: false,
    cause: "gate.e2e",
    attemptCauses: ["gate.e2e"],
  };
  const rows = [
    { ...bob, runId: "bob-1", issue: 912 },
    { ...bob, runId: "bob-2", issue: 913 },
    { ...bob, runId: "bob-3", issue: 912, repository: "github.com/example/another" },
    { ...bob, runId: "bob-4", issue: 912, v: 2 },
  ];
  const file = join(workDir, "bob-rows.jsonl");
  writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const index = { ...process.env, GIT_INDEX_FILE: join(workDir, "bob-index") };
  const plumbing = (...args: string[]): string =>
    execFileSync("git", args, { cwd: to.dir, env: index, encoding: "utf8" }).trim();
  const blob = plumbing("hash-object", "-w", file);
  plumbing("update-index", "--add", "--cacheinfo", `100644,${blob},runs.jsonl`);
  const commit = plumbing(
    "-c",
    "user.name=bob",
    "-c",
    "user.email=bob@example.invalid",
    "commit-tree",
    plumbing("write-tree"),
    "-m",
    "x",
  );
  plumbing("update-ref", `refs/okloom/records/${"b".repeat(16)}`, commit);
  // 913 は置き場所にない（題名を読めない）
  s.setState((state) => {
    state.issues.push(issueOf(912, "bob の Issue"));
  });

  const sentBefore = refs(to.dir).map((name) => git(["rev-parse", name], to.dir));
  const out = join(workDir, "team-page");
  const made = s.cli("dashboard", "--out", out);
  assert.equal(made.status, 0, made.detail);
  assert.match(
    made.stdout,
    /ほかの clone 1 個.*読めない行 1 行、ほかのリポジトリの行 1 行/,
    made.detail,
  );
  assert.match(made.stderr, /Issue 1 件の題名（番号だけを出します）を読めません/, made.detail);
  const page = readFileSync(join(out, "team.html"), "utf8");
  const data = readFileSync(join(out, "team.json"), "utf8");
  const d = JSON.parse(data) as TeamDashboard;
  assert.deepEqual(d.sources, {
    collected: "read",
    otherClones: 1,
    unreadableRows: 1,
    unreadableRefs: 0,
    otherRepositoryRows: 1,
  });
  // --no-merge で止めた PR は、印が付かなくても、人がマージするまで動かないので待っているものに入る
  assert.deepEqual(
    d.waiting.items.filter((w) => w.kind === "pull_request").map((w) => w.labels),
    [[]],
    made.detail,
  );
  const byNumber = new Map(d.outcomes.perIssue.map((i) => [i.number, i.outcome]));
  assert.equal(byNumber.get(911), "escalated", made.detail);
  assert.equal(byNumber.get(912), "escalated");
  assert.ok(byNumber.has(913));
  assert.equal(d.people.find((p) => p.login === "bob")?.runs, 2);
  assert.match(page, /bob の Issue/);
  assert.match(page, />Issue #913</);
  assert.match(page, /読めない行が 1 行あります/);
  assert.doesNotMatch(data, /bob の Issue|alice の Issue/);
  // 読むだけで、送り先は変わらない
  assert.deepEqual(
    refs(to.dir).map((name) => git(["rev-parse", name], to.dir)),
    sentBefore,
  );

  // 集めるリポジトリを読めなければ、理由を出して、この clone の記録だけで作る
  git(["config", KEY, pathToFileURL(join(workDir, "gone.git")).href], user);
  const alone = s.cli("dashboard", "--out", out);
  assert.equal(alone.status, 0, alone.detail);
  assert.match(alone.stderr, /ほかの clone の実行.*を読めません/, alone.detail);
  const local = JSON.parse(readFileSync(join(out, "team.json"), "utf8")) as TeamDashboard;
  assert.equal(local.sources.collected, "failed");
  assert.ok(local.outcomes.perIssue.every((i) => i.number !== 912));
});
