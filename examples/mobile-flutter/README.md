# サンプルのスマホのアプリ（Flutter）：ToDo と同期

Okloom の試行と評価に使う、小さなスマホのアプリです。利用者のリポジトリの代わりとして、Okloom はこのアプリに対して Issue をこなします。そのため Okloom 本体とは独立したプロジェクトとして扱い（自前の `pubspec.yaml` と lock ファイルを持ち、ルートの workspaces や lint の対象に入れない）、`flutter create` が作るありふれた構成にしています。

- フレームワーク：Flutter（Android と iOS）。Material の部品は pub の `material_ui`（Flutter 3.50 で SDK から分かれた）
- データ：ToDo はアプリのデータの置き場所の `todos.json` に保存し、再起動しても残る
- 同期：足したり完了にしたりするたびに、送っていないものを同期のサーバー（`SYNC_URL`。ビルドのときに `--dart-define` で決める）に送る。届かなければ「オフライン」の帯を出し、「再送」かアプリの次の起動で送り直す
- 権限：「期限のリマインダー」をオンにすると通知の権限を求める。拒否されたら理由を出す
- 画面の向き：幅が 600 以上（横向き）なら一覧と詳細を左右に並べ、狭ければ詳細を別の画面で開く。入力中の文字は向きを変えても残る
- OS に頼むこと（データの置き場所・通知の権限）はプラグインを使わず、`MethodChannel` で Android は `MainActivity.kt`、iOS は `AppDelegate.swift` が受ける

## 必要なもの

- Flutter 3.50.2（Dart 3.14.2）
- Android の E2E：Android SDK（platform-tools・emulator・自動テスト用の system image（`android-35;aosp_atd`））と AVD、JDK 17、Maestro CLI 2.13.0。Linux はハードウェアの仮想化（`/dev/kvm` に書けること）が要る
- iOS の E2E：macOS と Xcode（iOS のシミュレーターのランタイム）、Maestro CLI 2.13.0

Apple と Google の開発者のアカウントは要りません（実機・署名・ストアには触れない）。

## 起動

```sh
flutter pub get --enforce-lockfile
dart run e2e/sync_server.dart        # 同期のサーバー（http://127.0.0.1:8787）
flutter run                           # つないだ端末かエミュレーターで動かす
```

Android のエミュレーターから手元のサーバーに届けるには `flutter run --dart-define=SYNC_URL=http://10.0.2.2:8787` とします。

## コマンド

| コマンド | 中身 |
|---|---|
| `flutter analyze` | 型と lint（`analysis_options.yaml`。`flutter_lints`） |
| `dart format --output=none --set-exit-if-changed lib test e2e` | フォーマットを確かめる（`dart format lib test e2e` で直す） |
| `flutter test` | 単体テストとウィジェットのテスト（題名の検証・保存・同期のサーバーとのやり取り・画面の操作と向き） |
| `dart run e2e/run.dart android` | Android の E2E（下の「E2E」） |
| `dart run e2e/run.dart ios` | iOS の E2E（macOS だけ） |

## E2E

`e2e/run.dart` が 1 回の中で次をして、最後に端末を止めます。端末を起動したままにはしません。

1. 同期のサーバー（`e2e/sync_server.dart`）を空いているポートで起動する
2. サーバーの場所を `--dart-define` で渡してアプリをビルドする。ビルドと端末を同時に動かさないよう、端末の起動の前にする（Gradle もビルドの後に残さない。`android/gradle.properties`）
3. 新しい端末を起動し、起動しきるのを状態で待つ
   - Android：AVD（`OKLOOM_ANDROID_AVD`、既定 `okloom-mobile`）のエミュレーターを、AVD に書かない読み取り専用（前の回のデータを持ち越さず、ほかの E2E と同時にも動かせる）で画面なしで起動し、`sys.boot_completed` を待つ。ポートは空いているものを選ぶ（`OKLOOM_ANDROID_EMULATOR_PORT` で決め打ちもできる）
   - iOS：シミュレーターを新しく作り（版はいちばん新しく動かせる機種がいちばん多いランタイム、機種はそこで動かせるいちばん新しい iPhone。`OKLOOM_IOS_RUNTIME`・`OKLOOM_IOS_DEVICE_TYPE` で決め打ちもできる）、`simctl bootstatus` で待つ。終わったら消す
   - 端末の言語と地域は英語（en_US）にする。権限のダイアログなど OS が出す文字が、動かす機械の言語によらず同じになり、フローのボタンの指定を 1 つの言語で書ける。iOS はシミュレーターを作るときに書き、起動の後に確かめる。Android は AVD の言語（`e2e/setup.sh` が作る AVD は en-US）を起動の後に確かめ、違えば止める
4. アプリを端末に入れる
5. Maestro で `e2e/flows/` のフローを動かす。フローはアプリを本物の利用者と同じように操作し、同期のサーバーの状態も確かめる

| フロー | 確かめること |
|---|---|
| `01_add_and_sync.yaml` | 起動・空の題名を断る・足したものがサーバーに届く |
| `02_offline.yaml` | 通信が切れたとき（サーバーが接続を切る）に帯を出して残し、つながってから再送すると届く |
| `03_permission.yaml` | 通知の権限を拒否・許可したとき（OS のダイアログが出ればそのボタンを押す） |
| `04_rotation.yaml` | 横向きで一覧と詳細を並べ、縦向きに戻しても入力中の文字が残る。同期の応答を止めている間（同期が遅いとき）に打った文字も、足した題名の後ろに付かず、同期の後も消えない |
| `05_restart.yaml` | アプリを止めて起動し直しても保存したものが残る |

Android の文字の入力（Maestro の `inputText`）は ASCII だけなので、フローの題名は英語にしています。

E2E のビルドは、アプリの同期の上限（`SYNC_TIMEOUT_SECONDS`、既定 10 秒）を 120 秒にします。遅い機械が止まりがちな間に、届いたはずの送信を「未送信」と判定しないためです。同期できなかった理由は端末のログに `flutter: 同期できません: …` と出ます。

アプリは最初の画面を描き終えると、題名に印（`first-frame`）を付けます。フローは起動のたびにこの印が出るまで待ってから操作します。描画のシェーダーのコンパイルが遅い端末では、画面の木ができても描けておらず、その間の操作の結果が画面に出ないためです。

証拠は `e2e-results/<OS>/`（git の対象外）に書きます。評価役が変更の証拠として見る想定です。

| 場所 | 中身 |
|---|---|
| `e2e-results/<OS>/junit.xml` | フローの結果（JUnit XML） |
| `e2e-results/<OS>/maestro/` | フローが撮ったスクリーンショット（PNG）と、Maestro の操作の記録（`debug/`） |
| `e2e-results/<OS>/server-state.json` | 終わったときの同期のサーバーの状態 |
| `e2e-results/android/device.log` | エミュレーターの起動の出力とカーネルの出力（`-show-kernel`） |
| `e2e-results/android/logcat.txt` | 起動から止めるまでの端末のログ（重さはすべて）。エミュレーターが adb を通さずに書くので、adb のつながりが切れても残る。adb で端末のログを流すと起動しきった直後に adb のつながりが切れることがあるので、adb では流さない（ルートの `docs/decisions.md`「M7 #259」） |
| `e2e-results/android/host-load.txt` | 手元の機械の負荷を 1 秒ごと（Linux は `vmstat -t`。CPU の列は `us sy id wa st gu` で、最後の `gu` は仮想機械（エミュレーター）の実行に使った割合。macOS は `vm_stat`） |
| `e2e-results/ios/host-load.txt` | 手元の機械（macOS）の負荷を 10 秒ごと（`top -l 0 -s 10`。CPU・メモリと、CPU を多く使うプロセス 10 個）。シミュレーターを作る前から止めるまで |
| `e2e-results/ios/host-log.txt` | 手元の macOS のログのうち、シミュレーターの描画を受け持つ `SimMetalHost`・CoreSimulator・プロセスの起動（`launchd`）・コード署名の確かめ・クラッシュの記録・カーネル（通信の行を除く）のもの。落ちたときだけ、シミュレーターを作ってからの分を保存されたログから読み出す（`log show`。流し続けるとログを配る処理が CPU を使い続けるため）。シミュレーターの中のログは Maestro の記録（`maestro/` の `logs/`）にある。CI でシミュレーターの部品が数十秒〜数分止まり E2E が落ちたことがあり、その間に手元で何が起きていたかを次に落ちたときに決めるため（ルートの `docs/decisions.md`「M7 #262」） |
| `e2e-results/android/device-stderr.log` | エミュレーターの標準エラー |
| `e2e-results/<OS>/maestro-output.txt` | Maestro の出力 |
| `e2e-results/android/adb-disconnect.txt` | Maestro が落ち、その間に端末のログ（`logcat.txt`）に adb のつながりが切れた行（`adbd: host-N: connection terminated`）があったときだけ。切断の行と、つながりが戻るのを待って落ちたフローだけを 1 回動かし直した結果。動かし直した回の記録は `junit-rerun.xml`・`maestro-rerun/`・`maestro-output-rerun.txt`。CI のエミュレーターは画面を撮る・アプリのデータを消す途中で、まれに adb のつながりを切って 1 秒足らずでつなぎ直し、その間の Maestro の呼び出しが落ちるため。切断がなければ動かし直さない（ルートの `docs/decisions.md`「M7 #313」） |
| `e2e-results/ios/apsd.txt` | シミュレーターの中のプッシュの部品（apsd）を止めた結果（`launchctl` の出力と、止まったか）。CI の macOS のランナーでは、apsd が Apple のプッシュのサーバーにつないでは切られるのを繰り返してランナーを混ませていたので、起動しきった後に止める。フローは端末の中だけの通知を使い、apsd は要らない（ルートの `docs/decisions.md`「M7 #262」） |
| `e2e-results/android/diagnosis.txt` | 落ちたときだけ。エミュレーターのプロセスが動いていたか・`adb devices -l`・各ログの末尾（同じ内容を標準エラーにも出す） |
| `e2e-results/ios/diagnosis.txt` | 落ちたときだけ。アプリの起動ごとに Metal のシェーダーのコンパイラー（`MTLCompilerService`）が応じるまでの遅れ（アプリはコンパイラーに何本かつなぐので、いちばん待ったもの）・Maestro のドライバー（XCTest）が最初の要求に応えた時間と、ドライバーが止まったか・手元の機械の負荷とシミュレーターの部品のプロセス・上の 2 つの記録の末尾（同じ内容を標準エラーにも出す。読み方は `e2e/ios_diagnosis.dart`） |
| `e2e-results/<OS>/driver-startup-timeout.txt` | Maestro のドライバーの準備が上限（`MAESTRO_DRIVER_STARTUP_TIMEOUT`、既定 600000 ミリ秒）に当たって止まったときだけ。上限と経った時間 |

環境変数 `OKLOOM_MOBILE_E2E_KEEP` にディレクトリを渡すと、終わったときに証拠と adb のサーバーのログを、その下の 1 回ごとのディレクトリ（`<OS>-<時刻>-<プロセス ID>-<pass か fail>`）に写します。一時的な場所で動かす検証ゲートと init の E2E の記録を CI に残すためのものです（ルートの `docs/decisions.md`「M7 #259」）。

Okloom の設定（`.okloom/config.json`）は、E2E を `e2e.platforms` に OS ごとに書きます。検証ゲートはこの機械で動かせる OS だけを動かし、動かせない OS（Windows と Linux の iOS など）は「未確認」として記録して、合格しても PR を人に回します。

## ファイル

| 場所 | 中身 |
|---|---|
| `lib/todo.dart` | ToDo・題名の検証・保存（`todos.json`）・同期のサーバーに送る処理 |
| `lib/app.dart` | 画面の状態（`TodoController`）と画面 |
| `lib/platform.dart` | OS に頼むこと（`MethodChannel`） |
| `lib/main.dart` | 起動 |
| `android/`・`ios/` | `flutter create` が作ったもの。`MainActivity.kt`・`AppDelegate.swift` と、通知の権限だけ足した |
| `test/` | 単体テストとウィジェットのテスト |
| `e2e/flows/` | E2E のフロー（`scripts/` はフローから同期のサーバーを操作する JavaScript） |
| `e2e/run.dart`・`e2e/sync_server.dart` | E2E を動かす道具と、同期のサーバー |
| `e2e/ios_diagnosis.dart` | iOS の E2E が落ちたときに、Maestro の記録からシミュレーターの部品の遅れとドライバーの様子を読み出す（テストは `test/ios_diagnosis_test.dart`） |
| `e2e/setup.sh` | E2E の道具（JDK・Flutter・Maestro・Android SDK と AVD）を、指定したディレクトリの下だけに版を固定して入れる（CI も使う） |
| `.okloom/config.json` | Okloom が読む設定。ベースブランチから読まれるので、作業中に書き換えても判定には効かない |

## 機能を足す候補（backlog）

Okloom に Issue として渡す候補です。どれも小さく、E2E で確かめられます。

- 消す：一覧の項目を横に払って消し、サーバーにも消したことを送る
- 絞り込み：一覧の上で「すべて・未完了・完了」を切り替える
- 期限：ToDo に期限の日付を付け、詳細に出す
