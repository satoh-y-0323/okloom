/**
 * テストで「何が起きたか・いまどの状態か」を待つ道具（#242）。テストは決まった時間だけ待ってから結果を見ず、
 * 出来事（ファイルができる・プロセスが終わる・表示が出る）か状態を待つ。上限（limitMs）は、待つものが
 * 起きなかったときに抜け出すための安全の上限で、合否を時間で決めるものではない。
 */
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

/** 状態を確かめ直す間隔。短いほど早く気づくだけで、合否には効かない */
const POLL_MS = 20;

/** cond が真になるまで待つ。limitMs（安全の上限）を過ぎたら、what を書いて落とす */
export async function waitUntil(
  what: string,
  cond: () => boolean,
  limitMs = 60_000,
  detail: () => string = () => "",
): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!cond()) {
    // 説明は、OS の一覧を読むなど重いことがあるので、落とすときだけ作る
    if (Date.now() >= deadline) assert.fail(`${what}を待ちきれませんでした\n${detail()}`);
    await sleep(POLL_MS);
  }
}

/** PID のプロセスが動いているか。権限がなくて確かめられないもの（EPERM）は動いていると数える */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
