/**
 * Issue と PR に書く文を 1 か所で通す（docs/decisions.md「#440」）。
 *
 * `open-forge.ts` の返す口は、題名・本文・コメント・マージのメッセージのすべてをここに通してから置き場所の実装に渡す。
 * 実装は通した文の型（forge.ts の OutgoingText）だけを受け取る。
 *
 * 1. 秘密を伏せる（redact.ts。`[REDACTED]` か `[REDACTED:<環境変数の名前>]`）
 * 2. 手元のパスを直す（local-paths.ts。リポジトリの中は相対パス、家は `~`、ほかは `<手元のパス>/<名前>`）
 * 3. 見えない文字の並びと、文字の向きを変える文字を、番号の表記にする（hidden-characters.ts。#481）
 * 4. 置き場所で働く書き方を、文字として表示されるだけにする：メンション・Issue を閉じる語・HTML のコメント・文字の参照・
 *    GitLab のクイックアクション。間に幅のない空白（U+200B）を 1 つ入れるので、見た目は変わらない
 *
 * Okloom 自身の隠し印（hidden-marks.ts）と、`closes` で渡した番号の `Closes #<番号>` の行は、そのまま残す
 */
import type { Forge, OutgoingText, RawForge } from "./forge.ts";
import { showHidden, withoutLoneSpaces } from "./hidden-characters.ts";
import { marksIn } from "./hidden-marks.ts";
import { createPathHider } from "./local-paths.ts";
import {
  createRedactor,
  createSecretDetector,
  createSecretFinder,
  declaredSecretEnvCount,
} from "./redact.ts";

/** 幅のない空白。書き方の途中に入れて、働かなくする */
const BREAK = "\u200b";
/** 書ける長さの上限（文字）。GitHub の上限の 65,536 文字より少し小さい */
const MAX_LENGTH = 65_000;

export type OutgoingOptions = {
  /** 対象のリポジトリの中のディレクトリ */
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
};

type TextKind = {
  /** Markdown として表示される文か。コードの中の書き方は働かないので、そのまま残す */
  readonly markdown: boolean;
  /** そのまま残す `Closes #<番号>` の番号 */
  readonly closes?: number | undefined;
};

export type Outgoing = (text: string, kind: TextKind) => OutgoingText;

/** 秘密・手元のパス・見えない文字を直す関数を作る。手元の記録と端末に出す文にも使う */
export function createTextCleaner(options: OutgoingOptions): (text: string) => string {
  const redact = createRedactor(process.env, options.env ?? {});
  const hidePaths = createPathHider({ cwd: options.cwd, env: options.env ?? process.env });
  return (text) => showHidden(hidePaths(redact(text)));
}

/** 置き場所に書く文を通す関数を作る。通した文をもう一度通しても変わらない */
export function createOutgoing(options: OutgoingOptions): Outgoing {
  const hide = createTextCleaner(options);
  return (text, kind) => {
    // 残すものを私用の文字に置き換えておく。元の文にある私用の文字は、取り違えないように消す
    const kept: { readonly holder: string; readonly text: string }[] = [];
    const keep = (value: string): string => {
      const holder = `\ue000${kept.length}\ue001`;
      kept.push({ holder, text: value });
      return holder;
    };
    let out = text.replace(/[\ue000\ue001]/g, "");
    if (kind.markdown) {
      out = keepMarks(out, (mark) => keep(mark.rendered(hide)));
    }
    if (kind.closes !== undefined) {
      const line = `Closes #${kind.closes}`;
      out = out.replace(new RegExp(`^${line}[ \\t]*$`, "gm"), () => keep(line));
    }
    out = hide(out);
    out = kind.markdown ? inertMarkdown(out) : inert(out);
    const room = MAX_LENGTH - kept.reduce((sum, item) => sum + item.text.length, 0);
    // 切って囲みが閉じなくなったら、その中も直す。直した文字の分だけ長くなるので、収まるまで繰り返す
    while (out.length > Math.max(room, 0)) {
      out = cutAtLine(out, Math.max(room, 0));
      if (kind.markdown) out = inertMarkdown(out);
    }
    for (const { holder, text: value } of kept) {
      // 上限で切れた所にあった印は、最後に付ける
      if (out.includes(holder)) out = out.replaceAll(holder, () => value);
      else out = `${out}\n${value}`;
    }
    return out as OutgoingText;
  };
}

type Mark = ReturnType<typeof marksIn>[number];

/** Okloom が印を書く所（文の頭に並ぶものと、文の終わりの 1 つ）にある印だけを置き換える。ほかの所の同じ文字列は印とみなさない */
function keepMarks(text: string, keep: (mark: Mark) => string): string {
  const marks = marksIn(text);
  let head = "";
  let rest = text;
  for (;;) {
    const mark = marks.find((m) => rest.startsWith(m.text));
    if (mark === undefined) break;
    const next = rest.slice(mark.text.length);
    const gap = /^\n*/.exec(next)?.[0] ?? "";
    head += keep(mark) + gap;
    rest = next.slice(gap.length);
  }
  const body = rest.trimEnd();
  const last = marks.find((m) => body.endsWith(m.text));
  if (last === undefined) return head + rest;
  return head + body.slice(0, -last.text.length) + keep(last) + rest.slice(body.length);
}

/** 位置から行の番号（1 から）を引く関数を作る。見つけるたびに頭から数え直さない */
function lineCounter(text: string): (index: number) => number {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  return (index) => {
    let [low, high] = [0, starts.length];
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if ((starts[middle] ?? 0) <= index) low = middle;
      else high = middle;
    }
    return low + 1;
  };
}

/**
 * 文の中の、確かに公開しないほうがよいもの（強い形の秘密・ふつうの語に見えない環境変数の値・この機械に実際にある場所の絶対
 * パス）の種類を返す関数を作る。書き換えずに確かめるだけの所（PoC の証拠）で使う。種類ごとに 1 つ見つかれば終える
 */
export function createPrivateDetector(
  options: OutgoingOptions,
): (text: string) => PrivateItem["reason"][] {
  const env = options.env ?? process.env;
  const hasSecret = createSecretDetector(process.env, env);
  const hideKnown = createPathHider({ cwd: options.cwd, env, knownOnly: true });
  return (text) => [
    ...(hasSecret(text) ? (["秘密の値"] as const) : []),
    ...(hideKnown(text) === text ? [] : (["手元の絶対パス"] as const)),
  ];
}

/** createPrivateDetector と同じ見分けで、行の番号と種類も返す関数を作る（コミットのメッセージ） */
function createPrivateFinder(
  options: OutgoingOptions,
): (text: string, lineAt: (index: number) => number) => PrivateItem[] {
  const env = options.env ?? process.env;
  const secretsIn = createSecretFinder(process.env, env);
  const hideKnown = createPathHider({ cwd: options.cwd, env, knownOnly: true });
  return (text, lineAt) => [
    ...secretsIn(text).map(({ what, index }) => ({
      reason: "秘密の値" as const,
      line: lineAt(index),
      detail: what,
    })),
    ...text
      .split("\n")
      .flatMap((line, index) =>
        hideKnown(line) === line
          ? []
          : [{ reason: "手元の絶対パス" as const, line: index + 1, detail: null }],
      ),
  ];
}

export type PrivateItem = CommitMessageProblem & {
  readonly reason: "秘密の値" | "手元の絶対パス";
};

/**
 * push するコミットのメッセージのうち、確かに害があって作業役が直せるもの：強い形の秘密とふつうの語に見えない環境変数の値・
 * この機械に実際にある場所の絶対パス・対象の Issue（issue）でない番号を閉じる語。squash でマージするときも、置き場所の
 * 既定の本文にコミットのメッセージが並ぶことがある。メッセージは書き換えず、呼ぶ側が作業役に直させるか人に回す
 */
export function unsafeCommitMessages(
  commits: readonly { readonly id: string; readonly message: string }[],
  options: OutgoingOptions & {
    readonly issue: number;
    /** 対象のリポジトリの、ホストの後のパス（`owner/name`）。分からなければ null（番号だけで見る） */
    readonly repository: string | null;
  },
): UnsafeCommitMessage[] {
  const privateIn = createPrivateFinder(options);
  const redact = createRedactor(process.env, options.env ?? {});
  const hidePaths = createPathHider({ cwd: options.cwd, env: options.env ?? process.env });
  return commits.flatMap(({ id, message }) => {
    const lineAt = lineCounter(message);
    const problems: CommitMessageProblem[] = [
      ...privateIn(message, lineAt),
      ...closedIssuesIn(message)
        .filter(
          ({ number, repository }) =>
            number !== options.issue ||
            (repository !== null &&
              options.repository !== null &&
              repository.toLowerCase() !== options.repository.toLowerCase()),
        )
        .map(({ number, repository, index }) => ({
          reason: "ほかの Issue を閉じる語" as const,
          line: lineAt(index),
          detail: `${repository ?? ""}#${number}`,
        })),
    ];
    return problems.length === 0 ? [] : [{ id, shown: hidePaths(redact(message)), problems }];
  });
}

export type CommitMessageProblem = {
  readonly reason: "秘密の値" | "手元の絶対パス" | "ほかの Issue を閉じる語";
  /** メッセージの中の行（1 から） */
  readonly line: number;
  /** どの種類の秘密か・どの番号か。秘密の値とパスは入れない */
  readonly detail: string | null;
};

export type UnsafeCommitMessage = {
  readonly id: string;
  /** 秘密と手元のパスを伏せたメッセージ */
  readonly shown: string;
  readonly problems: readonly CommitMessageProblem[];
};

/** 見つけたものの種類（重ねない） */
export const unsafeReasons = (messages: readonly UnsafeCommitMessage[]): string[] => [
  ...new Set(messages.flatMap((m) => m.problems.map((p) => p.reason))),
];

/** 閉じる語の後に並ぶ Issue。リポジトリの名前があれば添える */
function closedIssuesIn(
  text: string,
): { readonly number: number; readonly repository: string | null; readonly index: number }[] {
  return [...text.matchAll(CLOSING)].flatMap((word) => {
    const found = [];
    let at = word.index + word[0].length;
    for (const pattern of [FIRST_ISSUE, ...Array<RegExp>(20).fill(NEXT_ISSUE)]) {
      pattern.lastIndex = at;
      const match = pattern.exec(text);
      if (match === null) break;
      const [, short, named, namedNumber, url, urlNumber] = match;
      found.push({
        number: Number(short ?? namedNumber ?? urlNumber),
        repository: named ?? url ?? null,
        index: word.index,
      });
      at = pattern.lastIndex;
    }
    return found;
  });
}

/** 行の途中で切ると、コードの中の書き方が外に出ることがあるので、行の終わりで切る */
function cutAtLine(text: string, max: number): string {
  const end = text.lastIndexOf("\n", max);
  return end === -1 ? text.slice(0, max) : text.slice(0, end);
}

// ---- 書き方を働かなくする ----

const REFERENCE = String.raw`(?:#\d|GH-\d|[\w.-]{1,100}(?:\/[\w.-]{1,100}){1,20}[#!]\d|!\d|https?:\/\/[^\s<>()]{1,500}\/(?:issues|pull|merge_requests|work_items)\/\d)`;
/** 語と番号の間に来てもよいもの（記号・`issue`・リンクの文） */
const BETWEEN = String.raw`[\s:*_~()"'\x60\\<>-]{0,20}(?:issues?[\s:*_~"'\x60\\-]{1,20})?(?:\[[^\]\n]{0,200}\]\(\s*|\[)?`;
const WORDS = "clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?";
/** Issue を閉じる語。出典は docs/decisions.md「#440」（GitHub と GitLab の公式の文書） */
const CLOSING = new RegExp(`\\b(${WORDS})(?=${BETWEEN}${REFERENCE})`, "gi");
const ISSUE = String.raw`(?:(?:#|GH-)(\d+)|([\w.-]{1,100}(?:\/[\w.-]{1,100}){1,20})#(\d+)|https?:\/\/[^\s<>()/]{1,200}\/([^\s<>()]{1,500}?)\/(?:-\/)?(?:issues|work_items)\/(\d+))`;
/** 閉じる語のすぐ後の Issue と、`,`・`and` で続く Issue */
const FIRST_ISSUE = new RegExp(`${BETWEEN}${ISSUE}`, "iy");
const NEXT_ISSUE = new RegExp(
  String.raw`(?:\]\([^)\s]{0,500}\))?[)\]*_~"'\x60>]{0,5}[ \t]*(?:,(?:[ \t]*and\b)?|and\b)\s{0,5}(?:issues?[ \t]+)?\[?${ISSUE}`,
  "iy",
);
/** GitLab が、つないだ課題管理の番号（ABC-123）も閉じる書き方 */
const CLOSING_KEY =
  /\b((?:[Cc]los(?:e[sd]?|ing)|[Ff]ix(?:e[sd]|ing)?|[Rr]esolv(?:e[sd]?|ing)|[Ii]mplement(?:s|ed|ing)?):? +(?:issues? +)?)(?=[A-Z][A-Z0-9_]+-\d)/g;
const breakWord = (word: string): string => `${word.slice(0, 1)}${BREAK}${word.slice(1)}`;

/** コードの中でも働きうるもの（閉じる語）と、Okloom が読み返す印だけを直す */
function inertCode(text: string): string {
  return text
    .replace(CLOSING, breakWord)
    .replace(CLOSING_KEY, breakWord)
    .replace(/<(?=!--\s*okloom:)/gi, `<${BREAK}`);
}

/** 文のすべての書き方を直す */
export function inert(text: string): string {
  return inertCode(text)
    .replace(/(?<![A-Za-z0-9])@(?=[A-Za-z0-9_/])/g, `@${BREAK}`)
    .replace(/<(?=[!?])/g, `<${BREAK}`)
    .replace(/&(?=#\d+;?|#x[\da-f]+;?|[a-z][a-z\d]*;)/gi, `&${BREAK}`)
    .replace(/^((?:[ \t>]|[-*+] |\d+[.)] )*\/)(?=[a-z_]+(?:\s|$))/gim, `$1${BREAK}`);
}

const FENCE = /^(`{3,}|~{3,})([^\r\n]*)$/;
/** 引用・箇条書き・字下げの中の囲み。どこで終わるかを行だけでは決めない */
const NESTED_FENCE = /^[\s>*+\-\d.)]+(?:`{3,}|~{3,})/;
/** 終わりのタグまで Markdown として読まれない HTML */
const RAW_HTML = /<(?:pre|script|style|textarea)\b/i;
const HTML_TAG = /<\/?[a-z]/i;

/**
 * Markdown の文の書き方を直す。コードの中は、囲みの形がはっきり読めるときだけそのまま残す（コマンドやパッケージの名前を写して
 * 使えるように）。あいまいな形があれば、そこから後は残さずにすべて直す。終わりのない囲みも、始まりから後をすべて直す
 */
function inertMarkdown(text: string): string {
  let fence: { readonly char: string; readonly size: number; readonly line: number } | null = null;
  let unsure = false;
  let paragraphUnsure = false;
  let paragraphHtml = false;
  let previousBlank = true;
  const lines = text.split("\n").map((raw, index) => {
    const line = raw.replace(/\r$/, "");
    if (fence !== null) {
      const { char, size } = fence;
      const closing = FENCE.exec(line);
      if (
        closing?.[1]?.startsWith(char) === true &&
        closing[1].length >= size &&
        closing[2]?.trim() === ""
      ) {
        fence = null;
        previousBlank = true;
        paragraphUnsure = false;
        paragraphHtml = false;
      }
      return raw;
    }
    if (line.trim() === "") {
      previousBlank = true;
      paragraphUnsure = false;
      paragraphHtml = false;
      return raw;
    }
    const opening = unsure ? null : FENCE.exec(line);
    if (opening !== null && !(opening[1]?.startsWith("`") && opening[2]?.includes("`"))) {
      if (paragraphHtml && !previousBlank) {
        unsure = true;
      } else {
        const mark = opening[1] ?? "";
        fence = { char: mark.slice(0, 1), size: mark.length, line: index };
        // 囲みの始まりの行の、言語の名前の所
        return `${mark}${inert(raw.slice(mark.length))}`;
      }
    }
    previousBlank = false;
    if (NESTED_FENCE.test(line)) unsure = true;
    const parts = unsure || paragraphUnsure ? null : codeSpans(raw);
    if (parts === null) paragraphUnsure = true;
    const outside = parts === null ? raw : parts.filter((_, i) => i % 2 === 0).join("");
    if (HTML_TAG.test(outside)) paragraphHtml = true;
    if (RAW_HTML.test(outside)) unsure = true;
    if (parts === null) return inert(raw);
    return inertAround(parts);
  });
  const open = fence as { readonly line: number } | null;
  const fixed =
    open === null ? lines : lines.map((line, index) => (index > open.line ? inert(line) : line));
  // 閉じる語と番号が、コードの囲みや行をまたいで並ぶ形も直す
  return inertCode(fixed.join("\n"));
}

/**
 * 1 行を、外・コード・外・…の順に分ける。対にならない `・表の区切りをまたぐコード・エスケープ・HTML のタグが混ざるなら null
 */
function codeSpans(line: string): string[] | null {
  const parts: string[] = [];
  let rest = line;
  for (;;) {
    const open = /`+/.exec(rest);
    if (open === null) {
      parts.push(rest);
      break;
    }
    const mark = open[0];
    const from = open.index + mark.length;
    const close = new RegExp(`(?<!\`)${mark}(?!\`)`).exec(rest.slice(from));
    if (close === null) return null;
    const code = rest.slice(open.index, from + close.index + mark.length);
    if (code.includes("|")) return null;
    parts.push(rest.slice(0, open.index), code);
    rest = rest.slice(from + close.index + mark.length);
  }
  const outside = parts.filter((_, i) => i % 2 === 0);
  if (parts.length > 1 && outside.some((part) => /<[a-z/!?]/i.test(part) || part.endsWith("\\"))) {
    return null;
  }
  // 行の終わりで閉じていない HTML のタグは、次の行の ` を飲み込む
  if (outside.some((part) => /<[a-z/!?][^>]*$/i.test(part))) return null;
  return parts;
}

/** コードの外だけを直す。コードのすぐ後の文字は、行の始まりではない */
function inertAround(parts: readonly string[]): string {
  if (parts.length === 1) return inert(parts[0] ?? "");
  const codes: string[] = [];
  const joined = parts
    .map((part, i) => {
      if (i % 2 === 0) return part;
      codes.push(part);
      return `\ue000c${codes.length - 1}\ue001`;
    })
    .join("");
  return inert(joined).replace(/\ue000c(\d+)\ue001/g, (_, index) => codes[Number(index)] ?? "");
}

/**
 * Okloom が作った Issue を読むときは、入れた空白を除く（コマンドやパッケージの名前をそのまま使えるように）。HTML のコメントの
 * 始まりに入れたものは、Okloom の印と取り違えないように残す。続いているものは、取り込むときに見つけられるように残す（#481）
 */
function withoutBreaks<T extends { readonly title: string; readonly body: string }>(issue: T): T {
  return { ...issue, title: withoutLoneSpaces(issue.title), body: withoutLoneSpaces(issue.body) };
}

// ---- 口を包む ----

/**
 * 口の操作ごとの扱い。`write` は文を書くのでここに通し、`other` はそのまま呼ぶ。口に操作を足すと、ここにも書くまで型の検査で
 * 落ちる
 */
export const FORGE_OPERATIONS = {
  comment: "write",
  createIssue: "write",
  createPullRequest: "write",
  commentPullRequest: "write",
  mergePullRequest: "write",
  kind: "other",
  defaultBranch: "other",
  repositoryUrl: "other",
  viewer: "other",
  permissionOf: "other",
  isUserName: "other",
  ensureLabels: "other",
  listOpenIssues: "other",
  issueContent: "other",
  issueComments: "other",
  labelEvents: "other",
  issueState: "other",
  issueLabels: "other",
  editLabels: "other",
  labelFix: "other",
  closeIssue: "other",
  listOpenPullRequestHeads: "other",
  viewPullRequest: "other",
  peekPullRequest: "other",
  pullRequestTimeline: "other",
  pullRequestReviewed: "other",
  pullRequestActivities: "other",
  addPullRequestLabels: "other",
  pullRequestsOfCommits: "other",
  ci: "other",
  vulnerabilityAlerts: "other",
} as const satisfies Record<keyof Forge, "write" | "other">;

type Writes = {
  [K in keyof typeof FORGE_OPERATIONS as (typeof FORGE_OPERATIONS)[K] extends "write"
    ? K
    : never]: Forge[K];
};

/** 文を書く操作を、すべて createOutgoing に通す口にする。ほかの操作は実装をそのまま呼ぶ */
export function passOutgoing(raw: RawForge, options: OutgoingOptions): Forge {
  let made: { readonly pass: Outgoing; readonly names: number } | null = null;
  const pass: Outgoing = (text, kind) => {
    // 口を開いた後に読んだ設定の認証情報も伏せる
    const names = declaredSecretEnvCount();
    if (made?.names !== names) made = { pass: createOutgoing(options), names };
    return made.pass(text, kind);
  };
  const markdown = { markdown: true };
  const writes: Writes = {
    comment: (issue, body) => raw.comment(issue, pass(body, markdown)),
    createIssue: (issue) =>
      raw.createIssue({
        ...issue,
        title: pass(issue.title, { markdown: false }),
        body: pass(issue.body, markdown),
      }),
    createPullRequest: (pr) =>
      raw.createPullRequest({
        ...pr,
        title: pass(pr.title, { markdown: false }),
        body: pass(pr.body, { markdown: true, closes: pr.closes }),
      }),
    commentPullRequest: (pr, body) => raw.commentPullRequest(pr, pass(body, markdown)),
    // コミットのメッセージになる。Markdown のコードの囲みは効かない
    mergePullRequest: (pr, merge) =>
      raw.mergePullRequest(pr, { ...merge, body: pass(merge.body, { markdown: false }) }),
  };
  const reads: Pick<Forge, "listOpenIssues" | "issueContent"> = {
    listOpenIssues: (labels, filter) =>
      raw.listOpenIssues(labels, filter).map((issue) => withoutBreaks(issue)),
    issueContent: (issue) => withoutBreaks(raw.issueContent(issue)),
  };
  const wrapped = { ...writes, ...reads };
  return new Proxy(raw as object, {
    get(target, key) {
      if (Object.hasOwn(wrapped, key)) return wrapped[key as keyof typeof wrapped];
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Forge;
}
