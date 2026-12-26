/**
 * 終わるのを待つのをやめた処理（srt の片付け）が残っているときに、CLI を終わらせる（docs/decisions.md「#461」）。
 * 残った処理は待ち受けやタイマーを持っていることがあり、終了コードを決めただけではプロセスが終わらない
 */
let leftOpen = false;

/** 待つのをやめた処理が残っている */
export function markLeftOpen(): void {
  leftOpen = true;
}

/** 待つのをやめた処理が残っているか */
export function hasLeftOpen(): boolean {
  return leftOpen;
}

/** 残っていれば、決めた終了コード（process.exitCode）で、出力を書き終えてから終える。残っていなければ何もしない */
export function exitIfLeftOpen(): void {
  if (!leftOpen) return;
  process.stdout.write("", () => process.stderr.write("", () => process.exit()));
}
