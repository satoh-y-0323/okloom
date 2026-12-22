/**
 * ビルドした CLI の `okloom run` の終わりと `okloom dashboard send` で、組織のダッシュボードの行を送る（docs/decisions.md
 * 「#349」の 2a）。送り先は手元の bare リポジトリで、本物の GitHub・GitLab・claude には触れない。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  evaluator,
  git,
  issueOf,
  runDirOf,
  scenario,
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

  // 作業役が hook をすり抜けて送り先を変えても、変わった先には送らない
  const second = next.run("--no-merge");
  assert.equal(second.status, 0, second.detail);
  assert.match(second.stderr, /まだ人が承認していません/, second.detail);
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
});

test("作業役と評価役の中では、送ることも承認することもできない", () => {
  for (const name of ["OKLOOM_RUN_ID", "OKLOOM_EVALUATOR_RUN_ID"]) {
    const s = scenario(`dashboard-inside-${name}`, [], [], {}, "app", { [name]: "r1" });
    const result = s.cli("dashboard", "send", "--approve", "--confirm-private");
    assert.equal(result.status, 1, result.detail);
    assert.match(result.stderr, /作業役と評価役の中では動かせません/);
  }
});
