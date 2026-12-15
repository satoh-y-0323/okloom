/**
 * API の E2E の証拠（HTTP のリクエストと応答の記録）を見分ける（M7 #232）。
 *
 * 形は HTTP の記録の標準形式 HAR（HTTP Archive 1.2。拡張子 `.har`）。`log.entries` の各項目が
 * `request.method`・`request.url`・`response.status` を持つものだけを応答の記録とみなし、
 * リクエストの数と状態コードの内訳を数える。読めないもの・形の違うものは応答の記録として扱わない
 * （ほかの証拠と同じく数には入る）。
 */

export const HAR_EXTENSION = ".har";

/** 応答の記録の要約 */
export type HttpSummary = {
  readonly requests: number;
  /** 状態コード（文字列）ごとの数。状態コードの小さい順 */
  readonly statuses: Readonly<Record<string, number>>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** HAR の文を読み、応答の記録として要約する。HAR の形でなければ null */
export function summarizeHar(text: string): HttpSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.log) || !Array.isArray(parsed.log.entries)) {
    return null;
  }
  const counts = new Map<number, number>();
  for (const entry of parsed.log.entries) {
    if (!isRecord(entry) || !isRecord(entry.request) || !isRecord(entry.response)) return null;
    const { method, url } = entry.request;
    const { status } = entry.response;
    if (typeof method !== "string" || typeof url !== "string") return null;
    if (typeof status !== "number" || !Number.isInteger(status)) return null;
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const statuses: Record<string, number> = {};
  for (const status of [...counts.keys()].sort((a, b) => a - b)) {
    statuses[String(status)] = counts.get(status) ?? 0;
  }
  return { requests: parsed.log.entries.length, statuses };
}

/** 要約を 1 行の文にする（例：`リクエスト 5 件（200×3・404×2）`） */
export function formatHttpSummary(summary: HttpSummary): string {
  const parts = Object.entries(summary.statuses).map(([status, n]) => `${status}×${n}`);
  return parts.length === 0
    ? `リクエスト ${summary.requests} 件`
    : `リクエスト ${summary.requests} 件（${parts.join("・")}）`;
}
