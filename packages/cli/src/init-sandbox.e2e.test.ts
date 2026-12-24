/**
 * ビルドした CLI の `okloom init --commands --run` が、本物の srt の observe で setup・check・E2E を動かし、check が
 * つなごうとした接続先を設定の案の sandbox.allow に出すことを確かめる（docs/decisions.md「#374」）。接続先は、存在しない
 * ことが決まっている名前（.invalid。RFC 2606）で、外のサーバーにはつながらない。
 * 続けて設定の案を enforce で動かし、全部通れば案に modes.sandbox: enforce が入り、家のディレクトリに書けずに落ちれば
 * 入らずに書けなかった場所が示されることも確かめる（「#420」）。macOS の中では Python の ProcessPoolExecutor を作れず、
 * 原因が示されて案に入らないこと、Linux では案に入ることも、本物の python3 で確かめる（「#426」）。
 * Windows では、効かない理由を示して外で動かすことを確かめる。srt か道具がない手元の機械では飛ばす（CI では飛ばさない）
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import type { ReadinessFile } from "./readiness.ts";
import { runCli } from "./testing/cli-run.ts";
import { e2eProjectsDir } from "./testing/e2e-projects-dir.ts";
import { missingPython3, POOL_PY } from "./testing/process-pool.ts";

// 一時ディレクトリは中から書けるので、その下のプロジェクトでは確かめたことにならない
const workDir = e2eProjectsDir("okloom-init-sandbox-e2e-");
after(() => rmSync(workDir, { recursive: true, force: true }));

const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;
// 家のディレクトリに書くコマンドを、利用者の家に書かずに試す
const home = join(workDir, "home");
mkdirSync(home);
const env = {
  ...baseEnv,
  HOME: home,
  OKLOOM_HOME: join(home, ".okloom"),
  npm_config_offline: "true",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
};
const HOST = "okloom-374.invalid";

function git(args: readonly string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
}

test("本物の srt の observe で、check がつなごうとした接続先を根拠付きの案にする（効かない OS では理由を示す）", (t) => {
  const repo = join(workDir, "repo");
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "app",
      private: true,
      scripts: { lint: "node net.cjs", e2e: "node e2e.cjs" },
    }),
    "package-lock.json": JSON.stringify({
      name: "app",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "app" } },
    }),
    "net.cjs": `require("node:child_process").spawnSync("curl", ["-sS", "--max-time", "60", "http://${HOST}/"]);\n`,
    "e2e.cjs":
      'const fs = require("node:fs");\nfs.mkdirSync("reports", { recursive: true });\nfs.writeFileSync("reports/result.txt", "ok");\n',
    ".gitignore": "node_modules/\nreports/\n",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  git(["init", "--quiet"], repo);
  const commit = (): void => {
    git(["add", "-A"], repo);
    git(
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "x"],
      repo,
    );
  };
  commit();
  const init = (args: readonly string[]) => {
    const result = runCli(["init", ...args], { cwd: repo, env });
    assert.equal(result.status, 0, result.detail);
    return result;
  };
  init([]);
  init(["--confirm"]);
  const run = init(["--commands", "--run", "--runs", "1"]);
  assert.match(run.stdout, /サンドボックスの sandbox-runtime（/, run.detail);
  const project = (
    JSON.parse(readFileSync(join(repo, ".okloom", "readiness.json"), "utf8")) as ReadinessFile
  ).projects[0];
  assert.equal(project?.criteria.checkPasses, true, run.detail);
  assert.equal(project.criteria.e2ePasses, true, run.detail);

  if (process.platform === "win32") {
    assert.match(run.stdout, /サンドボックスが効かないので.*Windows のネイティブ/, run.detail);
    assert.equal(project.sandbox, undefined, run.detail);
    assert.equal(project.sandboxEnforce?.status, "unverified", run.detail);
    assert.equal(project.config.modes, undefined, run.detail);
    return;
  }
  if (project.sandbox === undefined && process.env.CI === undefined) {
    t.skip("この機械ではサンドボックスが効きません");
    return;
  }
  assert.deepEqual(
    project.sandbox?.added,
    [{ host: HOST, seen: [{ stage: "check", command: "npm run lint" }] }],
    run.detail,
  );
  assert.deepEqual(project.config.sandbox, { allow: [HOST] }, run.detail);
  assert.ok(
    project.commands.every((c) => c.sandboxOutcome === "pass"),
    run.detail,
  );
  assert.equal(project.sandboxEnforce?.status, "passed", run.detail);
  assert.deepEqual(
    project.sandboxEnforce.commands.map((c) => [c.stage, c.outcome]),
    [
      ["base-setup", "pass"],
      ["setup", "pass"],
      ["check", "pass"],
      ["e2e", "pass"],
    ],
    run.detail,
  );
  assert.equal(project.sandboxEnforce.platform, process.platform);
  assert.match(project.sandboxEnforce.srt ?? "", /^\d/);
  assert.deepEqual(project.config.modes, { sandbox: "enforce" }, run.detail);

  // 家のディレクトリに書くコマンドは、外では通り、enforce では落ちる
  writeFileSync(
    join(repo, "net.cjs"),
    [
      'const fs = require("node:fs"); const path = require("node:path");',
      'const dir = path.join(require("node:os").homedir(), ".tool-420");',
      "fs.mkdirSync(dir, { recursive: true });",
      'fs.writeFileSync(path.join(dir, "cache"), "x");',
      "",
    ].join("\n"),
  );
  // 書けなくても続けて通るコマンドは、書き込みを止めた場所だけを示す
  writeFileSync(
    join(repo, "e2e.cjs"),
    `${files["e2e.cjs"]}try { fs.writeFileSync(require("node:path").join(require("node:os").homedir(), ".tool-421"), "x"); } catch {}\n`,
  );
  commit();
  const blocked = init(["--commands", "--run", "--runs", "1"]);
  const after = (
    JSON.parse(readFileSync(join(repo, ".okloom", "readiness.json"), "utf8")) as ReadinessFile
  ).projects[0];
  assert.equal(after?.criteria.checkPasses, true, blocked.detail);
  assert.equal(after.sandboxEnforce?.status, "failed", blocked.detail);
  assert.equal(after.config.modes, undefined, blocked.detail);
  const failed = after.sandboxEnforce.commands.filter((c) => c.outcome !== "pass");
  assert.deepEqual(
    failed.map((c) => c.command),
    ["npm run lint"],
    blocked.detail,
  );
  // macOS は OS のログに残らないことがある
  if (process.platform === "linux") {
    const e2e = after.sandboxEnforce.commands.find((c) => c.stage === "e2e");
    assert.deepEqual(e2e?.blockedPlaces, ["~/.tool-421"], blocked.detail);
  }
  assert.match(failed[0]?.note ?? "", /~\/\.tool-420.*sandbox\.cacheEnv/, blocked.detail);

  // Python の ProcessPoolExecutor は、macOS の中でだけ落ちる
  if (missingPython3() !== false) return;
  writeFileSync(join(repo, "pool.py"), POOL_PY);
  writeFileSync(
    join(repo, "net.cjs"),
    'process.exit(require("node:child_process").spawnSync("python3", ["pool.py"], { stdio: "inherit" }).status ?? 1);\n',
  );
  writeFileSync(join(repo, "e2e.cjs"), files["e2e.cjs"] ?? "");
  commit();
  const pool = init(["--commands", "--run", "--runs", "1"]);
  const pooled = (
    JSON.parse(readFileSync(join(repo, ".okloom", "readiness.json"), "utf8")) as ReadinessFile
  ).projects[0];
  const mac = process.platform === "darwin";
  assert.equal(pooled?.criteria.checkPasses, true, pool.detail);
  assert.equal(pooled.sandboxEnforce?.status, mac ? "failed" : "passed", pool.detail);
  assert.deepEqual(pooled.config.modes, mac ? undefined : { sandbox: "enforce" }, pool.detail);
  const lint = pooled.sandboxEnforce.commands.find((c) => c.command === "npm run lint");
  if (mac) assert.match(lint?.note ?? "", /ProcessPoolExecutor.*sandbox\.outside/, pool.detail);
  else assert.equal(lint?.note, null, pool.detail);
});
