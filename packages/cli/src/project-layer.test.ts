import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_INCIDENT_DRAFT } from "./incident.ts";
import {
  apiSigns,
  buildLayerPrompt,
  CORE_VERIFY_SKILL,
  checkSkillFile,
  E2E_KINDS,
  formatLayerPullRequestBody,
  type LayerMaterials,
  legacyGenericHeadings,
  normalizeMapPath,
  type ProjectDraft,
  type ProjectMaterials,
  parseLayerDraft,
  renderClaudeMd,
  renderConfig,
  renderVerifySkill,
  skippedLayerCheck,
  summarizeLayerCheck,
} from "./project-layer.ts";
import type { ProjectReport, ReadinessFile } from "./readiness.ts";
import { PR_BODY_MAX_CHARS } from "./report.ts";
import type { Project, StackFile } from "./stack.ts";

const project: Project = {
  path: "web",
  stacks: [
    {
      ecosystem: "node",
      runtime: {
        name: "node",
        version: {
          status: "detected",
          value: "24.1.0",
          evidence: [{ file: "web/.nvmrc", detail: "24.1.0" }],
        },
        evidence: [],
      },
      language: { name: "typescript", version: { status: "unknown" }, evidence: [] },
      packageManager: { name: { status: "manual", value: "npm" }, version: { status: "unknown" } },
      frameworks: [],
      tools: [
        {
          name: "playwright",
          version: {
            status: "detected",
            value: "1.60.0",
            evidence: [{ file: "web/package-lock.json", detail: "x" }],
          },
          evidence: [],
        },
      ],
    },
  ],
  databases: [],
  cloud: [],
  desktop: [],
  mobile: [],
  workspaces: [],
  unsupported: [],
};

const report: ProjectReport = {
  path: "web",
  commands: [
    {
      command: "npm run check",
      stage: "check",
      categories: ["check"],
      sources: [{ kind: "scripts", file: "web/package.json", detail: "scripts.check" }],
      note: null,
      verdict: "pass",
      outcomes: ["pass", "pass", "pass"],
      attempts: [],
      evidence: [],
      reason: null,
    },
    {
      command: "npm run test:e2e",
      stage: "e2e",
      categories: ["e2e"],
      sources: [{ kind: "scripts", file: "web/package.json", detail: "scripts.test:e2e" }],
      note: null,
      verdict: "flaky",
      outcomes: ["pass", "fail", "pass"],
      attempts: [],
      evidence: [],
      reason: null,
    },
  ],
  excluded: [],
  notes: [],
  criteria: { checkPasses: true, e2ePasses: false, evalSet: false },
  gaps: [{ kind: "flaky", message: "npm run test:e2e は不安定", commands: ["npm run test:e2e"] }],
  config: {
    version: 1,
    setup: ["npm ci"],
    check: { commands: ["npm run check"] },
    e2e: { commands: ["npm run e2e"], evidence: ["test-results/"] },
    protectedPaths: ["e2e/"],
    issueLabels: ["okloom"],
    maxFailures: 3,
    approval: { maxChangedFiles: 10, maxChangedLines: 300 },
    profile: "agile",
  },
  configProblems: [],
};

const materials: ProjectMaterials = {
  project,
  report,
  baseline: null,
  app: {
    kind: "web",
    start: "npm start",
    portEnv: "PORT",
    evidence: [{ file: "web/package.json", detail: "scripts.start" }],
  },
  appReason: null,
  packs: null,
};

const draft: ProjectDraft = {
  path: "web",
  overview: "タスクの一覧を管理する Web アプリ。",
  map: [
    { path: "src/", description: "サーバーと画面 | テンプレート" },
    { path: "e2e/", description: "Playwright の E2E" },
  ],
  verify: {
    kinds: ["web"],
    perspectives: [{ target: "一覧の画面", check: "タスクを足すと一覧の先頭に出る" }],
  },
};

const stackFile: StackFile = {
  version: 1,
  detectedAt: "2026-12-11T00:00:00.000Z",
  confirmedAt: "2026-12-11T00:01:00.000Z",
  projects: [project],
  warnings: [],
};

const readiness: ReadinessFile = {
  version: 2,
  generatedAt: "2026-12-11T00:02:00.000Z",
  stackConfirmedAt: "2026-12-11T00:01:00.000Z",
  location: { kind: "worktree", commit: "a".repeat(40), uncommittedChanges: false },
  runs: 3,
  timeoutSeconds: 600,
  projects: [report],
};

const layer: LayerMaterials = { stack: stackFile, readiness, projects: [materials] };

const exists = new Set(["web/src/", "web/e2e/", "web/package.json"]);
const existsIn = (projectPath: string, entry: string) => exists.has(`${projectPath}/${entry}`);

test("normalizeMapPath はプロジェクトの中の相対パスにそろえ、外を指すものは断る", () => {
  assert.equal(normalizeMapPath("./src\\app/"), "src/app/");
  assert.equal(normalizeMapPath("package.json"), "package.json");
  assert.equal(normalizeMapPath("../other"), null);
  assert.equal(normalizeMapPath("/etc/passwd"), null);
  assert.equal(normalizeMapPath("C:/x"), null);
  assert.equal(normalizeMapPath("./"), null);
});

test("parseLayerDraft は正しい下書きを受け付け、場所をそろえる", () => {
  const result = parseLayerDraft(
    {
      projects: [
        {
          ...draft,
          map: [
            { path: "./src/", description: " サーバー " },
            { path: "package.json", description: "scripts" },
          ],
        },
      ],
    },
    ["web"],
    existsIn,
  );
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.value.projects[0]?.map, [
    { path: "src/", description: "サーバー" },
    { path: "package.json", description: "scripts" },
  ]);
});

test("parseLayerDraft は形と中身の誤りをすべて挙げる", () => {
  const result = parseLayerDraft(
    {
      extra: 1,
      projects: [
        {
          path: "web",
          overview: "# 見出し\n本文",
          map: [
            { path: "src/", description: "1 行目\n2 行目" },
            { path: "nothing/", description: "ない" },
            { path: "../x", description: "外" },
            { path: "src/", description: "重なり" },
          ],
          verify: { kinds: ["web", "tv"], perspectives: [{ target: "", check: "x", note: 1 }] },
        },
        { path: "web", overview: "x", map: [], verify: {} },
        { path: "other", overview: "x", map: [], verify: {} },
      ],
    },
    ["web", "api"],
    existsIn,
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  const text = result.problems.join("\n");
  for (const expected of [
    "応答: 知らない項目 extra",
    "overview: 見出し（#）を使わないでください",
    "map[0] の description: 1 行にしてください",
    "map[1]: nothing/ はありません",
    "map[2]: path はプロジェクトの中の相対パスにしてください",
    "map[3]: src/ が 2 回あります",
    '"tv" は',
    "perspectives[0]: 知らない項目 note",
    "perspectives[0] の target: 空でない文字列にしてください",
    "projects[1]: プロジェクト web が 2 回あります",
    'projects[2]: path "other" は材料のプロジェクトにありません',
    "プロジェクト api がありません",
  ]) {
    assert.ok(text.includes(expected), `「${expected}」がない:\n${text}`);
  }
  assert.deepEqual(parseLayerDraft(null, ["web"], existsIn), {
    ok: false,
    problems: ["応答に projects の配列がありません"],
  });
});

test("checkSkillFile は frontmatter の name・description と本文を確かめる", () => {
  assert.deepEqual(
    checkSkillFile("---\nname: verify\ndescription: 確かめ方\n---\n\n本文\n", "verify"),
    [],
  );
  assert.deepEqual(checkSkillFile("本文だけ\n", "verify"), [
    "先頭に --- で囲んだ frontmatter がありません",
  ]);
  const problems = checkSkillFile("---\nname: Verify\nfoo bar\n---\n\n", "verify");
  assert.deepEqual(problems, [
    "frontmatter の行が読めません: foo bar",
    "name が英小文字・数字・- の 64 文字以内ではありません: Verify",
    "frontmatter に description がありません",
    "本文が空です",
  ]);
  assert.deepEqual(checkSkillFile("---\nname: other\ndescription: a: b\n---\nx\n", "verify"), [
    "name が verify ではありません: other",
    "description に YAML の書き方（「: 」や先頭の記号）が入っています",
  ]);
});

test("CLAUDE.md は claude の概要と地図に、決定論のスタック・起動・コマンドの節を足して組み立てる", () => {
  const text = renderClaudeMd(materials, draft, "2026-12-11");
  assert.match(text, /^<!-- okloom init --project-layer が 2026-12-11 に生成した/);
  assert.match(text, /# web：リポジトリの地図/);
  assert.match(
    text,
    /- node: 実行環境 node 24\.1\.0 \/ 言語 typescript（版は不明） \/ パッケージマネージャ npm（人が指定） \/ 道具 playwright 1\.60\.0/,
  );
  assert.match(text, /`npm start` で起動する。ポートは環境変数 `PORT` で渡す/);
  assert.match(text, /- `npm ci`\n/);
  assert.match(text, /E2E の証拠の置き場所: `test-results\/`/);
  // 表の区切りの | は逃がす
  assert.match(text, /\| `src\/` \| サーバーと画面 \\\| テンプレート \|/);
  const noApp = renderClaudeMd(
    { ...materials, app: null, appReason: "bin も start もない", report: null },
    draft,
    "2026-12-11",
  );
  assert.match(noApp, /起動の方法は見つからなかった（bin も start もない）/);
  assert.match(noApp, /コマンドの報告（`\.okloom\/readiness\.json`）にこのプロジェクトがない/);
});

test("verify スキルは書式の確認に通り、差分テストがあれば okloom baseline を示す", () => {
  const skill = renderVerifySkill(materials, draft, "2026-12-11");
  assert.deepEqual(checkSkillFile(skill, "verify"), []);
  assert.match(skill, /description: web の E2E（Web）で、何をどう確かめるか/);
  assert.match(skill, /- \*\*一覧の画面\*\*：タスクを足すと一覧の先頭に出る/);
  assert.doesNotMatch(skill, /okloom baseline/);
  const withBaseline = renderVerifySkill(
    {
      ...materials,
      baseline: {
        version: 1,
        recordedAt: "2026-12-11T00:00:00.000Z",
        commit: "b".repeat(40),
        runs: 3,
        timeoutSeconds: 60,
        target: { kind: "web", start: "npm start", portEnv: "PORT", evidence: [] },
        normalize: [],
        cases: [],
        excluded: [],
      },
    },
    draft,
    "2026-12-11",
  );
  assert.match(withBaseline, /差分テスト: `okloom baseline`/);
});

test("verify スキルは汎用の観点を写さず、コアパックの okloom:verify を読むよう書く（#343）", () => {
  const all = renderVerifySkill(
    materials,
    { ...draft, verify: { ...draft.verify, kinds: [...E2E_KINDS] } },
    "2026-12-20",
  );
  assert.deepEqual(checkSkillFile(all, "verify"), []);
  assert.match(
    all,
    /description: web の E2E（Web・CLI・バッチ・API・デスクトップ・スマホ・クラウド/,
  );
  assert.match(
    all,
    /コアパックのスキル okloom:verify が持つので、両方を読む。食い違うところは、このスキルに従う/,
  );
  // アプリに固有の観点（claude の下書き）だけを置き、汎用の観点の節は書かない
  assert.match(all, /## 観点\n\n- \*\*一覧の画面\*\*/);
  assert.deepEqual(legacyGenericHeadings(all), []);
  assert.match(buildLayerPrompt(layer), /okloom:verify が持つので書かない/);
});

test("#343 より前に写した汎用の観点の見出しを見つける", () => {
  assert.deepEqual(legacyGenericHeadings("# verify\n\n## 観点\n\n- x\n"), []);
  assert.deepEqual(
    legacyGenericHeadings(
      "## 観点\r\n\r\n## API で確かめること\r\n\r\n- a\n## スマホのアプリで確かめること \n本文の ## API で確かめること\n",
    ),
    ["## API で確かめること", "## スマホのアプリで確かめること"],
  );
});

test("コアパックの verify スキル（plugin/skills/verify/）が、E2E の種類ごとの観点のファイルを指す（#343）", () => {
  const dir = fileURLToPath(new URL("../../../plugin/skills/verify/", import.meta.url));
  const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
  assert.deepEqual(checkSkillFile(skill, "verify"), []);
  assert.equal(CORE_VERIFY_SKILL, "okloom:verify");
  const linked = [...skill.matchAll(/\]\(([a-z]+\.md)\)/g)].map((m) => m[1] as string);
  assert.deepEqual(linked, ["web.md", "cli.md", "api.md", "cloud.md", "desktop.md", "mobile.md"]);
  assert.deepEqual(
    readdirSync(dir)
      .filter((f) => f !== "SKILL.md")
      .sort(),
    [...linked].sort(),
  );
  for (const file of linked) {
    const text = readFileSync(join(dir, file), "utf8");
    assert.match(
      text,
      /^# .+で確かめること\n\n.+プロジェクトの verify と食い違うところは、プロジェクトに従う。\n\n- \*\*/,
    );
    assert.match(text, /- \*\*証拠\*\*：/, file);
  }
});

test("API の印：API のフレームワークがあり、画面のフレームワークがなければ材料に入れる（M7 #232）", () => {
  const withFrameworks = (...names: string[]): Project => ({
    ...project,
    stacks: project.stacks.map((s) => ({
      ...s,
      frameworks: names.map((name) => ({ name, version: { status: "unknown" }, evidence: [] })),
    })),
  });
  assert.deepEqual(
    apiSigns(withFrameworks("fastify")).map((f) => f.name),
    ["fastify"],
  );
  assert.deepEqual(
    apiSigns(withFrameworks("fastapi", "express")).map((f) => f.name),
    ["fastapi", "express"],
  );
  assert.deepEqual(apiSigns(withFrameworks("express", "react")), []);
  assert.deepEqual(apiSigns(withFrameworks("click")), []);
  assert.deepEqual(apiSigns(project), []);

  const apiLayer: LayerMaterials = {
    ...layer,
    projects: [{ ...materials, project: withFrameworks("fastify") }],
  };
  assert.match(
    buildLayerPrompt(apiLayer),
    /API の印: API のフレームワーク fastify があり、画面のフレームワークはない/,
  );
  assert.doesNotMatch(buildLayerPrompt(layer), /API の印/);
});

test("クラウドの印：スタックの検出が見つけたものを、根拠のファイルと一緒に材料に入れる（M7 #233）", () => {
  const cloudLayer: LayerMaterials = {
    ...layer,
    projects: [
      {
        ...materials,
        project: {
          ...project,
          cloud: [
            {
              name: "aws-sam",
              version: { status: "unknown" },
              evidence: [{ file: "template.yaml", detail: "template.yaml" }],
            },
          ],
        },
      },
    ],
  };
  assert.match(buildLayerPrompt(cloudLayer), /クラウドの印: aws-sam（template\.yaml）/);
  assert.doesNotMatch(buildLayerPrompt(layer), /クラウドの印/);
});

test("デスクトップの印：スタックの検出が見つけたものを、根拠のファイルと一緒に材料に入れる（M7 #234）", () => {
  const desktopLayer: LayerMaterials = {
    ...layer,
    projects: [
      {
        ...materials,
        project: {
          ...project,
          desktop: [
            {
              name: "electron",
              version: { status: "unknown" },
              evidence: [
                { file: "package.json", detail: "devDependencies.electron" },
                { file: "package.json", detail: "devDependencies.electron-builder" },
              ],
            },
          ],
        },
      },
    ],
  };
  assert.match(buildLayerPrompt(desktopLayer), /デスクトップの印: electron（package\.json）（/);
  assert.doesNotMatch(buildLayerPrompt(layer), /デスクトップの印/);
});

test("設定は報告の案をそのまま使い、作れないときは理由を返す", () => {
  const ok = renderConfig(report);
  assert.deepEqual(ok.problems, []);
  // 障害の Issue の扱い（M6 #199）は、報告の案になければ init の既定値を足す
  assert.deepEqual(JSON.parse(ok.text ?? ""), {
    ...report.config,
    incident: DEFAULT_INCIDENT_DRAFT,
  });
  assert.deepEqual(renderConfig(null), {
    text: null,
    problems: ["コマンドの報告にこのプロジェクトがない"],
  });
  assert.deepEqual(renderConfig({ ...report, configProblems: ["e2e.commands が空"] }), {
    text: null,
    problems: ["e2e.commands が空"],
  });
});

test("承認判定の規則（M3 #107）：案の規則を書き、それより前の報告には既定値を足す", () => {
  assert.deepEqual(JSON.parse(renderConfig(report).text ?? "").approval, {
    maxChangedFiles: 10,
    maxChangedLines: 300,
  });
  // #107 より前の readiness.json の案には、不合格の上限と承認判定の規則がない
  const { maxFailures: _m, approval: _a, profile: _p, ...older } = report.config;
  const old = JSON.parse(
    renderConfig({ ...report, config: older as ProjectReport["config"] }).text ?? "",
  );
  assert.equal(old.maxFailures, 3);
  // M5 #166 より前の報告にはプロファイルがない。既定の agile を書く
  assert.equal(old.profile, "agile");
  assert.deepEqual(old.approval, { maxChangedFiles: 10, maxChangedLines: 300 });
  // 人に回すパスとラベルは入れない（記録し直した現在の動作の記録も、評価役の判定で自動マージする）
  assert.ok(!("escalatePaths" in old.approval));
  // 報告の案に人が書いた値があれば、そのまま使う
  const custom = renderConfig({
    ...report,
    config: { ...report.config, approval: { maxChangedFiles: 3, maxChangedLines: 50 } },
  });
  assert.deepEqual(JSON.parse(custom.text ?? "").approval, {
    maxChangedFiles: 3,
    maxChangedLines: 50,
  });
});

test("プロンプトにはゴール・理由・完了条件と、決定論で集めた材料を入れる", () => {
  const prompt = buildLayerPrompt(layer);
  for (const text of [
    "## ゴール",
    "## 理由",
    "## 完了条件",
    '"web" をちょうど 1 回ずつ',
    "`npm run test:e2e`：不安定",
    "E2E のテストの場所: e2e/",
  ]) {
    assert.ok(prompt.includes(text), `プロンプトに ${text} がない`);
  }
});

test("PR の本文は根拠・結果・足りないもの・確かめる点と、既存との差分を載せ、上限で切る", () => {
  const body = formatLayerPullRequestBody({
    materials: layer,
    files: [
      {
        path: "web/CLAUDE.md",
        origin: "claude",
        placement: "proposal",
        proposalPath: ".okloom/proposals/web/CLAUDE.md",
        diff: "-old\n+new",
      },
      {
        path: "web/.okloom/config.json",
        origin: "deterministic",
        placement: "create",
        proposalPath: null,
        diff: null,
      },
    ],
    configProblems: [],
    base: { branch: "main", commit: "c".repeat(40) },
    claudeCostUsd: 1.234,
    checks: [],
  });
  assert.match(body, /\*\*自動ではマージしません\*\*/);
  assert.match(body, /ベース: `main`（cccccccccccc）。claude の費用: \$1\.23/);
  assert.match(
    body,
    /\| `web\/CLAUDE\.md` \| claude の下書き＋決定論 \| 既存があるので書き換えず、案を置いた：`\.okloom\/proposals\/web\/CLAUDE\.md` \|/,
  );
  assert.match(body, /<details><summary>web\/CLAUDE\.md<\/summary>/);
  assert.match(body, /```diff\n-old\n\+new\n```/);
  assert.match(
    body,
    /\| web の node の実行環境 node の版 \| 24\.1\.0 \| web\/\.nvmrc: 24\.1\.0 \|/,
  );
  assert.match(body, /\| e2e \| `npm run test:e2e` \| 不安定 \| pass fail pass \|/);
  assert.match(body, /- web：npm run test:e2e は不安定（flaky）/);
  assert.match(body, /- \[ \] 既存のファイルとの差分の案を、どこまで反映するか/);
  // 承認判定の規則：自動マージする範囲と、規則に関係なく人に回るもの、変え方（M3 #107）
  assert.match(body, /### 承認判定の規則（自動マージしてよい範囲）/);
  assert.match(body, /- web：変わったファイル 10 個以下、かつ足した行と消した行の合計 300 行以下/);
  assert.match(body, /人を待たずに自動マージします/);
  assert.match(
    body,
    /現在の動作の記録（`\.okloom\/baseline\.json`）を記録し直した PR も、同じ規則/,
  );
  assert.match(body, /規則に関係なく人に回るもの：E2E の証拠がない/);
  assert.match(body, /`approval` を消すと、すべての PR が人に回ります/);
  // 障害の Issue（M6 #199）：設定の案の incident と、ラベルを作ること
  assert.match(body, /### 障害の Issue[\s\S]*障害として扱うラベル（`labels`）：`incident`/);
  assert.match(
    body,
    /セキュリティの事案（`securityLabels`）：`security`。付いた Issue は作業役を起動せず/,
  );
  assert.match(body, /gh label create incident/);
  // プロファイル（M5 #166）：既定の agile と、waterfall にしたときの動き
  assert.match(body, /300 行以下.*。プロファイルは `agile`（`profile`）/);
  assert.match(body, /`waterfall` にすると、規則に当たらない PR も自動マージせずにすべて人に回し/);
  assert.match(
    body,
    /- \[ \] `\.okloom\/config\.json` の `approval`（上の「承認判定の規則」）の範囲で、人を待たずに自動マージしてよい/,
  );
  assert.doesNotMatch(body, /### サンドボックスの接続先/);
  // observe で見えた接続先（#374）：根拠と、すべての段に許してよいかの確かめる点を載せる
  const web = layer.projects[0];
  assert.ok(web !== undefined && web.report !== null);
  const observed = formatLayerPullRequestBody({
    materials: {
      ...layer,
      projects: [
        {
          ...web,
          report: {
            ...web.report,
            config: { ...web.report.config, sandbox: { allow: ["api.example.com"] } },
            sandbox: {
              platform: "linux",
              added: [
                { host: "api.example.com", seen: [{ stage: "check", command: "npm run check" }] },
              ],
              notAdded: [],
              outside: [],
            },
          },
        },
      ],
    },
    files: [],
    configProblems: [],
    base: { branch: "main", commit: "c".repeat(40) },
    claudeCostUsd: 0,
    checks: [],
  });
  assert.match(
    observed,
    /### サンドボックスの接続先（`sandbox\.allow`）[\s\S]*`api\.example\.com`（根拠：check の `npm run check`）/,
  );
  assert.match(observed, /- \[ \] `\.okloom\/config\.json` の `sandbox\.allow` の接続先を/);
  // 既存の設定を書き換えなかったときは、案の規則として示す。設定を作れなかったときは、そう書く
  const proposed = formatLayerPullRequestBody({
    materials: layer,
    files: [
      {
        path: "web/.okloom/config.json",
        origin: "deterministic",
        placement: "proposal",
        proposalPath: ".okloom/proposals/web/.okloom/config.json",
        diff: "-a\n+b",
      },
    ],
    configProblems: [],
    base: { branch: "main", commit: "c".repeat(40) },
    claudeCostUsd: 0,
    checks: [],
  });
  assert.match(
    proposed,
    /- web：既存の `web\/\.okloom\/config\.json` は書き換えていない。案（`\.okloom\/proposals\/web\/\.okloom\/config\.json`）の規則は、変わったファイル 10 個以下/,
  );
  const none = formatLayerPullRequestBody({
    materials: layer,
    files: [],
    configProblems: [{ path: "web", problems: ["e2e.commands が空"] }],
    base: { branch: "main", commit: "c".repeat(40) },
    claudeCostUsd: 0,
    checks: [],
  });
  assert.match(none, /### 承認判定の規則（自動マージしてよい範囲）\n\n- web：設定を作っていない/);

  const long = formatLayerPullRequestBody({
    materials: layer,
    files: Array.from({ length: 2000 }, (_, i) => ({
      path: `web/${"x".repeat(40)}${i}`,
      origin: "material" as const,
      placement: "create" as const,
      proposalPath: null,
      diff: null,
    })),
    configProblems: [],
    base: { branch: "main", commit: "c".repeat(40) },
    claudeCostUsd: 0,
    checks: [],
  });
  assert.ok(long.length <= PR_BODY_MAX_CHARS + 20);
});

test("PR の中身で動かした check の結果をまとめ、通らなければ本文の頭で知らせて出力を載せる", () => {
  const pass = (command: string) => ({ command, outcome: "pass" as const, outputTail: "" });
  const passed = summarizeLayerCheck("web", {
    setup: [pass("npm ci")],
    formatters: [{ ...pass("npm run format"), formatted: ["web/.okloom/config.json"] }],
    check: [pass("npm run check")],
  });
  assert.equal(passed.status, "passed");
  assert.equal(passed.reason, null);

  const failed = summarizeLayerCheck("web", {
    setup: [pass("npm ci")],
    formatters: [],
    check: [
      pass("npm test"),
      {
        command: "npx biome check .",
        outcome: "fail",
        outputTail: "web/.okloom/readiness.json format",
      },
    ],
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "check の `npx biome check .` が通らない");

  const setupFailed = summarizeLayerCheck("web", {
    setup: [{ command: "npm ci", outcome: "missing", outputTail: "" }],
    formatters: [],
    check: [],
  });
  assert.equal(setupFailed.status, "failed");
  assert.match(setupFailed.reason ?? "", /setup の `npm ci` が通らない/);

  const input = {
    materials: layer,
    files: [],
    configProblems: [],
    base: { branch: "main", commit: "c".repeat(40) },
    claudeCostUsd: 0,
  };
  const ok = formatLayerPullRequestBody({ ...input, checks: [passed] });
  assert.doesNotMatch(ok, /\[!WARNING\]/);
  assert.match(ok, /### この PR の中身で動かした check/);
  assert.match(ok, /#### プロジェクト `web`：通る/);
  assert.match(
    ok,
    /\| 整形 \| `npm run format` \| 通る \| 整形した: `web\/\.okloom\/config\.json` \|/,
  );
  assert.match(ok, /\| check \| `npm run check` \| 通る \| {2}\|/);

  const ng = formatLayerPullRequestBody({ ...input, checks: [failed] });
  assert.match(
    ng,
    /> \[!WARNING\]\n> \*\*この PR の中身では、プロジェクトの check が通りません\*\*/,
  );
  assert.ok(ng.indexOf("[!WARNING]") < ng.indexOf("### 生成したもの"));
  assert.match(
    ng,
    /#### プロジェクト `web`：\*\*通らない\*\*（check の `npx biome check \.` が通らない）/,
  );
  assert.match(ng, /整形のコマンドが見つからなかったので、整形していない/);
  assert.match(ng, /<details><summary>check: npx biome check \. の出力の末尾<\/summary>/);
  assert.match(ng, /web\/\.okloom\/readiness\.json format/);
  assert.match(ng, /`\.okloom\/` をフォーマッターの対象から外して/);

  const skipped = formatLayerPullRequestBody({
    ...input,
    checks: [skippedLayerCheck("web", ".okloom/config.json がないので、check を動かしていない")],
  });
  assert.doesNotMatch(skipped, /\[!WARNING\]/);
  assert.match(skipped, /#### プロジェクト `web`：動かしていない（\.okloom\/config\.json がない/);
  assert.doesNotMatch(skipped, /整形のコマンドが見つからなかった/);
});

test("スマホの印を材料に入れる（M7 #235）", () => {
  const mobileLayer: LayerMaterials = {
    ...layer,
    projects: [
      {
        ...materials,
        project: {
          ...project,
          mobile: [
            {
              name: "flutter",
              version: { status: "unknown" },
              evidence: [{ file: "pubspec.yaml", detail: "flutter（android・ios）" }],
            },
          ],
        },
      },
    ],
  };
  assert.match(buildLayerPrompt(mobileLayer), /スマホの印: flutter（pubspec\.yaml）（/);
  assert.doesNotMatch(buildLayerPrompt(layer), /スマホの印/);
});
