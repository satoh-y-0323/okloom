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

### 謝辞

設計にあたって、多くの記事と OSS を参考にしました（コードは流用していません）。参考にした記事と、そこから取り入れた要点は [docs/references.md](docs/references.md) にまとめています。
