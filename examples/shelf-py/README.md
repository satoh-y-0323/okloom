# shelf

小さな図書室の蔵書・会員・貸し出しを管理する CLI です。Okloom の評価に使う「利用者のアプリの代わり」で、Okloom 本体とは独立した Python のプロジェクトとして扱います。

`examples/web-ts` と `examples/cli-py` より大きく（モジュールが 30 ほど）、変更のときに守る決まりが [CONTRIBUTING.md](CONTRIBUTING.md) と既存のテストにあります。評価セット（`.okloom/evals/`）は、その決まりを読まないと正しく直せない事例と、人に回るべき事例（完了条件の食い違い・あいまいな Issue・決まりに反する求め）を集めています（`docs/decisions.md`「M5 #176」、採点の記録は `docs/trials/m5-176.md`）。M6 の通し試験（`docs/trials/m6.md`）で直した障害 2 件も、タグ `incident` の事例（`m6-isbn-lowercase-x`・`m6-isbn10-digits`）として入れています。障害はこのディレクトリのコードには入れず、事例の `files.json` が採点のときだけベースの上に置きます（`docs/decisions.md`「M6 #225」）。

データ（`data/`）の ISBN は、チェックディジットだけを正しくした架空のものです。

## 必要なもの

- [uv](https://docs.astral.sh/uv/) 0.13.13 以上
- Python 3.14.11 以上（`.python-version` に書いてある版。uv が入っていなければ `uv python install 3.14.11` で入れる）

実行時の依存はありません（標準ライブラリの `sqlite3` と `tomllib` を使います）。

## 使い方

```sh
uv sync --locked
uv run shelf import books data/books.csv
uv run shelf import members data/members.csv
uv run shelf loan lend 1 1
uv run shelf loan list
```

| コマンド | 中身 | 文書 |
|---|---|---|
| `shelf book add・list・show・move・remove` | 本の登録・一覧・表示・置き場所の変更・削除 | [docs/commands/book.md](docs/commands/book.md) |
| `shelf member add・list・show` | 会員の登録・一覧・表示 | [docs/commands/member.md](docs/commands/member.md) |
| `shelf loan lend・return・list` | 貸し出し・返却・貸し出し中の一覧 | [docs/commands/loan.md](docs/commands/loan.md) |
| `shelf search` | 題名か著者で探す | [docs/commands/search.md](docs/commands/search.md) |
| `shelf report overdue・popular・value` | 延滞・よく借りられる本・場所ごとの金額 | [docs/commands/report.md](docs/commands/report.md) |
| `shelf import books・members` | CSV の取り込み | [docs/commands/import.md](docs/commands/import.md) |
| `shelf export books` | CSV の書き出し | [docs/commands/export.md](docs/commands/export.md) |

共通の引数：`--db FILE`（データベースのファイル）、`--lang ja|en`（文言の言語）、`--version`。一覧を出すサブコマンドは `-f`, `--format table|csv|json` を持ちます。

- 終了コード：`0` 成功、`1` データの誤り（ない・重なる・いまはできない・入力のファイルの誤り）、`2` 引数や設定の誤り
- 誤りの文言は標準エラーに出します。誤りで終わったコマンドは、データベースに何も残しません
- 出力は OS によらず UTF-8・改行は LF です

## 設定

優先順位は、既定値 < 設定ファイル < 環境変数 < コマンドラインの引数です。設定ファイルは、カレントディレクトリの `shelf.toml`（環境変数 `SHELF_CONFIG` で場所を変えられる）です。知らないキーや型の違う値は誤り（終了コード 2）にします。

| 設定ファイル | 環境変数 | 引数 | 既定 | 意味 |
|---|---|---|---|---|
| `db` | `SHELF_DB` | `--db` | `shelf.db` | データベースのファイル（相対パスはカレントディレクトリから） |
| `lang` | `SHELF_LANG` | `--lang` | `ja` | 文言の言語（`ja`・`en`） |
| `[loans] days` | | | `14` | 貸し出しの日数（返却期限は貸した日にこれを足した日） |
| `[loans] max_per_member` | | | `5` | 会員 1 人が同時に借りられる冊数 |
| | `SHELF_TODAY` | | 今日 | 今日の日付（`YYYY-MM-DD`）。E2E と試しの再現のため |

```toml
lang = "ja"

[loans]
days = 14
max_per_member = 5
```

## コマンド

Windows（PowerShell）でも Linux・macOS でも同じコマンドで動きます。どれもこのディレクトリで実行します。

| 目的 | コマンド |
|---|---|
| 依存を入れる | `uv sync --locked` |
| lint | `uv run ruff check` |
| フォーマットの確認 | `uv run ruff format --check`（直すときは `uv run ruff format`） |
| 型チェック | `uv run mypy` |
| 単体テスト | `uv run pytest tests/unit` |
| E2E（ゴールデンテスト） | `uv run pytest tests/e2e` |

check は lint・フォーマットの確認・型チェック・単体テストの 4 つです。

### E2E（ゴールデンテスト）

`tests/e2e/test_cli_golden.py` は、`uv sync` で入った `shelf` コマンドを一時ディレクトリで手順の順に起動し、各手順の標準出力・標準エラー・終了コードを並べた記録を `tests/e2e/golden/<ケース名>/transcript.txt` と比べます。書き出したファイルも比べます。今日の日付は手順ごとに `SHELF_TODAY` で固定します。

仕様を変えて期待値を作り直すときは、環境変数 `SHELF_UPDATE_GOLDEN=1` を付けて `uv run pytest tests/e2e` を実行し、`git diff` で差分を確かめてからコミットします。

### 手順の記録（tools/transcript.py）

`uv run python tools/transcript.py "手順" ...` は、一時ディレクトリに `data/` と `tests/e2e/inputs/` のファイルを写し、手順を順に動かして、E2E と同じ形の記録を標準出力に出します。試しや不具合の報告で、同じ手順を再現するのに使います。

```sh
uv run python tools/transcript.py --set loans.days=7 "import books books.csv" "import members members.csv" "loan lend 1 1" "@2026-04-20 loan return 1"
```

- 手順は 1 つの引数に 1 つ。先頭の `@YYYY-MM-DD ` はその手順の今日の日付（既定 2026-04-01）
- `--set KEY=VALUE` で `shelf.toml` に設定を書く（VALUE は TOML の値）。`--env NAME=VALUE` で環境変数を足す

## 構成

| 場所 | 中身 |
|---|---|
| `src/shelf/cli.py` | 引数の解釈、設定の読み込み、誤りの表示と終了コード、コミットとロールバック |
| `src/shelf/commands/` | サブコマンド（1 つのモジュールが 1 つのコマンド）。一覧は `commands/__init__.py` の `COMMANDS` |
| `src/shelf/services/` | 業務の判断（貸せるか、取り込めるか、報告の集計） |
| `src/shelf/repo/` | 表の読み書き（SQL はここだけ） |
| `src/shelf/db/` | 接続とマイグレーション（`db/migrations/NNNN_名前.sql`） |
| `src/shelf/output/` | 一覧の出力（table・csv・json） |
| `src/shelf/messages/` | 利用者に見せる文言（`ja.toml`・`en.toml`） |
| `src/shelf/config.py`・`clock.py`・`errors.py`・`i18n.py`・`textnorm.py`・`isbn.py`・`money.py` | 設定・今日の日付・誤りの種類・文言・文字列の比べ方・ISBN・金額の表示 |
| `docs/commands/` | コマンドごとの文書 |
| `tests/unit/` | 単体テスト（文言・マイグレーション・文書の決まりのテストを含む） |
| `tests/e2e/` | E2E（ゴールデンテスト）。`inputs/` は E2E 用の入力、`golden/` は期待値 |
| `data/` | 試しに使うデータ（`books.csv`・`members.csv` と、取り込み直し用の `books_2026.csv`・`members_2026.csv`） |
| `tools/transcript.py` | 手順を順に動かして記録を出す道具 |
| `CHANGELOG.md` | 利用者向けの変更の記録 |
| `.okloom/config.json` | Okloom が読む設定（check と E2E のコマンド、証拠の置き場所、保護するパス、取り込む Issue のラベル） |

