import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Item, Project, Stack, Value } from "./stack.ts";
import { detectStacks, type RepoView, repoViewOf } from "./stack-detect.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function viewOf(files: Record<string, string>): RepoView {
  return {
    files: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  };
}

function project(projects: readonly Project[], path: string): Project {
  const found = projects.find((p) => p.path === path);
  assert.ok(found, `プロジェクト ${path} がありません: ${projects.map((p) => p.path).join(", ")}`);
  return found;
}

function stack(p: Project, ecosystem: Stack["ecosystem"]): Stack {
  const found = p.stacks.find((s) => s.ecosystem === ecosystem);
  assert.ok(found, `${p.path} に ${ecosystem} がありません`);
  return found;
}

function detected(value: Value): string {
  assert.equal(value.status, "detected", JSON.stringify(value));
  return value.status === "detected" ? value.value : "";
}

function names(items: readonly Item[]): string[] {
  return items.map((i) => i.name);
}

function npmLocked(lockPath: string, name: string): string {
  const lock = JSON.parse(readFileSync(join(repoRoot, lockPath), "utf8"));
  return lock.packages[`node_modules/${name}`].version;
}

function uvLocked(name: string, lock = "examples/cli-py/uv.lock"): string {
  const text = readFileSync(join(repoRoot, lock), "utf8");
  const match = new RegExp(
    `\\[\\[package\\]\\]\\r?\\nname = "${name}"\\r?\\nversion = "([^"]+)"`,
  ).exec(text);
  assert.ok(match?.[1], name);
  return match[1];
}

test("このリポジトリ：Okloom 自身と examples を、プロジェクトごとに検出する", () => {
  const { projects, warnings } = detectStacks(repoViewOf(repoRoot));
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    projects.map((p) => p.path),
    [
      ".",
      "examples/api-ts",
      "examples/cli-py",
      "examples/cloud-py",
      "examples/desktop-ts",
      "examples/mobile-flutter",
      "examples/shelf-py",
      "examples/web-ts",
      // スタックパックに同梱する道具（自分の lock ファイルを持つ。#486）
      "packages/cli/packs/tools/stryker",
    ],
    "packages/cli は npm の workspaces なので、ルートの一部として扱う",
  );

  const root = project(projects, ".");
  assert.deepEqual(root.workspaces, ["packages/cli"]);
  assert.deepEqual(root.unsupported, []);
  assert.deepEqual(root.databases, []);
  assert.deepEqual(
    root.stacks.map((s) => s.ecosystem),
    ["node"],
  );
  const rootNode = stack(root, "node");
  const engines = JSON.parse(readFileSync(`${repoRoot}package.json`, "utf8")).engines.node;
  assert.equal(detected(rootNode.runtime?.version ?? { status: "unknown" }), engines);
  assert.equal(rootNode.language.name, "typescript");
  assert.equal(detected(rootNode.language.version), npmLocked("package-lock.json", "typescript"));
  assert.equal(detected(rootNode.packageManager.name), "npm");
  assert.equal(rootNode.packageManager.version.status, "unknown");
  assert.deepEqual(rootNode.frameworks, []);
  assert.deepEqual(names(rootNode.tools), ["biome"]);
  assert.equal(
    detected(rootNode.tools[0]?.version ?? { status: "unknown" }),
    npmLocked("package-lock.json", "@biomejs/biome"),
  );

  const web = project(projects, "examples/web-ts");
  const webNode = stack(web, "node");
  assert.deepEqual(
    web.stacks.map((s) => s.ecosystem),
    ["node"],
  );
  assert.equal(webNode.language.name, "typescript");
  assert.equal(
    detected(webNode.language.version),
    npmLocked("examples/web-ts/package-lock.json", "typescript"),
  );
  assert.deepEqual(
    webNode.language.evidence.map((e) => e.file),
    ["examples/web-ts/package.json", "examples/web-ts/tsconfig.json"],
  );
  assert.equal(detected(webNode.packageManager.name), "npm");
  assert.deepEqual(names(webNode.tools), ["biome", "playwright"]);
  assert.equal(
    detected(webNode.tools[1]?.version ?? { status: "unknown" }),
    npmLocked("examples/web-ts/package-lock.json", "@playwright/test"),
  );
  assert.deepEqual(webNode.frameworks, []);
  assert.deepEqual(web.databases, []);

  // API のサンプル（M7 #232）：Fastify をフレームワークとして、ロックファイルの版で見つける
  const api = stack(project(projects, "examples/api-ts"), "node");
  assert.deepEqual(names(api.frameworks), ["fastify"]);
  assert.equal(
    detected(api.frameworks[0]?.version ?? { status: "unknown" }),
    npmLocked("examples/api-ts/package-lock.json", "fastify"),
  );
  assert.deepEqual(names(api.tools), ["biome"]);

  const cli = project(projects, "examples/cli-py");
  assert.deepEqual(
    cli.stacks.map((s) => s.ecosystem),
    ["python"],
  );
  const py = stack(cli, "python");
  assert.equal(py.runtime, null);
  assert.equal(py.language.name, "python");
  const pythonVersion = readFileSync(`${repoRoot}examples/cli-py/.python-version`, "utf8").trim();
  assert.equal(detected(py.language.version), pythonVersion);
  assert.deepEqual(
    py.language.version.status === "detected"
      ? py.language.version.evidence.map((e) => e.file)
      : [],
    [
      "examples/cli-py/.python-version",
      "examples/cli-py/pyproject.toml",
      "examples/cli-py/uv.lock",
    ],
  );
  assert.equal(detected(py.packageManager.name), "uv");
  assert.deepEqual(names(py.tools), ["mypy", "pytest", "ruff"]);
  assert.deepEqual(
    py.tools.map((t) => detected(t.version)),
    ["mypy", "pytest", "ruff"].map((name) => uvLocked(name)),
  );
  assert.deepEqual(py.frameworks, []);
  assert.deepEqual(cli.databases, []);

  // クラウドのサンプル（M7 #233）：SAM の定義・AWS の SDK・エミュレーターをクラウドの印として見つける
  const cloud = project(projects, "examples/cloud-py");
  assert.deepEqual(names(cloud.cloud), ["aws-sam", "aws-sdk", "moto"]);
  assert.deepEqual(
    cloud.cloud.map((c) => c.evidence.map((e) => e.file)),
    [
      ["examples/cloud-py/template.yaml"],
      ["examples/cloud-py/pyproject.toml"],
      ["examples/cloud-py/pyproject.toml"],
    ],
  );
  assert.deepEqual(stack(cloud, "python").frameworks, []);
  for (const other of projects.filter((p) => p.path !== "examples/cloud-py"))
    assert.deepEqual(other.cloud, [], other.path);

  // デスクトップのサンプル（M7 #234）：Electron をデスクトップの印として見つける
  const desktop = project(projects, "examples/desktop-ts");
  assert.deepEqual(
    desktop.desktop.map((d) => [d.name, d.evidence.map((e) => e.detail)]),
    [["electron", ["devDependencies.electron"]]],
  );
  assert.deepEqual(names(stack(desktop, "node").frameworks), ["electron"]);
  for (const other of projects.filter((p) => p.path !== "examples/desktop-ts"))
    assert.deepEqual(other.desktop, [], other.path);

  // スマホのサンプル（M7 #235）：Flutter と、flutter create が作るネイティブの Android と iOS のプロジェクトを
  // スマホの印として見つける。android/・ios/ の下の Gradle や Xcode のファイルは、別のプロジェクトにしない
  const mobile = project(projects, "examples/mobile-flutter");
  assert.deepEqual(
    mobile.mobile.map((m) => [m.name, m.evidence.map((e) => e.detail)]),
    [
      ["android", ["android/app/build.gradle.kts"]],
      ["flutter", ["flutter（android・ios）"]],
      ["ios", ["ios/Runner.xcodeproj/project.pbxproj"]],
    ],
  );
  assert.deepEqual(mobile.desktop, []);
  for (const other of projects.filter((p) => p.path !== "examples/mobile-flutter"))
    assert.deepEqual(other.mobile, [], other.path);

  const shelf = project(projects, "examples/shelf-py");
  assert.deepEqual(
    shelf.stacks.map((s) => s.ecosystem),
    ["python"],
  );
  const shelfPy = stack(shelf, "python");
  const shelfVersion = readFileSync(`${repoRoot}examples/shelf-py/.python-version`, "utf8").trim();
  assert.equal(detected(shelfPy.language.version), shelfVersion);
  assert.equal(detected(shelfPy.packageManager.name), "uv");
  assert.deepEqual(names(shelfPy.tools), ["mypy", "pytest", "ruff"]);
  assert.deepEqual(
    shelfPy.tools.map((t) => detected(t.version)),
    ["mypy", "pytest", "ruff"].map((name) => uvLocked(name, "examples/shelf-py/uv.lock")),
  );
});

test("クラウドの印：依存・直下のファイル（中身で決めるものも）・compose のエミュレーターから見つける（M7 #233）", () => {
  const { projects } = detectStacks(
    viewOf({
      "package.json": JSON.stringify({
        dependencies: { "@aws-sdk/client-s3": "^3", hono: "^4" },
        devDependencies: { wrangler: "^4", "@cloudflare/workers-types": "^4" },
      }),
      "wrangler.jsonc": "{}",
      "template.yaml": "Resources: {}\n",
      "firebase.json": "{}",
      "main.tf": "",
      "compose.yaml": "services:\n  aws:\n    image: localstack/localstack:4\n",
      "fn/host.json": '{"version": "2.0"}',
      "fn/requirements.txt": "azure-functions\n",
    }),
  );
  const root = project(projects, ".");
  assert.deepEqual(
    root.cloud.map((c) => [c.name, c.evidence.map((e) => e.detail)]),
    [
      ["aws-sdk", ["dependencies.@aws-sdk/client-s3"]],
      [
        "cloudflare-workers",
        ["wrangler.jsonc", "devDependencies.wrangler", "devDependencies.@cloudflare/workers-types"],
      ],
      ["firebase", ["firebase.json"]],
      ["localstack", ["image: localstack/localstack"]],
      ["terraform", ["main.tf"]],
    ],
    "template.yaml は AWS::Serverless がなければ SAM とみなさない",
  );
  assert.deepEqual(names(project(projects, "fn").cloud), ["azure-functions"]);
});

test("デスクトップの印：依存・設定のファイル（下のディレクトリも）・Flutter のデスクトップの OS のディレクトリから見つける（M7 #234）", () => {
  const { projects } = detectStacks(
    viewOf({
      "package.json": JSON.stringify({
        dependencies: { "@tauri-apps/api": "^2", react: "^19" },
        devDependencies: { "@tauri-apps/cli": "^2" },
      }),
      "src-tauri/tauri.conf.json": "{}",
      "src-tauri/Cargo.toml": "[package]\n",
      "forge/package.json": JSON.stringify({ devDependencies: { "@electron-forge/cli": "^7" } }),
      "forge/forge.config.ts": "export default {}\n",
      "qt/pyproject.toml": '[project]\nname = "x"\ndependencies = ["PySide6>=6"]\n',
      "app/pubspec.yaml": "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n",
      "app/linux/CMakeLists.txt": "",
      "app/windows/CMakeLists.txt": "",
      "mobile/pubspec.yaml": "name: m\ndependencies:\n  flutter:\n    sdk: flutter\n",
      "mobile/android/build.gradle": "",
      "go/go.mod": "module x\n",
      "go/wails.json": "{}",
    }),
  );
  const of = (path: string) =>
    project(projects, path).desktop.map((d) => [d.name, d.evidence.map((e) => e.detail)]);
  assert.deepEqual(of("."), [
    [
      "tauri",
      [
        "src-tauri/tauri.conf.json",
        "dependencies.@tauri-apps/api",
        "devDependencies.@tauri-apps/cli",
      ],
    ],
  ]);
  assert.deepEqual(of("forge"), [
    ["electron", ["forge.config.ts", "devDependencies.@electron-forge/cli"]],
  ]);
  assert.deepEqual(names(project(projects, "qt").desktop), ["qt"]);
  assert.deepEqual(of("app"), [["flutter", ["flutter（windows・linux）"]]]);
  assert.deepEqual(of("mobile"), [], "デスクトップの OS のディレクトリのない Flutter は印にしない");
  assert.deepEqual(names(project(projects, "go").desktop), ["wails"]);
});

test("engines と .nvmrc が食い違えば、推測せずに候補を根拠つきで並べる", () => {
  const { projects } = detectStacks(
    viewOf({
      "package.json": JSON.stringify({ engines: { node: ">=22 <23" } }),
      ".nvmrc": "20.11.0\n",
    }),
  );
  const version = project(projects, ".").stacks[0]?.runtime?.version;
  assert.deepEqual(version, {
    status: "conflict",
    candidates: [
      {
        value: ">=22 <23",
        evidence: [{ file: "package.json", detail: 'engines.node = ">=22 <23"' }],
      },
      { value: "20.11.0", evidence: [{ file: ".nvmrc", detail: "20.11.0" }] },
    ],
  });
});

test("版そのものが範囲に含まれれば、版そのものを値にして根拠を両方残す", () => {
  const { projects } = detectStacks(
    viewOf({
      "package.json": JSON.stringify({ engines: { node: ">=22 <23" }, volta: { node: "22.4.1" } }),
      ".nvmrc": "v22.4.1\n",
      ".tool-versions": "nodejs 22.4.1\npython 3.12.1\n",
    }),
  );
  const version = project(projects, ".").stacks[0]?.runtime?.version;
  assert.equal(version?.status, "detected");
  assert.equal(version?.status === "detected" ? version.value : "", "22.4.1");
  assert.equal(version?.status === "detected" ? version.evidence.length : 0, 4);
});

test("lock ファイルと packageManager が食い違えば食い違い、一致すれば版も読む", () => {
  const conflict = detectStacks(
    viewOf({
      "package.json": JSON.stringify({ packageManager: "pnpm@9.1.0" }),
      "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }),
    }),
  );
  const pm = conflict.projects[0]?.stacks[0]?.packageManager;
  assert.equal(pm?.name.status, "conflict");

  const pnpm = detectStacks(
    viewOf({
      "package.json": JSON.stringify({
        packageManager: "pnpm@9.1.0+sha512.abc",
        dependencies: { next: "^15.0.0", react: "^19.0.0", pg: "^8.0.0" },
        devDependencies: { vitest: "^3.0.0", eslint: "^9.0.0" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    }),
  );
  const node = pnpm.projects[0]?.stacks[0];
  assert.equal(detected(node?.packageManager.name ?? { status: "unknown" }), "pnpm");
  assert.equal(detected(node?.packageManager.version ?? { status: "unknown" }), "9.1.0");
  assert.equal(node?.language.name, "javascript");
  assert.equal(node?.language.version.status, "unknown");
  assert.deepEqual(names(node?.frameworks ?? []), ["next", "react"]);
  assert.equal(detected(node?.frameworks[0]?.version ?? { status: "unknown" }), "^15.0.0");
  assert.deepEqual(names(node?.tools ?? []), ["eslint", "vitest"]);
  assert.deepEqual(names(pnpm.projects[0]?.databases ?? []), ["postgresql"]);
});

test("見つからないものは不明：package.json だけなら版もパッケージマネージャも不明", () => {
  const { projects } = detectStacks(viewOf({ "package.json": "{}" }));
  const node = projects[0]?.stacks[0];
  assert.deepEqual(node?.runtime?.version, { status: "unknown" });
  assert.deepEqual(node?.packageManager, {
    name: { status: "unknown" },
    version: { status: "unknown" },
  });
});

test("Poetry と requirements.txt と compose の DB を読む", () => {
  const { projects } = detectStacks(
    viewOf({
      "api/pyproject.toml": `[tool.poetry]
name = "api"

[tool.poetry.dependencies]
python = "^3.12"
Django = "^5.1"
psycopg = { version = "^3.2", extras = ["binary"] }

[tool.poetry.group.dev.dependencies]
pytest = "*"
`,
      "api/poetry.lock": `[[package]]
name = "django"
version = "5.1.4"

[[package]]
name = "pytest"
version = "8.3.4"
`,
      "api/.python-version": "3.12.8\n",
      "worker/requirements.txt":
        "# 依存\nflask==3.1.0\nredis>=5 ; python_version >= '3.10'\n-r other.txt\n",
      "docker-compose.yml": `services:
  db:
    image: "postgres:16-alpine"
  cache:
    image: redis
  web:
    image: example/web:latest
`,
    }),
  );
  assert.deepEqual(
    projects.map((p) => p.path),
    [".", "api", "worker"],
    "compose だけのディレクトリもプロジェクトにする",
  );
  assert.deepEqual(project(projects, ".").stacks, []);
  assert.deepEqual(
    project(projects, ".").databases.map((d) => [d.name, d.version]),
    [
      [
        "postgresql",
        {
          status: "detected",
          value: "16-alpine",
          evidence: [{ file: "docker-compose.yml", detail: "image: postgres:16-alpine" }],
        },
      ],
      ["redis", { status: "unknown" }],
    ],
  );

  const api = stack(project(projects, "api"), "python");
  assert.equal(detected(api.packageManager.name), "poetry");
  assert.deepEqual(names(api.frameworks), ["django"]);
  assert.equal(detected(api.frameworks[0]?.version ?? { status: "unknown" }), "5.1.4");
  assert.deepEqual(names(api.tools), ["pytest"]);
  assert.equal(detected(api.tools[0]?.version ?? { status: "unknown" }), "8.3.4");
  assert.equal(
    api.language.version.status,
    "conflict",
    "Poetry の ^3.12 は PEP 440 として読めないので、.python-version と照らし合わせられない",
  );
  assert.deepEqual(names(project(projects, "api").databases), ["postgresql"]);

  const worker = stack(project(projects, "worker"), "python");
  assert.equal(detected(worker.packageManager.name), "pip");
  assert.deepEqual(names(worker.frameworks), ["flask"]);
  assert.equal(detected(worker.frameworks[0]?.version ?? { status: "unknown" }), "==3.1.0");
  assert.deepEqual(names(project(projects, "worker").databases), ["redis"]);
  assert.deepEqual(worker.language.version, { status: "unknown" });
});

test("対応していないスタックでも落ちずに、印を挙げて不明にする", () => {
  const { projects } = detectStacks(
    viewOf({ "go.mod": "module example.com/x\n\ngo 1.23\n", "svc/Cargo.toml": "[package]\n" }),
  );
  assert.deepEqual(
    projects.map((p) => [p.path, p.stacks, p.unsupported]),
    [
      [".", [], ["go.mod"]],
      ["svc", [], ["Cargo.toml"]],
    ],
  );
  const empty = detectStacks(viewOf({ "README.md": "# x\n" }));
  assert.deepEqual(empty.projects, [
    {
      path: ".",
      stacks: [],
      databases: [],
      cloud: [],
      desktop: [],
      mobile: [],
      workspaces: [],
      unsupported: [],
    },
  ]);
});

test("読めないファイルは読み飛ばして warnings に残す", () => {
  const { projects, warnings } = detectStacks(
    viewOf({ "package.json": "{ 壊れた", "py/pyproject.toml": "[project\n" }),
  );
  assert.equal(projects.length, 2);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0] ?? "", /package\.json を JSON として読めない/);
  assert.match(warnings[1] ?? "", /pyproject\.toml を TOML として読めない/);
});

test("workspaces はオブジェクトの形（packages）と ** も読む", () => {
  const { projects } = detectStacks(
    viewOf({
      "package.json": JSON.stringify({ workspaces: { packages: ["apps/**"] } }),
      "apps/a/package.json": "{}",
      "apps/b/c/package.json": "{}",
      "other/package.json": "{}",
    }),
  );
  assert.deepEqual(
    projects.map((p) => [p.path, p.workspaces]),
    [
      [".", ["apps/a", "apps/b/c"]],
      ["other", []],
    ],
  );
});

test("スマホの印：依存・ネイティブのファイル・Flutter のスマホの OS のディレクトリ・E2E の道具・xtool から見つけ、OS のディレクトリは親のプロジェクトの一部とみなす（M7 #235）", () => {
  const { projects } = detectStacks(
    viewOf({
      "rn/package.json": JSON.stringify({
        dependencies: { "react-native": "0.80.0", react: "^19" },
        devDependencies: { detox: "^20" },
      }),
      "rn/android/build.gradle": "buildscript {}\n",
      "rn/android/app/build.gradle": 'apply plugin: "com.android.application"\n',
      "rn/android/app/src/main/AndroidManifest.xml": "<manifest/>\n",
      "rn/ios/Rn.xcodeproj/project.pbxproj": "SDKROOT = iphoneos;\n",
      "rn/ios/Podfile": "",
      "rn/.detoxrc.js": "module.exports = {}\n",
      "rn/node_modules/x/android/src/main/AndroidManifest.xml": "<manifest/>\n",
      "fl/pubspec.yaml": "name: fl\ndependencies:\n  flutter:\n    sdk: flutter\n",
      "fl/android/build.gradle.kts": "",
      "fl/android/app/build.gradle.kts": 'plugins { id("com.android.application") }\n',
      "fl/ios/Runner.xcodeproj/project.pbxproj": "SDKROOT = iphoneos;\n",
      "fl/.maestro/start.yaml": "appId: x\n---\n- launchApp\n",
      "native/settings.gradle.kts": "",
      "native/build.gradle.kts": "",
      "native/app/build.gradle.kts": 'plugins { id("com.android.application") }\n',
      "swift/Package.swift": "// swift-tools-version: 6.0\n",
      "swift/xtool.yml": "version: 1\nbundleID: com.example.app\n",
      "mac/Package.swift": "",
      "mac/Mac.xcodeproj/project.pbxproj": "SDKROOT = macosx;\n",
    }),
  );
  const of = (path: string) =>
    project(projects, path).mobile.map((d) => [d.name, d.evidence.map((e) => e.detail)]);
  assert.deepEqual(
    projects.map((p) => p.path),
    ["fl", "mac", "native", "rn", "swift"],
    "Node と Flutter のプロジェクトの下の android/・ios/ は別のプロジェクトにしない",
  );
  assert.deepEqual(of("rn"), [
    ["android", ["android/app/build.gradle"]],
    ["detox", [".detoxrc.js", "devDependencies.detox"]],
    ["ios", ["ios/Rn.xcodeproj/project.pbxproj"]],
    ["react-native", ["dependencies.react-native"]],
  ]);
  assert.deepEqual(of("fl"), [
    ["android", ["android/app/build.gradle.kts"]],
    ["flutter", ["flutter（android・ios）"]],
    ["ios", ["ios/Runner.xcodeproj/project.pbxproj"]],
    ["maestro", [".maestro/start.yaml"]],
  ]);
  // Gradle のモジュールは、外側のプロジェクトにまとめる（#409）
  assert.deepEqual(names(project(projects, "native").mobile), ["android"]);
  assert.deepEqual(project(projects, "native").workspaces, ["native/app"]);
  assert.deepEqual(of("swift"), [["xtool", ["xtool.yml"]]]);
  assert.deepEqual(
    project(projects, "mac").mobile,
    [],
    "macOS の Xcode のプロジェクトはスマホの印にしない",
  );
  assert.deepEqual(
    project(projects, "fl").desktop,
    [],
    "スマホの OS のディレクトリだけの Flutter はデスクトップの印にしない",
  );
});

/** まとめて確かめる単位（#409）：プロジェクトのパスと部品 */
function unitsOf(files: Record<string, string>) {
  const { projects, groups } = detectStacks(viewOf(files));
  return { units: projects.map((p) => [p.path, p.workspaces]), groups };
}

const ciIn = (dir: string | null): string =>
  `jobs:\n  a:\n    steps:\n      - run: tool test\n${dir === null ? "" : `        working-directory: ${dir}\n`}`;

test("まとめ方 a：同じ言語の印が上にあれば、いちばん外側にまとめる。別の言語の印は分けたまま", () => {
  const { units, groups } = unitsOf({
    "Cargo.toml": "",
    "crates/a/Cargo.toml": "",
    "crates/b/Cargo.toml": "",
    "svc/go.mod": "",
    "gui/package.json": "{}",
  });
  assert.deepEqual(units, [
    [".", ["crates/a", "crates/b"]],
    ["gui", []],
    ["svc", []],
  ]);
  assert.match(groups[0]?.reason ?? "", /Cargo\.toml がある/);
});

test("まとめ方 b：まとめの印（ソリューションなど）のあるディレクトリにまとめる", () => {
  const { units } = unitsOf({ "All.slnx": "", "src/A/A.csproj": "", "tests/e2e/E.csproj": "" });
  assert.deepEqual(units, [[".", ["src/A", "tests/e2e"]]]);
});

test("まとめ方 c：印が並ぶだけでも、CI が上で動き中では動いていなければ上にまとめる。中で動けば分ける", () => {
  const files = { "a/go.mod": "", "b/go.mod": "" };
  const root = unitsOf({ ...files, ".github/workflows/ci.yml": ciIn(null) });
  assert.deepEqual(root.units, [[".", ["a", "b"]]]);
  assert.match(root.groups[0]?.reason ?? "", /CI のコマンドが ルート で動き/);
  assert.deepEqual(unitsOf({ ...files, ".github/workflows/ci.yml": ciIn("a") }).units, [
    ["a", []],
    ["b", []],
  ]);
  assert.deepEqual(unitsOf(files).units, [
    ["a", []],
    ["b", []],
  ]);
  // 上が Node のプロジェクトなら、CI のコマンドはそのプロジェクトのものとみなしてまとめない
  assert.deepEqual(
    unitsOf({ ...files, "package.json": "{}", ".github/workflows/ci.yml": ciIn(null) }).units.map(
      ([path]) => path,
    ),
    [".", "a", "b"],
  );
});
