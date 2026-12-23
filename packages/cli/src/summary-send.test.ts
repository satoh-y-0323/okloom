/** 上の層に送る・読む処理（summary-send.ts）。手元の bare リポジトリだけを使う */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { DashboardDestination } from "./config.ts";
import { sendRows } from "./dashboard-send.ts";
import type { Forge } from "./forge.ts";
import { type RepositorySummary, zeroTotals } from "./summary.ts";
import {
  collectRepositorySummary,
  readSummaries,
  sendSummary,
  type UpperSendInput,
} from "./summary-send.ts";

const root = mkdtempSync(join(tmpdir(), "okloom-summary-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const globalConfig = join(root, "gitconfig");
writeFileSync(globalConfig, "");
const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" };
let made = 0;
const place = (): string => join(root, `d${made++}`);

function git(cwd: string, ...args: string[]): string {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const result = spawnSync("git", [...who, ...args], { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function bare(): { readonly dir: string; readonly url: string } {
  const dir = place();
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", dir);
  return { dir, url: pathToFileURL(dir).href };
}
const to = (url: string): DashboardDestination => ({
  repository: url,
  forge: null,
  confirmedPrivate: url,
});
const month = (start: string, runs: number) => ({
  start,
  totals: { ...zeroTotals(), runs },
  causes: [],
});
const summaryOf = (months: RepositorySummary["months"]): RepositorySummary => ({
  v: 1,
  kind: "repository",
  repository: "github.com/acme/api",
  generatedAt: "2026-12-23T00:00:00.000Z",
  weeks: [],
  months,
  evals: [],
});
const send = (url: string, summary: RepositorySummary, over: Partial<UpperSendInput> = {}) =>
  sendSummary({
    destination: to(url),
    source: summary.repository,
    summary,
    workDir: join(root, "work"),
    env,
    ...over,
  });
const read = (url: string, redirected: "warn" | "refuse" | "allow", warnings: string[] = []) =>
  readSummaries(
    { repository: url, kind: "repository", workDir: join(root, "work"), env, redirected },
    (what, reason) => warnings.push(`${what}: ${reason}`),
  );

test("送り直すと、計算し直した月は置き換え、それより前の月は残す", async () => {
  const { url } = bare();
  await send(url, summaryOf([month("2026-08-01", 7), month("2026-11-01", 1)]));
  await send(url, summaryOf([month("2026-11-01", 2), month("2026-12-01", 3)]));
  const { summaries } = await read(url, "refuse");
  assert.deepEqual(
    summaries.map((s) => s.months.map((m) => [m.start, m.totals.runs])),
    [
      [
        ["2026-08-01", 7],
        ["2026-11-01", 2],
        ["2026-12-01", 3],
      ],
    ],
  );
});

test("参照の名前と中身のリポジトリが合わない集計は、数えずに除く", async () => {
  const { url } = bare();
  await send(url, summaryOf([]), { source: "github.com/acme/other" });
  const warnings: string[] = [];
  const got = await read(url, "refuse", warnings);
  assert.deepEqual([got.summaries.length, got.unreadable], [0, 1]);
  assert.match(warnings.join("\n"), /参照の名前/);
});

test("url.* で送り先や読む先が変わっていたら、人が確かめるまで送らず、上の層の材料にもしない", async () => {
  const [real, evil] = [bare(), bare()];
  await send(real.url, summaryOf([]));
  writeFileSync(globalConfig, `[url "${evil.url}"]\n\tinsteadOf = ${real.url}\n`);
  try {
    await assert.rejects(send(real.url, summaryOf([])), /--approve/);
    assert.equal(git(evil.dir, "for-each-ref"), "");
    await assert.rejects(read(real.url, "refuse"), /--approve/);
    const warnings: string[] = [];
    assert.equal((await read(real.url, "warn", warnings)).summaries.length, 0);
    assert.match(warnings.join("\n"), /実際に読む先/);
    await send(real.url, summaryOf([]), { approve: true });
    assert.notEqual(git(evil.dir, "for-each-ref"), "");
  } finally {
    writeFileSync(globalConfig, "");
  }
});

test("非公開かを確かめられない送り先には送らない。--dry-run は何も置かない", async () => {
  const { dir, url } = bare();
  const unconfirmed = { ...to(url), confirmedPrivate: null };
  await assert.rejects(
    send(url, summaryOf([]), { destination: unconfirmed }),
    /非公開かを確かめられません/,
  );
  await send(url, summaryOf([]), { dryRun: true });
  assert.equal(git(dir, "for-each-ref"), "");
});

test("途中までの履歴しかない clone では、ベースの変更を数えられないものにする", async () => {
  const [origin, team] = [bare(), bare()];
  const seed = place();
  git(root, "clone", "--quiet", origin.url, seed);
  for (const n of [1, 2]) git(seed, "commit", "--quiet", "--allow-empty", "-m", `c${n}`);
  git(seed, "push", "--quiet", "origin", "HEAD:main");
  const [full, shallow] = [place(), place()];
  git(root, "clone", "--quiet", origin.url, full);
  git(root, "clone", "--quiet", "--depth=1", origin.url, shallow);
  const settings = { ...to(team.url), department: null };
  const forge = {
    repositoryUrl: () => "https://github.com/acme/api",
    defaultBranch: () => "main",
    pullRequestsOfCommits: (_: string, commits: readonly string[]) =>
      new Map(commits.map((sha) => [sha, null])),
  } as unknown as Forge;
  const collect = async (repoRoot: string) => {
    const warnings: string[] = [];
    const summary = await collectRepositorySummary(
      { repoRoot, settings, env, forge, base: undefined, now: new Date() },
      (what, reason) => warnings.push(`${what}: ${reason}`),
    );
    const { base, baseMissing } = summary.months.at(-1)?.totals ?? zeroTotals();
    return { changes: base.changes, baseMissing, warnings: warnings.join("\n") };
  };
  assert.equal(
    (await sendRows({ repoRoot: full, projectDir: "", settings, env })).kind,
    "unchanged",
  );
  assert.deepEqual(await collect(full), { changes: 2, baseMissing: 0, warnings: "" });
  const partial = await collect(shallow);
  assert.deepEqual([partial.changes, partial.baseMissing], [0, 1]);
  assert.match(partial.warnings, /--unshallow/);
});
