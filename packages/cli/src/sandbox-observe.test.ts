import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_MODES, validateConfig } from "./config.ts";
import { coveredBy } from "./hosts.ts";
import { withBaselineCommand } from "./init-baseline.ts";
import { commandsCommand } from "./init-commands.ts";
import type { Executor, ReadinessFile } from "./readiness.ts";
import { runEnforceNotice } from "./ready.ts";
import {
  installedSrtVersion,
  openSandbox,
  SRT_PACKAGE,
  SRT_VERSION,
  type Srt,
  srtGuide,
} from "./sandbox.ts";
import { ENFORCE_LIMITS, enforceMachineNotice } from "./sandbox-enforce.ts";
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

/** 偽の srt。コマンドを包むときに、決まった接続先へつないだことにする。strict（enforce）でなければ、止めないことを確かめる */
function fakeSrt(
  connections: Readonly<Record<string, readonly [string, number][]>>,
  strict: boolean,
  allowed: string[][] = [],
): Srt {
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
          const allowed = await ask?.({ host, port });
          if (!strict) assert.equal(allowed, true, "observe は止めない");
        }
        return command;
      },
      registerCommandNetworkLists: (_id, lists) => {
        if (strict) allowed.push([...lists.allowedDomains]);
      },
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

/**
 * 偽のプロジェクトで `--commands --run` を動かす。failInside・failOutside は、中（observe と enforce）と外で落ちるコマンド。
 * failEnforce は、設定の案を enforce で確かめるときだけ落ちるコマンドと、その出力
 */
async function runInit(
  name: string,
  options: {
    readonly connections?: Readonly<Record<string, readonly [string, number][]>>;
    readonly failInside?: readonly string[];
    readonly failOutside?: readonly string[];
    readonly failEnforce?: Readonly<Record<string, string>>;
    readonly sandbox?: Record<string, unknown>;
    readonly modes?: Record<string, unknown>;
    readonly scripts?: Record<string, string>;
    readonly observeSandbox?: boolean;
    readonly platform?: NodeJS.Platform;
    readonly srtVersion?: string;
    /** コミットした package-lock.json の packages */
    readonly lockPackages?: Record<string, unknown>;
    /** コミットの後に、手元だけで書き換えるファイル */
    readonly uncommitted?: Record<string, string>;
  },
) {
  const repo = join(workDir, name);
  write(repo, {
    "package.json": JSON.stringify({
      name: "app",
      private: true,
      scripts: options.scripts ?? { lint: "lint", test: "test", e2e: "e2e" },
    }),
    "package-lock.json": JSON.stringify({
      name: "app",
      lockfileVersion: 3,
      packages: options.lockPackages ?? {},
    }),
    ".gitignore": "reports/\n",
    ...(options.sandbox === undefined && options.modes === undefined
      ? {}
      : {
          ".okloom/config.json": JSON.stringify({
            version: 1,
            check: { commands: ["npm run test"] },
            e2e: { commands: ["npm run e2e"], evidence: ["reports/"] },
            protectedPaths: [],
            issueLabels: ["okloom"],
            ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
            ...(options.modes === undefined ? {} : { modes: options.modes }),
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
  write(repo, options.uncommitted ?? {});
  const calls: string[] = [];
  const allowed: string[][] = [];
  const enforcedIn = new Set<string>();
  const execute: Executor = async (command, cwd, _timeout, sandbox, log) => {
    const wrapped = await sandbox?.wrap(command);
    wrapped?.finish();
    // enforce で確かめるときだけ、ログの置き場所を渡す
    calls.push(`${log !== undefined ? "enforce" : sandbox === undefined ? "外" : "中"} ${command}`);
    if (log !== undefined) enforcedIn.add(cwd);
    if (command === "npm run e2e") write(cwd, { "reports/result.txt": String(calls.length) });
    const failing = sandbox === undefined ? options.failOutside : options.failInside;
    const enforceOutput = log === undefined ? undefined : options.failEnforce?.[command];
    if (log !== undefined && enforceOutput !== undefined) {
      mkdirSync(dirname(log), { recursive: true });
      writeFileSync(log, enforceOutput);
    }
    return {
      exitCode: failing?.includes(command) === true || enforceOutput !== undefined ? 1 : 0,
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
          loadSrt: async () => fakeSrt(options.connections ?? {}, o.mode === "enforce", allowed),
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
  return { repo, file, text, calls, project, allowed, enforcedIn: [...enforcedIn] };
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
  // setup は observe の後に外でも 1 回（中で入れたものは、移した置き場所にあって外から見えない。#420）。check と E2E は外で 2 回ずつ動かした後に、observe で 1 回ずつ
  assert.deepEqual(calls, [
    "中 npm ci",
    "外 npm ci",
    "外 npm run lint",
    "外 npm run test",
    "外 npm run e2e",
    "外 npm run lint",
    "外 npm run test",
    "外 npm run e2e",
    "中 npm run lint",
    "中 npm run test",
    "中 npm run e2e",
    // 続けて、設定の案を enforce で確かめる（#420）
    "enforce npm ci",
    "enforce npm ci",
    "enforce npm run lint",
    "enforce npm run test",
    "enforce npm run e2e",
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
  assert.deepEqual(project.config.sandbox, { outside: ["e2e"] });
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
  assert.equal(project.sandboxEnforce?.status, "unverified");
  assert.match(project.sandboxEnforce.reasons[0] ?? "", /Windows のネイティブでは効きません/);
  assert.equal(project.config.modes, undefined);
  assert.match(text, /enforce で動くかは未確認/);
  assert.deepEqual(project.config.sandbox, { allow: ["worker-only.example.com"] });
  assert.equal(text.split("サンドボックスが効かないので").length, 2, text);
  assert.match(text, /Windows のネイティブでは効きません/);
});

test("srt の版が確かめた版と違えば、observe で動かすときに 1 回知らせる（#382）", async () => {
  const other = await runInit("srt-version", { srtVersion: "0.0.99" });
  assert.equal(other.text.split("サンドボックスの警告: ").length, 2, other.text);
  assert.match(other.text, /サンドボックスの警告: .*sandbox-runtime は 0\.0\.99 で/);
  assert.ok(other.text.includes(`npm install ${SRT_PACKAGE}@${SRT_VERSION}`), other.text);
  assert.notEqual(other.project.sandbox, undefined);
  // 確かめていない版で通っても、enforce を案に入れない（#420）
  assert.equal(other.project.sandboxEnforce?.status, "unverified");
  assert.equal(other.project.config.modes, undefined);
  const same = await runInit("srt-same", {});
  assert.doesNotMatch(same.text, /サンドボックスの警告/);
});

test("observeSandbox でなければ（骨組み）、案内も observe もしない", async () => {
  const { text, calls, project } = await runInit("scaffold", { observeSandbox: false });
  assert.equal(project.sandboxEnforce, undefined);
  assert.ok(calls.every((c) => c.startsWith("外 ")));
  assert.doesNotMatch(text, /サンドボックス/);
});

test("設定の案が enforce で全部通れば、案に modes.sandbox: enforce を入れ、段ごとの合否・OS・srt の版を残す（#420）", async () => {
  const { text, project, enforcedIn } = await runInit("enforce-pass", {
    connections: { "npm run lint": [["api.example.com", 443]] },
  });
  assert.deepEqual(project.config.modes, { sandbox: "enforce" });
  assert.deepEqual(project.configProblems, []);
  const check = project.sandboxEnforce;
  assert.deepEqual(
    [check?.status, check?.platform, check?.srt, check?.reasons, check?.written],
    ["passed", process.platform, SRT_VERSION, [], null],
  );
  assert.deepEqual(
    check?.commands.map((c) => [c.stage, c.command, c.outcome, c.note]),
    [
      ["base-setup", "npm ci", "pass", null],
      ["setup", "npm ci", "pass", null],
      ["check", "npm run lint", "pass", null],
      ["check", "npm run test", "pass", null],
      ["e2e", "npm run e2e", "pass", null],
    ],
  );
  assert.ok(text.includes(ENFORCE_LIMITS), text);
  // okloom run と同じ、Okloom のホームの下の worktree で動かし、終わったら消す
  assert.equal(enforcedIn.length, 1);
  const home = process.env.OKLOOM_HOME ?? "";
  assert.ok(home !== "" && enforcedIn[0]?.startsWith(home), enforcedIn[0]);
  assert.equal(existsSync(enforcedIn[0] ?? ""), false);
});

test("git の依存の取得先は、enforce の確かめでも作業役の前の setup にだけ許し、コミットの lock ファイルから決める（#421）", async () => {
  const lock = (url: string) => ({ "node_modules/p": { resolved: url } });
  const { allowed, project, text } = await runInit("enforce-lock", {
    lockPackages: lock("git+ssh://git@github.com/o/r.git#abc"),
    uncommitted: {
      "package-lock.json": JSON.stringify({
        lockfileVersion: 3,
        packages: lock("https://npm.corp.example/a.tgz"),
      }),
    },
  });
  // 接続先を許すコマンドは setup だけ。1 つ目が作業役の起動の前、2 つ目が検証ゲート
  const has = (host: string) => allowed.map((hosts) => hosts.includes(host));
  assert.deepEqual(has("registry.npmjs.org"), [true, true]);
  assert.deepEqual(has("github.com"), [true, false]);
  assert.deepEqual(has("codeload.github.com"), [true, false]);
  assert.deepEqual(has("npm.corp.example"), [false, false]);
  assert.ok(project.sandboxEnforce?.lock?.baseSetupOnly.includes("github.com"));
  assert.match(text, /`github\.com`.*setup にだけ許します/);
});

test("enforce で通らないコマンドがあれば案に入れず、ほかも続けて動かし、分かった原因か分からないことを示す（#420）", async () => {
  const { text, calls, project } = await runInit("enforce-fail", {
    failEnforce: {
      "npm run lint": `EROFS: read-only file system, open '${join(homedir(), ".tool-420", "x")}'\n`,
      "npm run test": "assertion failed\n",
    },
  });
  assert.equal(project.config.modes, undefined);
  assert.equal(project.sandboxEnforce?.status, "failed");
  assert.ok(calls.includes("enforce npm run e2e"));
  const noteOf = (command: string) =>
    project.sandboxEnforce?.commands.find((c) => c.command === command)?.note ?? "";
  // 報告に、この機械の家のディレクトリのパスを残さない
  // （書けなかった場所の読み取りは POSIX のパスだけ。Windows ではサンドボックスが効かない）
  if (process.platform !== "win32") {
    assert.match(noteOf("npm run lint"), /~\/\.tool-420.*sandbox\.cacheEnv/);
  }
  assert.equal(JSON.stringify(project.sandboxEnforce).includes(homedir()), false);
  assert.match(noteOf("npm run test"), /サンドボックスのために落ちたのかは分かりません/);
  assert.match(text, /通らないコマンドがある（npm run lint、npm run test）/);
  // 外の結果での判定は変えない
  assert.equal(project.criteria.checkPasses, true);
});

test("enforce で setup が落ちたら、続きを動かさない（#420）", async () => {
  const { calls, project } = await runInit("enforce-setup", {
    failEnforce: { "npm ci": "boom\n" },
  });
  assert.deepEqual(
    calls.filter((c) => c.startsWith("enforce ")),
    ["enforce npm ci"],
  );
  assert.equal(project.sandboxEnforce?.status, "failed");
  assert.equal(project.config.modes, undefined);
});

test("人が書いた modes.sandbox と sandbox の項目は、確かめた結果にかかわらず案に残す（#420）", async () => {
  const sandbox = {
    allow: ["llm.corp.example"],
    deny: ["bad.example.com"],
    allowWrite: ["~/.tool-420"],
    cacheEnv: ["TOOL_420_CACHE"],
    outside: ["e2e"],
  };
  const { text, project } = await runInit("written", { sandbox, modes: { sandbox: "observe" } });
  assert.deepEqual(project.config.sandbox, sandbox);
  assert.deepEqual(project.config.modes, { sandbox: "observe" });
  assert.equal(project.sandboxEnforce?.written, "observe");
  // 外で動く段があれば、確かめたことにしない
  assert.equal(project.sandboxEnforce.status, "unverified");
  assert.match(project.sandboxEnforce.reasons.join("\n"), /sandbox\.outside の段（e2e）/);
  assert.match(text, /人が書いた `modes\.sandbox`（`observe`）は、案でも変えていない/);
  const off = await runInit("written-off", { modes: { sandbox: "off" } });
  assert.equal(off.project.sandboxEnforce?.status, "passed");
  assert.deepEqual(off.project.config.modes, { sandbox: "off" });
});

test("E2E が見つからなければ、enforce で動かさずに未確認とする（#420）", async () => {
  const { calls, project } = await runInit("no-e2e", { scripts: { lint: "lint", test: "test" } });
  assert.ok(calls.every((c) => !c.startsWith("enforce ")));
  assert.equal(project.sandboxEnforce?.status, "unverified");
  assert.deepEqual(project.sandboxEnforce.reasons, ["確かめる E2E のコマンドが案にない"]);
  assert.equal(project.config.modes, undefined);
});

test("確かめた後に案へ足したコマンドがあれば、Okloom が入れた enforce を外す。OS が違えば注意を出す（#420）", async () => {
  const { repo, file, project } = await runInit("after", {});
  const added = withBaselineCommand(project);
  assert.ok(added.config.check.commands.includes("okloom baseline"));
  assert.equal(added.config.modes, undefined);
  assert.equal(added.sandboxEnforce?.status, "unverified");
  assert.match(added.sandboxEnforce.reasons.join(), /okloom baseline を、enforce で確かめていない/);
  const enforce = { modes: { ...DEFAULT_MODES, sandbox: "enforce" as const } };
  const other = process.platform === "linux" ? "darwin" : "linux";
  assert.match(enforceMachineNotice(project, enforce, other) ?? "", /では確かめていない/);
  assert.equal(enforceMachineNotice(project, enforce, process.platform), null);
  assert.equal(enforceMachineNotice(project, { modes: DEFAULT_MODES }, other), null);
  assert.equal(enforceMachineNotice(undefined, enforce, other), null);
  // okloom run は、リポジトリの報告から同じ注意を出す
  const checked = validateConfig({ ...project.config });
  assert.ok(checked.ok);
  assert.equal(runEnforceNotice(repo, ".", checked.config), null);
  const elsewhere = { ...project, sandboxEnforce: { ...project.sandboxEnforce, platform: other } };
  writeFileSync(
    join(repo, ".okloom", "readiness.json"),
    JSON.stringify({ ...file, projects: [elsewhere] }),
  );
  assert.match(runEnforceNotice(repo, ".", checked.config) ?? "", new RegExp(`OS は ${other} で`));
});
