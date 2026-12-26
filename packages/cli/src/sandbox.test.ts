import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { after, test } from "node:test";
import { lockReaderOf, readLockFiles } from "./lock-hosts.ts";
import { perfBaseWrapper, perfWrappers } from "./perf.ts";
import {
  baseSetupHosts,
  broadAllowed,
  ClaudePlaceError,
  type CommandWrapper,
  cachePlan,
  claudeHosts,
  claudeTempDirs,
  deniedHost,
  deniedNote,
  deniedPlaces,
  formatSandboxSection,
  gitWritable,
  insideEnvOf,
  isDeniedWrite,
  knownFailuresIn,
  openSandbox,
  probeFailureReason,
  quoteArgv,
  registryHosts,
  SANDBOX_CWD_WRITABLE,
  SANDBOX_LOST,
  SANDBOX_UNKNOWN_FAILURE,
  SANDBOX_UNVERIFIED_LINUX,
  SANDBOX_UNVERIFIED_MACOS,
  type SandboxRecord,
  SRT_PACKAGE,
  SRT_VERSION,
  type Srt,
  sandboxOutsideItems,
  sandboxUnverifiedItems,
  srtLoadProblem,
  srtVersionProblem,
  stageHosts,
  transcriptSaved,
  unsupportedReason,
  unwritableIn,
  urlHostsIn,
} from "./sandbox.ts";
import { loadPacks } from "./stack-pack.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-sandbox-"));
after(() => rmSync(dir, { recursive: true, force: true }));
/** 作業役の段を包むと claude の場所の中にディレクトリを作るので、利用者の本物の場所を使わない */
const claudeEnv = { CLAUDE_CONFIG_DIR: join(dir, "claude-config") };

test("quoteArgv：シェルの 1 行にして、引数の区切りと中身をそのまま渡す", () => {
  const argv = [
    process.execPath,
    "-e",
    "console.log(JSON.stringify(process.argv.slice(1)))",
    "a b",
    "it's",
    "$HOME",
  ];
  const line = quoteArgv(argv);
  if (process.platform !== "win32") {
    const result = spawnSync("/bin/sh", ["-c", line], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(result.stdout), ["a b", "it's", "$HOME"]);
  }
  assert.equal(
    quoteArgv(["claude", "-p", "--agent", "okloom:worker"]),
    "claude -p --agent okloom:worker",
  );
});

test("urlHostsIn：文字列の URL のホストを拾い、ポートを残す", () => {
  assert.deepEqual(urlHostsIn("https://LLM.example.com:8443/v1 http://a.example.com/ file:../x"), [
    "a.example.com",
    "llm.example.com:8443",
  ]);
});

test("registryHosts：パックの lock ファイルがあるときだけ、既定のレジストリを許す（#348）", () => {
  const packs = loadPacks();
  assert.deepEqual(registryHosts(new Map(), packs), []);
  assert.deepEqual(registryHosts(new Map([["package-lock.json", "{}"]]), packs), [
    "registry.npmjs.org",
  ]);
  assert.deepEqual(registryHosts(new Map([["uv.lock", "version = 1\n"]]), packs), [
    "files.pythonhosted.org",
    "pypi.org",
  ]);
});

test("stageHosts：claude の接続先は作業役と評価役だけ、レジストリは作業役と setup とミューテーションだけに許す", () => {
  const parts = {
    claude: claudeHosts({ ANTHROPIC_BASE_URL: "https://llm.example.com/v1" }),
    registries: ["registry.npmjs.org"],
    allow: ["api.example.com"],
  };
  assert.ok(parts.claude.includes("llm.example.com"));
  assert.ok(stageHosts("worker", parts).includes("registry.npmjs.org"));
  assert.ok(stageHosts("worker", parts).includes("api.anthropic.com"));
  assert.ok(stageHosts("evaluator", parts).includes("api.anthropic.com"));
  assert.ok(!stageHosts("evaluator", parts).includes("registry.npmjs.org"));
  assert.deepEqual(stageHosts("setup", parts), ["api.example.com", "registry.npmjs.org"]);
  assert.deepEqual(stageHosts("check", parts), ["api.example.com"]);
  assert.deepEqual(stageHosts("e2e", parts), ["api.example.com"]);
  // 性能の比較と複雑さの道具は check と同じ。ミューテーションはプロジェクトの環境をそろえ直す（#372）
  assert.deepEqual(stageHosts("perf", parts), ["api.example.com"]);
  assert.deepEqual(stageHosts("complexity", parts), ["api.example.com"]);
  assert.deepEqual(stageHosts("mutation", parts), ["api.example.com", "registry.npmjs.org"]);
});

test("git の共通ディレクトリで書ける場所：参照の持ち方（ファイル・reftable）に合わせ、ない場所は作る", (t) => {
  for (const format of ["files", "reftable"]) {
    const repo = mkdtempSync(join(tmpdir(), "okloom-writable-"));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const made = spawnSync("git", ["init", "--quiet", `--ref-format=${format}`, repo]);
    // --ref-format は git 2.45 から
    if (made.status !== 0) continue;
    const common = join(repo, ".git");
    const names = gitWritable(common).map((path) =>
      path.slice(common.length + 1).replaceAll("\\", "/"),
    );
    assert.deepEqual(
      names,
      format === "files"
        ? ["objects", "refs/heads/okloom", "logs/refs/heads/okloom"]
        : ["objects", "reftable"],
    );
    for (const name of names) assert.ok(statSync(join(common, name)).isDirectory(), name);
    assert.equal(spawnSync("git", ["-C", repo, "status"]).status, 0);
  }
});

test("効かない OS では、理由を持った unavailable のセッションになり、コマンドを包まない", async () => {
  assert.equal(unsupportedReason("linux"), null);
  assert.equal(unsupportedReason("darwin"), null);
  assert.match(unsupportedReason("win32") ?? "", /Windows のネイティブでは効きません/);
  const session = await openSandbox({
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: dir,
    projectAbs: dir,
    gitCommonDir: join(dir, ".git"),
    packs: [],
    env: claudeEnv,
    platform: "win32",
  });
  assert.equal(session.status, "unavailable");
  assert.equal(session.wrapper("worker", dir), null);
  const record = session.record();
  assert.match(record.reason ?? "", /Windows/);
  assert.ok(record.unverified.length > 0);
  await session.close();
  const off = await openSandbox({
    mode: "off",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: dir,
    projectAbs: dir,
    gitCommonDir: join(dir, ".git"),
    packs: [],
    env: claudeEnv,
  });
  assert.equal(off.status, "off");
  assert.equal(off.wrapper("check", dir), null);
});

test("PR の本文の節：止めた接続先と書き込みの数を書き、手元のパスは書かない", () => {
  const record: SandboxRecord = {
    mode: "enforce",
    status: "active",
    platform: "linux",
    reason: null,
    network: [
      { stage: "worker", hosts: ["api.anthropic.com"] },
      { stage: "check", hosts: [] },
    ],
    writable: ["/home/someone/.okloom/repos/x/worktrees/1"],
    commands: [
      {
        stage: "worker",
        command: "claude -p",
        status: "sandboxed",
        reason: null,
        denied: [
          "deny openat /home/someone/secret.txt",
          "deny network-outbound example.com:443 (Okloom のサンドボックスで許していない接続先)",
        ],
      },
      {
        stage: "e2e",
        command: "maestro test",
        status: "outside",
        reason: "サンドボックスの外で動かしました",
        denied: [],
      },
    ],
    observedHosts: [],
    unverified: ["ログイン情報が読める"],
  };
  assert.equal(deniedHost(record.commands[0]?.denied[1] ?? ""), "example.com:443");
  assert.equal(deniedHost(record.commands[0]?.denied[0] ?? ""), null);
  // macOS の記録は、書き込みと接続のほかの操作も残すので、書き込みに数えない（#372）
  const mac = [
    "node(12) deny(1) file-write-create /Users/someone/x",
    "node(12) deny(1) sysctl-read kern.iossupportversion",
    "uv(13) deny(1) mach-lookup com.apple.SystemConfiguration.configd",
    "uv(13) deny(1) network-outbound",
  ];
  assert.deepEqual(mac.map(isDeniedWrite), [true, false, false, false]);
  assert.deepEqual(mac.map(deniedHost), [null, null, null, null]);
  const section = formatSandboxSection(record);
  assert.match(section, /許した接続先（作業役）：`api\.anthropic\.com`/);
  assert.match(section, /許した接続先（check）：なし/);
  assert.match(section, /止めた接続先：`example\.com:443`。止めた書き込み 1 件/);
  assert.match(section, /外で動かしたコマンド 1 件/);
  assert.match(section, /ログイン情報が読める/);
  assert.equal(section.includes("/home/someone"), false);
  const unavailable = formatSandboxSection({
    ...record,
    status: "unavailable",
    reason: "道具がない",
  });
  assert.match(unavailable, /効かないので、いまの守り.*道具がない/);
  // srt の例外の文に入る手元のパスは隠し、直し方のパスと URL は残す（#382）
  const reasonOf = (reason: string) =>
    formatSandboxSection({ ...record, status: "unavailable", reason });
  for (const path of [
    "/home/someone/app/node_modules/x/index.js",
    "file:///Users/someone/app/index.js",
    "C:\\Users\\someone\\app\\index.js",
    "file:///C:/Users/someone/app/index.js",
    join(homedir(), "someone", "index.js"),
  ]) {
    const section = reasonOf(`Cannot find package 'zod' imported from ${path}（#1）`);
    assert.doesNotMatch(section, /someone|index\.js/, path);
    assert.match(section, /'zod' imported from （手元のパス）（#1）/, path);
  }
  const kept = `${srtLoadProblem(null)} ${probeFailureReason(1, "userns")} https://example.com/a/b`;
  assert.ok(reasonOf(kept).includes(kept));
});

test("broadAllowed：誰でも中身を置けるホストを許すと、防げていないことに残す（#348）", () => {
  assert.deepEqual(
    broadAllowed([
      "registry.npmjs.org",
      "github.com",
      "*.githubusercontent.com",
      "x.s3.amazonaws.com",
      "*.blob.core.windows.net",
    ]),
    ["github.com", "*.githubusercontent.com", "*.blob.core.windows.net"],
  );
});

test("srt は任意の peerDependency で、版は SRT_VERSION と同じ（npm の okloom にも開発の lock にも入れない）", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies?.[SRT_PACKAGE], undefined);
  assert.equal(pkg.peerDependencies?.[SRT_PACKAGE], SRT_VERSION);
  assert.equal(pkg.peerDependenciesMeta?.[SRT_PACKAGE]?.optional, true);
  // 開発と CI の lock にも入れない（CI は check のジョブで --no-save で入れる。docs/decisions.md「#348」）
  assert.equal(pkg.devDependencies?.[SRT_PACKAGE], undefined);
});

test("srtLoadProblem：入っていなければ入れ方を、ほかの失敗は元の文を出す", () => {
  const missing = Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" });
  assert.match(
    srtLoadProblem(missing),
    new RegExp(`npm install ${SRT_PACKAGE}@${SRT_VERSION.replaceAll(".", "\\.")}`),
  );
  assert.match(srtLoadProblem(new Error("boom")), /読み込めません: boom/);
});

test("CI は srt を SRT_VERSION の版で入れる（lock の外。版の食い違いを見つける）", () => {
  const ci = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.ok(
    ci.includes(`npm install --no-save --no-audit --no-fund ${SRT_PACKAGE}@${SRT_VERSION}`),
  );
});

test("probeFailureReason：ユーザー名前空間の権限の失敗なら、AppArmor の原因と直し方を添える", () => {
  const userns = probeFailureReason(
    1,
    "apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied\n",
  );
  assert.match(userns, /終了コード 1: apply-seccomp/);
  assert.match(userns, /bwrap-userns-restrict/);
  assert.match(userns, /apparmor_restrict_unprivileged_userns/);
  const other = probeFailureReason(2, "bwrap: something else\n");
  assert.equal(other, "srt でコマンドを起動できません（終了コード 2: bwrap: something else）");
});

test("sandboxOutsideItems：enforce で効いているときだけ、外で動かしたコマンドを承認判定に渡す（#372）", () => {
  const command = { stage: "perf", command: "npm run perf", reason: "設定", denied: [] } as const;
  const record: SandboxRecord = {
    mode: "enforce",
    status: "active",
    platform: "linux",
    reason: null,
    network: [
      { stage: "check", hosts: [] },
      { stage: "perf", hosts: [] },
      { stage: "mutation", hosts: ["registry.npmjs.org"] },
    ],
    writable: [],
    commands: [
      { ...command, status: "outside" },
      { ...command, stage: "check", status: "sandboxed", reason: null },
    ],
    observedHosts: [],
    unverified: [],
  };
  assert.deepEqual(sandboxOutsideItems(record), ["perf: npm run perf（設定）"]);
  assert.deepEqual(sandboxOutsideItems({ ...record, mode: "observe" }), []);
  assert.deepEqual(sandboxOutsideItems({ ...record, status: "unavailable" }), []);
  assert.deepEqual(sandboxOutsideItems(null), []);
  // PR の本文には、動かした段の接続先だけを書く
  const section = formatSandboxSection(record);
  assert.match(section, /許した接続先（性能の比較）/);
  assert.doesNotMatch(section, /ミューテーションの道具/);
});

test("止めた操作は、パスやプロセス名の文字ではなく、違反の文の操作の種類で見分ける（#401）", () => {
  // srt 0.0.83 の文の形。Linux の書き込みと接続は本物の出力（2026-12-24）、macOS は srt のソースと #383 の記録による
  const cases: readonly (readonly [string, "write" | "other" | { host: string }])[] = [
    ["deny openat /out/networkfirewall/x.txt", "write"],
    ["deny openat /out/networkfirewall/a network b/evil.example:443 z.txt", "write"],
    ["deny renameat2 /out/a network evil.example:443", "write"],
    ['deny openat /out/networkfirewall/a (b) "c" network d', "write"],
    ["deny openat /out/x(1) deny(1) network-outbound evil.example:443", "write"],
    ["node(1) deny(1) file-write-create /out/networkfirewall/x", "write"],
    ["node(1) deny(1) file-write-data /out/a network evil.example:443", "write"],
    ["node(1) deny(1) file-write-create /out/network-bind x", "write"],
    [
      "node(1) deny(1) file-write-create /out/x(2) deny(1) network-outbound evil.example:443",
      "write",
    ],
    ["node(1) deny(1) file-read-data /out/a network evil.example:443", "other"],
    // プロセス名に、空白・括弧・deny・network が入る
    ["Google Chrome He(12) deny(1) file-write-create /out/x", "write"],
    ["my (network) tool(12) deny(1) file-write-create /out/x", "write"],
    ["deny network-outbound a(12) deny(1) file-write-create /out/x", "write"],
    ["deny (1) tool(12) deny(1) network-outbound remote:*:80", { host: "remote:*:80" }],
    ["network x(12) deny(1) sysctl-read kern.osversion", "other"],
    // 接続
    ["deny network-outbound example.com:443 (network (x) の理由 /a)", { host: "example.com:443" }],
    ["deny network-outbound 2001:db8::1:80 (理由)", { host: "2001:db8::1:80" }],
    ["node(1) deny(1) network-outbound remote:*:80", { host: "remote:*:80" }],
    ["node(1) deny(1) network-outbound", "other"],
    ["node(1) deny(1) network-outbound /private/tmp/network x.sock", "other"],
    ["node(1) deny(1) network-bind local:*:8080", "other"],
    ["node(1) deny(1) network-inbound local:*:8080", "other"],
    // 1 つに決められない文・読めない文・Okloom の設定では出ない文
    ["a(1) deny(1) network-outbound h:1(2) deny(1) file-write-create /out/x", "other"],
    ["deny http-request GET http://example.com/network x (理由)", "other"],
    ["deny socks-tunnel example.com:443 (refuseOpaqueTunnels)", "other"],
    ["network evil.example:443 /out/x", "other"],
    ["", "other"],
  ];
  for (const [line, expected] of cases) {
    assert.equal(isDeniedWrite(line), expected === "write", line);
    assert.equal(deniedHost(line), typeof expected === "string" ? null : expected.host, line);
  }
});

/** 本物の srt と同じく、違反を全体で最新の 100 件だけ持つ偽の srt。deny は起動の ID の違反を足す */
function fakeSrt(onWrap: (id: string, text: string, deny: (line: string) => void) => void) {
  type Violation = { line: string; encodedCommand?: string };
  type Config = Parameters<Srt["SandboxManager"]["initialize"]>[0];
  const encode = (id: string) => Buffer.from(id).toString("base64");
  let violations: Violation[] = [];
  const listeners = new Set<(all: Violation[]) => void>();
  const configs: Config[] = [];
  /** 起動ごとに渡された、書き込みの許可 */
  const filesystems: (Config["filesystem"] | undefined)[] = [];
  const add = (id: string, line: string): void => {
    violations = [...violations, { line, encodedCommand: encode(id) }].slice(-100);
    for (const listener of listeners) listener([...violations]);
  };
  const ids: string[] = [];
  const srt: Srt = {
    SandboxManager: {
      initialize: async (config) => {
        configs.push(config);
      },
      isSupportedPlatform: () => true,
      checkDependencies: () => ({ warnings: [], errors: [] }),
      wrapWithSandbox: async (_command, _shell, config, _signal, options) => {
        if (options?.commandId !== undefined) {
          filesystems.push(config?.filesystem);
          const id = options.commandId;
          ids.push(id);
          onWrap(id, options.commandText ?? "", (line) => add(id, line));
        }
        return "exit 0";
      },
      registerCommandNetworkLists: () => {},
      unregisterCommandNetworkLists: () => {},
      getSandboxViolationStore: () => ({
        getViolationsForCommand: (id) => violations.filter((v) => v.encodedCommand === encode(id)),
        subscribe: (listener) => {
          listeners.add(listener);
          listener([...violations]);
          return () => listeners.delete(listener);
        },
      }),
      getConfig: () => configs.at(-1),
      updateConfig: () => {},
      cleanupAfterCommand: () => {},
      reset: async () => {},
    },
  };
  return { srt, configs, filesystems, ids, add, listeners };
}
const openFake = (
  srt: Srt,
  platform: NodeJS.Platform,
  settleLimitMs = 60_000,
  allowWrite: string[] = [],
) =>
  openSandbox({
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite, cacheEnv: [], outside: [] },
    worktreeDir: dir,
    projectAbs: dir,
    gitCommonDir: dir,
    packs: [],
    env: claudeEnv,
    platform,
    loadSrt: async () => srt,
    srtVersion: () => SRT_VERSION,
    settleLimitMs,
  });

test("macOS では、中のコマンドの待ち受けを srt の network の中で許し、防げていないことに書く（#372）", async () => {
  for (const [platform, allowed] of [
    ["darwin", true],
    ["linux", undefined],
  ] as const) {
    const fake = fakeSrt(() => {});
    const session = await openFake(fake.srt, platform);
    assert.equal(session.status, "active");
    assert.equal(fake.configs[0]?.network.allowLocalBinding, allowed);
    const { unverified } = session.record();
    assert.equal(unverified.includes(SANDBOX_UNVERIFIED_MACOS), platform === "darwin");
    assert.equal(unverified.includes(SANDBOX_UNVERIFIED_LINUX), platform === "linux");
    await session.close();
    assert.equal(fake.listeners.size, 0);
  }
});

test("srt が持つ 100 件から押し出されても、先に動いた段の記録が残る。無害な操作で埋まっても接続と書き込みを落とさない（#372）", async () => {
  const fake = fakeSrt(() => {});
  const session = await openFake(fake.srt, "linux");
  const run = async (stage: "check" | "perf") => {
    const wrapped = await session.wrapper(stage, dir)?.wrap(`${stage} command`);
    wrapped?.finish();
    return fake.ids.at(-1) ?? "";
  };
  const check = await run("check");
  const write = "node(1) deny(1) file-write-create /outside/x";
  const connect = "deny network-outbound example.com:443 (許していない)";
  for (let i = 0; i < 80; i++) fake.add(check, `node(1) deny(1) sysctl-read a.${i}`);
  fake.add(check, write);
  fake.add(check, connect);
  const perf = await run("perf");
  for (let i = 0; i < 250; i++) fake.add(perf, `node(2) deny(1) sysctl-read b.${i}`);
  // 終わった後に遅れて届いたものも、起動ごとに控える
  fake.add(check, "node(1) deny(1) file-write-create /outside/late");
  await session.close();
  const [first, second] = session.record().commands;
  assert.deepEqual(first?.denied.slice(0, 3), [
    connect,
    write,
    "node(1) deny(1) file-write-create /outside/late",
  ]);
  assert.equal(first?.denied.length, 50);
  assert.equal(second?.denied.length, 50);
  assert.ok(second?.denied.every((line) => line.includes(" b.")));
});

test("許した場所の中の書き込みだけを除く。パスの network・空白・前方だけ同じ名前・.. で取り違えない（#401）", {
  skip:
    process.platform === "win32" &&
    "サンドボックスは Windows では動かず、許した場所を / で始まる形で渡せない",
}, async () => {
  // 一時ディレクトリはいつも書けるので、その外の、ない場所を使う
  const root = "/okloom-test-401/ok network dir";
  const forms = {
    linux: (path: string) => `deny openat ${path}`,
    darwin: (path: string) => `node(1) deny(1) file-write-create ${path}`,
  };
  const inside = [`${root}/x`, `${root}/networkfirewall/a (b) c.txt`, `${root}/a/../b`, root];
  const outside = [
    "/okloom-test-401/networkfirewall/x",
    "/okloom-test-401/other dir/a network evil.example:443",
    "/okloom-test-401/ok",
    "/okloom-test-401/ok network",
    `${root}-alias/x`,
    `${root} 2/x`,
    `${root}/../x`,
    `${root}/../${"ok network dir"}-alias/x`,
    // 許した場所の中の、書き換えさせない場所
    join(realpathSync.native(dir), "hooks", "a network evil.example:443"),
  ];
  for (const platform of ["linux", "darwin"] as const) {
    const fake = fakeSrt(() => {});
    const session = await openFake(fake.srt, platform, 0, [root]);
    await session.wrapper("check", dir)?.wrap("check command");
    const id = fake.ids.at(-1) ?? "";
    const form = forms[platform];
    // 1 つに決められない文は、許した場所の中のパスが入っていても捨てない
    const unclear = `a(1) deny(1) x(2) deny(1) file-write-create ${root}/x`;
    for (const path of [...inside, ...outside]) fake.add(id, form(path));
    fake.add(id, unclear);
    await session.close();
    const denied = session.record().commands[0]?.denied ?? [];
    assert.deepEqual(denied, [...outside.map(form), unclear], platform);
    const section = formatSandboxSection(session.record());
    assert.match(section, new RegExp(`止めた接続先：なし。止めた書き込み ${outside.length} 件`));
  }
});

test("macOS では、印の違反が届くまで待つ。届かなければ、確かめられなかったことを残す（#372）", async () => {
  let marks = 0;
  const late = "node(1) deny(1) file-write-create /outside/late";
  let checkId = "";
  const fake = fakeSrt((id, text, deny) => {
    if (text !== "okloom-sandbox-mark") {
      checkId = id;
      return;
    }
    marks++;
    // 1 つ目の印は届かず、2 つ目の印の前に、先のコマンドの記録が届く
    if (marks === 2) {
      fake.add(checkId, late);
      deny("sh(2) deny(1) file-write-create /mark");
    }
  });
  const session = await openFake(fake.srt, "darwin");
  await session.wrapper("check", dir)?.wrap("check command");
  await session.settle();
  assert.equal(marks, 2);
  assert.deepEqual(session.record().commands[0]?.denied, [late]);
  assert.equal(session.record().commands.length, 1);
  assert.equal(
    session.record().unverified.some((text) => text.includes("読めているか")),
    false,
  );
  marks = 0;
  await session.close();

  const silent = fakeSrt(() => {});
  const never = await openFake(silent.srt, "darwin", 50);
  await never.wrapper("check", dir)?.wrap("check command");
  await never.close();
  assert.ok(never.record().unverified.some((text) => text.includes("読めているか")));
});

test("macOS で印を起こせずに例外になっても、srt を片付け、確かめられなかったことを残す（#461）", async () => {
  const fake = fakeSrt(() => {});
  const manager = fake.srt.SandboxManager;
  const { wrapWithSandbox } = manager;
  let resets = 0;
  manager.reset = async () => void resets++;
  const session = await openFake(fake.srt, "darwin");
  await session.wrapper("check", dir)?.wrap("check command");
  manager.wrapWithSandbox = async (...args) => {
    if (args[4]?.commandText === "okloom-sandbox-mark") throw new Error("起こせない");
    return wrapWithSandbox(...args);
  };
  assert.equal(await session.close(), null);
  assert.equal(resets, 1);
  assert.ok(session.record().unverified.some((text) => text.includes("読めているか")));
});

/** 印のコマンドが本当に動いたときだけ、印の違反を届ける偽の srt */
function markingSrt(place: string) {
  const fake = fakeSrt(() => {});
  const marks: string[] = [];
  const manager = fake.srt.SandboxManager;
  manager.wrapWithSandbox = async (_command, _shell, _config, _signal, options) => {
    if (options?.commandText !== "okloom-sandbox-mark") return "exit 0";
    marks.push(options.commandId ?? "");
    return `echo ran> "${join(place, `mark-${marks.length}`)}"`;
  };
  manager.cleanupAfterCommand = () => {
    const id = marks.at(-1);
    if (id !== undefined && existsSync(join(place, `mark-${marks.length}`))) {
      fake.add(id, "sh(2) deny(1) file-write-create /mark");
    }
  };
  return { srt: fake.srt, marks };
}

test("macOS の印は、close の前に worktree が消えていても動く。起動できなければ、待たずに確かめられなかったことを残す（#407）", async () => {
  const place = mkdtempSync(join(dir, "marks-"));
  const open = (srt: Srt, name: string, gitCommonDir: string) => {
    const worktree = join(place, name);
    mkdirSync(worktree);
    return openSandbox({
      mode: "enforce",
      settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
      worktreeDir: worktree,
      projectAbs: worktree,
      gitCommonDir,
      packs: [],
      env: claudeEnv,
      platform: "darwin",
      loadSrt: async () => srt,
      srtVersion: () => SRT_VERSION,
      settleLimitMs: 60_000,
    });
  };
  const unsettled = (session: Awaited<ReturnType<typeof open>>): boolean =>
    session.record().unverified.some((text) => text.includes("読めているか"));

  const removed = markingSrt(place);
  const session = await open(removed.srt, "removed", place);
  (await session.wrapper("setup", join(place, "removed"))?.wrap("setup"))?.finish();
  rmSync(join(place, "removed"), { recursive: true });
  await session.close();
  assert.equal(removed.marks.length, 1);
  assert.equal(unsettled(session), false);

  const missing = markingSrt(join(place, "nowhere"));
  const never = await open(missing.srt, "missing", join(place, "no-git"));
  (await never.wrapper("setup", join(place, "missing"))?.wrap("setup"))?.finish();
  rmSync(join(place, "no-git"), { recursive: true, force: true });
  await never.close();
  // 起こし直していない
  assert.equal(missing.marks.length, 1);
  assert.equal(unsettled(never), true);
});

test("止めた書き込みの記録がなければ、出力に出た OS のエラーとパスから、書けなかった場所を示す（#407）", {
  skip: process.platform === "win32" && "サンドボックスは Windows では動かない",
}, async () => {
  const home = "/home/someone";
  // 道具や言語ごとに違う形の文
  const output = [
    `Error: EPERM: operation not permitted, mkdir '${home}/.demo-tool'`,
    `PermissionError: [Errno 1] Operation not permitted: '${home}/.cache/demo/a b'`,
    `open ${home}/.local/share/demo/x.db: read-only file system`,
    `\u001b[31mtouch: ${home}/.colored\u001b[0m: Operation not permitted`,
    `Read-only file system (os error 30) at path "${home}/.cargo/.package-cache".`,
    // 道具が自分で書く文（virtualenv・pip）。置き場所の記録が残らない（#420）
    `create: error: argument dest: the destination . is not write-able at ${home}/.cache/pypoetry`,
    `The directory '${home}/.cache/pip' or its parent directory is not owned or is not writable by the current user.`,
    // 書けないエラーではない・家の外・別のパスの途中・家そのもの・家の外に出るパス
    `ENOENT: no such file or directory, open '${home}/.missing'`,
    `cp: /etc/x: Operation not permitted`,
    `rm: /mnt${home}/.other: Operation not permitted`,
    `chmod: ${home}/: Operation not permitted`,
    `rm: ${home}/../else/.x: Operation not permitted`,
  ].join("\n");
  assert.deepEqual(unwritableIn(output, home), [
    `${home}/.demo-tool`,
    `${home}/.cache/demo/a`,
    `${home}/.local/share/demo/x.db`,
    `${home}/.colored`,
    `${home}/.cargo/.package-cache`,
    `${home}/.cache/pypoetry`,
    `${home}/.cache/pip`,
  ]);

  const place = mkdtempSync(join(dir, "output-note-"));
  const log = join(place, "setup.log");
  for (const platform of ["darwin", "linux"] as const) {
    const fake = fakeSrt((_id, text, deny) => {
      if (text === "okloom-sandbox-mark") deny("sh(2) deny(1) file-write-create /mark");
    });
    const session = await openFake(fake.srt, platform);
    (await session.wrapper("setup", dir)?.wrap("setup"))?.finish();
    writeFileSync(
      log,
      `EPERM: operation not permitted, mkdir '${homedir()}/.demo-tool'\nEPERM: operation not permitted, unlink '${join(dir, "inside")}'\n`,
    );
    const note = (await session.failureNote(log))?.text ?? "";
    assert.match(note, /^出力によると.*`~\/\.demo-tool`.*sandbox\.cacheEnv に足す/);
    // 出力は記録に混ぜない
    assert.deepEqual(session.record().commands.at(-1)?.denied, []);
    // 記録があれば、そちらだけを使う
    fake.add(
      fake.ids.at(platform === "darwin" ? -2 : -1) ?? "",
      `deny openat ${homedir()}/.recorded/x`,
    );
    const recorded = (await session.failureNote(log))?.text ?? "";
    assert.match(recorded, /^サンドボックスが、家の.*`~\/\.recorded`/);
    assert.doesNotMatch(recorded, /出力によると|\.demo-tool/);
    await session.close();
  }
});

test("性能の比較：プロジェクトがサブディレクトリにあっても、ベースの worktree の書き込みの許可は作業役の worktree と同じ（#372）", async () => {
  const fake = fakeSrt(() => {});
  // 一時ディレクトリはいつも書けるので、書けるかではなく、srt に渡す許可の一覧を比べる
  const root = join(realpathSync.native(dir), "perf-wrappers");
  const worktree = join(root, "issue-1");
  const base = { worktree: join(root, "issue-1-perf-base") };
  for (const project of [".", join("packages", "app")]) {
    const workDir = join(worktree, project);
    mkdirSync(workDir, { recursive: true });
    mkdirSync(join(base.worktree, project), { recursive: true });
    const session = await openSandbox({
      mode: "enforce",
      settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
      worktreeDir: worktree,
      projectAbs: workDir,
      gitCommonDir: join(root, "git"),
      packs: [],
      env: claudeEnv,
      platform: "linux",
      loadSrt: async () => fake.srt,
      srtVersion: () => SRT_VERSION,
    });
    const perfBase = { ...base, workDir: join(base.worktree, project) };
    const allowOf = async (wrapper: CommandWrapper | null): Promise<string[]> => {
      const wrapped = await wrapper?.wrap("node perf.mjs");
      wrapped?.finish();
      return fake.filesystems.at(-1)?.allowWrite ?? [];
    };
    const perfDir = join(root, "perf-1");
    const { old, new: candidate } = perfWrappers(
      { old: session, new: session },
      perfBase,
      workDir,
      perfDir,
    );
    const allowed = await allowOf(candidate);
    assert.ok(allowed.includes(worktree), allowed.join("\n"));
    // 性能の比較のコマンドは、結果のディレクトリに書ける。隣のログには書けない
    const results = join(perfDir, "results");
    assert.ok(allowed.includes(results), allowed.join("\n"));
    assert.ok(!allowed.includes(perfDir), allowed.join("\n"));
    const expected = allowed.map((path) =>
      path === worktree || path === workDir ? path.replace(worktree, base.worktree) : path,
    );
    for (const [wrapper, needed] of [
      [old, expected],
      [perfBaseWrapper(session, "setup", perfBase), expected.filter((path) => path !== results)],
    ] as const) {
      const actual = await allowOf(wrapper);
      assert.deepEqual(
        needed.filter((path) => !actual.includes(path)),
        [],
        `${project}：ベースの側だけ書けない場所があります\n${actual.join("\n")}`,
      );
    }
    await session.close();
  }
});

const DIFFERENT = "0.0.99";
/** 版と読み込み方を決めて開く（#382） */
const openWith = (options: {
  readonly version: string | null;
  readonly load?: () => Promise<Srt>;
  readonly mode?: "observe" | "enforce" | "off";
  readonly platform?: NodeJS.Platform;
  readonly deny?: readonly string[];
  readonly releaseLimitMs?: number;
}) =>
  openSandbox({
    mode: options.mode ?? "enforce",
    settings: { allow: [], deny: options.deny ?? [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: dir,
    projectAbs: dir,
    gitCommonDir: dir,
    packs: [],
    env: claudeEnv,
    platform: options.platform ?? "linux",
    loadSrt: options.load ?? (async () => fakeSrt(() => {}).srt),
    srtVersion: () => options.version,
    settleLimitMs: 50,
    ...(options.releaseLimitMs === undefined ? {} : { releaseLimitMs: options.releaseLimitMs }),
  });
/** 一部の関数を差し替えた偽の srt */
const brokenSrt = (over: Record<string, unknown>) => async (): Promise<Srt> =>
  ({ SandboxManager: { ...fakeSrt(() => {}).srt.SandboxManager, ...over } }) as unknown as Srt;
const versionTexts = (record: SandboxRecord): string[] =>
  record.unverified.filter((text) => text.includes(SRT_VERSION));

test("srt の版が確かめた版と違うか読み取れなければ、包み続けて、入っている版・確かめた版・入れ直すコマンドを残す（#382）", async () => {
  for (const platform of ["linux", "darwin"] as const) {
    for (const mode of ["enforce", "observe"] as const) {
      for (const version of [DIFFERENT, null, SRT_VERSION]) {
        const label = `${platform} ${mode} ${version}`;
        const session = await openWith({ version, mode, platform });
        const record = session.record();
        assert.equal(session.status, "active", label);
        assert.notEqual(session.wrapper("check", dir), null, label);
        assert.deepEqual(record.srt, { version, required: SRT_VERSION }, label);
        const texts = versionTexts(record);
        assert.equal(texts.length, version === SRT_VERSION ? 0 : 1, label);
        // observe と、版が同じときは人に回さない
        assert.deepEqual(sandboxUnverifiedItems(record), mode === "enforce" ? texts : [], label);
        if (version !== SRT_VERSION) {
          assert.match(texts[0] ?? "", version === null ? /版を読み取れません/ : /0\.0\.99 で/);
          assert.ok(texts[0]?.includes(`npm install ${SRT_PACKAGE}@${SRT_VERSION}`), label);
          assert.ok(formatSandboxSection(record).includes(texts[0] ?? "-"), label);
        }
        await session.close();
      }
    }
  }
  assert.equal(srtVersionProblem(null), null);
  assert.deepEqual(sandboxUnverifiedItems(null), []);
});

test("srt を使おうとしていなければ、版が違っても記録せず、人に回さない（#382）", async () => {
  const missing = Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" });
  const cases = {
    off: { version: DIFFERENT, mode: "off" },
    "Windows のネイティブ": { version: DIFFERENT, platform: "win32" },
    "srt がない": { version: null, load: () => Promise.reject(missing) },
    道具が足りない: {
      version: DIFFERENT,
      load: brokenSrt({ checkDependencies: () => ({ warnings: [], errors: ["socat"] }) }),
    },
  } as const;
  for (const [label, options] of Object.entries(cases)) {
    const session = await openWith(options);
    const record = session.record();
    assert.equal(session.status, label === "off" ? "off" : "unavailable", label);
    assert.equal("srt" in record, false, label);
    assert.deepEqual(versionTexts(record), [], label);
    assert.deepEqual(sandboxUnverifiedItems(record), [], label);
  }
});

test("srt が例外になれば効かないとし、違う版の enforce だけ人に回す。次に開くサンドボックスには残らない（#382）", async () => {
  const fail = () => {
    throw new Error("形が違う");
  };
  const loads: Record<string, () => Promise<Srt>> = {
    読み込み: async () => fail(),
    部品がない: () =>
      Promise.reject(Object.assign(new Error("zod"), { code: "ERR_MODULE_NOT_FOUND" })),
    "SandboxManager がない": async () => ({}) as Srt,
    関数がない: brokenSrt({ registerCommandNetworkLists: undefined }),
    checkDependencies: brokenSrt({ checkDependencies: fail }),
    initialize: brokenSrt({ initialize: fail }),
    getSandboxViolationStore: brokenSrt({ getSandboxViolationStore: fail }),
    wrapWithSandbox: brokenSrt({ wrapWithSandbox: fail }),
    起動できない: brokenSrt({ wrapWithSandbox: async () => "exit 3" }),
    片付けも例外: brokenSrt({ wrapWithSandbox: fail, reset: fail }),
  };
  for (const [name, load] of Object.entries(loads)) {
    for (const version of [DIFFERENT, SRT_VERSION]) {
      for (const mode of ["enforce", "observe"] as const) {
        const label = `${name} ${version} ${mode}`;
        const session = await openWith({ version, mode, load });
        const record = session.record();
        assert.equal(session.status, "unavailable", label);
        assert.equal(session.wrapper("check", dir), null, label);
        assert.notEqual(record.reason, null, label);
        assert.deepEqual(record.srt, { version, required: SRT_VERSION }, label);
        assert.equal(
          sandboxUnverifiedItems(record).length,
          version === DIFFERENT && mode === "enforce" ? 1 : 0,
          label,
        );
        const next = await openWith({ version: SRT_VERSION, mode });
        assert.equal(next.status, "active", `${label} の次`);
        assert.deepEqual(versionTexts(next.record()), [], `${label} の次`);
        await next.close();
      }
    }
  }
});

test("並べて動かしている間に、後から開いた方が使えなくても、先に開いた方の srt は片付けない（#382）", async () => {
  let resets = 0;
  const load = brokenSrt({
    updateConfig: () => {
      throw new Error("形が違う");
    },
    getConfig: () => ({ network: {}, filesystem: {} }),
    reset: async () => {
      resets++;
    },
  });
  const first = await openWith({ version: DIFFERENT, load });
  const second = await openWith({ version: DIFFERENT, load, deny: ["example.com"] });
  assert.equal(first.status, "active");
  assert.equal(second.status, "unavailable");
  assert.equal(resets, 0);
  await first.close();
  assert.equal(resets, 1);
});

test("記録し直しの間に止めた接続は、規則 sandbox_unverified で人に回す。書き込みだけなら示すだけ（#383）", async () => {
  const session = await openWith({ version: SRT_VERSION });
  const wrapper = session.wrapper("check", dir, { rerecord: true });
  (await wrapper?.wrap("node rounds"))?.finish();
  (await session.wrapper("check", dir)?.wrap("npm test"))?.finish();
  const plain = session.record();
  assert.deepEqual(
    plain.commands.map((c) => [c.command, c.rerecord, c.unrouted]),
    [
      ["node rounds", true, undefined],
      ["npm test", undefined, undefined],
    ],
  );
  assert.deepEqual(sandboxUnverifiedItems(plain), []);
  // 後のコマンドがあっても、数は記録し直しに足す
  session.unrouted(2);
  const unrouted = session.record();
  // 数を読めなければ、0 とみなさずに人に回す
  session.unrouted(null);
  const unreadable = sandboxUnverifiedItems(session.record());
  assert.equal(unreadable.length, 1);
  assert.match(unreadable[0] ?? "", /確かめられませんでした/);
  session.unrouted(0);
  assert.deepEqual(sandboxUnverifiedItems(session.record()), []);
  await session.close();
  assert.deepEqual(
    unrouted.commands.map((c) => c.unrouted),
    [2, undefined],
  );
  for (const mode of ["enforce", "observe"] as const) {
    const items = sandboxUnverifiedItems({ ...unrouted, mode });
    assert.equal(items.length, 1, mode);
    assert.match(items[0] ?? "", /送信 2 件/, mode);
  }

  const denied = (index: number, lines: string[], mode: "enforce" | "observe" = "enforce") => ({
    ...plain,
    mode,
    commands: plain.commands.map((c, i) => (i === index ? { ...c, denied: lines } : c)),
  });
  const host = "deny network-outbound example.com:443";
  assert.match(sandboxUnverifiedItems(denied(0, [host])).join(), /example\.com:443/);
  // observe では止めていない。記録し直しでないコマンドの接続は、検証ゲートの合否に出る
  assert.deepEqual(sandboxUnverifiedItems(denied(0, [host], "observe")), []);
  assert.deepEqual(sandboxUnverifiedItems(denied(1, [host])), []);
  // macOS の記録に入る、止めても道具が動く操作と、書き込みだけでは人に回さない
  const quiet = denied(0, [
    "node(1) deny(1) sysctl-read kern.iossupportversion",
    "node(1) deny(1) file-write-create /Users/x/.npm",
  ]);
  assert.deepEqual(sandboxUnverifiedItems(quiet), []);
  const section = formatSandboxSection(quiet);
  assert.match(section, /現在の動作の記録し直しの間に止めた接続先：なし。止めた書き込み 1 件/);
  assert.doesNotMatch(section, /\/Users\/x/);
});

test("macOS の enforce で記録し直した後、印を起動できないか、上限まで届かなければ人に回す。届けば回さない（#407）", async () => {
  const place = mkdtempSync(join(dir, "rerecord-marks-"));
  /** 記録し直しを 1 回動かし、終わった後に settle を呼んだときの、人に回す理由と防げていないこと */
  const run = async (
    name: string,
    options: {
      readonly arrives: boolean;
      readonly startable?: false;
      readonly platform?: "linux";
      readonly mode?: "observe";
      readonly rerecord?: false;
    },
  ) => {
    const git = join(place, name);
    mkdirSync(git);
    const { srt, marks } = markingSrt(options.arrives ? place : join(place, "nowhere"));
    const session = await openSandbox({
      mode: options.mode ?? "enforce",
      settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
      worktreeDir: dir,
      projectAbs: dir,
      gitCommonDir: git,
      packs: [],
      env: claudeEnv,
      platform: options.platform ?? "darwin",
      loadSrt: async () => srt,
      srtVersion: () => SRT_VERSION,
      settleLimitMs: options.startable === false ? 60_000 : 50,
    });
    const extra = options.rerecord === false ? {} : { rerecord: true as const };
    (await session.wrapper("check", dir, extra)?.wrap("node rounds"))?.finish();
    if (options.startable === false) rmSync(git, { recursive: true });
    await session.settle();
    const items = sandboxUnverifiedItems(session.record());
    await session.close();
    return { items, marks: marks.length };
  };
  const late = await run("late", { arrives: false });
  const dead = await run("dead", { arrives: false, startable: false });
  assert.ok(late.marks >= 1);
  // settle と close で 1 回ずつ。起こし直していない
  assert.equal(dead.marks, 2);
  for (const { items } of [late, dead]) {
    assert.equal(items.length, 1);
    assert.match(items[0] ?? "", /止めた接続があったかを確かめられませんでした（macOS のログ/);
  }
  // 届いた普通の回・記録し直しのない回・印を使わない observe と Linux では回さない
  assert.deepEqual((await run("arrived", { arrives: true })).items, []);
  assert.deepEqual((await run("plain", { arrives: false, rerecord: false })).items, []);
  assert.deepEqual((await run("observe", { arrives: false, mode: "observe" })).items, []);
  assert.deepEqual((await run("linux", { arrives: false, platform: "linux" })).items, []);
});

test("macOS の印より後に動かした記録し直しは、もう一度印が届くまで、確かめられていないとする（#407）", async () => {
  const { srt } = markingSrt(mkdtempSync(join(dir, "later-marks-")));
  const session = await openFake(srt, "darwin");
  const rerecord = async () =>
    (await session.wrapper("check", dir, { rerecord: true })?.wrap("node rounds"))?.finish();
  await rerecord();
  await session.settle();
  await rerecord();
  assert.deepEqual(
    session.record().commands.map((c) => c.unsettled),
    [undefined, true],
  );
  assert.equal(sandboxUnverifiedItems(session.record()).length, 1);
  await session.settle();
  assert.deepEqual(sandboxUnverifiedItems(session.record()), []);
  await session.close();
});

test("macOS の本物の記録から、接続先が読めた接続だけを人に回す。ふつうの動きと同じ記録では回さない（#383）", () => {
  // srt 0.0.83 の macOS で、サンドボックスの中のコマンドごとに残った記録（2026-12-23）
  const noise = [
    "node(1) deny(1) sysctl-read kern.iossupportversion",
    "node(1) deny(1) mach-lookup com.apple.SystemConfiguration.DNSConfiguration",
    "node(1) deny(1) system-info net.link.addr",
  ];
  const cases: readonly (readonly [string, readonly string[], string | null])[] = [
    [
      "プロキシ",
      [
        "deny network-outbound example.com:443 (Okloom のサンドボックスで許していない接続先)",
        ...noise,
      ],
      "example.com:443",
    ],
    ["IPv6 の直接の接続", ["node(1) deny(1) network-outbound remote:*:80"], "remote:*:80"],
    ["自分のサーバー", [...noise, "node(1) deny(1) network-outbound"], null],
    ["名前の解決だけ（見分けられない）", noise, null],
    ["IPv4 の直接の接続（見分けられない）", [], null],
  ];
  for (const [label, denied, host] of cases) {
    const items = sandboxUnverifiedItems({
      mode: "enforce",
      status: "active",
      platform: "darwin",
      reason: null,
      srt: { version: SRT_VERSION, required: SRT_VERSION },
      network: [],
      writable: [],
      commands: [
        { stage: "check", command: "x", status: "sandboxed", reason: null, denied, rerecord: true },
      ],
      observedHosts: [],
      unverified: [],
    });
    assert.equal(items.length, host === null ? 0 : 1, label);
    if (host !== null) {
      assert.ok(items[0]?.includes(host), label);
      // 版の問題の文と区別できる
      assert.match(items[0] ?? "", /^現在の動作の記録し直しの間に/);
    }
  }
});

/** コミットのあるリポジトリと、その worktree を作る */
function repoWithWorktree(name: string): { repo: string; common: string; worktree: string } {
  const root = join(realpathSync.native(dir), name);
  const repo = join(root, "repo");
  const worktree = join(root, "wt");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]): void => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=okloom-test", "-c", "user.email=okloom-test@example.invalid", ...args],
      { cwd: repo, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "--quiet");
  git("commit", "--quiet", "--allow-empty", "-m", "初期");
  git("worktree", "add", "--quiet", "--detach", worktree);
  return { repo, common: join(repo, ".git"), worktree };
}

/** 偽の srt で開き、段のコマンドを包んだときに srt へ渡した書き込みの許可を返す */
async function filesystemOf(options: {
  readonly name: string;
  readonly mode?: "observe" | "enforce";
  readonly stage: "worker" | "evaluator" | "check";
  readonly env?: NodeJS.ProcessEnv;
  /** 同じ場所の、別の書き方のパスにして渡す */
  readonly spell?: (path: string) => string;
  readonly sessionId?: string;
}) {
  const spell = options.spell ?? ((path) => path);
  const { common, worktree } = repoWithWorktree(options.name);
  const fake = fakeSrt(() => {});
  const runDir = join(common, "okloom", "runs", "run-1");
  mkdirSync(runDir, { recursive: true });
  const session = await openSandbox({
    mode: options.mode ?? "enforce",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: spell(worktree),
    projectAbs: spell(worktree),
    gitCommonDir: spell(common),
    packs: [],
    env: options.env ?? claudeEnv,
    runDir: spell(runDir),
    platform: "linux",
    loadSrt: async () => fake.srt,
    srtVersion: () => SRT_VERSION,
  });
  const wrapped = await session
    .wrapper(options.stage, spell(worktree))
    ?.wrap("true", options.sessionId === undefined ? {} : { sessionId: options.sessionId })
    .catch(async (error: unknown) => {
      await session.close();
      throw error;
    });
  const claudeTmpdir = wrapped?.env?.CLAUDE_CODE_TMPDIR ?? null;
  const claudeTmpdirMade = claudeTmpdir !== null && existsSync(claudeTmpdir);
  wrapped?.finish();
  const claudeTmpdirLeft = claudeTmpdir !== null && existsSync(claudeTmpdir);
  await session.close();
  const filesystem = fake.filesystems.at(-1);
  assert.ok(filesystem !== undefined);
  return {
    filesystem,
    common,
    worktree,
    hookRecords: join(runDir, "hooks"),
    claudeTmpdir,
    claudeTmpdirMade,
    claudeTmpdirLeft,
  };
}

test("claude の段で書ける場所は、その起動が使う所だけ。ほかの実行の記録・直下・設定の場所は許さず、要る場所は先に作る（#441）", async () => {
  for (const [name, env, claudeDir] of [
    ["claude-config", claudeEnv, join(realpathSync.native(dir), "claude-config")],
    [
      "claude-other",
      { CLAUDE_CONFIG_DIR: join(dir, "other-config") },
      join(realpathSync.native(dir), "other-config"),
    ],
  ] as const) {
    for (const stage of ["worker", "evaluator"] as const) {
      mkdirSync(claudeDir, { recursive: true });
      const sessionId = "0b0e7c1e-0000-4000-8000-000000000001";
      const { filesystem, worktree, ...claude } = await filesystemOf({
        name: `${name}-${stage}`,
        stage,
        env,
        sessionId,
      });
      const inside = filesystem.allowWrite.filter((path) => path.startsWith(claudeDir + sep));
      const slug = realpathSync.native(worktree).replace(/[^A-Za-z0-9]/g, "-");
      assert.deepEqual(
        inside,
        [
          ...(slug.length <= 200 ? [join("projects", slug)] : []),
          join("session-env", sessionId),
        ].map((n) => join(claudeDir, n)),
      );
      // claude の一時ファイルは起動ごとの場所に向け、終わったら消す
      assert.ok(
        claude.claudeTmpdir !== null &&
          filesystem.allowWrite.some((path) => claude.claudeTmpdir?.startsWith(path + sep)),
        String(claude.claudeTmpdir),
      );
      assert.equal(claude.claudeTmpdirMade, true);
      assert.equal(claude.claudeTmpdirLeft, false);
      // ふだんの claude の一時ファイルの場所は、許した一時ディレクトリの中でも書かせない
      if (process.getuid !== undefined) {
        const usual = join(realpathSync.native("/tmp"), `claude-${process.getuid()}`);
        assert.ok(filesystem.denyWrite.includes(usual), JSON.stringify(filesystem.denyWrite));
      }
      for (const path of inside) assert.ok(existsSync(path), path);
      // 家の直下のファイルも許さない
      assert.equal(
        filesystem.allowWrite.some((path) => path.endsWith(".claude.json")),
        false,
      );
    }
  }
  const { filesystem, claudeTmpdir } = await filesystemOf({ name: "claude-check", stage: "check" });
  assert.equal(claudeTmpdir, null);
  assert.equal(
    filesystem.allowWrite.some((path) => path.includes("claude-config")),
    false,
  );
});

test("claude の起動の場所がリンクかディレクトリでなければ、許さずに ClaudePlaceError で止める。利用者のものの入った場所と、親がリンクの場所は使わない（#441）", async () => {
  const real = realpathSync.native(dir);
  const sessionId = "0b0e7c1e-0000-4000-8000-000000000002";
  const slugOf = (name: string): string => join(real, name, "wt").replace(/[^A-Za-z0-9]/g, "-");
  const allowed = async (name: string, claudeDir: string, mode: "enforce" | "observe") => {
    const { filesystem, worktree } = await filesystemOf({
      name,
      stage: "worker",
      env: { CLAUDE_CONFIG_DIR: claudeDir },
      sessionId,
      mode,
    });
    assert.equal(realpathSync.native(worktree).replace(/[^A-Za-z0-9]/g, "-"), slugOf(name));
    return filesystem.allowWrite;
  };

  const target = join(real, "elsewhere");
  mkdirSync(target);
  for (const [name, place, replace] of [
    ["pl-a", (n: string) => join("projects", slugOf(n)), "link"],
    ["pl-b", () => join("session-env", sessionId), "link"],
    ["pl-c", (n: string) => join("projects", slugOf(n)), "dangling"],
    ["pl-d", (n: string) => join("projects", slugOf(n)), "file"],
    // observe は止めないので、起動もやめない
    ["pl-e", (n: string) => join("projects", slugOf(n)), "observe"],
  ] as const) {
    const home = join(real, `claude-${name}`);
    const path = join(home, place(name));
    mkdirSync(dirname(path), { recursive: true });
    if (replace === "file") writeFileSync(path, "");
    else symlinkSync(replace === "dangling" ? join(real, "nowhere") : target, path, "junction");
    if (replace === "observe") await allowed(name, home, "observe");
    else await assert.rejects(allowed(name, home, "enforce"), ClaudePlaceError, name);
  }
  assert.deepEqual(readdirSync(target), []);
  assert.equal(existsSync(join(real, "nowhere")), false);

  const used = join(real, "claude-used");
  const memory = join(used, "projects", slugOf("used"), "memory");
  mkdirSync(memory, { recursive: true });
  const withMemory = await allowed("used", used, "enforce");
  assert.deepEqual(
    withMemory.filter((path) => path.startsWith(used + sep)),
    [join(used, "session-env", sessionId)],
  );

  const moved = join(real, "claude-moved");
  mkdirSync(moved);
  mkdirSync(join(real, "my-projects"));
  symlinkSync(join(real, "my-projects"), join(moved, "projects"), "junction");
  const withMoved = await allowed("moved", moved, "enforce");
  assert.deepEqual(
    withMoved.filter(
      (path) => path.startsWith(join(real, "my-projects")) || path.includes("projects"),
    ),
    [],
  );
  assert.deepEqual(readdirSync(join(real, "my-projects")), []);
});

test("前の起動で作った場所が、次の起動の前にリンクに置き換わっていたら、起動せずに止める（#441）", async () => {
  const real = realpathSync.native(dir);
  const home = join(real, "claude-swapped");
  const worktree = join(real, "swapped", "wt");
  mkdirSync(join(real, "swapped", "git"), { recursive: true });
  mkdirSync(worktree);
  const place = join(home, "projects", worktree.replace(/[^A-Za-z0-9]/g, "-"));
  const target = join(real, "swapped-target");
  mkdirSync(target);
  const fake = fakeSrt(() => {});
  const session = await openSandbox({
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: worktree,
    projectAbs: worktree,
    gitCommonDir: join(real, "swapped", "git"),
    packs: [],
    env: { CLAUDE_CONFIG_DIR: home },
    platform: "linux",
    loadSrt: async () => fake.srt,
    srtVersion: () => SRT_VERSION,
  });
  try {
    const launch = (stage: "worker" | "evaluator", sessionId: string) =>
      session.wrapper(stage, worktree)?.wrap("true", { sessionId });
    (await launch("worker", "s-1"))?.finish();
    // 中身が増えていても、自分が作った場所なら次の起動でも使う
    writeFileSync(join(place, "s-1.jsonl"), "{}\n");
    (await launch("evaluator", "s-2"))?.finish();
    assert.ok(fake.filesystems.at(-1)?.allowWrite.includes(place));
    const before = fake.filesystems.length;
    rmSync(place, { recursive: true });
    symlinkSync(target, place, "junction");
    await assert.rejects(async () => launch("evaluator", "s-3"), ClaudePlaceError);
    assert.equal(fake.filesystems.length, before);
  } finally {
    await session.close();
  }
});

test("ふだんの claude の一時ファイルの場所は、なければ作り、ほかの人のもの・行き先のないリンク・ファイルなら使わない（#441）", () => {
  const real = realpathSync.native(dir);
  const uid = lstatSync(real).uid;
  const base = (name: string): string => join(real, `temps-${name}`);
  const of = (name: string, id = uid) => claudeTempDirs([base(name)], id, true);
  const place = (name: string, id = uid): string => join(base(name), `claude-${id}`);

  assert.deepEqual(claudeTempDirs([base("none")], uid, false), [place("none")]);
  assert.equal(existsSync(base("none")), false);
  assert.deepEqual(of("new"), [place("new")]);
  assert.ok(existsSync(place("new")));

  for (const name of ["link", "dangling", "file", "other"]) mkdirSync(base(name));
  mkdirSync(join(real, "temps-target"));
  symlinkSync(join(real, "temps-target"), place("link"), "junction");
  assert.deepEqual(of("link"), [join(real, "temps-target")]);
  symlinkSync(join(real, "temps-nowhere"), place("dangling"), "junction");
  assert.deepEqual(of("dangling"), []);
  assert.equal(existsSync(join(real, "temps-nowhere")), false);
  writeFileSync(place("file"), "");
  assert.deepEqual(of("file"), []);
  // 持ち主が、渡した利用者と違う
  mkdirSync(place("other", uid + 1));
  assert.deepEqual(of("other", uid + 1), []);
  // 作れない場所でも投げない
  assert.deepEqual(claudeTempDirs([join(place("file"), "sub")], uid, true), []);
});

test("claude の会話の記録が残ったかを、場所の名前に頼らずに起動の ID で確かめる（#441）", () => {
  const home = join(dir, "claude-transcripts");
  const env = { CLAUDE_CONFIG_DIR: home };
  assert.equal(transcriptSaved(env, "a"), false);
  mkdirSync(join(home, "projects", "some-other-name"), { recursive: true });
  writeFileSync(join(home, "projects", "some-other-name", "a.jsonl"), "{}\n");
  assert.equal(transcriptSaved(env, "a"), true);
  assert.equal(transcriptSaved(env, "b"), false);
});

/** root の、同じ場所を指す別の書き方。この OS とファイルシステムで使えるものだけ */
function otherSpellings(root: string): [string, string][] {
  const link = `${root}-link`;
  symlinkSync(root, link, "junction");
  const found: [string, string][] = [["リンク", link]];
  const upper = join(dirname(root), basename(root).toUpperCase());
  if (existsSync(upper)) found.push(["大文字小文字", upper]);
  if (process.platform === "win32") {
    const result = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${root}") do @echo %~sI`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
    });
    const short = result.stdout.trim();
    // 短い名前を作らない設定のドライブでは、長い名前のまま返る
    if (short !== "" && short !== root) found.push(["短い名前", short]);
  }
  return found;
}

test("渡したパスの書き方（リンク・短い名前・大文字小文字）が違っても、書ける場所と書かせない場所は変わらない", async () => {
  const name = "other spellings";
  const root = join(realpathSync.native(dir), name);
  const claudeDir = join(root, "claude");
  // まだない Claude Code の場所でも、親の書き方をそろえる
  const expected = await filesystemOf({
    name,
    stage: "worker",
    env: { CLAUDE_CONFIG_DIR: claudeDir },
  });
  assert.ok(expected.filesystem.denyWrite.includes(join(expected.worktree, ".git")));
  for (const [label, other] of otherSpellings(root)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    const { filesystem } = await filesystemOf({
      name,
      stage: "worker",
      env: { CLAUDE_CONFIG_DIR: join(other, "claude") },
      spell: (path) => join(other, relative(root, path)),
    });
    assert.deepEqual(filesystem, expected.filesystem, label);
  }
});

test("claude が hook の前に作るディレクトリを先に作る。書き込みは許さない", async () => {
  const { filesystem } = await filesystemOf({
    name: "plugin-data",
    stage: "worker",
    env: { CLAUDE_CONFIG_DIR: join(dir, "plugin-config") },
  });
  assert.ok(existsSync(join(dir, "plugin-config", "plugins", "data", "okloom-inline")));
  assert.equal(
    filesystem.allowWrite.some((path) => path.includes("plugins")),
    false,
  );
});

test("git の共通ディレクトリで書ける場所は、コミットに要る所と、自分の worktree の分だけ", async () => {
  const { filesystem, common, worktree, hookRecords } = await filesystemOf({
    name: "git-writable",
    stage: "worker",
  });
  const inside = filesystem.allowWrite.filter((path) => path.startsWith(common));
  assert.deepEqual(
    inside.sort(),
    [
      join(common, "logs", "refs", "heads", "okloom"),
      join(common, "objects"),
      // 実行記録のうち、hook の記録だけ（#439）
      hookRecords,
      join(common, "refs", "heads", "okloom"),
      join(common, "worktrees", "wt"),
    ].sort(),
  );
  for (const path of [
    join(common, "objects", "pack"),
    join(common, "objects", "info"),
    join(worktree, ".git"),
    join(common, "worktrees", "wt", "commondir"),
    join(common, "worktrees", "wt", "gitdir"),
    join(common, "worktrees", "wt", "config.worktree"),
    // ランナーの git の一時ファイル（#446）
    join(common, "okloom", "tmp"),
  ]) {
    assert.ok(filesystem.denyWrite.includes(path), path);
  }
  // 検証ゲートのコマンドには、実行記録の場所を許さない
  const check = await filesystemOf({ name: "git-writable-check", stage: "check" });
  assert.deepEqual(
    check.filesystem.allowWrite.filter((path) => path.startsWith(join(check.common, "okloom"))),
    [],
  );
});

test("observe は書き込みを制限せず、記録だけを残す", async () => {
  const { filesystem } = await filesystemOf({
    name: "observe-fs",
    stage: "worker",
    mode: "observe",
  });
  assert.equal(filesystem.disabled, true);
});

test("Linux の enforce で、okloom を動かしたディレクトリが書ける場所の中にあれば、人に回す", async () => {
  const outside = join(process.cwd(), "somewhere");
  for (const [platform, mode, cwd, flagged] of [
    ["linux", "enforce", dir, true],
    ["linux", "enforce", outside, false],
    ["linux", "observe", dir, false],
    ["darwin", "enforce", dir, false],
  ] as const) {
    const session = await openSandbox({
      mode,
      settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
      worktreeDir: dir,
      projectAbs: dir,
      gitCommonDir: dir,
      packs: [],
      env: claudeEnv,
      platform,
      cwd,
      loadSrt: async () => fakeSrt(() => {}).srt,
      srtVersion: () => SRT_VERSION,
      settleLimitMs: 50,
    });
    const record = session.record();
    await session.close();
    const label = `${platform} ${mode} ${cwd}`;
    assert.equal(record.cwdWritable, flagged ? true : undefined, label);
    assert.equal(sandboxUnverifiedItems(record).includes(SANDBOX_CWD_WRITABLE), flagged, label);
  }
});

const LOCK_WITH_BROWSER = JSON.stringify({ packages: { "node_modules/playwright-core": {} } });
/** lock ファイルだけのプロジェクト */
const lockedProject = (name: string, files: Record<string, string>): string => {
  const project = join(realpathSync.native(dir), name);
  mkdirSync(project, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(project, file), content);
  return project;
};

const locksOf = (project: string) => readLockFiles(loadPacks(), lockReaderOf(project));

test("依存のキャッシュ：使っているパックの置き場所と sandbox.cacheEnv を移す。使っていないパックとブラウザは足さない（#407）", () => {
  const planOf = (project: string, options: Partial<Parameters<typeof cachePlan>[0]> = {}) =>
    cachePlan({
      locks: locksOf(project),
      packs: loadPacks(),
      cacheEnv: [],
      allowed: [],
      env: {},
      platform: "linux",
      ...options,
    });
  const names = (plan: ReturnType<typeof cachePlan>) =>
    plan.moved.map((v) => `${v.env}:${v.share}`);
  const none = planOf(lockedProject("cache-none", {}), { cacheEnv: ["CARGO_HOME"] });
  assert.deepEqual(names(none), ["CARGO_HOME:copy"]);
  assert.deepEqual(none.fixedEnv, {});
  const uv = planOf(lockedProject("cache-uv", { "uv.lock": "" }), { cacheEnv: ["UV_CACHE_DIR"] });
  assert.deepEqual(names(uv), ["UV_CACHE_DIR:copy", "UV_TOOL_DIR:copy"]);
  assert.deepEqual(uv.fixedEnv, { UV_LINK_MODE: "copy" });
  const npm = lockedProject("cache-npm", { "package-lock.json": "{}" });
  assert.deepEqual(names(planOf(npm)), ["npm_config_cache:copy"]);
  assert.deepEqual(baseSetupHosts(locksOf(npm), loadPacks()), []);
  const web = lockedProject("cache-web", { "package-lock.json": LOCK_WITH_BROWSER });
  assert.deepEqual(names(planOf(web)), ["npm_config_cache:copy", "PLAYWRIGHT_BROWSERS_PATH:link"]);
  assert.deepEqual(baseSetupHosts(locksOf(web), loadPacks()), ["storage.googleapis.com"]);
  assert.ok(registryHosts(locksOf(web), loadPacks()).includes("cdn.playwright.dev"));
  assert.ok(!registryHosts(locksOf(web), loadPacks()).includes("storage.googleapis.com"));
  // パスでない値（node_modules の中に置く PLAYWRIGHT_BROWSERS_PATH=0 など）は、利用者の指定のまま
  assert.deepEqual(names(planOf(web, { env: { PLAYWRIGHT_BROWSERS_PATH: "0" } })), [
    "npm_config_cache:copy",
  ]);
});

test("依存のキャッシュ：設定の sandbox.allowWrite が利用者の場所を許している道具だけ、移さない（#407）", {
  skip: process.platform === "win32" && "サンドボックスは Windows では動かない",
}, () => {
  const project = lockedProject("cache-allowed", { "uv.lock": "" });
  const own = join(realpathSync.native(dir), "own-uv");
  const plan = cachePlan({
    locks: locksOf(project),
    packs: loadPacks(),
    cacheEnv: [],
    allowed: [own],
    env: { UV_CACHE_DIR: join(own, "cache") },
    platform: "linux",
  });
  assert.deepEqual(plan.user, ["UV_CACHE_DIR"]);
  assert.deepEqual(
    plan.moved.map((v) => v.env),
    ["UV_TOOL_DIR"],
  );
});

test("範囲：作業役の前の setup の後は元に書けず、範囲の中で置き場所を分け合い、外で動かす段でも移す。閉じると消す（#407）", async () => {
  const fake = fakeSrt(() => {});
  const project = lockedProject("cache-scope", { "package-lock.json": LOCK_WITH_BROWSER });
  const openIn = (keepCache: boolean, reuseCache = false) =>
    openSandbox({
      mode: "enforce",
      settings: { allow: [], deny: [], allowWrite: [], cacheEnv: ["DEMO_CACHE"], outside: ["e2e"] },
      worktreeDir: project,
      projectAbs: project,
      gitCommonDir: join(dir, "git"),
      packs: loadPacks(),
      // 利用者の本物のブラウザの場所を見ない
      env: {
        ...claudeEnv,
        PLAYWRIGHT_BROWSERS_PATH: join(dir, "no-browsers"),
        XDG_RUNTIME_DIR: join(dir, "user-runtime"),
      },
      platform: "linux",
      loadSrt: async () => fake.srt,
      srtVersion: () => SRT_VERSION,
      keepCache,
      reuseCache,
    });
  const root = `${project}-cache`;
  const session = await openIn(true);
  const wrap = async (wrapper: CommandWrapper | null) => {
    const wrapped = await wrapper?.wrap("command");
    assert.ok(wrapped);
    return { ...wrapped, place: wrapped.env.DEMO_CACHE ?? "", files: fake.filesystems.at(-1) };
  };

  const base = session.scope("base-setup");
  const setup = await wrap(base.wrapper("setup", project));
  assert.equal(setup.place, join(root, "use-1", "DEMO_CACHE"));
  assert.ok(setup.files?.allowWrite.includes(join(root, "use-1")));
  writeFileSync(join(setup.place, "a.txt"), "元");
  setup.finish();
  base.release();

  const gate = session.scope("group");
  const first = await wrap(gate.wrapper("setup", project));
  const second = await wrap(gate.wrapper("check", project));
  const outside = await wrap(gate.wrapper("e2e", project));
  const alone = await wrap(session.wrapper("worker", project));
  assert.equal(first.place, second.place);
  assert.equal(first.place, outside.place, "外で動かす段でも移す");
  assert.equal(first.place, setup.place, "前の段と同じパスで動く（#420）");
  // 中で動くコマンドにだけ、空の実行中の場所を渡す（#420）
  assert.match(first.env.XDG_RUNTIME_DIR ?? "", /-cache[\\/]run-\d+$/);
  assert.ok(first.files?.allowWrite.includes(first.env.XDG_RUNTIME_DIR ?? ""));
  assert.notEqual(first.env.XDG_RUNTIME_DIR, second.env.XDG_RUNTIME_DIR);
  assert.equal(outside.env.XDG_RUNTIME_DIR, undefined);
  assert.notEqual(first.place, alone.place);
  assert.equal(readFileSync(join(alone.place, "a.txt"), "utf8"), "元");
  for (const files of [first.files, alone.files]) {
    assert.ok(files?.denyWrite.includes(join(root, "base")), JSON.stringify(files));
    assert.ok(!files?.allowWrite.includes(root), JSON.stringify(files));
  }
  // 複雑さの道具は、道具の置き場所だけを空で渡す
  const tool = await wrap(session.wrapper("complexity", project, { toolCacheEnv: ["TOOL"] }));
  assert.equal(tool.env.DEMO_CACHE, undefined);
  assert.match(tool.env.TOOL ?? "", /-cache[\\/]tool-\d+[\\/]TOOL$/);
  for (const wrapped of [first, second, outside, alone, tool]) wrapped.finish();
  assert.equal(existsSync(alone.place), false);
  assert.equal(existsSync(first.place), true, "範囲が終わるまで残る");
  gate.release();
  assert.equal(existsSync(first.place), false);
  await session.close();
  assert.equal(existsSync(join(root, "base")), true, "keepCache なら元を残す");
  assert.deepEqual(session.record().caches, [
    { env: "npm_config_cache", place: "moved" },
    { env: "PLAYWRIGHT_BROWSERS_PATH", place: "moved" },
    { env: "DEMO_CACHE", place: "moved" },
  ]);
  assert.match(
    formatSandboxSection(session.record()),
    /依存のキャッシュ：実行ごとの場所.*DEMO_CACHE/,
  );

  const grading = await openIn(false, true);
  const reused = await wrap(grading.wrapper("check", project));
  assert.equal(readFileSync(join(reused.place, "a.txt"), "utf8"), "元");
  reused.finish();
  await grading.close();
  assert.equal(existsSync(root), false);
});

test("取得先のうち誰でも中身を置けるものは、作業役の前の setup にだけ許し、後の段で止まったら理由と直し方を返す（#407）", async () => {
  const fake = fakeSrt(() => {});
  const project = lockedProject("cache-hosts", { "package-lock.json": LOCK_WITH_BROWSER });
  const lists: string[][] = [];
  fake.srt.SandboxManager.registerCommandNetworkLists = (_id, lists_) => {
    lists.push([...(lists_.allowedDomains ?? [])]);
  };
  const session = await openSandbox({
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: project,
    projectAbs: project,
    gitCommonDir: join(dir, "git"),
    packs: loadPacks(),
    env: { ...claudeEnv, PLAYWRIGHT_BROWSERS_PATH: join(dir, "no-browsers") },
    platform: "linux",
    loadSrt: async () => fake.srt,
    srtVersion: () => SRT_VERSION,
  });
  const base = session.scope("base-setup");
  (await base.wrapper("setup", project)?.wrap("setup"))?.finish();
  assert.ok(lists.at(-1)?.includes("storage.googleapis.com"), JSON.stringify(lists));
  base.release();
  const gate = session.scope("group");
  (await gate.wrapper("setup", project)?.wrap("setup"))?.finish();
  assert.ok(!lists.at(-1)?.includes("storage.googleapis.com"), JSON.stringify(lists));
  assert.ok(lists.at(-1)?.includes("cdn.playwright.dev"), JSON.stringify(lists));
  const log = join(project, "setup.log");
  // 心当たりがなくても、中で動いたことと確かめ方を書く（#420）
  assert.deepEqual(await session.failureNote(log), {
    text: SANDBOX_UNKNOWN_FAILURE,
    unsupported: false,
    known: false,
    clues: [],
  });
  fake.add(
    fake.ids.at(-1) ?? "",
    "deny network-outbound storage.googleapis.com:443 (許していない)",
  );
  const note = (await session.failureNote(log))?.text ?? "";
  assert.match(note, /storage\.googleapis\.com:443/);
  assert.match(note, /作業役の起動の前の setup にだけ許し/);
  assert.match(note, /依存の変更だけを先にベースのブランチに入れて/);
  // 出力に既知の印があれば、止めた操作の案内と並べる
  writeFileSync(log, "Error: Download failed: server closed connection. URL: https://x\n");
  const cut = await session.failureNote(log);
  assert.equal(cut?.unsupported, false);
  assert.match(cut?.text ?? "", /playwright install.*storage\.googleapis\.com:443/);
  gate.release();
  await session.close();
});

test("lock ファイルの取得先：社内のレジストリは作業役にも許し、誰でも中身を置けるものは作業役の前の setup だけ。記録と案内に残す（#421）", async () => {
  const fake = fakeSrt(() => {});
  const urls = [
    "https://npm.corp.internal/a.tgz",
    "git+ssh://git@github.com/o/r.git#abc",
    "http://localhost:4873/c.tgz",
  ];
  const project = lockedProject("lock-hosts", {
    // ディスクの上のものではなく、readLock が返すものを読む
    "package-lock.json": JSON.stringify({ packages: { x: { resolved: "https://disk.example/" } } }),
  });
  const lists: string[][] = [];
  fake.srt.SandboxManager.registerCommandNetworkLists = (_id, lists_) => {
    lists.push([...(lists_.allowedDomains ?? [])]);
  };
  const session = await openSandbox({
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: [] },
    worktreeDir: project,
    projectAbs: project,
    gitCommonDir: join(dir, "git"),
    packs: loadPacks(),
    readLock: (file) =>
      file === "package-lock.json"
        ? JSON.stringify({ packages: Object.fromEntries(urls.map((u) => [u, { resolved: u }])) })
        : undefined,
    env: claudeEnv,
    platform: "linux",
    loadSrt: async () => fake.srt,
    srtVersion: () => SRT_VERSION,
  });
  try {
    const base = session.scope("base-setup");
    (await base.wrapper("setup", project)?.wrap("setup"))?.finish();
    const github = ["codeload.github.com", "github.com", "release-assets.githubusercontent.com"];
    assert.deepEqual(
      lists.at(-1)?.sort(),
      [...github, "npm.corp.internal", "registry.npmjs.org"].sort(),
    );
    base.release();
    const wrapped = await session.wrapper("worker", project)?.wrap("worker");
    wrapped?.finish();
    assert.equal(wrapped?.env.npm_config_prefer_offline, "true");
    assert.ok(lists.at(-1)?.includes("npm.corp.internal"));
    for (const host of [...github, "localhost:4873", "disk.example"]) {
      assert.ok(!lists.at(-1)?.includes(host), host);
    }
    fake.add(fake.ids.at(-1) ?? "", "deny network-outbound github.com:22 (許していない)");
    const note = (await session.failureNote(join(project, "none.log")))?.text ?? "";
    assert.match(
      note,
      /github\.com:22.*依存の変更だけを先にベースのブランチに入れて.*localhost:4873/,
    );
    const record = session.record();
    assert.deepEqual(record.lock?.baseSetupOnly, github);
    assert.deepEqual(
      record.lock?.notAllowed.map((item) => item.host),
      ["localhost:4873"],
    );
    assert.match(formatSandboxSection(record), /`github\.com`.*setup にだけ許します/);
  } finally {
    await session.close();
  }
});

test("止めた書き込みは、家の中の道具の置き場所の単位にまとめ、家の外と利用者の名前の入るパスは書かない（#407）", {
  skip: process.platform === "win32" && "サンドボックスは Windows では動かない",
}, () => {
  const home = "/home/someone";
  const denied = [
    `deny openat ${home}/.cargo/registry/index/a`,
    `deny openat ${home}/.cargo/.package-cache`,
    `node(1) deny(1) file-write-create ${home}/.cache/demo/a/b`,
    `deny openat ${home}/.local/share/demo/store/v3`,
    `deny openat ${home}/Library/Caches/demo/x`,
    "deny openat /etc/passwd",
    "deny network-outbound example.com:443 (許していない)",
  ];
  assert.deepEqual(deniedPlaces(denied, home), [
    "~/.cargo",
    "~/.cache/demo",
    "~/.local/share/demo",
    "~/Library/Caches/demo",
  ]);
  const note = deniedNote([`deny openat ${homedir()}/.cargo/registry/a`, denied.at(-1) ?? ""], []);
  assert.match(note ?? "", /`~\/\.cargo`.*sandbox\.cacheEnv/);
  assert.match(note ?? "", /example\.com:443.*sandbox\.allow に足して/);
  assert.equal(deniedNote([], ["storage.googleapis.com"]), null);
});

test("中で落ちると分かっているものを、出力の印と OS で見分ける。Chromium の起動は macOS だけの作業役に直せない失敗（#407）", async () => {
  const packs = loadPacks();
  const line = (name: string) =>
    `[1:2:FATAL:mach_port_rendezvous_mac.cc:159] bootstrap_check_in ${name}.MachPortRendezvousServer.${name.length}4768: Permission denied (1100)`;
  for (const name of [
    "org.chromium.Chromium",
    "com.google.chrome.for.testing",
    "com.github.Electron",
  ]) {
    const found = knownFailuresIn(`x\n${line(name)}\ny`, packs, "darwin");
    assert.deepEqual(
      found.map((item) => item.effect),
      ["unsupported"],
    );
  }
  assert.deepEqual(knownFailuresIn(line("org.chromium.Chromium"), packs, "linux"), []);
  assert.deepEqual(knownFailuresIn("1 failed", packs, "darwin"), []);
  const fake = fakeSrt((_id, text, deny) => {
    if (text === "okloom-sandbox-mark") deny("sh(2) deny(1) file-write-create /mark");
  });
  const open = (
    mode: "off" | "observe" | "enforce",
    platform: "darwin" | "linux",
    srt = fake.srt,
  ) =>
    openSandbox({
      mode,
      settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: ["check"] },
      worktreeDir: dir,
      projectAbs: dir,
      gitCommonDir: dir,
      packs,
      env: claudeEnv,
      platform,
      loadSrt: async () => srt,
      srtVersion: () => SRT_VERSION,
    });
  const session = await open("enforce", "darwin");
  const log = join(dir, "chromium.log");
  writeFileSync(log, line("org.chromium.Chromium"));
  (await session.wrapper("e2e", dir)?.wrap("e2e"))?.finish();
  const note = await session.failureNote(log);
  assert.equal(note?.unsupported, true);
  assert.match(note?.text ?? "", /コードのせいではなく.*sandbox\.outside/);
  // 外で動かしたコマンドには当てない
  (await session.wrapper("check", dir)?.wrap("check"))?.finish();
  assert.equal(await session.failureNote(log), null);
  // 作業役にも前もって伝える
  assert.equal(session.workerNotes().length, 2);
  assert.match(session.workerNotes()[0] ?? "", /--single-process/);
  assert.match(session.workerNotes()[1] ?? "", /ProcessPoolExecutor/);
  await session.close();
  // off・observe・ほかの OS・サンドボックスが使えなかった実行では、照らさず、作業役にも伝えない
  const unusable = {
    ...fake.srt,
    SandboxManager: {
      ...fake.srt.SandboxManager,
      initialize: async () => {
        throw new Error("使えない");
      },
    },
  } as typeof fake.srt;
  for (const [mode, platform, srt] of [
    ["off", "darwin", fake.srt],
    ["observe", "darwin", fake.srt],
    ["enforce", "linux", fake.srt],
    ["enforce", "darwin", unusable],
  ] as const) {
    const other = await open(mode, platform, srt);
    (await other.wrapper("e2e", dir)?.wrap("e2e"))?.finish();
    const label = `${mode} ${platform} ${other.status}`;
    // enforce で中で動いたコマンドには、心当たりがなくても確かめ方を添える（#420）
    const unknown = await other.failureNote(log);
    if (mode === "enforce" && platform === "linux") {
      assert.equal(unknown?.text, SANDBOX_UNKNOWN_FAILURE, label);
      assert.deepEqual([unknown?.known, unknown?.unsupported], [false, false], label);
    } else assert.equal(unknown, null, label);
    assert.deepEqual(other.workerNotes(), [], label);
    await other.close();
  }
  // srt の版を上げるときは確かめ直し、直っていれば項目を消す
  for (const pack of packs) {
    for (const item of pack.sandbox?.knownFailures ?? []) {
      assert.equal(item.srtVersion, SRT_VERSION, item.pattern);
    }
  }
});

test("Python の ProcessPoolExecutor を作れない失敗を、Python の版とテストの道具の見せ方によらず見分け、ほかの失敗と取り違えない（#426）", () => {
  const packs = loadPacks();
  const call = '    nsems_max = os.sysconf("SC_SEM_NSEMS_MAX")';
  const denied = "PermissionError: [Errno 1] Operation not permitted";
  const at = "/usr/lib/python3.14/concurrent/futures/process.py:594";
  const count = (output: string, platform: NodeJS.Platform = "darwin") =>
    knownFailuresIn(output, packs, platform).length;
  // Python 3.9〜3.14 と pytest が出した行の形
  const seen = {
    traceback: `${call}\n${denied}\n`,
    "印の行のある traceback": `${call}\n                ${"^".repeat(30)}\n${denied}\n`,
    "色の付いた traceback": `${call}\n\u001b[1;35mPermissionError\u001b[0m: \u001b[35m[Errno 1] Operation not permitted\u001b[0m\n`,
    "例外のまとまりの traceback": `  | ${call}\n  | ${denied}\n`,
    pytest: `>       ${call.trim()}\nE       ${denied}\n\n${at}: PermissionError\n`,
    "印の行のある pytest": `>       ${call.trim()}\n                    ${"^".repeat(30)}\nE       ${denied}\n`,
    "色の付いた pytest": `    \u001b[0mnsems_max = os.sysconf(\u001b[33m"\u001b[39;49;00m\u001b[33mSC_SEM_NSEMS_MAX\u001b[39;49;00m\u001b[33m"\u001b[39;49;00m)\u001b[90m\u001b[39;49;00m\n\u001b[1m\u001b[31mE   ${denied}\u001b[0m\n`,
    "pytest --tb=line": `${at}: ${denied}\n`,
  };
  for (const [name, output] of Object.entries(seen)) {
    assert.equal(count(`x\n${output}y\n`), 1, name);
    assert.equal(count(output, "linux"), 0, name);
  }
  const others = {
    "ほかの所の PermissionError": `    os.chroot("/x")\n${denied}: '/x'\n`,
    同じ所のほかのエラー: `${call}\nValueError: unrecognized configuration name\n`,
    "ファイルを読めない PermissionError": `${call}\nPermissionError: [Errno 13] Permission denied: 'a'\n`,
    名前が出ただけ: `${call}\nok\n    os.kill(1, 9)\n${denied}\n`,
    見つからない同期の部品: "NotImplementedError: system provides too few semaphores\n",
    "ほかのファイルの PermissionError": `/app/process.py:594: ${denied}\n`,
  };
  for (const [name, output] of Object.entries(others)) assert.equal(count(output), 0, name);
});

test("macOS の証明書の確かめを止めた記録があれば、直し方を添える（#407）", () => {
  const note = deniedNote(["tool(9) deny(1) mach-lookup com.apple.trustd.agent"], []);
  assert.match(note ?? "", /証明書.*SSL_CERT_FILE.*sandbox\.outside/);
  assert.equal(deniedNote(["tool(9) deny(1) mach-lookup com.apple.other"], []), null);
});

test("中で動かすときだけ渡す環境変数：OS が合い、利用者が証明書の指定をしていないときだけ渡す（#407）", async () => {
  const packs = loadPacks();
  const expected = { UV_TLS_CA_STORE: "bundled" };
  assert.deepEqual(insideEnvOf(packs, {}, "darwin"), expected);
  assert.deepEqual(insideEnvOf(packs, {}, "linux"), {});
  // 会社の証明書など、利用者の指定を上書きしない
  for (const name of ["UV_TLS_CA_STORE", "UV_SYSTEM_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    assert.deepEqual(insideEnvOf(packs, { [name]: "x" }, "darwin"), {}, name);
  }
  const fake = fakeSrt((_id, text, deny) => {
    if (text === "okloom-sandbox-mark") deny("sh(2) deny(1) file-write-create /mark");
  });
  const session = await openSandbox({
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite: [], cacheEnv: [], outside: ["e2e"] },
    worktreeDir: dir,
    projectAbs: dir,
    gitCommonDir: dir,
    packs,
    env: claudeEnv,
    platform: "darwin",
    loadSrt: async () => fake.srt,
    srtVersion: () => SRT_VERSION,
  });
  for (const [stage, env] of [
    ["complexity", expected],
    ["check", expected],
    ["e2e", {}],
  ] as const) {
    const wrapped = await session.wrapper(stage, dir)?.wrap("command");
    wrapped?.finish();
    assert.deepEqual(wrapped?.env, env, stage);
  }
  await session.close();
});

/** 外から進める印 */
function gate(): { readonly passed: Promise<void>; open(): void } {
  let open = (): void => {};
  const passed = new Promise<void>((done) => {
    open = done;
  });
  return { passed, open: () => open() };
}

/**
 * 始まりと片付けが重なってはいけない偽の srt。始まりから片付けの終わりまでの間に、もう一度始めるか、始まっていないのに
 * 包むと例外にする。hold に入れた印で、その処理を途中で止める
 */
function lifecycleSrt() {
  const events: string[] = [];
  const hold: { initialize?: Promise<void>; probe?: Promise<void>; reset?: Promise<void> } = {};
  let state: "stopped" | "running" | "busy" = "stopped";
  const at: Record<string, () => void> = {};
  /** 名前の処理が始まるのを待つ */
  const reached = (name: string): Promise<void> =>
    new Promise((done) => {
      at[name] = done;
    });
  const enter = (name: string): void => {
    events.push(name);
    at[name]?.();
  };
  const fake = fakeSrt(() => {});
  const manager = fake.srt.SandboxManager;
  const { wrapWithSandbox } = manager;
  Object.assign(manager, {
    initialize: async () => {
      assert.equal(state, "stopped", "片付いていない srt を始めた");
      state = "busy";
      enter("始める");
      await hold.initialize;
      state = "running";
    },
    wrapWithSandbox: async (...args: Parameters<typeof wrapWithSandbox>) => {
      if (args[0] === "true") {
        enter("確かめる");
        await hold.probe;
      }
      if (state !== "running") throw new Error("srt が動いていない");
      return wrapWithSandbox(...args);
    },
    reset: async () => {
      state = "busy";
      enter("片付ける");
      await hold.reset;
      events.push("片付いた");
      state = "stopped";
    },
  });
  const open = (options: { mode?: "observe" | "enforce" | "off"; releaseLimitMs?: number } = {}) =>
    openWith({ version: SRT_VERSION, load: async () => fake.srt, ...options });
  return { events, hold, reached, open, manager };
}

const wraps = async (session: Awaited<ReturnType<typeof openSandbox>>): Promise<void> => {
  assert.equal(session.status, "active", session.record().reason ?? "");
  const wrapper = session.wrapper("check", dir);
  assert.ok(wrapper);
  (await wrapper.wrap("npm test")).finish();
};

test("ほかの Issue が開いている途中で片付けても、開いた側は最後まで同じ srt を使う。最後に 1 回だけ片付ける（#461）", async () => {
  for (const step of ["始める", "確かめる"] as const) {
    const srt = lifecycleSrt();
    const gated = gate();
    if (step === "確かめる") {
      const first = await srt.open();
      srt.hold.probe = gated.passed;
      const reached = srt.reached(step);
      const opening = srt.open();
      await reached;
      // 二重に閉じても、後の利用者の分は減らない
      await Promise.all([first.close(), first.close()]);
      gated.open();
      const second = await opening;
      await wraps(second);
      assert.deepEqual(srt.events, ["始める", "確かめる", "確かめる"], step);
      await second.close();
    } else {
      // 始めている間に加わった方が残り、先の方が閉じる
      srt.hold.initialize = gated.passed;
      const reached = srt.reached(step);
      const openings = [srt.open(), srt.open()] as const;
      await reached;
      gated.open();
      const [first, second] = await Promise.all(openings);
      await first.close();
      await wraps(second);
      assert.equal(srt.events.filter((e) => e === "始める").length, 1, step);
      await second.close();
    }
    assert.deepEqual(srt.events.slice(-2), ["片付ける", "片付いた"], step);
    assert.equal(srt.events.filter((e) => e === "片付ける").length, 1, step);
  }
});

test("片付けが終わる前に開いたら、終わりを待ってから始める（#461）", async () => {
  const srt = lifecycleSrt();
  const first = await srt.open();
  const gated = gate();
  srt.hold.reset = gated.passed;
  const reached = srt.reached("片付ける");
  const closing = first.close();
  await reached;
  const openings = [srt.open(), srt.open()];
  // 待たない作りなら、ここまでに始めている
  for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done));
  assert.deepEqual(srt.events, ["始める", "確かめる", "片付ける"]);
  gated.open();
  await closing;
  const sessions = await Promise.all(openings);
  assert.deepEqual(srt.events.slice(2, 5), ["片付ける", "片付いた", "始める"]);
  for (const session of sessions) {
    await wraps(session);
    await session.close();
  }
});

test("片付けが終わらなければ、待つのをやめて、重ねて始めずに人に回す。後で終われば、また使える（#461）", async () => {
  const srt = lifecycleSrt();
  const first = await srt.open({ releaseLimitMs: 20 });
  const gated = gate();
  srt.hold.reset = gated.passed;
  assert.match((await first.close()) ?? "", /片付けが .* 秒を過ぎても終わらない/);
  // 使えなかった側が閉じた後も、終わっていない片付けを待つ
  for (let i = 0; i < 2; i++) {
    const session = await srt.open({ releaseLimitMs: 20 });
    assert.equal(session.status, "unavailable");
    assert.match(session.record().reason ?? "", /前の Issue のサンドボックスの片付け/);
    assert.deepEqual(sandboxUnverifiedItems(session.record()), [SANDBOX_LOST]);
    assert.equal(await session.close(), null);
  }
  assert.deepEqual(srt.events, ["始める", "確かめる", "片付ける"]);
  gated.open();
  const again = await srt.open();
  await wraps(again);
  assert.equal(await again.close(), null);
});

test("一度も包めていない srt なら、片付けが終わらなくても、モードが違っても、初めから使えない機械と同じに扱う（#461）", async () => {
  const srt = lifecycleSrt();
  srt.manager.wrapWithSandbox = async () => {
    srt.events.push("確かめる");
    await srt.hold.probe;
    throw new Error("動かない");
  };
  const probing = gate();
  srt.hold.probe = probing.passed;
  const opening = srt.open({ releaseLimitMs: 20 });
  const other = await srt.open({ mode: "observe" });
  assert.match(other.record().reason ?? "", /ほかの Issue がサンドボックスを enforce で/);
  const resetting = gate();
  srt.hold.reset = resetting.passed;
  probing.open();
  const first = await opening;
  const stuck = await srt.open({ releaseLimitMs: 20 });
  assert.match(stuck.record().reason ?? "", /前の Issue のサンドボックスの片付け/);
  for (const session of [other, first, stuck]) {
    assert.equal(session.status, "unavailable");
    assert.equal("lost" in session.record(), false, session.record().reason ?? "");
  }
  resetting.open();
});

test("片付けが例外で終わっても、閉じる側は理由を返し、次に開く側は始め直す（#461）", async () => {
  const srt = lifecycleSrt();
  const { reset } = srt.manager;
  srt.manager.reset = async () => {
    await reset();
    throw new Error("片付けられない");
  };
  const first = await srt.open();
  const reached = srt.reached("片付ける");
  const closing = first.close();
  await reached;
  const [problem, second] = await Promise.all([closing, srt.open()]);
  assert.match(problem ?? "", /片付けに失敗しました: 片付けられない/);
  await wraps(second);
  srt.manager.reset = reset;
  assert.equal(await second.close(), null);
});

test("使えていた srt を使えなかったかは、承認判定の前に決めた値のまま変わらない。設定で off にした Issue は数えない（#461）", async () => {
  const srt = lifecycleSrt();
  const { wrapWithSandbox } = srt.manager;
  srt.manager.wrapWithSandbox = async () => {
    throw new Error("動かない");
  };
  const [decided, undecided] = [await srt.open(), await srt.open()];
  srt.manager.wrapWithSandbox = wrapWithSandbox;
  decided.decideLost();
  const worked = await srt.open();
  const off = await srt.open({ mode: "off" });
  for (const session of [decided, off]) {
    assert.equal("lost" in session.record(), false);
    assert.deepEqual(sandboxUnverifiedItems(session.record()), []);
  }
  assert.equal(undecided.record().lost, true);
  await worked.close();
});

test("同じ実行の中で使えていた srt を使えなければ、enforce では人に回す。後から使えたときと、モードが違うときも同じ（#461）", async () => {
  const broken = async (srt: ReturnType<typeof lifecycleSrt>, mode?: "observe") => {
    const { wrapWithSandbox } = srt.manager;
    srt.manager.wrapWithSandbox = async () => {
      throw new Error("動かない");
    };
    const session = await srt.open(mode === undefined ? {} : { mode });
    srt.manager.wrapWithSandbox = wrapWithSandbox;
    assert.equal(session.status, "unavailable");
    return session;
  };
  const srt = lifecycleSrt();
  const before = await broken(srt);
  // 初めから使えないだけなら、いままでどおり
  assert.deepEqual(sandboxUnverifiedItems(before.record()), []);
  assert.equal("lost" in before.record(), false);
  const worked = await srt.open();
  assert.deepEqual(sandboxUnverifiedItems(worked.record()), []);
  const other = await srt.open({ mode: "observe" });
  assert.equal(other.record().lost, true);
  await worked.close();
  const after = await broken(srt);
  for (const session of [before, after]) {
    assert.deepEqual(sandboxUnverifiedItems(session.record()), [SANDBOX_LOST]);
    assert.ok(session.record().unverified.includes(SANDBOX_LOST));
  }
  const observed = await broken(srt, "observe");
  assert.equal(observed.record().lost, true);
  assert.deepEqual(sandboxUnverifiedItems(observed.record()), []);
  // 道具が見つからなくなったとき
  srt.manager.checkDependencies = () => ({ warnings: [], errors: ["socat"] });
  assert.deepEqual(sandboxUnverifiedItems((await srt.open()).record()), [SANDBOX_LOST]);
});
