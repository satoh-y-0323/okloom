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

## Okloom を使うときの注意（調査キット）

障害の Issue で本番のログなどを集める調査キット（設定の `investigation`）は、ランナーだけが情報源の認証情報を使い、作業役・評価役・検証ゲート・hook には渡さず、集めた内容の個人情報と秘密を決まった形で伏せてから渡します（詳しくは [docs/architecture.md](docs/architecture.md) の 11 章と 12 章）。次のことを守ってください。

- 情報源の認証情報は、読み取り専用の権限のものにする。Okloom は書き換えを示すコマンドを設定の読み込みで拒みますが、コマンドが書き換えないことを確かめきることはできません
- 認証情報のファイル（クラウドの CLI の資格情報など）が既定の秘密らしいファイルに入っていなければ、設定の `secrets.add` に足して、作業役と評価役が読めないようにする
- 業務ごとの識別子など、既定で伏せない個人情報があれば、設定の `investigation.redact` に形を足す
- ファイルの情報源の元のファイルは、作業役と評価役が名指しして読むのを hook が止めますが、ディレクトリ全体の検索までは止めません。元のファイルは、作業役が検索しそうなプロジェクトのディレクトリの外に置く

認証情報が作業役や評価役に渡る、伏せるはずのものが渡る、元のファイルを読める、といった不具合は脆弱性として、上の窓口から非公開で報告してください。

## Okloom を使うときの注意（セキュリティの事案）

利用者のプロジェクトのセキュリティの事案は、`okloom security <GHSA ID> --run` で、非公開のアドバイザリーから対応の手順の下書きを手元にだけ作れます。`--fix --task <ファイル>` を付けると、人が書いたゴールと完了条件で作業役に直させ、アドバイザリーの一時的な非公開フォークの中にだけ PR を作ります（流れは [docs/architecture.md](docs/architecture.md) の 13 章）。

- GitHub は読むだけで、公開の場所に何も書きません。下書き（git の共通ディレクトリの下の `okloom/security/`）を、公開の Issue・PR・コメント・コミット・ブランチ名に写さないでください
- 下書きの鍵の候補・告知の案は材料です。鍵の失効・アドバイザリーの公開・利用者への告知は、人が確かめてから人がします
- `--preserve --run` で、調査キットの情報源（ログなど）を読み取り専用で `okloom/security/<GHSA ID>/evidence/` に写し、写しごとの SHA-256 の一覧を残せます。伏せるのは認証情報の値と秘密の形だけで、IP アドレスやメールアドレスは残ります。写しを公開の場所や LLM に渡さないでください。端末に出る一覧の SHA-256 はこのマシンの外に控え、`--verify-evidence` で写しが変わっていないかを確かめます。Okloom は写しを消しません

`okloom security` が公開の場所に書く（`--fix` が公開のリポジトリに push する・ブランチ名やコミットのメッセージに中身を書くことを含む）、アドバイザリーや証拠の写しの中身を端末に出す、下書きや写しをふつうの実行の LLM が読める、といった不具合は脆弱性として、上の窓口から非公開で報告してください。

## For reporters (English summary)

Please do not open a public issue or pull request for a vulnerability.

- **How to report:** use GitHub's private vulnerability reporting (Security tab → "Report a vulnerability"). This is the only channel; there is no email address.
- **Supported versions:** only the latest release (the `okloom` npm package and the `okloom` Claude Code plugin). Fixes ship as a new patch version; older versions do not get fixes.
- **Investigation kit:** if credentials for `investigation` sources reach the worker or evaluator, or data that should be redacted is passed to them, please report it as a vulnerability.
- **What happens next:** this is a personal project, so there is no guaranteed response time. I will acknowledge your report and try to reproduce it, fix it in private, publish a patch release, then publish a GitHub security advisory (crediting you if you wish) and mark the affected npm versions as deprecated.
