# csvsum

CSV をキーの列ごとに集計する小さな CLI・バッチです。Okloom の試行と評価に使う「利用者のアプリの代わり」で、Okloom 本体とは独立した Python のプロジェクトとして扱います。

## 必要なもの

- [uv](https://docs.astral.sh/uv/) 0.13.13 以上
- Python 3.14.11 以上（`.python-version` に書いてある版。uv が入っていなければ `uv python install 3.14.11` で入れる）

uv が配布一覧に 3.14.11 をまだ持っていない版のときは、python.org の 3.14.11 を入れるか、uv を新しくしてください。

## 使い方

```sh
uv sync --locked
uv run csvsum data/sales.csv --group-by region --value amount
```

```text
region,sum
大阪,1750
札幌,840
東京,1510.50
```

```sh
uv run csvsum data/sales.csv --group-by region --value amount --top 2
```

```text
region,sum
大阪,1750
東京,1510.50
```

| 引数 | 意味 |
|---|---|
| `INPUT` | 入力の CSV（UTF-8、BOM 付きでもよい。1 行目は見出し）。`-` で標準入力 |
| `-g`, `--group-by COL` | まとめる単位にする列（必須） |
| `-v`, `--value COL` | 集計する数値の列。`--agg count` のときは省略できる |
| `-a`, `--agg {sum,count,mean}` | 集計の方法。既定は `sum`。`mean` は小数 2 桁に丸める（偶数丸め） |
| `-f`, `--format {csv,json}` | 出力の形式。既定は `csv` |
| `-o`, `--output FILE` | 結果をファイルに書き出す。既定は標準出力。毎回まるごと書き直す |
| `--top N` | 集計値の大きい順に上位 N 件だけを出す。N は 1 以上の整数。N がキーの数より大きいときは全件を出す |

- 結果はキーの昇順に並べる。`--top N` を付けたときは集計値の大きい順に並べ、集計値が同じものはキーの昇順にして、上位 N 件を出す。数値は `Decimal` で計算する。同じ入力からは、OS によらず同じバイト列（UTF-8、改行は LF）になる
- 終了コード：`0` 成功、`1` 入力の誤り（ファイルがない、列がない、数値でない、書き出せない）、`2` 引数の誤り
- エラーの内容は標準エラーに出す

## コマンド

Windows（PowerShell）でも Linux でも同じコマンドで動きます。どれもこのディレクトリで実行します。

| 目的 | コマンド |
|---|---|
| 依存を入れる | `uv sync --locked` |
| lint | `uv run ruff check` |
| フォーマットの確認 | `uv run ruff format --check`（直すときは `uv run ruff format`） |
| 型チェック | `uv run mypy` |
| 単体テスト | `uv run pytest tests/unit` |
| E2E（ゴールデンテスト） | `uv run pytest tests/e2e` |
| すべてのテスト | `uv run pytest` |

check は lint・フォーマットの確認・型チェック・単体テストの 4 つです。

### E2E（ゴールデンテスト）

`tests/e2e/test_cli_golden.py` は、`uv sync` で入った `csvsum` コマンドを一時ディレクトリで実際の引数で起動し、終了コード・標準出力・標準エラー・出力ファイルを `tests/e2e/golden/<ケース名>/` の期待値と比べます。

- 引数ごとの分岐：集計の方法（sum・count・mean）、出力の形式（csv・json）、出力先（標準出力・ファイル）、標準入力、BOM 付き・CRLF の入力、各種のエラー（終了コード 1 と 2）
- 冪等性：同じ入力で 2 回実行し、標準出力と出力ファイルが同じになること。古い出力ファイルが残っていても、まるごと置き換わること
- 入力ファイルを書き換えないこと

仕様を変えて期待値を作り直すときは、環境変数 `CSVSUM_UPDATE_GOLDEN=1` を付けて `uv run pytest tests/e2e` を実行し、`git diff` で差分を確かめてからコミットします。

## 構成

| 場所 | 中身 |
|---|---|
| `src/csvsum/aggregate.py` | CSV の読み取りと集計（入出力は扱わない） |
| `src/csvsum/cli.py` | 引数の解釈、出力の整形、終了コード |
| `data/sales.csv` | 試しに使うデータ |
| `tests/unit/` | 単体テスト |
| `tests/e2e/` | E2E（ゴールデンテスト）。`inputs/` は E2E 用の入力、`golden/` は期待値 |
| `uv.lock` | 開発用の依存の版の固定 |
| `.okloom/config.json` | Okloom が読む設定（check と E2E のコマンド、証拠の置き場所、保護するパス、取り込む Issue のラベル）。ベースブランチから読まれるので、作業中に書き換えても判定には効かない。E2E の証拠は `e2e-results/junit.xml`（git の対象外） |

## 機能を足す候補（backlog）

Okloom に Issue として渡し、処理させる題材の候補です。

1. `--where COL=VALUE` で行を絞り込んでから集計する
2. 日付の列を月ごとにまとめる（`--by-month date`）。今日の日付を既定値に使う機能を足すなら、テストで日付を固定する
3. 複数の値の列を一度に集計する（`--value quantity,amount`）
4. Shift_JIS など UTF-8 以外の入力を `--encoding` で読む
5. 結果を SQLite に書き出す（`--sqlite out.db`）。E2E で処理後の DB の状態を確かめる
6. 複数の CSV をまとめて処理し、途中で失敗しても済んだファイルを飛ばして再実行できるようにする
