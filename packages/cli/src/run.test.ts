import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { run } from "./cli.ts";
import { GitHub, GitHubError } from "./github.ts";
import { branchNameOf, isPickable, newRunId, repoStateDir } from "./run.ts";

test("実行 ID は UTC の時刻と 6 桁の 16 進で、同じ時刻でも重ならない", () => {
  const now = new Date("2026-12-10T01:02:03.456Z");
  const a = newRunId(now);
  assert.match(a, /^20261210T010203Z-[0-9a-f]{6}$/);
  assert.notEqual(a, newRunId(now));
});

test("状態の置き場所は OKLOOM_HOME の下で、リポジトリのルートごとに分かれる", () => {
  const home = join("tmp", "okloom-home");
  const a = repoStateDir({ OKLOOM_HOME: home }, "C:/work/app");
  const b = repoStateDir({ OKLOOM_HOME: home }, "C:/other/app");
  assert.match(a, /app-[0-9a-f]{8}$/);
  assert.ok(a.startsWith(join(home, "repos")));
  assert.notEqual(a, b);
  assert.equal(a, repoStateDir({ OKLOOM_HOME: home }, "C:/work/app"));
});

test("取り込み中・人に回した・隔離した印のある Issue と、Okloom の PR が開いている Issue は拾わない", () => {
  const issue = (labels: string[]) => ({ number: 1, title: "", body: "", url: "", labels });
  assert.equal(isPickable(issue(["okloom"]), []), true);
  assert.equal(isPickable(issue(["okloom", "okloom:in-progress"]), []), false);
  assert.equal(isPickable(issue(["okloom:needs-human"]), []), false);
  assert.equal(isPickable(issue(["okloom", "okloom:quarantined"]), []), false);
  const pr = branchNameOf(1, "20261210T010203Z-abcdef");
  assert.equal(isPickable(issue(["okloom"]), ["main", pr]), false);
  // 別の Issue（#10 や #12）の PR と、Okloom 以外のブランチは関係しない
  assert.equal(
    isPickable(issue(["okloom"]), [
      branchNameOf(10, "20261210T010203Z-abcdef"),
      branchNameOf(12, "x"),
      "feature/issue-1",
    ]),
    true,
  );
});

test("gh が見つからなければ、入れ方を添えて止まる", () => {
  const github = new GitHub({
    cwd: process.cwd(),
    env: { ...process.env, OKLOOM_GH: "okloom-no-such-gh-command" },
  });
  assert.throws(
    () => github.listOpenIssues(["okloom"]),
    (error: unknown) => {
      assert.ok(error instanceof GitHubError);
      assert.match(error.message, /GitHub CLI/);
      return true;
    },
  );
});

test("okloom run --help は run の使い方を表示し、知らないオプションは止める", async () => {
  let stdout = "";
  let stderr = "";
  const output = {
    stdout: (text: string) => {
      stdout += text;
    },
    stderr: (text: string) => {
      stderr += text;
    },
  };
  assert.equal(await run(["run", "--help"], "v26.15.0", output), 0);
  assert.match(stdout, /使い方: okloom run/);
  assert.equal(await run(["run", "--bogus"], "v26.15.0", output), 1);
  assert.match(stderr, /okloom run: .*bogus/);
});
