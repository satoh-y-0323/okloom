/**
 * Issue と PR の文に Okloom が入れる隠し印（HTML のコメント）を作る（docs/decisions.md「#440」）。
 *
 * 隠し印は、Okloom が後で読み返す印（聞いた項目・比べた結果など）。置き場所に書く文は `outgoing.ts` が HTML のコメントを
 * 文字に直すので、ここで作った印だけを控えておき、そのまま通す。印を足すときは、文字列で直接書かずにここで作る
 */
type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
type Mark = { readonly prefix: string; readonly data: Json } | null;

const made = new Map<string, Mark>();

/** 決まった文の隠し印。中身は 1 行で、`-->` を含まない */
export function hiddenMark(text: string): string {
  const mark = `<!-- ${text.replace(/[<>\r\n]/g, "")} -->`;
  made.set(mark, null);
  return mark;
}

/** JSON を埋めた隠し印。置き場所に書くとき、中の文字列は 1 つずつ伏せる（JSON の形は崩れない） */
export function dataMark(prefix: string, data: unknown): string {
  const json = JSON.parse(JSON.stringify(data)) as Json;
  const mark = `${prefix}${embed(json)} -->`;
  made.set(mark, { prefix, data: json });
  return mark;
}

/** JSON を HTML のコメントに埋めても抜け出さず、メンションや参照にならない形にする（どれも文字列の中にしか出ない） */
function embed(data: Json): string {
  return JSON.stringify(data).replace(
    /[<>@#&]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** 本文にある、ここで作った隠し印（書いてあるとおりの文）と、伏せた後の文を返す関数 */
export function marksIn(
  text: string,
): { readonly text: string; readonly rendered: (hide: (value: string) => string) => string }[] {
  return [...made]
    .filter(([mark]) => text.includes(mark))
    .map(([mark, content]) => ({
      text: mark,
      rendered: (hide) =>
        content === null ? mark : `${content.prefix}${embed(mapStrings(content.data, hide))} -->`,
    }));
}

function mapStrings(value: Json, hide: (value: string) => string): Json {
  if (typeof value === "string") return hide(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, hide));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, hide)]));
  }
  return value;
}

/**
 * コメントから、`dataMark` で埋めた JSON を読む。Okloom は印を決まった位置（最初か最後）に 1 つだけ書くので、
 * その位置の印だけを読む。読めなければ null
 */
export function readDataMark(body: string, prefix: string, at: "first" | "last"): unknown {
  const start = at === "first" ? body.indexOf(prefix) : body.lastIndexOf(prefix);
  if (start < 0) return null;
  const end = body.indexOf(" -->", start);
  if (end < 0 || (at === "last" && body.slice(end + 4).trim() !== "")) return null;
  try {
    return JSON.parse(body.slice(start + prefix.length, end));
  } catch {
    return null;
  }
}
