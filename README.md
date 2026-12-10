# Okloom

**Okloom** (pronounced "oh-kay-loom") is a general-purpose harness for running Claude Code unattended.
The name combines **O**mni (general-purpose), **K**aizen (continuous improvement), and **Loom** (the self-stopping automatic loom behind Toyota's *jidoka*).

> Status: design phase. See [docs/architecture.md](docs/architecture.md) (Japanese).

## Ideas

- A thin core. Users plug in their own rules and process (stack pack → company → department → project).
- Verification lives outside the agent. End-to-end tests are mandatory.
- Rules that can be checked by a machine become deterministic checks and hooks. The rest become skills.
- A strategy selector picks single-agent or parallel stations and the effort level for each task, so the harness works with both waterfall and agile teams.
- An eval loop keeps improving the harness itself and removes rules that no longer help.

## License

MIT

---

## 日本語

Okloom（オーケールーム）は、Claude Code で無人運転するための汎用ハーネスです。
名前は Omni（汎用）＋ Kaizen（改善）＋ Loom（トヨタの自働化の原点である自動織機）から取っています。

現在は設計段階です。設計の全体像は [docs/architecture.md](docs/architecture.md)、決定事項は [docs/decisions.md](docs/decisions.md) を参照してください。
