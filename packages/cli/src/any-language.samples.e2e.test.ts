/**
 * スタックパックのない言語の、本物の道具（Rust の cargo・C# の dotnet）での E2E（docs/decisions.md「#409」）。
 * any-language.e2e.test.ts と同じ流れを通す。道具とビルドの時間が要るので、環境変数 OKLOOM_ANY_LANGUAGE_SAMPLES に
 * `rust`・`csharp`（カンマ区切り）があるときだけ動かす。CI では Rust を cli-py のサンプルのジョブで動かす。
 *
 *   OKLOOM_ANY_LANGUAGE_SAMPLES=rust,csharp node --import ./scripts/test-env.ts --test packages/cli/src/any-language.samples.e2e.test.ts
 */
import { test } from "node:test";
import { ci, flow } from "./testing/any-language-e2e-fixture.ts";

const real = (process.env.OKLOOM_ANY_LANGUAGE_SAMPLES ?? "").split(",").map((name) => name.trim());
/** 本物の道具はビルドに時間がかかるので、1 回の起動の上限（止まったときに抜け出すため）を延ばす */
const REAL_TIMEOUT_MS = 10 * 60_000;

const RUST_MAIN = (word: string): string =>
  `fn main() {\n    println!("${word}, {}!", greet::name());\n}\n`;
const RUST_FILES = {
  ".gitignore": "target/\ne2e-results/\n.okloom/inbox/\n.okloom/outbox/\n",
  "Cargo.toml": '[package]\nname = "greet"\nversion = "0.1.0"\nedition = "2021"\n',
  "Cargo.lock": 'version = 3\n\n[[package]]\nname = "greet"\nversion = "0.1.0"\n',
  "src/lib.rs":
    'pub fn name() -> &\'static str {\n    "Ann"\n}\n\n#[test]\nfn has_a_name() {\n    assert_eq!(name(), "Ann");\n}\n',
  "src/main.rs": RUST_MAIN("Hello"),
  "tests/e2e.rs":
    'use std::process::Command;\n\n#[test]\nfn greets() {\n    let out = Command::new(env!("CARGO_BIN_EXE_greet")).output().unwrap();\n    std::fs::create_dir_all("e2e-results").unwrap();\n    std::fs::write("e2e-results/greet.txt", &out.stdout).unwrap();\n    assert!(String::from_utf8_lossy(&out.stdout).ends_with("Ann!\\n"));\n}\n',
};
const RUST_DRAFT = {
  setup: ["cargo fetch --locked"],
  e2e: {
    commands: ["cargo test --locked --test e2e"],
    evidence: ["e2e-results/"],
    tests: ["tests/e2e.rs"],
  },
};
const skipReal = (name: string) =>
  real.includes(name)
    ? { timeout: REAL_TIMEOUT_MS }
    : { skip: `OKLOOM_ANY_LANGUAGE_SAMPLES=${name}` };

test("本物の Rust：CI の定義があるプロジェクト", skipReal("rust"), () => {
  flow({
    name: "rust-ci",
    files: {
      ...RUST_FILES,
      ".github/workflows/ci.yml": ci(
        "cargo fetch --locked",
        "cargo fmt --check",
        "cargo test --locked --lib --bins",
        "cargo test --locked --test e2e",
      ),
    },
    commands: [
      { command: "cargo fetch --locked", stage: "setup" },
      { command: "cargo fmt --check", stage: "check" },
    ],
    shows: [/"cargo fetch --locked", "stage": "setup"/, /"cargo fmt --check", "stage": "check"/],
    hides: [],
    projects: ["."],
    draft: {
      ...RUST_DRAFT,
      check: { commands: ["cargo test --locked --lib --bins", "cargo fmt --check"] },
    },
    protects: ["Cargo.toml", "Cargo.lock", "tests/e2e.rs"],
    change: ["src/main.rs", RUST_MAIN("Hi")],
    timeoutMs: REAL_TIMEOUT_MS,
  });
});

test("本物の Rust：CI の定義がなく、人がコマンドを書くプロジェクト", skipReal("rust"), () => {
  flow({
    name: "rust-no-ci",
    files: RUST_FILES,
    commands: [
      { command: "cargo fetch --locked", stage: "setup" },
      { command: "cargo test --locked", stage: "check" },
      { command: "cargo test --locked --test e2e", stage: "e2e", evidence: ["e2e-results/"] },
    ],
    shows: [/準備完了までに要るもの: check と E2E/],
    hides: [],
    projects: ["."],
    draft: { ...RUST_DRAFT, check: { commands: ["cargo test --locked"] } },
    protects: ["Cargo.toml", "Cargo.lock", "tests/e2e.rs"],
    change: ["src/main.rs", RUST_MAIN("Hi")],
    timeoutMs: REAL_TIMEOUT_MS,
  });
});

const CSPROJ =
  '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n';
const CSHARP_FILES = {
  ".gitignore": "bin/\nobj/\ne2e-results/\n.okloom/inbox/\n.okloom/outbox/\n",
  "Greet.slnx":
    '<Solution>\n  <Project Path="src/Greet/Greet.csproj" />\n  <Project Path="tests/e2e/E2e.csproj" />\n</Solution>\n',
  "src/Greet/Greet.csproj": CSPROJ,
  "src/Greet/Program.cs": 'System.Console.WriteLine("Hello, Ann!");\n',
  "tests/e2e/E2e.csproj": CSPROJ,
  "tests/e2e/Program.cs": `using System.Diagnostics;

var info = new ProcessStartInfo("dotnet", "run --project src/Greet") { RedirectStandardOutput = true };
using var process = Process.Start(info)!;
var text = process.StandardOutput.ReadToEnd();
process.WaitForExit();
System.IO.Directory.CreateDirectory("e2e-results");
System.IO.File.WriteAllText("e2e-results/greet.txt", text);
return text.TrimEnd().EndsWith("Ann!") ? 0 : 1;
`,
};
const CSHARP_DRAFT = {
  setup: ["dotnet restore"],
  check: { commands: ["dotnet build --no-restore"] },
  e2e: {
    commands: ["dotnet run --project tests/e2e"],
    evidence: ["e2e-results/"],
    tests: ["tests/e2e/"],
  },
};
const CSHARP_PROTECTS = ["Greet.slnx", "src/Greet/Greet.csproj", "tests/e2e/"];

test(
  "本物の C#：ソリューションの単位で動く CI の定義があるプロジェクト",
  skipReal("csharp"),
  () => {
    flow({
      name: "csharp-ci",
      files: {
        ...CSHARP_FILES,
        ".github/workflows/ci.yml": ci(
          "dotnet restore",
          "dotnet build --no-restore",
          "dotnet run --project tests/e2e",
        ),
      },
      commands: [
        { command: "dotnet restore", stage: "setup" },
        { command: "dotnet build --no-restore", stage: "check" },
      ],
      shows: [/"dotnet restore", "stage": "setup"/, /"dotnet build --no-restore", "stage": ""/],
      hides: [],
      projects: ["."],
      draft: CSHARP_DRAFT,
      protects: CSHARP_PROTECTS,
      change: ["src/Greet/Program.cs", 'System.Console.WriteLine("Hi, Ann!");\n'],
      timeoutMs: REAL_TIMEOUT_MS,
    });
  },
);

test("本物の C#：CI の定義がなく、人がコマンドを書くプロジェクト", skipReal("csharp"), () => {
  flow({
    name: "csharp-no-ci",
    files: CSHARP_FILES,
    commands: [
      { command: "dotnet restore", stage: "setup" },
      { command: "dotnet build --no-restore", stage: "check" },
      { command: "dotnet run --project tests/e2e", stage: "e2e" },
    ],
    shows: [/準備完了までに要るもの: check と E2E/],
    hides: [],
    projects: ["."],
    draft: CSHARP_DRAFT,
    protects: CSHARP_PROTECTS,
    change: ["src/Greet/Program.cs", 'System.Console.WriteLine("Hi, Ann!");\n'],
    timeoutMs: REAL_TIMEOUT_MS,
  });
});
