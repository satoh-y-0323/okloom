/**
 * ビルドした CLI で、チーム → 部署 → 会社と集計を送り、それぞれのページを作る（docs/decisions.md「#349」の 3/3）。記録専用の
 * リポジトリは手元の bare リポジトリで、本物の GitHub・GitLab・claude には触れない。
 * 実行記録は通し試験の写し（testing/failure-cases.ts）を置く。`okloom run` の終わりにチームのリポジトリへ行を送ることは
 * dashboard-send.e2e.test.ts で確かめる
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { UpperDashboard } from "./dashboard-upper.ts";
import { runsDirOf } from "./records.ts";
import type { DepartmentSummary, RepositorySummary } from "./summary.ts";
import { TRIAL_FAILURE_CASES } from "./testing/failure-cases.ts";
import { config, git, scenario, seed, user, workDir } from "./testing/run-e2e-fixture.ts";

const NAMESPACE = "refs/okloom/summaries/";
type Bare = { readonly dir: string; readonly url: string };
function bare(name: string): Bare {
  const dir = join(workDir, `${name}.git`);
  git(["init", "--quiet", "--bare", "--initial-branch=main", dir], workDir);
  return { dir, url: pathToFileURL(dir).href };
}
const refs = (to: Bare): string[] =>
  git(["for-each-ref", "--format=%(refname)", NAMESPACE], to.dir).split("\n").filter(Boolean);
const summaryIn = <T>(to: Bare): T =>
  JSON.parse(git(["cat-file", "blob", `${refs(to)[0]}:summary.json`], to.dir)) as T;

/** 記録専用のリポジトリの既定のブランチに、人が計画を書く */
function writePlan(to: Bare, plan: unknown): void {
  const clone = join(workDir, `plan-${Math.random().toString(36).slice(2)}`);
  git(["clone", "--quiet", to.url, clone], workDir);
  writeFileSync(join(clone, "okloom-dashboard.json"), JSON.stringify(plan));
  git(["add", "."], clone);
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  git([...who, "commit", "--quiet", "-m", "plan"], clone);
  git(["push", "--quiet", "origin", "HEAD:main"], clone);
}

test("部署の送り先が設定になければ、送らずに理由を出す", () => {
  const s = scenario("dashboard-upper-none", [], []);
  const sent = s.cli("dashboard", "send", "--to", "department");
  assert.equal(sent.status, 1, sent.detail);
  assert.match(sent.stderr, /dashboard\.department\.repository/, sent.detail);
});

test("チームの行から部署へ、部署から会社へ数だけを送り、ページを作る", () => {
  const [team, department, company] = [bare("up-team"), bare("up-dept"), bare("up-company")];
  const s = scenario("dashboard-upper", [], [], { viewer: "alice" });
  // 送り先は、保護された設定に書いて origin のベースに入れる
  const file = join(seed, "app", ".okloom", "config.json");
  const dashboard = {
    repository: team.url,
    confirmedPrivate: team.url,
    department: { repository: department.url, confirmedPrivate: department.url },
  };
  writeFileSync(file, JSON.stringify({ ...config, dashboard }));
  git(["commit", "--quiet", "-am", "dashboard"], seed);
  git(["push", "--quiet", "origin", "main"], seed);

  // PR を作って終わった実行の記録。題名・番号・起動した人の名前を入れておき、上の層に出ないことを確かめる
  const copied = TRIAL_FAILURE_CASES.find((c) => c.expected === null)?.run;
  assert.ok(copied?.status === "pr_created" && copied.pullRequest !== null);
  const now = new Date().toISOString();
  const record = {
    ...copied,
    projectDir: "app",
    issue: {
      ...copied.issue,
      number: 921,
      title: "秘密の題名",
      url: "https://github.com/example/repo/issues/921",
    },
    startedAt: now,
    finishedAt: now,
    launchedBy: { login: "alice", host: "host" },
  };
  const runDir = join(runsDirOf(user), copied.runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "run.json"), JSON.stringify(record));
  const done = s.cli("dashboard", "send");
  assert.equal(done.status, 0, done.detail);

  // 見るだけなら、何も送らない
  const dry = s.cli("dashboard", "send", "--to", "department", "--dry-run");
  assert.equal(dry.status, 0, dry.detail);
  assert.equal((JSON.parse(dry.stdout) as RepositorySummary).kind, "repository", dry.detail);
  assert.match(dry.stderr, /数から誰の実行かがわかることがあります/, dry.detail);
  assert.deepEqual(refs(department), []);

  // 2 回送っても、同じ集計を置き換えるだけ
  for (let i = 0; i < 2; i++) {
    const sent = s.cli("dashboard", "send", "--to", "department");
    assert.equal(sent.status, 0, sent.detail);
  }
  assert.equal(refs(department).length, 1);
  const repository = summaryIn<RepositorySummary>(department);
  assert.equal(repository.months.at(-1)?.totals.runs, 1);
  assert.doesNotMatch(JSON.stringify(repository), /alice|秘密の題名|921/);

  // 名前のない部署は送れない。計画を書けば送れる
  const upper = [
    ...["dashboard", "send", "--to", "company"],
    ...["--from", department.url, "--repository", company.url],
  ];
  const nameless = s.cli(...upper, "--confirm-private");
  assert.equal(nameless.status, 1, nameless.detail);
  assert.match(nameless.stderr, /部署の名前がありません/, nameless.detail);
  writePlan(department, {
    name: "開発部",
    monthlyBudgetUsd: 100,
    expected: [repository.repository, "github.com/example/missing"],
  });
  // 非公開かを確かめられない送り先には、人の確かめなしに送らない
  const unsure = s.cli(...upper);
  assert.equal(unsure.status, 1, unsure.detail);
  assert.match(unsure.stderr, /非公開かを確かめられません/, unsure.detail);
  assert.deepEqual(refs(company), []);
  const raised = s.cli(...upper, "--confirm-private");
  assert.equal(raised.status, 0, raised.detail);
  const total = summaryIn<DepartmentSummary>(company);
  assert.equal(total.name, "開発部");
  assert.equal(total.months.at(-1)?.totals.runs, 1);
  assert.ok(!JSON.stringify(total).includes(repository.repository));

  const out = join(workDir, "upper-pages");
  for (const [layer, from] of [
    ["department", department],
    ["company", company],
  ] as const) {
    const made = s.cli("dashboard", "--layer", layer, "--from", from.url, "--out", out);
    assert.equal(made.status, 0, made.detail);
  }
  const page = readFileSync(join(out, "department.html"), "utf8");
  assert.match(page, /リポジトリ 2 件中 1 件の分/);
  assert.match(page, /予算 \$100\.00/);
  const data = JSON.parse(readFileSync(join(out, "company.json"), "utf8")) as UpperDashboard;
  assert.deepEqual(
    data.sources.map(({ name, totals }) => [name, totals?.runs]),
    [["開発部", 1]],
  );

  // 新しい版が書いた集計は、消さずに断る
  const [ref = ""] = refs(department);
  const blob = join(workDir, "newer.json");
  writeFileSync(blob, JSON.stringify({ ...repository, v: 2 }));
  const oid = git(["hash-object", "-w", blob], department.dir);
  // bare リポジトリの索引は、このテストだけが使う
  git(["update-index", "--add", "--cacheinfo", `100644,${oid},summary.json`], department.dir);
  const tree = git(["write-tree"], department.dir);
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const newer = git([...who, "commit-tree", tree, "-m", "x"], department.dir);
  git(["update-ref", ref, newer], department.dir);
  const refused = s.cli("dashboard", "send", "--to", "department");
  assert.equal(refused.status, 1, refused.detail);
  assert.match(refused.stderr, /消さないように送りません/, refused.detail);
  assert.equal(git(["rev-parse", ref], department.dir), newer);
  const partial = s.cli(...upper, "--confirm-private");
  assert.equal(partial.status, 1, partial.detail);
  assert.match(partial.stderr, /読める集計がありません/, partial.detail);
});
