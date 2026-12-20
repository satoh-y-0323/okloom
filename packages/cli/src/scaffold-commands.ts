/**
 * 作業役が書く、骨組みの setup・check・E2E のコマンドの宣言（プロジェクトの直下の `okloom-commands.json`。
 * docs/decisions.md「#346」）。`.okloom/` は Okloom の設定として検証ゲートと hook がいつも守るので、その外に置く。
 *
 * Okloom が道具を知らない言語（stack.json の ecosystem `other` や、同梱のパックのないパッケージマネージャ）では、コマンドの
 * 発見がコマンドを見つけられない。そこで作業役が、公式のページで調べたコマンドを出典の URL と取得日と一緒にここに書く。
 * コマンドの発見（command-discovery.ts）は、ほかの場所で何も見つからなかった段にだけ、ここのコマンドを候補にする
 * （出どころの種類 `declared`）。作業役が書いたコマンドなので、評価役が本当に型・lint・テストと E2E を動かしているかを
 * 判定し、骨組みの PR では「未確認」として人に回す
 *
 * 形：
 * ```json
 * {
 *   "version": 1,
 *   "setup": [{ "command": "go mod download", "sources": [{ "url": "https://…", "title": "…", "retrievedAt": "2026-12-21" }] }],
 *   "check": [{ "command": "…", "sources": [ … ] }],
 *   "e2e": [{ "command": "…", "sources": [ … ] }]
 * }
 * ```
 */

/** プロジェクトのディレクトリからの置き場所 */
export const SCAFFOLD_COMMANDS_FILE = "okloom-commands.json";

export const DECLARED_STAGES = ["setup", "check", "e2e"] as const;
export type DeclaredStage = (typeof DECLARED_STAGES)[number];

export type DeclaredSource = {
  readonly url: string;
  readonly title: string;
  readonly retrievedAt: string;
};

export type DeclaredCommand = {
  readonly command: string;
  readonly sources: readonly DeclaredSource[];
};

export type DeclaredCommands = Readonly<Record<DeclaredStage, readonly DeclaredCommand[]>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** JSON の文字を読み、形を確かめる。違えば、どこが違うかを返す */
export function parseScaffoldCommands(
  text: string,
):
  | { readonly ok: true; readonly value: DeclaredCommands }
  | { readonly ok: false; readonly reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, reason: `JSON として読めません（${(error as Error).message}）` };
  }
  if (!isObject(value) || value.version !== 1) {
    return { ok: false, reason: "version が 1 のオブジェクトではありません" };
  }
  const out: Record<DeclaredStage, DeclaredCommand[]> = { setup: [], check: [], e2e: [] };
  for (const stage of DECLARED_STAGES) {
    const list = value[stage];
    if (!Array.isArray(list)) return { ok: false, reason: `${stage} が配列ではありません` };
    for (const [i, entry] of list.entries()) {
      const at = `${stage}[${i}]`;
      if (!isObject(entry) || !nonEmpty(entry.command)) {
        return { ok: false, reason: `${at}.command が空でない文字列ではありません` };
      }
      if (/[\r\n]/.test(entry.command)) {
        return { ok: false, reason: `${at}.command が 1 行ではありません` };
      }
      if (!Array.isArray(entry.sources) || entry.sources.length === 0) {
        return { ok: false, reason: `${at}.sources に出典が 1 つもありません` };
      }
      const sources: DeclaredSource[] = [];
      for (const [j, source] of entry.sources.entries()) {
        const sat = `${at}.sources[${j}]`;
        if (
          !isObject(source) ||
          !nonEmpty(source.url) ||
          !/^https:\/\/[^\s]+$/.test(source.url) ||
          !nonEmpty(source.title) ||
          !nonEmpty(source.retrievedAt) ||
          !/^\d{4}-\d{2}-\d{2}$/.test(source.retrievedAt)
        ) {
          return {
            ok: false,
            reason: `${sat} は https の url・title・retrievedAt（YYYY-MM-DD）を持つオブジェクトではありません`,
          };
        }
        sources.push({ url: source.url, title: source.title, retrievedAt: source.retrievedAt });
      }
      out[stage].push({ command: entry.command.trim(), sources });
    }
  }
  return { ok: true, value: out };
}

/** 出典を 1 行の根拠の文にする */
export function declaredDetail(command: DeclaredCommand): string {
  return `作業役が書いたコマンド（出典: ${command.sources.map((s) => `${s.url}（${s.retrievedAt} 取得）`).join("・")}）`;
}
