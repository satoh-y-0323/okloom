# 参考にした記事

設計の根拠にした記事と、そこから取り入れた要点です（要点は要約です）。

| 記事 | 取り入れた要点 |
|---|---|
| Addy Osmani「Your Ambition is your Agent's Bottleneck」 https://x.com/addyosmani/status/2128026328871952420 | 生産を 10 倍にするより「検証済みの生産」を 10 倍にすることが目標。見積もりを 30 で割って本当の制約を探す。1 回議論するより何度も試す。できなかったことを、タスク・プロンプト・文脈・失敗したチェックと一緒に IMPOSSIBLE.md に記録する。指標はリバート率、証拠から判断までの時間、期限どおりに打ち切れた割合。リバート率が上がったら、任せる範囲を広げる前にチェックを足す |
| Addy Osmani「How the Claude Code team thinks about verification」 https://x.com/addyosmani/status/2122590683055993308 | E2E を最重視し、プロパティベーステストと差分テストにも投資する。verify スキルで実際に動かして確かめる。3 回直して通らなければ人を呼ぶ。変更が自分を判定するチェックを書き換えられないようにする（REVIEW.md はベースブランチから読む）。差分から読み取れる「きっかけ」付きのチェックリストを、該当する項目だけ確かめる。ゲートは off・observe・enforce の 3 モードで入れ、コミットに検証方法（none を含む）を記録する。見落としは「2 件以上の PR で起き、差分から見分けられる」ものだけルール候補にし、3 体のエージェントが反証を試み、人が PR で承認する。不安定なテストはスキップや再試行で逃げず、原因が分からなければ理由を書いて削除する。レビュー役もリバート率や対照群で評価する |
| ClaudeDevs「Anthropic Terraform provider」 https://x.com/claudedevs/status/2128621163396088106 | Managed Agents（環境、vault、スキル、メモリストア、デプロイ）をコードで管理できる。将来の導入先の候補 |
| Claude「Building always-on agents」 https://claude.com/ja/resources/articles/building-always-on-agents | 受信箱、タイマー、メモリ、権限、送信箱の 5 つの要素。承認待ちで一時停止し、返信が届いたら再開する |
| freee「Lean の定理証明ガードレールで AI エージェントに業務ルールを守らせる」 https://developers.freee.co.jp/entry/lean-formal-verification-ai-agent-guardrails | 業務ルールを公理系にし、導けない書き込みは実行しない。判断の中身は LLM に任せ、判断が必ず行われることは決定論で保証する |
| Claude「推論フックのファイルチェック」 https://claude.com/ja/changelog/inference-hooks-check-uploaded-files | Enterprise 向けのアップロードファイル検査（参考程度） |
| Akshay Pachaar「Anatomy of an AI Software Factory」 https://x.com/akshay_pachaar/status/2129640314420052121 | worktree による隔離、作った本人とは別の評価役による判定、マージキュー、実行記録と kaizen.md。実装が Claude Code プラグインとして公開されている（https://github.com/patchy631/ai-software-factory）。導入時に setup・check・e2e・screenshot の 4 コマンドを検出して実際に動かす。headless 実行では、対話モードで一度信頼するまで .claude/settings.json が無視される。Okloom は参考にとどめ、別に作る（decisions.md） |
| 上原「ソフトウェアファクトリーをつくってわかった14の教訓」 https://qiita.com/uehaj/items/8fec0c0f5488007fffea | 状態は Issue と MR に置く。認証情報をエージェントから隠す。既定のスキルはすべて上書きできるようにする。AI 開発のノウハウの多くは一時的なものなので、捨てられるように設計する |
| Google Cloud Tech「How Google engineers build production AI agent loops」 https://x.com/googlecloudtech/status/2129999268446400616 | 学習・ガード・レビュー・採点の 4 層。ハーネス自体も評価して、気づかないうちの劣化を防ぐ。採点では大きなベンチマークに加えて、実行のトレースを pytest のように検査する（終える前にテストを実行したか、曖昧な依頼で質問したか） |
| Lauren Tan（@poteto）のポスト https://x.com/poteto/status/2130046873268334977 | エージェントの判断を決定論に押し出していく。決定論の強い順に、コードの形（不正な状態を表現できない型、死んだコードの削除）→ 静的解析 → テスト（E2E、ゴールデン、プロパティ、差分、契約、ミューテーション）→ 形式手法 → 実行時の検証 → フィードバックループ（CI ゲート、サンドボックス、Eval）→ エージェントの判断（ほかで決められないものだけ。Eval で効果を確かめる） |
| Claude「How Anthropic's engineers turn ideas into AI agents」 https://claude.com/ja/resources/articles/how-anthropics-engineers-turn-ideas-into-ai-agents | 準備の作業を初日から始める。受け入れ基準を先に決めて固定する。本番に近い形の評価データとシャドーモードを使う |
| Lance Martin「Unhobbling agent harnesses」 https://claude.dev/blog/unhobbling-agent-harnesses/ | 確認の儀式、ツール呼び出しごとのレビュー、強調語、組織図型のサブエージェントは逆効果になる。ゴール・理由・完了条件を渡す。実際の時間とトークンの上限をエージェントに見せる |
