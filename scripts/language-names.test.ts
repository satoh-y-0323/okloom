/**
 * 言語ごとの知識がコードに戻っていないかの見張り（docs/decisions.md「#409」）。
 *
 * 言語と道具の知識は、出典付きのデータ（`packages/cli/packs/`）に置く。コードに、Node.js と Python 以外でよく使われる
 * 道具の名前が新しく出たら落とし、データに置けないかを考えてもらう。名前は、ふつうの単語と重ならないものだけにする
 * （`go`・`swift`・`make` は入れない）。コメントは見ない。どうしてもコードに要るなら、理由を書いて下の表に足す。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const DIRS = ["packages/cli/src", "plugin/lib"];

const NAMES =
  /\b(cargo|clippy|rustfmt|rustup|rustc|gofmt|golangci|goreleaser|gradlew?|mvnw?|maven|dotnet|nuget|msbuild|csproj|composer|phpunit|phpstan|rubocop|rspec|bundler|rubygems|xcodebuild|swiftlint|swiftpm|ktlint|detekt|sbt|scalafmt|elixir|hexpm|zig|cabal|ghcup|clang-format|cmake)\b/gi;

const PRODUCTION = "本番に触れる操作の守り。一覧を減らすと守りが弱くなる";
const SECRET = "作業役と評価役に読ませない、認証情報の置き場所の既定値（#441）";

/** コードに残してよいファイルと、その名前・理由 */
const ALLOWED: Readonly<Record<string, { names: readonly string[]; reason: string }>> = {
  "packages/cli/src/readiness.ts": {
    names: ["gradle"],
    reason: "スマホのアプリの E2E で、証拠に数えない作業の置き場所（M7 #235）",
  },
  "packages/cli/src/stack-detect.ts": {
    names: ["csproj", "gradle"],
    reason: "スマホとデスクトップのアプリの印（M7 #234・#235）",
  },
  "plugin/lib/config.ts": { names: ["cargo"], reason: SECRET },
  "packages/cli/src/config.ts": { names: ["cargo"], reason: SECRET },
  "plugin/lib/production-commands.ts": { names: ["gradle", "gradlew"], reason: PRODUCTION },
  "packages/cli/src/production-commands.ts": { names: ["gradle", "gradlew"], reason: PRODUCTION },
};

/** コメントを除く。文字列の中の `//`（URL）は残す */
function withoutComments(text: string): string {
  return text.replace(
    /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\/\*[\s\S]*?\*\/|(^|\s)\/\/[^\n]*/g,
    (_, literal: string | undefined, space: string | undefined) => literal ?? space ?? "",
  );
}

test("Node.js と Python 以外の道具の名前が、理由なしにコードに書かれていない", () => {
  const found: string[] = [];
  const used = new Map<string, Set<string>>();
  for (const dir of DIRS) {
    for (const name of readdirSync(join(root, dir))) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const path = `${dir}/${name}`.split(sep).join("/");
      const text = withoutComments(readFileSync(join(root, path), "utf8"));
      for (const match of text.matchAll(NAMES)) {
        const word = match[0].toLowerCase();
        used.set(path, (used.get(path) ?? new Set()).add(word));
        if (ALLOWED[path]?.names.includes(word) !== true) found.push(`${path}: ${word}`);
      }
    }
  }
  assert.deepEqual(
    [...new Set(found)],
    [],
    "言語や道具の名前は packages/cli/packs/ のデータに出典付きで置く。コードに要るなら、理由を ALLOWED に書く",
  );
  // 使わなくなった許可は消す
  for (const [path, { names }] of Object.entries(ALLOWED))
    for (const name of names) assert.ok(used.get(path)?.has(name), `${path} の ${name} はもうない`);
});
