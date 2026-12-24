/**
 * E2E の道具が書く JUnit XML から、テストごとの結果を読む（docs/decisions.md「#432」）。言語に依らない形で、多くのテストの
 * 道具が書ける。使うのは testcase の名前と、その中の failure・error・skipped だけで、XML のほかの決まり（DTD・名前空間など）は
 * 解釈しない。形が読めなければ null を返し、通ったことにはしない。
 */

export type JunitOutcome = "pass" | "fail" | "skipped";

export type JunitCase = {
  readonly name: string;
  readonly outcome: JunitOutcome;
};

const ENTITIES: Readonly<Record<string, string>> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, name: string) => {
    if (!name.startsWith("#")) return ENTITIES[name] ?? whole;
    const code = /^#x/i.test(name)
      ? Number.parseInt(name.slice(2), 16)
      : Number.parseInt(name.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** 注釈・CDATA・宣言はまとめて読み飛ばす。属性の値の中の `>` では区切らない */
const TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<(\/?)([A-Za-z_][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

function nameOf(attributes: string): string | null {
  const match = /\sname\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attributes);
  const value = match?.[1] ?? match?.[2];
  return value === undefined ? null : decode(value);
}

/** JUnit XML のテストごとの結果。JUnit XML として読めない・途中で切れていれば null */
export function parseJunit(text: string): JunitCase[] | null {
  const cases: JunitCase[] = [];
  const open: string[] = [];
  let current: { name: string; outcome: JunitOutcome } | null = null;
  let sawRoot = false;
  for (const match of text.matchAll(TOKEN)) {
    const element = match[2];
    if (element === undefined) continue;
    if (match[1] === "/") {
      if (open.pop() !== element) return null;
      if (element === "testcase" && current !== null) {
        cases.push(current);
        current = null;
      }
      continue;
    }
    if (open.length === 0) {
      if (sawRoot || (element !== "testsuites" && element !== "testsuite")) return null;
      sawRoot = true;
    }
    const closed = match[4] === "/";
    if (element === "testcase") {
      const name = nameOf(match[3] ?? "");
      if (name === null || current !== null) return null;
      current = { name, outcome: "pass" };
      if (closed) {
        cases.push(current);
        current = null;
      }
    } else if (current !== null && open.at(-1) === "testcase") {
      if (element === "failure" || element === "error") current.outcome = "fail";
      else if (element === "skipped" && current.outcome === "pass") current.outcome = "skipped";
    }
    if (!closed) open.push(element);
  }
  return sawRoot && open.length === 0 ? cases : null;
}

/**
 * 名前のテストの結果。同じ名前が 2 つ以上あれば（違うファイルの同じ題名・OS ごとの繰り返し）、1 つでも落ちれば fail、
 * すべて通れば pass。なければ null
 */
export function outcomeOfCase(cases: readonly JunitCase[], name: string): JunitOutcome | null {
  const found = cases.filter((c) => c.name === name).map((c) => c.outcome);
  if (found.length === 0) return null;
  if (found.includes("fail")) return "fail";
  return found.every((o) => o === "pass") ? "pass" : "skipped";
}
