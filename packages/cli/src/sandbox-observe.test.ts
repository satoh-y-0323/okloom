import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { coveredBy } from "./hosts.ts";
import { commandsCommand } from "./init-commands.ts";
import type { Executor, ReadinessFile } from "./readiness.ts";
import {
  installedSrtVersion,
  openSandbox,
  SRT_PACKAGE,
  SRT_VERSION,
  type Srt,
  srtGuide,
} from "./sandbox.ts";
import { classifyHosts, notAddedReason, OBSERVE_LIMITS } from "./sandbox-observe.ts";
import { type StackFile, writeStackFile } from "./stack.ts";
import { detectStacks, repoViewOf } from "./stack-detect.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-sandbox-observe-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

test("notAddedReason：広すぎる・外のマシンに届く接続先は案に入れず、社内のホストは入れる", () => {
  for (const host of [
    "github.com",
    "s3.amazonaws.com:8443",
    "localhost:3000",
    "app.localhost",
    "127.0.0.1:8080",
    "169.254.169.254",
    "::1:8080",
    "[fd20:ce::254]:8080",
    "metadata.google.internal",
    "Metadata.Google.Internal.",
    "metadata.goog",
    "registry",
    "bad_name.example.com",
  ]) {
    assert.notEqual(notAddedReason(host), null, host);
  }
  for (const host of ["registry.npmjs.org", "npm.corp.internal", "api.example.com:8443"]) {
    assert.equal(notAddedReason(host), null, host);
  }
});

test("coveredBy と classifyHosts：人が書いた allow（ワイルドカード・ポート付き）で足りるものは出さない", () => {
  assert.equal(coveredBy(["*.example.com"], "api.example.com:8443"), true);
  assert.equal(coveredBy(["*.example.com"], "example.com"), false);
  assert.equal(coveredBy(["api.example.com:443"], "api.example.com"), true);
  assert.equal(coveredBy(["api.example.com:8443"], "api.example.com"), false);
  assert.equal(coveredBy(["api.example.com"], "API.example.com:8443"), true);
  const source = { stage: "check" as const, command: "npm run test" };
  assert.deepEqual(
    classifyHosts(
      new Map([
        ["b.example.com", [source]],
        ["a.example.org", [source]],
      ]),
      ["*.example.com"],
    ),
    { added: [{ host: "a.example.org", seen: [source] }], notAdded: [] },
  );
});

test("installedSrtVersion と srtGuide：入っているか・版・入れ方・zod の警告の理由を示す", () => {
  const root = join(workDir, "installed");
  const from = join(root, "index.js");
  assert.equal(installedSrtVersion(from), null);
  const dir = join(root, "node_modules", ...SRT_PACKAGE.split("/"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: SRT_PACKAGE, version: "0.0.1" }));
  assert.equal(installedSrtVersion(from), "0.0.1");
  // 版の形でなければ、読み取れなかったことにする（#382）
  for (const version of [undefined, 1, "", "x\ny", "`rm`"]) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: SRT_PACKAGE, version }));
    assert.equal(installedSrtVersion(from), null, String(version));
  }

  const missing = srtGuide({ installed: null, platform: "linux", brief: false });
  assert.match(missing, /入っていない/);
  assert.ok(missing.includes(`npm install ${SRT_PACKAGE}@${SRT_VERSION}\n`));
  assert.match(missing, /GHSA-mrhx-c7xc-m3w5/);
  const other = srtGuide({ installed: "0.0.1", platform: "linux", brief: false });
  assert.match(other, /版が違う/);
  assert.match(other, /npm install -g/);
  const same = srtGuide({ installed: SRT_VERSION, platform: "darwin", brief: false });
  assert.doesNotMatch(same, /npm install/);
  assert.match(
    srtGuide({ installed: null, platform: "win32", brief: false }),
    /Windows のネイティブでは効きません[\s\S]*npm install/,
  );
  const brief = srtGuide({ installed: null, platform: "linux", brief: true });
  assert.equal(brief.trimEnd().split("\n").length, 1);
  assert.match(brief, /入っていない.*okloom init --commands/);
});

/** 偽の srt。コマンドを包むときに、決まった接続先へつないだことにする */
function fakeSrt(connections: Readonly<Record<string, readonly [string, number][]>>): Srt {
  let ask: ((params: { host: string; port?: number }) => Promise<unknown>) | undefined;
  return {
    SandboxManager: {
      initialize: async (_config, callback) => {
        ask = callback;
      },
      isSupportedPlatform: () => true,
      checkDependencies: () => ({ warnings: [], errors: [] }),
      wrapWithSandbox: async (command, _shell, _config, _signal, options) => {
        // 効くかの確かめ（true）は、どの OS のシェルでも通るコマンドにする
        if (options === undefined) return "node --version";
        for (const [host, port] of connections[command] ?? []) {
          assert.equal(await ask?.({ host, port }), true, "observe は止めない");
        }
        return command;
      },
      registerCommandNetworkLists: () => {},
      unregisterCommandNetworkLists: () => {},
      getSandboxViolationStore: () => ({
        getViolationsForCommand: () => [],
        subscribe: () => () => {},
      }),
      getConfig: () => undefined,
      updateConfig: () => {},
      cleanupAfterCommand: () => {},
      reset: async () => {},
    },
  };
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function git(args: readonly string[], cwd: string): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
}

/** 偽のプロジェクトで `--commands --run` を動かす。failInside・failOutside は、中と外で落ちるコマンド */
async function runInit(
  name: string,
  options: {
    readonly connections?: Readonly<Record<string, readonly [string, number][]>>;
    readonly failInside?: readonly string[];
    readonly failOutside?: readonly string[];
    readonly sandbox?: Record<string, unknown>;
    readonly observeSandbox?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly srtVersion?: string;
  },
) {
  const repo = join(workDir, name);
  write(repo, {
    "package.json": JSON.stringify({
      name: "app",
      private: true,
      scripts: { lint: "lint", test: "test", e2e: "e2e" },
    }),
    "package-lock.json": JSON.stringify({ name: "app", lockfileVersion: 3, packages: {} }),
    ".gitignore": "reports/\n",
    ...(options.sandbox === undefined
      ? {}
      : {
          ".okloom/config.json": JSON.stringify({
            version: 1,
            check: { commands: ["npm run test"] },
            e2e: { commands: ["npm run e2e"], evidence: ["reports/"] },
            protectedPaths: [],
            issueLabels: ["okloom"],
            sandbox: options.sandbox,
          }),
        }),
  });
  git(["init", "--quiet"], repo);
  git(["add", "-A"], repo);
  git(
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "-m", "x"],
    repo,
  );
  const stack: StackFile = {
    version: 1,
    detectedAt: "2026-12-22T00:00:00.000Z",
    confirmedAt: "2026-12-22T00:00:00.000Z",
    projects: detectStacks(repoViewOf(repo)).projects,
    warnings: [],
  };
  writeStackFile(repo, stack);
  const calls: string[] = [];
  const execute: Executor = async (command, cwd, _timeout, sandbox) => {
    const wrapped = await sandbox?.wrap(command);
    wrapped?.finish();
    calls.push(`${sandbox === undefined ? "外" : "中"} ${command}`);
    if (command === "npm run e2e") write(cwd, { "reports/result.txt": String(calls.length) });
    const failing = sandbox === undefined ? options.failOutside : options.failInside;
    return {
      exitCode: failing?.includes(command) === true ? 1 : 0,
      signal: null,
      timedOut: false,
      spawnError: null,
      durationMs: 1,
      outputTail: "",
    };
  };
  let text = "";
  const say = (chunk: string): void => {
    text += chunk;
  };
  const code = await commandsCommand(
    {
      root: repo,
      run: true,
      runs: 2,
      timeoutSeconds: 60,
      json: false,
      now: () => new Date("2026-12-22T00:00:00.000Z"),
      executor: () => execute,
      observeSandbox: options.observeSandbox ?? true,
      openSandbox: (o) =>
        openSandbox({
          ...o,
          srtVersion: () => options.srtVersion ?? SRT_VERSION,
          platform: options.platform ?? "linux",
          loadSrt: async () => fakeSrt(options.connections ?? {}),
        }),
    },
    { stdout: say, stderr: say },
  );
  assert.equal(code, 0, text);
  const file = JSON.parse(
    readFileSync(join(repo, ".okloom", "readiness.json"), "utf8"),
  ) as ReadinessFile;
  const project = file.projects[0];
  assert.ok(project !== undefined, text);
  return { text, calls, project };
}

test("--commands --run：observe で止めるはずだった接続先を、根拠付きで設定の案の sandbox.allow に足す（#374）", async () => {
  const { text, calls, project } = await runInit("allow", {
    connections: {
      "npm ci": [["binaries.example.com", 443]],
      "npm run lint": [
        ["api.example.com", 443],
        ["github.com", 443],
      ],
      "npm run e2e": [
        ["api.example.com", 443],
        ["hooks.example.com", 8443],
        ["llm.corp.example", 443],
        ["169.254.169.254", 80],
      ],
    },
    failInside: ["npm run test"],
    // llm.corp.example は人が書いたもの。案から落とさず、根拠の一覧には出さない
    sandbox: { allow: ["llm.corp.example", "worker-only.example.com"] },
  });
  // setup は observe の 1 回だけ。check と E2E は外で 2 回ずつ動かした後に、observe で 1 回ずつ
  assert.deepEqual(calls, [
    "中 npm ci",
    "外 npm run lint",
    "外 npm run test",
    "外 npm run e2e",
    "外 npm run lint",
    "外 npm run test",
    "外 npm run e2e",
    "中 npm run lint",
    "中 npm run test",
    "中 npm run e2e",
  ]);
  assert.deepEqual(project.config.sandbox, {
    allow: [
      "llm.corp.example",
      "worker-only.example.com",
      "api.example.com",
      "binaries.example.com",
      "hooks.example.com:8443",
    ],
  });
  assert.deepEqual(project.configProblems, []);
  const lint = { stage: "check", command: "npm run lint" };
  const e2e = { stage: "e2e", command: "npm run e2e" };
  assert.deepEqual(project.sandbox?.added, [
    { host: "api.example.com", seen: [lint, e2e] },
    { host: "binaries.example.com", seen: [{ stage: "setup", command: "npm ci" }] },
    { host: "hooks.example.com:8443", seen: [e2e] },
  ]);
  assert.deepEqual(
    project.sandbox?.notAdded.map((n) => [n.host, n.seen]),
    [
      ["169.254.169.254", [e2e]],
      ["github.com", [lint]],
    ],
  );
  // 中で落ちても、判定は外の結果のまま
  const failed = project.commands.find((c) => c.command === "npm run test");
  assert.equal(failed?.verdict, "pass");
  assert.equal(failed?.sandboxOutcome, "fail");
  assert.ok(project.config.check.commands.includes("npm run test"));
  assert.match(text, /`api\.example\.com`（根拠：check の `npm run lint`、e2e の `npm run e2e`）/);
  assert.match(text, /`github\.com`：誰でも中身を置けるホスト/);
  assert.match(text, /中では通らないコマンド[\s\S]*check の `npm run test`/);
});

test("--commands --run：setup が中で落ちたら外で動かし直し、sandbox.outside の段は observe で動かさない", async () => {
  const { text, calls, project } = await runInit("fallback", {
    failInside: ["npm ci"],
    failOutside: ["npm run lint"],
    sandbox: { outside: ["e2e"] },
  });
  assert.deepEqual(calls.slice(0, 2), ["中 npm ci", "外 npm ci"]);
  const setup = project.commands.find((c) => c.stage === "setup");
  assert.deepEqual(
    [setup?.verdict, setup?.outcomes, setup?.sandboxOutcome],
    ["pass", ["pass"], "fail"],
  );
  assert.ok(!calls.includes("中 npm run lint"), "外で通らないものは動かさない");
  assert.ok(!calls.includes("中 npm run e2e"));
  assert.deepEqual(project.sandbox?.outside, ["e2e"]);
  // 案が 0 件でも、見えない接続先があることを示す
  assert.equal(project.config.sandbox, undefined);
  assert.match(text, /足す接続先は見つからなかった/);
  assert.ok(text.includes(OBSERVE_LIMITS), text);
});

test("--commands --run：効かない環境では理由を 1 回示し、いままでどおり外で動かす。人が書いた allow は残す", async () => {
  const { text, calls, project } = await runInit("unavailable", {
    platform: "win32",
    sandbox: { allow: ["worker-only.example.com"] },
  });
  assert.ok(
    calls.every((c) => c.startsWith("外 ")),
    calls.join("\n"),
  );
  assert.equal(project.sandbox, undefined);
  assert.deepEqual(project.config.sandbox, { allow: ["worker-only.example.com"] });
  assert.equal(text.split("サンドボックスが効かないので").length, 2, text);
  assert.match(text, /Windows のネイティブでは効きません/);
});

test("srt の版が確かめた版と違えば、observe で動かすときに 1 回知らせる（#382）", async () => {
  const other = await runInit("srt-version", { srtVersion: "0.0.99" });
  assert.equal(other.text.split("sandbox-runtime は 0.0.99 で").length, 2, other.text);
  assert.ok(other.text.includes(`npm install ${SRT_PACKAGE}@${SRT_VERSION}`), other.text);
  assert.notEqual(other.project.sandbox, undefined);
  const same = await runInit("srt-same", {});
  assert.doesNotMatch(same.text, /サンドボックスの警告/);
});

test("observeSandbox でなければ（骨組み）、案内も observe もしない", async () => {
  const { text, calls } = await runInit("scaffold", { observeSandbox: false });
  assert.ok(calls.every((c) => c.startsWith("外 ")));
  assert.doesNotMatch(text, /サンドボックス/);
});
