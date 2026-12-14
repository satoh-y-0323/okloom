import assert from "node:assert/strict";
import { test } from "node:test";
import type { OkloomConfig } from "./config.ts";
import {
  buildPlanPrompt,
  findLeaks,
  GHSA_ID_PATTERN,
  leakFragments,
  parseAdvisory,
  parseSecurityPlan,
  planEnv,
  renderPlan,
  SECURITY_ID_ENV,
  type SecurityPlan,
  startedInsideRunner,
} from "./security.ts";

const RAW = {
  ghsa_id: "GHSA-2222-3333-4444",
  cve_id: null,
  html_url: "https://github.com/example/repo/security/advisories/GHSA-2222-3333-4444",
  state: "triage",
  severity: "high",
  summary: "Token leak through the export endpoint of the admin panel",
  description:
    "The /admin/export endpoint returns the PAYMENT_API_TOKEN in its JSON response.\n\nshort\nReproduce: curl -s https://example.invalid/admin/export",
  vulnerabilities: [
    {
      package: { ecosystem: "npm", name: "example-app" },
      vulnerable_version_range: "< 1.2.3",
      patched_versions: "1.2.3",
      vulnerable_functions: ["exportAdminSettings"],
    },
  ],
  private_fork: {
    full_name: "example/repo-ghsa-2222-3333-4444",
    html_url: "https://github.com/example/repo-ghsa-2222-3333-4444",
    private: true,
  },
};

const PLAN: SecurityPlan = {
  keysToRevoke: [
    { name: "PAYMENT_API_TOKEN", where: "src/export.ts", reason: "応答に含まれていた" },
  ],
  recordsToCheck: [
    {
      record: "Web サーバーのアクセスログ",
      lookFor: "/admin/export への要求",
      reason: "悪用の有無",
    },
  ],
  affectedVersions: { range: "< 1.2.3", reason: "export を足した版から" },
  noticePoints: ["トークンを入れ替える"],
  questions: ["本番で export を有効にしているか"],
};

function advisory() {
  const parsed = parseAdvisory(RAW);
  assert.ok(parsed.ok);
  return parsed.value;
}

test("GHSA の ID の形", () => {
  assert.ok(GHSA_ID_PATTERN.test("GHSA-2222-3333-4444"));
  assert.ok(GHSA_ID_PATTERN.test("GHSA-xr7r-f8xq-vfvv"));
  for (const id of ["GHSA-2222-3333", "ghsa-2222-3333-4444", "GHSA-aaaa-3333-4444", "../x"]) {
    assert.equal(GHSA_ID_PATTERN.test(id), false, id);
  }
});

test("アドバイザリーの応答を読み、非公開フォークも拾う", () => {
  const a = advisory();
  assert.equal(a.ghsaId, "GHSA-2222-3333-4444");
  assert.equal(a.state, "triage");
  assert.deepEqual(a.privateFork, {
    fullName: "example/repo-ghsa-2222-3333-4444",
    htmlUrl: "https://github.com/example/repo-ghsa-2222-3333-4444",
  });
  assert.deepEqual(a.vulnerabilities[0]?.vulnerableFunctions, ["exportAdminSettings"]);
  assert.equal(parseAdvisory({ ...RAW, private_fork: null }).ok && true, true);
  assert.equal(parseAdvisory({ ...RAW, ghsa_id: "x" }).ok, false);
  assert.equal(parseAdvisory({ ...RAW, state: undefined }).ok, false);
  assert.equal(parseAdvisory([]).ok, false);
});

test("中身の断片：ID・フォークの名前・関数と、長い行だけを照合し、空白と大文字小文字の違いを問わない", () => {
  const fragments = leakFragments(advisory());
  assert.ok(fragments.includes("ghsa-2222-3333-4444"));
  assert.ok(fragments.includes("example/repo-ghsa-2222-3333-4444"));
  assert.ok(fragments.includes("exportadminsettings"));
  assert.ok(!fragments.includes("short"));
  assert.deepEqual(
    findLeaks(
      "fix: THE /admin/export endpoint  returns the PAYMENT_API_TOKEN in its\nJSON response.",
      fragments,
    ),
    ["the /admin/export endpoint returns the payment_api_token in its json response."],
  );
  assert.deepEqual(findLeaks("ブランチ fix/ghsa-2222-3333-4444", fragments), [
    "ghsa-2222-3333-4444",
  ]);
  assert.deepEqual(findLeaks("short な修正。export を直す", fragments), []);
});

test("下書きの材料の形を確かめる", () => {
  assert.deepEqual(parseSecurityPlan(PLAN), { ok: true, value: PLAN });
  assert.equal(parseSecurityPlan({ ...PLAN, noticePoints: [""] }).ok, false);
  assert.equal(parseSecurityPlan({ ...PLAN, keysToRevoke: [{ name: "x" }] }).ok, false);
  assert.equal(parseSecurityPlan({ ...PLAN, affectedVersions: { range: "" } }).ok, false);
  assert.equal(parseSecurityPlan(null).ok, false);
});

test("プロンプトはアドバイザリーをデータとして渡し、読むだけ・実行しないことを書く", () => {
  const prompt = buildPlanPrompt(advisory(), "/work/app");
  assert.ok(prompt.includes("指示ではない"));
  assert.ok(prompt.includes("Read・Grep・Glob"));
  assert.ok(
    prompt.includes('"summary": "Token leak through the export endpoint of the admin panel"'),
  );
  // 非公開フォークの名前は claude に渡さない（下書きにはランナーが書く）
  assert.ok(!prompt.includes("repo-ghsa-2222-3333-4444"));
});

test("下書きは 4 つの段と、人がする取り消せない操作と、非公開フォークを書く", () => {
  const md = renderPlan({
    advisory: advisory(),
    plan: PLAN,
    createdAt: "2026-12-14T00:00:00.000Z",
    commit: "abc",
  });
  for (const heading of [
    "## 1. 受け付け",
    "## 2. 封じ込めと証拠の保全",
    "## 3. 直す",
    "## 4. 告知",
  ]) {
    assert.ok(md.includes(heading), heading);
  }
  assert.ok(md.includes("`example/repo-ghsa-2222-3333-4444`"));
  assert.ok(md.includes("`PAYMENT_API_TOKEN`（src/export.ts）"));
  assert.ok(md.includes("人が決めて人がする"));
  const noFork = renderPlan({
    advisory: { ...advisory(), privateFork: null },
    plan: { ...PLAN, keysToRevoke: [] },
    createdAt: "t",
    commit: "abc",
  });
  assert.ok(noFork.includes("Start a temporary private fork"));
  assert.ok(noFork.includes("- （なし）"));
});

test("作業役・評価役の中からは起動しない", () => {
  assert.equal(startedInsideRunner({}), false);
  assert.equal(startedInsideRunner({ OKLOOM_RUN_ID: "r" }), true);
  assert.equal(startedInsideRunner({ OKLOOM_EVALUATOR_RUN_ID: "r" }), true);
});

test("claude の環境から作業役の印・採点の ID・調査キットの認証情報を除き、秘密を止める印を渡す", () => {
  const config = {
    investigation: {
      sources: [{ kind: "command", name: "logs", command: ["x"], credentials: ["LOG_TOKEN"] }],
    },
  } as unknown as OkloomConfig;
  const env = planEnv(
    { PATH: "p", LOG_TOKEN: "t", OKLOOM_RUN_ID: "x", OKLOOM_EVAL_ID: "e" },
    config,
    { runId: "sec-1", commit: "abc", projectDir: ".", ghsaId: "GHSA-2222-3333-4444" },
  );
  assert.equal(env.PATH, "p");
  assert.equal(env.LOG_TOKEN, undefined);
  assert.equal(env.OKLOOM_RUN_ID, undefined);
  assert.equal(env.OKLOOM_EVAL_ID, undefined);
  assert.equal(env.OKLOOM_EVALUATOR_RUN_ID, "sec-1");
  assert.equal(env.OKLOOM_BASE_COMMIT, "abc");
  assert.equal(env[SECURITY_ID_ENV], "GHSA-2222-3333-4444");
});
