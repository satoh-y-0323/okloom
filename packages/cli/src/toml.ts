/**
 * TOML を読む小さな読み取り器。スタックの検出（stack-detect.ts）が `pyproject.toml`・`uv.lock`・`poetry.lock` を
 * 読むのに使う。npm の依存を増やさない方針（CLAUDE.md）なので自前で書く（docs/decisions.md「M3 #90」）。
 *
 * 扱うもの：表（`[a.b]`）、表の配列（`[[a]]`）、点で区切ったキーと引用符のキー、基本の文字列と複数行の文字列
 * （エスケープ）、リテラル文字列（`'...'`・`'''...'''`）、整数・浮動小数・真偽値、配列（複数行・末尾のカンマ・
 * コメント）、インラインの表。日時は文字列のまま返す。仕様の細部（キーの重複定義の禁止など）は確かめない。
 * 読めない書き方に当たると TomlError を投げる（呼び出し側は、そのファイルを読めなかったとして扱う）。
 */

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export type TomlTable = { [key: string]: TomlValue };

export class TomlError extends Error {
  override name = "TomlError";
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class Reader {
  private pos = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text.replace(/\r\n/g, "\n");
  }

  private fail(message: string): never {
    const line = this.text.slice(0, this.pos).split("\n").length;
    throw new TomlError(`${line} 行目: ${message}`);
  }

  private peek(offset = 0): string {
    return this.text[this.pos + offset] ?? "";
  }

  private startsWith(token: string): boolean {
    return this.text.startsWith(token, this.pos);
  }

  /** 空白（改行を含めるか選ぶ）とコメントを読み飛ばす */
  private skip(newlines: boolean): void {
    for (;;) {
      const c = this.peek();
      if (c === " " || c === "\t" || (newlines && c === "\n")) {
        this.pos++;
      } else if (c === "#") {
        while (this.pos < this.text.length && this.peek() !== "\n") {
          this.pos++;
        }
      } else {
        return;
      }
    }
  }

  private endOfLine(): void {
    this.skip(false);
    if (this.pos < this.text.length && this.peek() !== "\n") {
      this.fail(`行の終わりに余分なもの「${this.peek()}」があります`);
    }
  }

  parse(): TomlTable {
    const root: TomlTable = {};
    let current = root;
    for (;;) {
      this.skip(true);
      if (this.pos >= this.text.length) {
        return root;
      }
      if (this.startsWith("[[")) {
        this.pos += 2;
        const keys = this.keyPath();
        this.skip(false);
        if (!this.startsWith("]]")) {
          this.fail("表の配列の見出しが「]]」で閉じていません");
        }
        this.pos += 2;
        this.endOfLine();
        const parent = this.descend(root, keys.slice(0, -1));
        const last = keys[keys.length - 1] ?? "";
        const existing = parent[last];
        const table: TomlTable = {};
        if (existing === undefined) {
          parent[last] = [table];
        } else if (Array.isArray(existing)) {
          existing.push(table);
        } else {
          this.fail(`「${last}」は表の配列ではありません`);
        }
        current = table;
      } else if (this.peek() === "[") {
        this.pos++;
        const keys = this.keyPath();
        this.skip(false);
        if (this.peek() !== "]") {
          this.fail("表の見出しが「]」で閉じていません");
        }
        this.pos++;
        this.endOfLine();
        current = this.descend(root, keys);
      } else {
        this.keyValue(current);
        this.endOfLine();
      }
    }
  }

  /** キーの並びをたどって表を返す（なければ作る）。表の配列なら最後の要素に入る */
  private descend(table: TomlTable, keys: readonly string[]): TomlTable {
    let current = table;
    for (const key of keys) {
      const value = current[key];
      if (value === undefined) {
        const next: TomlTable = {};
        current[key] = next;
        current = next;
      } else if (isTable(value)) {
        current = value;
      } else if (Array.isArray(value) && isTable(value[value.length - 1])) {
        current = value[value.length - 1] as TomlTable;
      } else {
        this.fail(`「${key}」は表ではありません`);
      }
    }
    return current;
  }

  private keyValue(table: TomlTable): void {
    const keys = this.keyPath();
    this.skip(false);
    if (this.peek() !== "=") {
      this.fail("キーの後に「=」がありません");
    }
    this.pos++;
    this.skip(false);
    const value = this.value();
    const parent = this.descend(table, keys.slice(0, -1));
    parent[keys[keys.length - 1] ?? ""] = value;
  }

  private keyPath(): string[] {
    const keys: string[] = [];
    for (;;) {
      this.skip(false);
      const c = this.peek();
      if (c === '"') {
        keys.push(this.basicString());
      } else if (c === "'") {
        keys.push(this.literalString());
      } else {
        const match = /^[A-Za-z0-9_-]+/.exec(this.text.slice(this.pos));
        if (match === null) {
          this.fail("キーが読めません");
        }
        keys.push(match[0]);
        this.pos += match[0].length;
      }
      this.skip(false);
      if (this.peek() !== ".") {
        return keys;
      }
      this.pos++;
    }
  }

  private value(): TomlValue {
    const c = this.peek();
    if (this.startsWith('"""')) {
      return this.multilineBasicString();
    }
    if (this.startsWith("'''")) {
      return this.multilineLiteralString();
    }
    if (c === '"') {
      return this.basicString();
    }
    if (c === "'") {
      return this.literalString();
    }
    if (c === "[") {
      return this.array();
    }
    if (c === "{") {
      return this.inlineTable();
    }
    if (this.startsWith("true")) {
      this.pos += 4;
      return true;
    }
    if (this.startsWith("false")) {
      this.pos += 5;
      return false;
    }
    const rest = this.text.slice(this.pos);
    const match =
      /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?/.exec(rest) ??
      /^[0-9A-Za-z+\-_.:]+/.exec(rest);
    if (match === null) {
      this.fail("値が読めません");
    }
    this.pos += match[0].length;
    const raw = match[0];
    const number = raw.replace(/_/g, "");
    if (/^[+-]?\d+$/.test(number) || /^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(number)) {
      return Number(number);
    }
    // 日時など、数として読めないものは文字列のまま返す
    return raw;
  }

  private escape(): string {
    const c = this.peek();
    this.pos++;
    const simple: Record<string, string> = {
      b: "\b",
      t: "\t",
      n: "\n",
      f: "\f",
      r: "\r",
      e: "\u001b",
      '"': '"',
      "\\": "\\",
    };
    const mapped = simple[c];
    if (mapped !== undefined) {
      return mapped;
    }
    const length = c === "u" ? 4 : c === "U" ? 8 : c === "x" ? 2 : 0;
    if (length === 0) {
      this.fail(`読めないエスケープ「\\${c}」です`);
    }
    const hex = this.text.slice(this.pos, this.pos + length);
    if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== length) {
      this.fail("エスケープの 16 進数が読めません");
    }
    this.pos += length;
    return String.fromCodePoint(Number.parseInt(hex, 16));
  }

  private basicString(): string {
    this.pos++;
    let out = "";
    for (;;) {
      const c = this.peek();
      if (c === "" || c === "\n") {
        this.fail("文字列が閉じていません");
      }
      this.pos++;
      if (c === '"') {
        return out;
      }
      out += c === "\\" ? this.escape() : c;
    }
  }

  private literalString(): string {
    this.pos++;
    const end = this.text.indexOf("'", this.pos);
    const newline = this.text.indexOf("\n", this.pos);
    if (end === -1 || (newline !== -1 && newline < end)) {
      this.fail("文字列が閉じていません");
    }
    const out = this.text.slice(this.pos, end);
    this.pos = end + 1;
    return out;
  }

  private multilineBasicString(): string {
    this.pos += 3;
    if (this.peek() === "\n") {
      this.pos++;
    }
    let out = "";
    for (;;) {
      if (this.pos >= this.text.length) {
        this.fail("文字列が閉じていません");
      }
      if (this.startsWith('"""')) {
        this.pos += 3;
        // 閉じる引用符の直前の引用符（最大 2 つ）は中身
        for (let extra = 0; extra < 2 && this.peek() === '"'; extra++) {
          out += '"';
          this.pos++;
        }
        return out;
      }
      const c = this.peek();
      this.pos++;
      if (c === "\\") {
        if (/^[ \t]*\n/.test(this.text.slice(this.pos))) {
          // 行末のバックスラッシュ：次の空白でない文字まで読み飛ばす
          while (/[ \t\n]/.test(this.peek())) {
            this.pos++;
          }
        } else {
          out += this.escape();
        }
      } else {
        out += c;
      }
    }
  }

  private multilineLiteralString(): string {
    this.pos += 3;
    if (this.peek() === "\n") {
      this.pos++;
    }
    const end = this.text.indexOf("'''", this.pos);
    if (end === -1) {
      this.fail("文字列が閉じていません");
    }
    let close = end;
    while (this.text[close + 3] === "'") {
      close++;
    }
    const out = this.text.slice(this.pos, close);
    this.pos = close + 3;
    return out;
  }

  private array(): TomlValue[] {
    this.pos++;
    const items: TomlValue[] = [];
    for (;;) {
      this.skip(true);
      if (this.peek() === "]") {
        this.pos++;
        return items;
      }
      items.push(this.value());
      this.skip(true);
      if (this.peek() === ",") {
        this.pos++;
      } else if (this.peek() !== "]") {
        this.fail("配列の要素の後に「,」か「]」がありません");
      }
    }
  }

  private inlineTable(): TomlTable {
    this.pos++;
    const table: TomlTable = {};
    for (;;) {
      this.skip(true);
      if (this.peek() === "}") {
        this.pos++;
        return table;
      }
      this.keyValue(table);
      this.skip(true);
      if (this.peek() === ",") {
        this.pos++;
      } else if (this.peek() !== "}") {
        this.fail("インラインの表の要素の後に「,」か「}」がありません");
      }
    }
  }
}

/** TOML の文書を読む。読めなければ TomlError を投げる */
export function parseToml(text: string): TomlTable {
  return new Reader(text).parse();
}
