/**
 * 環境のせいで続けて失敗する Issue の隔離（docs/decisions.md「M2 #60」）。
 *
 * 作業役か評価役の claude が環境のせい（`ENVIRONMENT_FAILURE_KINDS`）で動けなかった実行は、Issue を
 * 人に回さずに取り込む前に戻す（run.json の status は returned、理由は environmentFailure）。
 * 同じ Issue の実行が、前に隔離した実行より後で、続けて `QUARANTINE_AFTER` 回、異常終了か壊れた出力
 * （`QUARANTINE_KINDS`）で戻ったら、隔離のラベル（github.ts の LABEL_QUARANTINED）を付けて取り込まなくする。
 * 人がラベルを外すと、次の `okloom run` でまた取り込む。
 *
 * claude が無い・未ログイン・入っている okloom のプラグインが古いのは、Issue ではなく機械の問題で、どの Issue でも同じく失敗する。隔離しても
 * 直らず、Issue を 1 件ずつ隔離していくだけなので、戻すが数えない。
 *
 * 作業役の起動の前に Okloom が worktree で動かす設定の setup のコマンドが落ちた実行（`SETUP_FAILURE_KIND`）も、
 * 作業役を起動せず、試行も使わずに同じく戻し、隔離の回数に数える（docs/decisions.md「M4 #152」）。
 */

import { LABEL_QUARANTINED } from "./forge.ts";
import type { RunRecord } from "./records.ts";
import { redactBeforeCut } from "./redact.ts";

/** Issue を人に回さずに戻す、claude の失敗の種類（claude.ts の ClaudeFailureKind） */
export const ENVIRONMENT_FAILURE_KINDS: readonly string[] = [
  "not_found",
  "not_logged_in",
  "plugin_outdated",
  "crashed",
  "invalid_output",
];

/** 作業役の起動の前の setup のコマンドが落ちた（失敗した役は setup。M4 #152） */
export const SETUP_FAILURE_KIND = "setup_failed";

/** サンドボックスの依存のキャッシュの置き場所を用意できなかった（sandbox-cache.ts の CacheUnusableError。#420） */
export const CACHE_FAILURE_KIND = "sandbox_cache_unusable";

/** コマンドの出力のログを書けなかった（safe-write.ts の LogWriteError。#461） */
export const LOG_FAILURE_KIND = "log_unwritable";

/** 同じ実行の中で使えていたサンドボックスを使えなくなった（sandbox.ts の SandboxLostError。#461） */
export const SANDBOX_LOST_KIND = "sandbox_lost";

/** 隔離の回数に数える種類 */
export const QUARANTINE_KINDS: readonly string[] = [
  "crashed",
  "invalid_output",
  SETUP_FAILURE_KIND,
  CACHE_FAILURE_KIND,
  LOG_FAILURE_KIND,
  SANDBOX_LOST_KIND,
];

/** この回数続けて戻ったら隔離する */
export const QUARANTINE_AFTER = 2;

export function isEnvironmentFailureKind(kind: string): boolean {
  return ENVIRONMENT_FAILURE_KINDS.includes(kind);
}

/**
 * Issue の実行を新しい順に見て、隔離の回数に数える種類で戻った実行が続く数。
 * 隔離した実行（quarantined）か、それ以外の結末の実行に当たったら止める。runs は開始時刻の順
 * （records.ts の readRunRecords の順）
 */
export function consecutiveEnvironmentFailures(
  runs: readonly RunRecord[],
  issueNumber: number,
): readonly RunRecord[] {
  const counted: RunRecord[] = [];
  for (const run of [...runs].reverse()) {
    if (run.issue.number !== issueNumber) continue;
    if (run.quarantined) break;
    if (run.environmentFailure === null || !QUARANTINE_KINDS.includes(run.environmentFailure.kind))
      break;
    counted.push(run);
  }
  return counted.reverse();
}

/** 隔離するか。戻した実行（この実行を含む）が続けて QUARANTINE_AFTER 回以上なら true */
export function shouldQuarantine(runs: readonly RunRecord[], issueNumber: number): boolean {
  return consecutiveEnvironmentFailures(runs, issueNumber).length >= QUARANTINE_AFTER;
}

const ROLE_LABELS = { worker: "作業役", evaluator: "評価役", setup: "setup" } as const;

/** 隔離したときの Issue のコメント。runs は数えた実行（古い順） */
export function formatQuarantineComment(runs: readonly RunRecord[]): string {
  const lines = [
    `Okloom はこの Issue を隔離しました。claude か setup のコマンドが環境のせいで ${runs.length} 回続けて最後まで動かなかったためです。\`${LABEL_QUARANTINED}\` が付いている間は取り込みません。`,
    "",
    "| 実行 ID | 開始 | 止まった役 | 種類 | 理由 |",
    "|---|---|---|---|---|",
  ];
  for (const run of runs) {
    const failure = run.environmentFailure;
    if (failure === null) continue;
    const reason = redactBeforeCut(failure.reason)
      .replaceAll("|", "\\|")
      .replace(/\r?\n/g, " ")
      .slice(0, 300);
    lines.push(
      `| \`${run.runId}\` | ${run.startedAt} | ${ROLE_LABELS[failure.role]} | \`${failure.kind}\` | ${reason} |`,
    );
  }
  lines.push(
    "",
    "claude の版・ログイン・ネットワーク・機械の資源（メモリやディスク）と、設定の setup のコマンドが手元で通るか（依存の取得・lock ファイル）を確かめてください。各回の記録は、git の共通ディレクトリの下の `okloom/runs/<実行 ID>/`（`worker-<n>.json`・`evaluator-<n>/claude.json`・`setup/setup-<n>.log`）にあります。",
    "",
    `直したら \`${LABEL_QUARANTINED}\` ラベルを外してください。次の \`okloom run\` でベースの最新から取り込み直します。すぐにやり直すときは \`okloom retry <実行 ID>\` を使えます。`,
  );
  return lines.join("\n");
}
