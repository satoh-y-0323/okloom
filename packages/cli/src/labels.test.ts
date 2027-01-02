/**
 * ラベルの用意（`ensureLabels`）が、足りないものと違うものだけを書くことを、偽の gh・偽の glab の呼び出しの記録で確かめる
 * （docs/decisions.md「#399」）。同時に動く okloom は、一覧を読んだ後にほかの okloom が作ったことにして再現する
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, type TestContext, test } from "node:test";
import {
  LABEL_DEPS,
  LABEL_PREFIX,
  LABEL_STOP,
  type LabelDefinition,
  OKLOOM_LABELS,
  sameLabelLook,
} from "./forge.ts";
import { GitHub, GitHubError } from "./github.ts";
import { GitLab, GitLabError } from "./gitlab.ts";
import type { FakeGhCall, FakeGhState } from "./testing/fake-gh.ts";
import type { FakeGlabLabel, FakeGlabState } from "./testing/fake-glab.ts";

const work = mkdtempSync(join(tmpdir(), "okloom-labels-test-"));
after(() => rmSync(work, { recursive: true, force: true }));
let count = 0;

const HOST = "gitlab.example.test";
const all = (): LabelDefinition[] => OKLOOM_LABELS.map((label) => ({ ...label }));
/** GitLab の API が返す形（色は # 付き） */
const allGitLab = (): FakeGlabLabel[] => all().map((l) => ({ ...l, color: `#${l.color}` }));
const without = <T extends { name: string }>(labels: T[], name: string): T[] =>
  labels.filter((label) => label.name !== name);
const definition = (name: string): LabelDefinition => {
  const found = OKLOOM_LABELS.find((label) => label.name === name);
  assert.ok(found, name);
  return found;
};

/** 用意を 1 回動かし、書き込みの呼び出し・残ったラベル・標準エラー・投げたエラーを返す */
function ensure(t: TestContext, forge: GitHub | GitLab, state: string) {
  let stderr = "";
  const mock = t.mock.method(process.stderr, "write", (text: string) => {
    stderr += text;
    return true;
  });
  let error: unknown;
  try {
    forge.ensureLabels();
  } catch (thrown) {
    error = thrown;
  } finally {
    mock.mock.restore();
  }
  const calls = readFileSync(`${state}.calls.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeGhCall);
  return { stderr, error, calls };
}

function github(t: TestContext, initial: Partial<FakeGhState>) {
  const state = join(work, `gh-${count++}.json`);
  writeFileSync(state, JSON.stringify({ labels: [], issues: [], ...initial }));
  const forge = new GitHub({
    cwd: work,
    env: {
      ...process.env,
      OKLOOM_GH: join(import.meta.dirname, "testing", "fake-gh.ts"),
      OKLOOM_FAKE_GH_STATE: state,
    },
  });
  const result = ensure(t, forge, state);
  return {
    ...result,
    reads: result.calls.filter((call) => call.op === "label list").length,
    /** 書き込みの操作（label create・label edit） */
    writes: result.calls
      .map((call) => call.op)
      .filter((op) => op === "label create" || op === "label edit"),
    labels: (JSON.parse(readFileSync(state, "utf8")) as FakeGhState).labels,
  };
}

function gitlab(t: TestContext, initial: Partial<FakeGlabState>) {
  const state = join(work, `glab-${count++}.json`);
  writeFileSync(state, JSON.stringify({ labels: [], issues: [], ...initial }));
  const forge = new GitLab({
    cwd: work,
    host: HOST,
    project: "group/app",
    env: {
      ...process.env,
      OKLOOM_GLAB: join(import.meta.dirname, "testing", "fake-glab.ts"),
      OKLOOM_FAKE_GLAB_STATE: state,
    },
  });
  const result = ensure(t, forge, state);
  const methods = result.calls.map(({ args }) => args[args.indexOf("--method") + 1] ?? "");
  return {
    ...result,
    reads: methods.filter((method) => method === "GET").length,
    /** 書き込みのメソッド */
    writes: methods.filter((method) => method !== "GET"),
    labels: (JSON.parse(readFileSync(state, "utf8")) as FakeGlabState).labels,
  };
}

test("色の # と大文字・小文字、説明の空と null の違いは、違うとみなさない", () => {
  const label = { name: "x", color: "1d76db", description: "説明" };
  for (const color of ["1d76db", "1D76DB", "#1d76db", "#1D76DB"]) {
    assert.equal(sameLabelLook({ color, description: "説明" }, label), true, color);
  }
  assert.equal(sameLabelLook({ color: "1d76dc", description: "説明" }, label), false);
  assert.equal(sameLabelLook({ color: "1d76db", description: "別の説明" }, label), false);
  assert.equal(sameLabelLook({ color: "1d76db", description: null }, label), false);
  const plain = { ...label, description: "" };
  for (const description of ["", null, undefined]) {
    assert.equal(sameLabelLook({ color: "1d76db", description }, plain), true);
  }
});

test("すべてのラベルは okloom: で始まる（GitLab の一覧は、この語で絞って読む。外れたラベルは一覧に現れず、毎回書くことになる）", () => {
  for (const label of OKLOOM_LABELS) assert.ok(label.name.startsWith(LABEL_PREFIX), label.name);
});

test("GitHub：そろっていれば一覧を 1 回読むだけで、書き込みの gh を起動しない（色の大文字も同じとみなす）", (t) => {
  const labels = all().map((l) => ({ ...l, color: l.color.toUpperCase() }));
  const r = github(t, { labels });
  assert.equal(r.error, undefined);
  assert.equal(r.reads, 1);
  assert.deepEqual(r.writes, []);
  assert.deepEqual(r.labels, labels);
  assert.equal(r.stderr, "");
});

test("GitHub：足りない 1 つだけを作り、色か説明の違うものだけを直し、関係のないラベルには触らない", (t) => {
  const other = { name: "bug", color: "D73A4A", description: "" };
  const missing = github(t, { labels: [other, ...without(all(), LABEL_STOP)] });
  assert.deepEqual(missing.writes, ["label create"]);
  assert.deepEqual(missing.labels, [other, ...without(all(), LABEL_STOP), definition(LABEL_STOP)]);

  for (const change of [{ color: "000000" }, { description: "古い説明" }]) {
    const labels = all().map((l) => (l.name === LABEL_DEPS ? { ...l, ...change } : l));
    const r = github(t, { labels: [other, ...labels] });
    assert.deepEqual(r.writes, ["label edit"]);
    assert.deepEqual(r.labels, [other, ...all()]);
  }
});

test("GitHub：大文字と小文字だけ違う名前は同じラベルとみなし、名前を変えない", (t) => {
  const upper = "Okloom:Stop";
  const renamed = all().map((l) => (l.name === LABEL_STOP ? { ...l, name: upper } : l));
  assert.deepEqual(github(t, { labels: renamed }).writes, []);

  const drifted = renamed.map((l) => (l.name === upper ? { ...l, color: "000000" } : l));
  const r = github(t, { labels: drifted });
  assert.deepEqual(r.writes, ["label edit"]);
  assert.deepEqual(r.labels, renamed);
});

test("GitHub：ラベルが多くても見落とさない（1 ページは 100 件なので、最後のページまで読む）", (t) => {
  const many = Array.from({ length: 1500 }, (_, i) => ({ name: `area-${i}`, color: "ededed" }));
  const r = github(t, { labels: [...many, ...all()] });
  assert.equal(r.reads, Math.ceil((1500 + OKLOOM_LABELS.length) / 100));
  assert.deepEqual(r.writes, []);
});

test("GitHub：一覧を読めなければ、理由を標準エラーに 1 行出して、すべてを書く", (t) => {
  const failOnce = [{ on: "label list", stderr: "HTTP 502:\nBad Gateway", exitCode: 1 }];
  const r = github(t, { labels: without(all(), LABEL_STOP), failOnce });
  assert.equal(r.error, undefined);
  // まず作ろうとし、もうあると断られたものだけを書き直す
  const creates = r.writes.filter((op) => op === "label create");
  assert.equal(creates.length, OKLOOM_LABELS.length);
  assert.equal(r.writes.length - creates.length, OKLOOM_LABELS.length - 1);
  assert.deepEqual(r.labels, [...without(all(), LABEL_STOP), definition(LABEL_STOP)]);
  assert.match(r.stderr, /^ラベルの一覧を読めないので、.*HTTP 502: Bad Gateway\n$/);
});

test("GitHub：書き込みも失敗すれば、最初の 1 つのエラーで止まる", (t) => {
  const stderr = "HTTP 401: Bad credentials";
  const failOnce = ["label list", "label create"].map((on) => ({
    on,
    stderr,
    exitCode: 1,
  }));
  const r = github(t, { failOnce });
  assert.ok(r.error instanceof GitHubError);
  assert.match(r.error.message, /ラベル .* の作成（gh api .*HTTP 401/s);
  assert.equal(r.writes.length, 1);
});

test("GitHub：一覧の後にほかの okloom が同じラベルを作っても、失敗せずにそろう", (t) => {
  const r = github(t, {
    labels: without(all(), LABEL_STOP),
    labelsAfterList: [definition(LABEL_STOP)],
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.writes, ["label create", "label edit"]);
  assert.deepEqual(r.labels, [...without(all(), LABEL_STOP), definition(LABEL_STOP)]);
});

test("GitLab：そろっていれば一覧を 1 回読むだけで、書き込みの glab を起動しない（色の大文字も同じとみなす）", (t) => {
  const labels = allGitLab().map((l) => ({ ...l, color: l.color?.toUpperCase() ?? "" }));
  const r = gitlab(t, { labels });
  assert.equal(r.error, undefined);
  assert.equal(r.reads, 1);
  assert.deepEqual(r.writes, []);
  assert.deepEqual(r.labels, labels);
  assert.equal(r.stderr, "");
});

test("GitLab：足りない 1 つだけを作り、色か説明の違うものだけを直し、関係のないラベルには触らない", (t) => {
  const other = { name: "bug", color: "#D73A4A", description: null };
  const stop = { ...definition(LABEL_STOP), color: `#${definition(LABEL_STOP).color}` };
  const missing = gitlab(t, { labels: [other, ...without(allGitLab(), LABEL_STOP)] });
  assert.deepEqual(missing.writes, ["POST"]);
  assert.deepEqual(missing.labels, [other, ...without(allGitLab(), LABEL_STOP), stop]);

  for (const change of [{ color: "#000000" }, { description: null }]) {
    const labels = allGitLab().map((l) => (l.name === LABEL_DEPS ? { ...l, ...change } : l));
    const r = gitlab(t, { labels: [other, ...labels] });
    assert.deepEqual(r.writes, ["PUT"]);
    assert.deepEqual(r.labels, [other, ...allGitLab()]);
  }
});

test("GitLab：大文字と小文字だけ違う名前は別のラベルなので、触らずに作る", (t) => {
  const upper = { name: "Okloom:Stop", color: "#000000", description: "人のラベル" };
  const r = gitlab(t, { labels: [upper, ...without(allGitLab(), LABEL_STOP)] });
  assert.deepEqual(r.writes, ["POST"]);
  assert.deepEqual(r.labels[0], upper);
});

test("GitLab：一覧が 1 ページに収まらなくても、終わりまで読む", (t) => {
  const many = Array.from({ length: 1100 }, (_, i) => ({
    name: `area-${i}`,
    color: "#ededed",
    description: "okloom: の語を説明に含むので、絞った一覧にも入る",
  }));
  const r = gitlab(t, { labels: [...many, ...allGitLab()] });
  assert.equal(r.reads, 12);
  assert.deepEqual(r.writes, []);
});

test("GitLab：一覧を読めなければ、理由を標準エラーに 1 行出して、すべてを書く。親のグループにあるラベルは触らない", (t) => {
  const groupLabels = [{ name: LABEL_DEPS, color: "#000000", description: "グループのもの" }];
  const r = gitlab(t, {
    labels: without(without(allGitLab(), LABEL_STOP), LABEL_DEPS),
    groupLabels,
    failOnce: [{ on: "GET labels", status: 502, message: "502 Bad Gateway" }],
  });
  assert.equal(r.error, undefined);
  const others = OKLOOM_LABELS.length - 1;
  assert.equal(r.writes.filter((method) => method === "POST").length, others + 1);
  assert.equal(r.writes.filter((method) => method === "PUT").length, others);
  // 足りないものは作り、親のグループにあるものはプロジェクトに作らない
  assert.ok(r.labels.some((label) => label.name === LABEL_STOP));
  assert.equal(
    r.labels.some((label) => label.name === LABEL_DEPS),
    false,
  );
  assert.equal(r.labels.length, others);
  assert.match(r.stderr, /^ラベルの一覧を読めないので、.*HTTP 502.*\n$/);
});

test("GitLab：一覧の後にほかの okloom が同じラベルを作っても、失敗せずに色と説明をそろえる", (t) => {
  const r = gitlab(t, {
    labels: without(allGitLab(), LABEL_STOP),
    labelsAfterList: [{ name: LABEL_STOP, color: "#000000", description: null }],
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.writes, ["POST", "PUT"]);
  assert.equal(r.labels.at(-1)?.color, `#${definition(LABEL_STOP).color}`);
});

test("GitLab：親のグループにあるラベルは、色と説明が違っても触らない", (t) => {
  const groupLabels = [{ name: LABEL_STOP, color: "#000000", description: "グループのもの" }];
  const labels = without(allGitLab(), LABEL_STOP);
  const listed = gitlab(t, { labels, groupLabels });
  assert.equal(listed.error, undefined);
  assert.deepEqual(listed.writes, []);
  assert.deepEqual(listed.labels, labels);
});

test("GitLab：もうあるラベルの更新が 404 のほかで失敗したら、エラーのまま出す", (t) => {
  const r = gitlab(t, {
    labels: without(allGitLab(), LABEL_STOP),
    labelsAfterList: [{ name: LABEL_STOP, color: "#000000" }],
    failOnce: [
      {
        on: `PUT labels/${encodeURIComponent(LABEL_STOP)}`,
        status: 403,
        message: "403 Forbidden",
      },
    ],
  });
  assert.ok(r.error instanceof GitLabError);
  assert.match(r.error.message, /PUT .*HTTP 403/s);
});
