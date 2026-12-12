# セキュリティポリシー

Okloom の脆弱性を見つけたときは、公開の Issue や Pull Request、コメントには書かず、下の窓口から非公開で報告してください。直す前に内容が公開されると、悪用されるおそれがあります。

## 報告の窓口

GitHub の Private vulnerability reporting（非公開の脆弱性報告）だけで受けます。メールでは受け付けません。

1. このリポジトリの Security タブを開く
2. 「Report a vulnerability」を押す
3. 影響する版・再現の手順・影響の大きさ（わかる範囲で）を書いて送る

報告は、リポジトリの管理者だけが読めます。

## サポートする版

最新の版だけをサポートします。脆弱性は新しいパッチ版（`0.1.2` → `0.1.3` のように 3 つ目の番号を上げる）で直し、古い版には直しを出しません。報告を受けたときは、最新の版で再現するかを確かめます。

| 版 | サポート |
|---|---|
| 最新の版（npm の `okloom` と Claude Code プラグイン `okloom`） | する |
| それより古い版 | しない（最新の版に上げてください） |

## 報告から告知までの流れ

個人で運営している OSS のため、期限は約束できません。次の順に進めます。

1. 報告を受けたら、受け取ったことと、再現できたかを報告者に返す
2. 脆弱性だと確かめたら、GitHub のセキュリティアドバイザリーの下書きを作り、非公開の場所で直す
3. 直した版（パッチ版）を、npm とプラグインの両方に出す
4. アドバイザリーを公開する。影響する版・直した版・回避の方法を書き、報告者の希望があれば報告者の名前を載せる
5. 脆弱性のある版に `npm deprecate` を付け、入れようとした利用者に警告が出るようにする

直した版の出し方と `npm deprecate` の付け方は [docs/release.md](docs/release.md) にあります。

## For reporters (English summary)

Please do not open a public issue or pull request for a vulnerability.

- **How to report:** use GitHub's private vulnerability reporting (Security tab → "Report a vulnerability"). This is the only channel; there is no email address.
- **Supported versions:** only the latest release (the `okloom` npm package and the `okloom` Claude Code plugin). Fixes ship as a new patch version; older versions do not get fixes.
- **What happens next:** this is a personal project, so there is no guaranteed response time. I will acknowledge your report and try to reproduce it, fix it in private, publish a patch release, then publish a GitHub security advisory (crediting you if you wish) and mark the affected npm versions as deprecated.
