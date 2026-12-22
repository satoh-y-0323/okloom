import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  broadAllowed,
  claudeHosts,
  deniedHost,
  formatSandboxSection,
  isDeniedWrite,
  openSandbox,
  probeFailureReason,
  quoteArgv,
  registryHosts,
  type SandboxRecord,
  SRT_PACKAGE,
  SRT_VERSION,
  sandboxOutsideItems,
  srtLoadProblem,
  stageHosts,
  unsupportedReason,
  urlHostsIn,
} from "./sandbox.ts";
import { loadPacks } from "./stack-pack.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-sandbox-"));
after(() => rmSync(dir, { recursive: true, force: true }));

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

test("urlHostsIn：lock ファイルの URL のホストを拾い、ポートを残す", () => {
  const lock = `"resolved": "https://registry.npmjs.org/zod/-/zod-3.25.76.tgz"
source = { registry = "https://pypi.example.com:8443/simple" }
url = "https://files.pythonhosted.org/packages/x.whl"
"resolved": "file:../local"`;
  assert.deepEqual(urlHostsIn(lock), [
    "files.pythonhosted.org",
    "pypi.example.com:8443",
    "registry.npmjs.org",
  ]);
});

test("registryHosts：パックの lock ファイルがあるときだけ、既定のレジストリと lock ファイルのホストを許す（#348）", () => {
  const packs = loadPacks();
  const node = join(dir, "node");
  mkdirSync(node, { recursive: true });
  assert.deepEqual(registryHosts(node, packs), []);
  writeFileSync(
    join(node, "package-lock.json"),
    `{"packages":{"node_modules/x":{"resolved":"https://npm.mirror.example.com/x/-/x-1.0.0.tgz"}}}`,
  );
  assert.deepEqual(registryHosts(node, packs), ["npm.mirror.example.com", "registry.npmjs.org"]);
  const py = join(dir, "py");
  mkdirSync(py, { recursive: true });
  writeFileSync(join(py, "uv.lock"), "version = 1\n");
  assert.deepEqual(registryHosts(py, packs), ["files.pythonhosted.org", "pypi.org"]);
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

test("効かない OS では、理由を持った unavailable のセッションになり、コマンドを包まない", async () => {
  assert.equal(unsupportedReason("linux"), null);
  assert.equal(unsupportedReason("darwin"), null);
  assert.match(unsupportedReason("win32") ?? "", /Windows のネイティブでは効きません/);
  const session = await openSandbox({
    mode: "enforce",
    settings: { allow: [], deny: [], allowWrite: [], outside: [] },
    worktreeDir: dir,
    projectAbs: dir,
    gitCommonDir: join(dir, ".git"),
    packs: [],
    env: {},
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
    settings: { allow: [], deny: [], allowWrite: [], outside: [] },
    worktreeDir: dir,
    projectAbs: dir,
    gitCommonDir: join(dir, ".git"),
    packs: [],
    env: {},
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
        reason: "外で動かしました",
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
