// 時間と出力の量の上限を付けて、コマンドを shell で 1 つ動かす（Stop hook の check。docs/decisions.md「#410」「#441」）。
//
// spawnSync の timeout はシェルだけを止め、その子孫（テストの道具など）を残す。ここでは検証ゲート
// （packages/cli/src/gate.ts の executeCommand）と同じ処理（bounded-child.ts）で、子孫ごと止める。
// 止めきれなかったものは、作業役の claude が終わった後に、ランナーの後始末（leftover-processes.ts）が止める。

import { spawn } from "node:child_process";
import { type BoundedEnd, type Bounds, boundChild, boundNote } from "./bounded-child.ts";

/** 出力の種類ごとに持っておく末尾の量（バイト）。使うのは末尾だけなので、長い出力をすべては持たない */
const OUTPUT_KEEP_BYTES = 1024 * 1024;

export type LimitedResult = BoundedEnd & {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
};

/** 末尾だけを持つ */
function tailKeeper(): { push: (chunk: Buffer) => void; bytes: () => Buffer } {
  let chunks: Buffer[] = [];
  let bytes = 0;
  return {
    push: (chunk) => {
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > OUTPUT_KEEP_BYTES * 2) {
        const kept = Buffer.concat(chunks).subarray(-OUTPUT_KEEP_BYTES);
        chunks = [kept];
        bytes = kept.length;
      }
    },
    bytes: () => Buffer.concat(chunks),
  };
}

/** コマンドを shell で動かし、終わるか、上限で子孫ごと止めるまで待つ */
export async function runLimited(
  command: string,
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  } & Pick<Bounds, "maxOutputBytes" | "drainMs" | "graceMs">,
): Promise<LimitedResult> {
  const { cwd, env, ...bounds } = options;
  const child = spawn(command, {
    cwd,
    env,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    // プロセスグループごと止めるため
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  const stdout = tailKeeper();
  const stderr = tailKeeper();
  const end = await boundChild(child, {
    ...bounds,
    onStdout: stdout.push,
    onStderr: stderr.push,
  });
  const note = boundNote(end, bounds);
  if (note !== null) stderr.push(Buffer.from(`\n(${note})\n`));
  return { ...end, stdout: stdout.bytes(), stderr: stderr.bytes() };
}
