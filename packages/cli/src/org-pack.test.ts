/**
 * 組織パック（docs/decisions.md「M7 #236」「M7 #237」）の重ね方と版の固定の単体テスト。重ね方と読み方の正本は config.ts、
 * コマンドとスキルのプラグインの組み立ては pack.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
  ConfigError,
  choosePackVersion,
  DEFAULT_APPROVAL,
  DEFAULT_LAYER,
  DEFAULT_SECRET_PATHS,
  isProtectedPath,
  MISSING_E2E_COMMAND,
  matchSecretPath,
  mergePackLayers,
  PACK_MERGE_RULES,
  PROJECT_LAYER,
  packEntryProblem,
  packNameProblem,
  parsePackEntry,
  readResolvedConfigAtRef,
  resolveConfigText,
  validateConfig,
  validatePack,
} from "./config.ts";
import {
  buildPackSkillsPlugin,
  packContentProblems,
  packEntryIn,
  readPackStacksAtRef,
  rewritePackEntry,
  withoutCredentials,
} from "./pack.ts";

const workDir = mkdtempSync(join(tmpdir(), "okloom-org-pack-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const project = {
  version: 1,
  check: { commands: ["npm test"] },
  e2e: { commands: ["npm run e2e"], evidence: ["e2e-results/"] },
  issueLabels: ["okloom"],
};

const pack = (name: string, settings: Record<string, unknown>, extra = {}) => ({
  version: 1,
  name,
  release: "1.0.0",
  ...extra,
  settings,
});

/**
 * パックの置き場所を中身にしたファイルの読み取りと、版のディレクトリの一覧。packs のキーは `<名前>` か
 * `<名前>@<版>`（版を書かなければ中身の release の版に置く）
 */
function layout(packs: Record<string, unknown>): {
  read: (path: string) => string | null;
  list: (path: string) => string[];
} {
  const placed = new Map<string, unknown>();
  for (const [key, value] of Object.entries(packs)) {
    const [name, version] = key.split("@");
    const release = (value as { release?: string }).release ?? "none";
    placed.set(`.okloom/packs/${name}/${version ?? release}`, value);
  }
  return {
    read: (path) => {
      const match = /^(\.okloom\/packs\/[^/]+\/[^/]+)\/okloom-pack\.json$/.exec(path);
      const value = match === null ? undefined : placed.get(match[1] as string);
      return value === undefined ? null : JSON.stringify(value);
    },
    list: (path) =>
      [...placed.keys()]
        .filter((dir) => dir.startsWith(`${path}/`))
        .map((dir) => dir.slice(path.length + 1)),
  };
}

function resolve(config: Record<string, unknown>, packs: Record<string, unknown>) {
  const { read, list } = layout(packs);
  return resolveConfigText(JSON.stringify(config), "config.json", read, list);
}

test("パックの名前は英小文字・数字・-・_ で、project は使えない", () => {
  assert.equal(packNameProblem("acme-sales_1"), undefined);
  assert.notEqual(packNameProblem("Acme"), undefined);
  assert.notEqual(packNameProblem("../acme"), undefined);
  assert.notEqual(packNameProblem(PROJECT_LAYER), undefined);
  assert.notEqual(packNameProblem(DEFAULT_LAYER), undefined);
});

test("validatePack：形・名前・settings を設定と同じ規則で確かめる", () => {
  const ok = validatePack(
    pack("acme", { protectedPaths: ["contracts/"] }, { release: "1.0.0", layer: "company" }),
    "acme",
  );
  assert.ok(ok.ok);
  assert.equal(ok.pack.release, "1.0.0");
  assert.equal(ok.pack.layer, "company");

  const bad = validatePack(
    {
      version: 2,
      name: "acme",
      color: "red",
      settings: { packs: ["x"], version: 1, approval: { maxChangedFiles: 0, maxChangedLines: 5 } },
    },
    "other",
  );
  assert.ok(!bad.ok);
  assert.deepEqual(bad.problems, [
    "color: 知らない項目です（書き間違いでないか確かめてください）",
    "version: 1 にしてください（いまの値: 2）",
    "name: acme: 置き場所のディレクトリの名前（other）と同じにしてください",
    "settings.version: パックには書けません（プロジェクトの設定だけが決めます）",
    "settings.packs: パックには書けません（プロジェクトの設定だけが決めます）",
    "settings.approval.maxChangedFiles: 1 以上の整数にしてください（いまの値: 0）",
  ]);

  // 伏せる形だけを足すパック（情報源はプロジェクトが書く）
  assert.ok(
    validatePack(pack("acme", { investigation: { redact: [{ name: "emp", pattern: "E-\\d+" }] } }))
      .ok,
  );
});

test("validatePack：approval の大きさの上限は片方だけ書ける。書いた値は確かめる（#270）", () => {
  assert.ok(validatePack(pack("acme", { approval: { maxChangedFiles: 8 } })).ok);
  assert.ok(validatePack(pack("acme", { approval: { maxChangedLines: 120 } })).ok);
  const bad = validatePack(pack("acme", { approval: { maxChangedLines: 0, files: 1 } }));
  assert.ok(!bad.ok);
  assert.deepEqual(bad.problems, [
    "settings.approval.files: 知らない項目です（書き間違いでないか確かめてください）",
    "settings.approval.maxChangedLines: 1 以上の整数にしてください（いまの値: 0）",
  ]);
});

test("approval の上限を片方だけ書いたパック：下の層の値か既定値が入る（#270）", () => {
  const filesOnly = { acme: pack("acme", { approval: { maxChangedFiles: 8 } }) };
  // プロジェクトが approval を書いていなければ、どの層にもない上限は既定値
  const defaults = resolve({ ...project, packs: ["acme"] }, filesOnly);
  assert.deepEqual(defaults.config.approval, {
    maxChangedFiles: 8,
    maxChangedLines: DEFAULT_APPROVAL.maxChangedLines,
    escalatePaths: [],
    escalateLabels: [],
    vulnerabilityUpdates: null,
  });
  const origin = (resolved: typeof defaults, key: string) =>
    resolved.origins.find((o) => o.key === key);
  assert.deepEqual(origin(defaults, "approval.maxChangedFiles")?.layers, ["acme"]);
  assert.deepEqual(origin(defaults, "approval.maxChangedLines"), {
    key: "approval.maxChangedLines",
    value: DEFAULT_APPROVAL.maxChangedLines,
    layers: [DEFAULT_LAYER],
    rule: "min",
  });

  // 下の層（別のパック）が書いた上限が入る
  const lower = resolve(
    { ...project, packs: ["acme", "acme-sales"] },
    {
      ...filesOnly,
      "acme-sales": pack("acme-sales", { approval: { maxChangedLines: 900 } }),
    },
  );
  assert.equal(lower.config.approval?.maxChangedFiles, 8);
  assert.equal(lower.config.approval?.maxChangedLines, 900);
  assert.deepEqual(origin(lower, "approval.maxChangedLines")?.layers, ["acme-sales"]);

  // プロジェクトが書いた上限が入り、パックの片方はそれより緩められない
  const withProject = resolve(
    { ...project, packs: ["acme"], approval: { maxChangedFiles: 20, maxChangedLines: 50 } },
    filesOnly,
  );
  assert.equal(withProject.config.approval?.maxChangedFiles, 8);
  assert.equal(withProject.config.approval?.maxChangedLines, 50);
  assert.ok(!withProject.origins.some((o) => o.layers.includes(DEFAULT_LAYER)));

  // プロジェクトの設定の決まりは変えない：approval を書いて片方を省き、どの層にもなければ誤り
  assert.throws(
    () => resolve({ ...project, packs: ["acme"], approval: { escalateLabels: ["x"] } }, filesOnly),
    /approval\.maxChangedLines: 必須です/,
  );
  assert.throws(
    () => resolve({ ...project, approval: { maxChangedFiles: 3 } }, {}),
    /approval\.maxChangedLines: 必須です/,
  );
});

test("重ね方の一覧は、設定の項目をすべて扱う", () => {
  const valid = validateConfig(project);
  assert.ok(valid.ok);
  for (const key of Object.keys(valid.config)) {
    if (key === "check") continue;
    assert.ok(
      Object.keys(PACK_MERGE_RULES).some((rule) => rule === key || rule.startsWith(`${key}.`)),
      `${key} の重ね方がありません`,
    );
  }
});

test("安全に関わる項目は、下の層で緩められない", () => {
  const resolved = resolve(
    {
      ...project,
      packs: ["acme", "acme-sales"],
      protectedPaths: [],
      approval: { maxChangedFiles: 100, maxChangedLines: 1000, escalateLabels: ["p-label"] },
      modes: { preToolUseHook: "off", check: "observe" },
      profile: "agile",
      budget: { maxCostUsd: 50 },
      maxFailures: 9,
      production: { deny: ["deploy-project"] },
      testQuality: { maxCcnIncrease: 8, maxFunctionCcn: 12 },
    },
    {
      acme: pack("acme", {
        protectedPaths: ["contracts/"],
        approval: { maxChangedFiles: 5, maxChangedLines: 200, escalatePaths: ["billing/"] },
        modes: { preToolUseHook: "enforce" },
        profile: "waterfall",
        budget: { maxCostUsd: 3 },
        production: { deny: ["kubectl apply"] },
        testQuality: { maxCcnIncrease: 3 },
      }),
      "acme-sales": pack("acme-sales", {
        protectedPaths: ["contracts/", "pricing/"],
        approval: { maxChangedFiles: 20, maxChangedLines: 100, escalateLabels: ["sales"] },
        maxFailures: 2,
        modes: { testQuality: "enforce" },
      }),
    },
  );
  const { config } = resolved;
  assert.deepEqual(config.packs, ["acme", "acme-sales"]);
  assert.ok(isProtectedPath(config, "contracts/terms.md"));
  assert.ok(isProtectedPath(config, "pricing/table.csv"));
  assert.deepEqual(config.approval, {
    maxChangedFiles: 5,
    maxChangedLines: 100,
    escalatePaths: ["billing/"],
    escalateLabels: ["sales", "p-label"],
    vulnerabilityUpdates: null,
  });
  assert.equal(config.modes.preToolUseHook, "enforce");
  assert.equal(config.modes.check, "observe", "パックが書かないモードはプロジェクトが決める");
  assert.equal(config.profile, "waterfall");
  assert.equal(config.budget.maxCostUsd, 3);
  assert.equal(config.maxFailures, 2);
  assert.deepEqual(config.production.deny, ["kubectl apply", "deploy-project"]);
  // テストの品質の閾値は厳しいほう（小さい値）、モードは強いほう（#347）
  assert.equal(config.testQuality.maxCcnIncrease, 3);
  assert.equal(config.testQuality.maxFunctionCcn, 12);
  assert.equal(config.modes.testQuality, "enforce");
  // 出どころ
  const from = (key: string, value?: unknown) =>
    resolved.origins.find(
      (o) =>
        o.key === key && (value === undefined || JSON.stringify(o.value) === JSON.stringify(value)),
    );
  assert.deepEqual(from("protectedPaths", "contracts/")?.layers, ["acme", "acme-sales"]);
  assert.deepEqual(from("approval.maxChangedFiles")?.layers, ["acme"]);
  assert.deepEqual(from("approval.maxChangedLines")?.layers, ["acme-sales"]);
  assert.deepEqual(from("modes.preToolUseHook")?.layers, ["acme"]);
  assert.equal(from("modes.preToolUseHook")?.rule, "strongest");
  assert.deepEqual(from("issueLabels")?.layers, [PROJECT_LAYER]);
});

test("秘密らしいファイル：下の層の allow で、上の層の add と既定を打ち消せない", () => {
  const resolved = resolve(
    { ...project, packs: ["acme"], secrets: { allow: ["db.secret", ".npmrc", "keep.txt"] } },
    { acme: pack("acme", { secrets: { add: ["*.secret"], allow: ["public.secret"] } }) },
  );
  const { secrets } = resolved.config;
  assert.equal(secrets.upper?.length, 1);
  assert.equal(matchSecretPath(secrets, "config/db.secret"), "*.secret");
  assert.equal(matchSecretPath(secrets, ".npmrc"), ".npmrc", "パックの層は既定も含めて判定する");
  assert.equal(matchSecretPath(secrets, "public.secret"), null, "パック自身の allow は効く");
  assert.equal(matchSecretPath(secrets, "keep.txt"), null);

  // secrets を書かないパックは層の判定を足さず、プロジェクトがこれまでどおり決める
  const free = resolve(
    { ...project, packs: ["acme"], secrets: { allow: [".npmrc"] } },
    { acme: pack("acme", { protectedPaths: ["x/"] }) },
  );
  assert.equal(free.config.secrets.upper, undefined);
  assert.equal(matchSecretPath(free.config.secrets, ".npmrc"), null);
  assert.ok(DEFAULT_SECRET_PATHS.includes(".npmrc"));
});

test("上書きする項目は下の層が、足す項目は上の層が先", () => {
  const resolved = resolve(
    { ...project, packs: ["acme"], setup: ["npm ci"] },
    {
      acme: pack("acme", {
        setup: ["make setup"],
        issueLabels: ["acme-okloom"],
        check: { commands: ["okloom rules check", "npm test"] },
        effort: { worker: "high" },
      }),
    },
  );
  assert.deepEqual(resolved.config.setup, ["npm ci"]);
  assert.deepEqual(resolved.config.issueLabels, ["okloom"]);
  assert.deepEqual(resolved.config.check.commands, ["okloom rules check", "npm test"]);
  assert.equal(resolved.config.effort.worker, "high", "プロジェクトが書かなければパックのもの");
});

test("調査キット：情報源はつなぎ、伏せる形は合わせ、情報源がなければ集めない", () => {
  const redact = { name: "emp", pattern: "E-\\d+" };
  const withSources = resolve(
    {
      ...project,
      packs: ["acme"],
      investigation: { sources: [{ id: "app", file: "/var/log/app.log" }] },
    },
    { acme: pack("acme", { investigation: { redact: [redact], maxTotalBytes: 1024 } }) },
  );
  assert.deepEqual(withSources.config.investigation?.redact, [redact]);
  assert.equal(withSources.config.investigation?.maxTotalBytes, 1024);
  assert.equal(withSources.config.investigation?.sources.length, 1);

  const none = resolve(
    { ...project, packs: ["acme"] },
    { acme: pack("acme", { investigation: { redact: [redact] } }) },
  );
  assert.equal(none.config.investigation, null);
  assert.ok(!none.origins.some((o) => o.key.startsWith("investigation.")));
});

test("e2e.tests が上の層の保護されたパスと重なれば誤り", () => {
  assert.throws(
    () =>
      resolve(
        { ...project, packs: ["acme"], e2e: { ...project.e2e, tests: ["contracts/e2e/"] } },
        { acme: pack("acme", { protectedPaths: ["contracts/"] }) },
      ),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.problems.some((p) =>
        p.includes("e2e.tests[0]: contracts/e2e/: 組織パック acme の保護されたパス（contracts/）"),
      ),
  );
});

test("パックがない・形が違う・名前が違うときは設定の誤り", () => {
  const problems = (config: Record<string, unknown>, packs: Record<string, unknown>) => {
    try {
      resolve(config, packs);
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      return error.problems;
    }
    assert.fail("誤りになりません");
  };
  assert.deepEqual(problems({ ...project, packs: ["acme"] }, {}), [
    "packs: acme: .okloom/packs/acme/ に写しがありません（okloom pack add で写してください）",
  ]);
  assert.deepEqual(problems({ ...project, packs: ["acme"] }, { acme: pack("other", {}) }), [
    ".okloom/packs/acme/1.0.0/okloom-pack.json: name: other: 置き場所のディレクトリの名前（acme）と同じにしてください",
  ]);
  assert.match(
    problems({ ...project, packs: ["acme", "acme"] }, { acme: pack("acme", {}) }).join("\n"),
    /packs\[1\]: acme: 同じ名前が 2 回あります/,
  );
  assert.match(
    problems({ ...project, packs: ["../x"] }, {}).join("\n"),
    /packs\[0\]: \.\.\/x: 英小文字/,
  );
});

test("プロジェクトの設定の書き間違いは、パックがあってもなくても同じ文で知らせる（#462）", () => {
  const problems = (config: Record<string, unknown>, packs: Record<string, unknown>) => {
    try {
      resolve(config, packs);
      return [];
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      return error.problems;
    }
  };
  const acme = {
    acme: pack("acme", {
      secrets: { add: ["*.secret"] },
      production: { deny: ["deploy"] },
      protectedPaths: ["contracts/"],
    }),
  };
  const wrong: Record<string, unknown>[] = [
    { protectedPath: ["x/"] },
    { protectedPaths: "x/" },
    { secrets: { paths: ["*.x"] } },
    { production: { denny: ["x"] } },
    { budget: { maxCost: 3 } },
    { modes: { testquality: "observe" } },
    { sandbox: { denny: [] } },
    { approval: { ...DEFAULT_APPROVAL, maxFile: 3 } },
    { poc: { dir: "docs" } },
    { vulnerabilityAlerts: true },
  ];
  for (const extra of wrong) {
    const alone = problems({ ...project, ...extra }, {});
    assert.notEqual(alone.length, 0, JSON.stringify(extra));
    assert.deepEqual(problems({ ...project, ...extra, packs: ["acme"] }, acme), alone);
  }
  assert.deepEqual(problems({ ...project, packs: ["acme"] }, acme), []);
});

test("版の固定：固定した版の写しを読み、固定がなければ 1 つの版だけ読んで警告する（M7 #237）", () => {
  const two = {
    "acme@1.0.0": pack("acme", { protectedPaths: ["old/"] }),
    "acme@2.0.0": pack("acme", { protectedPaths: ["new/"] }, { release: "2.0.0" }),
  };
  const pinned = resolve({ ...project, packs: ["acme@2.0.0"] }, two);
  assert.deepEqual(pinned.warnings, []);
  assert.ok(isProtectedPath(pinned.config, "new/a"));
  assert.ok(!isProtectedPath(pinned.config, "old/a"));
  assert.deepEqual(
    pinned.packs.map((p) => [p.name, p.version, p.pinned, p.dir]),
    [["acme", "2.0.0", true, ".okloom/packs/acme/2.0.0"]],
  );
  assert.deepEqual(pinned.config.packs, ["acme@2.0.0"]);

  const unpinned = resolve({ ...project, packs: ["acme"] }, { acme: pack("acme", {}) });
  assert.equal(unpinned.packs[0]?.pinned, false);
  assert.deepEqual(unpinned.warnings, [
    'packs: acme: 版を固定していません。"acme@1.0.0" のように版を書いてください（いまの写しは 1.0.0）',
  ]);

  const problems = (config: Record<string, unknown>, packs: Record<string, unknown>) => {
    try {
      resolve(config, packs);
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      return error.problems.join("\n");
    }
    assert.fail("誤りになりません");
  };
  assert.match(
    problems({ ...project, packs: ["acme"] }, two),
    /版が 2 つあります（1\.0\.0・2\.0\.0）/,
  );
  assert.match(
    problems({ ...project, packs: ["acme@3.0.0"] }, two),
    /acme@3\.0\.0: \.okloom\/packs\/acme\/3\.0\.0\/ がありません.*いまある版: 1\.0\.0・2\.0\.0/,
  );
  // 置き場所の版と写しの release が違う（写しを手で差し替えた）
  assert.match(
    problems(
      { ...project, packs: ["acme@1.0.0"] },
      { "acme@1.0.0": pack("acme", {}, { release: "1.1.0" }) },
    ),
    /写しの版（1\.1\.0）が、置き場所の版（1\.0\.0）と違います/,
  );
  assert.match(
    problems({ ...project, packs: ["acme@../x"] }, {}),
    /packs\[0\]: acme@\.\.\/x: 版は/,
  );
  assert.match(
    problems({ ...project, packs: ["acme@1.0.0", "acme@2.0.0"] }, two),
    /packs\[1\]: acme@2\.0\.0: 同じ名前が 2 回あります/,
  );
  assert.ok(
    !validatePack(pack("acme", {}, { release: "1.0/x" })).ok,
    "release はパスに使える文字だけ",
  );
});

test("parsePackEntry・choosePackVersion", () => {
  assert.deepEqual(parsePackEntry("acme@1.2.0"), { name: "acme", version: "1.2.0" });
  assert.deepEqual(parsePackEntry("acme"), { name: "acme", version: null });
  assert.equal(packEntryProblem("acme@1.2.0+build.1"), undefined);
  assert.notEqual(packEntryProblem("acme@"), undefined);
  assert.deepEqual(choosePackVersion({ name: "acme", version: null }, ["3"]), {
    ok: true,
    version: "3",
  });
  assert.equal(choosePackVersion({ name: "acme", version: "2" }, ["1"]).ok, false);
});

test("rewritePackEntry：packs のそのパックの項目だけを書き換え、ほかの書き方は変えない", () => {
  const text =
    '{\n  "version": 1,\n  "packs": ["acme", "acme-sales@1.0.0"],\n  "note": "packs"\n}\n';
  assert.equal(
    rewritePackEntry(text, "acme", "acme@2.0.0"),
    '{\n  "version": 1,\n  "packs": ["acme@2.0.0", "acme-sales@1.0.0"],\n  "note": "packs"\n}\n',
  );
  assert.equal(
    rewritePackEntry(text, "acme-sales", "acme-sales@0.9.0"),
    '{\n  "version": 1,\n  "packs": ["acme", "acme-sales@0.9.0"],\n  "note": "packs"\n}\n',
  );
  assert.equal(packEntryIn(text, "acme-sales"), "acme-sales@1.0.0");
  assert.equal(packEntryIn(text, "other"), undefined);
});

test("mergePackLayers：プロジェクトの値の形が違えば、検証で誤りが出るようにそのまま残す", () => {
  const merged = mergePackLayers([{ name: "acme", settings: { protectedPaths: ["a/"] } }], {
    ...project,
    protectedPaths: "b/",
    approval: 3,
    unknownKey: true,
  });
  assert.equal(merged.value.protectedPaths, "b/");
  assert.equal(merged.value.approval, 3);
  assert.equal(merged.value.unknownKey, true);
});

function git(args: readonly string[], cwd: string): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const stacks = (name: string) => ({
  version: 1,
  stacks: [{ name, description: "説明", reason: "理由", language: "TypeScript" }],
});

const skill = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: ${name} の説明\n---\n\n${body}\n`;

test("readResolvedConfigAtRef と buildPackSkillsPlugin：ベースのコミットのパックを読み、スキルは下の層が上書きする", () => {
  const repo = join(workDir, "repo");
  mkdirSync(repo, { recursive: true });
  git(["init", "--quiet", "--initial-branch=main"], repo);
  git(["config", "user.name", "okloom-test"], repo);
  git(["config", "user.email", "okloom-test@example.invalid"], repo);
  write(repo, {
    "app/.okloom/config.json": JSON.stringify({ ...project, packs: ["acme@1.0.0", "acme-sales"] }),
    ".okloom/packs/acme/1.0.0/okloom-pack.json": JSON.stringify(
      pack("acme", { protectedPaths: ["contracts/"] }),
    ),
    ".okloom/packs/acme/1.0.0/skills/coding-rules/SKILL.md": skill("coding-rules", "会社の規約"),
    ".okloom/packs/acme/1.0.0/skills/checklist/SKILL.md": skill(
      "checklist",
      "会社のチェックリスト",
    ),
    ".okloom/packs/acme/1.0.0/skills/glossary/SKILL.md": skill("glossary", "会社の用語集"),
    ".okloom/packs/acme/1.0.0/stacks.json": JSON.stringify(stacks("会社の標準")),
    ".okloom/packs/acme/2.0.0/stacks.json": JSON.stringify(stacks("新しい版の標準")),
    ".okloom/packs/acme-sales/1.0.0/stacks.json": JSON.stringify(stacks("部署の標準")),
    ".okloom/packs/acme/2.0.0/okloom-pack.json": JSON.stringify(
      pack("acme", {}, { release: "2.0.0" }),
    ),
    ".okloom/packs/acme/2.0.0/skills/coding-rules/SKILL.md": skill("coding-rules", "新しい規約"),
    ".okloom/packs/acme-sales/1.0.0/okloom-pack.json": JSON.stringify(pack("acme-sales", {})),
    ".okloom/packs/acme-sales/1.0.0/skills/checklist/SKILL.md": skill(
      "checklist",
      "部署のチェックリスト",
    ),
    ".okloom/packs/acme-sales/1.0.0/skills/checklist/refs/incident.md": "障害 #12\n",
    "app/.claude/skills/glossary/SKILL.md": skill("glossary", "プロジェクトの用語集"),
  });
  git(["add", "-A"], repo);
  git(["commit", "--quiet", "-m", "init"], repo);
  const base = git(["rev-parse", "HEAD"], repo);
  // コミットの後に作業ツリーで変えても、ベースのコミットのものを読む
  write(repo, { ".okloom/packs/acme/1.0.0/okloom-pack.json": JSON.stringify(pack("acme", {})) });

  const resolved = readResolvedConfigAtRef({ repoDir: repo, ref: base, projectDir: "app" });
  assert.ok(isProtectedPath(resolved.config, "contracts/a.md"));
  assert.deepEqual(
    resolved.packs.map((p) => `${p.name}@${p.version}`),
    ["acme@1.0.0", "acme-sales@1.0.0"],
  );
  assert.equal(resolved.warnings.length, 1, "固定していない acme-sales だけ警告する");

  const out = join(workDir, "plugin");
  const built = buildPackSkillsPlugin({
    repoDir: join(repo, "app"),
    ref: base,
    projectDir: "app",
    packs: resolved.config.packs,
    outDir: out,
  });
  assert.deepEqual(built?.skills, ["checklist", "coding-rules"]);
  assert.match(readFileSync(join(out, "skills", "checklist", "SKILL.md"), "utf8"), /部署の/);
  assert.equal(
    readFileSync(join(out, "skills", "checklist", "refs", "incident.md"), "utf8"),
    "障害 #12\n",
  );
  assert.match(
    readFileSync(join(out, "skills", "coding-rules", "SKILL.md"), "utf8"),
    /会社の規約/,
    "固定した版のスキルを渡す",
  );
  assert.ok(!existsSync(join(out, "skills", "glossary")), "プロジェクトに同じ名前があれば渡さない");
  assert.ok(existsSync(join(out, ".claude-plugin", "plugin.json")));
  assert.equal(
    buildPackSkillsPlugin({ repoDir: repo, ref: base, projectDir: "app", packs: [], outDir: out }),
    null,
  );

  // 組織の推奨スタック（#345）：固定した版の stacks.json を、層の上から順につなぐ
  const read = readPackStacksAtRef({ repoDir: repo, ref: base, packs: resolved.config.packs });
  assert.deepEqual(read.problems, []);
  assert.deepEqual(
    read.stacks.map((s) => [s.pack, s.name]),
    [
      ["acme", "会社の標準"],
      ["acme-sales", "部署の標準"],
    ],
  );
});

test("packContentProblems：パックのリポジトリの中身を確かめる", () => {
  const files = (entries: Record<string, string>) =>
    new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.from(v)]));
  const ok = packContentProblems(
    files({
      "okloom-pack.json": JSON.stringify(pack("acme", {})),
      "rule-checks.json": JSON.stringify({ version: 1, source: "rules.md", checks: [] }),
      "skills/rules/SKILL.md": skill("rules", "x"),
      "stacks.json": JSON.stringify(stacks("標準")),
    }),
    true,
  );
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.pack?.name, "acme");
  const bad = packContentProblems(
    files({
      "rule-checks.json": "{}",
      "skills/rules/SKILL.md": skill("other", "x"),
      "skills/Bad/SKILL.md": "x",
      "skills/empty/notes.md": "x",
      "stacks.json": JSON.stringify({ version: 1, stacks: [] }),
    }),
    true,
  );
  assert.match(bad.problems.join("\n"), /stacks\.json: stacks: /);
  assert.equal(bad.pack, null);
  assert.match(bad.problems.join("\n"), /okloom-pack\.json がありません/);
  assert.match(bad.problems.join("\n"), /rule-checks\.json: /);
  assert.match(bad.problems.join("\n"), /skills\/rules\/SKILL\.md: /);
  assert.match(bad.problems.join("\n"), /skills\/Bad: スキルの名前/);
  assert.match(bad.problems.join("\n"), /skills\/empty\/SKILL\.md がありません/);
});

test("withoutCredentials：URL の利用者名とパスワードを落とす", () => {
  assert.equal(
    withoutCredentials("https://user:token@example.com/acme/pack.git"),
    "https://example.com/acme/pack.git",
  );
  assert.equal(
    withoutCredentials("git@example.com:acme/pack.git"),
    "git@example.com:acme/pack.git",
  );
  assert.equal(withoutCredentials("/tmp/pack"), "/tmp/pack");
});

test("E2E のコマンドがまだない設定は、頼んだときだけ仮の値で読み、パックに E2E があればそれを使う（#432）", () => {
  const { e2e: _, ...rest } = project;
  const { read: file, list } = layout({ acme: pack("acme", { e2e: project.e2e }) });
  const read = (config: unknown, allow: boolean) =>
    resolveConfigText(JSON.stringify(config), "config.json", file, list, allow).config;
  assert.throws(() => read(rest, false), ConfigError);
  assert.deepEqual(read(rest, true).e2e.commands, [MISSING_E2E_COMMAND]);
  assert.deepEqual(read({ ...rest, e2e: { commands: [], evidence: [] } }, true).e2e.commands, [
    MISSING_E2E_COMMAND,
  ]);
  assert.deepEqual(read(project, true).e2e.commands, project.e2e.commands);
  assert.deepEqual(read({ ...rest, packs: ["acme"] }, true).e2e.commands, project.e2e.commands);
  // ほかの誤りは、いままでどおり示す
  assert.throws(() => read({ ...rest, version: 2 }, true), ConfigError);
});
