// Claude Code の PreToolUse hook から `node` で直接動かす入口。標準入力の JSON を判定処理に渡し、結果の JSON を標準出力に書く。
// 判定処理は ../lib/pre-tool-use-hook.ts。作業役か評価役として動いているのに判定処理が例外で落ちたら、止める側に倒す。

import { readFileSync } from "node:fs";
import { searchProgramsInPathOnly } from "../lib/git.ts";
import { isGuarded } from "../lib/hook-common.ts";
import { runPreToolUseHook } from "../lib/pre-tool-use-hook.ts";

searchProgramsInPathOnly();

let output: unknown;
try {
  const text = readFileSync(0, "utf8");
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    input = undefined;
  }
  output = runPreToolUseHook(input, { env: process.env });
} catch (error) {
  output = !isGuarded(process.env)
    ? {}
    : {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: `Okloom の PreToolUse hook が判定の途中で失敗したので止めました: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
}
if (typeof output === "object" && output !== null && Object.keys(output).length > 0) {
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
