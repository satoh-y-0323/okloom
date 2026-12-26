# Okloom

**Okloom** (pronounced "oh-kay-loom") is a general-purpose harness for running Claude Code unattended.
The name combines **O**mni (general-purpose), **K**aizen (continuous improvement), and **Loom** (the self-stopping automatic loom behind Toyota's *jidoka*).

> Status: 0.4.3 (first published as 0.1.0). Milestones M1–M6 of the [roadmap](docs/roadmap.md) (minimal loop, integration and safety, onboarding, evals, strategy selector and parallel runs, incident response) are done, and M7 (more app types, GitLab, local trial mode, organization packs, audit log and emergency stop, team use and dashboards) is in progress. Expect breaking changes while the version is 0.x. The design is in [docs/architecture.md](docs/architecture.md) (Japanese).

## Quick start

The [user guide](docs/guide/en.md) ([日本語](docs/guide/ja.md)) covers everything from a first trial to daily operation: labels, what to do when an Issue is handed to you, cost limits, stopping and rolling back, reading the records, troubleshooting and organization packs. This section is the short version.

Okloom works on your own repository: it reads labeled GitHub Issues, has Claude Code implement them in a git worktree, verifies the change outside the agent (checks, end-to-end tests, an independent evaluator), and opens a PR. The commands and the output of the CLI are in Japanese for now. Any language works: versions and tools are detected for Node.js (JavaScript, TypeScript) and Python, and for other languages you tell Okloom what each command it finds is for ([guide](docs/guide/en.md), 2.9).

### 1. Prerequisites

- Node.js 22.24.0+ (22.x), 24.24.0+ (24.x) or 26.15.1+. The supported versions are defined in [`packages/cli/src/node-version.ts`](packages/cli/src/node-version.ts)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`), logged in
- [GitHub CLI](https://cli.github.com/) (`gh`), logged in (`gh auth login`) with write access to the repository
- git 2.31 or later, and a clone of your repository whose `origin` is on GitHub
- The tools your project needs to install, check and test itself (for example npm or uv)

### 2. Install the CLI and the plugin

```sh
npm install -g okloom
okloom --version
```

Or run it without installing: `npx okloom <command>`. Then install the Claude Code plugin (next section, "Install the Claude Code plugin").

### 3. Set up your repository (once)

Run these at the root of your repository. Each step without `--run` only prints a plan; `--run` does the work in a temporary git worktree and leaves your working tree alone. `okloom init --help` explains every step.

```sh
okloom init                            # detect the stack, write .okloom/stack.json
okloom init --confirm                  # after fixing any wrong or conflicting value in the file
okloom init --commands --run           # find and run setup, check and E2E commands -> .okloom/readiness.json
okloom init --baseline --run           # optional: record the current behavior for diff tests
okloom init --project-layer --run      # open a PR with CLAUDE.md, a verify skill and .okloom/config.json
```

Notes on these steps:

- `--project-layer --run` opens its PR against the default branch of `origin`. If `refs/remotes/origin/HEAD` is missing (for example, a repository created with `git init` and pushed), Okloom asks the remote (`git ls-remote`) and then GitHub (`gh repo view`), and prints how it found the branch. Pass `--base <branch>` only when none of these works. `okloom rules` and `okloom misses` do the same.
- If `.okloom/config.json` cannot be made from the report (for example, no check command passes), `--project-layer --run` opens no PR and exits with an error that lists the failing commands. Fix them and run `okloom init --commands --run` again.
- `--commands --run` and `--baseline --run` format the JSON files they rewrite with your project's formatter (the command they found that rewrites files), so you can commit them as they are.

Review and merge the PR from `--project-layer`. Then add at least one eval case under `.okloom/evals/<ID>/` (`case.json` and `issue.md`; see [examples/web-ts/.okloom/evals](examples/web-ts/.okloom/evals) and "M3 #95" in [docs/decisions.md](docs/decisions.md)), commit it, run `okloom init --commands --run` again, and check that the repository is ready:

```sh
okloom ready
```

Two things to know during setup:

- **`--baseline` puts `okloom baseline` in your check.** After `okloom init --baseline --run`, the proposed `.okloom/config.json` (the one the `--project-layer` PR adds) runs `okloom baseline`, the diff test against the recorded behavior, as one of the `check` commands. Every place that runs these commands needs the `okloom` command too: your machine, other developers' machines, and CI if it runs the same commands. In CI, install it before the check with `npm install -g okloom` (Node.js is needed even for a Python project), or write the command in `.okloom/config.json` as `npx --yes okloom baseline`, which Okloom also treats as the diff test.
- **Pulling after you merge the `--project-layer` PR.** `okloom init` leaves `.okloom/stack.json`, `.okloom/readiness.json` and, if you recorded one, `<project>/.okloom/baseline.json` in your working tree without committing them, and the PR commits the same files. So `git pull` stops with "untracked working tree files would be overwritten by merge". Move your copies aside, then pull:

  ```sh
  git stash push --include-untracked -- .okloom   # add <project>/.okloom for each project with a baseline
  git pull
  ```

  The pulled files are the ones the PR was made from. Drop the stash (`git stash drop`) once you know you don't need your copies, for example after checking that you didn't run an `okloom init` step again after the PR was opened.

### 4. Write an Issue and run

Write an Issue with three headings, **in Japanese, exactly as below** (Okloom finds the sections by these names; any heading level works). Write the goal, the reason and checkable completion conditions, not the steps:

```md
## ゴール
(goal: what works when this is done)

## 理由
(reason: why it is needed)

## 完了条件
- (completion conditions, as checkable as possible)
```

Add the labels in `issueLabels` of `.okloom/config.json` (`okloom` by default; create it once with `gh label create okloom`). Only Issues written and edited by people with write access are processed (see "Security notes"). Then run:

```sh
okloom run              # add --no-merge to stop at the PR instead of auto-merging
```

`okloom run` processes the labeled Issues once and exits. Run it again (by hand or from a scheduler) for new Issues.

**Incidents.** `okloom init --project-layer --run` also adds an incident Issue form (`.github/ISSUE_TEMPLATE/incident.yml`) and an `incident` section to `.okloom/config.json`. An Issue with a label in `incident.labels` (`incident` by default; the form adds it) is handled as an incident: it still needs the labels in `issueLabels`, but instead of goal/reason/conditions Okloom reads the form's required fields (what happened, expected behavior, steps to reproduce, when it happened, impact, environment). If any is missing, empty or left as the example, Okloom starts no agent: it asks only for the missing fields in a comment and adds `okloom:waiting-info` ("unknown" counts as filled). Answer by replying under the field headings the comment shows (for example `### 再現手順`, as written in the form), or by adding them to the Issue body. On the next `okloom run`, Okloom reads only replies written after its question by people with write access (comments by bots, by people without write access, or edited by them are ignored), and resumes once all fields are filled. If new answers still leave fields missing, it asks for the rest. After `incident.answerWaitDays` days (default 14) since the last question, or `incident.maxQuestions` questions (default 3), it adds `okloom:needs-human` instead. If a reply used as an answer is edited or deleted after Okloom picked up the Issue, the PR goes to a human. The severity (`high`, `medium` or `low`) comes from the labels in `incident.severityLabels` (otherwise `incident.defaultSeverity`), is recorded in the run record and the PR, and a `high` fix always goes to a human. An Issue with a label in `incident.securityLabels` (`security` by default) is never worked on: Okloom only posts a fixed comment that points to private vulnerability reporting (your SECURITY.md) and adds `okloom:needs-human`. Create these labels in your repository (GitHub's forms do not add labels that do not exist).

For an incident, the worker is asked to write a failing test that reproduces the report before fixing it. Okloom treats the files the worker added or changed under `e2e.tests` (E2E tests) or `tests` (other tests, such as unit tests; same format as `protectedPaths`, plus `*` and `**` wildcards such as `src/**/*.test.ts` for tests next to the source) as reproduction tests. `okloom init --commands --run` proposes `tests` from the test paths in the passing check commands, pytest's `testpaths`, or directory names such as `tests/`, and records why. It checks out the base commit in a temporary worktree, puts only those test files on it, and runs setup, check and E2E: at least one must fail before the fix, and they must pass after it. If there is no reproduction test, it passes before the fix, or it still fails after the fix, the attempt fails and the worker gets the reason. The evaluator judges whether the failure before the fix matches what was reported. The output from before and after the fix is kept in the run record and the PR.

**Investigation kit.** For an incident, Okloom can collect logs before the worker starts. List the sources in `investigation.sources` of `.okloom/config.json`: a command (`{ "id": "errors", "command": ["sentry-cli", "events", "list", "--since", "{since}"], "credentials": ["SENTRY_AUTH_TOKEN"] }`; run without a shell, `{since}`/`{until}` become ISO times, `sinceHours` defaults to 24) or a file (`{ "id": "app", "file": "/var/log/app.log", "tailLines": 1000 }`). Commands that use a shell, inline code (`node -e`) or a word that changes things (`delete`, `post`, `deploy`, `restart` ...) and secret-looking files are rejected; still, give the sources read-only credentials, because a command cannot be proven read-only. The runner runs each source once and passes the environment variables in `credentials` only to that command: they are removed from the environment of the worker, the verification gate, the evaluator, the hooks and auto-merge. Emails, phone numbers, IP addresses, card numbers, tokens, keys and the credential values are replaced with `[REDACTED:<kind>]` (add your own patterns with `investigation.redact: [{ "name": "order-id", "pattern": "ORD-[0-9]{6}" }]`; the defaults cannot be removed). Each source keeps the newest part up to `maxBytes` (default 64 KiB), with `investigation.maxTotalBytes` (default 256 KiB) in total, and says when it was cut. The result is written to `investigation/<id>.txt` in the run record and given to the worker and evaluator as files they read as data, not instructions; the counts of redactions are kept in `run.json`. The hook stops the worker and evaluator from reading the original file of a file source by name (keep such files outside the project directory, since a search over a whole directory is not stopped). A failing source does not stop the run. Sources are not collected by `okloom eval` or for Issues with a security label.

**Incidents as eval cases.** After an incident fix is merged (auto-merged or by a person), run `okloom incident-cases` to see which fixed incidents can become eval cases, and `okloom incident-cases --run` to open one PR per incident with `okloom:needs-review` (never merged automatically). The case `.okloom/evals/incident-<Issue number>/` starts from the commit before the fix, uses the report as Okloom picked it up (including the answers) as `issue.md`, and has the tag `incident`, so `okloom eval` solves it the same way as an incident Issue. Its check puts the merged reproduction test (kept under `repro/` with a `.txt` suffix) on the result only while grading, so the worker never sees it, and runs the command that failed before the fix. Nothing collected by the investigation kit goes into the case: if a line of its output appears in the case files (other than lines already in the Issue), no case is created. Harness commits before this feature cannot read such a case, so `okloom compare --old` needs a commit that has it.

**Security incidents.** Okloom never handles a security incident (a leak, unauthorized access, an exploited vulnerability) through a public Issue: an Issue with a label in `incident.securityLabels` is handed to a person with a fixed comment pointing to private reporting. Take reports through GitHub's private vulnerability reporting (a repository security advisory). Then run `okloom security <GHSA ID>` yourself to see what it will do, and `okloom security <GHSA ID> --run` to have Claude read the advisory and your code with read-only tools and write a draft response plan (key candidates to revoke, records to check, affected versions, points for the notice) to `okloom/security/<GHSA ID>/` under the git common directory. It only reads from GitHub (it cannot create Issues, PRs, comments, branches or commits) and does nothing irreversible: revoking keys, publishing the advisory and notifying users stay with you. Keep the draft out of public places. To have the worker fix it, write the goal, reason and completion criteria yourself in a local file (same headings as an Issue; keep it outside the working tree, e.g. under `okloom/security/<GHSA ID>/`), create the advisory's temporary private fork on the advisory page, and run `okloom security <GHSA ID> --fix --task <file> --run`. The worker gets only your file, never the reporter's text; it writes a reproduction test first and runs with web tools off and with the GitHub login, git credentials and push URLs disabled. After the verification gate and the evaluator pass, Okloom squashes the change into one commit with a fixed message, pushes it under a fixed branch name to the private fork only, and opens a pull request inside the fork. It never pushes, opens pull requests or comments on the public repository, never creates the fork, and never merges: merge from the advisory page yourself. Records stay in the same local place. To preserve evidence before logs are overwritten, run `okloom security <GHSA ID> --preserve --run` (optionally `--since <time>`, default 7 days ago): it copies the `investigation.sources` read-only to `okloom/security/<GHSA ID>/evidence/` under the git common directory, masking only credential values and secret shapes (IP addresses and email addresses stay), and writes a manifest with a SHA-256 per copy. Note the manifest's SHA-256 it prints somewhere off the machine, and run `okloom security <GHSA ID> --verify-evidence` to check the copies later. The copies are never given to Claude, and Okloom never deletes them; delete the folder yourself when you no longer need it.

**Running on a machine without a screen (SSH, a scheduler).** `okloom run` starts `claude -p` with your environment, so `claude` must be logged in for the account and the session that run it. On macOS, Claude Code stores the login in the login Keychain, which is often locked in an SSH session or a job started without a desktop login, so `claude` there can say "Not logged in" although you logged in on the desktop. For environments without a browser login, Claude Code's documentation describes a long-lived token: run `claude setup-token` once (it needs a Pro, Max, Ultra, Team or Enterprise plan; the token is valid for one year and is printed, not saved), and set it as `CLAUDE_CODE_OAUTH_TOKEN` in the environment of the shell or the scheduler job that runs `okloom run`. With a Claude Console account, set `ANTHROPIC_API_KEY` instead. In an interactive SSH shell on macOS, `claude doctor` shows whether the Keychain is the problem, and `security unlock-keychain ~/Library/Keychains/login.keychain-db` unlocks it. On Linux and Windows the login is a file in your home directory (`~/.claude/.credentials.json`), so a job that runs as the same user can use it. The token is passed to the agents like the rest of your environment; see "Security notes". Sources: [Authentication](https://code.claude.com/docs/en/authentication) ("Credential management", "Generate a long-lived token") and [Troubleshoot installation and login](https://code.claude.com/docs/en/troubleshoot-install) ("Not logged in or token expired").

### 5. Read the results

- **A PR** is opened for each Issue that passed verification. Its body shows what was verified and the approval decision. If the decision allows it, Okloom merges it.
- **`okloom:needs-review`** on a PR: a human must review and merge it (it hit an approval rule in `.okloom/config.json`, such as size or protected files).
- **`okloom:waiting-info`** on an Issue: Okloom asked for missing incident details and is waiting for a reply from someone with write access. Answer under the headings in its comment; the next run picks it up.
- **`okloom:needs-human`** on an Issue: Okloom gave up (verification failed too often, the Issue was unclear, a budget limit was reached, or the author lacks write access). Read Okloom's comment, fix the Issue, remove the label, and run again.
- **`okloom dashboard`** writes a one-page team view (what is waiting for people, outcomes, stuck Issues, cost) to a local HTML file. Nothing is sent anywhere unless you choose a private repository to gather run summaries in (`okloom dashboard send`). Pages for the department and the company show numbers only (`--layer`).
- **`okloom metrics`** shows outcomes, cost, time and the revert rate from the run records. `okloom clean` removes the worktrees of finished runs.
- **Emergency stop**: `okloom stop --reason "<reason>"` (or adding the `okloom:stop` label to an open Issue on GitHub) makes `okloom run` and auto-merge stop at their next checkpoint and start no new work until `okloom resume`. Only a signal from someone with write access counts. Work in progress is kept, and the stopped Issue is picked up again after resuming. See [docs/emergency-stop.md](docs/emergency-stop.md) (Japanese).
- **Audit log**: what the agents read and changed (paths only, never file contents), the commands they ran, what hooks blocked, the gate and evaluator verdicts, and who merged or approved each PR are appended to one hash-chained log (`.git/okloom/audit/audit.jsonl`). `okloom audit show` filters it by period, Issue or PR, `okloom audit verify` detects edited or deleted lines, and `okloom audit sync` catches up from run records and GitHub. Secrets and personal data are redacted.

### Try it without GitHub (trial mode)

To see what Okloom does and what it costs before setting up GitHub, run it on a local git repository with `--local`. It needs no GitHub repository, no `gh` and no `origin`; only `claude`, git and your project's tools.

1. Run `okloom init`, `okloom init --confirm` and `okloom init --commands --run` (step 3). Copy the proposed `config` for your project from `.okloom/readiness.json` into `<project>/.okloom/config.json` (or write it by hand) and **commit it**: Okloom reads the settings from the base commit.
2. Write an Issue as a Markdown file `<project>/.okloom/inbox/<number>-<name>.md`, for example `.okloom/inbox/1-add-filter.md`. You choose the number (the leading digits of the file name). The first `# ` line is the title; the rest uses the same headings as step 4 (`## ゴール`, `## 理由`, `## 完了条件`). Labels are not used: every file in the inbox is processed. Files without a number, or two files with the same number, are skipped with a warning.
3. Run `okloom run --local` in the project directory. The base is the branch you have checked out (or `--base <branch>`), as committed: uncommitted changes are not given to the worker.
4. Read the results in `<project>/.okloom/outbox/<number>.md`. When the Issue passes, the report has the same text as a PR body, and the change is on a local branch `okloom/issue-<number>-<run ID>`. Okloom never merges in trial mode: look at the branch and run `git merge <branch>` yourself, or `git branch -D <branch>` to drop it. While the branch exists, the Issue is not picked up again. When Okloom hands the Issue to a person (verification failed too often, the Issue is unclear, a budget limit was reached), it writes the reason to the same file; edit the Issue file and run again (editing it plays the part of removing `okloom:needs-human` on GitHub). For an incident, answer the questions by adding the fields to the Issue file.

Add `.okloom/inbox/` and `.okloom/outbox/` to your `.gitignore` unless you want to commit them. The run records, the audit log, `okloom metrics` and `okloom clean` work as usual (`okloom metrics` counts a trial-mode branch as a PR whose merge is not known). Since you write the files on your own machine, Okloom treats you as a writer with write access.

**Moving to GitHub.** `.okloom/config.json` and the run records stay as they are. Push the repository to GitHub, create an Issue from each inbox file you still want done (same headings) and add the labels in `issueLabels`, then run `okloom run` without `--local`.

### Use it with GitLab

Okloom also works with GitLab (gitlab.com and self-managed GitLab): Issues, merge requests, waiting for the pipeline and auto-merge go through the same verification and safety checks as on GitHub. Write Issues with the same headings and labels; Okloom opens a merge request where it would open a PR.

1. Install the GitLab CLI `glab` (see the [glab install page](https://gitlab.com/gitlab-org/cli#installation); for example `winget install glab.glab`, `brew install glab`) and log in: `glab auth login`, or `glab auth login --hostname gitlab.example.com` for a self-managed GitLab. Okloom calls only `glab api` and never handles your token.
2. Okloom uses GitLab when `origin` points to gitlab.com. For a self-managed GitLab, set it once per clone: `git config okloom.forge gitlab`. The host and project path (`group/subgroup/project`) come from the `origin` URL.
3. Writers need the Developer role or higher in the project (Maintainer and Owner count as admin); Reporter, Guest, bots and non-members are not trusted, just like read-only users on GitHub.
4. Okloom waits for the pipeline of the merge request's head commit when "Pipelines must succeed" is on or `.gitlab-ci.yml` runs on every push; a `.gitlab-ci.yml` with `rules`, `only`, `except`, `workflow`, `include`, `trigger` or `when` is waited for until it appears or the time limit is reached.

`okloom security` does not work on GitLab: it relies on GitHub security advisories and temporary private forks, which GitLab does not have. On GitLab, handle a security report with confidential issues and merge requests yourself.

## Install the Claude Code plugin

The plugin ships the worker agent that `okloom run` starts. This repository is its marketplace:

```sh
claude plugin marketplace add satoh-y-0323/okloom
claude plugin install okloom@okloom
```

Inside a session, `/plugin install okloom --marketplace satoh-y-0323/okloom` does both in one step.

## Security notes

Okloom reads GitHub Issues and works on them without a human watching, so an Issue is an entry point for prompt injection. Before you label Issues for `okloom run`:

- **Only Issues written by people with write access are processed.** Okloom checks the author and everyone who edited the title or body (GitHub collaborator permission `write` or `admin`; `maintain` counts as write, `triage` as read). An Issue written or edited by anyone else is skipped even if it has the labels, gets a comment with the reason and the `okloom:needs-human` label. Comments are read only as answers to Okloom's questions on incident Issues, under the same rule. Bots and deleted accounts are not accepted. To act on an outside request, write a new Issue yourself.
- **Comments and PR reviews are not read.** Only the Issue title and body are given to the agents, as data, never as instructions.
- **Edits after pick-up are not used.** If the title or body changes after Okloom picks the Issue up, the PR is handed to a human (`okloom:needs-review`) instead of being auto-merged.
- **The worker agent is not sandboxed by default.** Install `@anthropic-ai/sandbox-runtime@0.0.83` next to okloom (it is an optional peer dependency) and set `modes.sandbox` to `enforce` to run the worker, the evaluator and the gate commands in Anthropic's sandbox-runtime on macOS and Linux (not on native Windows; even then the worker can read claude's login). Without it, the worker runs with your shell and your network (Okloom removes `gh` and cloud tokens from its environment). A hook blocks `gh`, `git push`, `Invoke-Expression`, and fetch-and-run one-liners (`curl … | sh`, `iwr … | iex`), and the verification gate rejects changes to protected paths, but these checks read commands as text and cannot catch everything (for example a script downloaded in one step and run in the next). Run `okloom run` on a machine and account whose access you are willing to give to the Issue author: no production credentials, and a GitHub token limited to the repository.
- Labels alone are not a permission check: people with the triage role can add labels.

## Ideas

- A thin core. Users plug in their own rules and process (stack pack → company → department → project).
- Verification lives outside the agent. End-to-end tests are mandatory.
- Rules that can be checked by a machine become deterministic checks and hooks. The rest become skills.
- A strategy selector picks single-agent or parallel stations and the effort level for each task, so the harness works with both waterfall and agile teams.
- An eval loop keeps improving the harness itself and removes rules that no longer help.

## Acknowledgements

Okloom's design draws on the ideas below. No code is copied from them. The full list, with what we took from each, is in [docs/references.md](docs/references.md) (Japanese).

- Addy Osmani, "How the Claude Code team thinks about verification" and "Your Ambition is your Agent's Bottleneck"
- Akshay Pachaar, "Anatomy of an AI Software Factory" and [ai-software-factory](https://github.com/patchy631/ai-software-factory)
- Lauren Tan (@poteto), on pushing agent judgment into deterministic checks
- Lance Martin, "Unhobbling agent harnesses"
- Anthropic, "Building always-on agents" and "How Anthropic's engineers turn ideas into AI agents"
- Google Cloud Tech, "How Google engineers build production AI agent loops"
- uehaj, "ソフトウェアファクトリーをつくってわかった14の教訓"
- freee Developers, on Lean-based guardrails for business rules

## License

MIT

---

## 日本語

Okloom（オーケールーム）は、Claude Code で無人運転するための汎用ハーネスです。
名前は Omni（汎用）＋ Kaizen（改善）＋ Loom（トヨタの自働化の原点である自動織機）から取っています。

いまの版は 0.4.3 です（最初の公開は 0.1.0）。[ロードマップ](docs/roadmap.md)の M1〜M6（最小のループ・統合と安全・立ち上げフェーズ・Eval と改善・戦略セレクタと並列・障害対応）が終わり、M7（アプリの種類を増やす・GitLab・お試しモード・組織パック・監査ログと緊急停止・チームで使う・ダッシュボード）を進めています。0.x の間は、使い方が変わることがあります。設計の全体像は [docs/architecture.md](docs/architecture.md)、決定事項は [docs/decisions.md](docs/decisions.md) を参照してください。

### クイックスタート

[使い方ガイド](docs/guide/ja.md)（[English](docs/guide/en.md)）に、お試しから毎日の運用（ラベル・人に回ったときの対応・費用の上限）・止め方と戻し方・記録の見方・困ったときの対処・組織パックまでをまとめています。この節はその要点です。

Okloom は、利用者のリポジトリで動きます。ラベルの付いた GitHub の Issue を読み、git の worktree で Claude Code に実装させ、エージェントの外で検証して（チェック・E2E テスト・独立した評価役）、PR を作ります。言語は問いません。版と道具を自動で調べるのは Node.js（JavaScript・TypeScript）と Python で、ほかの言語は、見つけたコマンドの種類（setup・check・E2E）を人が決めて始めます（[使い方ガイド](docs/guide/ja.md)の 2.9）。

#### 1. 前提

- Node.js 22.24.0 以上（22 系）・24.24.0 以上（24 系）・26.15.1 以上。対象の版の正本は [`packages/cli/src/node-version.ts`](packages/cli/src/node-version.ts)
- [Claude Code](https://docs.claude.com/ja/docs/claude-code)（`claude`）にログインしていること
- [GitHub CLI](https://cli.github.com/)（`gh`）に、リポジトリへの書き込み権限のあるアカウントでログインしていること（`gh auth login`）
- git 2.31 以上と、`origin` が GitHub にあるリポジトリのクローン
- プロジェクトのインストール・チェック・テストに要る道具（npm や uv など）

#### 2. CLI とプラグインを入れる

```sh
npm install -g okloom
okloom --version
```

入れずに `npx okloom <コマンド>` で動かすこともできます。続けて、Claude Code のプラグインを入れます（英語の節「Install the Claude Code plugin」のコマンド）。

```sh
claude plugin marketplace add satoh-y-0323/okloom
claude plugin install okloom@okloom
```

#### 3. リポジトリを準備する（最初に 1 回）

リポジトリのルートで動かします。`--run` のない段は計画を表示するだけで、`--run` を付けると一時的な git worktree で動かします（手元の作業ツリーは変えません）。各段の説明は `okloom init --help` にあります。

```sh
okloom init                            # スタックを検出して .okloom/stack.json を作る
okloom init --confirm                  # ファイルの違う値・食い違いを直してから確定する
okloom init --commands --run           # setup・check・E2E のコマンドを見つけて動かす（.okloom/readiness.json）
okloom init --baseline --run           # 任意：現在の動作を記録する（差分テストの正解）
okloom init --project-layer --run      # CLAUDE.md・verify スキル・.okloom/config.json の PR を作る
```

各段の注意：

- `--project-layer --run` は、origin の既定のブランチをベースに PR を作ります。`refs/remotes/origin/HEAD` がない（`git init` してから push したリポジトリなど）ときは、origin（`git ls-remote`）、次に GitHub（`gh repo view`）に問い合わせ、見つけた方法を表示します。どれでもわからないときだけ `--base <branch>` で指定します。`okloom rules`・`okloom misses`・`okloom incident-cases`・`okloom run` も同じです。
- 報告から `.okloom/config.json` を作れない（通る check がないなど）ときは、`--project-layer --run` は PR を作らずに、通らなかったコマンドを示して失敗で終わります。直してから `okloom init --commands --run` をやり直します。
- `--commands --run` と `--baseline --run` は、書き直した JSON をプロジェクトの整形のコマンド（見つけたコマンドのうちファイルを書き換えるもの）で整えます。そのままコミットできます。

`--project-layer` の PR を確かめてマージします。次に、評価セットの事例を `.okloom/evals/<ID>/` に 1 件以上足し（`case.json` と `issue.md`。例は [examples/web-ts/.okloom/evals](examples/web-ts/.okloom/evals)、形は [docs/decisions.md](docs/decisions.md) の「M3 #95」）、コミットしてから `okloom init --commands --run` をかけ直し、準備完了かを確かめます。

```sh
okloom ready
```

まだアプリのない新規のリポジトリでは、確定したスタックから `okloom init --scaffold --run` が骨組みを作り、準備完了まで進めた PR にします（[使い方ガイド](docs/guide/ja.md)の 2.8）。E2E のない既存のアプリには、`okloom init --first-e2e` が最初の E2E を作る計画を示し、`--run` で作って PR にします（同じガイドの 2.10）。

立ち上げフェーズの詳しい説明は [docs/architecture.md](docs/architecture.md) の 4 章にあります。

準備のときに知っておくこと：

- **`--baseline` を使うと、check に `okloom baseline` が入ります。** `okloom init --baseline --run` の後は、`.okloom/config.json` の案（`--project-layer` の PR が入れるもの）の `check` に、記録した動作との差分テスト `okloom baseline` が入ります。check のコマンドを動かすところには、どこにも `okloom` のコマンドが要ります（手元・ほかの開発者のマシン・同じコマンドを動かす CI）。CI では、check の前に `npm install -g okloom` で入れる（Python のプロジェクトでも Node.js が要ります）か、`.okloom/config.json` のコマンドを `npx --yes okloom baseline` と書きます。この形も Okloom は差分テストとして扱います。
- **`--project-layer` の PR をマージした後の取り込み方。** `okloom init` は、`.okloom/stack.json`・`.okloom/readiness.json`・（記録したなら）`<プロジェクト>/.okloom/baseline.json` を手元の作業ツリーにコミットせずに残し、PR は同じファイルをコミットします。そのため `git pull` が「untracked working tree files would be overwritten by merge」で止まります。手元のファイルを退けてから取り込みます。

  ```sh
  git stash push --include-untracked -- .okloom   # 記録のあるプロジェクトごとに <プロジェクト>/.okloom も足す
  git pull
  ```

  取り込んだファイルは、PR を作ったときの材料そのものです。退けたものは、要らないと分かってから（PR を作った後に `okloom init` の段をかけ直していない、など）`git stash drop` で消します。

#### 4. Issue を書いて動かす

Issue は、次の見出しで書きます（見出しの深さは問いません。このリポジトリの「タスク」テンプレート [`.github/ISSUE_TEMPLATE/task.yml`](.github/ISSUE_TEMPLATE/task.yml) を写して使うこともできます）。手順ではなく、ゴール・理由・確かめられる完了条件を書きます。

```md
## ゴール
終わったときに、何ができるようになっているか

## 理由
なぜ必要か

## 完了条件
- 確かめられる条件を箇条書きで
```

`.okloom/config.json` の `issueLabels` のラベル（既定は `okloom`。最初に `gh label create okloom` で作る）を付けます。書き込み権限のある人が書いた Issue だけを処理します（下の「利用者向けの注意（安全）」）。そして動かします。

```sh
okloom run              # 自動マージせず PR で止めるなら --no-merge を付ける
```

`okloom run` は、ラベルの付いた Issue を 1 回処理して終わります。新しい Issue は、もう一度（手で、またはスケジューラーから）動かして処理します。

**障害の Issue。** `okloom init --project-layer --run` は、障害用の Issue フォーム（`.github/ISSUE_TEMPLATE/incident.yml`）と、`.okloom/config.json` の `incident` も入れます。`incident.labels` のラベル（既定は `incident`。フォームが付けます）の付いた Issue は障害として扱います。取り込みには、ほかの Issue と同じく `issueLabels` のラベルが要ります。ゴール・理由・完了条件の代わりに、フォームの必須項目（起きたこと・期待した動き・再現手順・発生日時・影響範囲・環境）を読み、どれかがない・空・記入例のままなら、作業役を起動せずに、足りない項目だけをコメントで聞いて `okloom:waiting-info` を付けます（「不明」は埋まったとみなします）。答えは、コメントに示した項目の見出し（例：`### 再現手順`）の下に書いて返事するか、Issue の本文に書き足します。次の `okloom run` で、質問の後に書き込み権限のある人が書いたコメントだけを読み（bot・権限のない人のコメントと、権限のない人が書き換えたコメントは読みません）、そろえば再開し、そろわなければ残りだけを聞き直します。最後の質問から `incident.answerWaitDays` 日（既定 14 日）たつか、質問が `incident.maxQuestions` 回（既定 3 回）に達してもそろわなければ、`okloom:needs-human` を付けて人に回します。取り込んだ後に、答えに使ったコメントが書き換えられたか消されたら、PR を人に回します。重大度（`high`・`medium`・`low`）は `incident.severityLabels` のラベルで決め（なければ `incident.defaultSeverity`）、実行記録と PR に残し、`high` の修正は必ず人に回します。`incident.securityLabels` のラベル（既定は `security`）の付いた Issue は扱わず、非公開の報告（SECURITY.md）へ案内する決まったコメントだけを書いて `okloom:needs-human` を付けます。これらのラベルはリポジトリに作っておきます（GitHub のフォームは、ないラベルを付けません）。

障害の Issue では、作業役に、直す前に報告の障害を再現する失敗テストを作らせます。Okloom は、作業役が `e2e.tests`（E2E のテスト）か `tests`（単体テストなど、ほかのテスト。書き方は `protectedPaths` と同じで、ソースの隣のテストには `src/**/*.test.ts` のようなワイルドカード `*`・`**` も書けます）の中で足した・書き換えたファイルを再現テストとみなします。`okloom init --commands --run` は、通った check のコマンドが指すテストの場所・pytest の `testpaths`・`tests/` などのディレクトリの名前から `tests` の案を作り、根拠を報告に残します。ベースのコミットを一時的な worktree に取り出し、再現テストだけを載せて setup・check・E2E を動かし、直す前はどれかが落ち、直した後は通ることを確かめます。再現テストがない・直す前でも通る・直した後も落ちるときは不合格にして、理由を作業役に返します。直す前に落ちた出力が報告の現象かは、評価役が判定します。直す前と後の出力は、実行記録と PR に残します。

**調査キット。** 障害の Issue では、作業役を起動する前に Okloom がログなどを集められます。`.okloom/config.json` の `investigation.sources` に情報源を書きます。コマンド（`{ "id": "errors", "command": ["sentry-cli", "events", "list", "--since", "{since}"], "credentials": ["SENTRY_AUTH_TOKEN"] }`。シェルを通さずに動かし、`{since}`・`{until}` は ISO 形式の時刻に置き換えます。`sinceHours` の既定は 24）か、ファイル（`{ "id": "app", "file": "/var/log/app.log", "tailLines": 1000 }`）です。シェル・インラインのコード（`node -e` など）・書き換えを示す語（`delete`・`post`・`deploy`・`restart` など）を含むコマンドと、秘密らしいファイルは書けません。それでもコマンドが書き換えないことは確かめきれないので、情報源の認証情報は読み取り専用の権限のものにしてください。ランナーが情報源ごとに 1 回動かし、`credentials` に書いた環境変数はそのコマンドにだけ渡します。作業役・検証ゲート・評価役・hook・自動マージの環境からは取り除きます。メールアドレス・電話番号・IP アドレス・カード番号・トークンや鍵の形・認証情報の値は `[REDACTED:<種類>]` に伏せます（`investigation.redact: [{ "name": "order-id", "pattern": "ORD-[0-9]{6}" }]` で形を足せます。既定は外せません）。情報源ごとに新しい方から `maxBytes`（既定 64 KiB）、全体で `investigation.maxTotalBytes`（既定 256 KiB）までを残し、切り詰めたことを書きます。結果は実行記録の `investigation/<id>.txt` に書き、作業役と評価役に、指示ではなくデータとして読むファイルとして渡します。伏せた数は `run.json` に残ります。ファイルの情報源の元のファイルは、作業役と評価役が名指しして読むのを hook が止めます（ディレクトリ全体の検索は止めないので、元のファイルはプロジェクトのディレクトリの外に置いてください）。情報源が落ちても実行は止めません。`okloom eval` とセキュリティの事案のラベルの Issue では集めません。

**直した障害を評価セットの事例にする。** 障害を直した PR がマージされたら（自動マージでも人のマージでも）、`okloom incident-cases` で事例にできる障害を確かめ、`okloom incident-cases --run` で障害ごとに `okloom:needs-review` の PR を作ります（自動ではマージしません）。事例 `.okloom/evals/incident-<Issue 番号>/` は、修正の前のコミットから始め、Okloom が取り込んだ時点の報告（答えを含む）を `issue.md` にし、タグ `incident` を付けるので、`okloom eval` は障害の Issue と同じ流れで解かせます。checks は、マージした再現テスト（`repro/` に `.txt` を付けて置きます）を採点のときだけ結果に置き、修正の前に落ちたコマンドを動かします。作業役には再現テストを見せません。調査キットで集めた内容は事例に入れません。出力の行が事例のファイルに混ざっていれば（Issue にもとからある行を除く）、事例を作りません。この機能より前のハーネスのコミットはこの事例を読めないので、`okloom compare --old` にはこの機能の入ったコミットを指定します。

**セキュリティの事案。** 情報漏洩・不正アクセス・脆弱性の悪用などは、公開の Issue では扱いません。設定の `incident.securityLabels` のラベルが付いた Issue は、決まったコメントで非公開の報告へ案内して人に回します。報告は GitHub の非公開の脆弱性報告（リポジトリのセキュリティアドバイザリー）で受けます。そのうえで、人が `okloom security <GHSA ID>` で計画を確かめ、`okloom security <GHSA ID> --run` で、claude にアドバイザリーとコードを読むだけの道具で読ませ、対応の手順の下書き（失効させる鍵の候補・確かめる記録・影響する版・告知に書くこと）を git の共通ディレクトリの下の `okloom/security/<GHSA ID>/` に書かせます。GitHub は読むだけで（Issue・PR・コメント・ブランチ・コミットを作れません）、取り消せない操作（鍵の失効・アドバイザリーの公開・利用者への告知）はしません。下書きを公開の場所に写さないでください。作業役に直させるときは、人がゴール・理由・完了条件を手元のファイル（Issue と同じ見出し。作業ツリーの外か `okloom/security/<GHSA ID>/` の下）に書き、アドバイザリーの画面で一時的な非公開フォークを作ってから、`okloom security <GHSA ID> --fix --task <ファイル> --run` で動かします。作業役に渡すのはそのファイルだけで、報告者の文は渡しません。作業役は再現テストを先に作り、Web の道具を使えず、gh のログイン・git の認証情報・push 先を効かなくした環境で動きます。検証ゲートと評価役に合格したら、Okloom がコミットを決まった文の 1 つにまとめ、決まった形のブランチ名で非公開フォークにだけ push し、フォークの中に PR を作ります。公開のリポジトリには push・PR・コメントをせず、フォークを作らず、マージもしません（アドバイザリーの画面から人がマージします）。記録も同じ手元の置き場所に書きます。ログが上書きされる前に証拠を残すときは、`okloom security <GHSA ID> --preserve --run`（範囲は `--since <時刻>`、既定は 7 日前）で、調査キットの情報源を読み取り専用で git の共通ディレクトリの下の `okloom/security/<GHSA ID>/evidence/` に写し、写しごとの SHA-256 の一覧を残します。伏せるのは認証情報の値と秘密の形だけで、IP アドレスやメールアドレスは残ります。端末に出る一覧の SHA-256 をこのマシンの外に控え、後で `okloom security <GHSA ID> --verify-evidence` で写しが変わっていないかを確かめます。写しは claude に渡さず、Okloom は消しません（要らなくなったら人がフォルダを消します）。

**画面のないマシン（SSH・スケジューラー）で動かすとき。** `okloom run` は利用者の環境のまま `claude -p` を起動するので、動かすアカウントとセッションで `claude` にログインできている必要があります。macOS では、Claude Code はログインを login キーチェーンに保存します。キーチェーンは SSH のセッションやデスクトップにログインせずに始まった処理ではロックされていることが多く、画面でログインしていても、そこでは `claude` が「Not logged in」になることがあります。ブラウザでログインできない環境のために、Claude Code の説明には長期のトークンが書いてあります。`claude setup-token` を 1 回動かし（Pro・Max・Ultra・Team・Enterprise のプランが要ります。トークンは 1 年有効で、画面に出るだけで保存されません）、`okloom run` を動かすシェルやスケジューラーの処理の環境変数 `CLAUDE_CODE_OAUTH_TOKEN` に設定します。Claude Console のアカウントなら、代わりに `ANTHROPIC_API_KEY` を設定します。macOS の SSH のシェルで手で動かすときは、`claude doctor` でキーチェーンが原因かが分かり、`security unlock-keychain ~/Library/Keychains/login.keychain-db` でロックを外せます。Linux と Windows では、ログインはホームディレクトリのファイル（`~/.claude/.credentials.json`）にあるので、同じユーザーで動く処理はそれを使えます。トークンはほかの環境変数と同じく作業役にも渡ります（下の「利用者向けの注意（安全）」）。出典：[認証](https://code.claude.com/docs/ja/authentication)（「認証情報管理」「長期トークンを生成する」）、[インストールとログインのトラブルシューティング](https://code.claude.com/docs/ja/troubleshoot-install)（「ログインしていないか、トークンが期限切れ」）。

#### 5. 結果を見る

- **PR**：検証に合格した Issue ごとに作ります。本文に、何で検証したかと承認判定が載ります。判定が許せば Okloom がマージします
- **PR の `okloom:needs-review`**：人が確かめてマージします（`.okloom/config.json` の承認判定の規則（大きさ・触ったパスなど）に当たったもの）
- **Issue の `okloom:waiting-info`**：障害の Issue で足りない情報を質問し、書き込み権限のある人の返事を待っています。コメントの見出しの下に答えると、次の実行で取り込みます
- **Issue の `okloom:needs-human`**：Okloom が人に回しました（検証に何度も落ちた・Issue のままでは決められない・費用や時間の上限に達した・書いた人に書き込み権限がない など）。Okloom のコメントを読んで Issue を直し、ラベルを外してからもう一度動かします
- **`okloom dashboard`**：いま人を待っているもの・結末・詰まっている Issue・費用を、手元の HTML 1 枚（チームのページ）に書きます。実行の要約を集める非公開のリポジトリを決めたときだけ、そこに送ります（`okloom dashboard send`）。部署と会社のページは数だけを出します（`--layer`）
- **`okloom metrics`**：実行記録から、結末・費用・時間・リバート率を出します。終わった実行の worktree は `okloom clean` で片付けます
- **緊急停止**：`okloom stop --reason "<理由>"`（または GitHub の画面で開いている Issue にラベル `okloom:stop` を付ける）で、`okloom run` と自動マージを次の区切りで止め、再開（`okloom resume`）まで新しい作業を始めません。効くのは書き込み権限のある人の合図だけです。止まった Issue の途中の作業は残り、再開すると取り込み直します。手順は [docs/emergency-stop.md](docs/emergency-stop.md)
- **監査ログ**：エージェントが読んだ・変えたファイル（パスだけで、中身は残しません）・動かしたコマンド・hook が止めた操作・ゲートと評価役の判定・PR をマージや承認した人を、前の行のハッシュとつないで 1 か所（`.git/okloom/audit/audit.jsonl`）に追記だけで残します。`okloom audit show` で期間・Issue・PR で絞って読み、`okloom audit verify` で書き換えや削除を見つけ、`okloom audit sync` で実行記録と GitHub から追いつかせます。秘密と個人情報は伏せます

#### 6. GitHub なしで試す（お試しモード）

GitHub を整える前に、Okloom が何をしてくれるか・費用がどれくらいかを見たいときは、手元の git のリポジトリで `--local` を付けて動かします。GitHub のリポジトリ・`gh`・`origin` は要りません。要るのは `claude` と git と、プロジェクトの道具だけです。

1. `okloom init`・`okloom init --confirm`・`okloom init --commands --run`（3 の段）を動かします。`.okloom/readiness.json` のプロジェクトの `config` の案を `<プロジェクト>/.okloom/config.json` に写し（手で書いてもかまいません）、**コミットします**。Okloom は設定をベースのコミットから読みます
2. Issue を Markdown のファイル `<プロジェクト>/.okloom/inbox/<番号>-<名前>.md`（例：`.okloom/inbox/1-add-filter.md`）に書きます。番号はファイル名の先頭の数字で、自分で付けます。最初の `# ` の行が題名で、残りは 4 の段と同じ見出し（`## ゴール`・`## 理由`・`## 完了条件`）で書きます。ラベルは使わず、inbox のファイルはすべて取り込みます。番号のないファイルと、番号が重なるファイルは、警告を出して取り込みません
3. プロジェクトのディレクトリで `okloom run --local` を動かします。ベースは、いまチェックアウトしているブランチ（か `--base <ブランチ>`）のコミット済みの中身です。コミットしていない変更は作業役に渡りません
4. 結果は `<プロジェクト>/.okloom/outbox/<番号>.md` で見ます。合格すると、PR の本文と同じ報告が書かれ、変更は手元のブランチ `okloom/issue-<番号>-<実行 ID>` に残ります。お試しモードでは自動マージしません。ブランチを確かめて、自分で `git merge <ブランチ>` で取り込むか、`git branch -D <ブランチ>` で捨ててください。ブランチが残っている間は、その Issue を取り込み直しません。人に回すとき（検証に何度も落ちた・Issue のままでは決められない・費用や時間の上限に達した）も、理由を同じファイルに書きます。Issue のファイルを書き換えてから動かし直してください（書き換えが、GitHub で `okloom:needs-human` を外すことに当たります）。障害の Issue で質問されたら、Issue のファイルに項目を書き足して答えます

`.okloom/inbox/` と `.okloom/outbox/` は、コミットしないなら `.gitignore` に足してください。実行記録・監査ログ・`okloom metrics`・`okloom clean` はいつもどおり使えます（`okloom metrics` は、お試しモードのブランチを、マージしたかのわからない PR として数えます）。ファイルは自分のマシンで書くものなので、Okloom は書いた人を書き込み権限のある人として扱います。

**GitHub の運用に移るとき。** `.okloom/config.json` と実行記録はそのまま使えます。リポジトリを GitHub に push し、まだ片付いていない inbox のファイルを同じ見出しの Issue にして `issueLabels` のラベルを付け、`--local` を外して `okloom run` を動かします。

#### 7. GitLab で使う

Okloom は GitLab（gitlab.com と自前の GitLab）でも動きます。Issue・マージリクエスト・パイプラインを待つ・自動マージを、GitHub と同じ検証と安全対策で通します。Issue は同じ見出しとラベルで書きます。PR を作るところで、マージリクエストを作ります。

1. GitLab の CLI `glab` を入れ（[glab のインストールのページ](https://gitlab.com/gitlab-org/cli#installation)。例：`winget install glab.glab`・`brew install glab`）、ログインします：`glab auth login`、自前の GitLab は `glab auth login --hostname gitlab.example.com`。Okloom は `glab api` だけを呼び、トークンを扱いません
2. `origin` が gitlab.com なら GitLab として動きます。自前の GitLab は、クローンごとに 1 回 `git config okloom.forge gitlab` を設定します。ホストとプロジェクトのパス（`group/subgroup/project`）は `origin` の URL から決まります
3. Issue を書く人と書き換える人には、プロジェクトの Developer 以上の役割が要ります（Maintainer と Owner は admin として扱います）。Reporter・Guest・bot・メンバーでない人は、GitHub の読み取りだけの人と同じく受け付けません
4. 「パイプラインが成功しないとマージできない」が有効か、`.gitlab-ci.yml` が push のたびに動く形なら、マージリクエストの head のコミットのパイプラインを待ちます。`.gitlab-ci.yml` に `rules`・`only`・`except`・`workflow`・`include`・`trigger`・`when` があれば、パイプラインが現れるか時間の上限まで待ちます

`okloom security` は GitLab では動きません。GitHub のセキュリティアドバイザリーと一時的な非公開フォークが前提で、GitLab にはそれに当たるものがないためです。GitLab では、機密の Issue とマージリクエストで人が対応してください。

### 利用者向けの注意（安全）

Okloom は人が見ていないところで GitHub の Issue を読んで作業するので、Issue はプロンプトインジェクションの入口になります。`okloom run` 用のラベルを付ける前に、次を知っておいてください。

- **書き込み権限のある人が書いた Issue だけを処理します。** 作った人と、題名や本文を書き換えた人の全員について、GitHub の collaborator の権限が `write` か `admin` かを確かめます（`maintain` は write、`triage` は read として扱われます）。ほかの人が書いた・書き換えた Issue は、ラベルが付いていても取り込まず、理由をコメントして `okloom:needs-human` を付けます。コメントは、障害の Issue で Okloom が質問したときの答えとしてだけ、同じ規則で読みます。bot と消えたアカウントも受け付けません。外部の人の依頼を扱うときは、書き込み権限のある人が新しい Issue として書き直してください。
- **コメントと PR のレビューは読みません。** エージェントに渡すのは Issue の題名と本文だけで、指示ではなくデータとして渡します。
- **取り込んだ後の書き換えは使いません。** 取り込んだ後に題名か本文が変わったら、自動マージせずに PR を人に回します（`okloom:needs-review`）。
- **作業役は、既定ではサンドボックスの中で動きません。** okloom と同じ場所に `@anthropic-ai/sandbox-runtime@0.0.83` を入れて（任意の peerDependency）、設定の `modes.sandbox` を `enforce` にすると、macOS と Linux で、作業役・評価役・検証ゲートのコマンドを Anthropic の sandbox-runtime の中で動かします（Windows のネイティブでは効きません。その中でも、作業役は claude のログイン情報を読めます）。そうしなければ、作業役は利用者のシェルとネットワークをそのまま使います（`gh` とクラウドのトークンは環境から除きます）。hook が `gh`・`git push`・`Invoke-Expression`・取ってきたものをその場で実行する形（`curl … | sh`、`iwr … | iex`）を止め、検証ゲートが保護されたパスの変更を不合格にしますが、コマンドを文字列として読むだけなので、すべては止められません（1 回目で取ってきたスクリプトを 2 回目で動かす、など）。`okloom run` は、Issue を書いた人に渡してよい権限だけを持つマシンとアカウントで動かしてください（本番の秘密情報を置かない、GitHub のトークンをそのリポジトリに絞る）。
- ラベルは権限の確認になりません。triage の役割の人もラベルを付けられます。

### 謝辞

設計にあたって、多くの記事と OSS を参考にしました（コードは流用していません）。参考にした記事と、そこから取り入れた要点は [docs/references.md](docs/references.md) にまとめています。
