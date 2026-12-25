/**
 * 置き場所に書く文の中の、手元のパスを直す（docs/decisions.md「#440」）。
 *
 * - リポジトリと Okloom の worktree の中は、そこからの相対パスにする（どのファイルかは読める）
 * - 家のディレクトリは `~` にする
 * - ほかの手元の絶対パスは `<手元のパス>/<最後の名前>` にする
 * - 相対パス・行番号・コミットの ID・URL・どの機械にもある場所（`/usr`・`/etc`・`/tmp` など）はそのまま残す
 */
import { readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { withRealPath } from "./real-path.ts";
import { escapeRegExp } from "./redact.ts";

export const HIDDEN_PATH = "<手元のパス>";

/** 区切り。JSON やシェルの文字列の中で重ねた `\` も 1 つと数える */
const SEP = String.raw`(?:\\{1,4}/?|/{1,2})`;
/** パスの名前の続きではない所 */
const END = String.raw`(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])`;
/**
 * 手元のファイルを指す URL の中の、パスの始まり：Vite の `/@fs`・ホストのない `webpack:///`・`webpack-internal:///`・
 * エディターの `vscode://file/`
 */
const IN_URL = String.raw`(?:(?<=/@fs/?|://file/?)|(?<=(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,30}://)(?=/)|(?<=:///)(?=[A-Za-z]:))`;
/**
 * パスの始まり。URL や相対パスの途中と見分ける。`-I/home/…` のような 1 文字のオプション・文字列の中の `\n`・色の
 * 制御文字のすぐ後は、始まりとみなす
 */
const START = String.raw`(?:(?<![A-Za-z0-9_~.%/\\-])(?<!:(?=//))|(?<=(?:^|[\s"'])-[A-Za-z])|(?<=\\[nrt])|(?<=\x1b\[[\d;]*m)|${IN_URL})`;
const FILE_URL = "(?:file:/{2,3})?";
/** 名前 1 つ（区切り・空白・引用符・括弧まで） */
const NAME = String.raw`[^\s\\/:*?"'<>|\x60()\[\]{},;]+`;
/** 続く名前の列 */
const REST = `(?:${SEP}${NAME})*${SEP}?`;

type Root = { readonly path: string; readonly kind: "relative" | "worktrees" | "scratch" | "home" };

/**
 * 絶対パスを、書き方の違い（区切り・`file://`・`/c/…`・`/mnt/c/…`・macOS の `/private`・URL の符号化）も含めて照らす形。
 * 名前が 1 つだけのパス（`/app`・`C:\\app`）は、API の経路などと見分けられる書き方だけを照らす
 */
function pathSource(path: string): string | null {
  // WSL の /mnt/c/… は、Windows の C:\\… と同じ場所
  const drive = /^(?:([A-Za-z]):(?=[\\/])|\/mnt\/([a-z])(?=\/))/.exec(path);
  const linked = /^\/private(?=\/(?:var|tmp|etc)\/)/.exec(path)?.[0] ?? "";
  const names = path
    .slice(drive?.[0].length ?? linked.length)
    .split(/[\\/]+/)
    .filter((name) => name !== "");
  if (names.length < (drive === null ? 2 : 1)) return null;
  const parts = names.map((name) => {
    const encoded = encodeURI(name);
    return encoded === name
      ? escapeRegExp(name)
      : `(?:${escapeRegExp(name)}|${escapeRegExp(encoded)})`;
  });
  const letter = (drive?.[1] ?? drive?.[2] ?? "").toLowerCase();
  // ドライブの文字は、大文字と小文字を区別しない OS でも 2 通りに書かれる
  const either = `[${letter}${letter.toUpperCase()}]`;
  const short = names.length < 2 ? "" : `|/${either}`;
  const head =
    drive !== null
      ? String.raw`(?:(?:\\{2,4}\?\\{1,2})?${either}:|/mnt/${either}|/cygdrive/${either}${short})`
      : /^\/(?:private\/)?(?:var|tmp|etc)\//.test(path)
        ? "(?:/private)?"
        : "";
  return `${FILE_URL}${head}${SEP}${parts.join(SEP)}`;
}

/** 全体か、ドライブのコロンだけを URL の符号化で書いたパスを照らす形。名前が 1 つだけなら null */
function encodedPathSource(path: string): string | null {
  const drive = /^([A-Za-z]):(?=[\\/])/.exec(path)?.[1]?.toLowerCase();
  const names = path
    .slice(drive === undefined ? 0 : 2)
    .split(/[\\/]+/)
    .filter((name) => name !== "");
  if (names.length < 2) return null;
  const sep = "(?:%(?:5[Cc]|2[Ff]))+";
  const parts = names.map((name) => escapeRegExp(encodeURIComponent(name)));
  const end = "(?![A-Za-z0-9_-])";
  if (drive === undefined) return `${sep}${parts.join(sep)}${end}`;
  const either = `[${drive}${drive.toUpperCase()}]`;
  const plain = names.map(
    (name) =>
      `(?:${[name, encodeURI(name), encodeURIComponent(name)].map(escapeRegExp).join("|")})`,
  );
  return `(?:${either}(?::|%3[Aa])${sep}${parts.join(sep)}|${either}%3[Aa]${SEP}${plain.join(SEP)})${end}`;
}

/** ディレクトリの入っているリポジトリの、作業ツリーと元の作業ツリー（worktree のとき） */
function repositoryRoots(cwd: string): string[] {
  let top = resolve(cwd);
  for (;;) {
    const dotGit = join(top, ".git");
    const stat = statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory() === true) return [top];
    if (stat?.isFile() === true) {
      try {
        const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
        if (gitDir === undefined) return [top];
        const full = resolve(top, gitDir);
        const common = resolve(full, readFileSync(join(full, "commondir"), "utf8").trim());
        return [top, dirname(common)];
      } catch {
        return [top];
      }
    }
    const parent = dirname(top);
    if (parent === top) return [resolve(cwd)];
    top = parent;
  }
}

/**
 * 手元のパスを直す関数を作る。cwd は対象のリポジトリの中のディレクトリ。knownOnly なら、この機械に実際にある場所
 * （リポジトリ・worktree・家のディレクトリ。URL の符号化で書いたものも）だけを直し、`/home/…` のような形だけでは直さない
 */
export function createPathHider(input: {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly knownOnly?: boolean;
}): (text: string) => string {
  const { env } = input;
  const homes = [...new Set([env.HOME, env.USERPROFILE, homedir()])].filter(
    (path): path is string => path !== undefined && path !== "" && isAbsolute(path),
  );
  const okloomHomes = [env.OKLOOM_HOME, ...homes.map((home) => join(home, ".okloom"))].filter(
    (path): path is string => path !== undefined && path !== "",
  );
  const roots: Root[] = [
    ...repositoryRoots(input.cwd).map((path) => ({ path, kind: "relative" as const })),
    ...okloomHomes.map((path) => ({ path: resolve(path), kind: "worktrees" as const })),
    { path: tmpdir(), kind: "scratch" },
    ...homes.map((path) => ({ path, kind: "home" as const })),
  ];
  // Linux でも、WSL から見た Windows のドライブは大文字と小文字を区別しない
  const flagsOf = (path: string): string =>
    process.platform === "linux" && !/^\/mnt\/[a-z]\//.test(path) ? "gu" : "giu";
  const rules: { readonly pattern: RegExp; readonly replace: (...groups: string[]) => string }[] =
    [];
  const seen = new Set<string>();
  const known = roots
    .flatMap(({ path, kind }) => withRealPath(path).map((form) => ({ path: form, kind })))
    .filter(({ path, kind }) => {
      const key = `${kind}:${path}`;
      return !seen.has(key) && seen.add(key) !== undefined;
    })
    .sort((a, b) => b.path.length - a.path.length);
  const order = ["worktrees", "relative", "scratch", "home"] as const;
  for (const kind of order) {
    for (const { path } of known.filter((root) => root.kind === kind)) {
      const source = pathSource(path);
      if (source === null) continue;
      const flags = flagsOf(path);
      if (kind === "worktrees") {
        rules.push({
          pattern: new RegExp(
            `${START}${source}${SEP}repos${SEP}${NAME}${SEP}worktrees${SEP}${NAME}${SEP}(?=${NAME})`,
            flags,
          ),
          replace: () => "",
        });
      } else if (kind === "scratch") {
        rules.push({
          pattern: new RegExp(`${START}${source}${SEP}okloom-${NAME}${SEP}(?=${NAME})`, flags),
          replace: () => "",
        });
      } else {
        const whole = kind === "relative" ? "." : "~";
        const inside = kind === "relative" ? "" : "~/";
        rules.push({
          pattern: new RegExp(`${START}${source}${END}(${SEP})?`, flags),
          replace: (_match, sep) => (sep === undefined ? whole : inside),
        });
      }
      const encoded =
        input.knownOnly === true && (kind === "relative" || kind === "home")
          ? encodedPathSource(path)
          : null;
      if (encoded !== null) {
        rules.push({ pattern: new RegExp(encoded, flags), replace: () => HIDDEN_PATH });
      }
      if (kind === "relative" || kind === "home") {
        // claude の記録の置き場所の名前（パスの記号を `-` にしたもの）
        const joined = path.replace(/[^A-Za-z0-9]/g, "-");
        if (joined.length >= 8) {
          rules.push({
            pattern: new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(joined)}[A-Za-z0-9-]*`, flags),
            replace: () => HIDDEN_PATH,
          });
        }
      }
    }
  }
  return (text) => {
    let out = text;
    for (const { pattern, replace } of rules) out = out.replace(pattern, replace);
    return input.knownOnly === true ? out : hideOtherPaths(out);
  };
}

/** 利用者の名前。空白を含む名前は、後に区切りが続くときだけ 2 つめ・3 つめの語も名前とみなす */
const USER = String.raw`(?:${NAME}(?: ${NAME}){1,2}(?=[\\/])|${NAME})`;
const WINDOWS_PATH = new RegExp(
  `${START}${FILE_URL}(?:\\\\{2,4}\\?\\\\{1,2})?[A-Za-z]:${SEP}(?:Users${SEP}${USER}|Documents and Settings${SEP}${USER}|${NAME})${REST}`,
  "giu",
);
/** どの Windows にもある場所 */
const WINDOWS_COMMON =
  /^(?:file:\/{2,3})?(?:\\+\?\\+)?[a-z]:[\\/]+(?:windows|program|programdata)(?![\w-])/i;
/** HTTP のメソッドの後の `/home/…` は、API の経路 */
const NOT_ROUTE = String.raw`(?<!\b(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)[ \t]+)`;
const POSIX_PATH = new RegExp(
  `${START}${NOT_ROUTE}${FILE_URL}\\\\?/(?:(?:System${SEP}Volumes${SEP}Data${SEP})?(?:(?:var|export|usr)${SEP})?(?:home|Users)${SEP}${USER}|(?:(?:mnt|cygdrive)${SEP})?[a-z]${SEP}Users${SEP}${USER}|(?:Volumes|media|mnt|run${SEP}media|run${SEP}user|(?:private${SEP})?var${SEP}folders)${SEP}${NAME}|root(?=\\\\?/))${REST}`,
  "gu",
);

/** Windows の共有の書き方：WSL の中・ドライブの管理用の共有・利用者のディレクトリを含むもの */
const UNC_PATH = new RegExp(
  `${START}(?:(?:\\\\{2,4}|//)wsl(?:\\.localhost|\\$)${SEP}${NAME}|\\\\{2,4}${NAME}${SEP}(?:[A-Za-z]\\$|(?:${NAME}${SEP}){0,3}(?=(?:Users|home)${SEP})))${REST}`,
  "giu",
);
const ENCODED_SEP = "(?:%5C|%2F)+";
const ENCODED_NAME = String.raw`(?:[^\s"'<>&%#?()\[\]{},;\x60]|%(?!5C|2F|3A)[0-9A-F]{2})+`;
/** URL の符号化をしたパス。ドライブのない形は、API の経路と見分けるため、利用者の名前の後も続くものだけ */
const ENCODED_PATH = new RegExp(
  `(?:[A-Z]%3A${ENCODED_SEP}(?:Users${ENCODED_SEP})|%2F(?:home|Users)%2F(?=${ENCODED_NAME}${ENCODED_SEP}${ENCODED_NAME}))${ENCODED_NAME}(?:${ENCODED_SEP}${ENCODED_NAME})*`,
  "gi",
);

/** 知らない利用者やディスクの絶対パスは、最後の名前だけを残す */
function hideOtherPaths(text: string): string {
  const hide = (path: string): string => {
    const name = path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]+/)
      .at(-1);
    // 利用者の名前やディスクの名前で終わるパスは、名前も出さない
    const short =
      /(?:^|[\\/])(?:home|users|volumes|media|mnt|root|documents and settings)[\\/]+[^\\/]*[\\/]*$/i;
    return name === undefined || short.test(path) ? HIDDEN_PATH : `${HIDDEN_PATH}/${name}`;
  };
  return text
    .replace(ENCODED_PATH, (path) => hide(path.replace(/%5C|%2F/gi, "/")))
    .replace(UNC_PATH, hide)
    .replace(WINDOWS_PATH, (path) => (WINDOWS_COMMON.test(path) ? path : hide(path)))
    .replace(POSIX_PATH, hide);
}
