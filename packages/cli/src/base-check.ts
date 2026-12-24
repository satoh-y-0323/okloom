/**
 * 作業役を起動する前の、ベースのコミットの check（docs/decisions.md「#321」）。
 *
 * setup が通った後、作業役の起動の前に、ベースのコミットの worktree で設定の check のコマンドを順に動かす。落ちたら
 * 作業役を起動せずに人に回す（needs_human。環境の失敗や隔離には数えない）。ベースの手落ちは、作業役が直せない
 * （保護されたパス・Issue の範囲の外）ことが多く、何回やり直しても合格しないまま作業役の費用を使うため。
 *
 * - E2E は動かさない（時間がかかり、ベースの E2E はゲートと Stop hook が見る）
 * - 設定の modes.check が off なら動かさない。observe なら動かして記録するが、落ちても止めない
 * - check に本番に触れるコマンドがあれば、動かさずに人に回す（ゲートと同じ字句の判定）
 * - 意図してベースが落ちている Issue は、人がラベル `okloom:base-failing-ok`（forge.ts の LABEL_BASE_FAILING_OK）を
 *   付けたときだけ飛ばす。付けた最後の出来事の人が、人のアカウントで書き込み権限を持つときだけ効く。お試しモードには
 *   飛ばす明示がない（いつも確かめる）。評価セットの事例は case.json のタグ `base-failing-ok` で飛ばす
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { commandTimeoutText, type Mode, type OkloomConfig } from "./config.ts";
import { type Forge, ForgeError, LABEL_BASE_FAILING_OK, LABEL_NEEDS_HUMAN } from "./forge.ts";
import { executeCommand } from "./gate.ts";
import { systemFallbackEncoding } from "./output-encoding.ts";
import { productionCommandsIn } from "./production-commands.ts";
import { deniedCounts, type SandboxSession } from "./sandbox.ts";
import { TRUSTED_PERMISSIONS, userNameCheck } from "./trust.ts";

/** ベースの check のログを置く、実行記録の置き場所の中のディレクトリ */
export const BASE_CHECK_LOG_DIR = "base-check";

/** 評価セットの事例で、ベースの check を飛ばすタグ（eval-set.ts の tags） */
export const BASE_FAILING_OK_TAG = "base-failing-ok";

export const BASE_CHECK_STATUSES = ["passed", "failed", "skipped"] as const;
export type BaseCheckStatus = (typeof BASE_CHECK_STATUSES)[number];

/** ベースで動かした check のコマンド 1 つ */
export type BaseCheckCommand = {
  readonly command: string;
  /** 終了コード。時間切れ・起動できなかった・シグナルで終わったときは null */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** 実行記録の置き場所からの相対のパス（例：base-check/check-1.log） */
  readonly log: string;
};

/** run.json の baseCheck（#321 で足した項目） */
export type BaseCheckRecord = {
  readonly status: BaseCheckStatus;
  /** 動かしたときの設定の modes.check */
  readonly mode: Mode;
  readonly durationMs: number;
  /** 動かしたコマンド。落ちたら、落ちたコマンドまで */
  readonly commands: readonly BaseCheckCommand[];
  /** 飛ばす明示をした人（ラベルを付けた人のログイン名か、評価セットのタグ）。明示で飛ばしたのでなければ null */
  readonly skippedBy: string | null;
  /** 落ちた・飛ばした理由の 1 文。通ったなら null */
  readonly reason: string | null;
  /**
   * enforce のサンドボックスの中で落ちたときに止めた操作（#372 で足した項目。古い記録にはない）。あれば、ベースが
   * 壊れているのではなく、コマンドがサンドボックスの中で動かないだけかもしれない
   */
  readonly sandbox?: {
    readonly deniedHosts: readonly string[];
    readonly deniedWrites: number;
  };
};

/** 飛ばす明示の判定の結果 */
export type BaseCheckSkip = {
  /** 飛ばすなら、明示した人（ログイン名かタグの説明）。飛ばさないなら null */
  readonly by: string | null;
  /** ラベルが付いていたのに効かせなかった理由。なければ null */
  readonly ignored: string | null;
};

/**
 * Issue に付いた `okloom:base-failing-ok` が効くかを決める。ラベルを付けた最後の出来事の人が、人のアカウントで
 * 書き込み権限を持つときだけ飛ばす。読めない・権限がないときは確かめる（止める側に倒す）
 */
export function judgeBaseCheckLabel(
  forge: Pick<Forge, "labelEvents" | "permissionOf" | "isUserName">,
  issue: { readonly number: number; readonly labels: readonly string[] },
): BaseCheckSkip {
  if (!issue.labels.includes(LABEL_BASE_FAILING_OK)) return { by: null, ignored: null };
  try {
    return judgeLabelEvents(forge, issue.number);
  } catch (error) {
    if (!(error instanceof ForgeError)) throw error;
    return {
      by: null,
      ignored: `${LABEL_BASE_FAILING_OK} を付けた人を読めませんでした: ${error.message}`,
    };
  }
}

function judgeLabelEvents(
  forge: Pick<Forge, "labelEvents" | "permissionOf" | "isUserName">,
  number: number,
): BaseCheckSkip {
  const last = forge.labelEvents(number, LABEL_BASE_FAILING_OK).at(-1);
  if (last === undefined) {
    return { by: null, ignored: `${LABEL_BASE_FAILING_OK} を付けた人がわかりません` };
  }
  const actor = last.actor;
  if (
    actor === null ||
    actor.type !== "User" ||
    actor.login === null ||
    !userNameCheck(forge)(actor.login)
  ) {
    return {
      by: null,
      ignored:
        `${LABEL_BASE_FAILING_OK} を付けたのが人のアカウントではありません（${actor?.type ?? "不明"} ${actor?.login ?? ""}）`.trimEnd(),
    };
  }
  const permission = forge.permissionOf(actor.login);
  if (!TRUSTED_PERMISSIONS.has(permission)) {
    return {
      by: null,
      ignored: `${LABEL_BASE_FAILING_OK} を付けた ${actor.login} に書き込み権限がありません（${permission}）`,
    };
  }
  return { by: actor.login, ignored: null };
}

/** ベースの check の結果。stop が true なら、作業役を起動せずに人に回す */
export type BaseCheckOutcome = { readonly record: BaseCheckRecord; readonly stop: boolean };

/**
 * ベースのコミットの worktree のプロジェクトのディレクトリ（workDir）で、設定の check のコマンドを順に動かす。
 * 文字コードの読み分けは setup と同じ。skippedBy があれば動かさない
 */
export async function runBaseCheck(options: {
  readonly config: OkloomConfig;
  readonly workDir: string;
  readonly runDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly skippedBy: string | null;
  readonly timeoutMs: number;
  readonly log: (text: string) => void;
  /** check を包むサンドボックス（docs/decisions.md「#372」）。検証ゲートの check と同じ許可で動かす。null なら包まない */
  readonly sandbox: SandboxSession | null;
}): Promise<BaseCheckOutcome> {
  const { config, workDir, runDir, env, timeoutMs } = options;
  const mode = config.modes.check;
  const commands = config.check.commands;
  const startedAt = Date.now();
  const skipped = (reason: string, skippedBy: string | null = null): BaseCheckOutcome => ({
    record: { status: "skipped", mode, durationMs: 0, commands: [], skippedBy, reason },
    stop: false,
  });
  if (options.skippedBy !== null) {
    return skipped(
      `${options.skippedBy} が、ベースで check が落ちていてよいと明示したので飛ばしました`,
      options.skippedBy,
    );
  }
  if (mode === "off") return skipped("設定の modes.check が off なので動かしませんでした");
  if (commands.length === 0) return skipped("設定の check のコマンドがありません");
  const production = commands.flatMap((command) =>
    productionCommandsIn(command, config.production.deny).map(
      (hit) => `${command}（${hit.command}: ${hit.rule}）`,
    ),
  );
  if (production.length > 0) {
    return {
      record: {
        status: "failed",
        mode,
        durationMs: 0,
        commands: [],
        skippedBy: null,
        // 検証ゲートの production_command と同じ文（gate.ts）
        reason: `設定の check のコマンドに、本番に触れるコマンドがあるので動かしません。手元で閉じたコマンド（手元のエミュレーター・ビルド・--dry-run など）にしてください: ${production.join("、")}`,
      },
      stop: true,
    };
  }
  mkdirSync(join(runDir, BASE_CHECK_LOG_DIR), { recursive: true });
  const encoding = systemFallbackEncoding();
  const ran: BaseCheckCommand[] = [];
  const scope = options.sandbox?.scope("group") ?? null;
  const wrapper = scope?.wrapper("check", workDir) ?? null;
  try {
    for (const [index, command] of commands.entries()) {
      options.log(`作業役の起動の前に、ベースのコミットで check を動かします: ${command}\n`);
      const logFile = `${BASE_CHECK_LOG_DIR}/check-${index + 1}.log`;
      const exit = await executeCommand(
        command,
        workDir,
        env,
        timeoutMs,
        join(runDir, logFile),
        encoding,
        { sandbox: wrapper },
      );
      const ok = exit.exitCode === 0 && !exit.timedOut && exit.spawnError === null;
      ran.push({
        command,
        exitCode: exit.timedOut || exit.spawnError !== null ? null : exit.exitCode,
        timedOut: exit.timedOut,
        log: logFile,
      });
      if (ok) continue;
      const what = exit.timedOut
        ? commandTimeoutText(timeoutMs / 1000)
        : exit.spawnError !== null
          ? `起動できませんでした（${exit.spawnError}）`
          : `終了コード ${exit.exitCode ?? exit.signal} で終わりました`;
      const sandbox = wrapper?.inside === true ? await sandboxedFailure(options.sandbox) : null;
      const note =
        sandbox === null
          ? null
          : ((await options.sandbox?.failureNote(join(runDir, logFile))) ?? null);
      return {
        record: {
          status: "failed",
          mode,
          durationMs: Date.now() - startedAt,
          commands: ran,
          skippedBy: null,
          reason: `ベースのコミットで check の ${command} が${what}（ログ: ${logFile}）${sandbox === null ? "" : `。${formatSandboxedFailure(sandbox)}`}${note?.known === true ? `。${note.text}` : ""}`,
          ...(sandbox === null ? {} : { sandbox }),
        },
        stop: mode === "enforce",
      };
    }
    return {
      record: {
        status: "passed",
        mode,
        durationMs: Date.now() - startedAt,
        commands: ran,
        skippedBy: null,
        reason: null,
      },
      stop: false,
    };
  } finally {
    scope?.release();
  }
}

/** 最後に動かした check（落ちたもの）で、enforce のサンドボックスが止めた操作。止めない observe なら null */
async function sandboxedFailure(
  session: SandboxSession | null | undefined,
): Promise<NonNullable<BaseCheckRecord["sandbox"]> | null> {
  await session?.settle();
  const record = session?.record() ?? null;
  if (record === null || record.mode !== "enforce") return null;
  const denied = record.commands.filter((c) => c.stage === "check").at(-1)?.denied ?? [];
  const { hosts, writes } = deniedCounts(denied);
  return { deniedHosts: hosts, deniedWrites: writes };
}

/** サンドボックスの中で落ちたことの説明。ベースが壊れていると読まれないように、ほかの原因と直し方を添える */
function formatSandboxedFailure(sandbox: NonNullable<BaseCheckRecord["sandbox"]>): string {
  const hosts = sandbox.deniedHosts.map((host) => `\`${host}\``).join("、");
  return `サンドボックス（modes.sandbox が enforce）の中で動かしたので、ベースが壊れているのではなく、このコマンドがサンドボックスの中で動かないだけかもしれません（止めた接続先: ${hosts === "" ? "なし" : hosts}、止めた書き込み: ${sandbox.deniedWrites} 件）。足りない接続先と書き込みの場所は設定の sandbox.allow・sandbox.cacheEnv・sandbox.allowWrite に足し、中で動かない道具なら sandbox.outside に check を書いてください（サンドボックスの外で動かした実行は人に回ります）`;
}

/** 人に回すときの見出し（run.json の reason と Issue のコメントの先頭） */
export function baseCheckHeadline(record: BaseCheckRecord): string {
  return `作業役を起動する前に、ベースのコミットで check が通らなかったので、作業役を起動せずに人に回しました: ${record.reason ?? ""}`;
}

/**
 * ベースで check が落ちて人に回すときの Issue のコメント。落ちたコマンド・終了コード・ログの場所を並べる。
 * ログは実行記録の置き場所（git の共通ディレクトリの下の okloom/runs/<実行 ID>/）からの相対のパス
 */
export function formatBaseCheckComment(input: {
  readonly runId: string;
  readonly headline: string;
  readonly record: BaseCheckRecord;
}): string {
  const { record } = input;
  const lines = [
    `${input.headline}（実行 ID \`${input.runId}\`）`,
    "",
    "### ベースのコミットの check",
    "",
  ];
  if (record.commands.length > 0) {
    lines.push("| コマンド | 終了コード | ログ |", "|---|---|---|");
    for (const c of record.commands) {
      const code = c.timedOut ? "時間切れ" : c.exitCode === null ? "なし" : String(c.exitCode);
      lines.push(`| \`${c.command.replaceAll("|", "\\|")}\` | ${code} | \`${c.log}\` |`);
    }
    lines.push(
      "",
      `ログは、git の共通ディレクトリの下の実行記録の置き場所（\`okloom/runs/${input.runId}/\`）にあります。`,
      "",
    );
  }
  lines.push(
    "作業役は起動していません（作業役と評価役の費用は 0）。",
    "",
    `${record.sandbox === undefined ? "" : "サンドボックスの中で動かないだけなら、上の設定をベースブランチに入れてください。ベースが壊れているなら、"}ベースで check が通るように直してから \`${LABEL_NEEDS_HUMAN}\` ラベルを外すと、次の \`okloom run\` でベースの最新から取り込み直します。この Issue がベースで落ちている check を直すためのものなら、書き込み権限のある人が \`${LABEL_BASE_FAILING_OK}\` を付けてから \`${LABEL_NEEDS_HUMAN}\` を外すと、ベースの check を飛ばして作業役を起動します。`,
  );
  return lines.join("\n");
}

/** PR の本文に足す、ベースの check を明示で飛ばしたことの節。飛ばしていなければ空 */
export function baseCheckPullRequestLines(record: BaseCheckRecord | null | undefined): string[] {
  if (record === null || record === undefined || record.skippedBy === null) return [];
  return [
    "## ベースのコミットの check",
    "",
    `${record.skippedBy} が \`${LABEL_BASE_FAILING_OK}\` で、ベースで check が落ちていてよいと明示したので、作業役を起動する前のベースの check を飛ばしました。`,
    "",
  ];
}
