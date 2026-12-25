/**
 * ランナーの git が一時的に使うファイル（index・差分を出すリポジトリなど）の置き場所（docs/decisions.md「#446」）。
 *
 * git の共通ディレクトリの下の `okloom/tmp/` に、起動ごとに名前が乱数のディレクトリを作る。ここはサンドボックスの中から
 * 書けない。名前の前半は持ち主の PID と機械の印で、途中で止まって残ったものは、次に使う okloom と `okloom clean` が消す
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { isProcessAlive } from "./liveness.ts";
import { mkdirPrivate } from "./private-dir.ts";
import { makeDirInside, realRoot } from "./safe-write.ts";

const SCRATCH_DIR = "tmp";

export type Scratch = { readonly dir: string; readonly close: () => void };

/** Linux の、起動ごとの ID と PID の名前空間。コンテナーなど、名前の同じ機械でも PID の指すものが違う所を見分ける */
function linuxMarks(): string[] {
  if (process.platform !== "linux") return [];
  return [
    () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    () => readlinkSync("/proc/self/ns/pid"),
  ].map((read) => {
    try {
      return read();
    } catch {
      return "";
    }
  });
}

/** この機械の印。同じ機械でも、PID の分かれる所（Windows とその中の Linux・コンテナー）は別にする */
const hostMark = (): string =>
  createHash("sha256")
    .update([process.platform, hostname(), ...linuxMarks()].join(" "))
    .digest("hex")
    .slice(0, 8);

/** 片付けを済ませた置き場所。1 つの起動で 1 回だけ片付ける */
const swept = new Set<string>();

/** 置き場所を用意し、そのパスを返す。commonDir は git の共通ディレクトリ */
export function scratchRoot(commonDir: string): string {
  const okloom = join(commonDir, "okloom");
  mkdirPrivate(okloom);
  // okloom を利用者が別の場所へのリンクにしていれば、それに従う
  const root = makeDirInside(realRoot(okloom), SCRATCH_DIR);
  if (process.platform !== "win32") chmodSync(root, 0o700);
  if (!swept.has(root)) {
    swept.add(root);
    sweep(root);
  }
  return root;
}

/** 持ち主が止まったものを消す。別の機械のものと、消せないものは残す */
function sweep(root: string): void {
  for (const name of readdirSync(root)) {
    const [, pid, host] = /^(\d+)-([0-9a-f]{8})-/.exec(name) ?? [];
    if (pid === undefined || host !== hostMark()) continue;
    // この起動はまだ何も作っていないので、同じ PID のものは前の起動の残り
    if (Number(pid) !== process.pid && isProcessAlive(Number(pid))) continue;
    try {
      // root は確かめた場所で、name はその中の名前。リンクなら、リンクだけが消える
      rmSync(join(root, name), { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 使われているなど。次に片付ける
    }
  }
}

/** 一時ディレクトリを作る。使い終わったら close で消す */
export function openScratch(commonDir: string): Scratch {
  const dir = mkdtempSync(join(scratchRoot(commonDir), `${process.pid}-${hostMark()}-`));
  return {
    dir,
    close: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // 残っても、次の起動が片付ける
      }
    },
  };
}
