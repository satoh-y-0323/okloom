import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  classify,
  commandsJson,
  discoverCommands,
  discoverProject,
  parseWorkflow,
  platformOfCommand,
  readmeCommands,
  unownedCiCommands,
} from "./command-discovery.ts";
import type { Project, Stack, StackFile, Value } from "./stack.ts";
import { detectStacks, type RepoView, repoViewOf } from "./stack-detect.ts";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

function viewOf(files: Record<string, string>): RepoView {
  return { files: Object.keys(files).sort(), read: (path) => files[path] ?? null };
}

const detected = (value: string): Value => ({ status: "detected", value, evidence: [] });
const unknown: Value = { status: "unknown" };

function stack(ecosystem: "node" | "python", pm: string | null, tools: string[] = []): Stack {
  return {
    ecosystem,
    runtime: null,
    language: {
      name: ecosystem === "node" ? "typescript" : "python",
      version: unknown,
      evidence: [],
    },
    packageManager: { name: pm === null ? unknown : detected(pm), version: unknown },
    frameworks: [],
    tools: tools.map((name) => ({ name, version: unknown, evidence: [] })),
  };
}

function project(path: string, stacks: Stack[]): Project {
  return {
    path,
    stacks,
    databases: [],
    cloud: [],
    desktop: [],
    mobile: [],
    workspaces: [],
    unsupported: [],
  };
}

test("classify：コマンドの文と名前から受け持つものを決める", () => {
  const cases: [string, string | null, ReturnType<typeof classify>][] = [
    ["npm ci", null, ["install"]],
    ["uv sync --locked", null, ["install"]],
    ["yarn", null, ["install"]],
    ["yarn test", null, ["test"]],
    ["playwright install chromium", "e2e:install", ["setup"]],
    ["npm run e2e:install", null, ["setup"]],
    ["playwright test --project=e2e", "e2e", ["e2e"]],
    ["uv run pytest tests/e2e", null, ["e2e"]],
    ["tsc -p tsconfig.json", "typecheck", ["type"]],
    ["biome check .", "lint", ["lint", "format"]],
    ["biome check --write .", "format", "rewrites"],
    ["uv run ruff format", null, "rewrites"],
    ["uv run ruff format --check", null, ["format"]],
    ["eslint . --fix", null, "rewrites"],
    ["prettier --check .", null, ["format"]],
    ["uv run mypy", null, ["type"]],
    ['node --test "src/**/*.test.ts"', "test", ["test"]],
    ["node scripts/all.cjs", "check", ["check"]],
    ["node src/server.ts", "start", []],
    ["uv python install 3.14.11", null, []],
  ];
  for (const [text, name, expected] of cases) {
    assert.deepEqual(classify(text, name), expected, `${text}（${name}）`);
  }
});

test("parseWorkflow：working-directory の効く順と、ブロックの run・続きの行・式を含む行", () => {
  const text = `name: CI
on: push
defaults:
  run:
    working-directory: app
jobs:
  first:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v1
      - run: npm ci
      - name: build
        run: |
          npm run build \\
            --if-present
          # コメント
          echo \${{ github.sha }}
          npm test
  second:
    defaults:
      run:
        working-directory: ./services/api/
    steps:
      - run: "uv sync --locked"
      - working-directory: .
        run: make check # 末尾のコメント
      - name: lint
        run: uv run ruff check
`;
  assert.deepEqual(
    parseWorkflow("ci.yml", text).map((c) => [c.dir, c.command, c.detail]),
    [
      ["app", "npm ci", "jobs.first の run（行 11）"],
      ["app", "npm run build --if-present", "jobs.first の run（行 14）"],
      ["app", "npm test", "jobs.first の run（行 18）"],
      ["services/api", "uv sync --locked", "jobs.second の run（行 24）"],
      [".", "make check", "jobs.second の run（行 26）"],
      ["services/api", "uv run ruff check", "jobs.second の run（行 28）"],
    ],
  );
});

test("parseWorkflow：落ちたとき・止めたときだけ動くステップは拾わない（M7 #235）", () => {
  const text = `jobs:
  e2e:
    if: github.event_name == 'push'
    steps:
      - run: npm run e2e
      - name: show logs
        if: failure()
        run: tail -n 40 e2e-results/server.log
      - if: \${{ cancelled() || failure() }}
        run: cat e2e-results/state.json
      - if: always()
        run: npm run report
      - run: npm test
`;
  assert.deepEqual(
    parseWorkflow("ci.yml", text).map((c) => c.command),
    ["npm run e2e", "npm run report", "npm test"],
  );
});

test("readmeCommands：シェルのコードブロックとインラインのコードから、知っている道具のものだけを拾う", () => {
  const text = [
    "# app",
    "```sh",
    "$ npm ci",
    "npm start          # http://localhost:3000",
    "echo hello",
    "```",
    "```json",
    '{"npm": "run"}',
    "```",
    "| lint | `uv run ruff check` |",
    "見出しは `README.md` に書く。`make test` も使える",
  ].join("\n");
  assert.deepEqual(readmeCommands(text), [
    { command: "npm ci", line: 3 },
    { command: "npm start", line: 4 },
    { command: "uv run ruff check", line: 10 },
    { command: "make test", line: 11 },
  ]);
});

test("package.json の scripts：集約に呼ばれる script は集約に任せ、書き換えるものは外す", () => {
  const view = viewOf({
    "package.json": JSON.stringify({
      scripts: {
        check: "npm run typecheck && npm run lint && npm test",
        typecheck: "tsc --noEmit",
        lint: "eslint .",
        test: "vitest run",
        "test:e2e": "playwright test",
        format: "prettier --write .",
        pretest: "node prep.js",
        start: "node server.js",
      },
    }),
    "pnpm-lock.yaml": "",
  });
  const result = discoverProject(view, project(".", [stack("node", "pnpm")]), []);
  assert.deepEqual(
    result.candidates.map((c) => [c.stage, c.command, c.categories]),
    [
      ["setup", "pnpm install --frozen-lockfile", ["install"]],
      ["check", "pnpm run check", ["type", "lint", "test"]],
      ["e2e", "pnpm run test:e2e", ["e2e"]],
    ],
  );
  assert.deepEqual(
    result.excluded.map((e) => e.command),
    ["pnpm run format"],
  );
});

test("ビルドを呼んでから自分でも動かす script は、残りの部分でも見分ける。アプリを起動する script は候補にしない（M7 #234）", () => {
  const view = viewOf({
    "package.json": JSON.stringify({
      scripts: {
        build: "tsc -p tsconfig.build.json",
        start: "npm run build && electron .",
        "dev:watch": "npm run build && electron . --watch",
        check: "npm run typecheck && npm test",
        typecheck: "tsc -p tsconfig.json",
        test: 'node --test "src/**/*.test.ts"',
        e2e: "npm run build && playwright test",
      },
    }),
    "package-lock.json": "",
  });
  const result = discoverProject(view, project(".", [stack("node", "npm")]), []);
  assert.deepEqual(
    result.candidates.map((c) => [c.stage, c.command, c.categories]),
    [
      ["setup", "npm ci", ["install"]],
      ["check", "npm run check", ["type", "test"]],
      ["e2e", "npm run e2e", ["e2e", "type"]],
    ],
  );
});

test("本番に触れる script（呼ぶ script が触れるものも）は候補にしない。エミュレーターの E2E は E2E にする（M7 #233）", () => {
  const view = viewOf({
    "package.json": JSON.stringify({
      scripts: {
        test: "vitest run",
        "test:emu": "firebase emulators:exec --only firestore 'vitest run e2e'",
        deploy: "npm run test && wrangler deploy",
        release: "npm run deploy",
        "check:prod": "aws s3 ls s3://prod && vitest run",
      },
    }),
    "package-lock.json": "",
  });
  const result = discoverProject(view, project(".", [stack("node", "npm")]), []);
  assert.deepEqual(
    result.candidates.map((c) => [c.stage, c.command]),
    [
      ["setup", "npm ci"],
      ["check", "npm run test"],
      ["e2e", "npm run test:emu"],
    ],
  );
  assert.deepEqual(classify("npx wrangler deploy", "deploy"), []);
});

test("配置と公開の道具を呼ぶターゲットは、当たったコマンドと代わりの案を理由に書いて候補から外す（#418）", () => {
  const view = viewOf({
    Makefile: [
      "test:",
      "\thelm template app chart",
      "check: push",
      "\tkubectl get pods",
      "push:",
      "\tdocker push example.invalid/app:1",
      "e2e:",
      "\tkubectl apply -f k8s/",
    ].join("\n"),
  });
  const result = discoverProject(view, project(".", [stack("node", "npm")]), []);
  assert.deepEqual(
    result.candidates.map((c) => c.command),
    ["npm install", "make test"],
  );
  const reasons = new Map(result.excluded.map((e) => [e.command, e.reason]));
  assert.match(reasons.get("make e2e") ?? "", /本番に触れる.*kubectl apply: .*使い方ガイド/);
  assert.match(reasons.get("make check") ?? "", /docker push: /);
  assert.deepEqual(classify("npm publish", "test"), []);
  assert.deepEqual(classify("npm publish --dry-run && node --test", "test"), ["test"]);
});

test("性能のテストは、E2E の置き場所にあっても setup・check・e2e の候補にしない（#306）", () => {
  assert.deepEqual(classify("node e2e/notes.perf.ts", "perf"), []);
  assert.deepEqual(classify("node e2e/notes.perf.ts"), []);
  assert.deepEqual(classify("node bench.mjs", "bench:api"), []);
  assert.deepEqual(classify("uv run python e2e/report.perf.py"), []);
  assert.deepEqual(classify("uv run pytest --benchmark-only"), []);
  assert.deepEqual(classify("node e2e/run.mjs", "e2e"), ["e2e"]);
  assert.deepEqual(classify("node --test", "test"), ["test"]);
});

test("Makefile：前提とレシピから集約を見分け、場所の優先で CI と README の同じ種類を使わない", () => {
  const view = viewOf({
    "pyproject.toml": "",
    Makefile: [
      ".PHONY: check lint test",
      "check: lint test",
      "lint:",
      "\truff check .",
      "test:",
      "\t@pytest -q",
      "fmt:",
      "\truff format .",
      "e2e:",
      "\tpytest tests/e2e --junitxml=out/junit.xml",
    ].join("\n"),
    "README.md": "`pip install -r requirements.txt` と `pytest -x`",
  });
  const result = discoverProject(view, project(".", [stack("python", "pip", ["pytest"])]), [
    { command: "pytest", dir: ".", file: "ci.yml", detail: "jobs.a の run（行 1）" },
  ]);
  assert.deepEqual(
    result.candidates.map((c) => [c.stage, c.command]),
    [
      ["check", "make check"],
      ["e2e", "make e2e"],
    ],
  );
  assert.deepEqual(
    result.excluded.map((e) => [e.command, e.reason.split(/[、，（]/)[0]]),
    [
      ["make fmt", "ファイルを書き換えるので"],
      ["pip install -r requirements.txt", "プロジェクトの外"],
      ["pytest", "同じ種類"],
      ["pytest -x", "同じ種類"],
    ],
  );
  assert.match(result.notes.join("\n"), /pip で、Okloom が依存のインストールのコマンドを知らない/);
});

test("スタックだけのとき：Python の道具の既定のコマンドと、E2E のディレクトリの分け方", () => {
  const view = viewOf({
    "pyproject.toml": "",
    "poetry.lock": "",
    "tests/unit/test_a.py": "",
    "tests/e2e/test_b.py": "",
  });
  const result = discoverProject(
    view,
    project(".", [stack("python", "poetry", ["ruff", "mypy", "pytest"])]),
    [],
  );
  assert.deepEqual(
    result.candidates.map((c) => [c.stage, c.command, c.note]),
    [
      ["setup", "poetry install", null],
      ["check", "poetry run ruff check", null],
      ["check", "poetry run ruff format --check", null],
      ["check", "poetry run mypy .", null],
      ["check", "poetry run pytest --ignore=tests/e2e", null],
      [
        "e2e",
        "poetry run pytest tests/e2e --junitxml=e2e-results/junit.xml",
        "E2E の証拠を残すため、--junitxml=e2e-results/junit.xml を足した",
      ],
    ],
  );
  const unknownPm = discoverProject(view, project(".", [stack("python", null)]), []);
  assert.deepEqual(unknownPm.candidates, []);
  assert.match(unknownPm.notes.join(""), /パッケージマネージャが決まっていない/);
});

test("このリポジトリ：examples の 3 つの候補が、手で書いた設定の setup・check・e2e と同じになる", () => {
  const view = repoViewOf(repoRoot);
  const stackFile: StackFile = {
    version: 1,
    detectedAt: "2026-12-11T00:00:00.000Z",
    confirmedAt: "2026-12-11T00:00:00.000Z",
    projects: detectStacks(view).projects,
    warnings: [],
  };
  const found = discoverCommands(view, stackFile);
  const commandsOf = (path: string) => {
    const entry = found.find((p) => p.path === path);
    assert.ok(entry, path);
    const of = (stage: string) =>
      entry.candidates.filter((c) => c.stage === stage).map((c) => c.command);
    return { setup: of("setup"), check: of("check"), e2e: of("e2e") };
  };
  assert.deepEqual(commandsOf("examples/web-ts"), {
    setup: ["npm ci", "npm run e2e:install"],
    check: ["npm run check"],
    e2e: ["npm run e2e", "npm run screenshot"],
  });
  assert.deepEqual(commandsOf("examples/api-ts"), {
    setup: ["npm ci"],
    check: ["npm run check"],
    e2e: ["npm run e2e"],
  });
  // デスクトップのサンプル（M7 #234）。ビルドは e2e の中で動かす
  assert.deepEqual(commandsOf("examples/desktop-ts"), {
    setup: ["npm ci", "npm run e2e:install"],
    check: ["npm run check"],
    e2e: ["npm run e2e"],
  });
  // スマホのサンプル（M7 #235）。E2E は OS ごとのコマンド。CI の matrix の式のコマンドは使わず README から拾う
  assert.deepEqual(commandsOf("examples/mobile-flutter"), {
    setup: ["flutter pub get --enforce-lockfile"],
    check: [
      "flutter analyze",
      "dart format --output=none --set-exit-if-changed lib test e2e",
      "flutter test",
    ],
    e2e: ["dart run e2e/run.dart android", "dart run e2e/run.dart ios"],
  });
  assert.deepEqual(commandsOf("examples/cli-py"), {
    setup: ["uv sync --locked"],
    check: [
      "uv run ruff check",
      "uv run ruff format --check",
      "uv run mypy",
      "uv run pytest tests/unit",
    ],
    e2e: ["uv run pytest tests/e2e --junitxml=e2e-results/junit.xml"],
  });
  assert.deepEqual(commandsOf("examples/cloud-py"), {
    setup: ["uv sync --locked"],
    check: [
      "uv run ruff check",
      "uv run ruff format --check",
      "uv run mypy",
      "uv run pytest tests/unit",
    ],
    e2e: ["uv run pytest tests/e2e --junitxml=e2e-results/junit.xml"],
  });
  assert.deepEqual(commandsOf("."), {
    setup: ["npm ci"],
    check: ["npm run check"],
    e2e: ["npm run e2e"],
  });
  const webTs = found.find((p) => p.path === "examples/web-ts");
  assert.deepEqual(
    webTs?.excluded.map((e) => e.command),
    ["npm run format", "npx playwright install --with-deps chromium"],
  );
});

test("README だけのとき：依存のインストールは 1 つにし、E2E まで動かす check は外す", () => {
  const view = viewOf({
    "pyproject.toml": "",
    "uv.lock": "",
    "tests/e2e/test_cli.py": "",
    "README.md": [
      "```sh",
      "uv sync --locked",
      "uv run pytest tests/unit",
      "uv run pytest tests/e2e",
      "uv run pytest",
      "```",
      "`uv sync` で入る",
    ].join("\n"),
  });
  const result = discoverProject(view, project(".", [stack("python", "uv", ["pytest"])]), []);
  assert.deepEqual(
    result.candidates.map((c) => [c.stage, c.command]),
    [
      ["setup", "uv sync --locked"],
      ["check", "uv run pytest tests/unit"],
      ["e2e", "uv run pytest tests/e2e --junitxml=e2e-results/junit.xml"],
    ],
  );
  assert.deepEqual(
    result.excluded.map((e) => [e.command, e.reason]),
    [
      ["uv sync", "依存のインストールは 1 つにする（uv sync --locked を使う）"],
      [
        "uv run pytest",
        "E2E（uv run pytest tests/e2e --junitxml=e2e-results/junit.xml）まで動かすので、check に入れない",
      ],
      [
        "uv run pytest --ignore=tests/e2e",
        "同じ種類（test）のコマンドを優先の高い場所（readme）で見つけたので使わない",
      ],
    ],
  );
});

test("スマホの道具のコマンドを見分ける（M7 #235）", () => {
  assert.deepEqual(classify("flutter pub get"), ["install"]);
  assert.deepEqual(classify("flutter analyze"), ["lint"]);
  assert.deepEqual(classify("flutter test"), ["test"]);
  assert.deepEqual(classify("flutter test integration_test"), ["e2e"]);
  assert.deepEqual(classify("maestro test .maestro --format junit"), ["e2e"]);
  assert.deepEqual(classify("npx detox test -c android.emu.debug"), ["e2e"]);
  assert.deepEqual(classify("dart format --output=none --set-exit-if-changed ."), ["format"]);
  assert.equal(classify("dart format ."), "rewrites");
  // ストアへの提出は候補にしない
  assert.deepEqual(classify("bundle exec fastlane deliver"), []);
  // 整形と lint に渡したパスの e2e は E2E のしるしにしない
  assert.deepEqual(classify("dart format --output=none --set-exit-if-changed lib test e2e"), [
    "format",
  ]);
  assert.deepEqual(classify("npx biome check src e2e"), ["lint", "format"]);
  assert.deepEqual(classify("dart run e2e/run.dart android"), ["e2e"]);
  assert.deepEqual(classify("biome check . && node --test"), ["lint", "format", "test"]);
  // サーバーのスクリプトを起動して動き続けるコマンドは候補にしない
  assert.deepEqual(classify("dart run e2e/sync_server.dart"), []);
  assert.deepEqual(classify("node e2e/serve.mjs"), []);
});

test("デスクトップの配布物の公開は候補にせず、手元に作るだけのコマンドは見分ける（#309）", () => {
  assert.deepEqual(classify("npx electron-builder --publish always"), []);
  assert.deepEqual(classify("npm run build && electron-forge publish"), []);
  assert.deepEqual(classify("gh release upload v1 dist/app.dmg"), []);
  assert.deepEqual(classify("snapcraft upload app.snap"), []);
});

test("スマホのプロジェクトの E2E は、コマンドの語の android・ios で OS を見分ける（M7 #235）", () => {
  assert.equal(platformOfCommand("dart run e2e/run.dart android"), "android");
  assert.equal(platformOfCommand("maestro test --platform=ios .maestro"), "ios");
  assert.equal(platformOfCommand("npx detox test -c ios.sim.debug"), null, "語の一部は見ない");
  assert.equal(platformOfCommand("dart run e2e/run.dart android ios"), null);
  assert.equal(platformOfCommand("npm run e2e"), null);
});

const rust = (commands?: Project["commands"]): Project => ({
  ...project(".", []),
  unsupported: ["Cargo.toml"],
  ...(commands === undefined ? {} : { commands }),
});
const stackOf = (...projects: Project[]): StackFile => ({
  version: 1,
  detectedAt: "2026-12-24T00:00:00.000Z",
  confirmedAt: "2026-12-24T00:00:00.000Z",
  projects,
  warnings: [],
});
const ciOf = (script: string, dir = "."): string =>
  `jobs:\n  a:\n    steps:\n      - working-directory: ${dir}\n        run: |\n${script
    .split("\n")
    .map((l) => `          ${l}`)
    .join("\n")}\n`;
const only = (view: RepoView, stack: StackFile) => {
  const [found] = discoverCommands(view, stack);
  assert.ok(found !== undefined);
  return found;
};

test("種類を決められなかった CI と Makefile のコマンドは捨てず、根拠と見当を付けて残す（#409）", () => {
  const view = viewOf({
    ".github/workflows/ci.yml": ciOf(
      "foo fetch\nfoo fmt --check\nfoo build --no-restore\nfoo test\nx=1\nfoo pack $x\nfoo run ${{ matrix.a }}\nterraform apply -auto-approve\nsudo apt-get install foo",
    ),
    Makefile: "docs:\n\tfoo doc\n",
    "README.md": "```sh\nfoo serve\n```\n```\nfoo plain\n```\n```console\n$ foo help\nusage\n```\n",
  });
  const found = only(view, stackOf(rust()));
  assert.deepEqual(
    found.candidates.map((c) => [c.stage, c.command]),
    [["check", "foo test"]],
  );
  assert.deepEqual(
    found.undecided.map((u) => [u.command, u.suggested, u.blocked === null, u.required]),
    [
      ["make docs", null, true, true],
      ["foo fetch", "setup", true, true],
      ["foo fmt --check", "check", true, true],
      ["foo build --no-restore", null, true, true],
      ["foo pack $x", null, false, true],
      ["foo run ${{ matrix.a }}", null, false, true],
      ["foo serve", null, true, false],
      ["foo help", null, true, false],
    ],
  );
  assert.ok(found.undecided.every((u) => u.sources.length > 0));
  assert.deepEqual(
    found.excluded.map((e) => e.command),
    ["terraform apply -auto-approve", "sudo apt-get install foo"],
    "本番とマシン全体のものは、理由付きで使わないものに入る",
  );
  assert.ok(found.notes.some((n) => /断片.*1 行/.test(n)));
});

test("Node と Python だけのプロジェクトでは、決めていないコマンドは示すだけで必須にしない（#409）", () => {
  const view = viewOf({
    "package.json": JSON.stringify({ scripts: { check: "tsc" } }),
    ".github/workflows/ci.yml": ciOf("npm run build\nnpm run check"),
  });
  const found = only(view, stackOf(project(".", [stack("node", "npm")])));
  assert.deepEqual(
    found.undecided.map((u) => [u.command, u.required]),
    [["npm run build", false]],
  );
  assert.deepEqual(
    found.candidates.map((c) => c.command),
    ["npm install", "npm run check"],
  );
});

test("人が決めた種類は、見つけた場所と分類より優先し、単体テストを check から落とさない（#409）", () => {
  const view = viewOf({
    ".github/workflows/ci.yml": ciOf("foo fetch\nfoo test\nfoo test smoke\nfoo clean"),
  });
  const found = only(
    view,
    stackOf(
      rust([
        { command: "foo fetch", stage: "setup" },
        { command: "foo  test smoke", stage: "e2e", evidence: ["out/"] },
        { command: "foo clean", stage: "skip" },
        { command: "foo extra", stage: "check" },
      ]),
    ),
  );
  assert.deepEqual(
    found.candidates.map((c) => [c.stage, c.command, c.evidence]),
    [
      ["setup", "foo fetch", undefined],
      ["check", "foo test", undefined],
      ["check", "foo extra", undefined],
      ["e2e", "foo test smoke", ["out/"]],
    ],
  );
  assert.deepEqual(found.undecided, []);
  assert.match(found.excluded[0]?.reason ?? "", /人が使わない/);
  assert.deepEqual(
    found.candidates[0]?.sources.map((s) => s.kind),
    ["manual", "ci"],
  );
});

test("人が書いても、本番に触れるもの・マシン全体に入れるもの・check でファイルを書き換えるものは動かさない（#409）", () => {
  const found = only(
    viewOf({}),
    stackOf(
      rust([
        { command: "terraform apply -auto-approve", stage: "check" },
        { command: "sudo apt-get install foo", stage: "setup" },
        { command: "npm install -g foo", stage: "setup" },
        { command: "prettier --write .", stage: "check" },
      ]),
    ),
  );
  assert.deepEqual(found.candidates, []);
  assert.deepEqual(
    found.excluded.map((e) => e.command),
    [
      "terraform apply -auto-approve",
      "sudo apt-get install foo",
      "npm install -g foo",
      "prettier --write .",
    ],
  );
  assert.match(found.excluded[0]?.reason ?? "", /本番/);
});

test("中のディレクトリで動く CI のコマンドは cd を付けて示し、どのプロジェクトにも当たらないものも示す（#409）", () => {
  const view = viewOf({
    ".github/workflows/ci.yml": ciOf("foo test", "crates/app"),
    ".github/workflows/other.yml": ciOf("foo lint", "tools"),
  });
  const inner = { ...rust(), path: "crates" };
  const stackFile = stackOf(inner);
  const found = only(view, stackFile);
  assert.deepEqual(
    found.undecided.map((u) => [u.command, u.suggested, u.required]),
    [["cd app && foo test", "check", true]],
    "上にまとめても、中でだけ動くコマンドを見落とさない",
  );
  assert.deepEqual(
    unownedCiCommands(view, stackFile).map((c) => [c.dir, c.command]),
    [["tools", "foo lint"]],
  );
});

test("commandsJson：貼れる JSON で、見当の付かないものは stage が空になる（#409）", () => {
  const undecided = [
    { command: 'foo "a"', sources: [], suggested: null, blocked: null, required: true },
    {
      command: "foo fetch",
      sources: [],
      suggested: "setup" as const,
      blocked: null,
      required: true,
    },
  ];
  assert.deepEqual(JSON.parse(`{${commandsJson(undecided).join("\n")}}`), {
    commands: [
      { command: 'foo "a"', stage: "" },
      { command: "foo fetch", stage: "setup" },
    ],
  });
});

test("道具の知識のない言語では、オプションとその値の語で種類を決めず、同じ道具の判定を分けない（#409）", () => {
  const ci = [
    "zz lint-all --part a-test-kit --deny",
    "zz inspect --part a-test-kit --deny",
    "zz inspect --all",
    "zz build --all --tests",
    "zz build --part a",
    "zz test --locked",
    "zz run --part a e2e",
  ];
  const files = {
    "go.mod": "",
    ".github/workflows/ci.yml": `jobs:\n  t:\n    steps:\n${ci.map((c) => `      - run: ${c}\n`).join("")}`,
  };
  const view = viewOf(files);
  const projects = [{ ...project(".", []), unsupported: ["go.mod"] }];
  const file: StackFile = {
    version: 1,
    detectedAt: "2026-12-24T00:00:00.000Z",
    confirmedAt: "2026-12-24T00:00:00.000Z",
    projects,
    warnings: [],
  };
  const [found] = discoverCommands(view, file);
  assert.deepEqual(
    found?.candidates.map((c) => [c.command, c.stage]),
    [
      ["zz lint-all --part a-test-kit --deny", "check"],
      ["zz test --locked", "check"],
      ["zz run --part a e2e", "e2e"],
    ],
  );
  assert.deepEqual(
    found?.undecided.map((u) => [u.command, u.suggested]),
    [
      ["zz inspect --part a-test-kit --deny", null],
      ["zz inspect --all", null],
      ["zz build --all --tests", null],
      ["zz build --part a", null],
    ],
  );
});

test("道具の知識のない言語でも、xvfb-run の中のコマンドで種類を決める（#431）", () => {
  const wraps = [
    "xvfb-run",
    "xvfb-run -a",
    'xvfb-run -a --server-args="-screen 0 1280x1024x24 -noreset"',
    "xvfb-run -as '-screen 0 1280x1024x24 -noreset' -e /dev/stderr --",
    'xvfb-run --auto-servernum --server-args "-noreset"',
  ];
  const inner = ["zz test --locked", "zz inspect --part a-test-kit", "zz run --part a e2e"];
  const ci = wraps.flatMap((w) => inner.map((c) => `${w} ${c}`));
  const found = only(
    viewOf({ "Cargo.toml": "", ".github/workflows/ci.yml": ciOf(ci.join("\n")) }),
    stackOf(rust()),
  );
  assert.deepEqual(
    found.candidates.map((c) => [c.command, c.stage]),
    [
      ...wraps.map((w) => [`${w} zz test --locked`, "check"]),
      ...wraps.map((w) => [`${w} zz run --part a e2e`, "e2e"]),
    ],
  );
  assert.deepEqual(
    found.undecided.map((u) => u.command),
    wraps.map((w) => `${w} zz inspect --part a-test-kit`),
  );
});

test("候補になったコマンドも、表示された形のまま stage を skip にすれば外せる（#409）", () => {
  const view = viewOf({
    "uv.lock": "",
    "tests/test_a.py": "",
    "tests/e2e/test_b.py": "",
  });
  const python = project(".", [stack("python", "uv", ["pytest"])]);
  const before = discoverProject(view, python, []);
  assert.ok(before.candidates.some((c) => c.command.includes("--junitxml")));
  for (const candidate of before.candidates) {
    const after = discoverProject(
      view,
      { ...python, commands: [{ command: candidate.command, stage: "skip" }] },
      [],
    );
    assert.ok(!after.candidates.some((c) => c.command === candidate.command), candidate.command);
    assert.match(
      after.excluded.find((e) => e.command === candidate.command)?.reason ?? "",
      /人が使わないと決めた/,
    );
  }
});
