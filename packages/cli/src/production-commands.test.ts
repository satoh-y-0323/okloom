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
