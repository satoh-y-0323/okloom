/**
 * ビルドした CLI の `okloom init --baseline`（計画・`--run` で記録）と `okloom baseline`（照らし合わせ）を、
 * CLI と Web の 2 つのプロジェクトを持つ git のリポジトリにかける（docs/decisions.md「M3 #92」）。
 * 記録を check のコマンドに入れた設定で検証ゲート（runGate）を動かし、同じコードでは通り、振る舞いを変えると
 * ① で落ち、記録を書き換えると保護されたパスで落ちることも確かめる。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import type { BaselineFile } from "./baseline.ts";
import { runGate } from "./gate.ts";
import type { ReadinessFile } from "./readiness.ts";
import { cliEntry as entry, runCli } from "./testing/cli-run.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-baseline-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を渡さない
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

// 検証ゲートのコマンドから `okloom` で呼べるよう、ビルドした CLI を呼ぶ小さなスクリプトを PATH の先頭に置く
const binDir = join(workDir, "bin");
mkdirSync(binDir);
writeFileSync(join(binDir, "okloom.cmd"), `@"${process.execPath}" "${entry}" %*\r\n`);
writeFileSync(join(binDir, "okloom"), `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
chmodSync(join(binDir, "okloom"), 0o755);
const pathKey = Object.keys(baseEnv).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
const env = { ...baseEnv, [pathKey]: `${binDir}${delimiter}${baseEnv[pathKey] ?? ""}` };

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function okloom(args: readonly string[], cwd: string) {
  const result = runCli(args, { cwd, env });
  return { ...result, code: result.status };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const CLI = `import { mkdirSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--help") {
  console.log("usage: tool [-s {upper,lower}] [-o OUTPUT] text\\n\\noptions:\\n  -s, --style {upper,lower}\\n  -o, --output OUTPUT");
  process.exit(0);
}
if (args.length === 0) {
  console.error("tool: text が要る");
  process.exit(2);
}
if (args[0] === "random") {
  console.log(Math.random());
  process.exit(0);
}
const style = args.includes("--style") ? args[args.indexOf("--style") + 1] : "upper";
const text = style === "upper" ? args[0].toUpperCase() : args[0].toLowerCase();
console.log(\`\${text} (at \${new Date().toISOString()})\`);
if (args.includes("--output")) {
  mkdirSync("out", { recursive: true });
  writeFileSync(\`out/\${args[args.indexOf("--output") + 1]}.txt\`, \`\${text}\\n\`);
}
`;

const SERVER = `import { createServer } from "node:http";
const notes = [];
createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(\`<h1>Notes</h1><p>\${notes.join(",")}</p><form method="post" action="/notes"><input name="text"></form>\`);
  } else if (req.method === "GET" && req.url === "/api/notes") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(notes));
  } else if (req.method === "POST" && req.url === "/notes") {
    let body = "";
    for await (const chunk of req) body += chunk;
    notes.push(new URLSearchParams(body).get("text"));
    res.writeHead(303, { location: "/" });
    res.end();
  } else {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not Found");
  }
}).listen(Number(process.env.PORT ?? 3000));
`;

const E2E = `import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("e2e-results", { recursive: true });
writeFileSync("e2e-results/result.txt", "ok\\n");
`;

function makeRepo(): string {
  const repo = join(workDir, "repo");
  mkdirSync(repo);
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  git(["config", "commit.gpgsign", "false"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  write(repo, {
    "cli/package.json": `${JSON.stringify({ name: "tool", type: "module", bin: { tool: "cli.mjs" } }, null, 2)}\n`,
    "cli/cli.mjs": CLI,
    "cli/e2e.mjs": E2E,
    "cli/.gitignore": "e2e-results/\n",
    "cli/README.md": "# tool\n\n```sh\nnpx tool Hello\n```\n",
    "web/package.json": `${JSON.stringify({ name: "notes", type: "module", scripts: { start: "node server.mjs" } }, null, 2)}\n`,
    "web/server.mjs": SERVER,
    "web/README.md":
      "# notes\n\n`npm start` で http://localhost:3000 に開く。`GET /api/notes` は JSON を返す。\n",
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "初期"], repo);
  return repo;
}

function readBaseline(repo: string, project: string): BaselineFile {
  return JSON.parse(readFileSync(join(repo, project, ".okloom", "baseline.json"), "utf8"));
}

test("okloom init --baseline：計画を示し、--run で記録し、okloom baseline と検証ゲートで照らし合わせる", {
  timeout: 5 * 60_000,
}, async () => {
  const repo = makeRepo();
  assert.equal(okloom(["init", "--root", repo], workDir).code, 0);

  // 準備の状況の報告がなければ断る
  const before = okloom(["init", "--root", repo, "--baseline"], workDir);
  assert.equal(before.code, 1, before.detail);
  assert.match(before.stderr, /\.okloom\/stack\.json がまだ確定していません/, before.detail);
  assert.equal(okloom(["init", "--root", repo, "--confirm"], workDir).code, 0);
  const noReport = okloom(["init", "--root", repo, "--baseline"], workDir);
  assert.equal(noReport.code, 1, noReport.detail);
  assert.match(noReport.stderr, /okloom init --commands --run/, noReport.detail);
  const commands = okloom(["init", "--root", repo, "--commands", "--run", "--runs", "1"], workDir);
  assert.equal(commands.code, 0, commands.detail);

  // 計画だけでは何も動かさず、何も書かない
  const plan = okloom(["init", "--root", repo, "--baseline"], workDir);
  assert.equal(plan.code, 0, plan.detail);
  assert.match(plan.stdout, /プロジェクト cli\n {2}対象 CLI: node cli\.mjs <引数>/, plan.detail);
  assert.match(plan.stdout, /入力 readme-1: Hello\n {9}理由: README の使い方の例/, plan.detail);
  assert.match(plan.stdout, /根拠: cli\/README\.md: 4 行目: npx tool Hello/, plan.detail);
  assert.match(
    plan.stdout,
    /プロジェクト web\n {2}対象 Web: npm start（PORT に空いているポートを渡す）/,
    plan.detail,
  );
  assert.match(plan.stdout, /入力 get-api-notes: GET \/api\/notes/, plan.detail);
  assert.match(plan.stdout, /まだ何も動かしていません/, plan.detail);
  assert.equal(existsSync(join(repo, "cli", ".okloom")), false);

  // 記録する
  // 利用者がプロジェクトのディレクトリを別の場所へのリンクにしていても、その先に書く（#439）
  const elsewhere = join(workDir, "cli-elsewhere");
  renameSync(join(repo, "cli"), elsewhere);
  symlinkSync(elsewhere, join(repo, "cli"), "junction");
  const run = okloom(["init", "--root", repo, "--baseline", "--run", "--runs", "2"], workDir);
  rmSync(join(repo, "cli"), { recursive: true });
  renameSync(elsewhere, join(repo, "cli"));
  assert.equal(run.code, 0, run.detail);
  assert.match(run.stdout, /worktree は消しました/, run.detail);
  const cli = readBaseline(repo, "cli");
  assert.deepEqual(cli.target, {
    kind: "cli",
    command: "node cli.mjs",
    evidence: [{ file: "cli/package.json", detail: "bin.tool: cli.mjs" }],
  });
  assert.deepEqual(
    cli.cases.map((c) => [c.id, c.source]),
    [
      ["readme-1", "readme"],
      ["help", "generic"],
      ["no-args", "generic"],
      ["style-upper", "help"],
      ["style-lower", "help"],
      ["output-file", "help"],
    ],
  );
  const output = cli.cases.find((c) => c.id === "output-file")?.expected;
  assert.deepEqual(output, {
    kind: "cli",
    exitCode: 0,
    timedOut: false,
    stdout: "HELLO (at <datetime>)\n",
    stderr: "",
    files: { "out/okloom-baseline-output.txt": { text: "HELLO\n" } },
  });
  const web = readBaseline(repo, "web");
  assert.deepEqual(
    web.cases.map((c) => c.id),
    ["get-root", "get-api-notes", "not-found", "form-notes"],
  );
  // 手元の作業ツリーには、.okloom の下のファイルのほかに何も増えず、worktree も残らない
  assert.deepEqual(
    git(["status", "--porcelain", "--untracked-files=all"], repo).split("\n").sort(),
    [
      "?? .okloom/readiness.json",
      "?? .okloom/stack.json",
      "?? cli/.okloom/baseline.json",
      "?? web/.okloom/baseline.json",
    ],
  );
  assert.equal(
    git(["worktree", "list", "--porcelain"], repo)
      .split("\n")
      .filter((l) => l.startsWith("worktree ")).length,
    1,
  );
  const report: ReadinessFile = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  );
  for (const project of report.projects) {
    assert.ok(project.config.check.commands.includes("okloom baseline"), project.path);
  }

  // 照らし合わせる：同じコードでは通る
  for (const project of ["cli", "web"]) {
    const same = okloom(["baseline", "--project", join(repo, project)], workDir);
    assert.equal(same.code, 0, same.detail);
    assert.match(same.stdout, /すべて記録（\.okloom\/baseline\.json）と同じです/, same.detail);
  }
  assert.equal(existsSync(join(repo, "cli", "out")), false);

  // 振る舞いを変えると落ち、違いを示す
  writeFileSync(join(repo, "web", "server.mjs"), SERVER.replace("<h1>Notes</h1>", "<h1>Memo</h1>"));
  const changed = okloom(["baseline", "--project", join(repo, "web"), "--json"], workDir);
  assert.equal(changed.code, 1, changed.detail);
  const result = JSON.parse(changed.stdout);
  assert.deepEqual(
    result.cases.filter((c: { ok: boolean }) => !c.ok).map((c: { id: string }) => c.id),
    ["get-root", "form-notes"],
  );
  assert.match(
    result.cases[0].diffs[0],
    /1 番目の応答の本文: 1 行目から違う\n {2}- <h1>Notes<\/h1>/,
  );
  writeFileSync(join(repo, "web", "server.mjs"), SERVER);

  // 利用者が足した入力と正規化の規則は、記録し直しても残す。結果が変わる入力は外す
  const edited: BaselineFile = {
    ...cli,
    normalize: [{ pattern: "Hello", flags: "i", replacement: "<greeting>" }],
    cases: [
      ...cli.cases,
      {
        id: "random",
        source: "manual",
        reason: "乱数を出す入力",
        evidence: [],
        input: { kind: "cli", args: ["random"] },
        expected: null,
      },
    ],
  };
  writeFileSync(
    join(repo, "cli", ".okloom", "baseline.json"),
    `${JSON.stringify(edited, null, 2)}\n`,
  );
  // 前の版で書いた報告の文も、書き直すときに直す（#447）
  const reportFile = join(repo, ".okloom", "readiness.json");
  const old: ReadinessFile = JSON.parse(readFileSync(reportFile, "utf8"));
  const local = join(homedir(), "work", "app.log");
  const noted = {
    ...old,
    projects: old.projects.map((p) => ({ ...p, notes: [...p.notes, `ログ: ${local}`] })),
  };
  writeFileSync(reportFile, `${JSON.stringify(noted, null, 2)}\n`);
  const again = okloom(["init", "--root", repo, "--baseline", "--run", "--runs", "2"], workDir);
  assert.equal(again.code, 0, again.detail);
  const rewritten: ReadinessFile = JSON.parse(readFileSync(reportFile, "utf8"));
  for (const project of rewritten.projects) {
    assert.match(project.notes.at(-1) ?? "", /^ログ: ~[\\/]work[\\/]app\.log$/);
  }
  const rerecorded = readBaseline(repo, "cli");
  assert.deepEqual(rerecorded.normalize, edited.normalize);
  assert.deepEqual(
    rerecorded.excluded.map((e) => [e.case.id, e.case.source]),
    [["random", "manual"]],
  );
  assert.match(rerecorded.excluded[0]?.reason ?? "", /2 回動かして結果が 2 通りある/);
  assert.equal(rerecorded.cases.find((c) => c.id === "readme-1")?.expected?.kind, "cli");
  const readme = rerecorded.cases.find((c) => c.id === "readme-1")?.expected;
  assert.equal(readme?.kind === "cli" ? readme.stdout : "", "<greeting> (at <datetime>)\n");

  // 検証ゲート：check に okloom baseline を入れた設定で、同じコードは通り、振る舞いを変えると ① で落ちる
  write(repo, {
    "cli/.okloom/config.json": `${JSON.stringify(
      {
        version: 1,
        setup: [],
        check: { commands: ["okloom baseline"] },
        e2e: { commands: ["node e2e.mjs"], evidence: ["e2e-results/"] },
        protectedPaths: [],
        issueLabels: ["okloom"],
      },
      null,
      2,
    )}\n`,
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "記録と設定"], repo);
  const base = git(["rev-parse", "HEAD"], repo);

  // 記録をコミットした後の --commands --run は、okloom baseline も check として動かし、報告に残す。
  // --baseline --run が案の check に足したものを報告でも動かしていないと、okloom ready が通らない（M3 #96）
  const rerun = okloom(["init", "--root", repo, "--commands", "--run", "--runs", "1"], workDir);
  assert.equal(rerun.code, 0, rerun.detail);
  const rerunReport: ReadinessFile = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  );
  for (const project of rerunReport.projects) {
    const ran = project.commands.filter((c) => c.command === "okloom baseline");
    assert.deepEqual(
      ran.map((c) => [c.stage, c.verdict]),
      [["check", "pass"]],
      `${project.path}: ${ran.flatMap((c) => c.attempts.map((a) => a.outputTail)).join("\n")}`,
    );
    assert.equal(
      project.config.check.commands.filter((c) => c === "okloom baseline").length,
      1,
      project.path,
    );
  }
  const ready = okloom(["ready", "--root", repo], workDir);
  assert.match(ready.stdout, /プロジェクト cli: [^\n]*\n {2}○ チェックが通る/, ready.detail);
  assert.match(ready.stdout, /okloom baseline: 通る（1 回）/, ready.detail);
  git(["checkout", "--", ".okloom/readiness.json"], repo);

  let attempt = 0;
  const gate = () =>
    runGate({
      sandbox: null,
      worktreeDir: repo,
      baseRef: base,
      projectDir: "cli",
      outDir: join(workDir, "gate", String(++attempt)),
      env,
    });
  const pass = await gate();
  assert.ok(pass.ok, pass.ok ? "" : pass.failure.reason);

  writeFileSync(
    join(repo, "cli", "cli.mjs"),
    CLI.replace("toLowerCase()", "toLowerCase().trim() + '.'"),
  );
  git(["commit", "--quiet", "-am", "lower の後ろに . を付ける"], repo);
  const fail = await gate();
  assert.equal(fail.ok, false);
  assert.equal(fail.failure?.stage, "check");
  assert.equal(fail.failure?.command, "okloom baseline");
  assert.match(fail.failure?.outputTail ?? "", /違う {2}style-lower/);

  // 作業役が記録を書き直して通そうとしても、保護されたパス（.okloom/）で落ちる
  const tampered = readBaseline(repo, "cli");
  writeFileSync(
    join(repo, "cli", ".okloom", "baseline.json"),
    `${JSON.stringify({ ...tampered, cases: tampered.cases.filter((c) => c.id !== "style-lower") }, null, 2)}\n`,
  );
  git(["commit", "--quiet", "-am", "記録を書き換える"], repo);
  const protectedFail = await gate();
  assert.equal(protectedFail.ok, false);
  assert.equal(protectedFail.failure?.stage, "protected");
  assert.deepEqual(protectedFail.failure?.paths, [".okloom/baseline.json"]);
});
