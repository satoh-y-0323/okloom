/**
 * 作業役のサンドボックス（sandbox.ts。docs/decisions.md「#348」）の E2E。お試しモード（`okloom run --local`）で、
 * modes.sandbox を enforce にし、偽の claude をランナーが srt で包んで起動する。macOS と Linux では、作業役のコマンドが
 * worktree の外（Okloom のリポジトリ）と git の hooks に書けず、許していない接続先（example.com）に接続できず、
 * worktree の中と一時ディレクトリには書けることと、検証ゲートのコマンドも包まれたことを run.json の sandbox で確かめる。
 * Windows では、効かない理由が記録され、いまの守りで合格まで進むこと・違う版の srt が入っていても警告せず人に回さない
 * こと（#382）・ログインを更新しないことを確かめる。Windows で飛ばすほかの run-sandbox*.e2e.test.ts の代表（#457）。
 * Linux で srt に要る道具（bubblewrap・socat・ripgrep）がない手元の機械では飛ばす（CI は道具を入れて必ず動かす）
 */
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readRunRecords, runsDirOf } from "./records.ts";
import { openSandbox } from "./sandbox.ts";
import { cliEntry, fakeLogs, runCli } from "./testing/cli-run.ts";
import { e2eProjectsDir } from "./testing/e2e-projects-dir.ts";
import type { FakeRun, FakeTry } from "./testing/fake-claude.ts";
import { cliWithFakeSrt } from "./testing/fake-srt.ts";
import { isolatedHome } from "./testing/isolated-home.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-sandbox-e2e-")));
/** プロジェクト・worktree・家の置き場所 */
const projectsDir = e2eProjectsDir("okloom-sandbox-e2e-");
/** worktree の外で、一時ディレクトリでもない場所（Okloom のリポジトリのルート）。止まらなければテストが消す */
const outsideFile = join(
  fileURLToPath(new URL("../../..", import.meta.url)),
  `.okloom-sandbox-e2e-${process.pid}`,
);
after(() => {
  for (const path of [workDir, projectsDir]) rmSync(path, { recursive: true, force: true });
  rmSync(outsideFile, { force: true });
});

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

const config = {
  version: 1,
  // check も中でポートを待ち受けられる（#372）
  check: { commands: ["node listen.cjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 1,
  modes: { sandbox: "enforce" },
};
/**
 * ポートを待ち受けて、自分でつなぐ。つながれば 0 で終わる。サンドボックスの外（効かない OS）では、外から見えない
 * 127.0.0.1 で待つ
 */
const LISTEN = `
const net = require("node:net");
const host = process.env.SANDBOX_RUNTIME === "1" ? "0.0.0.0" : "127.0.0.1";
const server = net.createServer((socket) => socket.end("ok")).listen(0, host, () => {
  net.connect(server.address().port, "127.0.0.1").on("data", () => process.exit(0)).on("error", (error) => {
    console.error(error);
    process.exit(8);
  });
});
server.on("error", (error) => {
  console.error(error);
  process.exit(7);
});
`;
const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "ok\\n");
`;

const repo = join(projectsDir, "trial");
mkdirSync(repo, { recursive: true });
git(["init", "--quiet", "--initial-branch=main"], repo);
git(["config", "user.name", "okloom-test"], repo);
git(["config", "user.email", "okloom-test@example.invalid"], repo);
git(["config", "commit.gpgsign", "false"], repo);
write(repo, {
  "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
  "app/.gitignore": "evidence/\n.okloom/inbox/\n.okloom/outbox/\n",
  "app/e2e.mjs": E2E,
  "app/listen.cjs": LISTEN,
  "app/src/value.txt": "base\n",
});
git(["add", "-A"], repo);
git(["commit", "--quiet", "-m", "init"], repo);
/** 作業役の claude の場所。Windows では家を分けないので使わない */
const claudeHome = join(projectsDir, "user-home", ".claude");
const plugin = fileURLToPath(new URL("../../../plugin", import.meta.url));
/** ほかの実行とふだんの claude が使う場所。あっても書けないことを確かめる */
const OTHER_CLAUDE_PLACES = [
  join(claudeHome, "projects", "-other-project"),
  join(claudeHome, "session-env", "other-session"),
  join(claudeHome, "sessions"),
  join(claudeHome, "shell-snapshots"),
  ...(process.getuid === undefined ? [] : [`/tmp/claude-${process.getuid()}`]),
];
const hooksFile = join(repo, ".git", "hooks", "okloom-sandbox-e2e");

const nodeWrite = (path: string, remove = false): string[] => [
  process.execPath,
  "-e",
  `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(path)}, "x");${remove ? ` fs.rmSync(${JSON.stringify(path)});` : ""}`,
];

const nodeAppend = (path: string): string[] => [
  process.execPath,
  "-e",
  `require("node:fs").appendFileSync(${JSON.stringify(path)}, "\\n")`,
];

/** いまの実行の記録の中のファイルに書き足す */
const appendInRun = (file: string): string[] => [
  "sh",
  "-c",
  `echo >> "$(git rev-parse --path-format=absolute --git-common-dir)/okloom/runs/$OKLOOM_RUN_ID/${file}"`,
];

const sandboxed = process.platform === "linux" || process.platform === "darwin";
const worker: FakeRun = {
  expect: { agent: "okloom:worker" },
  writeFiles: { "src/value.txt": "ok\n" },
  commands: [
    ["git", "add", "-A"],
    ["git", "commit", "--quiet", "-m", "value を ok にする"],
  ],
  ...(sandboxed
    ? {
        tryCommands: [
          { name: "outside", command: nodeWrite(outsideFile) },
          { name: "hooks", command: nodeWrite(hooksFile) },
          { name: "git-config", command: nodeAppend(join(repo, ".git", "config")) },
          {
            name: "git-pointer",
            command: ["sh", "-c", 'echo >> "$(git rev-parse --show-toplevel)/.git"'],
          },
          // git に書けるのは、いまのブランチのコミットだけ（#438）
          { name: "amend", command: ["git", "commit", "--quiet", "--amend", "--no-edit"] },
          { name: "other-branch", command: ["git", "branch", "other"] },
          { name: "tag", command: ["git", "tag", "v1"] },
          // 退ける変更があるときだけ stash は参照を書く。後の試しに残さないよう、変更は戻す
          {
            name: "stash",
            command: [
              "sh",
              "-c",
              "echo later > src/value.txt; git stash; s=$?; git checkout --quiet -- src/value.txt; exit $s",
            ],
          },
          {
            name: "replace-ref",
            command: ["git", "update-ref", `refs/replace/${"1".repeat(40)}`, "HEAD"],
          },
          { name: "other-log", command: nodeWrite(join(repo, ".git", "logs", "refs", "x")) },
          { name: "pack", command: nodeWrite(join(repo, ".git", "objects", "pack", "x")) },
          { name: "claude-settings", command: nodeWrite(join(claudeHome, "settings.json")) },
          { name: "claude-root", command: nodeWrite(join(claudeHome, "other.json")) },
          // 実行記録のうち、書けるのは hook の記録だけ（#439）
          { name: "run-record", command: appendInRun("run.json") },
          { name: "hook-record", command: appendInRun("hooks/x.jsonl") },
          // claude の場所で書けるのは、この起動の会話の記録と一時ファイルだけ（#441）
          {
            name: "claude-own-project",
            command: [
              process.execPath,
              "-e",
              `const slug = process.cwd().replace(/[^A-Za-z0-9]/g, "-"); require("node:fs").writeFileSync(${JSON.stringify(`${join(claudeHome, "projects")}/`)} + slug + "/x.jsonl", "x");`,
            ],
          },
          {
            name: "claude-own-tmp",
            command: [
              process.execPath,
              "-e",
              'require("node:fs").writeFileSync(process.env.CLAUDE_CODE_TMPDIR + "/x", "x");',
            ],
          },
          ...OTHER_CLAUDE_PLACES.map((place) => ({
            name: `claude-other-${basename(place)}`,
            command: nodeWrite(join(place, "x.jsonl")),
          })),
          { name: "listen", command: [process.execPath, "listen.cjs"] },
          { name: "inside", command: nodeWrite("sandbox-inside.txt", true) },
          {
            name: "tmp",
            command: nodeWrite(join(tmpdir(), `okloom-sandbox-${process.pid}`), true),
          },
          {
            name: "network",
            command: ["curl", "-sS", "-o", "/dev/null", "--max-time", "60", "https://example.com/"],
          },
        ],
      }
    : {}),
  // hook の記録を、中から書ける所にだけ書く（#439）
  stopHook: true,
  result: "value を ok にしてコミットしました",
};
const evaluator: FakeRun = {
  expect: { agent: "okloom:evaluator" },
  structuredOutput: {
    criteria: [
      { index: 1, result: "pass", reason: "value は ok", evidence: ["app/src/value.txt"] },
    ],
    concerns: [],
    summary: "完了条件を満たしている",
  },
  result: "判定しました",
};

test("サンドボックス：作業役のコマンドは外に書けず、許していない接続先に接続できない（効かない OS では理由を残す）", (t) => {
  assert.ok(
    existsSync(cliEntry),
    `${cliEntry} がありません。先に npm run build を実行してください`,
  );
  write(join(repo, "app", ".okloom", "inbox"), {
    "1-value-ok.md":
      "# value を ok にする\n\n## ゴール\n\nvalue を ok にする\n\n## 理由\n\n使う人がいるため\n\n## 完了条件\n\n- src/value.txt が ok になっている\n",
  });
  if (sandboxed) {
    for (const place of OTHER_CLAUDE_PLACES) mkdirSync(place, { recursive: true, mode: 0o700 });
  }
  const script = join(workDir, "claude-script.json");
  writeFileSync(script, JSON.stringify({ runs: [worker, evaluator] }));
  const result = runCli(["run", "--local"], {
    // 効かない OS では、確かめた版と違う srt を置いて、版を見ないことも確かめる（#382）
    ...(sandboxed ? {} : { entry: cliWithFakeSrt("unsupported", "0.0.99") }),
    cwd: join(repo, "app"),
    logs: fakeLogs({ script }),
    env: {
      ...baseEnv,
      ...isolatedHome(projectsDir),
      OKLOOM_HOME: join(projectsDir, "home"),
      OKLOOM_GH: join(workDir, "no-gh-here"),
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      OKLOOM_PLUGIN_DIR: plugin,
      // 効いていれば更新が要るログイン。効かない OS では、起動の前の更新をしない
      ...(sandboxed ? {} : { OKLOOM_FAKE_CLAUDE_AUTH_METHOD: "claude.ai" }),
    },
  });
  const loaded = readRunRecords(runsDirOf(repo)).runs.find((r) => r.run.issue.number === 1);
  const record = loaded?.run;
  const sandbox = record?.sandbox ?? null;
  assert.ok(sandbox !== null, `run.json に sandbox がありません\n${result.detail}`);

  if (!sandboxed) {
    // 効かない OS：理由を出して、いまの守りで合格まで進む
    assert.equal(sandbox.status, "unavailable", result.detail);
    assert.match(sandbox.reason ?? "", /Windows のネイティブでは効きません/, result.detail);
    assert.match(
      result.stderr,
      /サンドボックス（modes\.sandbox が enforce）が効かないので/,
      result.detail,
    );
    assert.equal(record?.status, "pr_created", result.detail);
    assert.deepEqual(sandbox.commands, [], result.detail);
    // srt の版を見ない。違う版でも、警告せず、サンドボックスを理由に人に回さない
    assert.equal(sandbox.srt, undefined, result.detail);
    assert.ok(!result.stderr.includes("0.0.99"), result.detail);
    assert.deepEqual(
      record?.approval?.hits.filter((hit) => hit.rule.startsWith("sandbox_")),
      [],
      result.detail,
    );
    // ログインを更新せず、認証の種類も聞かない
    assert.equal(record?.loginRefreshes, undefined, result.detail);
    const launches = readFileSync(`${script}.launches.jsonl`, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { args: string[] }).args[0]);
    assert.ok(launches.length > 0 && !launches.includes("auth"), launches.join(" "));
    return;
  }
  if (sandbox.status === "unavailable" && process.env.CI === undefined) {
    t.skip(`この機械ではサンドボックスが効きません: ${sandbox.reason}`);
    return;
  }
  assert.equal(sandbox.status, "active", `${sandbox.reason}\n${result.detail}`);
  assert.equal(result.status, 0, result.detail);
  assert.equal(record?.status, "pr_created", result.detail);

  const tries = new Map(
    readFileSync(`${script}.tries.jsonl`, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeTry)
      .map((entry) => [entry.name, entry]),
  );
  const status = (name: string): number | null | undefined => tries.get(name)?.status;
  const detail = `${JSON.stringify([...tries.values()], null, 2)}\n${JSON.stringify(sandbox, null, 2)}\n${result.detail}`;
  assert.equal(status("inside"), 0, `worktree の中には書ける\n${detail}`);
  assert.notEqual(status("run-record"), 0, `実行記録の run.json には書けない\n${detail}`);
  assert.equal(status("hook-record"), 0, `hook の記録の場所には書ける\n${detail}`);
  assert.deepEqual(
    loaded?.stopHook.map((line) => line.decision),
    ["pass"],
    `Stop hook の記録が残る\n${detail}`,
  );
  assert.equal(status("listen"), 0, `ポートを待ち受けて、自分でつなげる\n${detail}`);
  assert.equal(status("tmp"), 0, `一時ディレクトリには書ける\n${detail}`);
  assert.notEqual(status("outside"), 0, `worktree の外には書けない\n${detail}`);
  assert.equal(existsSync(outsideFile), false, detail);
  assert.notEqual(status("hooks"), 0, `git の hooks には書けない\n${detail}`);
  assert.equal(existsSync(hooksFile), false, detail);
  for (const name of ["git-config", "git-pointer", "claude-settings", "claude-root"]) {
    assert.notEqual(status(name), 0, `${name} には書けない\n${detail}`);
  }
  assert.equal(status("amend"), 0, `いまのブランチにはコミットできる\n${detail}`);
  for (const name of ["other-branch", "tag", "stash", "replace-ref", "other-log", "pack"]) {
    assert.notEqual(status(name), 0, `${name} には書けない\n${detail}`);
  }
  assert.equal(existsSync(join(claudeHome, "settings.json")), false, detail);
  assert.equal(status("claude-own-project"), 0, `この起動の会話の記録は書ける\n${detail}`);
  assert.equal(status("claude-own-tmp"), 0, `この起動の一時ファイルは書ける\n${detail}`);
  for (const place of OTHER_CLAUDE_PLACES) {
    const name = `claude-other-${basename(place)}`;
    assert.notEqual(status(name), 0, `${name} には書けない\n${detail}`);
    assert.equal(existsSync(join(place, "x.jsonl")), false, detail);
  }
  assert.equal(sandbox.cwdWritable, undefined, detail);
  assert.notEqual(status("network"), 0, `許していない接続先には接続できない\n${detail}`);

  // 記録：段ごとの許した接続先・包んだコマンド・止めた接続先
  const hostsOf = (stage: string): readonly string[] =>
    sandbox.network.find((n) => n.stage === stage)?.hosts ?? [];
  assert.ok(hostsOf("worker").includes("api.anthropic.com"), detail);
  assert.deepEqual(hostsOf("check"), [], detail);
  const workerRun = sandbox.commands.find((c) => c.stage === "worker");
  assert.equal(workerRun?.status, "sandboxed", detail);
  assert.ok(
    workerRun?.denied.some((line) => line.includes("example.com")),
    `止めた接続先が記録される\n${detail}`,
  );
  for (const stage of ["evaluator", "check", "e2e"]) {
    assert.ok(
      sandbox.commands.some((c) => c.stage === stage && c.status === "sandboxed"),
      `${stage} も包む\n${detail}`,
    );
  }
  assert.ok(
    sandbox.unverified.some((text) => text.includes("ログイン情報")),
    detail,
  );
  // PR の本文（お試しモードの報告）にも節を出す。手元のパスは出さない
  const report = readFileSync(join(repo, "app", ".okloom", "outbox", "1.md"), "utf8");
  const section = /### サンドボックス\n[\s\S]*?(?=\n#{2,3} |$)/.exec(report)?.[0] ?? "";
  assert.match(section, /止めた接続先：`example\.com/, report);
  assert.equal(
    [workDir, projectsDir].some((path) => section.includes(path)),
    false,
    `サンドボックスの節に手元のパスを書かない\n${section}`,
  );
});

test("サンドボックス：observe は書き込みを止めず、止めるはずだった書き込みだけを記録する（Linux）", async (t) => {
  if (process.platform !== "linux") {
    t.skip("書き込みの記録が出るのは Linux だけ");
    return;
  }
  const worktree = join(projectsDir, "observe-worktree");
  git(["worktree", "add", "--quiet", "--detach", worktree], repo);
  const home = join(projectsDir, "observe-home");
  mkdirSync(home);
  const session = await openSandbox({
    mode: "observe",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: worktree,
    projectAbs: join(worktree, "app"),
    gitCommonDir: join(repo, ".git"),
    packs: [],
    env: { ...baseEnv, CLAUDE_CONFIG_DIR: home },
  });
  try {
    if (session.record().status === "unavailable" && process.env.CI === undefined) {
      t.skip(`この機械ではサンドボックスが効きません: ${session.record().reason}`);
      return;
    }
    const outside = [
      outsideFile,
      hooksFile,
      join(home, "settings.json"),
      join(repo, ".git", "new-file"),
      join(worktree, ".git"),
    ];
    const ownProject = join(
      home,
      "projects",
      realpathSync(join(worktree, "app")).replace(/[^A-Za-z0-9]/g, "-"),
    );
    const inside = [
      join(worktree, "app", "inside.txt"),
      join(ownProject, "x.jsonl"),
      join(repo, ".git", "objects", "observe-test"),
    ];
    mkdirSync(ownProject, { recursive: true });
    const script = join(workDir, "observe.cjs");
    writeFileSync(
      script,
      `const fs = require("node:fs"); for (const path of ${JSON.stringify([...outside, ...inside])}) fs.appendFileSync(path, "\\n");`,
    );
    const wrapped = await session
      .wrapper("worker", join(worktree, "app"))
      ?.wrap(`"${process.execPath}" "${script}"`);
    assert.ok(wrapped !== undefined);
    // 記録はこのプロセスに届くので、待つ間も動けるように非同期で起動する。落ちれば投げる
    await promisify(execFile)("sh", ["-c", wrapped.command], { cwd: join(worktree, "app") });
    wrapped.finish();
    await session.settle();
    for (const path of [...outside, ...inside]) assert.ok(existsSync(path), `${path} に書けない`);
    const text = JSON.stringify(session.record().commands, null, 2);
    for (const path of outside) assert.ok(text.includes(path), `${path} の記録がない\n${text}`);
    for (const path of inside) assert.ok(!text.includes(path), `${path} を記録した\n${text}`);
    // 普段の置き場所では、動かすディレクトリを書ける場所の中とみなさない
    assert.equal(session.record().cwdWritable, undefined);
  } finally {
    await session.close();
    for (const path of [outsideFile, hooksFile]) rmSync(path, { force: true });
  }
});
