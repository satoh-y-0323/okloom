/**
 * 判定するコミットを、作業ツリーと控えの状態に左右されずに見る（docs/decisions.md「#438」）。
 *
 * - verifyCommits：ベースと判定するコミットの、ディレクトリと変わったファイルの中身を、ハッシュを ID と照らして確かめる
 * - judgedNumstat・judgedPatch：差分を、ベースのコミットの .gitattributes で出す。属性の指定がないのに git がバイナリと
 *   見た変更でも、中身のほとんどが文字なら、文字の差分として扱う
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import {
  type GitObject,
  GitObjectError,
  isTreeEntry,
  parseTree,
  readObjects,
  spawnGit,
  type TreeEntry,
  treeOfCommit,
} from "./git.ts";
import { assertRefsExpected, assertWorktreeUnchanged } from "./worktree-guard.ts";

/** 1 回にまとめて読むファイルの数 */
const BLOBS_AT_ONCE = 500;

/** コミットの ID（省略しない形） */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * worktree の中での名前（HEAD など）の指すコミットの ID。ここの判定の処理は ID だけを受け取る。名前は、動かす場所と時によって
 * 別のコミットを指すため
 */
export function commitIdOf(worktree: string, name: string): string {
  assertWorktreeUnchanged(worktree);
  const [commit] = readObjects([`${name}^{commit}`], { cwd: worktree });
  if (!commit) throw new GitObjectError(`コミットを読めません: ${name}`);
  return commit.oid;
}

/**
 * head のすべてのディレクトリと、base から変わったところの両方の中身を読み、ハッシュが ID と合うことを確かめて、読んだものを
 * 返す。合わなければ GitObjectError。変わっていないファイルの中身は、作業ツリーとの照らし合わせ（worktreeContentStatus）で
 * 確かめる。base と head はコミットの ID
 */
export function verifyCommits(
  worktree: string,
  base: string,
  head: string,
): ReadonlyMap<string, GitObject> {
  for (const id of [base, head]) {
    if (!COMMIT_ID.test(id)) throw new GitObjectError(`コミットの ID ではありません: ${id}`);
  }
  assertWorktreeUnchanged(worktree);
  const verified = new Map<string, GitObject>();
  const read = (oids: readonly string[]): GitObject[] =>
    readObjects(oids, { cwd: worktree }).map((object, i) => {
      if (object === null) throw new GitObjectError(`git のオブジェクトがありません: ${oids[i]}`);
      verified.set(object.oid, object);
      return object;
    });
  const commits = readObjects([`${base}^{commit}`, `${head}^{commit}`], { cwd: worktree });
  const [baseTree, headTree] = commits.map((commit, i) => {
    if (commit === null) throw new GitObjectError(`コミットを読めません: ${[base, head][i]}`);
    verified.set(commit.oid, commit);
    return treeOfCommit(commit);
  });
  /** 同じ場所のディレクトリの組。片方にしかなければ null */
  let level: { readonly before: string | null; readonly after: string | null }[] = [
    { before: baseTree ?? null, after: headTree ?? null },
  ];
  const known = new Map<string, readonly TreeEntry[]>();
  const blobs = new Set<string>();
  while (level.length > 0) {
    const wanted = level.flatMap(({ before, after }) =>
      before === after ? [after] : [before, after],
    );
    const missing = [...new Set(wanted)].filter(
      (oid): oid is string => oid !== null && !known.has(oid),
    );
    for (const tree of read(missing)) {
      if (tree.type !== "tree") {
        throw new GitObjectError(`git のディレクトリではありません: ${tree.oid}`);
      }
      known.set(tree.oid, parseTree(tree.data, tree.oid.length / 2));
    }
    const next: typeof level = [];
    for (const { before, after } of level) {
      const entries = (oid: string | null) =>
        new Map((oid === null ? [] : (known.get(oid) ?? [])).map((e) => [e.name, e]));
      const [was, now] = [entries(before), entries(after)];
      for (const name of new Set([...was.keys(), ...now.keys()])) {
        const [a, b] = [was.get(name), now.get(name)];
        const treeOf = (e: TreeEntry | undefined) =>
          e !== undefined && isTreeEntry(e) ? e.oid : null;
        // 変わっていないディレクトリも、head の側は中まで確かめる
        if (treeOf(a) !== null || treeOf(b) !== null) {
          next.push({ before: treeOf(a), after: treeOf(b) });
        }
        if (a?.oid === b?.oid) continue;
        for (const e of [a, b]) {
          if (e !== undefined && !isTreeEntry(e) && e.mode !== "160000") blobs.add(e.oid);
        }
      }
    }
    const seen = new Set<string>();
    level = next.filter(({ before, after }) => {
      const key = `${before} ${after}`;
      return seen.has(key) ? false : seen.add(key) !== undefined;
    });
  }
  const list = [...blobs];
  for (let i = 0; i < list.length; i += BLOBS_AT_ONCE) read(list.slice(i, i + BLOBS_AT_ONCE));
  return verified;
}

/** 実行の終わりに push するコミットを、push の直前にもう一度確かめる。中身と、利用者の clone の設定・参照の両方 */
export function assertReadyToPush(worktree: string, base: string, commit: string): void {
  verifyCommits(worktree, base, commit);
  assertRefsExpected(worktree, commit);
}

/** NUL を除いた中身のほとんどが、文字として読めるか */
export function looksLikeText(data: Buffer): boolean {
  const text = data.toString("utf8").replaceAll("\0", "");
  if (text === "") return false;
  // 文字にならない所と、改行・タブ・改頁のほかの制御文字
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を数える
  const unreadable = text.match(/[\u0001-\u0008\u000b\u000e-\u001a\u001c-\u001f\u007f\ufffd]/g);
  return (unreadable?.length ?? 0) / text.length <= 0.4;
}

type DiffGit = (
  args: readonly string[],
  /** asText：文字として扱うファイル（--text は、行の数と要約には効かない） */
  options?: { readonly input?: string; readonly asText?: readonly string[] },
) => string;

/** 属性のファイルの 1 行にできる、リポジトリのルートからのパス（引用符と、ワイルドカードの文字を避ける） */
function attributePattern(path: string): string {
  const literal = path.replace(/[\\*?[]/g, "\\$&");
  const quoted = literal.replace(/[\\"]/g, "\\$&").replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 制御文字を 8 進数の形にする
    /[\u0000-\u001f\u007f]/g,
    (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`,
  );
  return `"/${quoted}"`;
}

/** 判定に使うコミットの差分を出す、一時的なリポジトリ */
export type JudgedRepo = {
  /** git を動かし、標準出力を返す。失敗は例外 */
  readonly git: DiffGit;
  readonly close: () => void;
};

/**
 * 2 つのコミットの、ハッシュを確かめたもの（verifyCommits）だけを写した一時的なリポジトリを作る。利用者の clone の
 * オブジェクトと設定が、確かめた後に変わっても、ここで出す差分は変わらない。作業ツリーには、ベースのコミットの
 * .gitattributes だけを置く（コミット同士の差分の属性は、git が作業ツリーから読む。--attr-source は git 2.41 から）
 */
export function openJudgedRepo(worktree: string, base: string, head: string): JudgedRepo {
  const verified = verifyCommits(worktree, base, head);
  const dir = mkdtempSync(join(tmpdir(), "okloom-diff-"));
  const close = (): void => rmSync(dir, { recursive: true, force: true });
  try {
    const place = join(dir, "git");
    const tree = join(dir, "tree");
    for (const path of [tree, join(place, "refs"), join(place, "objects")]) {
      mkdirSync(path, { recursive: true });
    }
    writeFileSync(join(place, "HEAD"), "ref: refs/heads/none\n");
    writeFileSync(
      join(place, "config"),
      base.length === 64
        ? "[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n"
        : "[core]\n\trepositoryformatversion = 0\n",
    );
    const write = ({ oid, type, data }: GitObject): void => {
      const file = join(place, "objects", oid.slice(0, 2), oid.slice(2));
      mkdirSync(dirname(file), { recursive: true });
      const header = Buffer.from(`${type} ${data.length}\0`);
      writeFileSync(file, deflateSync(Buffer.concat([header, data]), { level: 1 }));
    };
    for (const object of verified.values()) write(object);
    const attributes = join(dir, "attributes");
    const git: DiffGit = (args, { input, asText = [] } = {}) => {
      writeFileSync(attributes, asText.map((path) => `${attributePattern(path)} diff\n`).join(""));
      const result = spawnGit(
        [
          "--git-dir",
          place,
          "--work-tree",
          tree,
          "-c",
          "core.quotepath=false",
          // 利用者全体の属性にも左右されない
          "-c",
          `core.attributesFile=${attributes}`,
          ...args,
        ],
        {
          cwd: tree,
          indexFile: join(dir, "index"),
          ...(input === undefined ? {} : { input, stdio: "pipe" as const }),
        },
      );
      if (result.error !== undefined) throw result.error;
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
      return result.stdout;
    };
    // git 自身も、この機械で置けない名前のファイルは取り出さない
    const paths = nulList(git(["ls-tree", "-r", "-z", "--name-only", base])).filter(
      (path) => /(?:^|\/)\.gitattributes$/.test(path) && !/[\r\n\\:]|(?:^|\/)\.\.?\//.test(path),
    );
    const files = readObjects(
      paths.map((path) => `${base}:${path}`),
      { cwd: worktree },
    );
    const listed = nulList(git(["ls-tree", "-r", "-z", base])).map((line) => line.split("\t"));
    const expected = new Map(
      listed.map(([info = "", ...name]) => [name.join("\t"), info.split(" ")[2]]),
    );
    for (const [i, path] of paths.entries()) {
      const file = files[i];
      if (file?.type !== "blob") continue;
      if (file.oid !== expected.get(path)) {
        throw new GitObjectError(`コミット ${base} の中身を確かめられません: ${path}`);
      }
      mkdirSync(join(tree, dirname(path)), { recursive: true });
      writeFileSync(join(tree, path), file.data);
    }
    return { git, close };
  } catch (error) {
    close();
    throw error;
  }
}

function withJudgedRepo<T>(
  worktree: string,
  base: string,
  head: string,
  use: (git: DiffGit) => T,
): T {
  const repo = openJudgedRepo(worktree, base, head);
  try {
    return use(repo.git);
  } finally {
    repo.close();
  }
}

const nulList = (text: string): string[] => text.split("\0").filter((item) => item !== "");
const NUMSTAT = ["diff", "--numstat", "-z", "--no-renames", "--ignore-submodules=dirty"];

/** 数字の並び（numstat）と、文字の差分として扱うバイナリのパス */
function numstatOf(
  git: DiffGit,
  worktree: string,
  base: string,
  head: string,
): { readonly lines: string[]; readonly textual: string[] } {
  const lines = nulList(git([...NUMSTAT, base, head]));
  const binary = lines
    .map((line) => /^-\t-\t(.*)$/s.exec(line)?.[1])
    .filter((path): path is string => path !== undefined);
  if (binary.length === 0) return { lines, textual: [] };
  // ベースの属性で差分を出さないと決めてあるもの（生成物など）は、そのまま従う
  const attributes = nulList(
    git(["check-attr", "--stdin", "-z", "diff"], { input: `${binary.join("\0")}\0` }),
  );
  const undecided = binary.filter((_, i) => attributes[i * 3 + 2] !== "unset");
  // 名前に改行のあるファイルは中身を読めないので、文字として扱う
  const readable = undecided.filter((path) => !/[\r\n]/.test(path));
  const objects = readObjects(
    readable.flatMap((path) => [`${base}:${path}`, `${head}:${path}`]),
    { cwd: worktree },
  );
  const unreadable = readable.filter(
    (_, i) =>
      !objects
        .slice(i * 2, i * 2 + 2)
        .some((object) => object?.type === "blob" && looksLikeText(object.data)),
  );
  const textual = undecided.filter((path) => !unreadable.includes(path));
  if (textual.length === 0) return { lines, textual };
  return { lines: nulList(git([...NUMSTAT, base, head], { asText: textual })), textual };
}

/** `git diff --numstat -z --no-renames` と同じ形の、判定に使う行の数。base と head はコミットの ID */
export function judgedNumstat(worktree: string, base: string, head: string): string {
  return withJudgedRepo(worktree, base, head, (git) =>
    numstatOf(git, worktree, base, head)
      .lines.map((line) => `${line}\0`)
      .join(""),
  );
}

/** `git diff --name-status -z --no-renames` の出力。base と head はコミットの ID */
export function judgedNameStatus(worktree: string, base: string, head: string): string {
  return withJudgedRepo(worktree, base, head, (git) =>
    git(["diff", "--name-status", "-z", "--no-renames", "--ignore-submodules=dirty", base, head]),
  );
}

/** 評価役に見せる差分と、その要約（`--stat`）。base と head はコミットの ID */
export function judgedPatch(
  worktree: string,
  base: string,
  head: string,
): { readonly patch: string; readonly stat: string } {
  return withJudgedRepo(worktree, base, head, (git) => {
    const { textual } = numstatOf(git, worktree, base, head);
    const diff = (flags: readonly string[]): string =>
      git(["diff", "--no-color", "--ignore-submodules=dirty", ...flags, base, head], {
        asText: textual,
      });
    return { patch: diff([]), stat: diff(["--stat"]) };
  });
}
