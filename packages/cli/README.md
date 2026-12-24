# okloom

**Okloom** (pronounced "oh-kay-loom") is a general-purpose harness for running [Claude Code](https://docs.claude.com/en/docs/claude-code) unattended.

It reads labeled GitHub Issues in your repository, has Claude Code implement them in a git worktree, verifies the change outside the agent (type checks, lint, tests, end-to-end tests with evidence, and an independent evaluator), and opens a PR. Changes that pass and match your approval rules can be merged automatically; everything else goes to a human.

This package is the `okloom` CLI. Okloom also needs its Claude Code plugin. The commands and the output of the CLI are in Japanese for now. Expect breaking changes while the version is 0.x.

- Quick start, the plugin, and security notes: <https://github.com/satoh-y-0323/okloom#readme>
- Design (Japanese): <https://github.com/satoh-y-0323/okloom/blob/main/docs/architecture.md>
- Report a vulnerability: <https://github.com/satoh-y-0323/okloom/security/policy>

## Install

Requires Node.js 22.24.0+ (22.x), 24.24.0+ (24.x) or 26.15.1+, plus `claude`, `gh` and `git` 2.31+.

```sh
npm install -g okloom
okloom --version
claude plugin marketplace add satoh-y-0323/okloom
claude plugin install okloom@okloom
```

Then follow the Quick start in the repository's README.

## 日本語

Okloom（オーケールーム）は、Claude Code を無人で動かすための汎用のハーネスです。GitHub の Issue を取り込み、git の worktree の中で Claude Code に実装させ、エージェントの外で検証（型・lint・テスト・証拠付きの E2E・独立した評価役）してから PR を作ります。

このパッケージは CLI の `okloom` です。Claude Code のプラグインも入れて使います（上の「Install」）。始め方・プラグイン・安全の注意は、リポジトリの README（<https://github.com/satoh-y-0323/okloom#日本語>）にあります。版が 0.x のあいだは、互換性のない変更が入ることがあります。

## License

MIT
