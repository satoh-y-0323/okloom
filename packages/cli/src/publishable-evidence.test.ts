import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  committedEvidence,
  MAX_CHECKED_BYTES,
  splitEvidence,
  UNREADABLE_EVIDENCE,
} from "./publishable-evidence.ts";

const TOKEN = `glpat-${"aB3x".repeat(6)}`;
const LOCAL = join(homedir(), "work", "app", "e2e", "a.spec.ts");
const file = (path: string, content: string | Buffer) => ({
  path: `poc/evidence/${path}`,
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
    file("screen.png", png),
    file("report.json", JSON.stringify({ file: LOCAL })),
    file("token.har", har(TOKEN)),
    file("tagged.png", Buffer.concat([png, Buffer.from(`tEXtComment\0${LOCAL}`)])),
    file("trace.zip", Buffer.from("504b030414000000", "hex")),
    file("sjis.txt", Buffer.from("82a0", "hex")),
    // 名前ではなく中身で決める
    file("zip.png", Buffer.from("504b030414000000", "hex")),
    { ...file("lost.log", ""), content: null },
    file("huge.log", Buffer.alloc(MAX_CHECKED_BYTES + 1, "a")),
    file(`${TOKEN}.log`, "ok"),
    file(
      "lfs.log",
      `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12\n`,
    ),
    // git-lfs は、別の行や見えない文字が前にあってもポインターとして読む
    file(
      "ext.log",
      `ext-0-foo sha256:${"b".repeat(64)}\nversion https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12\n`,
    ),
    file(
      "nel.log",
      `\u0085version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 12\n`,
    ),
    file("url.har", har(`http://127.0.0.1/open?file=${encodeURIComponent(LOCAL)}`)),
    // ドライブのコロンだけを符号化したもの
    file("colon.log", `open ${LOCAL.replace(/^([A-Za-z]):/, "$1%3A").replaceAll("\\", "/")}\n`),
    // 同じパスは 1 つにまとめる
    file("both.log", TOKEN),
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
    ["zip.png", [UNREADABLE_EVIDENCE]],
    ["lost.log", [UNREADABLE_EVIDENCE]],
    ["huge.log", [UNREADABLE_EVIDENCE]],
    [`${TOKEN}.log`, ["秘密の値"]],
    ["lfs.log", [UNREADABLE_EVIDENCE]],
    ["ext.log", [UNREADABLE_EVIDENCE]],
    ["nel.log", [UNREADABLE_EVIDENCE]],
    ["url.har", ["手元の絶対パス"]],
    ["colon.log", ["手元の絶対パス"]],
    ["both.log", ["秘密の値", "手元の絶対パス"]],
  ]);
  assert.ok(!JSON.stringify(withheld.map((w) => w.reasons)).includes(TOKEN));
});

test("証拠の置き場所にコミットしたファイルを、後のコミットで消したものも含めて読む", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "okloom-evidence-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]): string => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    const result = spawnSync("git", [...identity, ...args], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (files: Record<string, string>): string => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", "x");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  const base = commit({ "poc/evidence/base.log": "base\n" });
  commit({ "poc/evidence/a.log": "one\n", "src/a.ts": "x\n" });
  commit({ "poc/evidence/a.log": "two\n" });
  rmSync(join(repo, "poc", "evidence", "a.log"));
  const head = commit({ "POC2/Evidence/日本 語.log": "three\n" });
  const read = (from: string) =>
    committedEvidence({
      worktree: repo,
      base: from,
      head,
      paths: ["poc/evidence/", "poc2/evidence"],
    })
      .map(({ path, content }) => [path, content?.toString()])
      .sort();
  assert.deepEqual(read(base), [
    ["POC2/Evidence/日本 語.log", "three\n"],
    ["poc/evidence/a.log", "one\n"],
    ["poc/evidence/a.log", "two\n"],
  ]);
  assert.deepEqual(read(head), []);
});

test("秘密が何度も出る大きなファイルは、1 つ見つけたところで終える", () => {
  // 正規表現を進めた回数を数える（秘密の数だけ進めるなら 2 万回を超える）
  let steps = 0;
  const original = RegExp.prototype.exec;
  RegExp.prototype.exec = function (text: string) {
    steps++;
    return original.call(this, text);
  };
  try {
    const { withheld } = splitEvidence([file("access.log", `GET /?t=${TOKEN}\n`.repeat(20_000))], {
      cwd: process.cwd(),
    });
    assert.deepEqual(withheld[0]?.reasons, ["秘密の値"]);
  } finally {
    RegExp.prototype.exec = original;
  }
  assert.ok(steps < 10_000, `${steps} 回`);
});
