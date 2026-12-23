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

test("parseScript：値の分からない変数を使うコマンドは、代入がなくても理由を付ける（どのシェルにもある変数は通す）", () => {
  const script = [
    'tool test -p "$PACKAGE"',
    'tool test ${TARGET:+--only "$TARGET"}',
    "tool test $env:FEATURE",
    "tool test %FEATURE%",
    'tool test "$@"',
    "tool test --out \"$HOME/out\" --only '$1' --price \\$5",
    "tool log --format=%H%n%s",
  ].join("\n");
  assert.deepEqual(blocked(script), [
    'tool test -p "$PACKAGE"',
    'tool test ${TARGET:+--only "$TARGET"}',
    "tool test $env:FEATURE",
    "tool test %FEATURE%",
    'tool test "$@"',
  ]);
  assert.deepEqual(commands(script), [
    "tool test --out \"$HOME/out\" --only '$1' --price \\$5",
    "tool log --format=%H%n%s",
  ]);
});

test("parseScript：case の見出しは断片にし、中のコマンドは捨てずに理由を付ける", () => {
  const script = [
    'case "$COUNT" in',
    "  ''|*[!0-9]*|0*)",
    "    echo bad >&2",
    "    exit 1",
    "    ;;",
    "  (a | b) tool one ;;",
    '  "x y")',
    "    tool two $(tool name)",
    "    ;;",
    "  *) ;;",
    "esac",
    "case $OS in linux) tool three ;; esac",
    "tool last (all)",
  ].join("\n");
  assert.deepEqual(blocked(script), [
    "tool one",
    "tool two $(tool name)",
    "case $OS in linux) tool three ;; esac",
  ]);
  assert.deepEqual(commands(script), ["tool last (all)"], "esac の後は、また読む");
});
