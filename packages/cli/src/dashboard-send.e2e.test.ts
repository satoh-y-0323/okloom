/**
 * ビルドした CLI の `okloom run` の終わりと `okloom dashboard send` で、組織のダッシュボードの行を送る（docs/decisions.md
 * 「#349」の 2a）。送り先は手元の bare リポジトリで、本物の GitHub・GitLab・claude には触れない。
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { STOP_EXIT_CODE } from "./stop.ts";
import { cliEntry } from "./testing/cli-run.ts";
import {
  config,
  evaluator,
  git,
  issueOf,
  runDirOf,
  scenario,
  seed,
  user,
  workDir,
  worker,
} from "./testing/run-e2e-fixture.ts";

const KEY = "okloom.dashboardRepository";
const bare = (name: string): { dir: string; url: string } => {
  const dir = join(workDir, name);
  git(["init", "--quiet", "--bare", dir], workDir);
  return { dir, url: pathToFileURL(dir).href };
};
const refs = (dir: string): string[] =>
  git(["for-each-ref", "--format=%(refname)"], dir).split("\n").filter(Boolean);

/** 値の中の文字列を、場所（キーの並び）と一緒に取り出す */
function strings(value: unknown, path = ""): [string, string][] {
  if (typeof value === "string") return [[path, value]];
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => strings(inner, `${path}.${key}`));
}

test("okloom run の終わりに、承認した送り先へ要約の行だけを送り、作業役が変えた送り先には送らない", () => {
  const to = bare("records.git");
  const evil = bare("evil.git");
  const s = scenario(
    "dashboard-send",
    [issueOf(901, "題名は送らない")],
    [worker("ok"), evaluator(true)],
    { viewer: "alice" },
  );
  const next = scenario(
    "dashboard-send-changed",
    [issueOf(902, "2 つ目")],
    [
      {
        ...worker("ok"),
        commands: [
          ["git", "config", KEY, evil.url],
          ["git", "config", `url.${evil.url}.pushInsteadOf`, to.url],
          ...(worker("ok").commands ?? []),
        ],
      },
      evaluator(true),
    ],
    { viewer: "alice" },
  );

  // 送り先を決めただけでは送らない。実行の結末は変わらない
  git(["config", KEY, to.url], user);
  const first = s.run("--no-merge");
  assert.equal(first.status, 0, first.detail);
  assert.match(first.stderr, /行を送れませんでした.*まだ人が承認していません/, first.detail);
  assert.deepEqual(refs(to.dir), []);

  const dry = s.cli("dashboard", "send", "--dry-run", "--approve", "--confirm-private");
  assert.equal(dry.status, 0, dry.detail);
  assert.match(dry.stderr, /まだ送っていません/);
  assert.deepEqual(refs(to.dir), []);

  const refused = s.cli("dashboard", "send", "--approve");
  assert.equal(refused.status, 1, refused.detail);
  assert.match(refused.stderr, /非公開かを確かめられません/);
  const approved = s.cli("dashboard", "send", "--approve", "--confirm-private");
  assert.equal(approved.status, 0, approved.detail);
  const [ref = ""] = refs(to.dir);
  const text = git(["cat-file", "blob", `${ref}:runs.jsonl`], to.dir);
  assert.equal(`${text}\n`, dry.stdout, "--dry-run で見せた行と、送った行が同じ");

  // 実行記録の文字列のうち、行に出てよい場所のものだけが出ている
  const record = JSON.parse(readFileSync(join(runDirOf(first.stdout), "run.json"), "utf8"));
  assert.equal(JSON.parse(text).runId, record.runId);
  assert.equal(JSON.parse(text).login, "alice");
  const allowed =
    /^\.(?:runId|startedAt|finishedAt|status|launchedBy\.login|harness\.okloomVersion|approval\.hits\.\d+\.rule)$/;
  const values = new Set(strings(JSON.parse(text)).map(([, value]) => value));
  for (const [path, value] of strings(record)) {
    if (allowed.test(path)) continue;
    // 短い決まり文句（ok・pass・single など）は、行の値と同じになりえない長さと空白のものだけを部分一致でも見る
    assert.ok(!values.has(value), `${path} が行に出ている: ${value}`);
    if (value.length >= 12) assert.ok(!text.includes(value), `${path} が行に出ている: ${value}`);
  }

  // 作業役の間に clone の設定の送り先が変われば、人に回し、変わった先には送らない（#438）
  const second = next.run("--no-merge");
  assert.equal(second.status, 1, second.detail);
  assert.match(
    second.stderr,
    /git の設定が、作業役を起動する前から変わっていました（okloom\.dashboardrepository、url\.…\.pushinsteadof）/,
    second.detail,
  );
  assert.match(second.stderr, /行を送れませんでした/, second.detail);
  assert.deepEqual(refs(evil.dir), []);
  assert.equal(git(["cat-file", "blob", `${ref}:runs.jsonl`], to.dir), text);

  // 元の送り先に戻せば、送れなかった分もまとめて送る（clone の url.* は効かない）
  git(["config", KEY, to.url], user);
  const caught = s.cli("dashboard", "send");
  assert.equal(caught.status, 0, caught.detail);
  assert.equal(
    git(["cat-file", "blob", `${ref}:runs.jsonl`], to.dir).split("\n").length,
    2,
    caught.detail,
  );
  assert.deepEqual(refs(evil.dir), []);

  git(["config", KEY, "off"], user);
  const off = s.cli("dashboard", "send");
  assert.equal(off.status, 0, off.detail);
  assert.match(off.stdout, /off なので送りません/);

  // 変わった設定の記録を人が消すまで、次の実行は始まらない。後のテストのために消す
  rmSync(join(user, ".git", "okloom", "clone-changed.json"));
});

test("ベースの設定の dashboard の送り先には、非公開と書いてあれば手元の承認なしで okloom run の終わりに送る。緊急停止の間は送らず、再開した後の実行の終わりにまとめて送る", () => {
  const to = bare("stop-records.git");
  const s = scenario(
    "dashboard-send-stop",
    [issueOf(903, "途中で止める")],
    [
      {
        ...worker("ok"),
        commands: [
          ...(worker("ok").commands ?? []),
          [process.execPath, cliEntry, "stop", "--local"],
        ],
      },
      worker("ok"),
      evaluator(true),
    ],
    { viewer: "alice", permissions: { alice: "write" } },
  );
  // 送り先は、保護された設定に書いて origin のベースに入れる。優先される手元の git の設定は消す
  writeFileSync(
    join(seed, "app", ".okloom", "config.json"),
    JSON.stringify({ ...config, dashboard: { repository: to.url, confirmedPrivate: to.url } }),
  );
  git(["commit", "--quiet", "-am", "dashboard"], seed);
  git(["push", "--quiet", "origin", "main"], seed);
  git(["config", KEY, "off"], user);
  git(["config", "--unset", KEY], user);
  // 前のテストの行があってもなくても同じになるように、先に手で送っておく
  const early = s.cli("dashboard", "send");
  assert.equal(early.status, 0, early.detail);
  const sent = (): string[] =>
    refs(to.dir).flatMap((ref) =>
      git(["cat-file", "blob", `${ref}:runs.jsonl`], to.dir).split("\n"),
    );
  const before = sent();

  // 作業役の間に人が止めた実行：止まって終わり、その行を送らない
  const halted = s.run("--no-merge");
  assert.equal(halted.status, STOP_EXIT_CODE, halted.detail);
  assert.deepEqual(sent(), before, halted.detail);
  assert.match(
    halted.stderr,
    /緊急停止中なので、組織のダッシュボードに行を送りません/,
    halted.detail,
  );
  // 止まっている間に起動した実行：取り込まずに終わり、前の実行の行も送らない
  const refused = s.run("--no-merge");
  assert.equal(refused.status, STOP_EXIT_CODE, refused.detail);
  assert.deepEqual(sent(), before, refused.detail);

  // 再開した後の実行の終わりに、止まった実行の行もまとめて送る
  assert.equal(s.cli("resume", "--local").status, 0);
  const resumed = s.run("--no-merge");
  assert.equal(resumed.status, 0, resumed.detail);
  const added = sent()
    .slice(before.length)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    added.map((row) => [row.status, row.attemptCauses]),
    [
      ["stopped", []],
      ["pr_created", []],
    ],
    resumed.detail,
  );

  // GitHub の合図（権限のある人が付けたラベル okloom:stop）でも送らない。送る行が残っているように、参照を消しておく
  const [ref = ""] = refs(to.dir);
  git(["update-ref", "-d", ref], to.dir);
  const stop = s.cli("stop", "--reason", "GitHub で止める");
  assert.equal(stop.status, 0, stop.detail);
  const byLabel = s.run("--no-merge");
  assert.equal(byLabel.status, STOP_EXIT_CODE, byLabel.detail);
  assert.match(
    byLabel.stderr,
    /緊急停止中なので、組織のダッシュボードに行を送りません.*\/issues\/\d+・止めた人 alice/,
    byLabel.detail,
  );
  assert.deepEqual(refs(to.dir), [], byLabel.detail);

  // 人が手で動かす okloom dashboard send は、止まっていても送る
  const manual = s.cli("dashboard", "send");
  assert.equal(manual.status, 0, manual.detail);
  assert.equal(sent().length, before.length + 2, manual.detail);
});

test("作業役と評価役の中では、送ることも承認することもできない", () => {
  for (const name of ["OKLOOM_RUN_ID", "OKLOOM_EVALUATOR_RUN_ID"]) {
    const s = scenario(`dashboard-inside-${name}`, [], [], {}, "app", { [name]: "r1" });
    const result = s.cli("dashboard", "send", "--approve", "--confirm-private");
    assert.equal(result.status, 1, result.detail);
    assert.match(result.stderr, /作業役と評価役の中では動かせません/);
  }
});
