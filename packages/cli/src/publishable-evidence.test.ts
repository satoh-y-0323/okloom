import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { splitEvidence, UNREADABLE_EVIDENCE } from "./publishable-evidence.ts";

const TOKEN = `glpat-${"aB3x".repeat(6)}`;
const LOCAL = join(homedir(), "work", "app", "e2e", "a.spec.ts");
const file = (path: string, content: string | Buffer, kind = "other") => ({
  path: `poc/evidence/${path}`,
  kind,
  content: Buffer.from(content as string),
});
const har = (value: string): string =>
  JSON.stringify({
    log: {
      entries: [
        {
          request: {
            method: "GET",
            url: "http://127.0.0.1:3000/api/notes",
            headers: [{ name: "x-test", value }],
          },
          response: { status: 200 },
        },
      ],
    },
  });

test("PoC の証拠のうち、読めて何も見つからないものと画像だけを載せ、ほかは理由の種類だけを返す", () => {
  const png = Buffer.from("89504e470d0a1a0a00000000ff", "hex");
  const files = [
    file("run.log", "GET /api/notes 200\n/usr/bin/node を使いました\n"),
    file("junit.xml", '<testsuite name="e2e" tests="1"><testcase name="一覧"/></testsuite>'),
    file("metrics.json", '{"startup_ms":120}'),
    file("ok.har", har("1")),
    file("screen.png", png, "image"),
    file("report.json", JSON.stringify({ file: LOCAL })),
    file("token.har", har(TOKEN)),
    file("tagged.png", Buffer.concat([png, Buffer.from(`tEXtComment\0${LOCAL}`)]), "image"),
    file("trace.zip", Buffer.from("504b030414000000", "hex")),
    file("sjis.txt", Buffer.from("82a0", "hex")),
    file("both.log", `${LOCAL}\n${LOCAL}\n${TOKEN}\n`),
  ];
  const { publishable, withheld } = splitEvidence(files, { cwd: process.cwd() });
  // 渡したものをそのまま返す（書き換えない）
  assert.deepEqual(publishable, files.slice(0, 5));
  const short = withheld.map(({ path, reasons }) => [path.split("/").at(-1), reasons]);
  assert.deepEqual(short, [
    ["report.json", ["手元の絶対パス"]],
    ["token.har", ["秘密の値"]],
    ["tagged.png", ["手元の絶対パス"]],
    ["trace.zip", [UNREADABLE_EVIDENCE]],
    ["sjis.txt", [UNREADABLE_EVIDENCE]],
    ["both.log", ["秘密の値", "手元の絶対パス"]],
  ]);
  assert.ok(!JSON.stringify(withheld).includes(TOKEN));
});
