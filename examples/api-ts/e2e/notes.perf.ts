// 性能のテスト（Okloom の perf のコマンド）。メモを決まった数だけ作り、すべてを 1 回ずつ取得して消す。
// E2E のテストと同じ置き場所に置き、作業役が変えたら評価役が判定する。時間は Okloom が測る（wallMs）。
// ここではメモリの使用量と処理した数を、環境変数 OKLOOM_PERF_RESULT のファイルに JSON で書く。
// 渡されなければ標準出力に書く（手で動かすとき）
import { writeFileSync } from "node:fs";
import { createNoteStore } from "../src/notes.ts";

const NOTES = Number(process.env.PERF_NOTES ?? "5000");

const store = createNoteStore();
for (let i = 0; i < NOTES; i++) {
  store.create({ title: `メモ ${i}`, body: "本文".repeat(10) });
}
let found = 0;
for (let id = 1; id <= NOTES; id++) {
  if (store.get(id) !== undefined) found++;
}
const heapUsedBytes = process.memoryUsage().heapUsed;
for (let id = 1; id <= NOTES; id++) store.remove(id);
if (found !== NOTES || store.list().length !== 0) {
  console.error(`メモの数が合いません（取得 ${found}、残り ${store.list().length}）`);
  process.exit(1);
}

const result = `${JSON.stringify({ heapUsedBytes, operations: NOTES * 3 })}\n`;
const out = process.env.OKLOOM_PERF_RESULT;
if (out === undefined || out === "") process.stdout.write(result);
else writeFileSync(out, result);
