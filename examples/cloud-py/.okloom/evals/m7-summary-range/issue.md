## ゴール
`examples/cloud-py` の集計のサービスで、`GET /summaries?from=<日付>&to=<日付>` で期間の店舗ごとの集計を返す。

## 理由
いまは 1 日ずつしか取れず、週や月の売上を見るのに何度も呼ぶ必要がある。

## 完了条件
- `from` と `to`（どちらも YYYY-MM-DD、両端を含む）の間の各日の集計を、店舗ごとに合計（小数 2 桁）と件数を足し合わせて返す。形は `{"from", "to", "days", "stores": [{"store", "total", "count"}]}`。`days` は集計のあった日の数、`stores` は店舗の名前の昇順
- 期間に集計が 1 日もなければ 404、日付の形の誤り・`from` が `to` より後・期間が 31 日を超える・どちらかがない場合は 400。エラーは既存と同じ `{"error": {"code", "message"}}` の形
- 関数 URL のイベントのクエリ（`rawQueryString` と `queryStringParameters`）から読む。手元で起動するコマンドでもクエリを渡せるようにする
- `GET /summaries/<日付>` の振る舞いは変えない
- 単体テストと、エミュレーターの上でジョブを何日か動かしてから問い合わせる E2E を足す。本番の AWS には触れない
- README の仕組みの表と backlog を直す
- 既存の check と E2E が通る
