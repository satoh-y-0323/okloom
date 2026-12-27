/**
 * `okloom noticed`：評価役が気付いた脆弱性とバグの記録（noticed.ts）を手元で読み、人が「当たっていた・外れていた」の印を付ける
 * （docs/decisions.md「#474」）。置き場所（GitHub など）には触れず、claude も起動しない。
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Output } from "./cli.ts";
import {
  appendNoticedMarks,
  NOTICED_CHECK_LABELS,
  NOTICED_KIND_LABELS,
  type NoticedMark,
  noticedId,
  readNoticedAttempts,
  readNoticedMarks,
} from "./noticed.ts";
import { evalsDirOf, type RunRecord, readRunRecords, runsDirOf } from "./records.ts";

export const NOTICED_HELP = `使い方: okloom noticed [<実行 ID>] [オプション]

評価役が判定のついでに気付いた、脆弱性と、完了条件にないバグを、手元の実行記録から表示する。合否には使っていない。
PR とコメントには件数だけを書くので、中身はこのコマンドで読む。評価役の申告で、確かめたものではない。
実行 ID を省くと、まだ印を付けていないものが残る実行を並べる。

読んで確かめたら、当たっていたか外れていたかの印を付ける。okloom metrics が、当たった割合を観点ごとに出す。
番号は「試行-何件目」（例: 1-2）で、カンマで区切って並べられる。付け直すと、最後に付けたものが有効になる。
--hit・--miss・--clear は繰り返して渡してもよい。印は実行記録の noticed-marks.jsonl に書き足し、終わった記録は書き換えない。
採点（okloom eval・okloom compare）の実行 ID も渡せるが、読むだけで、印は付けられない。
作業役と評価役の中では動かない（中身を、公開する文に書かせないため）。

終了コード: 0 = 出した・付けた、1 = 出せなかった・付けられなかった

オプション:
  --hit <番号,...>    当たっていた、の印を付ける
  --miss <番号,...>   外れていた、の印を付ける
  --clear <番号,...>  印を取り消す
  --json              JSON（機械が読む形）で出す
  -h, --help          この説明を表示する
`;

/**
 * 端末に出す 1 行にする。制御文字と改行、向きを変えるなどの見えない文字を空白にする
 * （文は評価役が書いたもので、Issue や差分の指示で書かされることがある）
 */
export function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
}

/** JSON の文字列の中の、端末で働く文字を \\u の形にする */
function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    Array.from(
      { length: char.length },
      (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`,
    ).join(""),
  );
}

type Found = { readonly run: RunRecord; readonly dir: string; readonly graded: boolean };

/** 実行 ID の記録を、okloom run の置き場所、採点の置き場所の順に探す */
function findRun(cwd: string, runId: string): Found | { readonly reason: string } {
  const evals = evalsDirOf(cwd);
  const places = [
    { dir: runsDirOf(cwd), graded: false },
    ...(existsSync(evals)
      ? readdirSync(evals).map((id) => ({ dir: join(evals, id, "runs"), graded: true }))
      : []),
  ];
  for (const { dir, graded } of places) {
    // 実行 ID をパスとして使わず、置き場所の中の名前と比べる
    if (!existsSync(dir) || !readdirSync(dir).includes(runId)) continue;
    const { runs, skipped } = readRunRecords(dir, [runId]);
    const [found] = runs;
    if (found !== undefined) return { run: found.run, dir: found.dir, graded };
    return { reason: `実行記録を読めません: ${oneLine(skipped[0]?.reason ?? "不明")}` };
  }
  return {
    reason: "この実行 ID の記録がありません（記録は、Okloom を動かしたマシンにだけあります）",
  };
}

const MARK_LABELS = { hit: "当たっていた", miss: "外れていた" } as const;

/** 1 回の実行の、気付いたことと印 */
function viewOf({ run, dir }: Found) {
  const { marks, unreadable } = readNoticedMarks(dir);
  return {
    runId: run.runId,
    issue: run.issue.number,
    marksUnreadable: unreadable,
    attempts: readNoticedAttempts(run, dir).map(({ attempt, read }) =>
      read.ok
        ? {
            attempt,
            readable: true as const,
            status: read.file.status,
            guideVersion: read.file.guideVersion,
            okloomVersion: read.file.okloomVersion,
            models: read.file.models,
            skipped: read.file.skipped,
            reasons: read.file.reasons,
            omitted: read.file.omitted,
            items: read.file.items.map(({ number, ...item }) => {
              const id = noticedId(attempt, number);
              return { id, ...item, mark: marks.get(id) ?? null };
            }),
          }
        : { attempt, readable: false as const, reason: read.reason },
    ),
  };
}

type View = ReturnType<typeof viewOf>;
const itemsOf = (view: View) => view.attempts.flatMap((a) => (a.readable ? a.items : []));

function formatView(view: View, graded: boolean): string {
  const lines = [
    `実行 ${view.runId}（${graded ? "採点" : `Issue #${view.issue}`}）で評価役が気付いたこと。評価役の申告で、合否には使っていません。`,
  ];
  if (view.attempts.length === 0) {
    lines.push("", "記録なし（この記録を始める前の版の実行か、評価役が動いていない実行です）。");
  }
  for (const a of view.attempts) {
    lines.push("");
    if (!a.readable) {
      lines.push(`${a.attempt} 回目の評価：読めません（${a.reason}）`);
      continue;
    }
    lines.push(
      `${a.attempt} 回目の評価（モデル ${oneLine(a.models.join("・")) || "不明"}、okloom ${oneLine(a.okloomVersion)}、観点の版 ${a.guideVersion}）：${a.status === "recorded" ? `${a.items.length} 件` : "記録なし（応答に欄がないか、崩れていました）"}`,
    );
    for (const item of a.items) {
      lines.push(
        `  ${item.id} [${NOTICED_KIND_LABELS[item.kind]}] ${oneLine(item.file)}${item.line === null ? "" : `:${item.line}`}（${NOTICED_CHECK_LABELS[item.checked]}）印：${item.mark === null ? "なし" : MARK_LABELS[item.mark]}`,
        `    起こる条件: ${oneLine(item.when)}`,
        `    起こること: ${oneLine(item.happens)}`,
      );
    }
    if (a.skipped > 0) {
      lines.push(
        `  形が崩れていて飛ばしたもの ${a.skipped} 件（${oneLine(a.reasons.join("、"))}）`,
      );
    }
    if (a.omitted > 0) lines.push(`  件数の上限を超えて残さなかったもの ${a.omitted} 件`);
  }
  if (view.marksUnreadable > 0) {
    lines.push("", `読めない印が ${view.marksUnreadable} 行あり、使っていません。`);
  }
  if (!graded && itemsOf(view).length > 0) {
    lines.push(
      "",
      `確かめたら印を付けてください: okloom noticed ${view.runId} --hit <番号,...> --miss <番号,...>`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** `okloom noticed` の入口。終了コードを返す */
export function noticedCommand(
  args: readonly string[],
  output: Output,
  cwd: string = process.cwd(),
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): number {
  const fail = (reason: string): number => {
    output.stderr(`okloom noticed: ${reason}\n`);
    return 1;
  };
  let parsed: {
    values: { hit?: string[]; miss?: string[]; clear?: string[]; json?: boolean; help?: boolean };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        hit: { type: "string", multiple: true },
        miss: { type: "string", multiple: true },
        clear: { type: "string", multiple: true },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (error) {
    return fail(`${error instanceof Error ? error.message : String(error)}\n\n${NOTICED_HELP}`);
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    output.stdout(NOTICED_HELP);
    return 0;
  }
  if ([env.OKLOOM_RUN_ID, env.OKLOOM_EVALUATOR_RUN_ID].some((id) => (id ?? "") !== "")) {
    return fail(
      "作業役と評価役の中では読めません。Okloom を動かした人が、自分の端末で動かしてください",
    );
  }
  if (positionals.length > 1) return fail(`実行 ID は 1 つだけ渡してください\n\n${NOTICED_HELP}`);
  const entries = (["hit", "miss", "clear"] as const).flatMap((mark: NoticedMark) =>
    (values[mark] ?? []).flatMap((list) => list.split(",").map((id) => ({ id: id.trim(), mark }))),
  );
  const [runId] = positionals;

  if (runId === undefined) {
    if (entries.length > 0) return fail("印を付けるには、実行 ID を渡してください");
    let runsDir: string;
    try {
      runsDir = runsDirOf(cwd);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    const { runs, skipped } = readRunRecords(runsDir);
    let unreadable = skipped.length;
    let marksUnreadable = 0;
    const waiting = runs
      .map(({ run, dir }) => {
        const view = viewOf({ run, dir, graded: false });
        if (view.attempts.some((attempt) => !attempt.readable)) unreadable += 1;
        if (view.marksUnreadable > 0) marksUnreadable += 1;
        const items = itemsOf(view);
        return {
          runId: run.runId,
          issue: run.issue.number,
          startedAt: oneLine(run.startedAt),
          items: items.length,
          unmarked: items.filter((item) => item.mark === null).length,
        };
      })
      .filter((run) => run.unmarked > 0);
    if (unreadable > 0) {
      output.stderr(`記録を読めない実行が ${unreadable} 件あり、その分は出していません\n`);
    }
    if (marksUnreadable > 0) {
      output.stderr(`印のファイルに読めない行がある実行が ${marksUnreadable} 件あります\n`);
    }
    if (values.json === true) output.stdout(`${safeJson(waiting)}\n`);
    else if (waiting.length === 0) output.stdout("印を付けていないものはありません。\n");
    else {
      output.stdout(
        `${["| 実行 ID | Issue | 始めた時刻 | 件数 | 印なし |", "|---|---:|---|---:|---:|", ...waiting.map((r) => `| ${r.runId} | #${r.issue} | ${r.startedAt} | ${r.items} | ${r.unmarked} |`)].join("\n")}\n`,
      );
    }
    return 0;
  }

  let found: ReturnType<typeof findRun>;
  try {
    found = findRun(cwd, runId);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  if ("reason" in found) return fail(found.reason);
  if (entries.length > 0) {
    if (found.graded)
      return fail("採点の実行には印を付けられません（okloom metrics に入らないため）");
    const known = new Set(itemsOf(viewOf(found)).map((item) => item.id));
    const wrong = entries
      .filter(({ id }) => !known.has(id))
      .map(({ id }) => oneLine(id) || "（空）");
    if (wrong.length > 0) return fail(`この実行にない番号です: ${wrong.join(", ")}`);
    if (new Set(entries.map(({ id }) => id)).size !== entries.length) {
      return fail("同じ番号に 2 つの印は付けられません");
    }
    try {
      appendNoticedMarks(found.dir, entries, now);
    } catch (error) {
      return fail(
        `印を書けません: ${oneLine(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }
  const view = viewOf(found);
  output.stdout(values.json === true ? `${safeJson(view)}\n` : formatView(view, found.graded));
  return 0;
}
