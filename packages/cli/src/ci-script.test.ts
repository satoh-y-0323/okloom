import assert from "node:assert/strict";
import { test } from "node:test";
import { parseScript } from "./ci-script.ts";

const lines = (text: string) => text.split("\n").map((t, i) => ({ text: t, line: i + 1 }));
const commands = (text: string): string[] =>
  parseScript(lines(text))
    .filter((s) => !s.fragment && s.blocked === null)
    .map((s) => (s.dir === null ? s.text : `[${s.dir}] ${s.text}`));
const blocked = (text: string): string[] =>
  parseScript(lines(text))
    .filter((s) => s.blocked !== null)
    .map((s) => s.text);

test("parseScript：bash の断片（代入・制御・表示）はコマンドにせず、続きの行をつなぐ", () => {
  const script = [
    "set -euo pipefail",
    'log="$(mktemp)"',
    "export FLAG=1",
    "tool fetch \\",
    "  --locked",
    "tool build &&",
    "  tool test",
    "tool list",
    "  | sort",
    'if [ "$x" = "1" ]; then',
    "  echo ok",
    "fi",
    "cat <<EOF > note.txt",
    "tool danger",
    "EOF",
    "# tool comment",
    "FOO=1 tool lint",
  ].join("\n");
  assert.deepEqual(commands(script), [
    "tool fetch --locked",
    "tool build && tool test",
    "tool list | sort",
    "FOO=1 tool lint",
  ]);
  assert.deepEqual(blocked(script), []);
});

test("parseScript：PowerShell の断片（変数・ハッシュ・Write-Host・閉じかっこ）はコマンドにしない", () => {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$out = Join-Path $env:RUNNER_TEMP "x.log"',
    "$map = @{",
    "  a = 1",
    "}",
    "tool test `",
    "  --all",
    'Write-Host "done"',
    "if ($LASTEXITCODE -ne 0) {",
    "  exit 1",
    "}",
    "Remove-Item $out",
  ].join("\n");
  assert.deepEqual(commands(script), ["tool test --all"]);
  assert.deepEqual(blocked(script), []);
});

test("parseScript：コマンドだが手元で同じ意味にならないものは、捨てずに理由を付ける", () => {
  const script = [
    "out=result.txt",
    'tool test > "$out"',
    'tool upload "$GITHUB_SHA"',
    "if true; then",
    "  tool inner",
    "fi",
    "for f in a b; do tool each $f; done",
    "tool last",
  ].join("\n");
  assert.deepEqual(blocked(script), [
    'tool test > "$out"',
    'tool upload "$GITHUB_SHA"',
    "tool inner",
    "for f in a b; do tool each $f; done",
  ]);
  assert.deepEqual(commands(script), ["tool last"], "まとまりを抜けた後のコマンドは、また読む");
});

test("parseScript：cd の後のコマンドには動かす場所を付け、行き先が決まらなければ理由を付ける", () => {
  assert.deepEqual(commands("tool a\ncd app\ntool b\ncd ../web\ntool c"), [
    "tool a",
    "[app] tool b",
    "[app/../web] tool c",
  ]);
  assert.deepEqual(blocked('cd "$ROOT"\ntool b'), ["tool b"]);
});

test("parseScript：閉じない引用符があっても、後の行を飲み込まない", () => {
  assert.deepEqual(commands("echo it's fine\ntool a"), ["tool a"]);
});
