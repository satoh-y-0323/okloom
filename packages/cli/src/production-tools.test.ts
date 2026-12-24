/**
 * 配置と公開の道具の一覧（production-tools.json）と、本番に触れるコマンドの判定（docs/decisions.md「#418」）。
 * 文字列の判定だけで、どの道具も起動しない。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { productionCommandsIn } from "./production-commands.ts";
import {
  judgeByTools,
  loadProductionTools,
  parseProductionTools,
  productionTools,
} from "./production-tools.ts";
import { MARKER_LANGUAGES } from "./project-markers.ts";
import { ALWAYS_BLOCKED, BLOCKED_BY_TOOLS, HARMLESS } from "./testing/production-cases.ts";

const passed = (commands: readonly string[]) =>
  commands.filter((c) => productionCommandsIn(c).length === 0);
const stopped = (commands: readonly string[]) =>
  commands.flatMap((c) => productionCommandsIn(c).map((h) => `${c} → ${h.command}`));

test("前から止まるコマンドは、起動のしかたを変えても、すべて止まるまま", () => {
  const all = Object.entries(ALWAYS_BLOCKED).flatMap(([name, rest]) =>
    rest.map((words) => `${name} ${words}`),
  );
  assert.ok(all.length > 400, `例が減っている: ${all.length}`);
  for (const prefix of ["", "npx ", "uv run ", "env A=1 ", "sudo -E "])
    assert.deepEqual(passed(all.map((c) => `${prefix}${c}`)), []);
});

test("クラスター・イメージ・パッケージ・ホスティング・構成管理の道具で、外の状態を変えるコマンドを止める", () => {
  assert.deepEqual(passed(BLOCKED_BY_TOOLS), []);
});

test("サンプルと CI のコマンド・読むだけのもの・手元で閉じたもの・script の名前は止めない", () => {
  assert.deepEqual(stopped(HARMLESS), []);
});

test("止めた理由から、何が止まり、代わりに何をするかが分かる", () => {
  const [hit] = productionCommandsIn("kubectl -n secret-ns apply -f x.yaml");
  assert.equal(hit?.command, "kubectl apply");
  assert.match(hit?.rule ?? "", /^kubectl apply はクラスターで動くものを変えます。/);
  assert.match(hit?.rule ?? "", /Okloom の外（人か利用者の CI\/CD）で行います/);
  assert.match(hit?.rule ?? "", /--dry-run=client/);
  assert.match(hit?.rule ?? "", /使い方ガイド/);
});

test("一覧の項目には出典があり、名前は重ならず、どの種類もそろっている", () => {
  const loaded = productionTools();
  assert.ok(loaded.ok);
  const { tools } = loaded.list;
  assert.equal(new Set(tools.map((t) => t.id)).size, tools.length);
  assert.deepEqual([...new Set(tools.map((t) => t.kind))].sort(), [
    "cluster",
    "config",
    "hosting",
    "image",
    "package",
  ]);
  for (const tool of tools) {
    assert.ok(tool.sources.length > 0, tool.id);
    for (const source of tool.sources) {
      assert.match(source.url, /^https:\/\//, tool.id);
      assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/, tool.id);
      assert.notEqual(source.title, "", tool.id);
    }
    // 止めうる道具だけを載せる
    assert.ok(
      tool.unknown === "stop" || (tool.stop ?? tool.stopUnless ?? tool.stopWhen) !== undefined,
      tool.id,
    );
    // 例のどれかで止まることを確かめている
    assert.ok(
      BLOCKED_BY_TOOLS.some((c) =>
        c.split(/[\s"']+/).some((w) => tool.commands.includes(w.replace(/^\.\/|@[^/]*$/g, ""))),
      ),
      `${tool.id} の止める例がない`,
    );
  }
});

test("印の一覧にある言語は、公式の公開のコマンドが止まるか、公開のコマンドがない", () => {
  const publish: Readonly<Record<string, string | null>> = {
    node: "npm publish",
    python: "twine upload dist/*",
    // モジュールは、バージョン管理のタグがそのまま公開になる（公開のコマンドがない）
    go: null,
    rust: "cargo publish",
    ruby: "gem push a.gem",
    maven: "mvn deploy",
    gradle: "gradle publish",
    // Packagist がリポジトリを読みにくる（公開のコマンドがない）
    php: null,
    elixir: "mix hex.publish",
    swift: "swift package-registry publish a.b 1.0.0",
    dart: "dart pub publish",
    dotnet: "dotnet nuget push a.nupkg",
  };
  for (const { id } of MARKER_LANGUAGES) {
    const command = publish[id];
    assert.notEqual(command, undefined, `${id} の公開のコマンドを確かめて、この表と一覧に足す`);
    if (typeof command === "string") assert.equal(productionCommandsIn(command).length, 1, id);
  }
});

test("一覧を読めないか、形が違えば、通さずに、確かめられないと理由に書いて止める", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "okloom-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "{");
  for (const file of [join(dir, "none.json"), broken]) {
    const loaded = loadProductionTools(file);
    assert.equal(loaded.ok, false);
    assert.match(judgeByTools("ls", [], loaded)?.rule ?? "", /確かめられません/);
  }
  const good = JSON.parse(
    readFileSync(new URL("./production-tools.json", import.meta.url), "utf8"),
  ) as { tools: Record<string, unknown>[] };
  assert.doesNotThrow(() => parseProductionTools(good));
  assert.throws(() => parseProductionTools({ ...good, tools: [] }), /tools/);
  assert.throws(() => parseProductionTools({ ...good, version: 2 }), /version/);
  for (const change of [
    { unknown: "ask" },
    { commands: [] },
    { effect: undefined },
    { stop: "apply" },
    { unless: [{}] },
    { stopWhen: [{ words: ["x"], when: [] }] },
  ])
    assert.throws(() =>
      parseProductionTools({ ...good, tools: [{ ...good.tools[0], ...change }] }),
    );
});

test("オプションの多いコマンドでも、読み方の数が増えすぎない", () => {
  const options = Array.from({ length: 400 }, (_, i) => `--o${i} publish`).join(" ");
  const start = productionCommandsIn(`docker run ${options} x`);
  assert.deepEqual(start, []);
  assert.equal(productionCommandsIn(`npm ${options} publish`).length, 1);
});
