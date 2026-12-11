/**
 * 版の指定（範囲）と版の照らし合わせ。スタックの検出（stack-detect.ts）が、同じものの版を書いた複数の
 * ファイルが食い違っていないかを確かめるのに使う（docs/decisions.md「M3 #90」）。
 *
 * 扱うのは、Node.js の版の範囲（package.json の `engines`・`.nvmrc` など。npm の semver の書き方のうち、
 * `||`・空白で並べた比較・`>=` `>` `<=` `<` `=`・`^`・`~`・`x` と `*`・省略した版・`a - b`）と、Python の版の指定
 * （PEP 440。`,` で並べた `>=` `>` `<=` `<` `==` `!=` `~=` と `==3.14.*`）。プレリリースやローカル版など、
 * ここで扱えない書き方は読めない（null）として返し、呼び出し側は「食い違い」に倒す（推測で一致としない）。
 */

/** 数字だけの版。足りない桁は 0 として比べる */
type Numbers = readonly number[];

function compare(a: Numbers, b: Numbers): number {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) {
      return diff < 0 ? -1 : 1;
    }
  }
  return 0;
}

/** `22.24.0`・`v22`・`3.14` のような数字だけの版を読む。読めなければ null */
function parseNumbers(text: string): Numbers | null {
  const trimmed = text.trim().replace(/^v/i, "");
  if (!/^\d+(\.\d+)*$/.test(trimmed)) {
    return null;
  }
  return trimmed.split(".").map(Number);
}

/**
 * 1 つの版そのもの（範囲でない）として読めるか。Node.js は 3 桁（`22.24.0`）、Python は 3 桁（`3.14.11`）で、
 * 桁を省いたもの（`22`・`3.14`）は範囲として扱う（nvm も pyenv も、その系列の最新を選ぶため）。
 */
export function exactVersion(text: string): Numbers | null {
  const numbers = parseNumbers(text);
  return numbers !== null && numbers.length === 3 ? numbers : null;
}

type Predicate = (version: Numbers) => boolean;

/** semver の 1 つの部分版（`22`・`22.x`・`22.24.*`）を、数字の桁と桁数に分ける。x は桁数に入れない */
function partial(text: string): { numbers: Numbers; given: number } | null {
  const trimmed = text.trim().replace(/^v/i, "");
  if (trimmed === "" || trimmed === "*" || trimmed.toLowerCase() === "x") {
    return { numbers: [], given: 0 };
  }
  const parts = trimmed.split(".");
  if (parts.length > 3) {
    return null;
  }
  const numbers: number[] = [];
  for (const part of parts) {
    if (/^[xX*]$/.test(part)) {
      break;
    }
    if (!/^\d+$/.test(part)) {
      return null;
    }
    numbers.push(Number(part));
  }
  return { numbers, given: numbers.length };
}

/** 部分版の次（`22` → `23`、`22.24` → `22.25`） */
function bump(numbers: Numbers, given: number): Numbers {
  const next = numbers.slice(0, given);
  const last = next.length - 1;
  next[last] = (next[last] ?? 0) + 1;
  return next;
}

function semverComparator(text: string): Predicate | null {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.*)$/.exec(text);
  if (match === null) {
    return null;
  }
  const op = match[1] ?? "";
  const version = partial(match[2] ?? "");
  if (version === null) {
    return null;
  }
  const { numbers, given } = version;
  if (given === 0) {
    // `*`・`>=*` などはすべて。`<*` `>*` はどれにも当たらない
    return op === "<" || op === ">" ? () => false : () => true;
  }
  switch (op) {
    case "":
    case "=":
      return given === 3
        ? (v) => compare(v, numbers) === 0
        : (v) => compare(v, numbers) >= 0 && compare(v, bump(numbers, given)) < 0;
    case ">=":
      return (v) => compare(v, numbers) >= 0;
    case ">":
      return given === 3
        ? (v) => compare(v, numbers) > 0
        : (v) => compare(v, bump(numbers, given)) >= 0;
    case "<":
      return (v) => compare(v, numbers) < 0;
    case "<=":
      return given === 3
        ? (v) => compare(v, numbers) <= 0
        : (v) => compare(v, bump(numbers, given)) < 0;
    case "~": {
      const upper = given === 1 ? bump(numbers, 1) : bump(numbers, 2);
      return (v) => compare(v, numbers) >= 0 && compare(v, upper) < 0;
    }
    case "^": {
      // 0 でない最初の桁を上げる（`^0.2.3` → `<0.3.0`）。省いた桁は上げる対象にしない（`^0.x` → `<1.0.0`）
      let index = numbers.findIndex((n) => n !== 0);
      if (index === -1 || index >= given) {
        index = given - 1;
      }
      const upper = bump(numbers, index + 1);
      return (v) => compare(v, numbers) >= 0 && compare(v, upper) < 0;
    }
    default:
      return null;
  }
}

/**
 * Node.js の版の範囲（npm の semver の書き方）を読む。読めない書き方なら null。
 * `lts/*` や `node` のような nvm の別名も、版に直せないので null。
 */
export function parseNodeRange(text: string): Predicate | null {
  const alternatives: Predicate[] = [];
  for (const raw of text.split("||")) {
    const alternative = raw.trim();
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(alternative);
    const comparators: Predicate[] = [];
    if (hyphen !== null) {
      const low = semverComparator(`>=${hyphen[1]}`);
      const high = semverComparator(`<=${hyphen[2]}`);
      if (low === null || high === null) {
        return null;
      }
      comparators.push(low, high);
    } else {
      // `>= 22` のように記号と版の間に空白があっても 1 つの比較として読む
      const tokens = alternative.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/\s+/);
      for (const token of tokens) {
        const predicate = semverComparator(token);
        if (predicate === null) {
          return null;
        }
        comparators.push(predicate);
      }
    }
    alternatives.push((v) => comparators.every((c) => c(v)));
  }
  return (v) => alternatives.some((a) => a(v));
}

function pep440Clause(text: string): Predicate | null {
  const match = /^(===|==|!=|~=|>=|<=|>|<)\s*(.+)$/.exec(text.trim());
  if (match === null) {
    return null;
  }
  const op = match[1] ?? "";
  const operand = (match[2] ?? "").trim();
  if (operand.endsWith(".*")) {
    const prefix = parseNumbers(operand.slice(0, -2));
    if (prefix === null || (op !== "==" && op !== "!=")) {
      return null;
    }
    const matches: Predicate = (v) => prefix.every((n, i) => (v[i] ?? 0) === n);
    return op === "==" ? matches : (v) => !matches(v);
  }
  const numbers = parseNumbers(operand);
  if (numbers === null) {
    return null;
  }
  switch (op) {
    case "==":
    case "===":
      return (v) => compare(v, numbers) === 0;
    case "!=":
      return (v) => compare(v, numbers) !== 0;
    case ">=":
      return (v) => compare(v, numbers) >= 0;
    case "<=":
      return (v) => compare(v, numbers) <= 0;
    case ">":
      return (v) => compare(v, numbers) > 0;
    case "<":
      return (v) => compare(v, numbers) < 0;
    case "~=": {
      if (numbers.length < 2) {
        return null;
      }
      const prefix = numbers.slice(0, -1);
      return (v) => compare(v, numbers) >= 0 && prefix.every((n, i) => (v[i] ?? 0) === n);
    }
    default:
      return null;
  }
}

/**
 * Python の版の指定（PEP 440。`requires-python` など）を読む。読めない書き方なら null。
 * 演算子のない `3.14` は `.python-version` の書き方として、その系列（`==3.14.*`）と読む。
 */
export function parsePythonSpecifier(text: string): Predicate | null {
  const trimmed = text.trim();
  const bare = parseNumbers(trimmed);
  if (bare !== null) {
    return (v) => bare.every((n, i) => (v[i] ?? 0) === n);
  }
  const clauses: Predicate[] = [];
  for (const raw of trimmed.split(",")) {
    const clause = pep440Clause(raw);
    if (clause === null) {
      return null;
    }
    clauses.push(clause);
  }
  return (v) => clauses.every((c) => c(v));
}

/** 版の書き方の種類。Node.js（semver）か Python（PEP 440）か */
export type RangeSyntax = "node" | "python";

/**
 * 同じものの版を書いた複数の値が、互いに矛盾しないかを見る。
 * - すべて同じ文字列（前後の空白と先頭の `v` を除く）なら、その値
 * - 1 つの版そのもの（3 桁の版。同じ版が複数あってもよい）が 1 つだけあり、ほかの値がすべてその版を含む範囲なら、
 *   その版（もっとも具体的な値）
 * - それ以外は null（食い違い。範囲どうしが重なるかまでは調べず、人に確かめてもらう）
 */
export function reconcileVersions(values: readonly string[], syntax: RangeSyntax): string | null {
  const normalized = [...new Set(values.map((v) => v.trim().replace(/^v(?=\d)/i, "")))];
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length === 1) {
    return normalized[0] ?? null;
  }
  const exacts = normalized.filter((v) => exactVersion(v) !== null);
  if (exacts.length !== 1) {
    return null;
  }
  const [exact] = exacts;
  const numbers = exact === undefined ? null : exactVersion(exact);
  if (exact === undefined || numbers === null) {
    return null;
  }
  const parse = syntax === "node" ? parseNodeRange : parsePythonSpecifier;
  for (const value of normalized) {
    if (value === exact) {
      continue;
    }
    const predicate = parse(value);
    if (predicate === null || !predicate(numbers)) {
      return null;
    }
  }
  return exact;
}
