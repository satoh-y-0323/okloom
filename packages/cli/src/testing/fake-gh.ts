#!/usr/bin/env node
/**
 * テスト用の偽の gh。本物の GitHub に触れずに、Okloom が使う gh のコマンドを、JSON ファイルに置いた
 * Issue とラベルの状態に対して実行する。ランナーのテストと E2E で使う。
 *
 * 使い方：
 *   OKLOOM_GH=<このファイルのパス>         ランナーが本物の代わりにこれを起動する
 *   OKLOOM_FAKE_GH_STATE=<状態の JSON>     Issue とラベル（形は下の FakeGhState）。コマンドが書き換える
 *
 * 呼び出しは状態の隣の <状態>.calls.jsonl に 1 行ずつ残す。対応するのは次のコマンドだけで、
 * それ以外は終了コード 2 で止まる（テストが、想定していない操作に気づける）。
 *   gh issue list --state open --limit <n> [--label <l>]... --json <fields>
 *   gh issue edit <番号> [--add-label <a,b>] [--remove-label <c>]
 *   gh issue comment <番号> --body-file -
 *   gh label create <名前> [--color <c>] [--description <d>] [--force]
 *   gh pr list --state open --limit <n> --json headRefName
 *   gh pr create --base <b> --head <h> --title <t> [--label <l>]... --body-file -
 *     （ラベルが状態に無ければ、本物と同じく失敗する）
 *     （作業ディレクトリの git の origin に head のブランチが無ければ、本物と同じく失敗する）
 *
 * npm の依存を持たず、ビルドもしない。公開する tarball には入れない。
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

export type FakeGhIssue = {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  /** 既定は "OPEN" */
  state?: "OPEN" | "CLOSED";
  labels: string[];
  comments?: string[];
};

export type FakeGhPullRequest = {
  readonly number: number;
  readonly base: string;
  readonly head: string;
  readonly title: string;
  readonly body: string;
  /** PR を作ったときの、リモートの head のコミット */
  readonly headCommit: string;
  readonly labels?: string[];
  readonly url: string;
  /** 既定は "OPEN" */
  state?: "OPEN" | "CLOSED" | "MERGED";
};

export type FakeGhState = {
  /** 本物と同じく、ここにないラベルを Issue に付けようとすると失敗する */
  labels: Array<{ name: string; color?: string; description?: string }>;
  issues: FakeGhIssue[];
  pullRequests?: FakeGhPullRequest[];
};

function fail(message: string): never {
  process.stderr.write(`fake-gh: ${message}\n`);
  process.exit(2);
}

function options(args: readonly string[]): { positional: string[]; named: Map<string, string[]> } {
  const positional: string[] = [];
  const named = new Map<string, string[]>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--force") {
      named.set(arg, [""]);
    } else if (arg.startsWith("--")) {
      const value = args[i + 1];
      if (value === undefined) {
        fail(`${arg} に値がありません`);
      }
      named.set(arg, [...(named.get(arg) ?? []), value]);
      i++;
    } else {
      positional.push(arg);
    }
  }
  return { positional, named };
}

function findIssue(state: FakeGhState, number: string | undefined): FakeGhIssue {
  const issue = state.issues.find((i) => String(i.number) === number);
  if (issue === undefined) {
    process.stderr.write(`GraphQL: Could not resolve to an issue with the number of ${number}.\n`);
    process.exit(1);
  }
  return issue;
}

function main(): void {
  const statePath = process.env.OKLOOM_FAKE_GH_STATE;
  if (!statePath) {
    fail("OKLOOM_FAKE_GH_STATE に状態のパスを指定してください");
  }
  const args = process.argv.slice(2);
  appendFileSync(`${statePath}.calls.jsonl`, `${JSON.stringify({ args, cwd: process.cwd() })}\n`);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeGhState;
  const [group, command, ...rest] = args;
  const { positional, named } = options(rest);
  const one = (name: string): string | undefined => named.get(name)?.at(-1);

  if (group === "issue" && command === "list") {
    const wanted = named.get("--label") ?? [];
    const fields = (one("--json") ?? fail("--json がありません")).split(",");
    const limit = Number(one("--limit") ?? "30");
    const found = state.issues
      .filter((issue) => (issue.state ?? "OPEN") === "OPEN")
      .filter((issue) => wanted.every((label) => issue.labels.includes(label)))
      .sort((a, b) => b.number - a.number)
      .slice(0, limit)
      .map((issue) => {
        const full: Record<string, unknown> = {
          number: issue.number,
          title: issue.title,
          body: issue.body,
          url: `https://github.com/example/repo/issues/${issue.number}`,
          labels: issue.labels.map((name) => ({
            id: `L_${name}`,
            name,
            description: "",
            color: "",
          })),
        };
        return Object.fromEntries(fields.map((field) => [field, full[field]]));
      });
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return;
  }
  if (group === "issue" && command === "edit") {
    const issue = findIssue(state, positional[0]);
    const split = (name: string): string[] =>
      (named.get(name) ?? []).flatMap((value) => value.split(",")).filter(Boolean);
    for (const label of split("--add-label")) {
      if (!state.labels.some((l) => l.name === label)) {
        process.stderr.write(`'${label}' not found\n`);
        process.exit(1);
      }
      if (!issue.labels.includes(label)) {
        issue.labels.push(label);
      }
    }
    const removed = split("--remove-label");
    issue.labels = issue.labels.filter((label) => !removed.includes(label));
  } else if (group === "issue" && command === "comment") {
    const issue = findIssue(state, positional[0]);
    if (one("--body-file") !== "-") {
      fail("--body-file - で本文を標準入力から渡してください");
    }
    issue.comments = [...(issue.comments ?? []), readFileSync(0, "utf8")];
  } else if (group === "pr" && command === "list") {
    if (one("--state") !== "open" || one("--json") !== "headRefName") {
      fail("gh pr list は --state open --json headRefName だけに対応しています");
    }
    const found = (state.pullRequests ?? [])
      .filter((pr) => (pr.state ?? "OPEN") === "OPEN")
      .slice(0, Number(one("--limit") ?? "30"))
      .map((pr) => ({ headRefName: pr.head }));
    process.stdout.write(`${JSON.stringify(found)}\n`);
    return;
  } else if (group === "pr" && command === "create") {
    const base = one("--base") ?? fail("--base がありません");
    const head = one("--head") ?? fail("--head がありません");
    const title = one("--title") ?? fail("--title がありません");
    if (one("--body-file") !== "-") {
      fail("--body-file - で本文を標準入力から渡してください");
    }
    const labels = named.get("--label") ?? [];
    for (const label of labels) {
      if (!state.labels.some((l) => l.name === label)) {
        process.stderr.write(`could not add label: '${label}' not found\n`);
        process.exit(1);
      }
    }
    // 本物と同じく、head のブランチがリモートに無ければ PR を作れない
    const remote = spawnSync("git", ["ls-remote", "--exit-code", "origin", `refs/heads/${head}`], {
      encoding: "utf8",
    });
    if (remote.status !== 0) {
      process.stderr.write(`pull request create failed: Head ref must be a branch (${head})\n`);
      process.exit(1);
    }
    const pulls = state.pullRequests ?? [];
    const number =
      Math.max(0, ...state.issues.map((i) => i.number), ...pulls.map((p) => p.number)) + 1;
    const url = `https://github.com/example/repo/pull/${number}`;
    state.pullRequests = [
      ...pulls,
      {
        number,
        base,
        head,
        title,
        body: readFileSync(0, "utf8"),
        headCommit: remote.stdout.split("\t")[0] ?? "",
        labels,
        url,
      },
    ];
    process.stdout.write(`${url}\n`);
  } else if (group === "label" && command === "create") {
    const name = positional[0] ?? fail("ラベルの名前がありません");
    const existing = state.labels.find((l) => l.name === name);
    if (existing !== undefined && !named.has("--force")) {
      process.stderr.write(`label with name "${name}" already exists; use \`--force\` to update\n`);
      process.exit(1);
    }
    const label = { name, color: one("--color") ?? "", description: one("--description") ?? "" };
    state.labels = [...state.labels.filter((l) => l.name !== name), label];
  } else {
    fail(`対応していないコマンドです: ${args.join(" ")}`);
  }
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

main();
