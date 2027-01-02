/** コミットから、それをベースに入れた PR を引く（docs/decisions.md「#349」の 3/3）。偽の gh と glab で確かめる */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_COMMIT_READS } from "./forge.ts";
import { GitHub } from "./github.ts";
import { GitLab } from "./gitlab.ts";

const work = mkdtempSync(join(tmpdir(), "okloom-commit-pr-"));
after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));
const fake = (name: string): string => fileURLToPath(new URL(`./testing/${name}`, import.meta.url));
const sha = (n: number): string => n.toString(16).padStart(40, "0");

test("GitHub：リベースで入ったコミットも同じ PR の番号になり、何十件ずつにまとめて読む", () => {
  const state = join(work, "gh.json");
  writeFileSync(
    state,
    JSON.stringify({ labels: [], issues: [], commitPullRequests: { [sha(1)]: 7, [sha(2)]: 7 } }),
  );
  const env = { ...process.env, OKLOOM_GH: fake("fake-gh.ts"), OKLOOM_FAKE_GH_STATE: state };
  const github = new GitHub({ cwd: work, env });
  const commits = Array.from({ length: 60 }, (_, i) => sha(i + 1));
  const found = github.pullRequestsOfCommits("main", commits);
  assert.equal(found.size, 60);
  assert.deepEqual(
    [1, 2, 3].map((n) => found.get(sha(n))),
    [7, 7, null],
  );
  // ほかのブランチにマージした PR は数えない
  assert.equal(github.pullRequestsOfCommits("release", [sha(1)]).get(sha(1)), null);
  assert.throws(() => github.pullRequestsOfCommits("main", ['") { x }']), /形が違います/);
});

test("GitLab：一覧で引けるコミットは 1 件ずつ読まず、残りだけをコミットごとに読む", () => {
  const state = join(work, "glab.json");
  writeFileSync(
    state,
    JSON.stringify({
      issues: [],
      mergeRequests: [
        { iid: 3, state: "merged", target_branch: "main", labels: [], squash_commit_sha: sha(1) },
      ],
      commitMergeRequests: { [sha(2)]: 4 },
    }),
  );
  const env = { ...process.env, OKLOOM_GLAB: fake("fake-glab.ts"), OKLOOM_FAKE_GLAB_STATE: state };
  const gitlab = new GitLab({
    cwd: work,
    env,
    host: "gitlab.example.test",
    project: "group/app",
  });
  const found = gitlab.pullRequestsOfCommits("main", [sha(1), sha(2), sha(3)]);
  assert.deepEqual([...found.values()], [3, 4, null]);
  const calls = readFileSync(`${state}.calls.jsonl`, "utf8");
  assert.doesNotMatch(calls, new RegExp(`commits/${sha(1)}`));
  assert.match(calls, new RegExp(`commits/${sha(2)}/merge_requests`));
});

test("GitLab：コミットごとに読むのは上限の回数までで、それより古いコミットは結果に入れない", () => {
  const state = join(work, "glab-many.json");
  // 新しい順。最後（いちばん古い）は一覧で引けるので、上限に関係なく入る
  const commits = Array.from({ length: MAX_COMMIT_READS + 3 }, (_, i) => sha(i + 1));
  const oldest = commits.at(-1) ?? "";
  writeFileSync(
    state,
    JSON.stringify({
      issues: [],
      mergeRequests: [
        { iid: 3, state: "merged", target_branch: "main", labels: [], squash_commit_sha: oldest },
      ],
    }),
  );
  const env = { ...process.env, OKLOOM_GLAB: fake("fake-glab.ts"), OKLOOM_FAKE_GLAB_STATE: state };
  const gitlab = new GitLab({ cwd: work, env, host: "gitlab.example.test", project: "group/app" });
  const found = gitlab.pullRequestsOfCommits("main", commits);
  assert.deepEqual(
    commits.filter((commit) => !found.has(commit)),
    [sha(MAX_COMMIT_READS + 1), sha(MAX_COMMIT_READS + 2)],
  );
  assert.equal(found.get(oldest), 3);
  const calls = readFileSync(`${state}.calls.jsonl`, "utf8").split("\n").filter(Boolean);
  const perCommit = calls.filter((call) => call.includes("repository/commits/"));
  assert.equal(perCommit.length, MAX_COMMIT_READS);
  // 残りは MR の一覧の読み取りだけ
  assert.ok(calls.length - perCommit.length <= 10, String(calls.length));
});
