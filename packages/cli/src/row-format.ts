/**
 * 組織のダッシュボードに送る行（run-rows.ts・eval-rows.ts）と集計（summary.ts）に共通の形。ほかのファイルを読み込まない
 * （run.ts から始まる循環の中でも、先に使えるようにするため）。
 */

/** Okloom の版 */
export const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$/;
/** リポジトリ（`<ホスト>/<パス>`） */
export const REPOSITORY =
  /^[a-z0-9](?:[a-z0-9.-]{0,252})(?::\d{1,5})?(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}){1,21}$/;

/** JSON Lines を 1 行ずつ確かめて読む。読めない行は、行の番号と理由を返す */
export function decodeLines<T>(
  text: string,
  problemOf: (value: unknown) => string | null,
): { readonly rows: readonly T[]; readonly problems: readonly string[] } {
  const rows: T[] = [];
  const problems: string[] = [];
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      problems.push(`${index + 1} 行目: JSON として読めません`);
      return;
    }
    const problem = problemOf(value);
    if (problem === null) rows.push(value as T);
    else problems.push(`${index + 1} 行目: ${problem}`);
  });
  return { rows, problems };
}
