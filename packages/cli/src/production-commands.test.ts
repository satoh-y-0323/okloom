import assert from "node:assert/strict";
import { test } from "node:test";
import { productionCommandsIn, splitCommandLine } from "./production-commands.ts";

test("コマンドの文字列を、区切りと引用符を見てコマンドごとの語に分ける", () => {
  assert.deepEqual(splitCommandLine(`npm ci && FOO=1 npx wrangler "deploy" ; echo 'a b' | cat`), [
    { name: "npm", args: ["ci"] },
    { name: "FOO=1", args: ["npx", "wrangler", "deploy"] },
    { name: "echo", args: ["a b"] },
    { name: "cat", args: [] },
  ]);
});

test("本番に触れるコマンドを、起動するだけのコマンドの奥まで見分ける", () => {
  const hit = (text: string) => productionCommandsIn(text).map((h) => h.command);
  assert.deepEqual(hit("npm run build && npx wrangler deploy"), ["wrangler deploy"]);
  assert.deepEqual(hit("uv run --frozen cdk deploy"), ["cdk deploy"]);
  assert.deepEqual(hit("env AWS_PROFILE=prod aws s3 sync dist s3://site"), ["aws s3 sync"]);
  assert.deepEqual(hit("C:\\tools\\terraform.exe apply"), ["terraform apply"]);
  assert.deepEqual(hit("uv run pytest tests/e2e && sam local invoke Job"), []);
  assert.deepEqual(hit("aws --endpoint-url http://localhost:4566 dynamodb list-tables"), []);
  // 手元に見えても、手元のアドレスでなければ止める
  assert.equal(hit("aws --endpoint-url https://localhost.example.com s3 ls").length, 1);
});

test("wrangler の d1・kv・r2 の書き換えは --local のときだけ通す", () => {
  const hit = (text: string) => productionCommandsIn(text).length > 0;
  assert.equal(hit("wrangler d1 execute DB --local --file schema.sql"), false);
  assert.equal(hit("wrangler d1 execute DB --file schema.sql"), true);
  assert.equal(hit("wrangler d1 execute DB --local --remote --file schema.sql"), true);
  assert.equal(hit("wrangler d1 create db"), true);
  assert.equal(hit("wrangler kv namespace list"), false);
  assert.equal(hit("wrangler secret list"), false);
  assert.equal(hit("wrangler types"), false);
});

test("設定の production.deny は、語の並びの頭で当てる", () => {
  assert.equal(productionCommandsIn("kubectl apply -f x.yaml", ["kubectl apply"]).length, 1);
  assert.equal(productionCommandsIn("KUBECTL.EXE Apply -f x.yaml", ["kubectl apply"]).length, 1);
  assert.equal(productionCommandsIn("kubectl get pods", ["kubectl apply"]).length, 0);
});

test("スマホのストアへの提出・利用者に届く配布・実機への署名は止め、エミュレーターとシミュレーターは通す（M7 #235）", () => {
  const hit = (text: string) => productionCommandsIn(text).map((h) => h.command);
  assert.deepEqual(hit("bundle exec fastlane deliver --force"), ["fastlane deliver"]);
  assert.deepEqual(hit("fastlane run upload_to_play_store track:internal"), [
    "fastlane run upload_to_play_store",
  ]);
  assert.deepEqual(hit("fastlane test"), []);
  assert.deepEqual(hit("npx eas-cli build --profile e2e"), []);
  assert.equal(hit("eas update --branch production").length, 1);
  assert.deepEqual(hit("eas submit -p ios"), ["eas submit ios"]);
  assert.equal(hit("eas build --platform android --auto-submit").length, 1);
  assert.deepEqual(hit("eas build --platform android --local"), []);
  assert.equal(hit("xcrun altool --upload-app -f App.ipa -t ios").length, 1);
  assert.equal(hit("xcrun notarytool submit App.zip").length, 1);
  assert.deepEqual(hit("xcrun simctl boot 'iPhone 17'"), []);
  assert.equal(hit("firebase appdistribution:distribute app.apk").length, 1);
  assert.equal(hit("appcenter codepush release-react -a o/a").length, 1);
  assert.equal(hit("./gradlew :app:publishReleaseBundle").length, 1);
  assert.deepEqual(hit("./gradlew publishToMavenLocal assembleDebug"), []);
  assert.deepEqual(hit("gradlew.bat assembleDebug connectedAndroidTest"), []);
  assert.deepEqual(hit("flutter build apk --debug && maestro test .maestro"), []);
});

test("xtool は Apple の開発者アカウントと実機に触れる操作を止め、署名しないビルドは通す（M7 #235）", () => {
  const hit = (text: string) => productionCommandsIn(text).length > 0;
  assert.equal(hit("xtool auth login"), true);
  assert.equal(hit("xtool ds teams"), true);
  assert.equal(hit("xtool dev"), true);
  assert.equal(hit("xtool dev run"), true);
  assert.equal(hit("xtool dev build --sign"), true);
  assert.equal(hit("xtool install App.ipa"), true);
  assert.equal(hit("xtool dev build"), false);
  assert.equal(hit("xtool dev generate-xcode-project"), false);
  assert.equal(hit("xtool devices"), false);
});

test("デスクトップアプリの配布物の公開を止め、配布物を手元に作るだけのコマンドは通す（#309）", () => {
  const blocked = [
    "electron-builder --publish always",
    "npx electron-builder -p onTag --win",
    "npx electron-builder --mac -p onTagOrDraft",
    "electron-builder --publish=always",
    "electron-builder publish -f dist/app.dmg",
    "npx electron-forge publish",
    "npm exec electron-forge publish --from-dry-run",
    "snapcraft upload app.snap",
    "snapcraft release app 12 stable",
    "msstore publish ./app.msix",
    "msstore submission update 9N123 x.json",
    "wingetcreate submit manifests/",
    "wingetcreate update Org.App -u https://x/app.msi --submit",
    "dart run msix:publish",
    "flutter pub run msix:publish",
    "flutter_distributor release --name dev",
    "fastforge publish --path dist/app.zip --targets github",
    "briefcase publish",
    "gh release create v1.0.0 dist/app.dmg",
    "gh -R org/app release upload v1.0.0 dist/app.exe",
    "gh release edit v1.0.0 --draft=false",
    "gh release delete v1.0.0 --yes",
  ];
  for (const command of blocked)
    assert.equal(productionCommandsIn(command).length, 1, `止めるべき: ${command}`);
  const allowed = [
    "electron-builder",
    "npx electron-builder --publish never",
    "npx electron-builder -p never --mac",
    "electron-builder --win --x64",
    "npx electron-forge make",
    "npx electron-forge package",
    "npx electron-forge publish --dry-run",
    "npx tauri build",
    "cargo tauri build",
    "flutter build windows",
    "flutter build macos --release",
    "dart run msix:create",
    "flutter_distributor package --platform windows --targets exe",
    "pyinstaller app.spec",
    "briefcase build",
    "briefcase package",
    "snapcraft pack",
    "gh release list",
    "gh release view v1.0.0",
    "gh release download v1.0.0",
    "gh issue create --title release --body create",
    "gh pr view 12",
  ];
  for (const command of allowed)
    assert.deepEqual(productionCommandsIn(command), [], `通すべき: ${command}`);
  assert.match(
    productionCommandsIn("npx electron-builder -p always")[0]?.rule ?? "",
    /利用者の端末に届きます/,
  );
});
