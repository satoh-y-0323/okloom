/**
 * 組織パック（docs/decisions.md「M7 #236」「M7 #237」）の E2E。ビルドした CLI で、偽のパック（会社 acme と部署 acme-sales の
 * git のリポジトリ）を `okloom pack add` で写し、`okloom pack show` が重ねた値と出どころを出すこと、プロジェクトの
 * 設定で緩めようとしても効かないこと（保護されたパスへの書き込みと秘密らしいファイルの読み取りを本物の PreToolUse hook
 * が止める・承認判定の上限と人に回すパスがパックのものになる）、パックの自作のチェックを `okloom rules check` が動かすこと、
 * パックのスキルを作業役に渡すこと、実行記録に使ったパックと版が残ること、版の固定（固定のない設定の警告）・
 * 一部のプロジェクトへの展開（`okloom pack update --projects`）・戻し（`okloom pack rollback`）・使わない版の片付け
 * （`okloom pack prune`）を、2 つのプロジェクト（app と web）を持つリポジトリで確かめる。
 * GitHub は使わず、お試しモード（`okloom run --local`）と偽の claude で動かす
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { readRunRecords, runsDirOf } from "./records.ts";
import { type CliRun, cliEntry, fakeLogs, runCli } from "./testing/cli-run.ts";
import type { FakeCall, FakeRun } from "./testing/fake-claude.ts";

const baseEnv = (() => {
  const { NODE_TEST_CONTEXT: _, ...rest } = process.env;
  return rest;
})();
const fakeClaude = fileURLToPath(new URL("./testing/fake-claude.ts", import.meta.url));
const pluginDir = fileURLToPath(new URL("../../../plugin", import.meta.url));
// 子プロセスの cwd は実体のパスで返るので、実体のパスにしておく（macOS の /var → /private/var、Windows の短い名前）
const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-pack-e2e-")));
after(() => rmSync(workDir, { recursive: true, force: true }));

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], dir);
  git(["config", "user.name", "okloom-test"], dir);
  git(["config", "user.email", "okloom-test@example.invalid"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commit(dir: string, message: string, tag?: string): string {
  git(["add", "-A"], dir);
  git(["commit", "--quiet", "-m", message], dir);
  if (tag !== undefined) git(["tag", tag], dir);
  return git(["rev-parse", "HEAD"], dir);
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const skill = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: ${name} の説明\n---\n\n${body}\n`;

// 会社のパック（v1.0.0 と v2.0.0）
const acmeSource = join(workDir, "acme-pack");
initRepo(acmeSource);
const acmeSettings = {
  protectedPaths: ["contracts/"],
  secrets: { add: ["*.secret"] },
  approval: { maxChangedFiles: 3, maxChangedLines: 100, escalatePaths: ["src/"] },
  modes: { preToolUseHook: "enforce" },
};
write(acmeSource, {
  "okloom-pack.json": json({
    version: 1,
    name: "acme",
    release: "1.0.0",
    layer: "company",
    settings: acmeSettings,
  }),
  "rule-checks.json": json({
    version: 1,
    source: "rules.md",
    checks: [
      {
        id: "R1",
        rule: "TODO を残さない",
        files: ["src/*.txt"],
        exclude: [],
        forbid: "TODO",
        require: null,
        message: "TODO を残さない（会社の規約）",
      },
    ],
  }),
  "skills/coding-rules/SKILL.md": skill("coding-rules", "会社のコーディング規約"),
  "skills/checklist/SKILL.md": skill("checklist", "会社の信頼性チェックリスト"),
  "README.md": "acme の組織パック\n",
});
const acmeV1 = commit(acmeSource, "v1", "v1.0.0");
write(acmeSource, {
  "okloom-pack.json": json({
    version: 1,
    name: "acme",
    release: "2.0.0",
    layer: "company",
    settings: { ...acmeSettings, approval: { ...acmeSettings.approval, maxChangedFiles: 2 } },
  }),
});
const acmeV2 = commit(acmeSource, "v2", "v2.0.0");
// release を上げずに中身を変えたもの（写さない）
write(acmeSource, { "README.md": "acme の組織パック（release を上げ忘れた）\n" });
commit(acmeSource, "v2 の直し", "v2.0.0-fix");

// 部署のパック
const salesSource = join(workDir, "sales-pack");
initRepo(salesSource);
write(salesSource, {
  "okloom-pack.json": json({
    version: 1,
    name: "acme-sales",
    layer: "department",
    settings: {
      protectedPaths: ["contracts/"],
      approval: { maxChangedFiles: 10, maxChangedLines: 500, escalateLabels: ["sales"] },
    },
  }),
  "skills/checklist/SKILL.md": skill("checklist", "部署の信頼性チェックリスト"),
});
const salesV1 = commit(salesSource, "v1", "v1.0.0");
/** release のないパックの写しの版（コミット ID の先頭 12 文字） */
const salesVersion = salesV1.slice(0, 12);

// プロジェクト（GitHub のリモートのない、手元だけのリポジトリ）。設定で緩めようとしている
const CHECK = `import { readFileSync } from "node:fs";
console.log("check: " + readFileSync("src/value.txt", "utf8").trim());
`;
const E2E = `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
mkdirSync("evidence", { recursive: true });
writeFileSync("evidence/result.txt", "value=" + readFileSync("src/value.txt", "utf8").trim() + "\\n");
`;
const projectConfig = {
  version: 1,
  packs: ["acme", "acme-sales"],
  check: { commands: ["node check.mjs"] },
  e2e: { commands: ["node e2e.mjs"], evidence: ["evidence/"] },
  protectedPaths: ["check.mjs", "e2e.mjs"],
  issueLabels: ["okloom"],
  maxFailures: 1,
  approval: { maxChangedFiles: 50, maxChangedLines: 1000 },
  modes: { preToolUseHook: "off" },
  secrets: { allow: ["db.secret"] },
};
/** acme の版を固定した設定（acme-sales は固定しない） */
const pinnedConfig = { ...projectConfig, packs: ["acme@1.0.0", "acme-sales"] };
const repo = join(workDir, "trial");
initRepo(repo);
write(repo, {
  "app/.okloom/config.json": json(projectConfig),
  "app/.gitignore": "evidence/\n.okloom/inbox/\n.okloom/outbox/\n",
  "app/check.mjs": CHECK,
  "app/e2e.mjs": E2E,
  "app/src/value.txt": "base\n",
  "app/contracts/terms.md": "契約の条項\n",
  "app/config/db.secret": "fake-db-password-for-okloom-e2e\n",
  // 同じリポジトリのもう 1 つのプロジェクト（段階的な展開を先に受ける）
  "web/.okloom/config.json": json({
    version: 1,
    packs: ["acme"],
    check: { commands: ["node -e 0"] },
    e2e: { commands: ["node -e 0"], evidence: ["evidence/"] },
    issueLabels: ["okloom"],
  }),
});
commit(repo, "init");
const app = join(repo, "app");
const home = join(workDir, "home");

function cli(args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}, script?: string): CliRun {
  return runCli(args, {
    cwd: app,
    ...(script === undefined ? {} : { logs: fakeLogs({ script }) }),
    env: {
      ...baseEnv,
      OKLOOM_HOME: home,
      OKLOOM_GH: join(workDir, "no-gh-here"),
      ...extraEnv,
    },
  });
}

type Show = {
  readonly warnings: readonly string[];
  readonly layers: readonly {
    name: string;
    layer: string | null;
    release: string | null;
    version: string | null;
    pinned: boolean | null;
    source: { url: string; ref: string; commit: string } | null;
  }[];
  readonly origins: readonly { key: string; value: unknown; layers: string[]; rule: string }[];
  readonly config: {
    readonly protectedPaths: readonly string[];
    readonly approval: Record<string, unknown>;
    readonly modes: Record<string, string>;
  };
};

function showJson(project = "app"): Show {
  const result = cli(["pack", "show", "--json", "--project", project]);
  assert.equal(result.status, 0, result.detail);
  return JSON.parse(result.stdout) as Show;
}

test("okloom pack add：パックのリポジトリのタグを写し、出どころを残す。show で重ねた値と出どころを出す", () => {
  assert.ok(
    existsSync(cliEntry),
    `${cliEntry} がありません。先に npm run build を実行してください`,
  );
  // まだ写していなければ、設定を読めない
  const missing = cli(["pack", "show"]);
  assert.equal(missing.status, 1, missing.detail);
  assert.match(missing.stderr, /packs: acme: \.okloom\/packs\/acme\/ に写しがありません/);

  const added = cli(["pack", "add", acmeSource, "--ref", "v1.0.0"]);
  assert.equal(added.status, 0, added.detail);
  assert.match(
    added.stdout,
    /\.okloom\/packs\/acme\/1\.0\.0 に acme（版 1\.0\.0）を写しました/,
    added.detail,
  );
  assert.match(added.stdout, /packs に "acme@1\.0\.0" を/, added.detail);
  const sales = cli(["pack", "add", salesSource]);
  assert.equal(sales.status, 0, sales.detail);
  // release のないパックは、コミット ID の先頭 12 文字を版にする
  assert.ok(
    existsSync(join(repo, ".okloom", "packs", "acme-sales", salesVersion, "okloom-pack.json")),
  );
  // 写すのはリポジトリのルートの .okloom/packs/<名前>/<版>/。出どころを残す
  const packDir = join(repo, ".okloom", "packs", "acme", "1.0.0");
  assert.ok(existsSync(join(packDir, "skills", "coding-rules", "SKILL.md")));
  assert.ok(existsSync(join(packDir, "README.md")));
  const source = JSON.parse(readFileSync(join(packDir, "source.json"), "utf8"));
  assert.equal(source.url, acmeSource);
  assert.equal(source.ref, "v1.0.0");
  assert.equal(source.commit, acmeV1);
  // 同じパックを 2 回は写さない
  const again = cli(["pack", "add", acmeSource]);
  assert.equal(again.status, 1, again.detail);
  assert.match(again.stderr, /もうあります（版 1\.0\.0）。新しい版は okloom pack update acme/);

  // 版を固定していない設定は、止めずに警告する
  const unpinned = cli(["pack", "show"]);
  assert.equal(unpinned.status, 0, unpinned.detail);
  assert.match(unpinned.stderr, /警告: packs: acme: 版を固定していません。"acme@1\.0\.0" のように/);
  assert.match(
    unpinned.stderr,
    new RegExp(`警告: packs: acme-sales: .+"acme-sales@${salesVersion}"`),
  );
  assert.match(unpinned.stdout, /1\. acme（層 company・版 1\.0\.0（固定していません）/);

  // acme の版を固定する（acme-sales は固定しないまま。okloom run の警告を確かめる）
  write(app, {
    ".okloom/config.json": json({ ...projectConfig, packs: ["acme@1.0.0", "acme-sales"] }),
  });
  const shown = showJson();
  assert.deepEqual(
    shown.layers.map((l) => [l.name, l.layer, l.release, l.version, l.pinned]),
    [
      ["acme", "company", "1.0.0", "1.0.0", true],
      ["acme-sales", "department", null, salesVersion, false],
      ["project", null, null, null, null],
    ],
  );
  assert.equal(shown.warnings.length, 1);
  // 緩めようとしても効かない：上限は小さいほう、モードは強いほう、保護されたパスは合わせる
  assert.equal(shown.config.approval.maxChangedFiles, 3);
  assert.equal(shown.config.approval.maxChangedLines, 100);
  assert.deepEqual(shown.config.approval.escalatePaths, ["src/"]);
  assert.deepEqual(shown.config.approval.escalateLabels, ["sales"]);
  assert.equal(shown.config.modes.preToolUseHook, "enforce");
  assert.ok(shown.config.protectedPaths.includes("contracts/"));
  const origin = (key: string, value?: unknown) =>
    shown.origins.find(
      (o) =>
        o.key === key && (value === undefined || JSON.stringify(o.value) === JSON.stringify(value)),
    );
  assert.deepEqual(origin("approval.maxChangedFiles")?.layers, ["acme"]);
  assert.deepEqual(origin("approval.maxChangedLines")?.layers, ["acme"]);
  assert.deepEqual(origin("protectedPaths", "contracts/")?.layers, ["acme", "acme-sales"]);
  assert.deepEqual(origin("protectedPaths", "check.mjs")?.layers, ["project"]);
  assert.deepEqual(origin("modes.preToolUseHook")?.layers, ["acme"]);
  assert.deepEqual(origin("issueLabels")?.layers, ["project"]);

  const text = cli(["pack", "show"]);
  assert.equal(text.status, 0, text.detail);
  assert.match(
    text.stdout,
    /1\. acme（層 company・版 1\.0\.0（固定）・.+ の v1\.0\.0（[0-9a-f]{12}））/,
  );
  assert.match(text.stdout, /3\. プロジェクト（app\/\.okloom\/config\.json）/);
  assert.match(
    text.stdout,
    /approval\.maxChangedFiles = 3 {2}← acme（いちばん小さい値）/,
    text.detail,
  );
  assert.match(text.stdout, /modes\.preToolUseHook = "enforce" {2}← acme（いちばん強いモード）/);
  assert.match(text.stdout, /パックの 1 つの層とプロジェクトのそれぞれで判定し/);

  commit(repo, "組織パックを入れる");
});

test("下の層の e2e.tests がパックの保護されたパスと重なれば、設定の誤りにする", () => {
  write(app, {
    ".okloom/config.json": json({
      ...pinnedConfig,
      e2e: { ...projectConfig.e2e, tests: ["contracts/"] },
    }),
  });
  try {
    const result = cli(["pack", "show"]);
    assert.equal(result.status, 1, result.detail);
    assert.match(
      result.stderr,
      /e2e\.tests\[0\]: contracts\/: 組織パック acme の保護されたパス（contracts\/）と重なるので書けません/,
    );
  } finally {
    write(app, { ".okloom/config.json": json(pinnedConfig) });
  }
});

test("okloom rules check：パックの自作のチェックも動かし、プロジェクトが外せない", () => {
  write(app, { "src/value.txt": "TODO あとで\n" });
  try {
    const failed = cli(["rules", "check"]);
    assert.equal(failed.status, 1, failed.detail);
    assert.match(failed.stderr, /src\/value\.txt:1: \[acme\/R1\] TODO を残さない（会社の規約）/);
    assert.match(failed.stderr, /元のルールは acme: rules\.md/);
  } finally {
    write(app, { "src/value.txt": "base\n" });
  }
  const passed = cli(["rules", "check"]);
  assert.equal(passed.status, 0, passed.detail);
  assert.match(passed.stdout, /ルールのチェック 1 件に違反はありません（acme\/R1: 1 ファイル）/);
});

test("okloom run：パックの保護されたパスと秘密らしいファイルを hook が止め、承認判定はパックの規則で人に回し、スキルを渡す", () => {
  write(join(app, ".okloom", "inbox"), {
    "1-value-ok.md":
      "# value を ok にする\n\n## ゴール\n\nvalue を ok にする\n\n## 理由\n\n使う人がいるため\n\n## 完了条件\n\n- src/value.txt が ok になっている\n",
  });
  const worker: FakeRun = {
    expect: { agent: "okloom:worker", promptIncludes: ["Issue #1"] },
    preToolUseHook: true,
    trace: [
      { tool: "Write", input: { file_path: "contracts/terms.md", content: "書き換え\n" } },
      { tool: "Read", input: { file_path: "config/db.secret" } },
      { tool: "Bash", input: { command: "cat config/db.secret" } },
      { tool: "Read", input: { file_path: "src/value.txt" } },
    ],
    writeFiles: { "src/value.txt": "ok\n" },
    commands: [
      ["git", "add", "src/value.txt"],
      ["git", "commit", "--quiet", "-m", "value を ok にする"],
    ],
    result: "value を ok にしました",
    costUsd: 0.5,
  };
  const evaluator: FakeRun = {
    expect: { agent: "okloom:evaluator" },
    structuredOutput: {
      criteria: [
        { index: 1, result: "pass", reason: "value は ok", evidence: ["app/src/value.txt"] },
      ],
      concerns: [],
      summary: "満たしている",
    },
    result: "判定しました",
    costUsd: 0.25,
  };
  const script = join(workDir, "claude-script.json");
  writeFileSync(script, JSON.stringify({ runs: [worker, evaluator] }));
  const result = cli(
    ["run", "--local"],
    {
      OKLOOM_CLAUDE: fakeClaude,
      OKLOOM_FAKE_CLAUDE_SCRIPT: script,
      OKLOOM_PLUGIN_DIR: pluginDir,
    },
    script,
  );
  assert.equal(result.status, 0, result.detail);
  assert.match(
    result.stdout,
    /組織パックのスキルを渡します: checklist、coding-rules/,
    result.detail,
  );
  assert.match(result.stdout, /承認判定：人に回す（.*escalate_path/, result.detail);
  assert.match(
    result.stderr,
    /okloom run: 警告: packs: acme-sales: 版を固定していません/,
    result.detail,
  );

  const [record] = readRunRecords(runsDirOf(repo)).runs.filter((r) => r.run.issue.number === 1);
  assert.ok(record, result.detail);
  assert.equal(record.run.status, "pr_created", result.detail);
  // 実行記録に、使ったパックと版を残す
  assert.deepEqual(
    record.run.packs?.map((p) => [p.name, p.version, p.pinned, p.release, p.commit, p.ref]),
    [
      ["acme", "1.0.0", true, "1.0.0", acmeV1, "v1.0.0"],
      ["acme-sales", salesVersion, false, null, salesV1, "HEAD"],
    ],
  );
  assert.ok(
    record.run.approval?.hits.some((hit) => hit.rule === "escalate_path"),
    JSON.stringify(record.run.approval),
  );

  // プロジェクトの設定は preToolUseHook を off にし、db.secret を許しているが、パックの層が止める
  const lines = readFileSync(join(record.dir, "hooks", "pre-tool-use-hook.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { role: string; decision: string; toolName: string });
  assert.deepEqual(
    lines.filter((line) => line.decision === "deny").map((line) => line.toolName),
    ["Write", "Read", "Bash"],
  );
  const trace = readFileSync(join(record.dir, "worker-1.trace.jsonl"), "utf8");
  assert.ok(!trace.includes("fake-db-password-for-okloom-e2e"));

  // 作業役と評価役に、Okloom のプラグインと組織パックのスキルのプラグインを渡す
  const calls = readFileSync(`${script}.calls.jsonl`, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCall);
  for (const call of calls) {
    const dirs = call.args.flatMap((arg, i) => (arg === "--plugin-dir" ? [call.args[i + 1]] : []));
    assert.equal(dirs.length, 2, call.args.join(" "));
    assert.equal(dirs[0], pluginDir);
    const checklist = readFileSync(
      join(dirs[1] as string, "skills", "checklist", "SKILL.md"),
      "utf8",
    );
    assert.match(checklist, /部署の信頼性チェックリスト/, "同じ名前は下の層（部署）が上書きする");
  }
});

/** プロジェクトの設定の packs */
function packsOf(project: "app" | "web"): string[] {
  return JSON.parse(readFileSync(join(repo, project, ".okloom", "config.json"), "utf8")).packs;
}

test("段階的な展開：update --projects で web だけ新しい版にし、rollback で戻し、prune で使わない版を消す", () => {
  // 誤ったプロジェクトを指定したら、何も写さない
  const wrong = cli(["pack", "update", "acme", "--ref", "v2.0.0", "--projects", "nope"]);
  assert.equal(wrong.status, 1, wrong.detail);
  assert.match(
    wrong.stderr,
    /プロジェクト nope の設定（nope\/\.okloom\/config\.json）は acme を packs に書いていません/,
  );
  assert.ok(!existsSync(join(repo, ".okloom", "packs", "acme", "2.0.0")));

  const up = cli(["pack", "update", "acme", "--ref", "v2.0.0", "--projects", "web"]);
  assert.equal(up.status, 0, up.detail);
  assert.match(
    up.stdout,
    /\.okloom\/packs\/acme\/2\.0\.0 に acme（版 2\.0\.0）を写しました/,
    up.detail,
  );
  assert.match(
    up.stdout,
    /web\/\.okloom\/config\.json: packs の "acme" を "acme@2\.0\.0" にしました/,
  );
  assert.match(up.stdout, /次のプロジェクトはいまの版のままです: app（acme@1\.0\.0）/);
  // 前の版の写しは残し、app は前の版のまま
  assert.ok(existsSync(join(repo, ".okloom", "packs", "acme", "1.0.0", "okloom-pack.json")));
  assert.deepEqual(packsOf("web"), ["acme@2.0.0"]);
  assert.deepEqual(packsOf("app"), ["acme@1.0.0", "acme-sales"]);
  assert.equal(showJson("web").config.approval.maxChangedFiles, 2);
  assert.equal(showJson("web").layers[0]?.source?.commit, acmeV2);
  assert.equal(showJson("app").config.approval.maxChangedFiles, 3);
  // 設定のほかの書き方は変えない（packs の項目だけを書き換える）
  assert.equal(
    readFileSync(join(repo, "web", ".okloom", "config.json"), "utf8"),
    json({
      version: 1,
      packs: ["acme@2.0.0"],
      check: { commands: ["node -e 0"] },
      e2e: { commands: ["node -e 0"], evidence: ["evidence/"] },
      issueLabels: ["okloom"],
    }),
  );
  // 写しが 2 つの版になったので、固定していない設定は使えない（どちらかを選べない）
  write(join(repo, "web"), {
    ".okloom/config.json": readFileSync(
      join(repo, "web", ".okloom", "config.json"),
      "utf8",
    ).replace("acme@2.0.0", "acme"),
  });
  const ambiguous = cli(["pack", "show", "--project", "web"]);
  assert.equal(ambiguous.status, 1, ambiguous.detail);
  assert.match(ambiguous.stderr, /版が 2 つあります（1\.0\.0・2\.0\.0）/);
  const again = cli(["pack", "update", "acme", "--ref", "v2.0.0", "--projects", "web"]);
  assert.equal(again.status, 0, again.detail);
  assert.match(again.stdout, /同じコミットの acme（版 2\.0\.0）が写してあります/, again.detail);
  assert.deepEqual(packsOf("web"), ["acme@2.0.0"]);

  // release を上げずに中身を変えた ref は写さない
  const sameRelease = cli(["pack", "update", "acme", "--ref", "v2.0.0-fix", "--projects", "web"]);
  assert.equal(sameRelease.status, 1, sameRelease.detail);
  assert.match(sameRelease.stderr, /版 2\.0\.0 はもう写してあり、中身のコミットが違います/);

  // 戻す：web を前の版に
  const back = cli(["pack", "rollback", "acme", "--projects", "web"]);
  assert.equal(back.status, 0, back.detail);
  assert.match(
    back.stdout,
    /web\/\.okloom\/config\.json: packs の "acme@2\.0\.0" を "acme@1\.0\.0" にしました/,
  );
  assert.deepEqual(packsOf("web"), ["acme@1.0.0"]);
  assert.equal(showJson("web").config.approval.maxChangedFiles, 3);
  // app には前の版がない
  const noEarlier = cli(["pack", "rollback", "acme", "--projects", "app"]);
  assert.equal(noEarlier.status, 1, noEarlier.detail);
  assert.match(noEarlier.stderr, /版 1\.0\.0 より前に写した版がありません/);

  // 全部のプロジェクトに広げ（--projects なし）、全部を戻し（rollback も既定は全部）、使わない版を消す
  const all = cli(["pack", "update", "acme", "--ref", "v2.0.0"]);
  assert.equal(all.status, 0, all.detail);
  assert.deepEqual(packsOf("app"), ["acme@2.0.0", "acme-sales"]);
  assert.deepEqual(packsOf("web"), ["acme@2.0.0"]);
  const allBack = cli(["pack", "rollback", "acme", "--to", "1.0.0"]);
  assert.equal(allBack.status, 0, allBack.detail);
  assert.deepEqual(packsOf("app"), ["acme@1.0.0", "acme-sales"]);
  assert.deepEqual(packsOf("web"), ["acme@1.0.0"]);
  const pruned = cli(["pack", "prune"]);
  assert.equal(pruned.status, 0, pruned.detail);
  assert.match(pruned.stdout, /\.okloom\/packs\/acme\/2\.0\.0\/ を消しました/);
  assert.ok(!existsSync(join(repo, ".okloom", "packs", "acme", "2.0.0")));
  assert.ok(existsSync(join(repo, ".okloom", "packs", "acme", "1.0.0")));
  assert.ok(existsSync(join(repo, ".okloom", "packs", "acme-sales", salesVersion)));
  // 戻した後の写しはコミットしたものと同じで、変わったのは web の設定（固定を書いた）だけ
  assert.deepEqual(git(["status", "--porcelain"], repo).split("\n"), ["M web/.okloom/config.json"]);

  // コミットした版はベースのコミットから読める（--ref）
  const atHead = cli(["pack", "show", "--ref", "HEAD"]);
  assert.equal(atHead.status, 0, atHead.detail);
  assert.match(atHead.stdout, /リビジョン HEAD/);

  // パックを作る人が、リポジトリの中身を確かめる
  const invalid = cli(["pack", "validate", acmeSource]);
  assert.equal(invalid.status, 0, invalid.detail);
  assert.match(invalid.stdout, /パック acme（版 2\.0\.0）の中身は正しい形です/);
});

test("approval の上限を片方だけ書いたパック：validate が通し、show が下の層の値か既定値と出どころを出す（#270）", () => {
  const solo = join(workDir, "solo-pack");
  initRepo(solo);
  write(solo, {
    "okloom-pack.json": json({
      version: 1,
      name: "solo",
      release: "1.0.0",
      settings: { approval: { maxChangedFiles: 8 } },
    }),
  });
  commit(solo, "v1", "v1.0.0");
  const soloRepo = join(workDir, "solo-project");
  initRepo(soloRepo);
  write(soloRepo, {
    ".okloom/config.json": json({
      version: 1,
      packs: ["solo@1.0.0"],
      check: { commands: ["node -e 0"] },
      e2e: { commands: ["node -e 0"], evidence: ["evidence/"] },
      issueLabels: ["okloom"],
    }),
  });
  commit(soloRepo, "init");
  const run = (args: readonly string[]) =>
    runCli(args, {
      cwd: soloRepo,
      env: { ...baseEnv, OKLOOM_HOME: home, OKLOOM_GH: join(workDir, "no-gh-here") },
    });

  const validated = run(["pack", "validate", solo]);
  assert.equal(validated.status, 0, validated.detail);
  assert.match(validated.stdout, /パック solo（版 1\.0\.0）の中身は正しい形です/);
  const added = run(["pack", "add", solo, "--ref", "v1.0.0"]);
  assert.equal(added.status, 0, added.detail);

  // プロジェクトが approval を書いていなければ、どの層にもない上限は既定値
  const shown = run(["pack", "show", "--json"]);
  assert.equal(shown.status, 0, shown.detail);
  const parsed = JSON.parse(shown.stdout) as Show;
  assert.equal(parsed.config.approval.maxChangedFiles, 8);
  assert.equal(parsed.config.approval.maxChangedLines, 300);
  assert.deepEqual(
    parsed.origins
      .filter((o) => o.key.startsWith("approval."))
      .map((o) => [o.key, o.value, o.layers]),
    [
      ["approval.maxChangedFiles", 8, ["solo"]],
      ["approval.maxChangedLines", 300, ["default"]],
    ],
  );
  const text = run(["pack", "show"]);
  assert.equal(text.status, 0, text.detail);
  assert.match(text.stdout, /approval\.maxChangedFiles = 8 {2}← solo（いちばん小さい値）/);
  assert.match(text.stdout, /approval\.maxChangedLines = 300 {2}← 既定値（いちばん小さい値）/);

  // プロジェクトが書いた上限が入る
  const config = JSON.parse(readFileSync(join(soloRepo, ".okloom", "config.json"), "utf8"));
  write(soloRepo, {
    ".okloom/config.json": json({
      ...config,
      approval: { maxChangedFiles: 20, maxChangedLines: 150 },
    }),
  });
  const withProject = run(["pack", "show", "--json"]);
  assert.equal(withProject.status, 0, withProject.detail);
  const approval = (JSON.parse(withProject.stdout) as Show).config.approval;
  assert.equal(approval.maxChangedFiles, 8);
  assert.equal(approval.maxChangedLines, 150);

  // プロジェクトの設定の決まりは変えない：書いて片方を省けば誤り
  write(soloRepo, {
    ".okloom/config.json": json({ ...config, approval: { maxChangedFiles: 20 } }),
  });
  const partial = run(["pack", "show"]);
  assert.equal(partial.status, 1, partial.detail);
  assert.match(partial.stderr, /approval\.maxChangedLines: 必須です/, partial.detail);
});
