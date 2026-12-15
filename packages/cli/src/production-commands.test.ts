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
