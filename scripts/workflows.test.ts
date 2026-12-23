import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * 公開の workflow（release.yml）は、CI（ci.yml）の check と同じ条件で `npm run check` を通してから公開する。
 * 2 つの check がずれると、CI では通るのに公開のときだけ落ちる（v0.2.0 では、#348 で CI にだけ足した
 * サンドボックスの準備がなく、サンドボックスの E2E で落ちた）。手順・組み合わせ・上限が同じかを確かめる。
 * 組み合わせは macOS だけが違う。公開の前に実機で確かめるので、release.yml には置かない（docs/release.md）。
 */
function readWorkflow(name: string): string {
  return readFileSync(join(repoRoot, ".github", "workflows", name), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
}

/** ジョブ `check` の行（次のジョブの前まで）を返す。ジョブの前のコメントは次のジョブのものとして外す */
function checkJob(workflow: string): string[] {
  const lines = workflow.split("\n");
  const start = lines.indexOf("  check:");
  assert.notEqual(start, -1, "ジョブ check がない");
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z][\w-]*:$/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  const job = lines.slice(start, end);
  while (job.length > 0 && /^(\s*#.*)?$/.test(job[job.length - 1] ?? "")) job.pop();
  return job;
}

/** ジョブの中の、決まった鍵の下の行（字下げが深い行が続く間）を返す。コメントの行は外す */
function section(job: readonly string[], key: string): string[] {
  const start = job.indexOf(`    ${key}:`);
  assert.notEqual(start, -1, `${key} がない`);
  const body: string[] = [];
  for (const line of job.slice(start + 1)) {
    if (/^ {0,4}\S/.test(line)) break;
    body.push(line);
  }
  return body.filter((line) => !/^\s*#/.test(line));
}

function scalar(job: readonly string[], key: string): string | undefined {
  const line = job.find((l) => l.startsWith(`    ${key}:`));
  return line?.slice(`    ${key}:`.length).trim();
}

const ci = checkJob(readWorkflow("ci.yml"));
const release = checkJob(readWorkflow("release.yml"));

test("公開の workflow の check は、CI の check と同じ手順で npm run check を通す", () => {
  assert.deepEqual(section(release, "steps"), section(ci, "steps"));
});

test("公開の workflow の check は、CI の check から macOS だけを外した OS と Node の組み合わせで動く", () => {
  const matrix = (job: readonly string[]) => {
    const strategy = section(job, "strategy");
    return strategy.slice(strategy.findIndex((line) => line.trim() === "matrix:"));
  };
  const macos = ["          - os: macos-latest", '            node: "26.x"'];
  const all = matrix(ci);
  const at = all.indexOf(macos[0] ?? "");
  assert.notEqual(at, -1, "CI の check に macOS がない");
  assert.deepEqual(all.slice(at, at + macos.length), macos);
  assert.deepEqual(matrix(release), all.toSpliced(at, macos.length));
});

test("公開の workflow の check は、CI の check と同じ上限で動く", () => {
  assert.equal(scalar(release, "timeout-minutes"), scalar(ci, "timeout-minutes"));
  assert.equal(scalar(release, "runs-on"), scalar(ci, "runs-on"));
});

test("check のジョブの読み取り：次のジョブの前で止まり、前に置いたコメントを含めない", () => {
  const job = checkJob(
    [
      "jobs:",
      "  check:",
      "    runs-on: x",
      "    steps:",
      "      - run: a",
      "",
      "  # 次のジョブの説明",
      "  next:",
      "    steps: []",
    ].join("\n"),
  );
  assert.deepEqual(job, ["  check:", "    runs-on: x", "    steps:", "      - run: a"]);
  assert.deepEqual(section(job, "steps"), ["      - run: a"]);
});
