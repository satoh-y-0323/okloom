import assert from "node:assert/strict";
import { test } from "node:test";
import type { Case, RoundsRequest } from "./baseline.ts";
import { parseRoundsReport, roundsTimeoutMs } from "./baseline-rounds.ts";

const caseOf = (id: string): Case => ({
  id,
  source: "manual",
  reason: "x",
  evidence: [],
  input: { kind: "cli", args: [] },
  expected: null,
});
const request: RoundsRequest = {
  target: { kind: "cli", command: "app", evidence: [] },
  cases: [caseOf("a"), caseOf("b")],
  projectAbs: "/p",
  timeoutMs: 1_000,
  rules: [],
  runs: 2,
  env: {},
};
const output = {
  kind: "cli",
  exitCode: 0,
  timedOut: false,
  stdout: "",
  stderr: "",
  files: { "out.txt": { text: "x" }, "out.bin": { sha256: "ab", size: 1 } },
};
const round = [
  ["a", output],
  ["b", output],
];
const report = (value: unknown, unrouted: unknown = 0) => ({
  rounds: { ok: true, value },
  unrouted,
});

test("中のプロセスの結果を、頼んだ回数と入力の結果として読む", () => {
  const parsed = parseRoundsReport(report([round, round], 3), request);
  assert.ok(parsed.rounds.ok);
  assert.deepEqual(
    parsed.rounds.value.map((r) => [...r]),
    [round, round],
  );
  assert.equal(parsed.unrouted, 3);
  assert.equal(parseRoundsReport(report([round, round], null), request).unrouted, null);
  assert.deepEqual(
    parseRoundsReport({ rounds: { ok: false, reason: "起動できない" }, unrouted: 1 }, request),
    { rounds: { ok: false, reason: "起動できない" }, unrouted: 1 },
  );
});

test("形・回数・入力が頼んだものと違えば、中身を載せずに断る", () => {
  const secret = "secret-value";
  const broken: Record<string, unknown> = {
    オブジェクトでない: [secret],
    回数が足りない: report([round]),
    入力が足りない: report([round, round.slice(1)]),
    頼んでいない入力: report([
      round,
      [
        ["a", output],
        [secret, output],
      ],
    ]),
    順が違う: report([round, [...round].reverse()]),
    種類が違う: report([
      round,
      [
        ["a", output],
        ["b", { kind: "web", responses: [] }],
      ],
    ]),
    出力の型が違う: report([
      round,
      [
        ["a", output],
        ["b", { ...output, stdout: 1 }],
      ],
    ]),
    ファイルの形が違う: report([
      round,
      [
        ["a", output],
        ["b", { ...output, files: { x: secret } }],
      ],
    ]),
    数が負: report([round, round], -1),
    数が文字列: report([round, round], secret),
  };
  for (const [label, value] of Object.entries(broken)) {
    const parsed = parseRoundsReport(value, request);
    assert.equal(parsed.rounds.ok, false, label);
    assert.equal(JSON.stringify(parsed).includes(secret), false, label);
  }
});

test("安全の上限は、入力ごとの上限と Web のサーバーの起動の上限を回数だけ足したものより長い", () => {
  assert.ok(roundsTimeoutMs(request) > 2 * 2 * 1_000);
  const web: RoundsRequest = {
    ...request,
    target: { kind: "web", start: "app", portEnv: "PORT", evidence: [] },
  };
  assert.ok(roundsTimeoutMs(web) - roundsTimeoutMs(request) >= 2 * 3 * 60_000);
  // setTimeout が扱える最大を超えると、すぐに時間切れになる
  assert.ok(roundsTimeoutMs({ ...request, timeoutMs: 2 ** 31 }) < 2 ** 31);
});
