import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type BaselineFile,
  baselineCommand,
  type Case,
  type CaseOutput,
  type CliTarget,
  detectTarget,
  diffOutputs,
  diffText,
  discoverCases,
  expandCases,
  FORM_VALUE,
  freePort,
  helpChoices,
  helpOutputOption,
  NOT_FOUND_PATH,
  normalizeText,
  OUTPUT_FILE_NAME,
  parseBaselineFile,
  postForms,
  quoteArg,
  readmeSnippets,
  recordCases,
  rerecordCases,
  runCliCase,
  SERVER_START_ATTEMPTS,
  splitWords,
  startServer,
  verifyBaseline,
  type WebTarget,
} from "./baseline.ts";
import { detectStacks, repoViewOf } from "./stack-detect.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const workDir = mkdtempSync(join(tmpdir(), "okloom-baseline-test-"));
after(() => rmSync(workDir, { recursive: true, force: true }));

const node = quoteArg(process.execPath);
const quiet = { progress: () => {} };

function fixture(name: string, files: Record<string, string>): string {
  const dir = join(workDir, name);
  for (const [path, text] of Object.entries(files)) {
    const abs = join(dir, path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  return dir;
}

describe("正規化", () => {
  const context = { projectAbs: join(workDir, "p"), port: 41234, rules: [] };

  test("改行コード・行末の空白・末尾の空行をそろえる", () => {
    assert.equal(normalizeText("a  \r\nb\t\r\n\r\n\r\n", context), "a\nb\n");
  });

  test("日時・時刻・UUID・長い 16 進・ポート・動かした場所を置き換え、日付だけは残す", () => {
    const text = [
      "at 2026-12-11T09:30:00.123Z and 2026-12-11 09:30",
      "took 12:34:56.7",
      "id 123e4567-e89b-12d3-a456-426614174000",
      `hash ${"ab12".repeat(10)}`,
      "url http://localhost:41234/x",
      `file ${join(workDir, "p", "out.txt")} and ${join(workDir, "p").replaceAll("\\", "/")}/y`,
      "day 2026-12-11",
    ].join("\n");
    assert.equal(
      normalizeText(text, context),
      [
        "at <datetime> and <datetime>",
        "took <time>",
        "id <uuid>",
        "hash <hex>",
        "url http://localhost:<port>/x",
        `file <project>${process.platform === "win32" ? "\\" : "/"}out.txt and <project>/y`,
        "day 2026-12-11",
      ].join("\n"),
    );
  });

  test("利用者の規則を最後にかける", () => {
    assert.equal(
      normalizeText("seed=42 seed=7\n", {
        ...context,
        rules: [{ pattern: "seed=\\d+", replacement: "seed=<n>" }],
      }),
      "seed=<n> seed=<n>\n",
    );
  });

  test("リンク越しに渡したプロジェクトの、実体のパスも置き換える（macOS の /var → /private/var と同じ形）", () => {
    const real = fixture("real-project", { "keep.txt": "" });
    const link = join(workDir, "linked-project");
    // Windows は管理者の権限なしで作れるジャンクションにする。ほかの OS では種類の指定は使われない
    symlinkSync(real, link, "junction");
    const realAbs = realpathSync.native(real);
    assert.equal(
      normalizeText(`in ${realAbs}\n`, { projectAbs: link, port: null, rules: [] }),
      "in <project>\n",
    );
  });
});

describe("入力の読み取り", () => {
  test("README のシェルのブロックとインラインのコードを拾う", () => {
    const text = [
      "# x",
      "`GET /api` を見る",
      "```sh",
      "$ uv run tool a.csv  # 例",
      "```",
      "```text",
      "uv run tool ignored",
      "```",
    ].join("\n");
    assert.deepEqual(readmeSnippets(text), [
      { text: "GET /api", line: 2 },
      { text: "uv run tool a.csv", line: 4 },
    ]);
  });

  test("引用符を解いて単語に分け、パイプや変数があれば読まない", () => {
    assert.deepEqual(splitWords(`tool "a b" 'c' d`), ["tool", "a b", "c", "d"]);
    assert.deepEqual(splitWords(`tool ""`), ["tool", ""]);
    assert.equal(splitWords("tool a | head"), null);
    assert.equal(splitWords("tool $HOME"), null);
  });

  test("argparse の --help から選択肢と出力ファイルのオプションを読む（3.13 の前と後の書き方）", () => {
    const newer =
      "options:\n  -a, --agg {sum,count,mean}\n  -f, --format {csv,json}\n  -o, --output OUTPUT\n";
    const older = "options:\n  -a {sum,count}, --agg {sum,count}\n  --out FILE  書き出す\n";
    assert.deepEqual(helpChoices(newer), [
      { long: "--agg", short: "-a", choices: ["sum", "count", "mean"] },
      { long: "--format", short: "-f", choices: ["csv", "json"] },
    ]);
    assert.deepEqual(helpOutputOption(newer), { long: "--output", short: "-o" });
    assert.deepEqual(helpChoices(older), [
      { long: "--agg", short: "-a", choices: ["sum", "count"] },
    ]);
    assert.deepEqual(helpOutputOption(older), { long: "--out", short: null });
  });

  test("HTML の POST のフォームを読み、空の入力に既定の値を入れる", () => {
    const html = `<form method="post" action="/tasks"><input name="title" value=""><button>追加</button></form>
<form method="get" action="/search"><input name="q"></form>
<form method='POST' action='/tasks/1/toggle'><input type="hidden" name="x" value="a&amp;b"><input type="checkbox" name="c"></form>`;
    assert.deepEqual(postForms(html, "/"), [
      { action: "/tasks", fields: [["title", FORM_VALUE]] },
      { action: "/tasks/1/toggle", fields: [["x", "a&b"]] },
    ]);
  });
});

describe("サンプルアプリの記録の対象と入力", () => {
  const projectOf = (name: string) => {
    const view = repoViewOf(join(repoRoot, "examples", name));
    const project = detectStacks(view).projects[0];
    assert.ok(project !== undefined);
    return { view, project };
  };

  test("cli-py は uv run csvsum の CLI で、README の例・--help・引数なしを選ぶ", () => {
    const { view, project } = projectOf("cli-py");
    const detected = detectTarget(view, project);
    assert.ok(detected.ok);
    assert.equal(detected.value.target.kind, "cli");
    assert.equal((detected.value.target as CliTarget).command, "uv run csvsum");
    const cases = discoverCases(view, ".", detected.value);
    assert.deepEqual(
      cases.map((c) => [c.id, c.source, c.input.kind === "cli" ? c.input.args : null]),
      [
        ["readme-1", "readme", ["data/sales.csv", "--group-by", "region", "--value", "amount"]],
        ["help", "generic", ["--help"]],
        ["no-args", "generic", []],
      ],
    );
    assert.match(cases[0]?.evidence[0]?.detail ?? "", /uv run csvsum data\/sales\.csv/);
    assert.ok(cases.every((c) => c.reason !== ""));
  });

  test("web-ts は npm start の Web で、トップ・README と E2E の経路・ない経路を選ぶ", () => {
    const { view, project } = projectOf("web-ts");
    const detected = detectTarget(view, project);
    assert.ok(detected.ok);
    const target = detected.value.target as WebTarget;
    assert.equal(target.kind, "web");
    assert.equal(target.start, "npm start");
    assert.equal(target.portEnv, "PORT");
    assert.ok(target.evidence.some((e) => e.detail.includes("webServer")));
    const cases = discoverCases(view, ".", detected.value);
    assert.deepEqual(
      cases.map((c) => [c.id, c.source, c.input.kind === "web" ? c.input.requests[0]?.path : null]),
      [
        ["get-root", "generic", "/"],
        ["get-api-tasks", "readme", "/api/tasks"],
        ["not-found", "generic", NOT_FOUND_PATH],
      ],
    );
    assert.ok(cases[0]?.evidence.some((e) => e.file === "e2e/tasks.spec.ts"));
    assert.ok(cases[1]?.evidence.some((e) => e.file === "e2e/tasks.spec.ts"));
  });

  test("desktop-ts はデスクトップアプリなので、記録の対象にしない（M7 #234）", () => {
    const { view, project } = projectOf("desktop-ts");
    assert.deepEqual(detectTarget(view, project), {
      ok: false,
      reason:
        "デスクトップアプリ（electron）は、現在の動作の記録の対象にしません（画面の記録の差分は扱いません）",
    });
  });

  test("デスクトップの印があれば、CLI の入口があっても対象にしない（起動すると画面が開く）", () => {
    const files: Record<string, string> = {
      "pyproject.toml":
        '[project]\nname = "x"\ndependencies = ["PySide6"]\n[project.scripts]\nx = "x:main"\n',
    };
    const view = { files: Object.keys(files), read: (f: string) => files[f] ?? null };
    const project = detectStacks(view).projects[0];
    assert.ok(project !== undefined);
    const detected = detectTarget(view, project);
    assert.equal(detected.ok, false);
    assert.match(detected.ok ? "" : detected.reason, /デスクトップアプリ（qt）/);
  });

  test("スマホのアプリは、scripts.start があっても記録の対象にしない（M7 #235）", () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({
        scripts: { start: "react-native start" },
        dependencies: { "react-native": "0.80.0" },
      }),
    };
    const view = { files: Object.keys(files), read: (f: string) => files[f] ?? null };
    const project = detectStacks(view).projects[0];
    assert.ok(project !== undefined);
    const detected = detectTarget(view, project);
    assert.equal(detected.ok, false);
    assert.match(detected.ok ? "" : detected.reason, /スマホのアプリ（react-native）/);
  });

  test("入口もサーバーもなければ、理由を返す", () => {
    const view = { files: ["package.json"], read: () => '{"name":"x"}' };
    const project = detectStacks(view).projects[0];
    assert.ok(project !== undefined);
    const detected = detectTarget(view, project);
    assert.equal(detected.ok, false);
  });
});

describe("記録のときに足す入力", () => {
  const readme: Case = {
    id: "readme-1",
    source: "readme",
    reason: "例",
    evidence: [{ file: "README.md", detail: "1 行目" }],
    input: { kind: "cli", args: ["in.csv", "--agg", "sum"] },
    expected: null,
  };
  const help: Case = {
    ...readme,
    id: "help",
    source: "generic",
    input: { kind: "cli", args: ["--help"] },
  };

  test("CLI は --help の選択肢ごとと、出力ファイルで README の例を変える", () => {
    const outputs = new Map<string, CaseOutput>([
      [
        "help",
        {
          kind: "cli",
          exitCode: 0,
          timedOut: false,
          stdout: "  -a, --agg {sum,count}\n  -o, --output OUTPUT\n",
          stderr: "",
          files: {},
        },
      ],
    ]);
    const added = expandCases([readme, help], outputs);
    assert.deepEqual(
      added.map((c) => [c.id, c.input.kind === "cli" ? c.input.args : null]),
      [
        ["agg-count", ["in.csv", "--agg", "count"]],
        ["output-file", ["in.csv", "--agg", "sum", "--output", OUTPUT_FILE_NAME]],
      ],
    );
    assert.match(added[0]?.reason ?? "", /--help の選択肢/);
  });

  test("Web は画面の POST のフォームを送り、送った後の画面を開く", () => {
    const root: Case = {
      id: "get-root",
      source: "generic",
      reason: "トップ",
      evidence: [],
      input: { kind: "web", requests: [{ method: "GET", path: "/" }] },
      expected: null,
    };
    const outputs = new Map<string, CaseOutput>([
      [
        "get-root",
        {
          kind: "web",
          responses: [
            {
              status: 200,
              contentType: "text/html; charset=utf-8",
              location: null,
              body: { text: '<form method="post" action="/tasks"><input name="title"></form>' },
              error: null,
            },
          ],
        },
      ],
    ]);
    const [form] = expandCases([root], outputs);
    assert.deepEqual(form?.input, {
      kind: "web",
      requests: [
        {
          method: "POST",
          path: "/tasks",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: `title=${FORM_VALUE}`,
        },
        { method: "GET", path: "/" },
      ],
    });
  });
});

const CLI_SCRIPT = `import { writeFileSync, mkdirSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--help") {
  console.log("usage: tool [-m {upper,lower}] [-o OUTPUT] text\\n\\noptions:\\n  -m, --mode {upper,lower}\\n  -o, --output OUTPUT");
  process.exit(0);
}
if (args.length === 0) { console.error("tool: text が要る"); process.exit(2); }
if (args[0] === "random") { console.log(Math.random()); process.exit(0); }
const mode = args.includes("--mode") ? args[args.indexOf("--mode") + 1] : "upper";
const text = mode === "upper" ? args[0].toUpperCase() : args[0].toLowerCase();
console.log(\`\${text}  \\r\\ngenerated at \${new Date().toISOString()} in \${process.cwd()}\`);
if (args.includes("--output")) {
  const out = args[args.indexOf("--output") + 1];
  mkdirSync("out", { recursive: true });
  writeFileSync("out/" + out, text + "\\n");
}
`;

describe("CLI を動かして記録し、照らし合わせる", () => {
  const dir = fixture("cli", { "cli.mjs": CLI_SCRIPT, "keep.txt": "keep\n" });
  const target: CliTarget = { kind: "cli", command: `${node} cli.mjs`, evidence: [] };

  test("終了コード・正規化した出力・作ったファイルを記録し、作ったファイルは消す", async () => {
    const output = await runCliCase(
      target,
      { kind: "cli", args: ["Hello", "--output", "r.txt"] },
      dir,
      30_000,
      [],
    );
    assert.deepEqual(output, {
      kind: "cli",
      exitCode: 0,
      timedOut: false,
      stdout: "HELLO\ngenerated at <datetime> in <project>\n",
      stderr: "",
      files: { "out/r.txt": { text: "HELLO\n" } },
    });
    assert.deepEqual(readdirSync(dir).sort(), ["cli.mjs", "keep.txt"]);
  });

  test("結果が回ごとに変わる入力は外し、ほかは記録する。動作を変えると違いを示す", async () => {
    const initial: Case[] = [
      {
        id: "readme-1",
        source: "readme",
        reason: "例",
        evidence: [],
        input: { kind: "cli", args: ["Hello"] },
        expected: null,
      },
      {
        id: "help",
        source: "generic",
        reason: "使い方",
        evidence: [],
        input: { kind: "cli", args: ["--help"] },
        expected: null,
      },
      {
        id: "no-args",
        source: "generic",
        reason: "引数なし",
        evidence: [],
        input: { kind: "cli", args: [] },
        expected: null,
      },
      {
        id: "random",
        source: "manual",
        reason: "乱数",
        evidence: [],
        input: { kind: "cli", args: ["random"] },
        expected: null,
      },
    ];
    const recorded = await recordCases(target, initial, dir, {
      runs: 2,
      timeoutMs: 30_000,
      rules: [],
      ...quiet,
    });
    assert.ok(recorded.ok, recorded.ok ? "" : recorded.reason);
    assert.deepEqual(
      recorded.value.cases.map((c) => c.id),
      ["readme-1", "help", "no-args", "mode-upper", "mode-lower", "output-file"],
    );
    assert.deepEqual(
      recorded.value.excluded.map((e) => e.case.id),
      ["random"],
    );
    assert.match(recorded.value.excluded[0]?.reason ?? "", /2 通り/);
    const noArgs = recorded.value.cases.find((c) => c.id === "no-args")?.expected;
    assert.equal(noArgs?.kind === "cli" ? noArgs.exitCode : null, 2);

    const file: BaselineFile = {
      version: 1,
      recordedAt: "2026-12-11T00:00:00.000Z",
      commit: "0".repeat(40),
      runs: 2,
      timeoutSeconds: 30,
      target,
      normalize: [],
      cases: recorded.value.cases,
      excluded: recorded.value.excluded,
    };
    assert.deepEqual(parseBaselineFile(JSON.parse(JSON.stringify(file))), {
      ok: true,
      value: file,
    });

    const same = await verifyBaseline(file, dir);
    assert.ok(same.ok);
    assert.deepEqual(
      same.value.filter((v) => !v.ok),
      [],
    );

    // --project がリンクでも、作られたファイルを片付けて終わる
    assert.ok(file.cases.some((c) => c.id === "output-file"));
    mkdirSync(join(dir, ".okloom"), { recursive: true });
    writeFileSync(join(dir, ".okloom", "baseline.json"), JSON.stringify(file));
    symlinkSync(dir, `${dir}-link`, "junction");
    const before = readdirSync(dir);
    const shown: string[] = [];
    const say = (text: string): void => void shown.push(text);
    const output = { stdout: say, stderr: say };
    assert.equal(
      await baselineCommand(["--project", `${dir}-link`], output, process.env),
      0,
      shown.join(""),
    );
    assert.deepEqual(readdirSync(dir), before);

    writeFileSync(join(dir, "cli.mjs"), CLI_SCRIPT.replace("toLowerCase()", "toLowerCase() + '!'"));
    const changed = await verifyBaseline(file, dir);
    assert.ok(changed.ok);
    const failed = changed.value.filter((v) => !v.ok);
    assert.deepEqual(
      failed.map((v) => v.id),
      ["mode-lower"],
    );
    assert.match(
      failed[0]?.diffs.join("\n") ?? "",
      /標準出力: 1 行目から違う\n {2}- hello\n {2}\+ hello!/,
    );
    assert.deepEqual([...new Set(changed.value.map((v) => v.status))].sort(), ["changed", "same"]);

    // 違った入力だけを記録し直す。ほかの入力・設定はそのまま（M3 #103）
    const rerecorded = await rerecordCases(file, ["mode-lower"], dir, {
      env: process.env,
      commit: "1".repeat(40),
      now: new Date("2026-12-12T00:00:00.000Z"),
    });
    assert.ok(rerecorded.ok, rerecorded.ok ? "" : rerecorded.reason);
    assert.equal(rerecorded.value.commit, "1".repeat(40));
    assert.equal(rerecorded.value.recordedAt, "2026-12-12T00:00:00.000Z");
    assert.deepEqual(
      rerecorded.value.cases.filter((c) => c.id !== "mode-lower"),
      file.cases.filter((c) => c.id !== "mode-lower"),
    );
    assert.notDeepEqual(
      rerecorded.value.cases.find((c) => c.id === "mode-lower"),
      file.cases.find((c) => c.id === "mode-lower"),
    );
    const again = await verifyBaseline(rerecorded.value, dir);
    assert.ok(again.ok && again.value.every((v) => v.status === "same"));

    // 記録にない入力・まだ記録していない入力・回によって結果が違う入力は、記録し直さない
    const unknown = await rerecordCases(file, ["nope"], dir, { commit: "x", env: process.env });
    assert.ok(!unknown.ok && /nope: 記録にない入力/.test(unknown.reason));
    const blank = { ...file, cases: [{ ...(file.cases[0] as Case), expected: null }] };
    const unrecorded = await rerecordCases(blank, [file.cases[0]?.id ?? ""], dir, {
      commit: "x",
      env: process.env,
    });
    assert.ok(!unrecorded.ok && /まだ記録していない/.test(unrecorded.reason));
    const random = recorded.value.excluded[0]?.case;
    assert.ok(random !== undefined);
    const withRandom = {
      ...file,
      cases: [...file.cases, { ...random, expected: file.cases[0]?.expected ?? null }],
    };
    const unstable = await rerecordCases(withRandom, ["random"], dir, {
      commit: "x",
      env: process.env,
    });
    assert.ok(!unstable.ok && /random: 2 回動かして結果が 2 通り/.test(unstable.reason));
    const notRecorded = await verifyBaseline(blank, dir);
    assert.ok(notRecorded.ok);
    assert.equal(notRecorded.value[0]?.status, "unrecorded");
    writeFileSync(join(dir, "cli.mjs"), CLI_SCRIPT);
  });
});

const SERVER_SCRIPT = `import { createServer } from "node:http";
const items = [];
createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<h1>Items</h1><ul>' + items.map((i) => '<li>' + i + '</li>').join("") + '</ul><form method="post" action="/items"><input name="name"></form>');
    return;
  }
  if (req.method === "GET" && req.url === "/api/items") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items, now: new Date().toISOString() }));
    return;
  }
  if (req.method === "POST" && req.url === "/items") {
    let body = "";
    for await (const chunk of req) body += chunk;
    items.push(new URLSearchParams(body).get("name"));
    res.writeHead(303, { location: "http://localhost:" + process.env.PORT + "/" });
    res.end();
    return;
  }
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("Not Found");
}).listen(Number(process.env.PORT));
`;

describe("Web のサーバーを動かして記録し、照らし合わせる", () => {
  const dir = fixture("web", { "server.mjs": SERVER_SCRIPT });
  const target: WebTarget = {
    kind: "web",
    start: `${node} server.mjs`,
    portEnv: "PORT",
    evidence: [],
  };
  const get = (id: string, path: string): Case => ({
    id,
    source: "generic",
    reason: id,
    evidence: [],
    input: { kind: "web", requests: [{ method: "GET", path }] },
    expected: null,
  });

  test("応答を記録し、フォームの入力を足し、動作を変えると違いを示す", async () => {
    const recorded = await recordCases(
      target,
      [get("get-root", "/"), get("get-api-items", "/api/items"), get("not-found", NOT_FOUND_PATH)],
      dir,
      { runs: 2, timeoutMs: 30_000, rules: [], ...quiet },
    );
    assert.ok(recorded.ok, recorded.ok ? "" : recorded.reason);
    assert.deepEqual(recorded.value.excluded, []);
    const form = recorded.value.cases.find((c) => c.id === "form-items");
    assert.ok(form?.expected?.kind === "web");
    assert.deepEqual(
      form.expected.responses.map((r) => [r.status, r.location]),
      [
        [303, "http://localhost:<port>/"],
        [200, null],
      ],
    );
    const page = form.expected.responses[1]?.body;
    assert.ok(page !== undefined && "text" in page && page.text.includes(`<li>${FORM_VALUE}</li>`));
    const api = recorded.value.cases.find((c) => c.id === "get-api-items")?.expected;
    assert.ok(api?.kind === "web");
    assert.deepEqual(api.responses[0]?.body, { text: '{"items":[],"now":"<datetime>"}' });

    const file: BaselineFile = {
      version: 1,
      recordedAt: "2026-12-11T00:00:00.000Z",
      commit: "0".repeat(40),
      runs: 2,
      timeoutSeconds: 30,
      target,
      normalize: [],
      cases: recorded.value.cases,
      excluded: [],
    };
    const same = await verifyBaseline(file, dir);
    assert.ok(same.ok);
    assert.ok(same.value.every((v) => v.ok));

    writeFileSync(
      join(dir, "server.mjs"),
      SERVER_SCRIPT.replace("<h1>Items</h1>", "<h1>All items</h1>"),
    );
    const changed = await verifyBaseline(file, dir);
    assert.ok(changed.ok);
    assert.deepEqual(
      changed.value.filter((v) => !v.ok).map((v) => v.id),
      ["get-root", "form-items"],
    );
    writeFileSync(join(dir, "server.mjs"), SERVER_SCRIPT);
  });

  test("サーバーが起動しなければ理由を返す", async () => {
    const result = await recordCases(
      { ...target, start: `${node} -e "process.exit(3)"` },
      [get("get-root", "/")],
      dir,
      { runs: 1, timeoutMs: 5_000, rules: [], ...quiet },
    );
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.reason, /応答する前に終わった（終了コード 3）/);
  });

  // ポートを選んでから listen するまでに、ほかのプロセスに取られた場面（#326）。
  // テストが先に listen して塞いだポートを選ばせ、サーバーが EADDRINUSE で終わるようにする
  // 起動を待つ間のリクエストは塞いだ側に届くので、閉じるときにつながりごと切る
  const connections = new Map<NetServer, Set<Socket>>();
  async function occupiedPort(): Promise<{ port: number; blocker: NetServer }> {
    const blocker = createServer();
    const sockets = new Set<Socket>();
    connections.set(blocker, sockets);
    blocker.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolveListen, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, () => resolveListen());
    });
    const address = blocker.address();
    assert.ok(typeof address === "object" && address !== null);
    return { port: address.port, blocker };
  }
  const closeServer = (server: NetServer): Promise<void> =>
    new Promise((resolveClose) => {
      server.close(() => resolveClose());
      for (const socket of connections.get(server) ?? []) socket.destroy();
    });

  test("選んだポートを取られたら、ポートを選び直して起動し直す", async () => {
    const { port: blocked, blocker } = await occupiedPort();
    try {
      const picked: number[] = [];
      const server = await startServer(target, dir, undefined, async () => {
        const port = picked.length === 0 ? blocked : await freePort();
        picked.push(port);
        return port;
      });
      assert.ok(server.ok, server.ok ? "" : server.reason);
      try {
        assert.equal(picked.length, 2);
        assert.equal(server.value.port, picked[1]);
        assert.notEqual(server.value.port, blocked);
      } finally {
        await server.value.stop();
      }
    } finally {
      await closeServer(blocker);
    }
  });

  test("何度選び直してもポートを取られたら、取られたことを理由に止まる", async () => {
    const { port: blocked, blocker } = await occupiedPort();
    try {
      let picks = 0;
      const server = await startServer(target, dir, undefined, async () => {
        picks++;
        return blocked;
      });
      assert.equal(server.ok, false);
      assert.equal(picks, SERVER_START_ATTEMPTS);
      const reason = server.ok ? "" : server.reason;
      assert.match(reason, new RegExp(`PORT=${blocked} で listen できなかった`));
      assert.match(reason, /ほかのプロセスにポートを取られた・EADDRINUSE/);
      assert.match(reason, /EADDRINUSE/);
    } finally {
      await closeServer(blocker);
    }
  });
});

describe("比べ方と記録の形", () => {
  test("最初に違う行の前後を示す", () => {
    assert.equal(diffText("x", "a\nb\n", "a\nb\n"), null);
    assert.equal(diffText("x", "a\nb\nc", "a\nB\nc"), "x: 2 行目から違う\n  - b\n  + B");
  });

  test("CLI の終了コードとファイルの違いを示す", () => {
    const base = {
      kind: "cli" as const,
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "",
      files: {},
    };
    assert.deepEqual(
      diffOutputs(base, { ...base, exitCode: 1, files: { "o.txt": { text: "x" } } }),
      ["終了コード: 0 → 1", "ファイル o.txt: 記録にはないファイルを作った"],
    );
  });

  test("形の誤りを見つける", () => {
    const valid = {
      version: 1,
      recordedAt: "t",
      commit: "c",
      runs: 1,
      timeoutSeconds: 10,
      target: { kind: "cli", command: "tool", evidence: [] },
      normalize: [],
      cases: [
        {
          id: "a",
          source: "manual",
          reason: "r",
          evidence: [],
          input: { kind: "cli", args: [] },
          expected: null,
        },
      ],
      excluded: [],
    };
    assert.equal(parseBaselineFile(valid).ok, true);
    const broken = (patch: object) => {
      const result = parseBaselineFile({ ...valid, ...patch });
      return result.ok ? "" : result.reason;
    };
    assert.match(broken({ version: 2 }), /^version/);
    assert.match(
      broken({ normalize: [{ pattern: "(", replacement: "" }] }),
      /正規表現として読めません/,
    );
    assert.match(broken({ cases: [...valid.cases, ...valid.cases] }), /重なっています/);
    assert.match(
      broken({ cases: [{ ...valid.cases[0], input: { kind: "web", requests: [] } }] }),
      /input\.kind: cli ではありません/,
    );
    assert.match(broken({ cases: [{ ...valid.cases[0], reason: "" }] }), /reason/);
  });
});
