/**
 * 判定するコミットを、作業ツリーと控えの状態に左右されずに見る（docs/decisions.md「#438」）。
 *
 * - verifyCommits：ベースと判定するコミットの、ディレクトリと変わったファイルの中身を、ハッシュを ID と照らして確かめる
 * - judgedNumstat・judgedPatch：差分を、ベースのコミットの .gitattributes で出す。属性の指定がないのに git がバイナリと
 *   見た変更でも、中身のほとんどが文字なら、文字の差分として扱う
 * - returnToJudged：コマンドを動かした後の worktree を、判定するコミットの中身に戻す（docs/decisions.md「#446」）
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { withoutCloudCredentials } from "./cloud-env.ts";
import {
  type GitObject,
  GitObjectError,
  isTreeEntry,
  LONG_PATHS,
  parseTree,
  readObjects,
  spawnGit,
  type TreeEntry,
  treeOfCommit,
} from "./git.ts";
import {
  assertRefsExpected,
  assertWorktreeUnchanged,
  mustRunGit,
  openScratchFor,
  shallowCommits,
  WorktreeChangedError,
  worktreeContentStatus,
} from "./worktree-guard.ts";
import { dropLinks } from "./worktree-links.ts";

/** 1 回にまとめて読むファイルの数 */
const BLOBS_AT_ONCE = 500;

/** コミットの ID（省略しない形） */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * worktree の中での名前（HEAD など）の指すコミットの ID。ここの判定の処理は ID だけを受け取る。名前は、動かす場所と時によって
 * 別のコミットを指すため
 */
export function commitIdOf(worktree: string, name: string): string {
  return commitIdsOf(worktree, [name])[0] as string;
}

/** commitIdOf を、1 回の起動でまとめて */
export function commitIdsOf(worktree: string, names: readonly string[]): string[] {
  assertWorktreeUnchanged(worktree);
  const commits = readObjects(
    names.map((name) => `${name}^{commit}`),
    { cwd: worktree },
  );
  return commits.map((commit, i) => {
    if (commit === null) throw new GitObjectError(`コミットを読めません: ${names[i]}`);
    return commit.oid;
  });
}

/**
 * 前に確かめた 2 つのコミットの、読んだオブジェクトの ID。中身は ID で決まるので、次に確かめるときは、ディレクトリの階層を
 * 1 段ずつたどる代わりに、1 回の起動でまとめて読み直してハッシュを照らす。このプロセスのメモリーだけに置く
 */
const readBefore = new Map<string, readonly string[]>();

/** verifyCommits が確かめたもの */
type Verified = {
  /** 差分に要るもの：2 つのコミットと、違うところのディレクトリとファイル */
  readonly changed: ReadonlyMap<string, GitObject>;
  /** すべてのディレクトリの中身。ID から */
  readonly trees: ReadonlyMap<string, readonly TreeEntry[]>;
  /** ベースのコミットのルートのディレクトリの ID */
  readonly baseTree: string;
};

/**
 * head のすべてのディレクトリと、base から変わったところの両方の中身を読み、ハッシュが ID と合うことを確かめて、確かめたものを
 * 返す。合わなければ GitObjectError。変わっていないファイルの中身は、作業ツリーとの照らし合わせ（worktreeContentStatus）で
 * 確かめる。base と head はコミットの ID
 */
export function verifyCommits(worktree: string, base: string, head: string): Verified {
  for (const id of [base, head]) {
    if (!COMMIT_ID.test(id)) throw new GitObjectError(`コミットの ID ではありません: ${id}`);
  }
  assertWorktreeUnchanged(worktree);
  const changed = new Map<string, GitObject>();
  /** 差分に要るディレクトリ。片方にしかないか、2 つのコミットで違うもの */
  const differing = new Set<string>();
  const key = `${base} ${head}`;
  const again = readBefore.get(key) ?? [];
  const reread = new Map(
    readObjects(again, { cwd: worktree }).map((object, i) => [again[i], object] as const),
  );
  const used = new Set<string>();
  const read = (oids: readonly string[]): GitObject[] => {
    const rest = oids.filter((oid) => !reread.has(oid));
    const fresh = readObjects(rest, { cwd: worktree });
    for (const [i, oid] of rest.entries()) reread.set(oid, fresh[i] ?? null);
    return oids.map((oid) => {
      const object = reread.get(oid) ?? null;
      if (object === null) throw new GitObjectError(`git のオブジェクトがありません: ${oid}`);
      used.add(oid);
      return object;
    });
  };
  const [baseTree, headTree] = read([base, head]).map((commit, i) => {
    if (commit.type !== "commit")
      throw new GitObjectError(`コミットを読めません: ${[base, head][i]}`);
    changed.set(commit.oid, commit);
    return treeOfCommit(commit);
  });
  // ルートのディレクトリは、同じでも git が読む
  for (const oid of [baseTree, headTree]) if (oid !== undefined) differing.add(oid);
  /** 同じ場所のディレクトリの組。片方にしかなければ null */
  let level: { readonly before: string | null; readonly after: string | null }[] = [
    { before: baseTree ?? null, after: headTree ?? null },
  ];
  const known = new Map<string, readonly TreeEntry[]>();
  const objects = new Map<string, GitObject>();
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
      objects.set(tree.oid, tree);
    }
    const next: typeof level = [];
    for (const { before, after } of level) {
      if (before !== after) for (const oid of [before, after]) if (oid !== null) differing.add(oid);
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
        // 中身が同じでも、実行権や種類だけが変わることがある
        if (a?.oid === b?.oid && a?.mode === b?.mode) continue;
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
  for (let i = 0; i < list.length; i += BLOBS_AT_ONCE) {
    for (const blob of read(list.slice(i, i + BLOBS_AT_ONCE))) changed.set(blob.oid, blob);
  }
  for (const oid of differing) changed.set(oid, objects.get(oid) as GitObject);
  readBefore.set(key, [...used]);
  return { changed, trees: known, baseTree: baseTree ?? "" };
}

/** ディレクトリの中（下のディレクトリも）の .gitattributes の、パスと ID */
function attributeFiles(
  trees: Verified["trees"],
  root: string,
): { readonly path: string; readonly oid: string }[] {
  const found: { path: string; oid: string }[] = [];
  const queue = [{ prefix: "", tree: root }];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const entry of trees.get(next.tree) ?? []) {
      const path = `${next.prefix}${Buffer.from(entry.name, "latin1").toString("utf8")}`;
      if (isTreeEntry(entry)) queue.push({ prefix: `${path}/`, tree: entry.oid });
      else if (entry.name === ".gitattributes" && /^100/.test(entry.mode)) {
        found.push({ path, oid: entry.oid });
      }
    }
  }
  return found;
}

/**
 * head までのコミットのうち、known のどれからも届かないものの ID とメッセージ。古い順。push されるものと同じ中身を見るよう、
 * コミットごとにハッシュを ID と照らし、親をたどって抜けがないことも確かめる。合わなければ GitObjectError
 */
export function commitMessages(
  worktree: string,
  head: string,
  known: readonly string[],
): { readonly id: string; readonly message: string }[] {
  const listed = mustRunGit(["rev-list", "--reverse", "--boundary", head, "--not", ...known], {
    cwd: worktree,
  })
    .split(/\r?\n/)
    .filter((line) => line !== "");
  const ids = listed.filter((line) => !line.startsWith("-"));
  const reached = new Set([...ids, ...listed.map((line) => line.replace(/^-/, ""))]);
  const cut = new Set(shallowCommits(worktree));
  return readObjects(ids, { cwd: worktree }).map((commit, i) => {
    const id = ids[i] as string;
    if (commit?.type !== "commit") throw new GitObjectError(`コミットを読めません: ${id}`);
    const raw = commit.data;
    const end = raw.indexOf("\n\n");
    const header = raw.subarray(0, end === -1 ? raw.length : end).toString("latin1");
    const parents = [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1] ?? "");
    if (!cut.has(id) && parents.some((parent) => !reached.has(parent))) {
      throw new GitObjectError(`コミット ${id} の履歴を確かめられません`);
    }
    const body = end === -1 ? Buffer.alloc(0) : raw.subarray(end + 2);
    return { id, message: decoded(body, /^encoding (\S+)$/m.exec(header)?.[1]) };
  });
}

/** コミットに書いてある文字コードで読む。知らない名前なら UTF-8 */
function decoded(data: Buffer, encoding = "utf-8"): string {
  try {
    return new TextDecoder(encoding).decode(data);
  } catch {
    return data.toString("utf8");
  }
}

/** 実行の終わりに push するコミットを、push の直前にもう一度確かめる。中身と、利用者の clone の設定・参照の両方 */
export function assertReadyToPush(worktree: string, base: string, commit: string): void {
  verifyCommits(worktree, base, commit);
  assertRefsExpected(worktree, commit);
}

/** コミットと中身の違う、管理しているファイル。管理外のファイル（ビルドの出力など）は数えない */
const trackedChanges = (worktree: string, commit: string): string[] =>
  worktreeContentStatus(worktree, commit).filter((line) => !line.startsWith("?? "));

/** worktree の HEAD が判定するコミットのままかを確かめる。動いていれば WorktreeChangedError */
export function assertHeadAt(worktree: string, commit: string): void {
  const head = commitIdOf(worktree, "HEAD");
  if (head !== commit) {
    throw new WorktreeChangedError(
      `検証の間に、worktree の HEAD が判定するコミット（${commit.slice(0, 12)}）から別のコミット（${head.slice(0, 12)}）に動いていました。検証のコマンドとテストの中で、コミットやブランチの切り替えをしていないかを確かめてください`,
    );
  }
}

/**
 * 検証のコマンドを動かした後に呼ぶ。次の段も評価役も push も同じ中身を見るよう、管理しているファイルが書き換わっていれば
 * （整形するコマンドなど）判定するコミットの中身に戻し、戻したパスを返す。管理外のファイルは残す。HEAD がほかのコミットに
 * 動いているか、戻せなければ WorktreeChangedError（呼ぶ側は人に回す）
 */
export function returnToJudged(worktree: string, commit: string): string[] {
  assertHeadAt(worktree, commit);
  const changed = trackedChanges(worktree, commit);
  if (changed.length === 0) return [];
  dropLinks(worktree);
  mustRunGit(["reset", "--quiet", "--hard", commit], { cwd: worktree });
  const left = trackedChanges(worktree, commit);
  if (left.length > 0) {
    throw new WorktreeChangedError(
      `検証のコマンドが書き換えたファイルを、判定するコミットの中身に戻せませんでした（${left
        .slice(0, 5)
        .map((line) => line.slice(3))
        .join("、")}）`,
    );
  }
  return changed.map((line) => line.slice(3));
}

/**
 * 合格した後に Okloom が worktree で作ったコミットの ID を返す。parent の上に、paths（リポジトリのルートから。ディレクトリなら
 * その下のすべて）だけを変えた 1 つのコミットであることを確かめる。違えば WorktreeChangedError。作った直後に呼び、後で push する
 * のはこの ID にする（docs/decisions.md「#446」）
 */
export function ownCommit(worktree: string, parent: string, paths: readonly string[]): string {
  const commit = commitIdOf(worktree, "HEAD");
  const parents = mustRunGit(["rev-list", "--parents", "--max-count=1", commit], { cwd: worktree });
  const changed = nulList(judgedNameStatus(worktree, parent, commit)).filter((_, i) => i % 2 === 1);
  const others = changed.filter(
    (path) => !paths.some((own) => path === own || path.startsWith(`${own}/`)),
  );
  if (parents.trim() !== `${commit} ${parent}` || others.length > 0) {
    throw new WorktreeChangedError(
      `合格したコミット（${parent.slice(0, 12)}）の上に、Okloom の書いたファイルだけのコミットを作れませんでした${others.length === 0 ? "" : `（ほかの変更: ${others.slice(0, 5).join("、")}）`}`,
    );
  }
  return commit;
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

/** 差分を出す git に渡す環境。要るものはすべて写してあるので、認証情報を渡さず、ほかから取りに行かせない */
const closedEnv = (): NodeJS.ProcessEnv => ({
  ...withoutCloudCredentials(process.env, { readTokens: false }),
  GIT_NO_LAZY_FETCH: "1",
  // 許す接続の方法の一覧。ない名前だけを書いて、どれも許さない
  GIT_ALLOW_PROTOCOL: "none",
});

/**
 * 2 つのコミットの違うところの、ハッシュを確かめたもの（verifyCommits）だけを写した一時的なリポジトリを作る。利用者の clone の
 * オブジェクトと設定が、確かめた後に変わっても、ここで出す差分は変わらない。作業ツリーには、ベースのコミットの
 * .gitattributes だけを置く（コミット同士の差分の属性は、git が作業ツリーから読む。--attr-source は git 2.41 から）
 */
export function openJudgedRepo(worktree: string, base: string, head: string): JudgedRepo {
  const { changed, trees, baseTree } = verifyCommits(worktree, base, head);
  const { dir, close } = openScratchFor(worktree);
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
    for (const object of changed.values()) write(object);
    const attributes = join(dir, "attributes");
    const env = closedEnv();
    const git: DiffGit = (args, { input, asText = [] } = {}) => {
      writeFileSync(attributes, asText.map((path) => `${attributePattern(path)} diff\n`).join(""));
      const result = spawnGit(
        [
          "--git-dir",
          place,
          "--work-tree",
          tree,
          ...LONG_PATHS,
          "-c",
          "core.quotepath=false",
          // 利用者全体の属性にも左右されない
          "-c",
          `core.attributesFile=${attributes}`,
          ...args,
        ],
        {
          cwd: tree,
          env,
          indexFile: join(dir, "index"),
          ...(input === undefined ? {} : { input, stdio: "pipe" as const }),
        },
      );
      if (result.error !== undefined || result.status !== 0) {
        throw new GitObjectError(
          `判定に使う差分を出せませんでした（git ${args[0]}）: ${result.error?.message ?? result.stderr.trim()}`,
        );
      }
      return result.stdout;
    };
    // git 自身も、この機械で置けない名前のファイルは取り出さない
    const attributeList = attributeFiles(trees, baseTree).filter(
      ({ path }) => !/[\r\n\\:]|(?:^|\/)\.\.?\//.test(path),
    );
    const files = readObjects(
      attributeList.map(({ oid }) => oid),
      { cwd: worktree },
    );
    for (const [i, { path, oid }] of attributeList.entries()) {
      const file = files[i];
      if (file?.type !== "blob" || file.oid !== oid) {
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
