/**
 * 作業役と評価役の起動の直前に、サンドボックスの外で claude のログインを更新する
 * （docs/decisions.md「サンドボックスで書ける場所の絞り込み」）。
 *
 * enforce のサンドボックスの中では、claude はログインの更新を保存できない。外で短い `claude -p` を 1 回動かすと、
 * 更新が要るときは claude が自分で更新して保存する。更新が要るかは claude に任せ、Okloom は資格情報も期限も読まない。
 *
 * - 外で動くので、渡すのは決まった文だけにする。ツール・MCP・プラグイン・スキル・利用者とプロジェクトの設定・hook・
 *   CLAUDE.md は効かせない（claude.ts の sealed）
 * - 動かす場所は、サンドボックスの中から書けない置き場所に毎回作る空のディレクトリ
 * - API キーなど、claude.ai のログインでない認証なら動かさない（`claude auth status` の authMethod で見分ける）
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readAuthMethod, runClaude } from "./claude.ts";
import { evaluatorEnv } from "./evaluator.ts";

/** 外で動かす依頼。Issue やリポジトリの中身を足さない */
export const LOGIN_REFRESH_PROMPT = "ok とだけ答えてください。";
export const LOGIN_REFRESH_SYSTEM_PROMPT = "ok とだけ答える。";
/** 小さいモデル（claude の別名） */
export const LOGIN_REFRESH_MODEL = "haiku";
/** 止まったときに抜け出すための安全の上限 */
export const LOGIN_REFRESH_TIMEOUT_MS = 2 * 60_000;

export type LoginRefreshRole = "worker" | "evaluator";

/** run.json の loginRefreshes の 1 件 */
export type LoginRefreshRecord = {
  /** どの起動の前か */
  readonly before: LoginRefreshRole;
  readonly attempt: number;
  /** ok：動かした。failed：動かしたが失敗した（reason に理由）。skipped：更新の要らない認証なので動かさなかった */
  readonly status: "ok" | "failed" | "skipped";
  /** failed なら claude.ts の失敗の種類。ほかは null */
  readonly kind: string | null;
  readonly reason: string | null;
  readonly durationMs: number;
  /** claude が返した費用（USD）。返さなかったら null */
  readonly costUsd: number | null;
};

export type LoginRefresh = {
  readonly record: LoginRefreshRecord;
  /** ログインしていないので、作業役か評価役を起動しても動かない */
  readonly notLoggedIn: boolean;
};

export async function refreshLogin(options: {
  readonly before: LoginRefreshRole;
  readonly attempt: number;
  /** 空のディレクトリを作る、サンドボックスの中から書けない置き場所（worktree の置き場所） */
  readonly parentDir: string;
  /** 作業役と評価役に渡すものと同じ環境。hook の見分けの変数は除いて渡す */
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxBudgetUsd?: number;
}): Promise<LoginRefresh> {
  const startedAt = Date.now();
  const parent = realpathSync.native(options.parentDir);
  const cwd = mkdtempSync(join(parent, "login-"));
  // 親のディレクトリの git のリポジトリは見せない
  const env = { ...evaluatorEnv(options.env), GIT_CEILING_DIRECTORIES: parent };
  const done = (
    fields: Pick<LoginRefreshRecord, "status" | "kind" | "reason" | "costUsd">,
  ): LoginRefreshRecord => ({
    before: options.before,
    attempt: options.attempt,
    ...fields,
    durationMs: Date.now() - startedAt,
  });
  try {
    const method = readAuthMethod({ cwd, env });
    if (method !== null && method !== "claude.ai" && method !== "none") {
      const reason = `claude.ai のログインではない認証（${method}）なので、更新は要りません`;
      return {
        record: done({ status: "skipped", kind: null, reason, costUsd: null }),
        notLoggedIn: false,
      };
    }
    const run = await runClaude({
      cwd,
      env,
      prompt: LOGIN_REFRESH_PROMPT,
      sealed: { systemPrompt: LOGIN_REFRESH_SYSTEM_PROMPT },
      model: LOGIN_REFRESH_MODEL,
      effort: "low",
      timeoutMs: Math.min(options.timeoutMs ?? Infinity, LOGIN_REFRESH_TIMEOUT_MS),
      ...(options.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: options.maxBudgetUsd }),
    });
    const costUsd = run.output?.costUsd ?? null;
    if (run.ok) {
      return {
        record: done({ status: "ok", kind: null, reason: null, costUsd }),
        notLoggedIn: false,
      };
    }
    return {
      record: done({ status: "failed", kind: run.kind, reason: run.reason, costUsd }),
      // 認証の種類を読めなかったときは、設定ファイルの API キーなどで動く claude かもしれないので、起動に任せる
      notLoggedIn: run.kind === "not_logged_in" && method !== null,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
