/**
 * テスト用の偽の時計（#242）。時刻は sleep を呼んだときだけ、待った分だけ進む。時間の上限を確かめるテストが、
 * 実際の時間を使わず、実行環境の速さに左右されずに同じ結果になる
 */
import type { Clock } from "../clock.ts";

export type FakeClock = Clock & {
  /** sleep で待った回数 */
  readonly sleeps: () => number;
};

export function fakeClock(startMs = 0): FakeClock {
  let now = startMs;
  let sleeps = 0;
  return {
    now: () => now,
    sleep: async (ms) => {
      sleeps += 1;
      now += ms;
      // ほかの処理（ファイルの印を消すなど）が動けるよう、1 回だけ処理を譲る
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    sleeps: () => sleeps,
  };
}
