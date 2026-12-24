/**
 * CI の定義（`.github/workflows/`）から、動かしているコマンドと場所を読む。シェルの断片の見分けは ci-script.ts。
 * コマンドの発見（command-discovery.ts）と、まとめて確かめる単位の判定（stack-detect.ts）が使う。
 */
import { parseScript } from "./ci-script.ts";
import type { RepoView } from "./stack-detect.ts";

/** `./a/b/` → `a/b`、空や `.` → `.`。`a/../b` は `b` */
export function normalizeDir(dir: string): string {
  const cleaned = dir
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\\/g, "/");
  const segments: string[] = [];
  for (const segment of cleaned.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === ".." && segments.length > 0 && segments.at(-1) !== "..") segments.pop();
    else segments.push(segment);
  }
  return segments.length === 0 ? "." : segments.join("/");
}

/** CI の 1 つの run の行と、それを動かすディレクトリ */
export type CiCommand = {
  readonly command: string;
  readonly dir: string;
  readonly file: string;
  readonly detail: string;
  /** そのままでは手元で同じ意味にならない理由（CI の式や変数・条件の中など）。動かせるなら書かない */
  readonly blocked?: string;
};

/** CI の定義から読んだもの。fragments は、候補にしなかったシェルの断片の数 */
export type CiCommands = {
  readonly commands: readonly CiCommand[];
  readonly fragments: readonly {
    readonly dir: string;
    readonly file: string;
    readonly detail: string;
    readonly count: number;
  }[];
};

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function scalar(text: string): string {
  const value = text.replace(/\s+#.*$/, "").trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * GitHub Actions のワークフローから `run:` のコマンドを行ごとに拾う（YAML の読み取り器は持たず、字下げで読む）。
 * `working-directory` は、ステップのもの・ジョブの `defaults.run` のもの・ワークフローの `defaults.run` のものの順に効く。
 * `${{ }}` を含む行は手元で同じ値にならないので、blocked に理由を入れる。`if:` が `failure()`・`cancelled()` のステップ（落ちたときに
 * 調べる材料を出す・片付ける）も拾わない。
 */
export function readWorkflow(file: string, text: string): CiCommands {
  const lines = text.split(/\r?\n/);
  const out: CiCommand[] = [];
  const fragments: { dir: string; file: string; detail: string; count: number }[] = [];
  let workflowDir: string | null = null;
  let jobIndent = -1;
  let job: string | null = null;
  let jobDir: string | null = null;
  let stepIndent = -1;
  let stepDir: string | null = null;
  let stepOnFailure = false;
  let stepRuns: { text: string; line: number }[][] = [];
  const flush = (): void => {
    // 落ちたとき・止めたときだけ動くステップ（調べる材料を出す・片付ける）は、プロジェクトのコマンドではない
    if (stepOnFailure) stepRuns = [];
    const base = normalizeDir(stepDir ?? jobDir ?? workflowDir ?? ".");
    const detailOf = (line: number): string => `jobs.${job ?? "?"} の run（行 ${line}）`;
    for (const body of stepRuns) {
      const statements = parseScript(body);
      const count = statements.filter((s) => s.fragment).length;
      const [first] = body;
      if (count > 0 && first !== undefined)
        fragments.push({ dir: base, file, detail: detailOf(first.line), count });
      for (const statement of statements) {
        if (statement.fragment) continue;
        const blocked = statement.text.includes("${{")
          ? "CI の式（${{ }}）を使うので、手元では同じ意味にならない"
          : statement.blocked;
        out.push({
          command: statement.text,
          dir: statement.dir === null ? base : normalizeDir(`${base}/${statement.dir}`),
          file,
          detail: detailOf(statement.line),
          ...(blocked === null ? {} : { blocked }),
        });
      }
    }
    stepRuns = [];
    stepDir = null;
    stepOnFailure = false;
  };
  let inJobs = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent === 0) {
      flush();
      inJobs = /^jobs\s*:/.test(trimmed);
      job = null;
      continue;
    }
    const wd = /^(?:-\s+)?working-directory\s*:\s*(.+)$/.exec(trimmed);
    if (!inJobs) {
      if (wd !== null) workflowDir = scalar(wd[1] as string);
      continue;
    }
    if (jobIndent === -1) jobIndent = indent;
    if (indent === jobIndent) {
      flush();
      job = trimmed.replace(/\s*:.*$/, "");
      jobDir = null;
      stepIndent = -1;
      continue;
    }
    if (trimmed.startsWith("- ")) {
      if (stepIndent === -1 || indent <= stepIndent) {
        flush();
        stepIndent = indent;
      }
    }
    if (wd !== null) {
      if (stepIndent !== -1 && indent >= stepIndent) {
        stepDir = scalar(wd[1] as string);
      } else {
        jobDir = scalar(wd[1] as string);
      }
      continue;
    }
    const condition = /^(?:-\s+)?if\s*:\s*(.+)$/.exec(trimmed);
    if (condition !== null && stepIndent !== -1 && indent >= stepIndent) {
      if (/\b(failure|cancelled)\(\)/.test(condition[1] as string)) stepOnFailure = true;
      continue;
    }
    const run = /^(?:-\s+)?run\s*:\s*(.*)$/.exec(trimmed);
    if (run === null || stepIndent === -1 || indent < stepIndent) continue;
    const value = (run[1] as string).trim();
    const body: { text: string; line: number }[] = [];
    if (/^[|>][-+]?\s*(#.*)?$/.test(value)) {
      const keyIndent = trimmed.startsWith("- ") ? indent + 2 : indent;
      while (i + 1 < lines.length) {
        const next = lines[i + 1] as string;
        if (next.trim() !== "" && indentOf(next) <= keyIndent) break;
        i++;
        if (next.trim() !== "") body.push({ text: next.trim(), line: i + 1 });
      }
    } else if (value !== "") {
      body.push({ text: scalar(value), line: i + 1 });
    }
    if (body.length > 0) stepRuns.push(body);
  }
  flush();
  return { commands: out, fragments };
}

/** そのまま動かせるコマンドだけ */
export function parseWorkflow(file: string, text: string): CiCommand[] {
  return readWorkflow(file, text).commands.filter((c) => c.blocked === undefined);
}

/** リポジトリのルートの `.github/workflows/` のすべて */
export function ciCommandsOf(view: RepoView): CiCommands {
  const commands: CiCommand[] = [];
  const fragments: CiCommands["fragments"][number][] = [];
  for (const file of view.files) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)) continue;
    const read = readWorkflow(file, view.read(file) ?? "");
    commands.push(...read.commands);
    fragments.push(...read.fragments);
  }
  return { commands, fragments };
}
