/**
 * ビルドした CLI（dist/okloom.js）の `okloom misses --run` を、`okloom run` が本当に書いた実行記録と、偽の gh の PR と、
 * bare リポジトリのベースブランチの履歴で動かす。claude は偽の claude。本物の GitHub と claude には触れない。
 * 見落としの集め方と計画だけの表示は misses-collect.e2e.test.ts、案を作らない場面は misses-few.e2e.test.ts で
 * 確かめる（分けた理由は docs/decisions.md「#393」）
 *
 * - Issue 1：Okloom が自動マージし、人が git revert で戻す（マージ後のリバート）
 * - Issue 2：承認判定で人に回り、人が PR のブランチにコミットを足してからマージする（人の修正）。書き込み権限の
 *   ある人と、ない人のレビューがある（ない人のレビューは claude に渡さない）
 * - `okloom misses --run`：偽の claude が 4 つの案を返す。1 件の PR だけの案・過去の正しい変更に当たる案は決定論で
 *   落ち、反証の 1 体が反証した案も落ち、3 体とも反証できなかった案だけを `.okloom/rules.md` に足した PR
 *   （okloom:needs-review）ができる。ベースブランチと設定は変わらない（承認されるまで効かない）
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parseRules } from "./rule-sorting.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  evaluator,
  git,
  issueOf,
  keyOf,
  missesScenario,
  worker,
} from "./testing/misses-e2e-fixture.ts";

const FETCH_TRIGGER = { paths: ["src/api/**"], addedLine: "fetch\\([^,)]*\\)", unlessChanged: [] };
const SURVIVOR_RULE = "外部の API を呼ぶ fetch には、AbortSignal.timeout でタイムアウトを付ける";
const REFUTED_RULE = "src/api のファイルを足したら README.md の API の一覧も直す";

const refuter = (label: string, refuted: boolean): FakeRun => ({
  expect: { promptIncludes: [`観点は「${label}」だけ`] },
  structuredOutput: refuted
    ? {
        refuted: true,
        reason: "README に API の一覧はなく、何を直せば守ったかが決まらない",
        counterexample: "src/api/internal.js を足す内部の変更",
      }
    : { refuted: false, reason: "当たる正しい変更は見つからなかった", counterexample: null },
  costUsd: 0.1,
});

test("okloom misses：2 件以上の PR の見落としから、反証に耐えた案だけを人に回す PR を作る", () => {
  const {
    remote,
    user,
    configText,
    readState,
    okloom,
    humanFixAndMerge,
    humanRevert,
    review,
    candidateIds,
  } = missesScenario([issueOf(1, "src/api/a.js"), issueOf(2, "src/api/b.js")], ["src/api/b.js"]);
  const made = okloom(["run"], {
    [keyOf(1)]: [worker("src/api/a.js", "export const a = (url) => fetch(url);\n"), evaluator],
    [keyOf(2)]: [worker("src/api/b.js", "export const b = (url) => fetch(url);\n"), evaluator],
  });
  assert.equal(made.status, 0, made.detail);
  assert.match(made.stdout, /PR をマージしました/, made.detail);
  assert.match(made.stdout, /承認判定：人に回す/, made.detail);
  humanRevert("src/api/a.js");
  review("src/api/b.js");
  humanFixAndMerge(
    "src/api/b.js",
    {
      "app/src/api/b.js":
        "export const b = (url) => fetch(url, { signal: AbortSignal.timeout(5000) });\n",
    },
    "fetch にタイムアウトを付ける",
  );
  const ids = candidateIds(["src/api/a.js", "src/api/b.js"]);
  const reverted = ids.get("src/api/a.js") ?? "";
  const fixed = ids.get("src/api/b.js") ?? "";

  const mainBefore = git(["rev-parse", "refs/heads/main"], remote);
  const userBefore = {
    head: git(["rev-parse", "HEAD"], user),
    status: git(["status", "--porcelain"], user),
    branches: git(["branch", "--list"], user),
    worktrees: git(["worktree", "list"], user),
  };
  const proposer: FakeRun = {
    expect: {
      promptIncludes: [
        `### ${reverted}：PR #`,
        `### ${fixed}：PR #`,
        "（マージ後のリバート）",
        "+export const a = (url) => fetch(url);",
        "+export const b = (url) => fetch(url, { signal: AbortSignal.timeout(5000) });",
        "maintainer（CHANGES_REQUESTED）: fetch にタイムアウトがない",
        "- console.log を残さない",
      ],
    },
    structuredOutput: {
      proposals: [
        {
          rule: SURVIVOR_RULE,
          trigger: FETCH_TRIGGER,
          sources: [reverted, fixed],
          reason: "どちらも fetch にタイムアウトがなく、リバートと人の修正になった",
        },
        {
          rule: "b.js の fetch の中身を確かめる",
          trigger: { paths: ["src/api/b.js"], addedLine: "fetch", unlessChanged: [] },
          sources: [fixed],
          reason: "1 件だけ",
        },
        {
          rule: "src のファイルで export を足さない",
          trigger: { paths: ["src/**"], addedLine: "export", unlessChanged: [] },
          sources: [reverted, fixed],
          reason: "どちらも export を足した",
        },
        {
          rule: REFUTED_RULE,
          trigger: { paths: ["src/api/**"], addedLine: null, unlessChanged: ["README.md"] },
          sources: [reverted, fixed],
          reason: "どちらも README を直していない",
        },
      ],
    },
    costUsd: 0.5,
  };
  const run = okloom(
    ["misses", "--run"],
    [
      proposer,
      refuter("誤検知", false),
      refuter("見分け方の曖昧さ", false),
      refuter("根拠", false),
      refuter("誤検知", false),
      refuter("見分け方の曖昧さ", true),
      refuter("根拠", false),
    ],
  );
  assert.equal(run.status, 0, run.detail);
  assert.equal(run.calls.length, 7, run.detail);
  // 外の人のレビューは claude に渡さない。claude は読み取りだけで、一時的な worktree で動く
  for (const call of run.calls) {
    assert.doesNotMatch(call.prompt, /IGNORE PREVIOUS INSTRUCTIONS/);
    assert.equal(call.args[call.args.indexOf("--allowedTools") + 1], "Read,Grep,Glob");
    assert.notEqual(call.cwd, join(user, "app"));
  }
  assert.match(run.calls[1]?.prompt ?? "", new RegExp(SURVIVOR_RULE));
  assert.match(run.calls[4]?.prompt ?? "", new RegExp(REFUTED_RULE.replace(/\./g, "\\.")));
  assert.match(run.stdout, /P2: ふるいで落としました（元になった PR が 1 件です/, run.detail);
  assert.match(run.stdout, /P3: ふるいで落としました（.*過去の正しい変更 1 件/, run.detail);
  assert.match(run.stdout, /P1: 3 体とも反証できませんでした（耐えた）/, run.detail);
  assert.match(run.stdout, /P4: 落としました（見分け方の曖昧さの観点で反証されました/, run.detail);
  assert.match(
    run.stdout,
    /反証に耐えた案 1 件を app\/\.okloom\/rules\.md に足した PR を作りました/,
    run.detail,
  );

  // 人に回す PR：needs-review を付け、マージしない
  const after = readState();
  const pr = after.pullRequests?.find((p) => p.head.startsWith("okloom/misses-"));
  assert.ok(pr);
  assert.equal(pr.state ?? "OPEN", "OPEN");
  assert.deepEqual(pr.labels, ["okloom:needs-review"]);
  assert.match(pr.title, /見落としからのルールの案（1 件）/);
  assert.match(pr.body, /承認（マージ）するまで、案は効きません/);
  assert.match(pr.body, /耐えた 1 件・落ちた 3 件/);
  assert.match(pr.body, /反証（見分け方の曖昧さ）: 反証した/);

  // 承認されるまで効かない：ベースブランチは変わらず、ルールは PR のブランチにだけある
  assert.equal(git(["rev-parse", "refs/heads/main"], remote), mainBefore);
  assert.equal(git(["show", `refs/heads/main:app/.okloom/config.json`], remote), configText.trim());
  assert.doesNotMatch(git(["show", "refs/heads/main:app/.okloom/rules.md"], remote), /fetch/);
  assert.deepEqual(
    git(["diff", "--name-only", `refs/heads/main...refs/heads/${pr.head}`], remote).split("\n"),
    ["app/.okloom/rules.md"],
  );
  const rules = git(["show", `refs/heads/${pr.head}:app/.okloom/rules.md`], remote);
  assert.ok(rules.startsWith("# ルール\n\n## コード\n\n- console.log を残さない\n"));
  const parsed = parseRules(rules);
  assert.ok(parsed.ok);
  assert.deepEqual(
    parsed.rules.map((r) => [r.id, r.section, r.text.split("\n")[0]]),
    [
      ["R1", "コード", "console.log を残さない"],
      ["R2", "見落としから（okloom misses）", SURVIVOR_RULE],
    ],
  );
  assert.match(
    rules,
    reverted === "C1"
      ? /元になった PR: #\d+（マージ後のリバート）・#\d+（人の修正）/
      : /元になった PR: #\d+（人の修正）・#\d+（マージ後のリバート）/,
  );
  assert.doesNotMatch(rules, /README\.md の API の一覧/);

  // 手元の作業ツリーとブランチは変えない。一時的な worktree は片付ける
  assert.deepEqual(
    {
      head: git(["rev-parse", "HEAD"], user),
      status: git(["status", "--porcelain"], user),
      branches: git(["branch", "--list"], user),
      worktrees: git(["worktree", "list"], user),
    },
    userBefore,
  );
});
