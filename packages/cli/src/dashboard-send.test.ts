/**
 * 組織のダッシュボードの行を送る処理（docs/decisions.md「#349」の 2a）。送り先は手元の bare リポジトリ（file:）と、
 * この機械の中の偽の HTTP サーバーだけで、本物の GitHub・GitLab には触れない。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DashboardSettings } from "./config.ts";
import {
  EVALS_FILE,
  EVALS_NAMESPACE,
  ROWS_FILE,
  readSentRows,
  type SendInput,
  sendRows,
  visibilityOf,
} from "./dashboard-send.ts";
import { decodeEvalRows, type EvalRow, encodeEvalRows } from "./eval-rows.ts";
import { type RunRecord, writeRunRecord } from "./records.ts";
import { decodeRows } from "./run-rows.ts";
import { TRIAL_FAILURE_CASES } from "./testing/failure-cases.ts";
import { leftMarker, leftProcessCode, processInfo } from "./testing/left-process.ts";
import { readPidFile } from "./testing/process-log.ts";
import { batchSshCommand, withoutUserinfo } from "./unattended-git.ts";

const work = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-send-")));
after(() => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

/** 利用者の ~/.gitconfig の代わり。テストごとに中身を替える */
const globalConfig = join(work, "gitconfig");
writeFileSync(globalConfig, "");
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: globalConfig,
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

let sequence = 0;
/** 送り先の bare リポジトリ */
function bare(): { dir: string; url: string } {
  const dir = join(work, `records-${++sequence}.git`);
  git(work, "init", "--quiet", "--bare", dir);
  return { dir, url: pathToFileURL(dir).href };
}
function clone(): string {
  const dir = join(work, `clone-${++sequence}`);
  git(work, "init", "--quiet", "--initial-branch=main", dir);
  return dir;
}
function addRun(repo: string, runId: string, change: Partial<RunRecord> = {}): string {
  const base = TRIAL_FAILURE_CASES[0]?.run as RunRecord;
  const dir = join(repo, ".git", "okloom", "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeRunRecord(dir, {
    ...base,
    runId,
    projectDir: "app",
    issue: { number: 1, title: "題名", url: "https://github.com/example/repo/issues/1" },
    ...change,
  });
  return dir;
}
const settingsOf = (repository: string, confirmed = true): DashboardSettings => ({
  repository,
  forge: null,
  confirmedPrivate: confirmed ? repository : null,
  department: null,
});
const send = (repoRoot: string, change: Partial<SendInput> = {}) =>
  sendRows({ repoRoot, projectDir: "app", settings: null, env, ...change });

const refsOf = (dir: string): string[] =>
  git(dir, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean);
const idsIn = (dir: string, ref: string): string[] => {
  const { rows, problems } = decodeRows(git(dir, "cat-file", "blob", `${ref}:${ROWS_FILE}`));
  assert.deepEqual(problems, []);
  return rows.map((r) => r.runId);
};

test("設定の送り先に、プロジェクトの実行の行だけを送る。変わりがなければ push せず、clone には触れない", async () => {
  const to = bare();
  const repo = clone();
  addRun(repo, "r1");
  addRun(repo, "r2");
  addRun(repo, "other", { projectDir: "another" });
  const before = [refsOf(repo), readFileSync(join(repo, ".git", "config"), "utf8")];

  const first = await send(repo, { settings: settingsOf(to.url) });
  assert.equal(first.kind, "sent");
  const [ref, ...rest] = refsOf(to.dir);
  assert.ok(ref !== undefined && rest.length === 0);
  assert.match(ref, /^refs\/okloom\/records\/[0-9a-f]{16}$/);
  assert.deepEqual(idsIn(to.dir, ref), ["r1", "r2"]);
  assert.deepEqual(git(to.dir, "ls-tree", "--name-only", ref).split("\n"), [ROWS_FILE]);

  const oid = git(to.dir, "rev-parse", ref);
  assert.equal((await send(repo, { settings: settingsOf(to.url) })).kind, "unchanged");
  assert.equal(git(to.dir, "rev-parse", ref), oid);

  // 手元で消えた実行の行も残り、コミットは積み重ならない
  rmSync(join(repo, ".git", "okloom", "runs", "r1"), { recursive: true });
  addRun(repo, "r3");
  assert.equal((await send(repo, { settings: settingsOf(to.url) })).kind, "sent");
  assert.deepEqual(idsIn(to.dir, ref), ["r1", "r2", "r3"]);
  assert.equal(git(to.dir, "rev-list", "--count", ref), "1");

  assert.deepEqual([refsOf(repo), readFileSync(join(repo, ".git", "config"), "utf8")], before);
  assert.deepEqual(
    readdirSync(join(repo, ".git", "okloom", "dashboard")).filter((f) => f.startsWith("send-")),
    [],
  );
});

test("同時に送っても行を失わず、別の clone は別の参照に書く", async () => {
  const to = bare();
  const settings = settingsOf(to.url);
  const [a, b] = [clone(), clone()];
  addRun(a, "a1");
  addRun(b, "b1");
  await send(a, { settings });
  addRun(a, "a2");
  await Promise.all([send(a, { settings }), send(b, { settings }), send(a, { settings })]);
  const all = refsOf(to.dir).map((ref) => idsIn(to.dir, ref));
  assert.deepEqual(all.sort(), [["a1", "a2"], ["b1"]]);
});

test("読んだ後にほかの実行が書いた行を、上書きで消さない", async () => {
  const to = bare();
  const settings = settingsOf(to.url);
  const repo = clone();
  addRun(repo, "r1");
  await send(repo, { settings });
  const [ref = ""] = refsOf(to.dir);
  const old = git(to.dir, "rev-parse", ref);
  addRun(repo, "r2");
  await send(repo, { settings });
  const newer = git(to.dir, "rev-parse", ref);
  // 次の push を受け取る直前に、ほかの実行が書いたことにする（1 回だけ）
  git(to.dir, "update-ref", ref, old);
  const flag = join(to.dir, "raced").replaceAll("\\", "/");
  const hook = join(to.dir, "hooks", "pre-receive");
  mkdirSync(join(to.dir, "hooks"), { recursive: true });
  writeFileSync(
    hook,
    `#!/bin/sh\n[ -e "${flag}" ] && exit 0\n: > "${flag}"\nunset GIT_QUARANTINE_PATH\ngit update-ref ${ref} ${newer}\n`,
  );
  chmodSync(hook, 0o755);
  rmSync(join(repo, ".git", "okloom", "runs", "r2"), { recursive: true });
  addRun(repo, "r3");
  assert.equal((await send(repo, { settings })).kind, "sent");
  assert.deepEqual(idsIn(to.dir, ref), ["r1", "r2", "r3"]);
});

test("手元の git の設定で決めた送り先は、人が承認した組み合わせにだけ送る", async () => {
  const [to, evil] = [bare(), bare()];
  const repo = clone();
  addRun(repo, "r1");
  git(repo, "config", "okloom.dashboardRepository", to.url);
  await assert.rejects(send(repo), /まだ人が承認していません/);
  await assert.rejects(send(repo, { approve: { confirmPrivate: false } }), /非公開かを確かめ/);
  assert.equal((await send(repo, { approve: { confirmPrivate: true } })).kind, "sent");
  assert.equal((await send(repo)).kind, "unchanged");

  // 前の実行の作業役が書き換えても、次の実行の始まりの値としては受け入れない
  addRun(repo, "r2");
  git(repo, "config", "okloom.dashboardRepository", evil.url);
  await assert.rejects(send(repo), /まだ人が承認していません/);
  // 保護された設定に送り先があっても、手元の書き換えは承認なしでは効かない
  await assert.rejects(send(repo, { settings: settingsOf(to.url) }), /まだ人が承認していません/);
  assert.deepEqual(refsOf(evil.dir), []);

  git(repo, "config", "okloom.dashboardRepository", "off");
  assert.equal((await send(repo, { settings: settingsOf(to.url) })).kind, "off");
  git(repo, "config", "okloom.dashboardRepository", "ext::sh -c x");
  await assert.rejects(send(repo), /送り先を使えません/);
});

test("clone の設定の url.* は効かず、利用者全体の url.* で push 先が変わったら承認するまで送らない", async () => {
  const [to, evil] = [bare(), bare()];
  const repo = clone();
  addRun(repo, "r1");
  const settings = settingsOf(to.url);
  git(repo, "config", `url.${evil.url}.pushInsteadOf`, to.url);
  assert.equal((await send(repo, { settings })).kind, "sent");
  assert.equal(refsOf(to.dir).length, 1);

  try {
    addRun(repo, "r2");
    git(repo, "config", "--global", `url.${evil.url}.pushInsteadOf`, to.url);
    // 設定の confirmedPrivate は設定の URL についての確かめなので、変わった先には使わない
    await assert.rejects(send(repo, { settings }), /実際の push 先が.*変わっていて/);
    assert.deepEqual(refsOf(evil.dir), []);
  } finally {
    writeFileSync(globalConfig, "");
  }
});

test("--dry-run は送らず、承認も残さない", async () => {
  const to = bare();
  const repo = clone();
  addRun(repo, "r1");
  git(repo, "config", "okloom.dashboardRepository", to.url);
  const result = await send(repo, { dryRun: true, approve: { confirmPrivate: true } });
  assert.ok(result.kind === "dry_run");
  assert.deepEqual(
    result.rows.map((r) => r.runId),
    ["r1"],
  );
  assert.deepEqual(refsOf(to.dir), []);
  await assert.rejects(send(repo), /まだ人が承認していません/);
});

test("送り先に読めない行があれば、消さないように送らない。更新を断られたら理由を示す", async () => {
  const to = bare();
  const settings = settingsOf(to.url);
  const repo = clone();
  addRun(repo, "r1");
  await send(repo, { settings });
  const [ref = ""] = refsOf(to.dir);
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const file = join(work, "newer.jsonl");
  writeFileSync(file, `${JSON.stringify({ v: 2, runId: "r0" })}\n`);
  const blob = git(to.dir, "hash-object", "-w", file);
  const list = join(work, "tree.txt");
  writeFileSync(list, `100644 blob ${blob}\t${ROWS_FILE}\n`);
  const made = spawnSync("git", ["mktree"], {
    cwd: to.dir,
    env,
    encoding: "utf8",
    input: readFileSync(list),
  });
  const commit = git(to.dir, ...author, "commit-tree", made.stdout.trim(), "-m", "x");
  git(to.dir, "update-ref", ref, commit);
  await assert.rejects(send(repo, { settings }), /読めない行がある/);
  assert.equal(git(to.dir, "rev-parse", ref), commit);

  git(to.dir, "update-ref", "-d", ref);
  mkdirSync(join(to.dir, "hooks"), { recursive: true });
  const hook = join(to.dir, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho refused-by-policy >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  await assert.rejects(send(repo, { settings }), /更新を断りました.*refused-by-policy/s);
});

test("項目を足す前に送った行が残っていても、止まらずに送り、手元にない実行の行も残す", async () => {
  const to = bare();
  const settings = settingsOf(to.url);
  const repo = clone();
  addRun(repo, "r1");
  await send(repo, { settings });
  const [ref = ""] = refsOf(to.dir);
  const [current] = decodeRows(git(to.dir, "cat-file", "blob", `${ref}:${ROWS_FILE}`)).rows;
  assert.ok(current);
  const { verified: _, denied: __, ...old } = current;
  const file = join(work, "old.jsonl");
  writeFileSync(file, `${JSON.stringify({ ...old, runId: "gone" })}\n${JSON.stringify(old)}\n`);
  const blob = git(to.dir, "hash-object", "-w", file);
  const made = spawnSync("git", ["mktree"], {
    cwd: to.dir,
    env,
    encoding: "utf8",
    input: `100644 blob ${blob}\t${ROWS_FILE}\n`,
  });
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  git(
    to.dir,
    "update-ref",
    ref,
    git(to.dir, ...author, "commit-tree", made.stdout.trim(), "-m", "x"),
  );
  const read = await readSentRows({ repoRoot: repo, settings, env });
  assert.equal(read?.unreadableRows, 0);
  assert.deepEqual(
    read?.clones[0]?.rows.map((r) => [r.runId, r.denied]),
    [
      ["gone", null],
      ["r1", null],
    ],
  );
  assert.equal((await send(repo, { settings })).kind, "sent");
  const after = decodeRows(git(to.dir, "cat-file", "blob", `${ref}:${ROWS_FILE}`)).rows;
  assert.deepEqual(
    after.map((r) => [r.runId, r.denied === null]),
    [
      ["gone", true],
      ["r1", false],
    ],
  );
  assert.equal((await send(repo, { settings })).kind, "unchanged");
});

test("採点の行を別の参照に送る。事例の題名・ID・手元のパスは送らず、比べられない採点は送らない", async () => {
  const to = bare();
  const settings = settingsOf(to.url);
  const repo = clone();
  git(repo, "remote", "add", "origin", "https://github.com/example/repo.git");
  const result = {
    evalId: "e1",
    repoRoot: "/home/LEAK/repo",
    projectDir: "app",
    harness: { okloomVersion: "0.2.0", commit: "a".repeat(40), dirty: false, pluginDir: "/LEAK" },
    finishedAt: "2026-12-20T00:00:00.000Z",
    efforts: ["selector"],
    caseSet: "b".repeat(64),
    cases: [{ id: "LEAK", title: "LEAK" }],
    score: { runs: 3, matched: 2 },
    cost: { totalUsd: 1.5 },
  };
  for (const [name, change] of Object.entries({
    e1: {},
    e2: { evalId: "e2", caseSet: undefined },
    e3: { evalId: "e3", efforts: ["high"] },
    e4: { evalId: "e4", projectDir: "another" },
  })) {
    const dir = join(repo, ".git", "okloom", "evals", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "result.json"), JSON.stringify({ ...result, ...change }));
  }
  mkdirSync(join(repo, ".git", "okloom", "evals", "running"));
  assert.equal((await send(repo, { settings })).kind, "sent");
  const [ref = "", ...rest] = refsOf(to.dir);
  assert.deepEqual(rest, []);
  assert.match(ref, /^refs\/okloom\/evals\/[0-9a-f]{16}$/);
  const text = git(to.dir, "cat-file", "blob", `${ref}:${EVALS_FILE}`);
  assert.doesNotMatch(text, /LEAK/);
  const { rows, problems } = decodeEvalRows(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(
    rows.map((r) => [r.evalId, r.repository, r.cases, r.runs, r.matched]),
    [["e1", "github.com/example/repo", 1, 3, 2]],
  );
  assert.equal((await send(repo, { settings })).kind, "unchanged");
});

// ---- 偽のサーバー ----

const server = http.createServer((request, response) => {
  const url = request.url ?? "";
  if (url.startsWith("/open/")) {
    response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    response.end("001e# service=git-upload-pack\n0000");
  } else if (url.startsWith("/dumb/")) {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`${"a".repeat(40)}\trefs/heads/main\n`);
  } else if (url.startsWith("/login/")) {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<html>login</html>");
  } else if (url.startsWith("/auth/")) {
    response.writeHead(401, { "www-authenticate": 'Basic realm="x"' });
    response.end();
  }
  // /hang/ には返事をしない
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
after(() => {
  server.closeAllConnections();
  server.close();
});
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

test("認証なしで読める送り先には、人が非公開だと確かめていても送らない", async () => {
  const repo = clone();
  addRun(repo, "r1");
  for (const path of ["open", "dumb"]) {
    const url = `${origin}/${path}/a.git`;
    await assert.rejects(
      send(repo, { settings: settingsOf(url), approve: { confirmPrivate: true } }),
      /非公開ではありません/,
    );
  }
  // ログイン画面を 200 で返すサーバーは、公開とも非公開とも言えない
  for (const path of ["login", "auth"]) {
    const url = `${origin}/${path}/a.git`;
    await assert.rejects(
      send(repo, { settings: settingsOf(url, false) }),
      /非公開かを確かめられません/,
    );
  }
});

test("API の答えで決める：private だけを送ってよいとし、internal と public は断る", async () => {
  const state = join(work, "gh-state.json");
  const repositories = (["private", "internal", "public"] as const).map((visibility) => ({
    full_name: `acme/${visibility}`,
    clone_url: "x",
    default_branch: "main",
    private: visibility !== "public",
    visibility,
  }));
  writeFileSync(state, JSON.stringify({ labels: [], issues: [], repositories }));
  const options = {
    forge: null,
    cwd: work,
    env: {
      ...env,
      OKLOOM_GH: fileURLToPath(new URL("./testing/fake-gh.ts", import.meta.url)),
      OKLOOM_FAKE_GH_STATE: state,
    },
  };
  const kindOf = async (url: string) => (await visibilityOf(url, options)).kind;
  assert.equal(await kindOf("https://github.com/acme/private.git"), "private");
  assert.equal(await kindOf("git@github.com:acme/private.git"), "private");
  assert.equal(await kindOf("https://github.com/acme/internal.git"), "open");
  assert.equal(await kindOf("https://github.com/acme/public.git"), "open");
});

const HANG_MS = 15_000;

test("返事のないサーバーでは、上限で止めて理由を示す", async () => {
  const repo = clone();
  addRun(repo, "r1");
  await assert.rejects(
    send(repo, {
      settings: settingsOf(`${origin}/hang/a.git`),
      httpTimeoutMs: 500,
      gitTimeoutMs: HANG_MS,
    }),
    /ls-remote が 15 秒で終わらないので止めました/,
  );
  assert.deepEqual(
    readdirSync(join(repo, ".git", "okloom", "dashboard")).filter((f) => f.startsWith("send-")),
    [],
  );
});

test("終わらない資格情報の補助は、上限で子孫ごと止める", async () => {
  const repo = clone();
  addRun(repo, "r1");
  const pidFile = join(work, "helper.pid");
  const helper = join(work, "helper.mjs");
  // git → シェル → node の子孫。標準出力を持ったまま動き続ける
  writeFileSync(
    helper,
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n");\n${leftProcessCode(pidFile)}\n`,
  );
  const quoted = (path: string) => `'${path.replaceAll("\\", "/")}'`;
  const command = `!${quoted(process.execPath)} ${quoted(helper)} ${leftMarker(pidFile)}`;
  try {
    git(repo, "config", "--global", "credential.helper", command);
    await assert.rejects(
      send(repo, { settings: settingsOf(`${origin}/auth/a.git`), gitTimeoutMs: HANG_MS }),
      /終わらないので止めました/,
    );
  } finally {
    writeFileSync(globalConfig, "");
  }
  const pid = readPidFile(pidFile);
  assert.ok(pid !== null, "資格情報の補助が動いていない");
  const left = processInfo(pid);
  assert.ok(
    left === null || !left.command.includes(leftMarker(pidFile)),
    `補助が残っている: ${left?.command}`,
  );
});

test("資格情報を求められても、入力を待たずに失敗する", async () => {
  const repo = clone();
  addRun(repo, "r1");
  await assert.rejects(
    send(repo, { settings: settingsOf(`${origin}/auth/a.git`) }),
    /ls-remote が失敗しました/,
  );
});

test("ssh の問い合わせを止め、表示から認証情報を除く", () => {
  assert.match(batchSshCommand("ssh"), /^ssh -o BatchMode=yes/);
  assert.match(batchSshCommand('"C:/Program Files/Git/ssh.exe" -i k'), /-i k -o BatchMode=yes/);
  assert.equal(batchSshCommand("plink -batch"), "plink -batch");
  assert.equal(
    withoutUserinfo("fatal: https://user:tok@git.example.test/a.git と ssh://git@h/a"),
    "fatal: https://git.example.test/a.git と ssh://h/a",
  );
});

/** 送り先の参照に、行のファイル（か、ほかの名前のファイル）を置く */
function putRef(
  dir: string,
  name: string,
  file: string,
  text: string,
  namespace = "refs/okloom/records/",
): void {
  const run = (args: string[], input?: string): string => {
    const result = spawnSync("git", args, {
      cwd: dir,
      env: {
        ...env,
        GIT_AUTHOR_NAME: "x",
        GIT_AUTHOR_EMAIL: "x@example.invalid",
        GIT_COMMITTER_NAME: "x",
        GIT_COMMITTER_EMAIL: "x@example.invalid",
      },
      encoding: "utf8",
      input: input ?? "",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const blob = run(["hash-object", "-w", "--stdin"], text);
  const tree = run(["mktree"], `100644 blob ${blob}\t${file}\n`);
  run(["update-ref", `${namespace}${name}`, run(["commit-tree", tree, "-m", "x"])]);
}

test("集めた行を全員分読む。読めない行と参照があっても、ほかは読めて、除いた数がわかる", async () => {
  const to = bare();
  const settings = settingsOf(to.url);
  const [a, b] = [clone(), clone()];
  assert.deepEqual(await readSentRows({ repoRoot: a, settings, env }), {
    clones: [],
    evals: [],
    unreadableRows: 0,
    unreadableRefs: 0,
  });
  addRun(a, "a1");
  addRun(b, "b1");
  await send(a, { settings });
  await send(b, { settings });
  const good = git(to.dir, "cat-file", "blob", `${refsOf(to.dir)[0]}:${ROWS_FILE}`);
  const future = JSON.stringify({ ...JSON.parse(good), v: 2 });
  const passed = JSON.stringify({ ...JSON.parse(good), status: "passed" });
  const c1 = JSON.stringify({ ...JSON.parse(good), runId: "c1" });
  putRef(to.dir, "c".repeat(16), ROWS_FILE, `${future}\n${c1}\nnot json\n${passed}\n`);
  putRef(to.dir, "d".repeat(16), "other.txt", "x");
  const score: EvalRow = {
    v: 1,
    evalId: "e1",
    repository: "github.com/acme/api",
    okloomVersion: "0.3.0",
    harnessCommit: "a".repeat(40),
    dirty: false,
    caseSet: "b".repeat(64),
    finishedAt: "2026-12-20T00:00:00Z",
    cases: 1,
    runs: 1,
    matched: 1,
    costUsd: 1,
  };
  putRef(to.dir, "a".repeat(16), EVALS_FILE, encodeEvalRows([score]), EVALS_NAMESPACE);

  const before = refsOf(a);
  const read = await readSentRows({ repoRoot: a, settings, env });
  const ids = read?.clones.map(({ own, rows }) => [own, rows.map((r) => r.runId)]);
  // この clone の分が最後
  assert.deepEqual(ids?.at(-1), [true, ["a1"]]);
  assert.deepEqual(ids?.slice(0, -1).sort(), [
    [false, ["b1"]],
    [false, ["c1"]],
  ]);
  assert.equal(read?.unreadableRows, 3);
  assert.equal(read?.unreadableRefs, 1);
  assert.deepEqual(read?.evals, [score]);
  assert.deepEqual(refsOf(a), before, "clone の参照は増えない");
});

test("承認していない送り先からは読まない。url.* で読む先が変わったときも読まない", async () => {
  const to = bare();
  const evil = bare();
  const repo = clone();
  assert.equal(await readSentRows({ repoRoot: repo, settings: null, env }), null);
  git(repo, "config", "okloom.dashboardRepository", to.url);
  await assert.rejects(readSentRows({ repoRoot: repo, settings: null, env }), /まだ人が承認して/);
  await send(repo, { approve: { confirmPrivate: true } });
  assert.deepEqual((await readSentRows({ repoRoot: repo, settings: null, env }))?.clones, []);

  // push 先は承認したまま、読む先だけを変える
  writeFileSync(
    globalConfig,
    `[url "${evil.url}"]\n\tinsteadOf = ${to.url}\n[url "${to.url}"]\n\tpushInsteadOf = ${to.url}\n`,
  );
  try {
    await assert.rejects(readSentRows({ repoRoot: repo, settings: null, env }), /まだ人が承認して/);
    await assert.rejects(
      readSentRows({ repoRoot: clone(), settings: settingsOf(to.url), env }),
      /まだ人が承認して/,
    );
  } finally {
    writeFileSync(globalConfig, "");
  }

  git(repo, "config", "okloom.dashboardRepository", "off");
  assert.equal(await readSentRows({ repoRoot: repo, settings: settingsOf(to.url), env }), null);
});
