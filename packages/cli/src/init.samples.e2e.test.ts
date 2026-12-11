/**
 * ビルドした CLI の `okloom init`・`--confirm`・`--commands --run` を、本物のサンプルアプリ（examples/web-ts・
 * examples/cli-py）を写した git のリポジトリにかけ、一時的な worktree で本物の setup・check・E2E を動かした結果の
 * 設定の案が、手で書いた `.okloom/config.json` の setup・check・e2e（証拠を含む）・protectedPaths と同じになる
 * ことを確かめる。続けて `--baseline --run` で現在の動作を記録し、`okloom baseline` が同じコードでは通り、
 * 振る舞いを変えると落ちることを確かめる（M3 #92）。
 *
 * 依存のインストールと本物の check・E2E を動かすので時間がかかり、Playwright の Chromium や uv・Python が要る。
 * そのため環境変数 OKLOOM_INIT_SAMPLES にサンプルの名前（カンマ区切り）があるときだけ動かす。CI ではサンプルの
 * ジョブ（ci.yml）で動かす。
 *
 *   OKLOOM_INIT_SAMPLES=web-ts,cli-py node --test packages/cli/src/init.samples.e2e.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { BaselineFile } from "./baseline.ts";
import type { ReadinessFile } from "./readiness.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const entry = join(repoRoot, "packages", "cli", "dist", "okloom.js");
const selected = (process.env.OKLOOM_INIT_SAMPLES ?? "").split(",").map((name) => name.trim());
const workDir = mkdtempSync(join(tmpdir(), "okloom-init-samples-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、サンプルのコマンド（node --test を含む）に渡さない
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;
// web-ts の E2E のサーバーのポート。CI で同時に動く gate.samples.e2e.test.ts（既定の 3100）とぶつけない
const env = { ...baseEnv, PORT: "3171" };

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function okloom(args: readonly string[], cwd: string) {
  const result = spawnSync(process.execPath, [entry, "init", ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** 記録する入力（README の例・--help の選択肢・E2E の経路・フォームなど。docs/decisions.md「M3 #92」） */
const SAMPLE_CASES: Readonly<Record<string, readonly string[]>> = {
  "web-ts": ["get-root", "get-api-tasks", "not-found", "form-tasks"],
  "cli-py": [
    "readme-1",
    "help",
    "no-args",
    "agg-sum",
    "agg-count",
    "agg-mean",
    "format-csv",
    "format-json",
    "output-file",
  ],
};

/** 振る舞いを変える書き換え（ファイル・前・後） */
const SAMPLE_CHANGES: Readonly<Record<string, readonly [string, string, string]>> = {
  "web-ts": ["src/views.ts", "<h1>タスク一覧</h1>", "<h1>タスク</h1>"],
  "cli-py": [
    "src/csvsum/cli.py",
    "writer.writerow([group_by, agg])",
    "writer.writerow([group_by.upper(), agg])",
  ],
};

for (const name of ["web-ts", "cli-py"]) {
  test(`examples/${name}：本物のコマンドを動かした設定の案が、手で書いた設定と同じになる`, {
    skip: selected.includes(name) ? false : "OKLOOM_INIT_SAMPLES にない",
    timeout: 20 * 60_000,
  }, () => {
    const repo = join(workDir, name);
    mkdirSync(repo);
    git(["init", "--quiet"], repo);
    git(["config", "user.name", "okloom-test"], repo);
    git(["config", "user.email", "okloom-test@example.invalid"], repo);
    git(["config", "commit.gpgsign", "false"], repo);
    // ルートの .gitattributes（改行は LF）を写さないので、worktree に取り出すときに改行を変えさせない
    git(["config", "core.autocrlf", "false"], repo);
    const prefix = `examples/${name}/`;
    for (const file of git(["ls-files", prefix], repoRoot).split("\n")) {
      const target = join(repo, file.slice(prefix.length));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(repoRoot, file)));
    }
    git(["add", "-A"], repo);
    git(["commit", "--quiet", "-m", "初期"], repo);

    assert.equal(okloom(["--root", repo], workDir).code, 0);
    const confirmed = okloom(["--root", repo, "--confirm"], workDir);
    assert.equal(confirmed.code, 0, confirmed.stderr);
    const run = okloom(["--root", repo, "--commands", "--run", "--runs", "2"], workDir);
    assert.equal(run.code, 0, `${run.stdout}\n${run.stderr}`);

    const report: ReadinessFile = JSON.parse(
      readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
    );
    const [project] = report.projects;
    assert.ok(project !== undefined);
    assert.deepEqual(
      project.commands.filter((c) => c.verdict !== "pass").map((c) => [c.command, c.verdict]),
      [],
      project.commands
        .filter((c) => c.verdict !== "pass")
        .map((c) => `${c.command}:\n${c.attempts.map((a) => a.outputTail).join("\n---\n")}`)
        .join("\n"),
    );
    assert.deepEqual(project.configProblems, []);
    assert.deepEqual(project.criteria, {
      checkPasses: true,
      e2ePasses: true,
      // 写したリポジトリには、事例のベースのコミット（このリポジトリの履歴）がない
      evalSet: false,
    });
    const evalGap = project.gaps.find((g) => g.kind.startsWith("eval-set-"));
    assert.equal(evalGap?.kind, "eval-set-invalid");
    assert.match(evalGap?.message ?? "", /base: コミット [0-9a-f]{40} がリポジトリにありません/);
    const hand = JSON.parse(readFileSync(join(repo, ".okloom", "config.json"), "utf8"));
    assert.deepEqual(project.config.setup, hand.setup);
    assert.deepEqual(project.config.check, hand.check);
    assert.deepEqual(project.config.e2e.commands, hand.e2e.commands);
    assert.deepEqual([...project.config.e2e.evidence].sort(), [...hand.e2e.evidence].sort());
    assert.deepEqual([...project.config.protectedPaths].sort(), [...hand.protectedPaths].sort());

    // 現在の動作を記録し（M3 #92）、同じコードでは通り、振る舞いを変えると落ちることを確かめる
    const recorded = okloom(["--root", repo, "--baseline", "--run", "--runs", "2"], workDir);
    assert.equal(recorded.code, 0, `${recorded.stdout}\n${recorded.stderr}`);
    const baseline: BaselineFile = JSON.parse(
      readFileSync(join(repo, ".okloom", "baseline.json"), "utf8"),
    );
    assert.deepEqual(
      baseline.cases.map((c) => c.id).sort(),
      [...(SAMPLE_CASES[name] ?? [])].sort(),
    );
    assert.deepEqual(baseline.excluded, []);
    assert.ok(baseline.cases.every((c) => c.reason !== "" && c.expected !== null));
    const updated: ReadinessFile = JSON.parse(
      readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
    );
    assert.deepEqual(updated.projects[0]?.config.check.commands, [
      ...hand.check.commands,
      "okloom baseline",
    ]);
    // 記録は一時的な worktree で作ったので、手元で照らし合わせるには依存を入れる
    for (const command of hand.setup) {
      const setup = spawnSync(command, { cwd: repo, shell: true, encoding: "utf8", env });
      assert.equal(setup.status, 0, `${command}: ${setup.stdout}\n${setup.stderr}`);
    }
    const verify = () =>
      spawnSync(process.execPath, [entry, "baseline", "--project", repo], {
        cwd: workDir,
        encoding: "utf8",
        env,
      });
    const same = verify();
    assert.equal(same.status, 0, `${same.stdout}\n${same.stderr}`);
    const [file, from, to] = SAMPLE_CHANGES[name] as [string, string, string];
    const original = readFileSync(join(repo, file), "utf8");
    assert.ok(original.includes(from));
    writeFileSync(join(repo, file), original.replace(from, to));
    const changed = verify();
    assert.equal(changed.status, 1, `${changed.stdout}\n${changed.stderr}`);
    assert.match(changed.stdout, /記録（\.okloom\/baseline\.json）と違います/);
    writeFileSync(join(repo, file), original);
  });
}
