/**
 * 時計。時間の上限（安全のための上限）まで待つ処理に渡し、テストでは偽の時計（testing/fake-clock.ts）に
 * 差し替える。合否や次の動きは出来事と状態で決め、時計は「上限を過ぎたか」と「次に確かめるまで待つ」だけに使う（#242）
 */
export type Clock = {
  /** いまの時刻（ミリ秒） */
  now(): number;
  /** ms だけ待つ */
  sleep(ms: number): Promise<void>;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
