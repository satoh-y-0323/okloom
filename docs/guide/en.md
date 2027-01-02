# Okloom user guide

[日本語](ja.md)

This guide is for people using Okloom for the first time. With it alone you should be able to run one Issue in trial mode, move to GitHub or GitLab, and know the daily operation, how to stop and roll back, how to read the records, what to do when something goes wrong, and how to use organization packs. The design is described in [architecture.md](../architecture.md) and the decisions with their reasons in [decisions.md](../decisions.md) (both in Japanese).

The Japanese version ([ja.md](ja.md)) and this English version have the same content. When you change one, change the other in the same change. `scripts/guide.test.ts` checks that the headings, the command examples and the links between the two match, and that the command examples agree with the help of the CLI.

The exact description of each command is always `okloom <command> --help`. The CLI's help and output are in Japanese for now.

## Contents

1. [What Okloom does](#1-what-okloom-does)
2. [Getting started](#2-getting-started)
3. [Daily operation](#3-daily-operation)
4. [Stopping and rolling back](#4-stopping-and-rolling-back)
5. [Reading the records](#5-reading-the-records)
6. [When something goes wrong](#6-when-something-goes-wrong)
7. [Organization packs](#7-organization-packs)
8. [Safety](#8-safety)

## 1. What Okloom does

Okloom is a harness that has Claude Code do development work without a person watching. One `okloom run` does the following:

1. Picks up labeled Issues (only Issues whose author and every editor have write access)
2. In a git worktree, gives the worker (Claude Code) the Issue's goal, reason and completion conditions, and has it implement them
3. Verifies the change outside the agent: ① types, lint and tests, ② end-to-end tests and evidence, ③ an independent evaluator that judges each completion condition
4. If it passes, pushes and opens a PR. If no approval rule is hit, it merges the PR; otherwise it hands the PR to a person
5. If it fails, gives the worker the reason and lets it fix the change; after a set number of failures it hands the Issue to a person

Terms used in this guide:

| Term | Meaning |
|---|---|
| Worker | The Claude Code that implements the Issue (`okloom:worker`) |
| Evaluator | A separate Claude Code that judges each completion condition (`okloom:evaluator`) |
| Verification gate | The stage that runs ① types, lint and tests and ② end-to-end tests with fixed commands |
| Hand to a person | Okloom does not decide, and passes the decision to a person with a label and a comment |
| Run record | The record of one run, under `okloom/runs/<run ID>/` in the git common directory (usually `.git/`) |

## 2. Getting started

### 2.1 Prerequisites

- Node.js 22.24.0+ (22.x), 24.24.0+ (24.x) or 26.15.1+
- Claude Code (`claude`), logged in
- git 2.31 or later, and a clone of the repository you want Okloom to work on
- The tools your project needs to install, check and test itself (for example npm or uv)
- The GitHub CLI (`gh`) to use GitHub, or the GitLab CLI (`glab`) to use GitLab. Trial mode needs neither

Any language works. Okloom detects versions and tools for Node.js (JavaScript, TypeScript) and Python; for other languages you write a few lines that say what each command is for (2.9). [examples/](../../examples) has web, API, cloud function, desktop and mobile apps.

### 2.2 Install the CLI and the plugin

```sh
npm install -g okloom
okloom --version
claude plugin marketplace add satoh-y-0323/okloom
claude plugin install okloom@okloom
```

You can also run it without installing: `npx okloom <command>`. The plugin has the definitions of the worker and the evaluator that `okloom run` starts, the hooks that watch the worker, and the skill `okloom:verify` with the general E2E perspectives (2.7).

### 2.3 Prepare the repository

Run these at the root of the repository. A step without `--run` only prints a plan; with `--run` it works in a temporary git worktree and leaves your working tree alone.

```sh
okloom init                        # detect the stack, write .okloom/stack.json
okloom init --confirm              # confirm after fixing wrong values
okloom init --commands --run       # find and run the setup, check and E2E commands
okloom init --baseline --run       # optional: record the current behavior for diff tests
```

`okloom init --commands --run` runs the commands it found several times, writes the results to `.okloom/readiness.json`, and proposes a `.okloom/config.json`. For GitHub, `okloom init --project-layer --run` then opens a PR with the repository map (CLAUDE.md), a verify skill and `.okloom/config.json` (2.5). If the sandbox-runtime that the sandbox needs is installed and works on the machine, it also proposes the missing hosts (3.13).

In a project that uses git hooks (with husky, for example), where the hooks run is split. The worker's commits run `pre-commit` and the like as before. The git commands Okloom runs itself (creating the worktree, taking in the base, pushing) do not run `pre-push`, `post-checkout`, `post-merge` or `pre-merge-commit`. Put what those hooks check into `check` in the settings; the verification gate always runs it before a push. If there are such hooks, `okloom ready` and the start of `okloom run` name them (nothing is stopped). For Git LFS, Okloom sends the file contents by calling `git lfs pre-push` instead of the hook.

### 2.4 Run one Issue in trial mode

Before setting up GitHub or GitLab, you can try Okloom on a local git repository. It needs only `claude`, git and your project's tools.

1. Run `okloom init`, `okloom init --confirm` and `okloom init --commands --run` from 2.3
2. Copy the proposed `config` for your project from `.okloom/readiness.json` into `.okloom/config.json` and commit it (Okloom reads the settings from the base commit)
3. Write an Issue as a Markdown file `.okloom/inbox/<number>-<name>.md`. The first `# ` line is the title; the rest uses the headings in 3.1. The headings stay in Japanese:

   ```md
   # Filter the list

   ## ゴール
   Typing in the box above the list shows only the rows whose title contains the text

   ## 理由
   The list has grown and finding a row takes time

   ## 完了条件
   - Typing in the box shows only the rows whose title contains the text
   - Clearing the box shows all rows
   - An end-to-end test checks both
   ```

4. Run it

   ```sh
   okloom run --local
   ```

5. Read the result in `.okloom/outbox/<number>.md`. If the Issue passes, the file has the same report as a PR body, and the change is on a local branch `okloom/issue-<number>-<run ID>`. Trial mode never merges: look at the branch and merge it yourself with `git merge`, or drop it with `git branch -D`

When the Issue is handed to a person (it failed verification too often, it cannot be decided from the Issue, or a limit was reached), the reason is written to the same file. Edit the Issue file and run again to have it picked up again. Add `.okloom/inbox/` and `.okloom/outbox/` to `.gitignore` unless you want to commit them.

### 2.5 Move to GitHub

1. Put the repository on GitHub and log in with `gh auth login` as an account with write access to it. Okloom uses the Issues and PRs of the `origin` repository. To use those of another repository such as `upstream`, set the environment variable `GH_REPO` to `OWNER/REPO` (`HOST/OWNER/REPO` for GitHub Enterprise) or to the repository's `https://` URL. Pushes still go to `origin`
2. Open the PR that adds the project layer (the repository map CLAUDE.md, a verify skill and `.okloom/config.json`), review it and merge it

   ```sh
   okloom init --project-layer --run
   ```

3. Add at least one eval case under `.okloom/evals/<ID>/` (`case.json` and `issue.md`; see [examples/web-ts/.okloom/evals](../../examples/web-ts/.okloom/evals)), commit it, and check that the repository is ready

   ```sh
   okloom init --commands --run
   okloom ready
   ```

4. Create the pick-up label (`issueLabels` in the settings, `okloom` by default): `gh label create okloom`
5. Write an Issue, add the label and run

   ```sh
   okloom run
   ```

The `.okloom/config.json` and the run records from trial mode stay as they are. Turn the files still in the inbox into GitHub Issues with the same headings and add the label.

### 2.6 Use it with GitLab

Okloom also works with gitlab.com and self-managed GitLab. Issues, merge requests, waiting for the pipeline and auto-merge go through the same verification and safety checks as on GitHub.

1. Install `glab` and log in with `glab auth login` (`glab auth login --hostname <host>` for a self-managed GitLab)
2. If `origin` uses HTTPS (`https://gitlab.com/...`), let glab provide git's credentials by adding this setting once per clone. `glab auth login` alone does not make git's `push`, `fetch` and `ls-remote` use glab's credentials. Without this setting, `okloom run` is refused authentication, or stops waiting for credentials, when it pushes the work branch or the team markers (`refs/okloom/`). For a self-managed GitLab, replace `gitlab.com` with your host. If `origin` uses SSH (`git@gitlab.com:...`), you do not need this setting

   ```sh
   git config credential.https://gitlab.com.helper ""
   git config --add credential.https://gitlab.com.helper "!glab auth git-credential"
   ```

3. If `origin` is on gitlab.com, Okloom uses GitLab. For a self-managed GitLab, set `git config okloom.forge gitlab` once per clone
4. People who write or edit Issues need the Developer role or higher in the project
5. Then run `okloom run` as on GitHub. Okloom opens a merge request where it would open a PR

`okloom security` does not work on GitLab (it relies on GitHub security advisories).

### 2.7 E2E perspectives (verify skills)

What the worker and the evaluator check in E2E comes from two skills.

- `okloom:verify` in the plugin: perspectives that apply to any app, for the web, CLIs and batches, APIs, cloud jobs and services, desktop apps and mobile apps. They are split into one file per kind, and only the files for the kinds a change touches are read. Updating the plugin reaches every project
- The project's `verify` (`.claude/skills/verify/SKILL.md`): only what is specific to the app (the E2E kinds, how to run them and what to check). `okloom init --project-layer --run` creates it

Both are read, and where they disagree the project's `verify` wins. If the app does not check one of the general perspectives, write that in the project's `verify` with the reason.

A `verify` created by an earlier `okloom init` has sections that copied the general perspectives ("API で確かめること", "クラウドのジョブ・サービスで確かめること", "デスクトップアプリで確かめること" and "スマホのアプリで確かめること"). The plugin now has them, so delete those sections. If they stay, the project's copy wins and fixes in the plugin do not reach it. `okloom ready` points out the remaining sections in a note. Running `okloom init --project-layer --run` again puts a proposal in the new shape under `.okloom/proposals/` and shows the diff in the PR.

To see the score with and without `okloom:verify`, compare the old and new harness commits on the eval cases tagged `core-verify` ([examples/api-ts](../../examples/api-ts/.okloom/evals) and [examples/cli-py](../../examples/cli-py/.okloom/evals)). The `<ref>`s are the commits before and after `okloom:verify` was added.

```sh
okloom compare --old <ref> --new <ref> --case core-verify-search
```

### 2.8 Creating the skeleton of a new app

In a repository that has no app yet, `okloom init --scaffold` builds a startable skeleton from the confirmed stack and opens a PR that is already ready. If you chose the technology with `okloom poc`, its ADR can be an input too.

1. In a repository with only a README, run `okloom init` and `okloom init --confirm`, and write the language, the framework and the package manager in `.okloom/stack.json` to confirm it. Write versions for the things whose version you want to fix. Only one project is supported. For a language Okloom does not detect (Go, for example), set `ecosystem` to `other` and write the language name in `language.name`
2. Commit `.okloom/stack.json` and push it to origin (Okloom reads it from the base branch on origin)
3. Look at the plan, then run it

```sh
okloom init --scaffold                                # show the plan
okloom init --scaffold --run                          # build the skeleton and open a PR
okloom init --scaffold --adr docs/adr/12-poc.md --run # also use the ADR of a PoC
```

The worker builds the skeleton, and the verification gate finds setup, check and E2E as one command each and runs them. The check stage also runs the dependency audit and compares the versions with the stack; the E2E stage also requires evidence (screenshots for apps with a screen). On failure the worker tries again, and after 3 failures the run goes to a person. Dependencies other than the versions you wrote resolve only to versions published at least 7 days ago.

Knowledge that depends on the language (the audit command, the setting that limits versions by date, how to combine check and E2E) comes from stack packs, with sources. Packs exist for Node.js (npm) and Python (uv) today. Languages without a pack are not refused: the worker looks up the official pages, builds the skeleton, and writes the setup, check and E2E commands with their sources in `okloom-commands.json` at the project root. Okloom verifies with those commands (it reads this file only while building the skeleton), removes the file in the PR commit once `.okloom/config.json` exists, and keeps the commands and sources in the PR body. However, it cannot audit or limit the versions, so it lists those items under 「未確認」 (unverified) in the PR body and adds `okloom:needs-human`.

When it passes, Okloom copies the common eval set (4 cases) to `.okloom/evals/common-<ID>/`, runs the commands to add `.okloom/readiness.json` and `.okloom/config.json`, makes the same judgment as `okloom ready`, and opens a PR (`okloom:needs-review`). If it is not ready or has unverified items, `okloom:needs-human` is added too. Check the dependency versions, the audit result, the unverified items and the ready result in the body, then merge it without squashing (to keep the base commit of the eval set). After merging, add features through Issues as in section 3. Not available in trial mode (`--local`).

### 2.9 Starting with a language that has no stack pack

Languages without a bundled stack pack, such as Rust, Go or C#, reach `okloom run` through the same flow as 2.3. The only difference is that you decide the stage (setup, check or E2E) of the commands Okloom cannot classify. This example uses Rust.

1. Run `okloom init` and `okloom init --confirm`. You see 「見つけた印: Cargo.toml」 (marker found). Okloom does not look up versions or frameworks, and you can go on without them
2. Run `okloom init --commands` (nothing runs yet). Commands in the CI definition (`.github/workflows/`) and the `Makefile` whose stage is clear (such as `cargo test`) become candidates. The rest (such as `cargo clippy`) are listed under 「種類を決めていないコマンド」 (stage undecided), with where they were found
3. Paste the JSON it prints into that project in `.okloom/stack.json` and fill in each `stage`. You do not need `--confirm` again
4. Run them with `okloom init --commands --run`, then see what is still missing with `okloom ready`

```json
"commands": [
  { "command": "cargo fetch --locked", "stage": "setup" },
  { "command": "cargo fmt --check", "stage": "check" },
  { "command": "cargo clippy --all-targets --locked -- -D warnings", "stage": "check" },
  { "command": "cargo test --locked", "stage": "check" },
  { "command": "cargo test --locked --test e2e", "stage": "e2e", "evidence": ["e2e-results/"] }
]
```

- **With a CI definition**: write only the undecided commands. The project is not ready until every one from CI and the `Makefile` is decided. Set `stage` to `skip` for those you do not use (such as storing artifacts)
- **Without a CI definition**: write setup, check and E2E yourself, as above. Commands in shell code blocks of the README are shown as hints (you may leave them undecided)
- **Where the evidence is**: Okloom finds it from the files E2E creates. It looks directly under the project first, and in inner directories only if there is nothing there. In both cases it takes only what is written on every E2E run. Write `evidence` yourself when results go both directly under the project and inside, or when they go inside and you use `--runs 1`. Build output inside the project that is rebuilt on every run can be mixed in. Check `e2e.evidence` in the proposed settings, and if there is something extra, write only the right places in `evidence`. It cannot tell when check runs the same E2E (`cargo test` above) or when the results go inside the build output, so write `evidence`. Make E2E write at least one result file
- **Commands that cannot run as they are**: commands that use conditions or variables with unknown values are shown with the reason. Set them to `skip` and add a version that runs on your machine
- **Dropping a candidate**: for duplicates such as the same tests for another OS, copy the candidate as it is into `commands` and set `stage` to `skip`. For a command that takes more than 600 seconds, add `--timeout <seconds>`. The value goes into `commandTimeoutSeconds` of the draft settings, so `okloom run` uses it too (3.5)
- **Directories to leave out**: if vendored source shows up as its own project, remove it from `projects` in `.okloom/stack.json`. Running `okloom init` again does not bring it back (recreating the file with `--force` does)
- **Several parts**: a workspace or a solution (`*.sln`) is treated as one project, and the reason is shown. To split it, add a project for that directory to `projects` in `.okloom/stack.json` and remove it from `workspaces` of the original project
- Commands that touch production or install machine-wide never run, even if you write them. The worker cannot change `.okloom/stack.json`

Without a pack you do not get recommended settings, version notes, some of the test quality rules (3.12) or the default registries of the sandbox (3.13). To use the sandbox with enforce, write the environment variables that decide where dependencies are cached in `sandbox.cacheEnv` and the registry hosts in `sandbox.allow` (see "Other languages and tools" in 3.13). Only GitHub Actions definitions are read for CI.

### 2.10 Creating the first E2E for an existing app that has none

Okloom never skips E2E in unattended runs, so an app without E2E does not become ready. When `okloom init --commands`, `okloom ready` or the warning of `okloom run` says that no E2E was found, `okloom init --first-e2e` can create the first one.

1. Confirm `.okloom/stack.json` with `okloom init` and `okloom init --confirm`, commit it and push it to origin
2. Look at the plan, then run it

```sh
okloom init --first-e2e                          # show the plan (writes nothing)
okloom init --first-e2e --run                    # create the E2E and open a PR
okloom init --first-e2e --project apps/web --run # choose one when there are two or more projects
```

The worker creates, inside one new directory, an E2E that starts the real app and goes through its main operations. Okloom does not rely on what the worker claims; it checks the following itself.

- With the app as it is, the E2E passes twice in a row, leaves no app or server process behind, and does not change the place where the user's data lives. Processes that compilers and the like keep resident outside the worktree do not fail it (on Windows, Okloom stops them and lists them in the PR)
- When one place in the app's code is broken, the startup test still passes, the targeted test fails, and the E2E command also ends with a non-zero exit code. The app is broken only inside a throwaway worktree, which is deleted afterwards. If the E2E still passes on the broken app, the worker has to fix it
- The existing check passes and the existing dependency files (`package.json` and so on) and the existing tests are unchanged. Changes outside the new directory are accepted only when the worker wrote a reason for them. Dependencies of the E2E tool go in a definition file inside the new directory

The PR has a table of what was broken and which test failed, the changes to the app itself with reasons, the added dependencies, and a list of what is 「未確認」 (unverified). It is never merged automatically and always goes to a person with `okloom:needs-review`. In the following cases the PR says so and also gets `okloom:needs-human`.

- Okloom has no data on how to drive the framework (it does not refuse; the worker looks it up on the official pages), or the way to drive it on this OS was not verified while developing Okloom
- There is an OS this machine cannot run, or the tool cannot write its results as JUnit XML
- On Windows, Okloom could not tell whether a process left after the E2E belongs to the app, or could not stop it
- The app's data cannot be moved to a temporary directory. The E2E is then not run even once, so that the user's data is not touched
- A check already fails on the base commit and was left out
- Settings for types, lint or tests (`tsconfig.json`, for example) were changed. The top of the PR says so too
- `modes.sandbox` is `enforce` in the config, but the sandbox does not work here or some command ran outside it

To decide the protections or the sandbox first, commit a `.okloom/config.json` without `e2e`; it then applies to creating the E2E as well (`okloom run` does need `e2e`).

**Apps that take long to build**: a command is stopped after 600 seconds (10 minutes). The E2E also runs in a freshly checked-out place, so a build from scratch has to fit within the limit. The verification gate counts the E2E preparation, the app's build and the E2E together as one command. If that may not be enough, first merge a `.okloom/config.json` with `commandTimeoutSeconds` (in seconds) into the base branch, then add `--run`. The plan (`okloom init --first-e2e`) shows the current value. The build runs many times, so raise `budget.maxMinutes` (3.5) as well. When this file exists, its setup and check are the ones used.

```json
{
  "version": 1,
  "setup": ["preparation command"],
  "check": { "commands": ["types, lint and test command"] },
  "issueLabels": ["okloom"],
  "commandTimeoutSeconds": 3600,
  "budget": { "maxCostUsd": 5, "maxMinutes": 480 }
}
```

After merging, run `okloom init --commands --run` again. An existing `.okloom/config.json` is not rewritten, so add the `setup` and `e2e` values shown in the PR. Not available in trial mode (`--local`).

## 3. Daily operation

### 3.1 Writing an Issue

Write an Issue with the three headings below, in Japanese exactly as shown (Okloom finds the sections by these names; any heading level works). Write the goal, the reason and checkable completion conditions, not the steps.

```md
## ゴール
(goal: what works when this is done)

## 理由
(reason: why it is needed)

## 完了条件
- (completion conditions, as checkable as possible)
```

- The evaluator judges each completion condition. Write "clearing the box shows all rows" rather than "make it easier to use". Each bullet is one condition, and text before the first bullet is judged as one condition too. HTML comments (`<!-- -->`) are not counted as conditions
- You can add three more headings when needed: 「この Issue の中で決めること」 (choices left to the worker), 「前提」 (what must already be done, and rules for reading the completion conditions) and 「参考」 (background material). Every section you write goes to both the worker and the evaluator. Only the completion conditions are judged one by one. 「前提」 only makes them more precise and cannot cancel them; if the two cannot both hold, the Issue is handed to a person. Put rules that affect the verdict, such as exceptions, scope and the meaning of words, in the completion conditions rather than in 「前提」
- Decide design questions before writing the Issue. If the evaluator judges that a person must decide something, the Issue is handed to a person
- Report incidents with the incident Issue form (`.github/ISSUE_TEMPLATE/incident.yml`) that `okloom init --project-layer --run` adds. Okloom asks for missing fields in a comment

### 3.2 Running

`okloom run` processes the labeled Issues once and exits. Run it again for new Issues, by hand or at fixed times with cron, Task Scheduler or a scheduled CI run (such as GitHub Actions `schedule`). Okloom has no built-in timer, so leave periodic runs to these tools.

```sh
okloom run                    # pick up, work, verify, open PRs, auto-merge
okloom run --no-merge         # stop at the PR
okloom run --project <dir>    # a project inside a monorepo
okloom run --assignee @me     # only the Issues assigned to you (3.9)
```

Issues that may run at the same time (not large and not risky) run in parallel, up to `maxParallelIssues` in the settings (default 3). To log `claude` in on a machine without a screen (SSH, a scheduler), see "Running on a machine without a screen" in the [README](../../README.md).

Even when Issues run in parallel, `setup` runs one at a time. Time spent waiting for its turn counts toward the time limit of each Issue (3.5). If your project has a long `setup`, lower `maxParallelIssues` or raise the time limit.

### 3.3 What the labels mean

| Label | On | Meaning | What you do |
|---|---|---|---|
| `okloom` (`issueLabels` in the settings) | Issue | May be picked up | Someone with write access adds it |
| `okloom:in-progress` | Issue | A run is working on it | Nothing (removed when the run ends) |
| `okloom:needs-review` | PR | Passed verification but hit an approval rule | Review the PR and merge or close it |
| `okloom:needs-human` | Issue | Okloom handed it to a person | Read Okloom's comment, act on it, remove the label (3.4) |
| `okloom:waiting-info` | Issue | An incident Issue or a technology selection request waiting for answers to missing fields | Answer under the headings in the comment |
| `okloom:quarantined` | Issue | Failed repeatedly because of the environment, so it is no longer picked up | Fix the environment, then remove the label (6.1) |
| `okloom:stop` | Issue | Emergency stop signal | Remove it to resume (4.1) |
| `okloom:no-auto-merge` | Issue | Do not auto-merge even if it passes; hand the PR to a person | Add it to Issues you want to review yourself |
| `okloom:deps` | Issue | A dependency vulnerability Issue Okloom created from a Dependabot alert (3.6) | Nothing (one without a fixed version also gets `okloom:needs-human`) |
| `okloom:perf` | Issue | A performance improvement. Okloom measures old and new and opens a PR only when the target is met (3.7) | Add it to Issues that should make the app faster or lighter (needs `perf` in the config) |
| `okloom:base-failing-ok` | Issue | The check may fail on the base. Skip the base check before starting the worker (3.4) | Add it to Issues that fix a check failing on the base |
| `okloom:poc` | Issue | A PoC: build a prototype per option and compare them (3.10). `okloom run` does not pick it | Added by someone with write permission |
| `okloom:poc-ready` | Issue | The comparison of the PoC prototypes has been posted | Comment with the option you choose (3.10) |
| `okloom:poc-decided` | Issue | A PR that records the chosen option as an ADR has been opened | Review and merge the ADR PR |
| `okloom:poc-discarded` | Issue | The discard date passed, so the prototypes were cleaned up | Nothing |
| `okloom:tech` | Issue | A technology selection request: gather the premises and propose technology options (3.11). `okloom run` does not pick it | Added by someone with write permission (the template adds it) |
| `okloom:tech-proposed` | Issue | The options have been posted and a PoC Issue filed | Choose an option in the PoC (3.10) |
| `okloom:tech-decided` | Issue | A PR that writes the chosen stack to `.okloom/stack.json` has been opened | Review and merge the PR |

To stop auto-merge, do one of the following.

- **You want to review this Issue yourself, before it is picked up**: add `okloom:no-auto-merge` to the Issue. Okloom picks it up and works on it, but even if it passes verification it does not auto-merge; it hands the PR to a person with `okloom:needs-review` and the reason (the approval rule `no_auto_merge_label`). This works even with no `approval` in the settings. Okloom treats the Issue as one to handle with care: it sets the worker's and evaluator's effort to high and does not run it in parallel with other Issues. It also works when you add it after pick-up or while Okloom waits for CI, because Okloom reads the Issue again right before merging
- **You want to stop it after it passed**: add `okloom:needs-review` to the PR
- **You want to drop the Issue while it is running**: close the Issue. Okloom does not auto-merge and hands the PR to a person (the approval rule `issue_closed`). Merge the PR if you want the change, or close the PR to drop it

Trial mode (`--local`) has no way to put labels on an Issue and never auto-merges, so none of these is needed there.

Adding `okloom:needs-review` to an Issue does not stop auto-merge (it is the label Okloom uses to notify people, so the approval decision looks at it only when it is listed in `approval.escalateLabels` in the settings). Add `okloom:no-auto-merge` to the Issue instead.

### 3.4 When an Issue is handed to a person

Okloom always comments the reason on the Issue or the PR. Read that comment first.

- **Failed verification too often** (`maxFailures` in the settings, default 3): read the last failure reason in the comment. If the Issue is the cause (vague or too large completion conditions), fix the Issue; if the tests or commands are, fix them. Then remove `okloom:needs-human` and run again
- **Cannot be decided from the Issue**: the evaluator judged that a person must decide something. Add the decision to the Issue and remove the label
- **The worker reported that the verdict disagrees with the Issue**: the worker left the commit the evaluator had failed as it was and reported that the verdict is wrong. Okloom does not decide which is right and does not pass the change; it hands the Issue to a person without running the evaluator again. Compare the evaluator's reason and the worker's report in the comment, add the correct reading to the completion conditions, then remove the label. For an incident Issue, add it to the report fields instead of the completion conditions. For a dependency vulnerability Issue (`okloom:deps`), the completion conditions are rebuilt from the alert every time, so do not add to the Issue; a person decides whether to take the update or fix it
- **A cost or time limit was reached**: see 3.5, then split the Issue or review the limits
- **The check did not pass on the base commit**: after setup and before starting the worker, Okloom runs the `check` commands from the settings once on the base commit (not the E2E). If one fails, it hands the Issue to a person without starting the worker (cost 0) and comments the failed command, its exit code and where the log is (`base-check/check-<n>.log` in the run record). Make the check pass on the base, then remove the label. If the Issue itself is about fixing a check that fails on the base, have someone with write access add `okloom:base-failing-ok` before removing the label; Okloom then skips the base check and starts the worker (the skip is kept in the run record and the PR body). Trial mode (`--local`) has no such marker and always checks. For an eval case, put `base-failing-ok` in `tags` in `case.json`. With `modes.check` off in the settings it does not check; with observe it records a failure but does not stop
- **Written or edited by someone without write access**: check the content, and have someone with write access write it as a new Issue
- **The reproduction test needs an OS this machine cannot run**: when the reproduction test of an incident Issue exists only in the E2E (`e2e.platforms`) of a mobile OS that this machine cannot run, Okloom cannot confirm that it reproduces the incident, so it hands the Issue to a person without making the worker try again. The reason names the OS. Okloom can tell this when the command for that OS names the directory of its tests (such as `maestro test e2e/ios`). Run `okloom retry` on a machine that can run that OS
- **A verification command rewrote files**: when setup, check, E2E or another step rewrites a file that is part of the change, or a file that Okloom could not confirm also changes on the base commit, the PR is not auto-merged and gets `okloom:needs-review` (rule `files_rewritten`). When E2E rewrites a file outside the change, Okloom also runs E2E on the base commit to compare (one retry if it fails; if the Issue does not have enough time left, the file counts as not confirmed and the PR goes to a person). The same applies when the evaluator reruns the tests and a file ends up with different content from the verification run. The rewrites are not in the PR. Check the list in the PR body: if you need the formatted or generated result, add it as a commit; otherwise review the change and merge
- **There are invisible characters**: some attacks hide programs or instructions in runs of characters that are not displayed. Okloom checks the lines added by the worker's change, the names of new files, the commit messages, the title and body of the Issues it picks up, and the comments it reads as answers
  - If they are in the change, the PR is not auto-merged and gets `okloom:needs-review` (rule `hidden_characters`; it cannot be turned off in the settings). If they are in the Issue or a comment, Okloom hands the Issue to a person without starting the worker. `okloom poc` and `okloom tech` do the same. `okloom security --fix` does not start if they are in the `--task` file
  - Okloom stops on two or more invisible characters in a row (also with only spaces between them, except for their normal use next to spaces), a variation selector with no character to attach to, tag characters that are not part of an official flag emoji, and characters that change the text direction. It does not stop on emoji, variants of Chinese characters, a single zero-width character as used in Persian, Hindi and other languages, or a BOM at the start of a file. Lines that were already in the base commit do not stop it either
  - The comment and the PR show the file, the line, the code points (such as `U+202E`) and how many there are in a row. If you did not expect them, do not merge; find out where they came from. If you really need the character, write it as an escape such as `\u202e` and Okloom does not stop. For an Issue, rewrite the text without the characters, then remove the label. For a comment, edit or delete the original comment instead of adding a new one
  - Okloom checks every part that can be read as text, even in files with unreadable parts. Files that could not be checked completely, such as binary files, are listed in the PR body and in `hiddenCharacters.skipped` in `run.json`. **The contents of dependencies (`node_modules` and so on) are not checked.** A PR that adds or changes a dependency always goes to a person (except vulnerability updates that meet the conditions in the settings)
- **The title or body changed after pick-up**: the PR is not auto-merged and gets `okloom:needs-review`. If the change is needed, write a new Issue
- **Okloom failed partway through the work**: for example, git or the connection to GitHub or GitLab failed. The reason is in a comment on the Issue or the PR. Fix it and remove `okloom:needs-human`, and the next `okloom run` picks the Issue up again from the latest base. If a PR already exists, check its content and merge or close it
- **Okloom could not tell whether the auto-merge went through**: after the merge operation, reading the PR again did not show that it was merged (a connection failure, the PR only entered a merge queue, and so on). The PR gets `okloom:needs-review`, the Issue gets `okloom:needs-human`, and the exit code is 1. If the PR is merged, check that the verification commands pass on the base branch, and close the Issue if it is still open. If it is in a merge queue, wait for it to finish. If the PR is open, review it and merge or close it. To have Okloom try again, close the PR and remove `okloom:needs-human` from the Issue. If the PR was merged in a form other than the one Okloom judged (another commit or another branch), Okloom tells you with a comment on the PR and `okloom:needs-human` on the Issue; review what was merged
- **Test quality could not be checked**: `modes.testQuality` is enforce and the complexity, the number of tests, the mutation testing, the parameterization or the test links could not be checked (no uv, the tool failed, timed out, no test pattern, tests that find nothing cannot be identified, the evaluator is off so it did not judge the test links). Read the reason in the "テストの品質（硬いルール）" (test quality, hard rules) section of the PR body, then fix the environment or have a person check the diff (3.12)
- **A command ran outside the sandbox**: `modes.sandbox` is enforce and a stage listed in `sandbox.outside` in the settings, or the per-OS mobile E2E, ran outside the sandbox. Those commands ran the worker's code with access to files and the network outside, so read the "サンドボックス" (sandbox) section of the PR body and have a person check the diff (3.13)
- **A connection was stopped while the current behavior was re-recorded**: the behavior when the connection fails may have been recorded as correct. Have a person read the diff of `.okloom/baseline.json` in the PR and check that the recorded behavior is right. If the host is needed, add it to `sandbox.allow` in the settings (3.13)
- **The project was inside a place the sandbox can write to**: with enforce on Linux, the directory `okloom` ran in was inside the temporary directory or `sandbox.allowWrite` in the settings. Okloom cannot verify that the protection worked, so have a person check the diff. For later runs, put the project outside those places (3.13)
- **The git settings of the worktree had changed**: after the worker ran, the git settings of the worktree were no longer as Okloom created them. Okloom stops without running git and does not create a PR. It checks this whatever `modes.sandbox` is. Before running git inside the worktree, look at the file named in the comment
- **The git settings or refs of the clone were not as expected**: while the worker ran, the git settings of the clone (including your user-wide settings) or `hooks/`, `info/attributes`, `info/exclude`, `info/grafts`, `shallow` or `objects/info/alternates` in `.git/` changed, an object replacement (`refs/replace/`) was added, or the worker's commits ended up in another branch or tag. Look at the setting, file or ref named in the comment, check it with `git config --list --show-origin` and `git for-each-ref`, and put it back if you do not recognize it. When a setting or a file in `.git/` changed, the next `okloom run` stops before taking an issue until it is put back (other commands such as `okloom eval` stop with the same reason). If you changed it yourself during the run (including by running a tool that installs hooks), delete `.git/okloom/clone-changed.json` to go on with the current settings. Then remove the label and run again. Hooks and settings that the `setup` in the settings installs before the worker starts do not stop the run. A `setup` that runs after a worker has run (when an updated base is merged in, or for the next issue; cases of `okloom eval` are handled separately) may update hooks, but the run stops if it writes a different value to any other git setting
- **`HEAD` moved during verification**: `setup`, a verification command or a test made a commit or switched branches inside the worktree. No PR is created, so that the commit that was verified and the commit that is pushed stay the same. Make tests that create commits use a repository in a temporary directory. When files were only rewritten (by a formatter, for example), Okloom restores them and goes on. Files rewritten by `setup` stay rewritten during check and E2E and are not committed (the PR body lists them)
- **The contents of a git object did not match its ID**: a git object in the clone is damaged. Check with `git fsck` and make a new clone
- **An unverified version of sandbox-runtime was used**: `modes.sandbox` is enforce, and the installed srt is not the version Okloom has verified, or its version could not be read. Nobody has verified that the protection worked, so have a person check the diff. For later runs, reinstall the verified version with the command shown in the PR body (3.13)

After you remove the label, the next `okloom run` picks the Issue up again. To start again from the latest base for a given run record, use `okloom retry <run ID>` (4.3).

### 3.5 Cost and time

Okloom counts the cost and time per Issue across attempts. When a limit is reached, it starts nothing more and hands the Issue to a person. Set the limits in `budget` of `.okloom/config.json`:

```json
{
  "budget": { "maxCostUsd": 5, "maxMinutes": 60 }
}
```

The defaults are $5 and 60 minutes. The cost is the sum of the costs claude reports; the time is the wall-clock time from picking up the Issue to opening the PR (including the verification gate). `okloom metrics` shows what was spent (5.3).

Each setup, check and E2E command also has its own time limit. The default is 600 seconds (10 minutes). If a command takes longer, such as a release build or a large E2E suite, set `commandTimeoutSeconds` in seconds (a whole number from 1 to 86400):

```json
{
  "commandTimeoutSeconds": 1800,
  "budget": { "maxCostUsd": 5, "maxMinutes": 240 }
}
```

- The same limit applies to setup before the worker, the verification gate, the Stop hook, grading in `okloom eval`, and the re-checks before and after merging. Staging, test quality and recording the current behavior have limits of their own
- When you go beyond 10 minutes, the limits for one worker run, one evaluator run and the auto-merge grow with it. They are estimates for the case of one long command
- `budget.maxMinutes` does not grow by itself. Check runs twice per attempt (when the worker finishes and in the verification gate), so raise it as well if needed. `okloom ready` and `okloom run` tell you when it is too short
- The worker cannot change the limit. A commit that edits the settings fails verification
- If a process still holds the output open after the command has ended, Okloom waits 10 seconds, stops it, and judges by the exit code. To keep a server or similar running in the background, redirect its output to a file
  - On Windows, `start` and `start /b` keep the output open even when you redirect it. Start the process with `powershell -Command "Start-Process -WindowStyle Hidden cmd '/c <command> > <file> 2>&1'"` instead (do not add `-RedirectStandardOutput` to `Start-Process`)
- A command that prints more than 100 MiB in one run is stopped and counts as failed. Reduce the output or redirect it to a file
- If the check at the end of the worker cannot finish in time, Okloom notes it in the run record and moves on, and the verification gate runs check

### 3.6 Dependency vulnerabilities

When a known vulnerability is found in your app's dependencies, Okloom can take it from updating to the fixed version through verification and merge. For now it handles only GitHub's Dependabot alerts and npm (`package-lock.json`). On GitLab and in trial mode it only skips the intake and says why.

1. Enable Dependabot alerts in the repository settings. For a private repository, give the gh token permission to read the alerts (`gh auth refresh -s security_events`)
2. Turn on the intake in `.okloom/config.json`:

```json
{
  "vulnerabilityAlerts": { "enabled": true }
}
```

Before picking up Issues, `okloom run` reads the open alerts and creates one Issue per alert (labels: the `issueLabels` of the config and `okloom:deps`). The body holds only the package, the vulnerable version range, the fixed version, the severity and the advisory IDs and links; the advisory's description is left out and never given to the worker. The worker only updates the version and fixes what the update breaks; after that the Issue goes through the same verification gate and evaluator as any other. The emergency stop and the budget work the same way too.

- An alert with no fixed version yet becomes an Issue with `okloom:needs-human`. When a fixed version is out, remove the label and Okloom picks it up with the alert as it is then
- Alerts for ecosystems other than npm, and for manifests outside the project directory, are skipped with the reason
- When an alert is fixed or closed, Okloom closes its Issue

A PR that changes dependency definition files (files that list dependency names and versions, such as `package.json`, `go.mod`, `*.csproj`, `pubspec.yaml` and lock files) is normally handed to a person, in any language. Write the conditions under which an update that fixes a vulnerability may be auto-merged in `approval.vulnerabilityUpdates` (without it, the PR goes to a person):

```json
{
  "approval": {
    "maxChangedFiles": 10,
    "maxChangedLines": 400,
    "vulnerabilityUpdates": { "maxBump": "minor" }
  }
}
```

| Key | Meaning | Default |
|---|---|---|
| `maxBump` | How far the version may move (`patch`, `minor`, `major`). A minor change in 0.x and a patch change in 0.0.x count as `major`. If the package is installed in several places, the largest move decides, and an update that may lower a version goes to a person | `minor` |
| `severities` | Severities that may be auto-merged (`low`, `medium`, `high`, `critical`) | all |
| `relationships` | A direct dependency (`direct`) or a transitive one (`transitive`) | both |
| `scopes` | For production (`runtime`) or for development (`development`) | both |
| `dependencyFilesOnly` | Hand the PR to a person if the worker changed files other than dependency definition files | `true` |

Even when the conditions match, the PR goes to a person if the passed commit's `package-lock.json` still has a version inside the vulnerable range, or if dependency definition files other than the `package.json` and `package-lock.json` next to the alert's manifest changed. It also goes to a person if anything in those two files changed besides the version of the affected package and the matching download location and `integrity` (other packages added or updated, a different download location, `scripts` and so on). The other rules, such as the limit on changed files, still apply. `approval.vulnerabilityUpdates` cannot be set in an organization pack; only the project's config decides it.

### 3.7 Performance improvements

Add `okloom:perf` to an Issue that should make the app faster or use less memory, and Okloom measures the old and the new code under the same conditions before it opens a PR for a change that passed the verification gate and the evaluator. A person writes the target metric, and the metrics that must not get worse with how much they may worsen, in `perf` of `.okloom/config.json` beforehand. Without it, an `okloom:perf` Issue is not picked up and is handed to a person.

```json
{
  "perf": {
    "commands": ["npm run perf"],
    "runs": 5,
    "metrics": { "heapUsedBytes": "lower" },
    "target": { "metric": "wallMs", "minImprovementPercent": 10 },
    "guards": [{ "metric": "heapUsedBytes", "maxRegressionPercent": 20 }]
  }
}
```

| Key | Meaning | Default |
|---|---|---|
| `commands` | The performance test commands. They write a JSON of metric names and numbers (for example `{ "heapUsedBytes": 1234 }`) to the file Okloom passes in the environment variable `OKLOOM_PERF_RESULT` | (required) |
| `runs` | How many runs of each of old and new are used for the decision (4 to 10; 3 or fewer is a config error with a reason). The warm-up run is not counted: it is measured on top and thrown away (with 5, each of old and new runs 6 times) | 5 |
| `metrics` | The good direction of each metric (`lower` or `higher`). `wallMs` (the command's time, measured by Okloom) is `lower` without writing it | `wallMs` only |
| `target` | The target metric and the smallest improvement (%) that counts | (required) |
| `guards` | Metrics that must not get worse and how much worse (%) they may get | none |
| `profile` | The profiler that drafts improvement proposals (`okloom perf propose`; see "Drafting proposals" below) | none |

Okloom creates worktrees of the base commit and the candidate commit and, on the same machine, measures them in turns after the warm-up: old → new, new → old, and so on (it does not measure on CI runners). It adopts the change only when the median of the target metric improves by at least the given percentage, the difference is beyond the noise (Mann–Whitney U test, p < 0.05; with 4 runs each, p ≈ 0.014 when every new value beats every old one), and no guarded metric's median worsens by more than allowed. Otherwise it gives the measured values to the worker to try again, and after `maxFailures` misses it rejects the change, leaves the reason and the values on the Issue and hands it to a person (no PR). Behavior is protected as usual by the verification gate and the baseline difference test (`okloom baseline`).

- Metrics are most reliable when the app measures itself (`process.memoryUsage()` and `process.resourceUsage()` in Node.js, `resource.getrusage()` and `tracemalloc` in Python). The noisier a metric, the larger the improvement percentage and `runs` should be
- Put the performance test script under the E2E test location (`e2e.tests`) or a protected path so the worker cannot change how it is measured. The sample `examples/api-ts` keeps it in `e2e/notes.perf.ts`
- The measured values, the number of runs, the spread, and the decision with its reasons are kept in `perf` of the run record, in the "性能" section of the PR body, and in the "performance improvements" part of `okloom metrics`. The emergency stop and the cost and time limits also apply before the comparison

#### Drafting proposals (okloom perf propose)

When `perf.profile` names profiler commands, `okloom perf propose --run` runs the profiler on the latest base branch, has a read-only claude (Read, Grep and Glob only; cost limit $5) draft improvement proposals, and opens them as Issues labeled `okloom:perf` and the config's `issueLabels`. `okloom run` picks these Issues up like any other `okloom:perf` Issue and decides with the comparison above whether to adopt the change.

```json
{
  "perf": {
    "profile": {
      "commands": ["node --cpu-prof --cpu-prof-dir=profile-out e2e/notes.perf.ts"],
      "outputs": ["profile-out"]
    }
  }
}
```

```sh
okloom perf propose                  # show the config and what --run would do (writes nothing)
okloom perf propose --run --max 3    # run the profiler and open Issues for the checked proposals
```

- `commands` run in the project directory of a temporary worktree of the base commit, after the config's `setup`. Standard output and error are always collected. Have the profiler write files into the `outputs` directories (relative to the project). Relative paths, not environment variables, keep the config the same on all three OSes
- For Node.js, use `node --cpu-prof --cpu-prof-dir=profile-out <script>`. A `.cpuprofile` is large, so Okloom summarizes it into a table of the top 30 functions by self time
- For Python, use `python -m cProfile -s tottime <script>`. The table goes to standard output, so it works without `outputs` (the binary format written by `-o` is not collected)
- Before the collected output and logs reach claude, secret values and personal information are redacted and local absolute paths are turned into paths relative to the project. At most 64 MiB is collected in total
- Only proposals whose files exist in the base commit and whose evidence (function names and the like) appears verbatim in the profiler output become Issues. Proposals whose title or body still contains a secret or a local path, proposals that match an open Issue, and proposals beyond `--max` (default 3, up to 10) are not opened. The completion criteria of the Issue come from the config's `target`, `guards` and `runs`
- Records are kept under `okloom/perf/<run ID>/` in the git common directory (collected output, logs, the claude record, and the proposals with the reasons some were not opened). Trial mode (`--local`) is not supported yet

### 3.8 Deploying to staging

With `staging` in `.okloom/config.json`, Okloom deploys a change that passed the verification gate and the evaluator (and the performance comparison) to a temporary environment made for the run, once, before it opens the PR. It checks that the app starts there and cleans up whether or not it passed. This catches differences that local emulators hardly reproduce: permissions, networking and resource settings. Without it nothing changes.

```json
{
  "staging": {
    "credentials": {
      "AWS_ACCESS_KEY_ID": "OKLOOM_STAGING_AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY": "OKLOOM_STAGING_AWS_SECRET_ACCESS_KEY",
      "AWS_REGION": "OKLOOM_STAGING_AWS_REGION"
    },
    "identity": {
      "command": "aws sts get-caller-identity --query Account --output text",
      "expect": ["123456789012"]
    },
    "deploy": ["node scripts/staging-deploy.mjs"],
    "verify": ["node scripts/staging-verify.mjs"],
    "cleanup": ["node scripts/staging-cleanup.mjs"],
    "timeoutMinutes": 30,
    "cleanupTimeoutMinutes": 30
  }
}
```

| Key | Meaning | Default |
|---|---|---|
| `credentials` | Environment variable names given to the stage's commands → the aliases set in the runner's environment. Aliases must start with `OKLOOM_STAGING_` (`OKLOOM_STAGING_NAME` and `OKLOOM_STAGING_EVIDENCE` are reserved) | (required) |
| `identity` | The identity check. Okloom deploys only when the standard output of `command` (trimmed) equals one of `expect` exactly | (required) |
| `deploy` | Deploy commands, run in order | (required) |
| `verify` | Commands that check the app started. They write evidence to the directory in the environment variable `OKLOOM_STAGING_EVIDENCE` (HAR files are counted by requests and status codes) | (required) |
| `cleanup` | Commands that remove the temporary environment. Once a deploy command ran, they always run, even after a failure. If one fails, the rest still run | (required) |
| `timeoutMinutes` | Time limit (minutes) for deploy and verify. The Issue's remaining time wins if shorter | 30 |
| `cleanupTimeoutMinutes` | Time limit (minutes) for cleanup, counted apart from the Issue's limit | 30 |

Okloom gives the stage's commands the temporary environment's name in `OKLOOM_STAGING_NAME` (`okloom-<run ID>-<attempt>`). Use it for the stack or service name, so each run creates and removes its own environment. Overwriting a shared staging environment is not supported. The commands run through the shell in the project directory of the candidate commit's worktree. To keep one config for all three OSes, make them scripts that read the environment variables (`scripts/staging-*.mjs` in the example).

The guards against touching production stay on.

- Put the staging credentials in the runner's environment under aliases starting with `OKLOOM_STAGING_`. Okloom always removes the aliases from the environments of the worker, the evaluator, the verification gate, hooks and performance measurement, and gives them only to this stage's commands, renamed to the names in `credentials`. The stage's environment is sealed like the others, so real cloud credentials in the runner's environment (`AWS_ACCESS_KEY_ID` and so on) are not passed
- Use credentials that only have access to staging (a separate account, or a role limited to its resources). `identity` checks every time that the credentials are the staging ones. If not, Okloom does not deploy and hands the Issue to a person
- The stage's commands are deploys by nature, so the built-in command rules do not apply to them; only `production.deny` in the config does (for example, list the production config name in `production.deny`). Setup, check, E2E, the performance tests and the worker's hook still stop commands that touch production
- Okloom cannot read the cloud bill. Besides the temporary environment and cleanup, set a budget alert on the staging account on the cloud side

An example that runs on real AWS is in the sample `examples/cloud-py`: its `.okloom/config.json` and `staging/staging_aws.py` (#315). The identity check compares the account ID; the expected ID is written only in the config of a private repository (the sample's config has a placeholder). Copy the expected ID from the 12 digits in the ARN shown on the IAM page of the deploying user (the account of the deploy key). Do not confuse it with the number in the top right of the console: that belongs to the account you are signed in to, which can differ from the account of the key. The Region is not in the config either; it comes from an alias environment variable. The deploy uses boto3 to create a CloudFormation stack without the AWS CLI or the SAM CLI; the cleanup removes the stack, the code bucket and the Lambda log groups, then counts what is left. The policy for the deploying IAM user is `staging/iam-policy.json`; it does not fit the inline policy limit (2,048 characters without whitespace), so create it as a managed policy and attach it. That user can only create roles that carry the permissions boundary (`staging/boundary-policy.json`), so neither a worker writing a powerful role into `template.yaml` nor a leaked key can become an administrator of the staging account. See "ステージング" in the sample's README for details.

What happens on failure is below. Records are kept in `staging` of the run record and in `staging` of each attempt (logs of each command in `staging-<attempt>/`, with credential values and secret patterns redacted).

| What failed | What happens |
|---|---|
| The identity check (missing alias, mismatched value, failed command) or `production.deny` | No deploy; handed to a person (the worker cannot fix it) |
| Deploy or verify | Cleaned up, then the redacted tail of the output goes back to the worker for another try (outcome `staging_failed`, counted toward `maxFailures`) |
| Cleanup (verify passed) | The PR is opened and handed to a person with `okloom:needs-review` (approval rule `staging_cleanup_failed`). The PR body names the leftover environment and the failed commands. Once the cause is fixed, `okloom clean --staging` retries the cleanup (4.4) |
| Cleanup (deploy or verify also failed) | Handed to a person without another try |
| The Issue's cost or time limit | Before the stage, it does not run. If the time limit is reached during the stage, Okloom stops it, cleans up and hands the Issue to a person |

The "ステージング" section of the PR body shows only the result and counts (passed commands, cleanup, evidence files and HAR request counts), never URLs or log contents. The emergency stop also applies before the deploy (checkpoint `staging`). Scoring (`okloom eval`, `okloom compare`) and security fixes (`okloom security --fix`) never run this stage.

### 3.9 Using it as a team

Each team member can run `okloom run` on their own machine (their own clone). No settings are needed. Running a single runner works as before.

```sh
okloom run --assignee @me     # only the Issues assigned to you (the person logged in to gh or glab)
okloom run --assignee alice   # by login name
```

With `--assignee`, Issues with no assignee and Issues assigned only to other people are not picked up. An Issue with several assignees is picked up if you are one of them. It cannot be used in trial mode (`--local`).

However many people run it on the same repository at the same time, two markers keep them from colliding. Both are git refs on origin that are not branches, so they start no CI and do not show up in the branch list.

| Marker | Purpose |
|---|---|
| `refs/okloom/claims/issue-<number>` | Picking up an Issue. Okloom creates it only if it does not exist yet, and only the run that created it picks the Issue up. If another run holds it, Okloom prints `Issue #<number> はほかの実行が取り込んでいるので、取り込みません（実行 ID …）` and moves on to the next Issue. It is removed when the run ends |
| `refs/okloom/merge-lock` | The auto-merge order. Only the run that holds it merges; the others wait until it is gone. A PR merged later takes in the earlier merge and reruns ① and ② before merging |

The `okloom:in-progress` label is still added for people to see. In trial mode the pick-up marker is a file under `okloom/locks/` in the git common directory. A marker holds only the run ID, the time it was taken and who started the run, never the host name or other local details (anyone can read it in a public repository).

If the repository's permissions or rulesets refuse to create `refs/okloom/`, Okloom stops with the reason. Allow pushes with write access to create refs under `refs/okloom/`.

If one Issue cannot be picked up (for example, the connection failed), Okloom puts that Issue's labels and marker back and moves on to the other Issues. The exit code is then 1. The one exception is when the repository permissions or a ruleset refuse to create the marker: the other Issues would fail the same way, so Okloom does not pick up the rest and prints the reason. If it ends without being able to fix a label or a marker, it prints what is left and how to fix it (usually a command), so follow what it shows.

Okloom cannot tell whether a run on another machine is still alive, so it never removes a stopped run's marker by itself. Check the holder in the waiting message or the `okloom clean` output, and remove the marker once that run has stopped (4.3, 4.4).

Run records (5.2) and the audit log (5.4) stay in each machine's clone as before. The cost and time limits (3.5) are per Issue, and one Issue runs on only one machine, so nothing is counted twice. To tell whose run it is, `launchedBy` in `run.json` and the start of each run in the audit log record who started it (the login of the person logged in to gh or glab, and the host name of the machine). The host name stays in the local records only and is never written to public places such as PR bodies, comments or the markers on origin. `okloom metrics --launched-by <login>` and `okloom audit show --launched-by <login>` narrow to the runs that person started. The team page from `okloom dashboard` shows the runs in your clone per person who started them (5.5). Summaries of the runs of several machines can be gathered in a private repository of the team (5.6). There is no page yet that combines them (#349). If two machines worked on the same Issue one after the other, adding up each member's numbers gives more than the real count.

### 3.10 PoC (compare a prototype per option, then choose)

When there are several ways to do something and you cannot decide, `okloom poc` builds a working prototype per option so you can compare the evidence before choosing. It works the same for new and existing apps.

1. Write an Issue with the "PoC（案ごとの試作）" Issue template. The headings are 「ゴール」 (goal), 「理由」 (reason), 「案」 (options: 2 to 4, each as a `### A：name` heading), 「比べる観点と指標」 (what to compare and the metrics) and 「捨てる日」 (discard date, YYYY-MM-DD), plus the optional 「スモークテスト」 (smoke test) and 「参考」 (references). Write each metric on one line as `name` (letters and digits) with 「大きいほうがよい」 (higher is better) or 「小さいほうがよい」 (lower is better). Add the label `okloom:poc`
2. Run `okloom poc`. It builds each prototype on its own branch (`okloom/poc-<number>-<option>-<run ID>`), checks it with the smoke test and the evaluator, and comments a comparison table (metrics, cost, time, branch) with links to the screenshots on the Issue. Prototypes are never merged into main
3. After the comparison comment, comment in the following form. Write 「なし」 (none) to choose no option

```
## 選んだ案
A

## 理由
(why you chose it)
```

4. Run `okloom poc` again. It opens a PR that adds an ADR (`docs/adr/<number>-poc.md`; change the directory with `poc.adrDir` in the config) with the chosen option, the reason and the comparison table, and cleans up the prototypes that were not chosen. The PR is never auto-merged. Its body has a draft of the Issue for the production implementation; file that Issue from it

```sh
okloom poc                # advance every open PoC Issue
okloom poc --issue 12     # advance only this Issue
```

A PoC relaxes verification to the E2E smoke test only; type checks, lint and unit tests are not run. The smoke test is the command written under 「スモークテスト」 in the Issue (run the same way for every option; the worker cannot change it), then the E2E in the config, and only if neither exists, the `poc/smoke.json` the worker writes in the prototype. In that last case the evaluator judges whether the smoke test really checks what is being compared. The smoke test writes screenshots to `poc/evidence/` and the metric values to `poc/evidence/metrics.json`. If no option could be built, there is nothing to compare, so Okloom comments the reason for each option and hands the Issue to a person with `okloom:needs-human`. Fix the Issue or the environment and remove the label; the next `okloom poc` builds the prototypes again.

The evidence in `poc/evidence/` is committed to the prototype branch and pushed. Each file is checked first: files in which a secret value or a local absolute path is found, and files whose contents cannot be checked, such as zip files, are left out. The contents of the evidence are never rewritten. The prototype and the other evidence are pushed as usual, and the comparison comment lists, per option, the files left out and the reasons. If no evidence of an option could be included, the table and the section of that option say so; check the run records before you choose it. The original files stay in the run records on the machine that ran the prototype, and the terminal shows where. If the worker committed evidence itself and any of it must be left out, that prototype is not pushed. The comment lists up to 20 names per option; the full list is in `withheld-evidence.json` in the run records.

Okloom only finds well-known token formats, the secret values in the environment variables Okloom runs with, and paths to places that really exist on the machine (the repository, the worktrees and the home directory). It does not find the following, so in a public repository make sure the smoke test does not write them into the evidence.

- Tokens and passwords without a known format in HAR headers (`Authorization`, `Cookie`) and bodies
- Test passwords, and secret values that are not in the environment variables
- Paths on other machines or of other users
- Text shown in images, and data embedded in a file in encoded or compressed form
- Machine names in test reports

On the other hand, a password written in a URL, such as `postgres://<name>:<password>@localhost/…`, is found even when it is only for tests, and that file is left out.

After the discard date, the next `okloom poc` deletes the prototype branches and worktrees. Prototypes you checked out yourself, and branches that gained commits after Okloom made them, are kept, and their names are reported on the Issue and in the terminal. The chosen prototype is also kept only until the discard date. The production implementation is rebuilt rather than merging the prototype. Production credentials are never given to prototypes. Not available in trial mode (`--local`).

### 3.11 Technology selection (proposing technology options for a new app)

To decide the technology of a new app, give `okloom tech` the premises. It proposes 2 to 3 technology options, hands them to a PoC (3.10), and opens a PR that writes the stack chosen in the PoC to `.okloom/stack.json`. A person chooses the technology.

1. Write an Issue with the "技術選定（新規アプリ）" Issue template. The required headings are 「ゴール」 (goal), 「理由」 (reason), 「要件」 (requirements), 「非機能要件」 (non-functional requirements), 「予算」 (budget) and 「チームのスキル」 (team skills), plus the optional 「制約」 (constraints) and 「参考」 (references). Write 「不明」 (unknown) in a field you do not know. Add the label `okloom:tech` (the template adds it). See "Adding the request template" below for how to add the template
2. Run `okloom tech`. If required fields are missing, it asks only for those in a comment, adds `okloom:waiting-info` and waits. A person with write access answers under the headings in the question comment, or adds them to the body, and runs `okloom tech` again. If the answers are still incomplete after 14 days or after 3 questions, the Issue goes to a person
3. Once the premises are complete, claude with only web reading (WebSearch and WebFetch) proposes the options. For each option it looks up the latest stable version, the end of support and the known vulnerabilities of the language, runtime, package manager, frameworks, main dependencies, databases and tools on the official pages, with the source URL and the date retrieved. A value without a source becomes 「不明」 (unknown). Options that match the organization's recommended stacks (7.4) and options that can use a stack pack bundled with Okloom come first. Okloom comments the table of options with the reasons, fits, misfits and risks of each on the Issue, and files a PoC Issue (label `okloom:poc`, discard date 30 days later) that builds a prototype per option. The request Issue gets `okloom:tech-proposed`
4. Build and compare the prototypes with `okloom poc`, and choose an option on the PoC Issue (3.10). Before the PoC starts, you may edit the options or the discard date of the PoC Issue
5. Run `okloom tech` again. It opens a PR that writes the chosen option to `.okloom/stack.json` (as values written by a person, confirmed) and hands it to a person (never auto-merged). The body lists the recommended settings and notes of the matching bundled stack packs and a draft of the Issue for the skeleton of the new app. The request Issue gets `okloom:tech-decided`. After merging the PR, `okloom init --packs` shows how to add the recommended settings

```sh
okloom tech                # advance every open technology selection Issue
okloom tech --issue 5      # advance only this Issue
```

#### Adding the request template

`okloom init` does not add the request template. Copy `.github/ISSUE_TEMPLATE/tech.yml` from the Okloom repository to the same place in your repository.

1. Clone the Okloom repository (or open `tech.yml` on GitHub and save it from Raw), and copy the file into your repository

   ```sh
   mkdir -p .github/ISSUE_TEMPLATE
   cp <Okloom clone>/.github/ISSUE_TEMPLATE/tech.yml .github/ISSUE_TEMPLATE/tech.yml
   ```

2. Commit the copied file and merge it into the default branch. GitHub shows only the Issue templates on the default branch on the "New issue" page
3. If the label `okloom:tech` does not exist in the repository yet, create it first. GitHub does not add a label that does not exist in the repository from a template (`okloom tech` creates the labels when there is at least one technology selection Issue)

   ```sh
   gh label create okloom:tech
   ```

The template headings are fixed for each Okloom version. When you upgrade Okloom, copy it again the same way. GitLab cannot use this kind of template, so write the same headings (such as `## ゴール`) in the Issue body and add the label `okloom:tech`.

Options may use any language. If you choose a language Okloom does not detect (currently anything other than Node.js and Python), `.okloom/stack.json` gets `other` as its `ecosystem`. `okloom init --scaffold --run` (2.8) still builds the skeleton, but with no stack pack for the language, it hands the parts the worker looked up to a person as 「未確認」 (unverified). When 「なし」 (none) is chosen in the PoC, or the PoC passes its discard date without a choice, the Issue also goes to a person. The Issue body and the text of web pages are given to claude as data, and it does not follow instructions in them. Not available in trial mode (`--local`).

### 3.12 Hard rules for test quality

After the type checks, lint, tests and E2E of the verification gate pass, and before the evaluator, Okloom measures the quality of the worker's diff with fixed yardsticks (function complexity, the number of tests, mutation testing, parameterization and test links).

- **Complexity**: for each changed function, Okloom measures the cyclomatic complexity (number of branches) with lizard on the base commit and the worker's commit and compares them. It counts as "over the threshold" when an existing function grows by more than 5, or a new or grown function exceeds 15. lizard runs through `uvx` at the version in the bundled stack pack, so uv is required. If the worker adds a comment that excludes code from the check (such as `#lizard forgives`), the result counts as unverified
- **Number of tests**: in the changed files under the test locations (`tests` and `e2e.tests` in the settings), Okloom counts the tests added and removed and records them (they do not decide pass or fail). How to recognize tests comes from the stack packs, currently Node (`test(`, `it(`) and Python (`def test_`). Test files in a language without a pattern are not counted and are marked "could not be checked"
- **Mutation testing**: Okloom puts small mutations (such as `>` to `>=`) into the lines the worker added and runs the tests. It shows the mutations the tests did not catch (survivors) and, among the tests the worker added or changed, the tests that run through mutations but catch none (candidates to remove or merge). It only shows them; even in enforce the worker is not asked to fix them. The tools come from the bundled stack packs, currently StrykerJS for Node and TypeScript (installed with `npm ci` into a temporary place for each launch, never added to your project's dependencies) and mutmut for Python (run with `uv run --with`). For Node and TypeScript, Okloom looks at the dependencies in `package.json` and runs the tests with Vitest (2.0.0 or later) or `node:test`. With a test tool it does not support, such as Jest, it does not start the tool and shows the reason. StrykerJS works on a copy of the project, so Okloom keeps files git does not track (such as build output) out of the copy. If the initial test run does not pass without them, it copies everything except the evidence and tries once more. In a monorepo, if the Vitest config reads files outside the package, those files are not in the copy, so the result is "could not be checked". The copy is made directly under the worktree and deleted afterwards. If there is not enough free space, Okloom says so instead of running. mutmut does not report which tests caught each mutation, so for Python only survivors are counted and tests that find nothing are marked "could not be checked". The tools run in the worker's worktree, and if a tool rewrites the worktree, Okloom restores it to HEAD. If mutmut needs to copy data files and the like, write `also_copy` under `[tool.mutmut]` in `pyproject.toml` (Okloom does not guess it). To turn it off, set `testQuality.mutation` to false in the settings. StrykerJS is fetched from the registry in your own `~/.npmrc` or in the environment variable `npm_config_registry`. The project's `.npmrc` is not used, so if only an internal registry is reachable, write it in one of these
- **Parameterization**: in the test files the worker added or changed, when 3 or more tests (`testQuality.minSameShapeTests` in the settings) in the same file have the same shape and differ only in constants (strings and numbers), Okloom shows them as candidates to merge. Tests that are the same down to the constants, apart from the name, are shown as duplicates from 2. Okloom cuts out each test body by indentation and compares them, which is an approximation, so it only shows candidates; even in enforce the worker is not asked to fix them. How to recognize them (how comments and constants are written, and how to merge) comes from the stack packs, currently Node and TypeScript, and Python. Test files in a language without it are marked "could not be checked". To turn it off, set `testQuality.parameterize` to false in the settings
- **Test links**: Okloom lists the tests the worker added or changed (up to 100), and the evaluator judges, for each test, which of this Issue's completion criteria, the repository's rules or the fixed bugs it checks. The evaluator gets only each test's location and declaration line, and reads the body itself. In enforce, if even one test links to nothing, the evaluator's verdict fails and the worker is asked to fix it, with the test's location and the evaluator's reason. In observe it is only recorded. The judgments go into the "テストの紐づけ" (test links) table in the evaluator section of the PR body. Tests are recognized the same way as for parameterization, and test files in a language without it are marked "could not be checked". To turn it off, set `testQuality.links` to false in the settings

The result goes into the "テストの品質（硬いルール）" (test quality, hard rules) section of the PR body and `test-quality-<attempt>/test-quality.json` in the run record, and is also passed to the evaluator. Choose how it runs with `modes.testQuality` in the settings.

| Mode | Over the threshold | Could not be checked (no uv, the tool failed, timed out, no test pattern) |
|---|---|---|
| `observe` (default) | Recorded without stopping | Recorded |
| `enforce` | The worker fixes it before the evaluator runs (counts as a retry; mutation testing and parameterization results are only shown; tests that link to nothing fail the evaluator's verdict and the worker fixes them) | Even if it passes, it is not auto-merged and goes to a person with `okloom:needs-review` (approval rule `test_quality_unverified`) |
| `off` | Not measured | Not measured |

You can change the thresholds and the tool with `testQuality` in the settings. When merged with organization packs, the stricter threshold wins.

```json
{
  "modes": { "testQuality": "enforce" },
  "testQuality": {
    "maxCcnIncrease": 5,
    "maxFunctionCcn": 15,
    "timeoutMs": 600000,
    "complexityCommand": null,
    "mutation": true,
    "parameterize": true,
    "minSameShapeTests": 3,
    "links": true
  }
}
```

`timeoutMs` is the limit for complexity and mutation testing together; mutation testing runs in the time left after complexity. If you set `complexityCommand` to a tool that prints the same `--csv` format as lizard, Okloom uses it instead of the stack pack's tool. We recommend watching the records in observe and switching to enforce once you see few false positives.

### 3.13 The worker's sandbox

When you turn it on in the settings, Okloom wraps the worker's and the evaluator's claude (not only Bash, but also file reads and writes and hooks) and the commands of setup, the verification gate's check and E2E (including the reruns before and after auto-merge), the check on the base commit, the performance comparison, the test quality tools, re-recording the current behavior and the formatting after it, and the scoring of `okloom eval` (also when `okloom compare` and `okloom prune` score) with Anthropic's sandbox-runtime (srt). They cannot write outside fixed places such as the worktree, and cannot connect anywhere except the allowed hosts.

- **Installing it**: srt is not installed with okloom. To use the sandbox, install it where okloom is installed with `npm install @anthropic-ai/sandbox-runtime@0.0.83` (for a global okloom, `npm install -g @anthropic-ai/sandbox-runtime@0.0.83`; with npx, `npx --package=okloom --package=@anthropic-ai/sandbox-runtime@0.0.83 okloom run`). Without it, even observe and enforce print how to install it to the terminal and the run record and run with the current protections only. Installing it also installs zod 3, and `npm audit` reports 3 high findings for a zod vulnerability (GHSA-mrhx-c7xc-m3w5: validating an oversized array can exhaust memory), because the zod 3 that srt 0.0.83 uses has no fixed version. Inside srt, only the srt CLI reading its settings file and the proxy-only mode validate with zod; the part Okloom uses validates nothing with zod, so no input reaches the vulnerable validation the way Okloom uses it
- **Where it works**: macOS works with nothing extra. On Linux, install bubblewrap, socat and ripgrep (on Ubuntu, `sudo apt-get install bubblewrap socat ripgrep`). On Ubuntu 24.04 and later, AppArmor stops the user namespaces that bubblewrap and srt need, and the reason shows up as why it does not work. To use the sandbox there, an administrator lifts the restriction: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`, and on releases that load the `/etc/apparmor.d/bwrap-userns-restrict` profile (Ubuntu 26.04 does), `sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict` (both last until reboot; this lets every user create user namespaces, so decide it for the machine). Okloom does not change these settings. It does not work on native Windows. If you run `okloom` inside WSL2, it works as on Linux
- **When it does not work**: even with enforce, Okloom does not stop. It prints the reason to the terminal and the run record and runs with the current protections only (hooks, the verification gate and an environment without credentials). If the sandbox worked for other Issues in the same `okloom run` but could not be used for one Issue, then with enforce Okloom runs none of that Issue's commands and puts the Issue back as it was before pickup. If this is only known after the Issue has run, its PR is not auto-merged even if it passes and goes to a person (approval rule `sandbox_unverified`)
- **When the version differs**: 0.0.83 is the only srt version Okloom has verified. If another version is installed, or the version cannot be read, Okloom shows the installed version, the verified version and the command to reinstall it in the terminal, the run record (`sandbox.srt` in `run.json`) and the PR, and keeps using the sandbox. With enforce, the PR is not auto-merged even if it passes and goes to a person with `okloom:needs-review` (approval rule `sandbox_unverified`; also when the different version broke and could not be used). With observe, it only tells you
- **Allowed hosts**: the Anthropic API for the worker and the evaluator. For the worker and setup, the registries of the bundled stack packs (npm, PyPI) and the places the lock files (`package-lock.json`, `uv.lock`) fetch dependencies from. For the test quality tools (complexity, mutation), the registry each tool is fetched from (mutation also gets the same hosts as setup). For every stage, `sandbox.allow` in the settings. The check, the E2E and the performance comparison cannot connect anywhere unless you list hosts in `sandbox.allow` (a server and a browser started in the same command can talk to each other)
  - **Private registries**: hosts that the lock file fetches from are allowed without any setting. Add the others to `sandbox.allow`: a registry written only as `registry` in npm's `.npmrc`, and hosts that a registry redirects to. The name to add is the host shown as not allowed in the reason setup failed. You can also find it in the `registry=` URL in `.npmrc`
  - **Git dependencies on GitHub and similar hosts**: places where anyone can put content, such as `github.com`, are allowed only for the setup that runs before the worker starts. Later stages use the cache filled by that setup. The worker therefore cannot add dependencies fetched from there or change their versions. When you need that, a person puts the dependency change into the base branch first. Adding the host to `sandbox.allow` also works, but then the worker can send content out
  - **Places that are not allowed**: only names that point to a single host are allowed. Localhost, IP addresses and one-word host names are not allowed even when the lock file has them. If a lock file cannot be read, only the official registries are allowed and the run goes on. Both are shown in the terminal, in `sandbox.lock` of `run.json`, and in the PR
  - **Electron**: its download does not use the proxy, and inside the sandbox on Linux it cannot reach the display. With enforce and no settings, setup or the E2E fails, so write the stages that download it and run the E2E in `sandbox.outside` (`setup`, `e2e`). Those runs go to a person
- **Writable places**: the command's working directory, the worktree, `objects` in git's common directory (except the packed files in `objects/pack` and `objects/info`), `refs/heads/okloom` and `logs/refs/heads/okloom` for Okloom's branches (all of `reftable` in a reftable repository), the part that belongs to that worktree, the temporary directory and `sandbox.allowWrite` in the settings. For the claude stages, also that launch's conversation record (`projects/<worktree name>`) and state (`session-env/<launch ID>`) in the Claude Code directory (`~/.claude`, or `CLAUDE_CONFIG_DIR` when that environment variable is set), a temporary directory for each launch, and the record directory of that run. If the place for the conversation record or the state is not an ordinary directory (a link, for example), Okloom does not start claude and hands the Issue to a person (the comment names the place; check what is there, delete it if you do not need it, and run again). The conversation records of other runs and other projects, and Claude Code's auto memory, are not writable. Skills and plugins synced from claude.ai live outside these places, so runs inside the sandbox do not refresh them (what was synced before keeps working); start claude as usual to refresh them. The top level of `.git` is not writable, so the worker's `git stash`, `git fetch`, creating tags or other branches, `git gc` and `git pack-refs` fail (commit, merge and rebase on the current branch work). Initializing submodules (`git submodule update --init`) and changing the sparse checkout settings do not work inside either; if you need them, list `setup` in `sandbox.outside` (with or without the sandbox, a hook stops the worker's `git submodule update --init`, `git sparse-checkout` and `git lfs install`). Files larger than 512 MiB cannot be added with `git add` inside, because git writes them straight into `objects/pack`
- **Dependency caches**: dependency caches and browser downloads go to a place made for each run (`<worktree>-cache/`, next to the worktree) instead of your home directory. npm, uv and Playwright work without extra settings (for starting a browser on macOS, see "Browser E2E on macOS" below). The setup that runs before the worker fetches the dependencies once, and the worker, the verification gate and the evaluator each get their own copy, so what the worker puts in the cache never reaches verification, other runs or your own caches. Browsers you already have are used read-only. The place is removed at the end (`okloom clean` removes what a stopped run left behind)
  - **Time and traffic**: every run fetches the dependencies again. As a rough guide measured on WSL, a run took 1 to 20 seconds longer, and about 15 seconds more when the browser was not on the machine yet. It needs 50 to 550 MB of free space while running (about 800 MB when it fetches a browser)
  - **Other languages and tools**: write the names of the environment variables that decide where the tool keeps its files in `sandbox.cacheEnv` (`CARGO_HOME` for Rust; both `npm_config_store_dir` and `pnpm_config_store_dir` for pnpm, because different versions read different ones; `POETRY_CACHE_DIR` for Poetry). Write the registry hosts in `sandbox.allow` (`index.crates.io` and `static.crates.io` for Rust, `registry.npmjs.org` for pnpm, `pypi.org` and `files.pythonhosted.org` for Poetry). If something is missing, the failure reason shows the places that could not be written, such as `~/.cargo`. When you move a place that also holds settings or credentials, such as `CARGO_HOME`, your own settings are not read inside. For tools whose place cannot be set with an environment variable (such as Maven's `~/.m2`), use `sandbox.allowWrite`
  - **Using your own caches**: for example on a machine without network access, add the tool's place (`~/.cache/uv`, `~/.npm` and so on) to `sandbox.allowWrite`, and that tool keeps using it as is. The worker's code can write to the places you allow, and what it writes may be used by commands outside the sandbox and by other runs
  - **Upgrading the browser**: Playwright's Chromium comes from `storage.googleapis.com`. Anyone can put content on that host, so it is allowed only for the setup that runs before the worker. An Issue that upgrades the version fails in the setup of the verification gate, so have a person put only the version change in the base branch first
  - **Python**: install the Python version uv uses beforehand (`uv python install`). It cannot be fetched inside
- **Refreshing the login**: claude cannot save a refreshed login inside the sandbox. So with enforce, right before starting the worker and the evaluator, Okloom runs one short `claude -p` outside the sandbox each time and lets claude refresh the login when needed (also before the evaluator when `okloom eval` scores). It sends only a fixed sentence, never the Issue or the contents of the repository. It uses a small model (haiku), and the cost and time count toward the per-Issue limits (3.5) and are recorded in `loginRefreshes` in `run.json`. It does not run with off or observe, or when claude uses something other than a claude.ai login, such as an API key. If the login expires in the middle of a run, Okloom does not count it as a failed attempt and puts the Issue back. Run `okloom run` again and the login is refreshed before the start. If it still says you are not logged in, log in to claude again
- **Where to put the project**: with enforce on Linux, if the directory you run `okloom` in is inside the temporary directory or a `sandbox.allowWrite` place, Okloom cannot verify that the protection works, so the PR is not auto-merged even if it passes and goes to a person. Keep the project outside the temporary directory
- **Run outside**: list stages that use tools which cannot run inside (Docker, emulators, simulators and so on) in `sandbox.outside` in the settings, and Okloom runs them outside the sandbox (you can list `setup`, `check`, `e2e`, `perf`, `complexity` and `mutation`). The per-OS mobile E2E always runs outside the sandbox. With enforce, if any command ran outside the sandbox, the PR is not auto-merged even if it passes and goes to a person with `okloom:needs-review` (approval rule `sandbox_outside`)
- **E2E that cannot reach an outside service**: from inside the Linux sandbox, services on the localhost outside (such as a database on your machine) cannot be reached. UNIX sockets outside (such as Docker's) cannot be reached on macOS either. Connections that ignore the proxy environment variables cannot get out even if you add the host to `sandbox.allow`. When E2E fails again on the retry in the enforce verification gate and the output or the connection counts show a sign of this, Okloom also runs the E2E of the base commit, before the worker's changes, inside the same sandbox. If it fails with the same sign, Okloom hands the Issue to a person with the cause and how to fix it instead of making the worker try again (`sandbox_unsupported` in the verification gate). If the base passes or fails differently, the worker tries again with the signs and the result of the comparison. To fix it, start the service inside the command, connect in a way that uses the proxy environment variables and add the host to `sandbox.allow`, or list the stage in `sandbox.outside` (every such run then goes to a person). The time of the base E2E counts toward the time limit of the Issue, and the result is kept in `sandboxProbe` in `run.json`
- **When the cause is unknown**: the reason for a command that failed inside enforce always says that it ran inside and how to check it outside
- **Browser E2E on macOS**: Chromium (Playwright, Electron and so on) cannot start inside the macOS sandbox (srt 0.0.83). To run unattended, we recommend Linux (including WSL2), where the browser works inside the sandbox. To use enforce on macOS, add `e2e` to `sandbox.outside` in the settings. The E2E then runs outside the sandbox, so the PR is not auto-merged even if it passes and goes to a person. This keeps Okloom from auto-merging a run whose protection was off; it does not prevent harm done while the command runs outside the sandbox. If you do not add it and the E2E fails for this reason, Okloom does not ask the worker to fix it and hands the Issue to a person with how to fix it (`sandbox_unsupported` in the verification gate). The worker's own commands run inside, so the worker cannot check the browser E2E itself
- **Python's `ProcessPoolExecutor` on macOS**: `concurrent.futures.ProcessPoolExecutor` cannot be created inside the macOS sandbox (srt 0.0.83). Tools that use it do not work either; the mutation tool mutmut fails for the same reason. To run unattended, we recommend Linux (including WSL2). Inside the Linux sandbox it works when the start method is `fork` or `spawn`. `forkserver`, the default on Linux since Python 3.14, does not work there, not even with `multiprocessing.Pool`, so choose `spawn`, for example with `mp_context`. To use enforce on macOS, add the stages that use it (`setup`, `check`, `e2e` or `mutation`) to `sandbox.outside` in the settings. Those stages then run outside the sandbox, so the PR is not auto-merged even if it passes and goes to a person. If you do not add them and the setup, check or E2E of the verification gate fails for this reason, Okloom does not ask the worker to fix it and hands the Issue to a person with how to fix it (`sandbox_unsupported` in the verification gate). On macOS, `ThreadPoolExecutor` and `multiprocessing.Pool` do work inside. Okloom cannot recognize the failure when the output does not show its cause, for example with pytest's `--tb=no`
- **When the browser download is cut off**: inside the sandbox, `playwright install` can fail with `server closed connection` because of a known problem in srt. On the Mac we tested, about half of the launches failed, so on macOS run `npx playwright install` on the machine beforehand. Inside the sandbox, that browser is used without downloading it. Do the same when you upgrade Playwright
- **When certificate checks fail on macOS**: tools that leave certificate checks to macOS (such as `gh` and `terraform`, which are written in Go) can fail inside because the check cannot be reached. If the tool has a setting to read a certificate file itself (such as `SSL_CERT_FILE`), use it. Otherwise add the stage to `sandbox.outside`. uv works without extra settings
- **Not prevented**: the worker's commands can read claude's login (`~/.claude/.credentials.json` and the environment of the claude process). The same is true without the sandbox, so the sandbox does not make it worse. On macOS, commands inside can connect to other services running on this machine's localhost (a development database, for example), and ports they listen on can be reached from outside (not on Linux). The staging stage (it builds and deploys the worker's code in an environment with the staging credentials) runs outside the sandbox. `okloom init --scaffold` and the first recording by `okloom init --baseline --run` are not wrapped either. Connections that do not use the proxy are stopped but cannot always be told apart (on macOS, and connections to the outside localhost on Linux), so a re-recording can keep the behavior of that failure. If your CI runs `okloom baseline` outside the sandbox, it fails on the mismatch and you notice, so keep it in the CI check. For JVM applications, an environment variable that srt adds may put one more line on standard error and change the record (not verified)
- **Test quality tools**: the `uvx` and npm caches in the home directory are not writable inside, so each launch fetches the tool into an empty place of its own and deletes it afterwards. This costs time and traffic (as a guide, measured on a Windows machine: Stryker, the TypeScript mutation tool, takes about 9 seconds and 121 MB per launch; lizard for complexity and mutmut for Python take 1 to 2 seconds). Without network access the tools cannot be fetched, so the result is recorded as not verified, and goes to a person if `modes.testQuality` is enforce
- **Performance comparison**: both the old and the new version are measured inside, and the time to set up the wrapping is not counted. Numbers measured inside can differ from numbers measured outside, so the performance section of the PR and `perf.sandbox` in `run.json` say that they were measured inside
- **Re-recording the current behavior**: the recorder itself runs inside, with the same permissions as the check. If a connection that is not allowed is stopped meanwhile, the PR is not auto-merged even if it passes and goes to a person with `okloom:needs-review`. On Linux, connections that do not use the proxy do not get out even in observe, so a PR can go to a person in observe too. If only writes were stopped, the PR just shows the count
- **Scoring**: `okloom eval` wraps the scoring commands and the evaluator according to `modes.sandbox` and `sandbox` in the settings of the case, and records whether they ran inside or outside in the table and in `gradingSandbox` in the result JSON. Cases with something run outside the sandbox still count. `okloom compare` shows the cases where old and new differ. Even without the sandbox, the scoring commands do not receive the credentials of the investigation kit, the cloud or GitHub
- **When the check on the base commit fails**: with enforce, the base may not be broken; the command may just not work inside the sandbox. The comment that hands the Issue to a person gives the stopped hosts and the number of stopped writes. Add `sandbox.allow`, `cacheEnv`, `allowWrite` or `outside` to the settings on the base branch
- **When the settings change during a run**: before auto-merge, if `modes.sandbox` or `sandbox` on the latest base branch differs from the start of the run, Okloom does not auto-merge and hands the PR to a person

| Mode | Behavior |
|---|---|
| `off` (default) | Does not wrap |
| `observe` | Wraps but does not stop; records the hosts and writes it would have stopped (writes on Linux only) in `sandbox` in `run.json` of the run record. On Linux, however, localhost outside the sandbox (such as a local database) and connections that do not use the proxy are out of reach even in observe |
| `enforce` | Stops them. Records the stopped hosts and writes in `run.json`, and shows the hosts and counts in the "サンドボックス" (sandbox) section of the PR body |

```json
{
  "modes": { "sandbox": "enforce" },
  "sandbox": {
    "allow": ["registry.example.com"],
    "deny": [],
    "allowWrite": ["~/.cache/my-tool"],
    "cacheEnv": ["MY_TOOL_CACHE_DIR"],
    "outside": []
  }
}
```

Write `allow` and `deny` as host names, `*.example.com` or with `:port`. `deny` wins over `allow` and the stack pack registries. If you allow a host where anyone can put content, such as `github.com`, the worker can send content out, so Okloom prints a warning and keeps it in the run record. The sandbox does not relax verification, so no mode alone sends a PR to a person. Before switching to enforce, we recommend checking that it works with `okloom init --commands --run` (below), or reading the records in observe and adding the missing hosts and writable places to the settings.

You can prepare for it within `okloom init`. Okloom never installs srt.

- **Whether it is installed**: `okloom init --commands` shows whether srt is installed, whether the version matches, and how to install it. `okloom ready` shows it too (one line while `modes.sandbox` is off; it does not affect the readiness judgment)
- **Proposed hosts**: where srt works, `okloom init --commands --run` runs the first setup and one run of each passing check and E2E command in observe. It shows the hosts that are not allowed together with the command that tried to connect, and adds them to `sandbox.allow` in the proposed settings. The `sandbox` entries you already wrote (`allow`, `deny`, `allowWrite`, `cacheEnv` and `outside`) are kept. `sandbox.allow` applies to every stage including the worker, so check the hosts before adopting them
- **Not proposed**: hosts where anyone can put content (such as `github.com`), IP addresses, localhost, cloud metadata endpoints and single-word host names without a dot are only shown, with the reason
- **Pass or fail**: decided by the runs outside the sandbox (setup also runs outside when it fails inside, or when the places of the dependency caches are moved only inside). Commands that pass outside but not inside are shown. If you cannot fix them, list the stage in `sandbox.outside`
- **What it cannot see**: downloads already served from caches on the machine, connections from tools that do not use the proxy environment variables, and hosts only the worker and the evaluator use. No proposal does not mean no connections
- **Checking enforce**: next, Okloom runs the commands of the proposed settings once in enforce. It uses a freshly checked out worktree in the same place as `okloom run` (under `OKLOOM_HOME`; removed afterwards), in this order: the setup before the worker, the setup of the verification gate, check, E2E. Only for projects where everything passes does it put `modes.sandbox: "enforce"` in the proposed settings. The result of each stage, the OS and the srt version are kept in `sandboxEnforce` in `.okloom/readiness.json` and in the PR of `okloom init --project-layer`
  - If something fails, enforce is not proposed, and Okloom shows the failed commands with the causes it could find and how to fix them. If it could not find the cause, it says so. Fix it and run the command again. Entries such as `sandbox.cacheEnv` are used by the next check once you write them in `.okloom/config.json` and commit it
  - In these cases the result is "unverified" and enforce is not proposed: srt is missing or does not work on the OS, the srt version is not the verified one, there is no check or E2E command, there is a stage in `sandbox.outside` or a per-OS mobile E2E, or on Linux the directory `okloom` ran in is inside a place the sandbox can write to
  - A `modes.sandbox` you already wrote is not changed. Only the result is shown
  - A pass only means that it passed once on that machine. On another OS, `okloom run` prints a warning and continues without changing the mode. If everything passed but writes to your home directory were stopped, the places are shown. If it only passed because of caches on the machine, it will fail when the dependencies change, so add the place to `sandbox.cacheEnv`

### 3.14 Removing instructions that no longer help

Some rules, skills and instructions stop being needed as models improve. `okloom prune` scores versions with one instruction removed at a time on the eval set (`.okloom/evals/`), compares them with the version with nothing removed, and proposes a PR that removes only the instructions whose removal neither lowers the score nor causes a regression. A person decides when to run it (for example after changing the eval set or after the model changes).

It covers Markdown instructions: the project's `CLAUDE.md` (at the repository root and in the project) and `.claude/skills/<name>/`, and in Okloom's own repository, `plugin/agents/` and `plugin/skills/<name>/`. The units are files (a skill is a directory), `##` sections and top-level list items. Table rows, paragraphs, deeper list items, prompts in code and organization pack skills are not covered.

First run it without `--run` to see the candidates and their IDs. It does not start claude and writes nothing. Once you pick candidates, it also shows the number of scoring runs and a cost estimate (from past `okloom eval` records; without records it says why it cannot estimate).

```sh
okloom prune
okloom prune --candidate <ID> --candidate <ID>
okloom prune --candidate <ID> --candidate <ID> --run
```

With `--run`, it scores the baseline version and the versions with each candidate removed, rotating the order each round. Using the same comparison as `okloom compare`, only candidates with no regression in any case, no drop in the overall score, no aborted runs and at least 3 runs per case become "削ってよい" (removable). If two or more remain, it also compares the version with all of them removed. If any candidate is removable, it pushes a commit that removes them to origin and opens a PR with `okloom:needs-review` (it does not auto-merge). The PR body shows the verdict for each candidate and the size of drop these runs can detect. Few runs cannot detect small drops, so if that is not enough, increase the runs or add cases.

You can set the candidates, runs and limits under `prune` in the settings. If the cost limit is about to be exceeded, it does not run the remaining scoring, and unfinished candidates become "未判定" (undecided) and are left out of the PR.

```json
{
  "prune": {
    "repeat": 3,
    "maxCostUsd": 50,
    "maxCandidates": 5,
    "candidates": []
  }
}
```

`repeat` is 3 or more (default 3), `maxCostUsd` is the cost limit for one `okloom prune --run` (default $50), `maxCandidates` is the most candidates compared in one run (default 5), and `candidates` are the candidate IDs compared when you do not pass `--candidate`. Results are kept in `prune.md` and `prune.json` under `okloom/prunes/<ID>/` in git's common directory.

### 3.15 Deploy and publish tools

Commands that change state outside your machine are stopped by the worker's hook and the verification gate, and `okloom init --commands` never suggests them. The message says which command matched and what you can use instead.

| Kind | Examples that are stopped | Examples that are allowed |
|---|---|---|
| Deploying to a cluster | `kubectl apply`, `helm upgrade` | `kubectl get`, `helm template`, `helm lint`, `--dry-run` |
| Publishing images | `docker push`, `docker buildx build --push` | `docker build`, `docker compose up` |
| Publishing packages | `npm publish`, `cargo publish`, `twine upload` | `npm pack`, `cargo publish --dry-run`, `twine check` |
| Deploying to hosting services | `vercel deploy`, `netlify deploy` | `vercel dev`, `netlify build` |
| Configuration management | `ansible-playbook site.yml` | `ansible-playbook --syntax-check` |

For deploy tools, unknown subcommands are stopped too. Add tools that are not listed, or in-house commands, to `production.deny` in the config. To check against a real environment, use the staging stage (3.8).

The text of a command does not tell whether the cluster or registry it connects to is local. So `kubectl apply` to a local cluster and pushes to a `localhost` registry are stopped as well. To run E2E tests on a local cluster, write one script that makes its own `KUBECONFIG` and creates and deletes the cluster, and use it as the E2E command. It does not read your usual `KUBECONFIG`.

```sh
#!/bin/sh
# e2e/cluster.sh
set -eu
dir=$(mktemp -d)
export KUBECONFIG="$dir/config"
name="app-e2e-$$"
trap 'kind delete cluster --name "$name"; rm -rf "$dir"' EXIT
kind create cluster --name "$name" --wait 120s
kind load docker-image app:e2e --name "$name"
helm install app ./chart --set image.tag=e2e --wait
node --test e2e/
```

Keep the script where E2E tests live (`e2e.tests` in the config) or in a protected path (`protectedPaths`). A directory in `protectedPaths` or `approval.escalatePaths` covers everything inside it, with or without the trailing `/`.

#### Tokens for reading private packages

Registry tokens that can also publish, such as `NPM_TOKEN` and `CARGO_REGISTRY_TOKEN`, are not given to the worker, the evaluator or the verification commands. When you need one to install private dependencies, create a read-only token and put it in the environment that runs `okloom`, under the name prefixed with `OKLOOM_READ_`. Okloom copies only that value to the original name.

```sh
export OKLOOM_READ_NPM_TOKEN="$MY_READ_ONLY_TOKEN"
okloom run
```

- Always use a read-only token. Okloom cannot check what a token is allowed to do. If you put a token that can publish here, the worker's commands can publish packages and this protection does not work
- The names that work are `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `NPM_CONFIG_TOKEN`, `npm_config_//<registry>`, `YARN_NPM_AUTH_TOKEN`, `YARN_NPM_AUTH_IDENT`, `CARGO_REGISTRY_TOKEN`, `CARGO_REGISTRIES_<name>_TOKEN`, `POETRY_HTTP_BASIC_<name>_…`, `HEX_API_KEY` and `CI_JOB_TOKEN` (GitLab CI). It does not work for `GITHUB_TOKEN`, hosting tokens and so on
- The names used are shown when `okloom run` starts and kept in `readTokens` in `run.json`. The values are not kept, and are masked in command output and claude's responses
- If setup fails and you have not set the alias, Okloom shows the names it withheld and how to set them
- Settings used only for reading (`UV_INDEX_…`, `BUNDLE_…`, `COMPOSER_AUTH`, `NuGetPackageSourceCredentials_…`) are passed as they are. Use read-only tokens for these too
- `docker login` and logins saved in `~/.npmrc`, `~/.cargo`, `~/.m2`, `~/.nuget`, `~/.pypirc`, `~/.gem` and `~/.netrc` cannot be removed. Do not keep logins that can publish on the account that runs Okloom

#### Keys for tests that call an LLM API

LLM API keys such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and `GEMINI_API_KEY` are given only to claude, and only the ones it needs to start. They are not given to your project's commands (setup, check, E2E, performance tests, staging, grading of the evaluation set, the check that runs when the worker finishes, and `okloom init --commands --run`). If your tests call an LLM API, create a key just for tests and put it in the environment that runs `okloom`, under the name prefixed with `OKLOOM_TEST_`. Okloom copies only that value to the original name.

```sh
export OKLOOM_TEST_OPENAI_API_KEY="$MY_LOW_LIMIT_KEY"
okloom run
```

- Use a dedicated key with a low spending limit. Commands the worker runs on its own can read it too
- Do not use a short ordinary word such as `test` as a placeholder value. Values of 4 characters or more are masked in output, so every occurrence of that word becomes `[REDACTED:…]`
- Every test run costs money. Verification runs many times for one Issue, and mutation testing (`testQuality` in the config) runs the tests once per mutant. We suggest replacing the responses in everyday tests and keeping tests that call the real API few
- The names that work are the variables Claude Code reads for authentication and the key variables of the main providers (the list and its sources are in [llm-keys.json](../../plugin/lib/llm-keys.json)). If an alias looks like a key but is not on the list, `okloom run` says at the start that it is not used. It does not work for cloud credentials or `GITHUB_TOKEN`. Names are matched without regard to case on every OS
- Names Claude Code reads for authentication, such as `ANTHROPIC_API_KEY`, stay as `OKLOOM_TEST_ANTHROPIC_API_KEY` in the worker's environment, because under the original name the worker's claude would run on that key. The verification commands get the original name
- The evaluator does not get these keys. Tests it runs again fail or are skipped without the key, so it is told to judge by the verification gate's records in that case
- Recording current behavior (`okloom init --baseline --run`) and the regression check (`okloom baseline`) do not get them either. LLM responses change every time, so record only inputs that do not call an LLM API
- The names passed are kept in `testKeys` in `run.json`, and the names that were set but not passed in `withheldKeys`. The values are not kept, and are masked in command output and claude's responses. When a command fails, the names not passed (except those used only for claude's authentication) and how to set the alias are shown only in the terminal (not in Issues or PRs)
- Endpoint URLs (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` and so on) are passed, but your project's commands get them without the user name and password in the URL

When you update:

- If your tests call an LLM API, they get only the keys you set with the alias. If your tests are written to skip when there is no key, check stays green without the alias, but those tests verify nothing. Look at the number of skipped tests
- Update the CLI and the plugin together (`claude plugin marketplace update okloom` and `claude plugin update okloom@okloom`). With an old plugin, only the check that runs when the worker finishes gets a different environment from the verification gate. With the sandbox on enforce, Okloom finds an old plugin and stops right after launch. In other modes it does not stop, and warns once in the terminal
- If a Claude Code `apiKeyHelper` script or an MCP server reads LLM keys from environment variables, inside the claude that `okloom` launches it can read only the keys claude needs for authentication. Have it read them from a key file or the OS credential store
- When claude runs on Microsoft Foundry, its keys (`ANTHROPIC_FOUNDRY_API_KEY` and so on) are given to claude only if `CLAUDE_CODE_USE_FOUNDRY` is set in the environment that runs `okloom`. If you set `CLAUDE_CODE_USE_FOUNDRY` only in `env` in `settings.json`, also set it in the environment that runs `okloom`
- If you set `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` yourself, Claude Code removes variables whose names look like keys from the worker's commands and hooks. Keys set with the alias do not arrive either, and the check that runs when the worker finishes gives different results from the verification gate. Okloom does not set this variable

#### Git credentials passed in environment variables

Git settings can also be passed in environment variables (`GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`). Okloom does not give the ones that are credentials (`http.….extraheader`, `credential.helper`, `include.path`, URLs and proxies that contain credentials, and so on) to the worker, the evaluator or the verification commands. Ordinary settings such as `safe.directory` are passed as they are. Programs that ask for a password (`GIT_ASKPASS` and so on) are not used either, and git does not ask in the terminal. Okloom's own fetch and push keep using all of them as before. Credentials written in config files such as `~/.gitconfig` are not removed, so do not keep ones with write access there.

If your dependencies include a private git repository and setup fails, use an SSH key that can only read that repository (a deploy key, for example) and write the dependency URL in the SSH form. If the dependency is also available from a package registry, the read-only token alias above works too. SSH agents and keys are not removed, so a key with write access can also be used by the worker's commands.

### 3.16 Findings after a pass

After the evaluator passes a change, Okloom asks the same evaluator once more to look for bugs in situations the tests do not cover (overlapping events, ordering, restarts, edge values and so on) and for rules that disappeared in the diff. The result appears in the PR body under 「合格の後の指摘（合否には使っていません）」 (findings after the pass, not used for the verdict).

- It is material for the reader. It is not used for the verdict, the approval decision or auto-merge. Findings can be wrong, so a person reads them and decides whether to fix them
- Up to 5 findings are listed, most serious impact first, with the number of the rest. Long sentences are cut; the longer text is in `reviewFindings` of `run.json` in the run record. If a document or comment in the same change says the behavior was chosen, its location is added
- For findings that break permissions, authentication, privileges or the protection of secrets, the PR shows only the number. Read the details in the terminal that ran Okloom, or in `reviewFindings` of `run.json` in the run record
  - The evaluator decides the kind of impact. If it picks the wrong one, details of a security weakness can appear in the PR. If a repository must not show weaknesses in public PRs, turn this off with the setting below
  - If the terminal output goes to a public CI log, the details appear in that log
- When the question could not be asked (a failure, a timeout, or not enough cost or time left), the change stays passed. The PR shows only the kind of reason; the details are kept in the terminal and the run record
- When files are rewritten while the question is asked, Okloom treats it the same as during the evaluation: it restores them and, depending on what was rewritten, hands the PR to a person

This adds cost and time. In our trials the cost was 40 to 80 percent of the first evaluation, and it took about 2 minutes. Both count toward the limits per Issue (3.5), and the question is skipped when less is left than the first evaluation used. If large Issues keep showing that it could not be asked, raise `budget`.

To turn it off, write this in `.okloom/config.json`. This setting is new in 0.4.5, so upgrade both the CLI and the plugin first (earlier versions cannot read settings that contain an item they do not know).

```json
{
  "reviewFindings": { "enabled": false }
}
```

`okloom run` and `okloom retry` ask the question. `okloom security --fix` shows only the number, both in the PR and in the terminal. `okloom eval`, `okloom compare`, `okloom poc` and `okloom init` do not ask it.

## 4. Stopping and rolling back

### 4.1 Emergency stop and resume

One action stops Okloom's unattended work (`okloom run`, `okloom retry` and auto-merge).

```sh
okloom stop --reason "<reason>"            # open a stop Issue on GitHub or GitLab (all runners stop)
okloom stop --local --reason "<reason>"    # stop only the runners on this machine
okloom stop --status                       # check whether Okloom is stopped
okloom resume                              # resume
```

- Adding the `okloom:stop` label to an open Issue on GitHub or GitLab also stops it. Only a signal from someone with write access counts
- A running run stops at its next checkpoint (before the worker, the verification gate, the evaluator, the findings after a pass, opening the PR, auto-merge and so on) and keeps its worktree and branch. After you resume, the next `okloom run` picks the stopped Issue up again
- A PR whose auto-merge was stopped is not merged automatically after resuming. A person reviews it and merges or closes it
- While stopped, the run summary rows (5.6) are not sent automatically either

The full procedure is in [emergency-stop.md](../emergency-stop.md) (Japanese).

### 4.2 Reverting a merged change

If a change Okloom merged has a problem, revert it like any PR (the "Revert" button on the GitHub PR page, or `git revert`). `okloom metrics` recognizes reverts and counts them in the revert rate, and `okloom misses` proposes rules against the misses from reverts and commits people added.

### 4.3 Retrying

```sh
okloom retry <run ID>              # redo the run record's Issue from the latest base
okloom retry <run ID> --clean      # remove the old worktree and branch first
```

If the run record is still "running" (for example after you killed the runner), add `--force`. Use it only after checking that no other `okloom run` is running. `--force` also removes the pick-up marker (3.9) the stopped run left behind before taking it again.

### 4.4 Cleaning up

```sh
okloom clean --dry-run       # show what would be removed
okloom clean                 # remove the worktrees and dependency caches of finished runs
okloom clean --branches      # also remove the local branches
okloom clean --worktree <path>  # clean up one worktree that was kept
okloom clean --staging       # retry the cleanup of staging environments
okloom clean --merge-lock    # remove the auto-merge order marker a stopped run left behind
okloom clean --claim 12      # remove the pick-up marker of Issue #12 a stopped run left behind
okloom clean --claim 12 --local  # remove the pick-up marker of trial-mode Issue 12
```

`--merge-lock` and `--claim` show the holder of the marker (3.9) before removing it, and do not clean up worktrees. Removing the marker of a run that is still alive can make merges overlap or pick up an Issue twice, so check that the holder has stopped first. Trial-mode Issues share numbers with GitHub or GitLab Issues, so their markers are removed only with `--local`. With `--dry-run` they only show the marker that would be removed. The auto-merge order within one clone (`okloom/merge.lock`) is taken over by the next run automatically once Okloom can confirm that its holder has stopped. If it cannot confirm that, it shows where the file is when the wait limit is reached.

Processes left running inside a worktree are stopped when it is cleaned up. Processes in a worktree that is kept are not stopped. Run the command from a directory outside the worktree you are cleaning up.

`--worktree <path>` cleans up one worktree that was kept for inspection (scaffolding, security incidents and so on). It only removes worktrees that are registered in this repository and were created by Okloom. It keeps a worktree that has uncommitted changes (other than the working place of a mutation test that stopped partway, `.okloom-mutation-…/`) or whose run record is still "running", so check its contents and that the run has stopped, then add `--force`. Add `--branches` to remove the local branch too. Locked worktrees and the worktrees of an evaluation that is still running are never removed.

For runs whose staging cleanup failed (3.8) and runs that stopped partway before cleaning up, `okloom clean` says the cleanup is still pending. If it cannot confirm that a run has stopped, it only shows the environment name and the reason, and does not clean it up. With `--staging` it retries only the cleanup: it creates a temporary worktree at the commit the stage deployed, runs the setup from the base commit's config, checks `production.deny`, the credential aliases and the identity just like the stage, and runs the cleanup commands with the same environment name (`OKLOOM_STAGING_NAME`). If the identity does not match, an alias is missing or the cleanup fails, it exits with 1 and prints the reason. The result is kept in `staging.cleanup.retries` of the run record, and `staging.cleanup.status` becomes `done` once it is cleaned up. Logs are written, redacted, to `staging-<attempt>/cleanup-retry-<k>/`. It does not touch PRs or Issues, so a person still decides on the `okloom:needs-review` PR. With `--dry-run` it only shows the commands it would run.

## 5. Reading the records

### 5.1 The PR body

The body of a PR Okloom opens shows what was verified (the result of ①, ② and ③ and the end-to-end evidence), the approval decision and the cost of claude. The merge commit keeps the verification record as git trailers:

- `Okloom-Run`: the run ID
- `Okloom-Verified-By`: the verification that passed (`tests`, `e2e`, `evaluator`), or `none`
- `Okloom-Modes`: the mode of each stage and hook

The "テストの時間" (test times) section compares how long the check and E2E commands from the settings took with past runs under the same conditions (project, commands, machine, number of Issues processed at the same time, sandbox), next to the number of tests added and removed.

- It looks back up to 50 runs and compares the median of the oldest 3 with the median of the newest 3. When the time grew to 1.5 times or more and by 10 seconds or more, it says "前より延びています" (longer than before). With fewer than 6 runs under the same conditions, it says "比べられない" (cannot compare)
- It is only shown. A longer time does not change the verdict, the approval decision, the labels or the auto-merge. A busy machine is enough to make the time longer, so when it persists, look for tests that verify the same thing
- When the settings have no `tests` (where the unit tests are), or Okloom cannot count tests in the language, the number of tests is shown as "未確認" (not verified)
- After the time grew for a good reason, the message stays as long as the runs from before are among the last 50

Every title, body and comment Okloom writes to Issues and PRs goes through the same processing:

- Secret values become `[REDACTED]` or `[REDACTED:<environment variable name>]`
- Files in the repository are written as relative paths. Your home directory becomes `~`, and other local places become `<手元のパス>/<file name>` ("local path")
- Mentions, words that close Issues and HTML comments in claude's responses and commit titles are only shown as text. They contain an invisible space, so retype them if you want to use them (commands inside code can be copied as they are)
- The worker's commit messages are not rewritten. If one contains a secret value, a local absolute path or a word that closes another Issue, Okloom has the worker fix it before pushing, and hands the Issue to a person if it stays. Mentions (`@name`) are not checked and stay as they are

### 5.2 Run records

The record of one run is under `okloom/runs/<run ID>/` in the git common directory.

| File | Content |
|---|---|
| `run.json` | Outcome, the result of each attempt, cost and time, the chosen strategy, the versions of the organization packs used, who started the run (`launchedBy`: the forge login and the host name; 3.9), the version of Okloom that ran (`harness`) |
| Gate records | Output of the ① and ② commands |
| Traces | Summaries of the worker's and evaluator's tool calls and results (secrets masked, no file contents) |
| Hook records | Operations the hooks stopped |

Worktrees are created under `~/.okloom` (change it with the environment variable `OKLOOM_HOME`).

On Linux and macOS, only the user who runs Okloom can read the run records and the worktrees. Do not share one clone between several OS users; give each user their own clone (3.9).

### 5.3 Metrics

```sh
okloom metrics
okloom metrics --since 2026-12-01 --json
okloom metrics --launched-by alice     # only the runs alice started (3.9)
```

Shows the number of Issues and their outcomes, cost, time and attempts per Issue, the revert rate of Okloom's PRs, the time from a PR to a decision (merge or close), and how often the findings after a pass (3.16) could and could not be asked, with the number per kind of impact. If there are dependency vulnerability Issues (3.6), it also shows their outcomes and what was updated from which version to which. If there are performance improvement Issues (3.7), it shows how many were adopted and rejected and, per Issue, the old and new medians and ranges of the target metric, the p-value, the number of runs and the reasons for a rejection. If there are staging deploys (3.8), it shows how many last stages passed and failed, how many cleanups are still pending and how many were cleaned up by `okloom clean --staging`, and per Issue the identity, cleanup, number of retries and number of attempts that failed at the stage. In the per-Issue table a GitHub PR is written `#<number>` and a GitLab MR `!<number>`. A rising revert rate or a growing share of Issues handed to people is a sign to review how you use Okloom.

"テストの時間" (test times) shows how the check and E2E times have changed for each group of runs under the same conditions, compared in the same way as in the PR body (5.1). In the JSON it is `testTimes`. Machines are told apart by number ("マシン 1", "マシン 2"), without their names. Runs with no recorded time, a failed stage or a retried E2E are left out of the comparison, and their number is shown.

Runs from trial mode are counted too. A local PR (a branch) is waiting for a decision while the branch exists, merged by a person once you take it in with `git merge`, and closed by a person once you delete it with `git branch -D`. The time of a merge or close is when Okloom first sees it. A PR whose history cannot be read is reported with the reason and counted as "PR history unreadable".

### 5.4 Audit log

What the agents read and changed (paths only), the commands they ran, what the hooks stopped, the gate and evaluator verdicts, and who merged or approved each PR are appended to `okloom/audit/audit.jsonl` in the git common directory, each line chained to the hash of the previous one.

In an attempt line, "read" and "write" count the files the worker read or wrote with the Read, Write and Edit tools. Files written with `cat >` or a script are not in them. However the worker changed them, the files changed by the attempt's commits (added, modified, deleted; paths from the repository root) are recorded under "changed files", from the git diff. `okloom audit show` prints the counts, and `--json` the list.

```sh
okloom audit show --issue <number>       # read by Issue
okloom audit show --since 2026-12-01     # read by period
okloom audit show --launched-by alice    # read the events of the runs alice started (3.9)
okloom audit verify                      # check for edited or deleted lines
okloom audit sync                        # catch up from run records and GitHub
```

Note the last hash that `okloom audit verify` prints somewhere off the machine; later, `okloom audit verify --expect <hash>` also checks that the end of the log was not removed. Secrets and personal data are masked.

### 5.5 Team page

```sh
okloom dashboard
okloom dashboard --since 2026-12-01 --out ./page
```

Writes one HTML page for the team (`team.html`) and a JSON file with the same numbers (`team.json`). The default place is `okloom/dashboard/` under the git common directory. The page is in Japanese and opens in a browser straight from the file. It loads nothing from outside, and this command sends nothing anywhere. It does not refresh by itself, so make it again before you look at it.

| Section | Content |
|---|---|
| Waiting for people now | Issues handed to people, waiting for an answer, quarantined or waiting for someone to choose an option, and PRs waiting for a person to check them. Longest wait first |
| Stuck Issues | Open Issues whose last two or more runs in a row did not work out |
| Results in the period, cost per Issue, result of each Issue | Runs started in the last 7 days by default. The cost is an estimate Claude Code computes from list prices, not a bill |
| Hints per person who started runs | What is stalled, the most common causes of failure, why runs were handed to people, and Issues that passed on the first attempt. Only the items that apply are shown |

To see how each section is counted, open "このページの読み方" (how to read this page) at the end of the page. Times on the page are rounded, such as 4 days 2 hours. The exact values are in the JSON.

**The per-person section is there to help people who are having trouble. Do not use it to evaluate people.** These numbers could be used for evaluation or monitoring, so before you use the page, tell the team that names are shown and why.

- The counts are for reference. They always appear together with that person's number of runs, as in "1 of 3 runs" (3 件中 1 件). Counts and costs change with how hard the Issues are and who takes which
- There are no rankings, scores, percentages or costs per person, and people are listed in order of login name. Anyone who can read the records can still compute them
- Failures caused by the environment are listed separately as things to fix in the environment. They are included in the number of runs
- "The person who started it" is whoever ran `okloom run` (the gh or glab login), not necessarily the author or assignee of the Issue. A shared account, such as one for scheduled runs, looks like one person. Runs whose login could not be read are shown as unknown

The page contains login names and Issue titles, and everyone you give the file to can see them. Do not commit it to a public repository or put it in a public place. It contains no host names or local paths. The JSON does not contain titles either.

If you have set a repository to gather rows in (5.6), runs of the same repository sent there by other people and machines are included too. Otherwise the page covers only the runs in this clone.

- When several people work on the same Issue, it is counted as one
- Titles are not sent, so they are read on the spot with the permissions of the person making the page. An Issue that cannot be read is shown by number only. Issues and PRs are read one by one, so many of them take time
- Runs still in progress on other machines and runs not sent yet are not included
- Rows that cannot be read, such as ones written by a newer Okloom, are left out and their number is shown on the page. If the repository itself cannot be read, the page is made from this clone only and says so
- The settings are read from the project directory. Add `--root <project directory>` when you run it from somewhere else

PRs made by commands such as `okloom rules` are not included. If GitHub or GitLab cannot be read, the page is made from what could be read and says that something may be missing.

### 5.6 Gather run summaries in a private repository of the team

Once you choose a destination, `okloom run` and `okloom retry` send one summary row per run when they finish. If you choose none, nothing is sent. Create a new private repository that holds only these records.

To use it for everyone on the project, write it in `.okloom/config.json`.

```json
{
  "dashboard": {
    "repository": "https://github.com/acme/okloom-records.git"
  }
}
```

In a public project, this also makes the name of the destination repository public. If you do not want that, or want to try it in your clone only, write it in your local git config (it takes precedence over the settings file). Nothing is sent to a destination chosen locally until a person has looked at it and approved it.

```sh
git config okloom.dashboardRepository https://github.com/acme/okloom-records.git
okloom dashboard send --dry-run --approve
okloom dashboard send --approve
```

`--dry-run` only shows the rows and the result of checking the destination. It sends nothing.

| Item | Content |
|---|---|
| Sent | Repository name, Issue and PR numbers, login of the person who started the run, start and end times, outcome, number of attempts, cost, kinds of failure causes and of the rules that handed the PR to people, whether there is a verification record, number of operations stopped by hooks, Okloom version. For scoring with `okloom eval`, only the score, number of runs, cost, version and a hash that identifies the set of cases |
| Not sent | Issue titles and bodies, reason texts, code, branch names, host names, local paths. Runs of trial mode, PoC and security incidents. Titles and contents of scoring cases |
| Checking the destination | Who can see the repository is checked before every send. Nothing is sent to public or internal repositories. Where this cannot be checked, such as outside GitHub and GitLab, a person has to confirm that it is private: write the same URL as the destination in `dashboard.confirmedPrivate`, or run `okloom dashboard send --approve --confirm-private` |
| When sending fails | The outcome of the run does not change. The reason is shown, and the next run sends everything together |
| During an emergency stop | Nothing is sent automatically. A one-line notice is shown, and the first run after resuming sends everything together. `okloom dashboard send` run by a person still works |

For a self-hosted GitHub or GitLab, write `github` or `gitlab` in `dashboard.forge` to check with gh or glab. `--approve` is also needed when `url.*` (`insteadOf`) in your git config changes where git pushes.

`okloom dashboard` (5.5) shows the gathered rows of everyone together. It does not read from a destination that has not been approved.

To stop sending from this clone, run the following. The gathered rows are no longer read either, and the team page covers only the runs in this clone.

```sh
git config okloom.dashboardRepository off
```

Once the destination is in the settings, the logins of everyone who has a clone start to be sent. Tell the team what is sent and why before you write it. If the repository is made public later, the rows sent so far become visible.

### 5.7 Pages for the department and the company

Numbers only are made from the rows gathered in the team (5.6), then passed to the department and on to the company. Create a new private repository for each layer that holds only these records, so that each layer has its own readers.

| Layer | Shown | Not passed on |
|---|---|---|
| Department | For each repository, the share of automatic merges, reverts and Issues handed to people; cost per week; failure causes; scores for each version of the harness | Logins, number of people who started runs, Issue and PR numbers, titles, URLs, reason texts |
| Company | For each department, the number of repositories with runs and of environments; cost and budget per month; share handed to people; number of stopped operations; share of changes with a verification record | The above, plus repository names, failure causes and scores |

Write the destination for the department in `.okloom/config.json` of the project.

```json
{
  "dashboard": {
    "repository": "https://github.com/acme/okloom-records.git",
    "department": { "repository": "https://github.com/acme/okloom-department.git" }
  }
}
```

The person who does the summary (someone who can write to the department repository) runs this in a clone of the project. `okloom run` does not send it. You can also run it on a schedule, such as once a week.

```sh
okloom dashboard send --to department --dry-run
okloom dashboard send --to department
okloom dashboard --layer department --from https://github.com/acme/okloom-department.git
```

`--dry-run` only shows the whole summary and sends nothing. However many people send it, and however often, the summary of the same repository is replaced, so nothing is counted twice.

For the company, the summaries that reached the department are added up and sent. First put `okloom-dashboard.json` with the name on the default branch of the department repository.

```json
{
  "name": "Development",
  "monthlyBudgetUsd": 500,
  "expected": ["github.com/acme/api", "github.com/acme/web"]
}
```

```sh
okloom dashboard send --to company --from https://github.com/acme/okloom-department.git --repository https://github.com/acme/okloom-company.git
okloom dashboard --layer company --from https://github.com/acme/okloom-company.git
```

`monthlyBudgetUsd` is the monthly budget. It is only shown on the page, and going over it stops nothing. `expected` lists what should arrive: `<host>/<path>` of repositories for the department, names of departments for the company. With it, the page shows what has not arrived. The company repository can have the same file.

**Numbers of repositories with few people are sent to the department as they are.** No names are sent, but if only one person runs Okloom there, the numbers are that person's. With two people, each can subtract their own part from the total and learn the other's. Tell the people who run it before you start sending. Do not use the numbers to evaluate people.

- One month (UTC) is counted. Choose an earlier one with, for example, `--month 2026-11`
- What has not arrived is shown as "–", not 0, and totals say how many of the expected sources they cover
- The share of verification records becomes "cannot be counted" when the clone has only part of the history. `git fetch --unshallow` fixes it. On GitLab, older weeks and months can also become "cannot be counted" when many merges are fast-forward
- A change pushed without a PR counts as one per commit, so the share of verification records looks low in repositories where people push directly
- The number of fixes people added to PRs is not shown, because the gathered rows cannot tell whether an added commit is from Okloom or from a person. Run `okloom misses` in a clone of the project to look into them
- Nothing is sent where GitHub or GitLab cannot confirm that the destination is private. Add `--confirm-private` once a person has confirmed it
- When `url.*` in your git config changes where git goes, a person checks it and adds `--approve`

## 6. When something goes wrong

### 6.1 Common failures

| What happened | Usual cause | What to do |
|---|---|---|
| `okloom run` warns that the project is not ready | A check or E2E does not pass, or there is no eval case | Run `okloom ready` to see the missing conditions and fix them |
| An Issue is not picked up | A label is missing, the author lacks write access, it has `okloom:needs-human` or `okloom:quarantined`, or Okloom is stopped | Check the labels and Okloom's comment; check the stop with `okloom stop --status` |
| An Issue got `okloom:quarantined` | claude was missing, not logged in, crashed or gave broken output, or the log of a command's output or another record could not be written, or a sandbox that had been working became unusable, repeatedly | Check that `claude` runs and is logged in and that the disk has free space, then remove the label |
| It stops at setup | Installing dependencies fails (network, lock file mismatch) | Run the `setup` commands from the settings in a fresh clone and fix them |
| On Linux without a display, the E2E of a desktop app sometimes fails to connect to the display (`Missing X server or $DISPLAY` in Electron) | Xvfb, the virtual display, resets every time the last connected app goes away, and drops the connection of the next app if it is still starting | Add `-noreset`, as in `xvfb-run -a --server-args="-screen 0 1280x1024x24 -noreset" npm run e2e`. `--server-args` replaces the default arguments, so give the screen size too |
| ① check keeps failing | A check that fails even without changes, or a flaky test | Check that the check passes on the base branch |
| ② says there is no E2E evidence | The E2E does not write its evidence (screenshots, recordings) under `e2e.evidence` in the settings | Make the E2E command and `e2e.evidence` agree |
| It fails for changing a protected path | The Issue asks for a change in a place the worker may not write (`protectedPaths` in the settings) | A person makes that change. Split the Issue |
| It stops because the settings have an unknown key (「知らない項目」) or a wrong shape | A key or value in `.okloom/config.json` is misspelled. The message is the same with or without an organization pack | Fix the key it names and commit. Okloom reads the settings from the base commit |
| The worker makes no commit | The Issue is vague or already done | Check and fix the Issue |
| Auto-merge stops | A conflict with the base, a failing CI, or the time limit for CI | Read the PR comment; a person merges or closes it |
| Write operations (such as `okloom run`) stop before starting | The running okloom version has a vulnerability (detected from the deprecation message in the npm registry) | Install the new version with `npm install -g okloom` |
| `okloom run` stops right after starting the worker, saying the plugin is older than this okloom | Only okloom was updated, not the Claude Code plugin (with the sandbox in enforce) | Run `claude plugin marketplace update okloom`, then `claude plugin update okloom@okloom` (if you skip the first, the new version is not found: it says it is already the latest and the old one stays). Update okloom and the plugin together |
| `okloom init` says `.okloom` is a link and stops without writing | The project's `.okloom` is a link to another place | Make `.okloom` an ordinary directory again. The project directory itself may be a link |
| An eval case cannot be used, with a message such as 「実体がリポジトリの外にあります」 (it is outside the repository) or 「git が管理していません」 (git does not track it) | A file of the case (`case.json`, `issue.md`, `files.json` or a file listed in `files`), or a directory on the way such as `.okloom/evals`, is a link to a file that this repository's git does not track, or to a file that looks like a secret | Put the shared file in the repository and `git add` it. Do not make `.okloom/evals` a link to a place outside the repository |

### 6.2 Reading `okloom failures`

When failures repeat, look at the counts per cause first.

```sh
okloom failures
okloom failures --since 2026-12-01
okloom failures --json
```

`okloom failures` counts the runs that were handed to a person, returned, failed in the runner, or stopped in auto-merge, by the cause that decided the outcome, sorts them by count and adds example run IDs. It classifies deterministically from the run records, does not use GitHub and changes nothing. A cause id has the form `<group>.<detail>`.

| Group | Meaning | Look first at |
|---|---|---|
| `environment` | claude could not run, or the setup before the worker failed | The machine (login, network, tools) |
| `base` | The check failed on the base commit before the worker started (`base.check_failed`) | The check on the base branch (3.4) |
| `runner` | The runner itself failed (git, gh) | The error output and the state of git and gh |
| `budget` | The cost (`budget.cost`) or time (`budget.time`) limit | The size of the Issue and `budget` in the settings (3.5) |
| `worker` | The worker made no commit or did not finish | How the Issue is written |
| `gate` | The verification gate failed (`gate.check`, `gate.e2e`, `gate.evidence`, `gate.protected`, `gate.reproduce` and so on) | The gate output in the run record |
| `evaluator` | The evaluator failed it, judged that a person must decide, or broke its verdict, or the worker reported that the verdict disagrees with the Issue | The evaluator's reason and the Issue's completion conditions |
| `publish` | Stopped after passing, at push or opening the PR | The state and permissions of gh |
| `merge` | Auto-merge stopped (conflict, CI, timeout, verification after the merge; when that verification could not run, it is `environment`) | The PR comment and CI |

A cause that keeps coming back tells you whether to fix the Issues, the settings or the tests. Besides the table, the "reports to Okloom" that the worker and the evaluator wrote are listed separately as LLM claims. They are not verified, so check them against the other records before acting on them.

## 7. Organization packs

Organization packs let a company or a department provide settings, custom checks and skills that are layered with the project's settings. A lower layer (the project) cannot loosen the protections of an upper layer (protected paths, secret-looking files, the rules that hand PRs to people, the limits).

### 7.1 Adding a pack

Packs are distributed as git repositories and copied per version to `.okloom/packs/<name>/<version>/` at the root of the repository.

```sh
okloom pack validate <dir>                   # the pack author checks the content
okloom pack add <git URL or path> --ref <tag>
```

`okloom pack add` only writes to the working tree. Then list the packs in `packs` of `.okloom/config.json`, from the upper layer down, as `<name>@<version>`:

```json
{
  "packs": ["company@1.2.0", "department@0.4.0"]
}
```

A bare `<name>` without a version also works, with a warning.

The copies keep exactly the content of the pack's commit; Okloom does not reformat them to your project's style. A pack's style often differs from your project's formatter, so exclude `.okloom/packs/` from your project's formatter and linter once (`okloom pack add` and `update` also print this). Otherwise the check fails on formatting right after the copy.

| Tool | How to exclude |
|---|---|
| Biome | Add `"!**/.okloom/packs"` to `files.includes` in `biome.json` (e.g. `["**", "!**/.okloom/packs"]`) |
| Prettier | Add `.okloom/packs/` to `.prettierignore` |
| ESLint | Add `".okloom/packs/"` to `ignores` in `eslint.config.js` |

Commit the copies and the settings and open a PR. Okloom reads the settings and the packs from the base commit, so the worker cannot change a pack.

### 7.2 Checking the layered result

```sh
okloom pack show                 # the layered settings and where each value came from
okloom pack show --json
```

Check what the copied pack changes before you open the PR. Errors in the settings (a missing pack, an unknown key, a wrong shape, a value that tries to loosen an upper layer) show up here too.

A pack may set only one of the `approval` limits (`maxChangedFiles` or `maxChangedLines`). The other one comes from another layer, or from the default (10 files, 300 lines) when the project does not set `approval`. A value filled in from the default shows "既定値" (default) as its origin.

### 7.3 Upgrading, rolling out to some projects, rolling back

```sh
okloom pack update <name> --ref <tag>                         # copy a new version and update the pin
okloom pack update <name> --ref <tag> --projects <dir>,<dir>  # roll out to some projects only
okloom pack rollback <name>                                   # go back to the previous version
okloom pack prune                                             # remove copies no project uses
```

All of these only write to the working tree; a person commits and opens the PR. Before rolling out, you can compare the old and new versions on the eval set:

```sh
okloom compare --pack <name> --old <ref> --new <ref>
```

It keeps the harness the same, swaps only the pack version, grades both and lists the scores, the cost and the regressions. The run record (`packs` in `run.json`) keeps the pack versions used.

### 7.4 Providing recommended stacks

Put `stacks.json` at the root of the pack repository to provide the organization's recommended stacks for technology selection (3.11). `okloom tech` joins the `stacks.json` of each pack in the order of `packs` in the config (from the upper layer down), gives them to claude, and puts options that match a recommendation first (the same language and package manager, using every recommended framework).

```json
{
  "version": 1,
  "stacks": [
    {
      "name": "Company standard web",
      "description": "The standard stack for internal web apps",
      "reason": "There is a maintenance team and monitoring is in place",
      "language": "TypeScript",
      "packageManager": "npm",
      "frameworks": ["Fastify"],
      "databases": ["PostgreSQL"],
      "tools": ["Biome"]
    }
  ]
}
```

`name`, `description`, `reason` and `language` are required; `packageManager`, `frameworks`, `databases` and `tools` are optional. `okloom pack validate` checks the shape.

## 8. Safety

- An Issue is an entry point for prompt injection. Okloom picks up only Issues whose author and every editor have write access, and gives the title and body to the agents as data, not instructions. An Issue that hides instructions in runs of invisible characters is not picked up and goes to a person ("There are invisible characters" in 3.4). Comments and PR reviews are not read (except answers to Okloom's questions on incident Issues)
- Labels are not a permission check: people with the triage role can add labels
- The worker runs in a sandbox only when `modes.sandbox` is enforce in the settings (3.13; the default is off, and it does not work on native Windows). Even in the sandbox, the worker's commands can read claude's login. Hooks and the verification gate stop dangerous operations and changes to protected paths, but they cannot catch everything. Run `okloom run` on a machine and account with no production secrets and with access limited to the repository
- Operations that touch production (deploying to clouds, clusters and hosting services, configuration management, publishing images, packages and desktop app distributables, and mobile store submissions; see 3.15) are stopped by the worker's hook and the verification gate, and command discovery never suggests them. Cloud, store, publishing, hosting and cluster credentials and GitHub and GitLab tokens (`GH_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN` and so on) are removed from the environment given to the worker, the evaluator and the verification gate. Package registry tokens are passed only when you provide a read-only one under an alias (3.15). Because of this, setup fails in projects whose `.npmrc` uses `GITHUB_TOKEN` to install private dependencies from GitHub Packages. You can add commands to stop with `production.deny` in the config. Deploying to staging (3.8) uses credentials that only have access to staging, kept under aliases and given only to that stage's commands
- The worker can use the MCP servers in the project's `.mcp.json` and the ones you added to your own Claude Code (including those from plugins). Only the server tools you allow with `permissions.allow` in your Claude Code settings run (for example, `mcp__<server name>`). The worker also reads your user settings, so do not allow tools you do not want the worker to use. claude.ai connectors are not loaded for the worker or for any other `claude -p` launch, such as the evaluator. The evaluator and the other launches do not use MCP servers. When the sandbox is enforce, list the hosts of servers that connect outside in `sandbox.allow` (3.13)
- Security incidents (leaks, unauthorized access, exploited vulnerabilities) are never handled in public Issues. Take reports through GitHub's private vulnerability reporting, and use `okloom security <GHSA ID>` to draft a response plan locally

For details, see "Security notes" in the [README](../../README.md) and chapters 12 and 13 of [architecture.md](../architecture.md).
