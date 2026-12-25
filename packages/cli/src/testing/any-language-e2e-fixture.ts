/**
 * スタックパックのない言語の E2E（`any-language*.e2e.test.ts`。docs/decisions.md「#409」）の共通の準備。1 つのプロジェクトで、
 * `okloom init` → `--confirm` → `--commands` → 人が commands を書く → `--commands --run` → `okloom ready`（`flowToReady`）と、
 * 続けて設定の案を直さずに `okloom run --local` まで（`flow`）を、ビルドした CLI で通す。claude は偽のもので、gh は呼べない場所に向ける。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { DraftConfig, ReadinessFile } from "../readiness.ts";
import { readRunRecords, runsDirOf } from "../records.ts";
import type { ManualCommand, StackFile } from "../stack.ts";
import { type CliRun, fakeLogs, runCli } from "./cli-run.ts";
import { expectedDraftModes } from "./enforce-draft.ts";
import type { FakeRun } from "./fake-claude.ts";

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;
const fakeClaude = fileURLToPath(new URL("./fake-claude.ts", import.meta.url));
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-any-language-")));
after(() => rmSync(workDir, { recursive: true, force: true }));
function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** 架空の言語の道具。成果物は CACHEDIR.TAG のある out-zz/ に置き、e2e は部品の results/ に結果を毎回書き、
 * ビルドの出力（追跡しているファイルの隣の zz-wrapper と、zz-native/）を 1 回だけ作る */
export const ZZ = `import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const [verb, part = "."] = process.argv.slice(2);
const built = () => {
  mkdirSync("out-zz", { recursive: true });
  writeFileSync("out-zz/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\\n");
  writeFileSync("out-zz/" + verb, String(process.hrtime.bigint()));
};
const greeting = () => readFileSync(part + "/greeting.zz", "utf8").trim();
if (verb === "fetch") mkdirSync("out-zz/deps", { recursive: true });
else if (!existsSync("out-zz/deps")) throw new Error("fetch を先に動かす");
if (verb !== "fetch") built();
if (verb === "layout" && !readFileSync(part + "/greeting.zz", "utf8").endsWith("\\n")) process.exit(1);
if (verb === "test" && greeting() === "") process.exit(1);
if (verb === "e2e") {
  mkdirSync(part + "/results", { recursive: true });
  writeFileSync(part + "/results/greeting.txt", greeting() + "\\n");
  if (!existsSync(part + "/zz-wrapper")) {
    writeFileSync(part + "/zz-wrapper", "");
    mkdirSync(part + "/zz-native/lib", { recursive: true });
    writeFileSync(part + "/zz-native/lib/a", "");
  }
}
`;

export type ReadyCase = {
  readonly name: string;
  readonly files: Record<string, string>;
  /** 人が stack.json に書く commands */
  readonly commands: readonly ManualCommand[];
  /** 書く前の init --commands の表示に出るはずのもの */
  readonly shows: readonly RegExp[];
  readonly hides: readonly RegExp[];
  readonly projects: readonly string[];
  readonly draft: Pick<DraftConfig, "setup" | "check" | "e2e">;
  readonly protects: readonly string[];
  /** 本物の道具で動かすときの 1 回の起動の上限 */
  readonly timeoutMs?: number;
};

export type AnyLanguageCase = ReadyCase & {
  /** 作業役が直すファイルと中身 */
  readonly change: readonly [string, string];
};

/** init から okloom ready までを通す。設定の案ができて準備完了になるところまでは、場面ごとに違う経路を通る */
export function flowToReady(c: ReadyCase): {
  readonly repo: string;
  readonly script: string;
  readonly okloom: (...args: string[]) => CliRun;
} {
  const repo = join(workDir, c.name);
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  write(repo, c.files);
  const commit = (message: string): string => {
    git(["add", "-A"], repo);
    git(["commit", "--quiet", "-m", message], repo);
    return git(["rev-parse", "HEAD"], repo);
  };
  const base = commit("base");
  const script = join(workDir, `${c.name}-script.json`);
  const okloom = (...args: string[]): CliRun =>
    runCli(args, {
      cwd: repo,
      logs: fakeLogs({ script }),
      env: {
        ...baseEnv,
        OKLOOM_HOME: join(workDir, "home"),
        OKLOOM_GH: join(workDir, "no-gh-here"),
        OKLOOM_CLAUDE: fakeClaude,
        OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      },
      ...(c.timeoutMs === undefined ? {} : { timeout: c.timeoutMs }),
    });

  // 検出：断らず、次にすることを示す
  const init = okloom("init");
  assert.equal(init.status, 0, init.detail);
  assert.match(init.stdout, /自動では調べない（なくても進める/, init.detail);
  assert.match(init.stdout, /次にすること/, init.detail);
  assert.doesNotMatch(init.stdout, /対応していない/, init.detail);
  const confirmed = okloom("init", "--confirm");
  assert.equal(confirmed.status, 0, confirmed.detail);
  const stackPath = join(repo, ".okloom", "stack.json");
  const stack = JSON.parse(readFileSync(stackPath, "utf8")) as StackFile;
  assert.deepEqual(
    stack.projects.map((p) => p.path),
    c.projects,
    confirmed.detail,
  );

  // 書く前：何を書けばよいかを示す
  const plan = okloom("init", "--commands");
  assert.equal(plan.status, 0, plan.detail);
  for (const shown of c.shows) assert.match(plan.stdout, shown, plan.detail);
  for (const hidden of c.hides) assert.doesNotMatch(plan.stdout, hidden, plan.detail);

  // 人が種類を決める。--confirm はやり直さない
  writeFileSync(
    stackPath,
    `${JSON.stringify({ ...stack, projects: stack.projects.map((p) => ({ ...p, commands: c.commands })) }, null, 2)}\n`,
  );
  const ran = okloom("init", "--commands", "--run", "--runs", "2");
  assert.equal(ran.status, 0, ran.detail);
  const report = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  ) as ReadinessFile;
  const project = report.projects[0];
  assert.ok(project !== undefined, ran.detail);
  assert.deepEqual(project.configProblems, [], ran.detail);
  const { setup, check, e2e } = project.config;
  assert.deepEqual({ setup, check, e2e }, c.draft, ran.detail);
  // --timeout を渡していないので、時間の上限は案に書かない（#410）
  assert.equal("commandTimeoutSeconds" in project.config, false, ran.detail);
  // 案に enforce が入るかは環境で決まり、後の okloom run --local のサンドボックスのモードも変わる（#420）。
  // 本物の道具が中で通るかは、道具とその機械のキャッシュによるので決めない
  if (c.timeoutMs === undefined)
    assert.deepEqual(
      project.config.modes,
      expectedDraftModes(project, repo, ran.detail),
      ran.detail,
    );
  for (const path of c.protects)
    assert.ok(project.config.protectedPaths.includes(path), `${path}\n${ran.detail}`);

  // 設定の案をそのまま使い、評価セットを足すと準備完了になる
  write(repo, {
    ".okloom/config.json": `${JSON.stringify(project.config, null, 2)}\n`,
    ".okloom/evals/one/case.json": `${JSON.stringify({
      version: 1,
      title: "あいさつを変える",
      tags: [],
      base,
      expect: "solved",
      checks: [{ kind: "criterion", text: "あいさつが変わっている" }],
    })}\n`,
    ".okloom/evals/one/issue.md":
      "## ゴール\n\nあいさつを変える\n\n## 理由\n\n試すため\n\n## 完了条件\n\n- あいさつが変わっている\n",
  });
  commit("okloom の準備");
  const ready = okloom("ready");
  assert.equal(ready.status, 0, ready.detail);
  return { repo, script, okloom };
}

/** init から okloom ready まで進め、okloom run --local が、直していない設定の案で最後まで動くことを確かめる */
export function flow(c: AnyLanguageCase): void {
  const { repo, script, okloom } = flowToReady(c);
  write(repo, {
    ".okloom/inbox/1-greeting.md":
      "# あいさつを変える\n\n## ゴール\n\nあいさつを変える\n\n## 理由\n\n使う人がいるため\n\n## 完了条件\n\n- あいさつが変わっている\n",
  });
  const [path, content] = c.change;
  const worker: FakeRun = {
    writeFiles: { [path]: content },
    commands: [
      ["git", "add", path],
      ["git", "commit", "--quiet", "-m", "あいさつを変える"],
    ],
    result: "変えました",
    costUsd: 0.1,
  };
  const evaluator: FakeRun = {
    expect: { agent: "okloom:evaluator" },
    structuredOutput: {
      criteria: [{ index: 1, result: "pass", reason: "変わっている", evidence: [path] }],
      concerns: [],
      summary: "完了条件を満たしている",
    },
    result: "判定しました",
    costUsd: 0.1,
  };
  writeFileSync(script, JSON.stringify({ runs: [worker, evaluator] }));
  const run = okloom("run", "--local");
  assert.equal(run.status, 0, run.detail);
  assert.match(run.stdout, /手元の PR を作りました/, run.detail);
  assert.equal(readRunRecords(runsDirOf(repo)).runs[0]?.run.status, "pr_created", run.detail);
}

/** 1 つの run に行を並べた GitHub Actions の定義 */
export const ci = (...run: string[]): string =>
  `on: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n${run.map((l) => `          ${l}`).join("\n")}\n`;
