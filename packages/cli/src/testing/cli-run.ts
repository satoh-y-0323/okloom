/**
 * テストが起動したコマンド（ビルドした CLI など）の結果を、確かめが合わなかったときの失敗の文に載せる形にする（Issue #246）。
 *
 * 落ちたテストは、やり直して通さず、落ちた実行の記録で原因を調べる（docs/decisions.md「M7 #242」）。そのために、
 * 終了コードやエラー出力の一部だけでなく、終了コード・シグナル・起動のエラー・かかった時間・標準出力・エラー出力と、
 * 呼ぶ側が足す記録（偽の gh の呼び出しなど）をまとめて失敗の文に入れる。
 */
import type { SpawnSyncReturns } from "node:child_process";

/** 長い出力は先頭と末尾を残す。CI の記録が読めなくなるほど長くしない */
const MAX_SECTION = 8000;

function clip(text: string): string {
  if (text.length <= MAX_SECTION) return text;
  const half = MAX_SECTION / 2;
  return `${text.slice(0, half)}\n…（${text.length - MAX_SECTION} 文字を省略）…\n${text.slice(-half)}`;
}

function section(title: string, text: string | null | undefined): string {
  const body = text === null || text === undefined || text === "" ? "（空）" : clip(text);
  return `--- ${title} ---\n${body}`;
}

export type RunDescription = {
  /** 起動したもの（例：`okloom security GHSA-… --preserve --run`） */
  readonly command: string;
  readonly result: SpawnSyncReturns<string>;
  /** 起動から終わるまでの時間。合否には使わず、原因を調べる材料にだけする */
  readonly elapsedMs?: number;
  /** ほかに載せる記録（見出し → 中身） */
  readonly extra?: Readonly<Record<string, string>>;
};

/** 起動した結果を、失敗の文に載せる複数行の文にする */
export function describeRun(run: RunDescription): string {
  const { result } = run;
  const head = [
    `起動: ${run.command}`,
    `終了コード: ${result.status ?? "なし"}`,
    `シグナル: ${result.signal ?? "なし"}`,
    `起動のエラー: ${result.error === undefined ? "なし" : String(result.error)}`,
    ...(run.elapsedMs === undefined ? [] : [`かかった時間: ${Math.round(run.elapsedMs)} ms`]),
  ];
  return [
    "",
    ...head,
    section("標準出力", result.stdout),
    section("エラー出力", result.stderr),
    ...Object.entries(run.extra ?? {}).map(([title, text]) => section(title, text)),
  ].join("\n");
}
