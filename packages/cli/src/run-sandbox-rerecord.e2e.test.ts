/**
 * 現在の動作の記録し直しと、その後の整形のコマンド（docs/decisions.md「#383」）の E2E。評価役が Issue の求める変化と
 * 判定した入力を、`okloom run` が作業役のコードを動かして記録し直すところを、CLI と Web のサーバーの両方で確かめる。
 *
 * - 記録し直しと整形に、調査キット・クラウド・GitHub の認証情報を渡さない（サンドボックスが off でも）
 * - enforce では中で動き、外に書けない。off で記録したときと同じ記録ができる
 * - 記録し直しの間に許していない接続を止めたら、新しい記録が正しいとは限らないので人に回す
 * - 設定の sandbox.outside に check があれば外で動かし、記録して人に回す
 * 効かない OS（Windows のネイティブ）では、理由を残していまの守りで動くことを Web のサーバーで確かめる。CLI の
 * 記録し直しそのものは、off の場面で確かめる
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { type BaselineFile, type Case, recordCases, type Target } from "./baseline.ts";
import { REWRITES_REASON } from "./command-discovery.ts";
import { LABEL_NEEDS_REVIEW } from "./forge.ts";
import type { ReadinessFile } from "./readiness.ts";
import { readRunRecords, runsDirOf } from "./records.ts";
import { cliEntry } from "./testing/cli-run.ts";
import type { FakeRun } from "./testing/fake-claude.ts";
import {
  configOf,
  evaluator,
  fixture,
  git,
  issueOf,
  runOf,
  runSync,
  workDir,
  worker,
} from "./testing/merge-e2e-fixture.ts";
import {
  probeFile,
  readProbes,
  SECRET_ENV,
  sandboxed,
  skipUnlessActive,
  skipWhereUnsupported,
} from "./testing/sandbox-stages-e2e-fixture.ts";

// 検証ゲートの check（`okloom baseline`）から呼べるよう、ビルドした CLI を呼ぶスクリプトを PATH の先頭に置く
const binDir = join(workDir, "bin");
mkdirSync(binDir);
writeFileSync(join(binDir, "okloom.cmd"), `@"${process.execPath}" "${cliEntry}" %*\r\n`);
writeFileSync(join(binDir, "okloom"), `#!/bin/sh\nexec "${process.execPath}" "${cliEntry}" "$@"\n`);
chmodSync(join(binDir, "okloom"), 0o755);
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";

/** 記録を足す。PROBE_CONNECT があれば、許していない接続先への接続も試す（direct はプロキシを使わない接続） */
const PROBE = `const { probe } = await import(process.env.PROBE_MODULE);
const how = process.env.PROBE_CONNECT;
const { inside } = probe("app", [], how === "proxy");
if (inside && how === "direct") {
  const { get } = await import("node:http");
  await new Promise((done) => get("http://example.com/", (r) => (r.resume(), done())).on("error", done));
}
`;
/** 作業役が変える src/value.txt を出す。一時ディレクトリとプロジェクトのパスも出し、正規化が中と外で同じかを見る */
const CLI_APP = `import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
${PROBE}
console.log("value " + readFileSync("src/value.txt", "utf8").trim());
console.log(tmpdir() + " " + process.cwd());
writeFileSync("out.txt", "made\\n");
`;
const WEB_APP = `import { readFileSync } from "node:fs";
import { createServer } from "node:http";
${PROBE}
createServer((req, res) => {
  res.writeHead(req.url === "/" ? 200 : 404, { "content-type": "text/plain" });
  res.end("value " + readFileSync("src/value.txt", "utf8").trim() + " " + req.url + "\\n");
}).listen(Number(process.env.PORT));
`;
const FORMAT = `${PROBE.replace('"app"', '"format"')}`;

const common = { source: "manual" as const, reason: "値を出す", evidence: [], expected: null };
const TARGETS: Record<"cli" | "web", { app: string; target: Target; cases: Case[] }> = {
  cli: {
    app: CLI_APP,
    target: { kind: "cli", command: "node app.mjs", evidence: [] },
    cases: [{ ...common, id: "value", input: { kind: "cli", args: [] } }],
  },
  web: {
    app: WEB_APP,
    target: { kind: "web", start: "node app.mjs", portEnv: "PORT", evidence: [] },
    cases: [
      {
        ...common,
        id: "value",
        input: {
          kind: "web",
          requests: [
            { method: "GET", path: "/" },
            { method: "GET", path: "/none" },
          ],
        },
      },
    ],
  },
};
const RUNS = 2;

const probeEnv = (log: string, connect = ""): Record<string, string> => ({
  PROBE_LOG: log,
  PROBE_MODULE: pathToFileURL(probeFile).href,
  ...(connect === "" ? {} : { PROBE_CONNECT: connect }),
});

/** ベースの動きを記録したプロジェクトで、値を変える Issue を okloom run に処理させる */
async function rerecord(
  name: string,
  kind: "cli" | "web",
  options: { mode?: string; sandbox?: Record<string, unknown>; connect?: string } = {},
) {
  const { app, target, cases } = TARGETS[kind];
  // ベースの記録。本物の記録の処理で作る
  const base = join(workDir, `${name}-base`);
  mkdirSync(join(base, "src"), { recursive: true });
  writeFileSync(join(base, "app.mjs"), app);
  writeFileSync(join(base, "src", "value.txt"), "base\n");
  const recorded = await recordCases(target, cases, base, {
    runs: 1,
    timeoutMs: 30_000,
    rules: [],
    progress: () => {},
    env: { ...process.env, ...probeEnv(join(base, "..", `${name}-base.jsonl`)) },
  });
  assert.ok(recorded.ok, recorded.ok ? "" : recorded.reason);
  const file: BaselineFile = {
    version: 1,
    recordedAt: "2026-12-23T00:00:00.000Z",
    commit: "0".repeat(40),
    runs: RUNS,
    timeoutSeconds: 30,
    target,
    normalize: [],
    cases: recorded.value.cases,
    excluded: recorded.value.excluded,
  };
  const config = {
    ...configOf("example:app"),
    check: { commands: ["okloom baseline"] },
    protectedPaths: ["app.mjs", "e2e.mjs"],
    modes: { sandbox: options.mode ?? "off" },
    sandbox: options.sandbox ?? {},
    investigation: {
      sources: [{ id: "log", command: ["node", "--version"], credentials: ["LOG_TOKEN"] }],
    },
  };
  const readiness: ReadinessFile = {
    version: 2,
    generatedAt: "2026-12-23T00:00:00.000Z",
    stackConfirmedAt: "2026-12-23T00:00:00.000Z",
    location: { kind: "worktree", commit: "a".repeat(40), uncommittedChanges: false },
    runs: 3,
    timeoutSeconds: 120,
    projects: [
      {
        path: "app",
        commands: [],
        excluded: [{ command: "node format.mjs", reason: REWRITES_REASON, sources: [] }],
        notes: [],
        criteria: { checkPasses: true, e2ePasses: true, evalSet: false },
        gaps: [],
        config: {
          version: 1,
          setup: [],
          check: config.check,
          e2e: config.e2e,
          protectedPaths: config.protectedPaths,
          issueLabels: config.issueLabels,
          maxFailures: 3,
          approval: { maxChangedFiles: 10, maxChangedLines: 300 },
        },
        configProblems: [],
      },
    ],
  };
  const f = fixture(name, {
    ".okloom/readiness.json": `${JSON.stringify(readiness, null, 2)}\n`,
    "app/.okloom/config.json": `${JSON.stringify(config, null, 2)}\n`,
    "app/.okloom/baseline.json": `${JSON.stringify(file, null, 2)}\n`,
    "app/app.mjs": app,
    "app/format.mjs": FORMAT,
  });
  f.gh([issueOf(1)]);
  const judge: FakeRun = {
    ...evaluator,
    structuredOutput: {
      ...(evaluator.structuredOutput as object),
      okloomReports: [],
      baselineChanges: [
        { id: "value", intended: true, reason: "Issue が値を変えるよう求めている" },
      ],
    },
  };
  const log = join(f.dir, "probe.jsonl");
  const result = runSync(f, "app", [worker("ok"), judge], ["--no-merge"], {
    ...probeEnv(log, options.connect),
    ...SECRET_ENV,
    [pathKey]: `${binDir}${delimiter}${process.env[pathKey] ?? ""}`,
  });
  assert.equal(readRunRecords(runsDirOf(f.user)).runs.length, 1, result.detail);
  const run = runOf(f, 1);
  const probes = readProbes(log);
  const detail = `${probes.map((p) => JSON.stringify(p)).join("\n")}\n${result.detail}`;
  const pr = f.state().pullRequests?.[0];
  const cases_ = (): unknown => {
    assert.ok(pr, detail);
    return (
      JSON.parse(
        git(["show", `refs/heads/${pr.head}:app/.okloom/baseline.json`], f.remote),
      ) as BaselineFile
    ).cases;
  };
  return { result, run, probes, detail, pr, cases: cases_ };
}

test("記録し直しと整形のコマンドに、調査キット・クラウド・GitHub の認証情報を渡さない（off でも）", async () => {
  const { result, run, probes, detail, cases } = await rerecord("env", "cli");
  assert.equal(result.status, 0, detail);
  // 値を変えた後の動きが、新しい記録になっている
  const recorded = JSON.stringify(cases());
  assert.ok(recorded.includes("value ok") && !recorded.includes("value base"), recorded);
  assert.deepEqual(run.approval?.hits, [], detail);
  assert.ok(
    probes.some((p) => p.stage === "format"),
    detail,
  );
  assert.deepEqual(
    probes.filter((p) => p.secrets.length > 0),
    [],
    detail,
  );
});

/** 中で動いた記録し直しと整形の記録。検証ゲートの差分テストの分は除く */
const rerecordsOf = (run: Awaited<ReturnType<typeof rerecord>>["run"]) =>
  (run.sandbox?.commands ?? []).filter((c) => c.rerecord === true);

for (const kind of ["cli", "web"] as const) {
  test(`${kind}：記録し直しと整形を enforce の中で動かし、外に書けず、off と同じ記録になる`, {
    skip: kind === "cli" && skipWhereUnsupported,
  }, async (t) => {
    const off = await rerecord(`${kind}-off`, kind);
    const on = await rerecord(`${kind}-on`, kind, { mode: "enforce" });
    assert.equal(on.result.status, 0, on.detail);
    if (!sandboxed) {
      // Windows のネイティブでは効かない。理由を残し、いままでどおり記録する
      assert.equal(on.run.sandbox?.status, "unavailable", on.detail);
      assert.match(on.run.sandbox?.reason ?? "", /Windows/);
    } else {
      if (skipUnlessActive(t, on.run, on.detail)) return;
      assert.equal(
        on.probes.every((p) => p.inside && p.wrote === false),
        true,
        on.detail,
      );
      const [entry] = rerecordsOf(on.run);
      assert.equal(rerecordsOf(on.run).length, 1, on.detail);
      assert.equal(entry?.stage, "check");
      assert.equal(entry?.status, "sandboxed");
      assert.equal(entry?.unrouted, undefined, on.detail);
      assert.ok(
        on.run.sandbox?.commands.some(
          (c) => c.command === "node format.mjs" && c.stage === "check" && c.status === "sandboxed",
        ),
        on.detail,
      );
    }
    assert.ok(
      on.probes.some((p) => p.stage === "format"),
      on.detail,
    );
    assert.deepEqual(on.cases(), off.cases(), on.detail);
    // 書き込みを止めただけでは人に回さない
    assert.deepEqual(on.run.approval?.hits, [], on.detail);
  });
}

for (const connect of ["proxy", "direct"]) {
  // macOS では、プロキシを使わない接続は止まるが、ふつうの動きと見分けられる記録が残らない（docs/decisions.md「#383」）
  const visible = process.platform === "linux" || (sandboxed && connect === "proxy");
  test(`記録し直しの間に許していない接続（${connect}）を止めたら、記録が正しいとは限らないので人に回す`, {
    skip: visible ? false : "この OS では、止めた接続を見分けられない",
  }, async (t) => {
    const r = await rerecord(`blocked-${connect}`, "cli", { mode: "enforce", connect });
    if (skipUnlessActive(t, r.run, r.detail)) return;
    assert.deepEqual(
      r.run.approval?.hits.map((h) => h.rule),
      ["sandbox_unverified"],
      r.detail,
    );
    const items = r.run.approval?.hits[0]?.items.join("\n") ?? "";
    // プロキシを使わない接続は、接続先が分からず、届かなかった送信の数だけが分かる
    if (connect === "proxy") assert.match(items, /example\.com/);
    else assert.match(items, /プロキシを使わない接続が外に届きませんでした/);
    assert.ok(r.pr?.labels?.includes(LABEL_NEEDS_REVIEW), r.detail);
    assert.match(r.pr?.body ?? "", /現在の動作の記録し直しの間に止めた接続先/);
  });
}

test("設定の sandbox.outside に check があれば、記録し直しと整形を外で動かし、記録して人に回す", {
  skip: skipWhereUnsupported,
}, async (t) => {
  const r = await rerecord("outside", "cli", {
    mode: "enforce",
    sandbox: { outside: ["check"] },
  });
  if (skipUnlessActive(t, r.run, r.detail)) return;
  assert.equal(
    r.probes.every((p) => !p.inside),
    true,
    r.detail,
  );
  const outside = r.run.sandbox?.commands.filter((c) => c.status === "outside") ?? [];
  assert.equal(outside.filter((c) => c.command.includes("baseline-rounds-child")).length, 1);
  assert.equal(outside.filter((c) => c.command === "node format.mjs").length, 1, r.detail);
  assert.deepEqual(
    r.run.approval?.hits.map((h) => h.rule),
    ["sandbox_outside"],
    r.detail,
  );
});
