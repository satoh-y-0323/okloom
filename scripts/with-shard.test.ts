import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { shardArgs, TEST_SHARD_ENV } from "./shard-args.ts";

const dir = mkdtempSync(join(tmpdir(), "okloom-shard-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const script = fileURLToPath(new URL("./with-shard.ts", import.meta.url));

/** テストのファイルを 5 つ置き（数を 2 で割り切れなくする）、動いたファイルの印を残させる */
const suite = join(dir, "suite");
mkdirSync(join(suite, "deep"), { recursive: true });
const names = ["a", "b", "c", "deep/d", "deep/e"];
for (const name of names) {
  writeFileSync(
    join(suite, `${name}.test.mjs`),
    `import { appendFileSync } from "node:fs";
import { test } from "node:test";
test("x", (t) => {
  appendFileSync(process.env.SHARD_MARKS + "/${name.replace("/", "-")}", process.env.${TEST_SHARD_ENV} ?? "-");
  if (process.env.SHARD_FAIL === "${name}") t.assert.fail("落とす");
});
`,
  );
}

function run(
  marks: string,
  shard: string | undefined,
  extra: NodeJS.ProcessEnv = {},
  entry = script,
) {
  mkdirSync(join(dir, marks), { recursive: true });
  const { NODE_TEST_CONTEXT: _, [TEST_SHARD_ENV]: _s, ...env } = process.env;
  const result = spawnSync(process.execPath, [entry, "--test", "**/*.test.mjs"], {
    cwd: suite,
    encoding: "utf8",
    env: {
      ...env,
      ...extra,
      SHARD_MARKS: join(dir, marks),
      ...(shard === undefined ? {} : { [TEST_SHARD_ENV]: shard }),
    },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}
/** 動いたファイルと、そこに見えた TEST_SHARD（動いた回数だけ並ぶ） */
const ran = (marks: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(join(dir, marks)).map((f) => [f, readFileSync(join(dir, marks, f), "utf8")]),
  );
const once = Object.fromEntries(names.map((name) => [name.replace("/", "-"), "-"]));

test("分けた全部を動かすと、どのテストのファイルもちょうど 1 回動く。テストには分け方を渡さない（#457）", () => {
  for (const total of [2, 3]) {
    for (let index = 1; index <= total; index++) {
      const result = run(`of-${total}`, `${index}/${total}`);
      assert.equal(result.status, 0, result.output);
    }
    assert.deepEqual(ran(`of-${total}`), once, `${total} つに分けたとき`);
  }
});

test("TEST_SHARD がないか空なら、1 回ですべて動かす（#457）", () => {
  for (const [marks, shard] of [
    ["unset", undefined],
    ["empty", ""],
  ] as const) {
    const result = run(marks, shard);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(ran(marks), once, marks);
  }
});

test("テストが落ちれば失敗の終了コードで終わる。TEST_SHARD の形が違えば、何も動かさずに失敗する（#457）", () => {
  const failed = run("failed", undefined, { SHARD_FAIL: "deep/d" });
  assert.equal(failed.status, 1, failed.output);
  for (const value of ["3/2", "0/2", "1", "1/2/3", "x", " "]) {
    assert.throws(() => shardArgs(value), /1\/2 の形/, value);
  }
  const wrong = run("wrong", "3/2");
  assert.notEqual(wrong.status, 0, wrong.output);
  assert.deepEqual(ran("wrong"), {});
});

test("リンク越しのディレクトリから起動しても、テストを動かし、落ちれば失敗の終了コードで終わる（#457）", () => {
  const link = join(dir, "linked-scripts");
  // Windows ではジャンクション（権限が要らない）、ほかではシンボリックリンクになる
  symlinkSync(fileURLToPath(new URL(".", import.meta.url)), link, "junction");
  const entry = join(link, "with-shard.ts");
  const all = run("linked", undefined, {}, entry);
  assert.equal(all.status, 0, all.output);
  assert.deepEqual(ran("linked"), once, all.output);
  for (const index of [1, 2]) {
    const result = run("linked-of-2", `${index}/2`, {}, entry);
    assert.equal(result.status, 0, result.output);
  }
  assert.deepEqual(ran("linked-of-2"), once, "2 つに分けたとき");
  const failed = run("linked-failed", undefined, { SHARD_FAIL: "a" }, entry);
  assert.equal(failed.status, 1, failed.output);
});

test("npm test は、分け方を受け取る形でテストを起動する（#457）", () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { scripts: Record<string, string> };
  assert.match(scripts.test ?? "", /&& node scripts\/with-shard\.ts --import .* --test /);
  assert.match(scripts.check ?? "", /&& npm test$/);
});
