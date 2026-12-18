/**
 * ビルドした CLI の `okloom init`・`--confirm`・`--commands --run` を、本物のサンプルアプリ（examples/web-ts・
 * examples/cli-py・examples/api-ts・examples/cloud-py・examples/desktop-ts・examples/mobile-flutter）を写した git のリポジトリにかけ、一時的な worktree で本物の setup・check・E2E を動かした結果の
 * 設定の案が、手で書いた `.okloom/config.json` の setup・check・e2e（証拠と E2E のテストの置き場所を含む）・protectedPaths と同じになる
 * ことを確かめる。続けて `--baseline --run` で現在の動作を記録し、`okloom baseline` が同じコードでは通り、
 * 振る舞いを変えると落ちることを確かめる（M3 #92。デスクトップとスマホのアプリは記録の対象にしないので、記録しないことを確かめる。M7 #234・#235）。最後に `--project-layer --run`（偽の claude と偽の gh）で
 * プロジェクト層の PR を作り、PR の中身で本物の setup・整形・check が通ること（web-ts は Biome が `.okloom/` の
 * JSON も整形の対象にする）を確かめる（M3 #104）。手で書いた設定はリポジトリに写さず、準備されていない状態から
 * 始める。
 *
 * 依存のインストールと本物の check・E2E を動かすので時間がかかり、Playwright の Chromium や uv・Python が要る。
 * そのため環境変数 OKLOOM_INIT_SAMPLES にサンプルの名前（カンマ区切り）があるときだけ動かす。CI ではサンプルの
 * ジョブ（ci.yml）で動かす。
 *
 *   OKLOOM_INIT_SAMPLES=web-ts,cli-py,api-ts,cloud-py,desktop-ts,mobile-flutter node --test packages/cli/src/init.samples.e2e.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { BaselineFile } from "./baseline.ts";
import { DEFAULT_INCIDENT_DRAFT } from "./incident.ts";
import type { ReadinessFile } from "./readiness.ts";
import { cliEntry as entry, runCli } from "./testing/cli-run.ts";
import type { FakeGhState } from "./testing/fake-gh.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const fakeGh = fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url));
const selected = (process.env.OKLOOM_INIT_SAMPLES ?? "").split(",").map((name) => name.trim());
const workDir = mkdtempSync(join(tmpdir(), "okloom-init-samples-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

// node --test の子だと分かる環境変数を、サンプルのコマンド（node --test を含む）に渡さない
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;
// web-ts の E2E のサーバーのポート。CI で同時に動く gate.samples.e2e.test.ts（既定の 3100）とぶつけない
const env = { ...baseEnv, PORT: "3171" };
// Windows では環境変数の名前が Path のこともある
const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/**
 * `okloom init` の 1 回の上限。本物の setup・check・E2E を繰り返し動かすので、テストが同期で起動するコマンドの既定の
 * 上限（scripts/test-timeout.ts の 120 秒）では足りない。スマホのサンプルは、E2E のたびにエミュレーターを起動して
 * アプリをビルドする（M7 #235）。止まったときに抜け出すためだけのもの
 */
const INIT_LIMIT_MS = 40 * 60_000;

function okloom(args: readonly string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const result = runCli(["init", ...args], {
    cwd,
    env: { ...env, ...extraEnv },
    timeout: INIT_LIMIT_MS,
  });
  return { ...result, code: result.status };
}

/** 記録する入力（README の例・--help の選択肢・E2E の経路・フォームなど。docs/decisions.md「M3 #92」） */
const SAMPLE_CASES: Readonly<Record<string, readonly string[]>> = {
  "web-ts": ["get-root", "get-api-tasks", "not-found", "form-tasks"],
  // README の API の表と backlog の GET の経路
  "api-ts": [
    "get-root",
    "get-health",
    "get-notes",
    "get-notes-q",
    "get-notes-limit-cursor",
    "not-found",
  ],
  "cloud-py": ["readme-1", "readme-2", "readme-3", "readme-4", "help", "no-args"],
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

/** 偽の claude が返すプロジェクト層の下書き（地図の場所はサンプルに実在するもの） */
const SAMPLE_DRAFTS: Readonly<Record<string, { kind: string; map: [string, string][] }>> = {
  "web-ts": {
    kind: "web",
    map: [
      ["src/", "サーバーと画面"],
      ["e2e/", "Playwright の E2E"],
    ],
  },
  "api-ts": {
    kind: "api",
    map: [
      ["src/", "API の本体"],
      ["e2e/", "本物のサーバーにリクエストを送る E2E"],
    ],
  },
  "mobile-flutter": {
    kind: "mobile",
    map: [
      ["lib/", "アプリの本体"],
      ["e2e/", "エミュレーター・シミュレーターで Maestro を動かす E2E"],
    ],
  },
  "desktop-ts": {
    kind: "desktop",
    map: [
      ["src/", "main プロセス・preload・画面"],
      ["e2e/", "Playwright で本物のアプリを動かす E2E"],
    ],
  },
  "cloud-py": {
    kind: "cloud",
    map: [
      ["src/", "ジョブとサービスの本体"],
      ["tests/", "単体テストとエミュレーターの E2E"],
    ],
  },
  "cli-py": {
    kind: "cli",
    map: [
      ["src/", "CLI の本体"],
      ["tests/", "単体テストと E2E"],
    ],
  },
};

/** `okloom baseline`（生成した設定の check に入る）を PATH から動かせるようにする */
function okloomOnPath(): string {
  const bin = join(workDir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "okloom"), `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`);
  chmodSync(join(bin, "okloom"), 0o755);
  writeFileSync(join(bin, "okloom.cmd"), `@"${process.execPath}" "${entry}" %*\r\n`);
  return bin;
}

/** 振る舞いを変える書き換え（ファイル・前・後） */
/**
 * 手で書いた設定の protectedPaths にだけあってよいもの（サンプルごと。値は理由）。init の案に出す手がかりのない
 * 設定（ステージングの段など）のために、手で足した保護。ここにないものの食い違いは落とす（docs/decisions.md「#315」）
 */
const HAND_ONLY_PROTECTED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "cloud-py": {
    "staging/":
      "ステージングの段のスクリプト。ステージングの認証情報で動くので作業役に書き換えさせない。init は staging の設定を作らない（#315）",
  },
};

const SAMPLE_CHANGES: Readonly<Record<string, readonly [string, string, string]>> = {
  "web-ts": ["src/views.ts", "<h1>タスク一覧</h1>", "<h1>タスク</h1>"],
  "api-ts": ["src/app.ts", "はありません`", "が見つかりません`"],
  "cloud-py": ["src/dailysales/invoke.py", "日次の集計ジョブを起動する", "ジョブを起動する"],
  "cli-py": [
    "src/csvsum/cli.py",
    "writer.writerow([group_by, agg])",
    "writer.writerow([group_by.upper(), agg])",
  ],
};

for (const name of ["web-ts", "cli-py", "api-ts", "cloud-py", "desktop-ts", "mobile-flutter"]) {
  test(`examples/${name}：本物のコマンドを動かした設定の案が、手で書いた設定と同じになる`, {
    skip: selected.includes(name) ? false : "OKLOOM_INIT_SAMPLES にない",
    // スマホのサンプルは、E2E のたびにエミュレーターを起動してアプリをビルドする（M7 #235）
    timeout: (name === "mobile-flutter" ? 90 : 20) * 60_000,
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
    // 手で書いた設定は写さない（準備されていない状態から始め、プロジェクト層の PR で生成した設定を使う）
    const handConfig = `${prefix}.okloom/config.json`;
    for (const file of git(["ls-files", prefix], repoRoot).split("\n")) {
      if (file === handConfig) continue;
      const target = join(repo, file.slice(prefix.length));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(join(repoRoot, file)));
    }
    git(["add", "-A"], repo);
    git(["commit", "--quiet", "-m", "初期"], repo);

    assert.equal(okloom(["--root", repo], workDir).code, 0);
    const confirmed = okloom(["--root", repo, "--confirm"], workDir);
    assert.equal(confirmed.code, 0, confirmed.detail);
    const run = okloom(["--root", repo, "--commands", "--run", "--runs", "2"], workDir);
    assert.equal(run.code, 0, run.detail);

    const report: ReadinessFile = JSON.parse(
      readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
    );
    const [project] = report.projects;
    assert.ok(project !== undefined);
    // この機械で動かせない OS の E2E（iOS は macOS だけ。M7 #235）は、動かさずに未確認として残す
    assert.deepEqual(
      project.commands
        .filter((c) => c.verdict !== "pass" && c.unverifiedPlatform === undefined)
        .map((c) => [c.command, c.verdict]),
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
    const hand = JSON.parse(readFileSync(join(repoRoot, handConfig), "utf8"));
    assert.deepEqual(project.config.setup, hand.setup);
    assert.deepEqual(project.config.check, hand.check);
    assert.deepEqual(project.config.e2e.commands, hand.e2e.commands);
    // スマホの OS ごとの E2E（M7 #235）。この機械で動かせない OS のものも、動かさずに案に残す
    assert.deepEqual(project.config.e2e.platforms ?? {}, hand.e2e.platforms ?? {});
    assert.deepEqual([...project.config.e2e.evidence].sort(), [...hand.e2e.evidence].sort());
    assert.deepEqual(project.config.e2e.tests, hand.e2e.tests);
    // 単体テストなどの置き場所（M6 #222）。手で書いた設定と同じで、根拠は通った check のコマンド
    assert.deepEqual(project.config.tests, hand.tests);
    assert.ok(
      project.tests?.found.every((f) => f.basis === "command"),
      JSON.stringify(project.tests),
    );
    // 手で足した保護（HAND_ONLY_PROTECTED）は、init の案に足してから比べる。例外が init の案に出たら、例外の
    // 一覧から外すよう落とす
    const handOnly = Object.keys(HAND_ONLY_PROTECTED[name] ?? {});
    assert.deepEqual(
      project.config.protectedPaths.filter((path) => handOnly.includes(path)),
      [],
      "init の案に出るようになった保護は、HAND_ONLY_PROTECTED から外す",
    );
    assert.deepEqual(
      [...project.config.protectedPaths, ...handOnly].sort(),
      [...hand.protectedPaths].sort(),
    );

    // 現在の動作を記録し（M3 #92）、同じコードでは通り、振る舞いを変えると落ちることを確かめる
    const recorded = okloom(["--root", repo, "--baseline", "--run", "--runs", "2"], workDir);
    assert.equal(recorded.code, 0, recorded.detail);
    const desktop = name === "desktop-ts";
    const mobile = name === "mobile-flutter";
    const updated: ReadinessFile = JSON.parse(
      readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
    );
    if (desktop || mobile) {
      // デスクトップとスマホのアプリは記録の対象にしない（M7 #234・#235）。記録も、check の okloom baseline も足さない
      assert.match(
        recorded.stdout,
        desktop
          ? /記録しない: デスクトップアプリ（electron）は、現在の動作の記録の対象にしません/
          : /記録しない: スマホのアプリ（android・flutter・ios）は、現在の動作の記録の対象にしません/,
        recorded.detail,
      );
      assert.equal(existsSync(join(repo, ".okloom", "baseline.json")), false);
      assert.deepEqual(updated.projects[0]?.config.check.commands, hand.check.commands);
    } else {
      const baseline: BaselineFile = JSON.parse(
        readFileSync(join(repo, ".okloom", "baseline.json"), "utf8"),
      );
      assert.deepEqual(
        baseline.cases.map((c) => c.id).sort(),
        [...(SAMPLE_CASES[name] ?? [])].sort(),
      );
      assert.deepEqual(baseline.excluded, []);
      assert.ok(baseline.cases.every((c) => c.reason !== "" && c.expected !== null));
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
        runCli(["baseline", "--project", repo], {
          cwd: workDir,
          env,
        });
      const same = verify();
      assert.equal(same.status, 0, same.detail);
      const [file, from, to] = SAMPLE_CHANGES[name] as [string, string, string];
      const original = readFileSync(join(repo, file), "utf8");
      assert.ok(original.includes(from));
      writeFileSync(join(repo, file), original.replace(from, to));
      const changed = verify();
      assert.equal(changed.status, 1, changed.detail);
      assert.match(changed.stdout, /記録（\.okloom\/baseline\.json）と違います/, changed.detail);
      writeFileSync(join(repo, file), original);
    }

    // プロジェクト層の PR を作り、PR の中身で本物の setup・整形・check が通ることを確かめる（M3 #104）
    const origin = join(workDir, `${name}-origin.git`);
    git(["init", "--quiet", "--bare", origin], workDir);
    git(["remote", "add", "origin", origin], repo);
    git(["push", "--quiet", "origin", "HEAD:refs/heads/main"], repo);
    git(["remote", "set-head", "origin", "main"], repo);
    const sample = SAMPLE_DRAFTS[name] as (typeof SAMPLE_DRAFTS)[string];
    const draft = {
      projects: [
        {
          path: ".",
          overview: `Okloom の試行に使うサンプル（${name}）。`,
          map: sample.map.map(([path, description]) => ({ path, description })),
          verify: {
            kinds: [sample.kind],
            perspectives: [{ target: "README の例", check: "README のとおりに動く" }],
          },
        },
      ],
    };
    const claudeScript = join(workDir, `${name}-claude.json`);
    writeFileSync(claudeScript, JSON.stringify({ runs: [{ structuredOutput: draft }] }));
    const ghState = join(workDir, `${name}-gh.json`);
    writeFileSync(ghState, JSON.stringify({ labels: [], issues: [] } satisfies FakeGhState));
    const layer = okloom(["--root", repo, "--project-layer", "--run"], workDir, {
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: claudeScript,
      OKLOOM_GH: fakeGh,
      OKLOOM_FAKE_GH_STATE: ghState,
      [pathKey]: `${okloomOnPath()}${delimiter}${baseEnv[pathKey] ?? ""}`,
    });
    assert.equal(layer.code, 0, layer.detail);
    const [pr] = (JSON.parse(readFileSync(ghState, "utf8")) as FakeGhState).pullRequests ?? [];
    assert.ok(pr !== undefined);
    assert.match(pr.body, /#### プロジェクト `\.`：通る/, pr.body);
    if (desktop || mobile) assert.doesNotMatch(pr.body, /`okloom baseline`/);
    else assert.match(pr.body, /\| check \| `okloom baseline` \| 通る \|/);
    if (desktop) {
      // verify の種類がデスクトップなら、デスクトップの汎用の観点を決まった文で書く（M7 #234）
      const skill = git(["show", `${pr.head}:.claude/skills/verify/SKILL.md`], origin);
      assert.match(skill, /## デスクトップアプリで確かめること/);
      assert.match(skill, /\*\*画面のない環境\*\*/);
    }
    if (mobile) {
      // verify の種類がスマホなら、スマホの汎用の観点を決まった文で書く（M7 #235）
      const skill = git(["show", `${pr.head}:.claude/skills/verify/SKILL.md`], origin);
      assert.match(skill, /## スマホのアプリで確かめること/);
      assert.match(skill, /\*\*回転\*\*/);
    }
    if (name === "api-ts") {
      // verify の種類が API なら、API の汎用の観点を決まった文で書く（M7 #232）
      const skill = git(["show", `${pr.head}:.claude/skills/verify/SKILL.md`], origin);
      assert.match(skill, /## API で確かめること/);
      assert.match(skill, /\*\*冪等性\*\*/);
    }
    if (name === "cloud-py") {
      // verify の種類がクラウドなら、クラウドの汎用の観点を決まった文で書く（M7 #233）
      const skill = git(["show", `${pr.head}:.claude/skills/verify/SKILL.md`], origin);
      assert.match(skill, /## クラウドのジョブ・サービスで確かめること/);
      assert.match(skill, /\*\*本番に触れない\*\*/);
    }
    if (name === "web-ts") {
      // Biome は .okloom/ の JSON も整形の対象にする。Okloom の JSON.stringify の形は、配列を複数行に展開する
      const formatted = /\| 整形 \| `npm run format` \| 通る \| 整形した: (.*) \|/.exec(pr.body);
      assert.ok(formatted !== null, pr.body);
      assert.ok(
        formatted[1]?.includes("`.okloom/config.json`"),
        ".okloom/config.json を整形していない",
      );
      // 報告は、--commands --run と --baseline --run が書いたときに整えてある（#194）ので、PR では変わらない
      for (const written of [run, recorded]) {
        assert.match(
          written.stdout,
          /\.okloom\/readiness\.json[^\n]*をプロジェクトの整形のコマンドで整えました/,
          written.detail,
        );
      }
      assert.ok(
        !formatted[1]?.includes("`.okloom/readiness.json`"),
        ".okloom/readiness.json が PR の整形で変わった（init が整えていない）",
      );
      const show = (path: string) => git(["show", `${pr.head}:${path}`], origin);
      assert.equal(
        show(".okloom/readiness.json"),
        readFileSync(join(repo, ".okloom/readiness.json"), "utf8").trim(),
      );
      // PR の設定は報告の案に、init の既定値（障害の Issue の扱い。M6 #199）を足したもの
      assert.deepEqual(JSON.parse(show(".okloom/config.json")), {
        ...updated.projects[0]?.config,
        incident: DEFAULT_INCIDENT_DRAFT,
      });
      assert.match(show(".okloom/config.json"), /"setup": \["npm ci", "npm run e2e:install"\]/);
    }
  });
}
