/**
 * ビルドした CLI を起動し、npm のレジストリの代わりの手元の HTTP サーバーの応答で、自分の版が脆弱性のある版に
 * 当たる・当たらない・届かないときの動きを確かめる（docs/decisions.md「#155」）。外には問い合わせない。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatSecurityDeprecation } from "./deprecation.ts";
import { CHECK_TIMEOUT_MS } from "./version-check.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const entry = join(packageDir, "dist", "okloom.js");
const ownVersion: string = JSON.parse(
  readFileSync(join(packageDir, "package.json"), "utf8"),
).version;
const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

const advisory = "https://github.com/satoh-y-0323/okloom/security/advisories/GHSA-2c8m-9qx4-wh3f";

const workDir = mkdtempSync(join(tmpdir(), "okloom-version-e2e-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

type Answer = "vulnerable" | "current" | "hang";
let answer: Answer = "current";
const requests: string[] = [];
const server = createServer((request, response) => {
  requests.push(request.url ?? "");
  if (request.url !== `/okloom/${ownVersion}`) {
    response.writeHead(404).end("{}");
    return;
  }
  if (answer === "hang") return;
  const body =
    answer === "vulnerable"
      ? {
          version: ownVersion,
          deprecated: formatSecurityDeprecation({
            id: "GHSA-2c8m-9qx4-wh3f",
            fixed: "9.9.9",
            advisory,
          }),
        }
      : { version: ownVersion };
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => {
  server.closeAllConnections();
  server.close();
});
const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

let homeCount = 0;
function freshHome(): string {
  homeCount += 1;
  return join(workDir, `home-${homeCount}`);
}

/** サーバーが同じプロセスで応答するので、spawnSync ではなく非同期で起動する */
function okloom(
  args: readonly string[],
  home: string,
): Promise<{ status: number | null; stdout: string; stderr: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: workDir,
      env: { ...baseEnv, OKLOOM_NPM_REGISTRY: registry, OKLOOM_HOME: home },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr, ms: Date.now() - started }));
  });
}

test("当たる：書き換える操作を止め、読むだけの操作は警告して続ける", async () => {
  answer = "vulnerable";
  const home = freshHome();
  const blocked = await okloom(["clean"], home);
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, "");
  assert.match(
    blocked.stderr,
    new RegExp(
      `okloom ${ownVersion.replaceAll(".", "\\.")}）には脆弱性があります（GHSA-2c8m-9qx4-wh3f）`,
    ),
  );
  assert.match(blocked.stderr, /上げる先: okloom 9\.9\.9 以降/);
  assert.ok(blocked.stderr.includes(advisory));
  assert.match(blocked.stderr, /止めました/);

  const before = requests.length;
  const read = await okloom(["--version"], home);
  assert.equal(read.status, 0);
  assert.equal(read.stdout, `${ownVersion}\n`);
  assert.match(read.stderr, /脆弱性があります/);
  assert.match(read.stderr, /読むだけの操作なので続けます/);
  // 書き換える操作の結果を覚えているので、読むだけの操作は問い合わせない
  assert.equal(requests.length, before);
});

test("当たらない：何も出さずに動き、書き換える操作の前だけ問い合わせ直す", async () => {
  answer = "current";
  const home = freshHome();
  const before = requests.length;
  const first = await okloom(["--version"], home);
  assert.equal(first.status, 0);
  assert.equal(first.stderr, "");
  const second = await okloom(["--version"], home);
  assert.equal(second.stderr, "");
  assert.equal(requests.length, before + 1, "読むだけの操作は 1 日の間は問い合わせない");

  const write = await okloom(["clean", "--branches"], home);
  assert.equal(requests.length, before + 2, "書き換える操作は毎回問い合わせる");
  assert.doesNotMatch(write.stderr, /脆弱性|確かめられませんでした/);
});

test("届かない：時間の上限で打ち切り、止めずに続ける", async () => {
  answer = "hang";
  const home = freshHome();
  const write = await okloom(["clean", "--branches"], home);
  assert.match(write.stderr, /確かめられませんでした（時間切れ）。止めずに続けます/);
  assert.ok(write.ms < CHECK_TIMEOUT_MS + 10_000, `${write.ms} ms かかった`);

  const read = await okloom(["--version"], home);
  assert.equal(read.status, 0);
  assert.equal(read.stdout, `${ownVersion}\n`);
  assert.equal(read.stderr, "");
});
