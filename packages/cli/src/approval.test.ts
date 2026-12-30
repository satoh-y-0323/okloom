import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ApprovalInput,
  dependencyFiles,
  type FileChange,
  formatApprovalReport,
  judgeApproval,
  parseNumstat,
} from "./approval.ts";
import { type ApprovalRules, DEFAULT_MODES, DEFAULT_PROFILE } from "./config.ts";
import { LABEL_NO_AUTO_MERGE, OKLOOM_LABELS } from "./forge.ts";

const change = (path: string, added = 1, deleted = 0): FileChange => ({ path, added, deleted });

const baseRules: ApprovalRules = {
  maxChangedFiles: 5,
  maxChangedLines: 100,
  escalatePaths: [],
  escalateLabels: [],
  vulnerabilityUpdates: null,
};

/** どの規則にも当たらない入力 */
const clean: ApprovalInput = {
  rules: baseRules,
  projectDir: ".",
  changes: [change("src/a.ts", 10, 2), change("src/a.test.ts", 20)],
  issueLabels: ["okloom", "self"],
  issueEdit: null,
  e2e: { passedCommands: 1, evidenceFiles: 2 },
  modes: DEFAULT_MODES,
  profile: DEFAULT_PROFILE,
};

const rulesOf = (input: ApprovalInput): string[] => judgeApproval(input).hits.map((h) => h.rule);

test("どの規則にも当たらなければ、自動マージしてよい", () => {
  assert.deepEqual(judgeApproval(clean), {
    autoMerge: true,
    hits: [],
    changedFiles: 2,
    changedLines: 32,
  });
});

test("E2E の証拠がなければ、規則に関係なく人に回す", () => {
  assert.deepEqual(rulesOf({ ...clean, e2e: { passedCommands: 1, evidenceFiles: 0 } }), [
    "e2e_evidence_missing",
  ]);
  assert.deepEqual(rulesOf({ ...clean, e2e: { passedCommands: 0, evidenceFiles: 3 } }), [
    "e2e_evidence_missing",
  ]);
});

test("設定に approval がなければ、すべて人に回す", () => {
  const decision = judgeApproval({ ...clean, rules: null });
  assert.equal(decision.autoMerge, false);
  assert.deepEqual(
    decision.hits.map((h) => h.rule),
    ["not_configured"],
  );
});

test("触ったら人に回すパス：ディレクトリとファイルの形、大文字小文字の違いも当たる", () => {
  const rules = { ...baseRules, escalatePaths: ["CLAUDE.md", "src/secret/"] };
  const hit = judgeApproval({
    ...clean,
    rules,
    changes: [change("claude.md"), change("src/secret/key.ts"), change("src/a.ts")],
  }).hits;
  assert.deepEqual(hit, [
    {
      rule: "escalate_path",
      detail: "人に回すパス（approval.escalatePaths）のファイルを変えています",
      items: ["claude.md", "src/secret/key.ts"],
    },
  ]);
  assert.deepEqual(rulesOf({ ...clean, rules, changes: [change("src/secretary.ts")] }), []);
});

test("触ったら人に回すパスは、プロジェクトのディレクトリから見る", () => {
  const input: ApprovalInput = {
    ...clean,
    projectDir: "examples/web-ts",
    rules: { ...baseRules, escalatePaths: ["src/db/"] },
    changes: [change("examples/web-ts/src/db/schema.ts"), change("examples/web-ts/src/ui.ts")],
  };
  const [hit] = judgeApproval(input).hits;
  assert.equal(hit?.rule, "escalate_path");
  assert.deepEqual(hit?.items, ["examples/web-ts/src/db/schema.ts"]);
});

test("プロジェクトのディレクトリの外を変えたら人に回す", () => {
  const input: ApprovalInput = {
    ...clean,
    projectDir: "examples/web-ts",
    changes: [change("examples/web-ts/src/a.ts"), change("README.md"), change("examples/web-tsx")],
  };
  const [hit] = judgeApproval(input).hits;
  assert.equal(hit?.rule, "outside_project");
  assert.deepEqual(hit?.items, ["README.md", "examples/web-tsx"]);
  // ルートのプロジェクトなら外はない
  assert.deepEqual(rulesOf({ ...input, projectDir: "." }), []);
});

test("依存の定義ファイルを変えたら、規則に書かなくても人に回す", () => {
  const [hit] = judgeApproval({
    ...clean,
    changes: [change("src/a.ts"), change("packages/cli/package.json"), change("uv.lock")],
  }).hits;
  assert.equal(hit?.rule, "dependency_files");
  assert.deepEqual(hit?.items, ["packages/cli/package.json", "uv.lock"]);
  assert.deepEqual(
    dependencyFiles(["a/package.json", "uv.lock", "x/requirements-dev.txt", "src/package.ts"]),
    ["a/package.json", "uv.lock", "x/requirements-dev.txt"],
  );
});

test("依存の定義ファイルは、どの言語のものも人に回し、似た名前のファイルには当てない（#418）", () => {
  const files = [
    // 減らさない
    ...["package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"],
    ...["bun.lock", "bun.lockb", "pyproject.toml", "uv.lock", "poetry.lock", "Pipfile"],
    ...["Pipfile.lock", "requirements.txt", "requirements-dev.txt", "go.mod", "go.sum"],
    ...["Cargo.toml", "Cargo.lock", "Gemfile", "Gemfile.lock", "composer.json", "composer.lock"],
    ...["pom.xml", "build.gradle", "build.gradle.kts"],
    ...["App.csproj", "Lib.fsproj", "Old.vbproj", "Directory.Packages.props"],
    ...["packages.lock.json", "packages.config", "go.work", "go.work.sum", "settings.gradle"],
    ...[
      "settings.gradle.kts",
      "gradle.lockfile",
      "libs.versions.toml",
      "verification-metadata.xml",
    ],
    ...["mix.exs", "mix.lock", "Package.swift", "Package.resolved", "pubspec.yaml", "pubspec.lock"],
    ...["Podfile", "Podfile.lock", "app.gemspec", "pdm.lock", "pylock.toml", "setup.py"],
    ...["setup.cfg", "pnpm-workspace.yaml", "build.sbt"],
  ];
  for (const file of files) {
    for (const path of [file, `apps/web/${file}`]) {
      const hits = judgeApproval({ ...clean, changes: [change(path)] }).hits;
      assert.deepEqual(
        hits.map((hit) => [hit.rule, hit.items]),
        [["dependency_files", [path]]],
      );
    }
  }
  assert.deepEqual(
    dependencyFiles([
      ...["my-package.json", "package.json.md", "docs/package.json/index.md", "tsconfig.json"],
      ...["App.csproj.user", "App.cs", "packages.ts", "versions.toml", "src/setup.ts"],
      ...["mix.ex", "Package.swift.orig", "PackageResolved.swift", "Podfile.md", "gemspec.rb"],
      ...["my_setup.py", "requirements.md", "build.sbt.bak", "gradle.properties", "go.works"],
    ]),
    [],
  );
});

test("変わったファイルの数が上限を超えたら人に回す（上限ちょうどは通す）", () => {
  const changes = Array.from({ length: 5 }, (_, i) => change(`src/f${i}.ts`));
  assert.deepEqual(rulesOf({ ...clean, changes }), []);
  const decision = judgeApproval({ ...clean, changes: [...changes, change("src/f5.ts")] });
  assert.deepEqual(
    decision.hits.map((h) => h.rule),
    ["too_many_files"],
  );
  assert.match(decision.hits[0]?.detail ?? "", /6 個で、上限（approval\.maxChangedFiles）の 5 個/);
});

test("変わった行の数（足した行と消した行の合計）が上限を超えたら人に回す", () => {
  assert.deepEqual(rulesOf({ ...clean, changes: [change("src/a.ts", 60, 40)] }), []);
  const decision = judgeApproval({ ...clean, changes: [change("src/a.ts", 60, 41)] });
  assert.deepEqual(
    decision.hits.map((h) => h.rule),
    ["too_many_lines"],
  );
  assert.equal(decision.changedLines, 101);
  // バイナリ（行数 null）は行に数えず、ファイルには数える
  const binary = judgeApproval({
    ...clean,
    changes: [{ path: "a.png", added: null, deleted: null }],
  });
  assert.equal(binary.changedLines, 0);
  assert.equal(binary.changedFiles, 1);
});

test("Issue に人に回すラベルが付いていたら人に回す", () => {
  const rules = { ...baseRules, escalateLabels: ["security", "okloom:review"] };
  assert.deepEqual(rulesOf({ ...clean, rules }), []);
  const [hit] = judgeApproval({
    ...clean,
    rules,
    issueLabels: ["okloom", "security"],
  }).hits;
  assert.equal(hit?.rule, "issue_label");
  assert.deepEqual(hit?.items, ["security"]);
});

test("Issue に okloom:no-auto-merge が付いていたら、設定の approval の有無にかかわらず人に回す（#288）", () => {
  const labeled = { ...clean, issueLabels: ["okloom", "self", "okloom:no-auto-merge"] };
  const decision = judgeApproval(labeled);
  assert.equal(decision.autoMerge, false);
  assert.deepEqual(decision.hits, [
    {
      rule: "no_auto_merge_label",
      detail:
        "Issue に okloom:no-auto-merge が付いているので、規則に関係なく自動マージせず、okloom:needs-review を付けて人に回します",
      items: ["okloom:no-auto-merge"],
    },
  ]);
  assert.match(
    formatApprovalReport(decision),
    /`no_auto_merge_label`：Issue に okloom:no-auto-merge が付いているので/,
  );
  assert.deepEqual(rulesOf({ ...labeled, rules: null }), ["no_auto_merge_label", "not_configured"]);
  // escalateLabels に書いていなくても効き、書いてあれば issue_label にも当たる
  assert.deepEqual(
    rulesOf({ ...labeled, rules: { ...baseRules, escalateLabels: ["okloom:no-auto-merge"] } }),
    ["no_auto_merge_label", "issue_label"],
  );
  // okloom:needs-review を Issue に付けたときの動きは変えない（escalateLabels に書いたときだけ人に回す）
  assert.equal(judgeApproval({ ...clean, issueLabels: ["okloom:needs-review"] }).autoMerge, true);
});

test("okloom:no-auto-merge は、GitHub と GitLab の口が作るラベルの一覧にあり、判定は口が返すラベルだけから決める（#288）", () => {
  // GitHub（github.ts）と GitLab（gitlab.ts）の ensureLabels は、どちらも OKLOOM_LABELS を作る
  assert.ok(OKLOOM_LABELS.some((label) => label.name === LABEL_NO_AUTO_MERGE));
  // 判定は置き場所を知らない。どの口でも、Issue のラベルにあれば同じ規則に当たる
  for (const issueLabels of [[LABEL_NO_AUTO_MERGE], ["okloom", LABEL_NO_AUTO_MERGE, "x"]]) {
    assert.deepEqual(rulesOf({ ...clean, issueLabels }), ["no_auto_merge_label"]);
  }
});

test("当たった規則はすべて、決まった順に返す", () => {
  const decision = judgeApproval({
    rules: {
      maxChangedFiles: 1,
      maxChangedLines: 1,
      escalatePaths: ["src/"],
      escalateLabels: ["x"],
      vulnerabilityUpdates: null,
    },
    projectDir: "app",
    changes: [change("app/src/a.ts", 5), change("app/package.json"), change("docs/a.md")],
    issueLabels: ["x", "okloom:no-auto-merge"],
    issueEdit: { untrusted: [] },
    e2e: { passedCommands: 0, evidenceFiles: 0 },
    modes: { ...DEFAULT_MODES, evaluator: "off" },
    profile: "waterfall",
    incident: { severity: "high", labels: ["sev1"] },
    securityLabels: ["security"],
  });
  assert.equal(decision.autoMerge, false);
  assert.deepEqual(
    decision.hits.map((h) => h.rule),
    [
      "e2e_evidence_missing",
      "verification_relaxed",
      "waterfall_profile",
      "incident_high_severity",
      "security_issue",
      "no_auto_merge_label",
      "outside_project",
      "dependency_files",
      "escalate_path",
      "too_many_files",
      "too_many_lines",
      "issue_label",
      "issue_edited",
    ],
  );
});

test("取り込んだ後に Issue の題名か本文が変わっていたら、規則に関係なく人に回す（M2 #58）", () => {
  const edited = judgeApproval({ ...clean, issueEdit: { untrusted: [] } });
  assert.equal(edited.autoMerge, false);
  assert.equal(edited.hits[0]?.rule, "issue_edited");
  assert.match(edited.hits[0]?.detail ?? "", /取り込んだ後に Issue の題名か本文が変わりました/);
  const untrusted = judgeApproval({
    ...clean,
    rules: null,
    issueEdit: { untrusted: ["Issue の本文を書き換えた人 someone：権限なし"] },
  });
  assert.deepEqual(
    untrusted.hits.map((hit) => hit.rule),
    ["not_configured", "issue_edited"],
  );
  assert.match(untrusted.hits[1]?.detail ?? "", /書き込み権限のない人が/);
  assert.deepEqual(untrusted.hits[1]?.items, ["Issue の本文を書き換えた人 someone：権限なし"]);
});

test("実行中に Issue が閉じられたら、規則に関係なく人に回し、人がすることを示す（#467）", () => {
  const closed = { ...clean, issueClosed: true };
  assert.deepEqual(rulesOf(closed), ["issue_closed"]);
  assert.deepEqual(rulesOf({ ...closed, rules: null }), ["issue_closed", "not_configured"]);
  assert.match(
    judgeApproval(closed).hits[0]?.detail ?? "",
    /実行中に Issue が閉じられた.*PR を見てマージし、取りやめるなら PR を閉じて/,
  );
  assert.deepEqual(rulesOf({ ...clean, issueClosed: false }), []);
});

test("git diff --numstat -z の出力を読む（バイナリ・空白や日本語を含むパス）", () => {
  assert.deepEqual(parseNumstat("3\t1\tsrc/a.ts\0-\t-\timg/a b.png\0" + "0\t2\tdocs/日本語.md\0"), [
    { path: "src/a.ts", added: 3, deleted: 1 },
    { path: "img/a b.png", added: null, deleted: null },
    { path: "docs/日本語.md", added: 0, deleted: 2 },
  ]);
  assert.deepEqual(parseNumstat(""), []);
  assert.throws(() => parseNumstat("x\ty\0"), /git diff --numstat の出力を読めません/);
});

test("PR に載せる文章に、判定と当たった規則・根拠・差分の大きさを書く", () => {
  const text = formatApprovalReport(
    judgeApproval({ ...clean, rules: { ...baseRules, escalatePaths: ["src/"] } }),
  );
  assert.match(text, /^### 承認判定\n\n判定：\*\*人に回す\*\*/);
  assert.match(text, /- `escalate_path`：.*\n {2}- `src\/a\.ts`\n {2}- `src\/a\.test\.ts`/);
  assert.match(text, /差分の大きさ：2 ファイル、32 行/);
  assert.match(formatApprovalReport(judgeApproval(clean)), /判定：\*\*自動マージしてよい\*\*/);
});

test("検証の段か hook が 1 つでも enforce でなければ、規則に関係なく人に回す（M2 #59）", () => {
  for (const target of ["check", "e2e", "evaluator", "stopHook", "preToolUseHook"] as const) {
    for (const mode of ["off", "observe"] as const) {
      const decision = judgeApproval({ ...clean, modes: { ...DEFAULT_MODES, [target]: mode } });
      assert.equal(decision.autoMerge, false, `${target}=${mode}`);
      assert.deepEqual(decision.hits, [
        {
          rule: "verification_relaxed",
          detail:
            "検証の段か hook が enforce ではありません（設定の modes）。止めずに通した検証があるので、自動マージしません",
          items: [`${target}=${mode}`],
        },
      ]);
    }
  }
  const all = judgeApproval({
    ...clean,
    modes: { ...DEFAULT_MODES, check: "observe", preToolUseHook: "off" },
  });
  assert.deepEqual(all.hits[0]?.items, ["check=observe", "preToolUseHook=off"]);
});

test("テストの品質（#347）は observe なら人に回さず、off なら回す。enforce で確かめられなければ test_quality_unverified で回す", () => {
  assert.equal(
    judgeApproval({ ...clean, modes: { ...DEFAULT_MODES, testQuality: "observe" } }).autoMerge,
    true,
  );
  assert.equal(
    judgeApproval({ ...clean, modes: { ...DEFAULT_MODES, testQuality: "enforce" } }).autoMerge,
    true,
  );
  assert.deepEqual(
    judgeApproval({ ...clean, modes: { ...DEFAULT_MODES, testQuality: "off" } }).hits[0]?.items,
    ["testQuality=off"],
  );
  const unverified = judgeApproval({
    ...clean,
    modes: { ...DEFAULT_MODES, testQuality: "enforce" },
    testQualityUnverified: "lizard を起動できません",
  });
  assert.equal(unverified.autoMerge, false);
  assert.deepEqual(
    unverified.hits.map((h) => [h.rule, h.items]),
    [["test_quality_unverified", ["lizard を起動できません"]]],
  );
});

test("サンドボックス（#348）は off・observe・enforce のどれでも検証を緩めたことに数えず、enforce の外で動かしたコマンドがあれば sandbox_outside で回す", () => {
  for (const sandbox of ["off", "observe", "enforce"] as const) {
    assert.equal(judgeApproval({ ...clean, modes: { ...DEFAULT_MODES, sandbox } }).autoMerge, true);
  }
  const outside = judgeApproval({
    ...clean,
    modes: { ...DEFAULT_MODES, sandbox: "enforce" },
    sandboxOutside: ["e2e: maestro test（外で動かしました）"],
  });
  assert.equal(outside.autoMerge, false);
  assert.deepEqual(
    outside.hits.map((h) => [h.rule, h.items]),
    [["sandbox_outside", ["e2e: maestro test（外で動かしました）"]]],
  );
  // 使おうとした srt の版を確かめていない（#382）
  const unverified = judgeApproval({
    ...clean,
    modes: { ...DEFAULT_MODES, sandbox: "enforce" },
    sandboxUnverified: ["入っている sandbox-runtime は 0.0.99"],
  });
  assert.equal(unverified.autoMerge, false);
  assert.deepEqual(
    unverified.hits.map((h) => [h.rule, h.items]),
    [["sandbox_unverified", ["入っている sandbox-runtime は 0.0.99"]]],
  );
});

test("検証の段が書き換えたファイルに見るべきものがあれば、設定に関係なく人に回す（#446）", () => {
  const item = "check: src/a.ts（この変更に含まれるファイル）";
  const found = judgeApproval({ ...clean, filesRewritten: [item] });
  assert.equal(found.autoMerge, false);
  assert.deepEqual(
    found.hits.map((h) => [h.rule, h.items]),
    [["files_rewritten", [item]]],
  );
  assert.equal(judgeApproval({ ...clean, filesRewritten: [] }).autoMerge, true);
});

test("プロファイルが waterfall なら、ほかの規則に当たらなくても人に回し、理由にウォーターフォールと出す", () => {
  const decision = judgeApproval({ ...clean, profile: "waterfall" });
  assert.equal(decision.autoMerge, false);
  assert.deepEqual(
    decision.hits.map((h) => h.rule),
    ["waterfall_profile"],
  );
  assert.match(decision.hits[0]?.detail ?? "", /プロファイルがウォーターフォール/);
  assert.match(
    formatApprovalReport(decision),
    /`waterfall_profile`：プロファイルがウォーターフォール/,
  );
});

test("プロファイルが agile（書かないときの既定）なら、プロファイルでは人に回さない", () => {
  assert.equal(DEFAULT_PROFILE, "agile");
  assert.equal(judgeApproval({ ...clean, profile: "agile" }).autoMerge, true);
  // ほかの規則に当たれば、agile でもいままでどおり人に回す
  assert.deepEqual(rulesOf({ ...clean, profile: "agile", rules: null }), ["not_configured"]);
});

test("重大度が high の障害は、ほかの規則に当たらなくても人に回す。medium と low は重大度では回さない（M6 #199）", () => {
  const high = judgeApproval({ ...clean, incident: { severity: "high", labels: ["sev1"] } });
  assert.equal(high.autoMerge, false);
  assert.deepEqual(
    high.hits.map((h) => [h.rule, h.items]),
    [["incident_high_severity", ["sev1"]]],
  );
  assert.match(formatApprovalReport(high), /`incident_high_severity`：重大度が high の障害/);
  for (const severity of ["medium", "low"] as const) {
    assert.equal(judgeApproval({ ...clean, incident: { severity, labels: [] } }).autoMerge, true);
  }
  assert.equal(judgeApproval({ ...clean, incident: null }).autoMerge, true);
});

test("セキュリティの事案のラベルが付いていたら、規則に関係なく人に回す（M6 #199）", () => {
  assert.deepEqual(rulesOf({ ...clean, securityLabels: ["security"] }), ["security_issue"]);
  assert.equal(judgeApproval({ ...clean, securityLabels: [] }).autoMerge, true);
});

test("スマホの E2E で動かせず確かめていない OS があれば、規則に関係なく人に回す（M7 #235）", () => {
  const decision = judgeApproval({
    ...clean,
    unverifiedPlatforms: [
      { platform: "ios", reason: "iOS のシミュレーターは macOS でだけ動きます" },
    ],
  });
  assert.equal(decision.autoMerge, false);
  assert.deepEqual(
    decision.hits.map((hit) => [hit.rule, hit.items]),
    [["mobile_platform_unverified", ["ios: iOS のシミュレーターは macOS でだけ動きます"]]],
  );
});

test("依存の脆弱性を直す更新は、approval.vulnerabilityUpdates の条件と lock ファイルの確かめに合えば依存の規則に当てない（#298）", () => {
  const record = {
    alert: 3,
    ghsaId: "GHSA-2222-3333-4444",
    cveId: null,
    ecosystem: "npm",
    package: "left-pad",
    manifest: "app/package-lock.json",
    severity: "high" as const,
    relationship: "direct" as const,
    scope: "runtime" as const,
    vulnerableRange: "< 1.3.1",
    patched: "1.3.1",
    update: null,
  };
  const update = {
    from: ["1.3.0"],
    to: ["1.3.1"],
    bump: "patch" as const,
    fixed: true,
    problems: [],
  };
  const rules: ApprovalRules = {
    ...baseRules,
    vulnerabilityUpdates: {
      maxBump: "minor",
      severities: ["low", "medium", "high", "critical"],
      relationships: ["direct", "transitive"],
      scopes: ["runtime", "development"],
      dependencyFilesOnly: true,
    },
  };
  const input: ApprovalInput = {
    ...clean,
    rules,
    projectDir: "app",
    changes: [change("app/package-lock.json", 3, 3)],
    vulnerability: { record, update },
  };
  assert.deepEqual(rulesOf(input), []);
  // 条件がなければ、依存の規則と脆弱性の規則の両方に当たる
  assert.deepEqual(rulesOf({ ...input, rules: baseRules }), [
    "dependency_files",
    "vulnerability_update",
  ]);
  // 脆弱な版が残っていれば、条件があっても人に回す
  const remaining = judgeApproval({
    ...input,
    vulnerability: {
      record,
      update: { ...update, fixed: false, bump: null, problems: ["残っています"] },
    },
  });
  assert.deepEqual(
    remaining.hits.map((h) => h.rule),
    ["dependency_files", "vulnerability_update"],
  );
  assert.ok(remaining.hits[1]?.items.includes("残っています"));
  // ほかの言語の依存の定義ファイルも変えていれば、対象のマニフェストの外なので人に回す（#418）
  const outside = {
    ...input,
    changes: [change("app/package-lock.json", 3, 3), change("app/pubspec.lock")],
  };
  assert.deepEqual(rulesOf(outside), ["dependency_files", "vulnerability_update"]);
  // 依存の脆弱性の対応でなければ、いままでどおり依存の規則に当たる
  assert.deepEqual(rulesOf({ ...input, vulnerability: null }), ["dependency_files"]);
});

test("ステージングの一時環境の片付けが落ちたら、規則に関係なく人に回し、落ちたコマンドを根拠に載せる（#311）", () => {
  const [hit] = judgeApproval({
    ...clean,
    stagingCleanupFailed: { name: "okloom-run-1", commands: ["sam delete --no-prompts"] },
  }).hits;
  assert.equal(hit?.rule, "staging_cleanup_failed");
  assert.match(hit?.detail ?? "", /okloom-run-1/);
  assert.deepEqual(hit?.items, ["sam delete --no-prompts"]);
  assert.deepEqual(rulesOf({ ...clean, stagingCleanupFailed: null }), []);
});

test("見えない文字が足されていれば、設定の規則に関係なく人に回し、案内を添える。ほかの規則が挙げる名前にも残さない（#481）", () => {
  const item = "src/a.ts の 3 行目：異体字セレクター（U+FE01）が 12 個";
  const decision = judgeApproval({
    ...clean,
    rules: { ...baseRules, escalatePaths: ["src/"] },
    changes: [change("src/a\u202eb.ts")],
    hiddenCharacters: [item],
  });
  assert.deepEqual(
    decision.hits.map((hit) => [hit.rule, hit.items]),
    [
      ["hidden_characters", [item]],
      ["escalate_path", ["src/a[U+202E]b.ts"]],
    ],
  );
  assert.match(decision.hits[0]?.detail ?? "", /`\\u202e` のようなエスケープで書けば/);
  assert.deepEqual(rulesOf({ ...clean, hiddenCharacters: [] }), []);
});
