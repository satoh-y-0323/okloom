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
import { assertWorktreeUnchanged, worktreeOf } from "./worktree-guard.ts";

/** 1 回にまとめて読むファイルの数 */
const BLOBS_AT_ONCE = 500;

/**
 * head のすべてのディレクトリと、base から変わったところの両方の中身を読み、ハッシュが ID と合うことを確かめる。合わなければ
 * GitObjectError。変わっていないファイルの中身は、作業ツリーとの照らし合わせ（worktreeContentStatus）で確かめる
 */
export function verifyCommits(worktree: string, base: string, head: string): void {
  assertWorktreeUnchanged(worktree);
  const read = (oids: readonly string[]): GitObject[] =>
    readObjects(oids, { cwd: worktree }).map((object, i) => {
      if (object === null) throw new GitObjectError(`git のオブジェクトがありません: ${oids[i]}`);
      return object;
    });
  const commits = readObjects([`${base}^{commit}`, `${head}^{commit}`], { cwd: worktree });
  const [baseTree, headTree] = commits.map((commit, i) => {
    if (commit === null) throw new GitObjectError(`コミットを読めません: ${[base, head][i]}`);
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
  /** asText：属性の指定がないファイルを文字として扱う（--text は、行の数と要約には効かない） */
  options?: { readonly input?: string; readonly asText?: boolean },
) => string;

/**
 * ベースのコミットの .gitattributes だけを置いた作業ツリーで git を動かす。コミット同士の差分の属性は、git が作業ツリーから
 * 読む（index からは読まない。--attr-source は git 2.41 から）
 */
function withBaseAttributes<T>(worktree: string, base: string, use: (git: DiffGit) => T): T {
  assertWorktreeUnchanged(worktree);
  const commonDir = worktreeOf(worktree)?.commonDir;
  const dir = mkdtempSync(join(tmpdir(), "okloom-diff-"));
  try {
    const tree = join(dir, "tree");
    mkdirSync(tree);
    const textAttributes = join(dir, "attributes");
    writeFileSync(textAttributes, "* diff\n");
    const place =
      commonDir === undefined
        ? spawnGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
            cwd: worktree,
          }).stdout.trim()
        : commonDir;
    const git: DiffGit = (args, { input, asText = false } = {}) => {
      const result = spawnGit(
        [
          "--git-dir",
          place,
          "--work-tree",
          tree,
          "-c",
          "core.quotepath=false",
          // 利用者全体の属性にも左右されない（asText でなければ、ないファイルを指す）
          "-c",
          `core.attributesFile=${asText ? textAttributes : join(dir, "none")}`,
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
    for (const [i, path] of paths.entries()) {
      const file = files[i];
      if (file?.type !== "blob") continue;
      mkdirSync(join(tree, dirname(path)), { recursive: true });
      writeFileSync(join(tree, path), file.data);
    }
    return use(git);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const nulList = (text: string): string[] => text.split("\0").filter((item) => item !== "");
const literal = (path: string): string => `:(top,literal)${path}`;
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
  const counted = new Map(
    nulList(git([...NUMSTAT, base, head, "--", ...textual.map(literal)], { asText: true })).map(
      (line) => [line.split("\t").slice(2).join("\t"), line],
    ),
  );
  return {
    lines: lines.map((line) => counted.get(line.split("\t").slice(2).join("\t")) ?? line),
    textual,
  };
}

/** worktree の中での名前（HEAD など）を、コミットの ID にする。差分の git は共通ディレクトリで動き、HEAD が別のものを指す */
function commitIds(worktree: string, base: string, head: string): [string, string] {
  assertWorktreeUnchanged(worktree);
  const [from, to] = readObjects([`${base}^{commit}`, `${head}^{commit}`], { cwd: worktree });
  if (!from || !to) throw new GitObjectError(`コミットを読めません: ${from ? head : base}`);
  return [from.oid, to.oid];
}

/** `git diff --numstat -z --no-renames` と同じ形の、判定に使う行の数 */
export function judgedNumstat(worktree: string, from: string, to: string): string {
  const [base, head] = commitIds(worktree, from, to);
  return withBaseAttributes(worktree, base, (git) =>
    numstatOf(git, worktree, base, head)
      .lines.map((line) => `${line}\0`)
      .join(""),
  );
}

/** 評価役に見せる差分と、その要約（`--stat`） */
export function judgedPatch(
  worktree: string,
  from: string,
  to: string,
): { readonly patch: string; readonly stat: string } {
  const [base, head] = commitIds(worktree, from, to);
  return withBaseAttributes(worktree, base, (git) => {
    const { textual } = numstatOf(git, worktree, base, head);
    const both = (flags: readonly string[]): string => {
      const args = ["diff", "--no-color", "--ignore-submodules=dirty", ...flags];
      if (textual.length === 0) return git([...args, base, head]);
      const rest = textual.map((path) => `:(top,exclude,literal)${path}`);
      return [
        git([...args, base, head, "--", ":(top)", ...rest]),
        git([...args, base, head, "--", ...textual.map(literal)], { asText: true }),
      ].join("");
    };
    return { patch: both([]), stat: both(["--stat"]) };
  });
}
