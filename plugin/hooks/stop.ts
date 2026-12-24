// Claude Code の Stop hook から `node` で直接動かす入口。標準入力の JSON を判定処理に渡し、結果の JSON を標準出力に書く。
// 判定処理は ../lib/stop-hook.ts。

import { readFileSync } from "node:fs";
import { searchProgramsInPathOnly } from "../lib/git.ts";
import { runStopHook } from "../lib/stop-hook.ts";

searchProgramsInPathOnly();

const text = readFileSync(0, "utf8");
let input: unknown;
try {
  input = JSON.parse(text);
} catch {
  input = undefined;
}
const output = await runStopHook(input, { env: process.env });
if (Object.keys(output).length > 0) process.stdout.write(`${JSON.stringify(output)}\n`);
