import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { displayCommand, findNpmCli, planDeprecate } from "./deprecate.ts";

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL("./deprecate.ts", import.meta.url));
const advisory = "https://github.com/satoh-y-0323/okloom/security/advisories/GHSA-2c8m-9qx4-wh3f";

test("範囲・直した版・アドバイザリーから deprecate の引数と文を組み立てる", () => {
  const plan = planDeprecate({
    kind: "deprecate",
    range: " >=0.1.0 <0.1.3 ",
    fixed: "0.1.3",
    advisory,
  });
  assert.ok(!Array.isArray(plan));
  assert.deepEqual(plan.args, ["deprecate", "okloom@>=0.1.0 <0.1.3", plan.message]);
  assert.equal(
    plan.message,
    "Security vulnerability GHSA-2c8m-9qx4-wh3f. Upgrade to okloom 0.1.3 or later (npm install -g okloom@latest) " +
      "and the plugin (claude plugin marketplace update okloom, then claude plugin update okloom@okloom). " +
      `Details: ${advisory}`,
  );
  assert.ok(plan.message.length <= 300);
  assert.ok(!plan.message.includes("'"));
});

test("取り消しは npm undeprecate にする", () => {
  assert.deepEqual(planDeprecate({ kind: "undo", range: "0.1.2" }), {
    args: ["undeprecate", "okloom@0.1.2"],
    message: "",
  });
});

test("受け付けない範囲・範囲に入る直した版・形の違う URL を挙げる", () => {
  const check = (range: string, fixed: string, url: string) => {
    const plan = planDeprecate({ kind: "deprecate", range, fixed, advisory: url });
    assert.ok(Array.isArray(plan), `${range} ${fixed} ${url} を受け付けた`);
    return plan;
  };
  assert.match(check("^0.1.0", "0.2.0", advisory)[0] ?? "", /受け付けません/);
  assert.match(check("<0.1.3 || 0.2.0", "0.1.3", advisory)[0] ?? "", /受け付けません/);
  assert.match(check("", "0.1.3", advisory)[0] ?? "", /受け付けません/);
  assert.match(check("<=0.1.3", "0.1.3", advisory)[0] ?? "", /範囲 <=0\.1\.3 に入っています/);
  assert.match(check("<0.1.3", "0.1", advisory)[0] ?? "", /X\.Y\.Z の形ではありません/);
  assert.match(
    check("<0.1.3", "0.1.3", "https://github.com/x/y/issues/1")[0] ?? "",
    /アドバイザリーの URL/,
  );
  assert.match(
    check("<0.1.3", "0.1.3", "https://github.com/x/y/security/advisories/GHSA-aaaa-bbbb-cccc")[0] ??
      "",
    /アドバイザリーの URL/,
  );
  assert.ok(Array.isArray(planDeprecate({ kind: "undo", range: "latest" })));
});

test("表示するコマンドは記号を含む引数だけを引用符で囲む", () => {
  assert.equal(displayCommand(["undeprecate", "okloom@0.1.2"]), "npm undeprecate okloom@0.1.2");
  assert.equal(
    displayCommand(["deprecate", "okloom@<0.1.3", "a b"]),
    "npm deprecate 'okloom@<0.1.3' 'a b'",
  );
});

/** npm の代わりに、受け取った引数を記録し、`view` には決めた版を返す偽の npm */
async function fakeNpm(dir: string, publishedVersion: string): Promise<string> {
  const path = join(dir, "fake-npm.cjs");
  await writeFile(
    path,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify(args) + "\\n");
if (args[0] === "view") process.stdout.write(${JSON.stringify(`${publishedVersion}\n`)});
`,
  );
  return path;
}

async function run(args: string[], npmExecpath: string, stdin = "") {
  const running = execFileAsync(process.execPath, [script, ...args], {
    env: { ...process.env, npm_execpath: npmExecpath },
  });
  running.child.stdin?.end(stdin);
  return running.then(
    (result) => ({ code: 0, ...result }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );
}

async function calls(dir: string): Promise<string[][]> {
  const text = await readFile(join(dir, "calls.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

test("npm の場所は、npm run が渡すもの、node と一緒に入ったものの順に見つける", () => {
  const node = join("opt", "bin", "node");
  const beside = join("opt", "bin", "node_modules", "npm", "bin", "npm-cli.js");
  const lib = join("opt", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  assert.equal(
    findNpmCli("given.js", node, () => true),
    "given.js",
  );
  assert.equal(
    findNpmCli(undefined, node, (path) => path === beside),
    beside,
  );
  assert.equal(
    findNpmCli("", node, (path) => path === lib),
    lib,
  );
  assert.equal(
    findNpmCli(undefined, node, () => false),
    null,
  );
});

test("--execute を付けなければ npm を動かさない", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "okloom-deprecate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = await run(
    ["--range", "<0.1.3", "--fixed", "0.1.3", "--advisory", advisory],
    await fakeNpm(dir, "0.1.3"),
  );
  assert.equal(result.code, 0);
  assert.match(
    result.stdout,
    /npm deprecate 'okloom@<0\.1\.3' 'Security vulnerability GHSA-2c8m-9qx4-wh3f\./,
  );
  assert.match(result.stdout, /npm には何も送っていません/);
  assert.deepEqual(await calls(dir), []);
});

test("--execute は直した版が公開済みのときだけ npm deprecate を動かす", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "okloom-deprecate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const args = ["--range", "<0.1.3", "--fixed", "0.1.3", "--advisory", advisory, "--execute"];

  const notYet = await run(args, await fakeNpm(dir, ""));
  assert.equal(notYet.code, 1);
  assert.match(notYet.stderr, /直した版 0\.1\.3 が npm にまだありません/);
  assert.deepEqual(await calls(dir), [["view", "okloom@0.1.3", "version"]]);

  await rm(join(dir, "calls.jsonl"));
  const done = await run(args, await fakeNpm(dir, "0.1.3"));
  assert.equal(done.code, 0);
  const recorded = await calls(dir);
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded[1]?.slice(0, 2), ["deprecate", "okloom@<0.1.3"]);
  assert.match(recorded[1]?.[2] ?? "", /^Security vulnerability GHSA-2c8m-9qx4-wh3f\./);
});

test("--undo --execute は npm undeprecate を動かす", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "okloom-deprecate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = await run(["--undo", "--range", "0.1.2", "--execute"], await fakeNpm(dir, ""));
  assert.equal(result.code, 0);
  assert.deepEqual(await calls(dir), [["undeprecate", "okloom@0.1.2"]]);
});

test("--execute は npm に端末の入出力をそのまま渡し、npm が失敗したら終了コード 1 にする", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "okloom-deprecate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 確認コードを標準入力から読み、合わなければ失敗する偽の npm
  const npm = join(dir, "asking-npm.cjs");
  await writeFile(
    npm,
    `process.stdout.write("Enter OTP: ");
const code = require("node:fs").readFileSync(0, "utf8").trim();
process.stdout.write("got " + code + "\\n");
process.exitCode = code === "right" ? 0 : 7;
`,
  );
  const answer = (code: string) => run(["--undo", "--range", "0.1.2", "--execute"], npm, code);

  const right = await answer("right");
  assert.equal(right.code, 0, right.stderr);
  assert.match(right.stdout, /Enter OTP: got right\n/);
  assert.match(right.stdout, /npm undeprecate を動かしました/);

  const wrong = await answer("wrong");
  assert.equal(wrong.code, 1);
  assert.match(wrong.stdout, /got wrong/);
  assert.match(wrong.stderr, /npm undeprecate が失敗しました（終了コード 7）/);
  assert.doesNotMatch(wrong.stdout, /動かしました/);
});

test("入力が確かめに落ちたら終了コード 1 で理由を出す", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "okloom-deprecate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = await run(
    ["--range", "<0.1.3", "--fixed", "0.1.2", "--advisory", advisory, "--execute"],
    await fakeNpm(dir, "0.1.2"),
  );
  assert.equal(result.code, 1);
  assert.match(result.stderr, /範囲 <0\.1\.3 に入っています/);
  assert.deepEqual(await calls(dir), []);
});
