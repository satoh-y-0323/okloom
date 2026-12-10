# Okloom

**Okloom** (pronounced "oh-kay-loom") is a general-purpose harness for running Claude Code unattended.
The name combines **O**mni (general-purpose), **K**aizen (continuous improvement), and **Loom** (the self-stopping automatic loom behind Toyota's *jidoka*).

> Status: design phase. See [docs/architecture.md](docs/architecture.md) (Japanese).

## Install the Claude Code plugin

The plugin ships the worker agent that `okloom run` starts. This repository is its marketplace:

```sh
claude plugin marketplace add satoh-y-0323/okloom
claude plugin install okloom@okloom
```

Inside a session, `/plugin install okloom --marketplace satoh-y-0323/okloom` does both in one step.

## Security notes

Okloom reads GitHub Issues and works on them without a human watching, so an Issue is an entry point for prompt injection. Before you label Issues for `okloom run`:

- **Only Issues written by people with write access are processed.** Okloom checks the author and everyone who edited the title or body (GitHub collaborator permission `write` or `admin`; `maintain` counts as write, `triage` as read). An Issue written or edited by anyone else is skipped even if it has the labels, gets a comment with the reason and the `okloom:needs-human` label. Bots and deleted accounts are not accepted. To act on an outside request, write a new Issue yourself.
- **Comments and PR reviews are not read.** Only the Issue title and body are given to the agents, as data, never as instructions.
- **Edits after pick-up are not used.** If the title or body changes after Okloom picks the Issue up, the PR is handed to a human (`okloom:needs-review`) instead of being auto-merged.
- **The worker agent is not sandboxed.** It runs with your shell, your `gh` login and your network. A hook blocks `gh`, `git push`, `Invoke-Expression`, and fetch-and-run one-liners (`curl … | sh`, `iwr … | iex`), and the verification gate rejects changes to protected paths, but these checks read commands as text and cannot catch everything (for example a script downloaded in one step and run in the next). Run `okloom run` on a machine and account whose access you are willing to give to the Issue author: no production credentials, and a GitHub token limited to the repository.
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

現在は設計段階です。設計の全体像は [docs/architecture.md](docs/architecture.md)、決定事項は [docs/decisions.md](docs/decisions.md)、進め方は [docs/roadmap.md](docs/roadmap.md) を参照してください。

### 利用者向けの注意（安全）

Okloom は人が見ていないところで GitHub の Issue を読んで作業するので、Issue はプロンプトインジェクションの入口になります。`okloom run` 用のラベルを付ける前に、次を知っておいてください。

- **書き込み権限のある人が書いた Issue だけを処理します。** 作った人と、題名や本文を書き換えた人の全員について、GitHub の collaborator の権限が `write` か `admin` かを確かめます（`maintain` は write、`triage` は read として扱われます）。ほかの人が書いた・書き換えた Issue は、ラベルが付いていても取り込まず、理由をコメントして `okloom:needs-human` を付けます。bot と消えたアカウントも受け付けません。外部の人の依頼を扱うときは、書き込み権限のある人が新しい Issue として書き直してください。
- **コメントと PR のレビューは読みません。** エージェントに渡すのは Issue の題名と本文だけで、指示ではなくデータとして渡します。
- **取り込んだ後の書き換えは使いません。** 取り込んだ後に題名か本文が変わったら、自動マージせずに PR を人に回します（`okloom:needs-review`）。
- **作業役はサンドボックスの中で動きません。** 利用者のシェル・`gh` のログイン・ネットワークをそのまま使います。hook が `gh`・`git push`・`Invoke-Expression`・取ってきたものをその場で実行する形（`curl … | sh`、`iwr … | iex`）を止め、検証ゲートが保護されたパスの変更を不合格にしますが、コマンドを文字列として読むだけなので、すべては止められません（1 回目で取ってきたスクリプトを 2 回目で動かす、など）。`okloom run` は、Issue を書いた人に渡してよい権限だけを持つマシンとアカウントで動かしてください（本番の秘密情報を置かない、GitHub のトークンをそのリポジトリに絞る）。
- ラベルは権限の確認になりません。triage の役割の人もラベルを付けられます。

### 謝辞

設計にあたって、多くの記事と OSS を参考にしました（コードは流用していません）。参考にした記事と、そこから取り入れた要点は [docs/references.md](docs/references.md) にまとめています。
