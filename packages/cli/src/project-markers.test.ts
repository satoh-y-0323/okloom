import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEPENDENCY_TOOLS,
  groupMarkerLanguageOf,
  hasUnknownLanguage,
  MARKER_LANGUAGES,
  markerLanguageOf,
  nestedProjectDirs,
} from "./project-markers.ts";
import type { Project } from "./stack.ts";

const base: Project = {
  path: ".",
  stacks: [],
  databases: [],
  cloud: [],
  desktop: [],
  mobile: [],
  workspaces: [],
  unsupported: [],
};

test("印のデータは、どの言語にも https の出典と取得日があり、ID と印が重ならない", () => {
  const ids = MARKER_LANGUAGES.map((l) => l.id);
  assert.equal(new Set(ids).size, ids.length);
  const names = MARKER_LANGUAGES.flatMap((l) => [...l.markers, ...l.groupMarkers]);
  assert.equal(new Set(names).size, names.length);
  const files = [...MARKER_LANGUAGES, ...DEPENDENCY_TOOLS].flatMap((l) => l.dependencyFiles);
  assert.equal(new Set(files).size, files.length);
  for (const language of [...MARKER_LANGUAGES, ...DEPENDENCY_TOOLS]) {
    assert.ok(language.dependencyFiles.length > 0, language.id);
    assert.ok(language.sources.length > 0, language.id);
    for (const source of language.sources) {
      assert.match(source.url, /^https:\/\//);
      assert.match(source.retrievedAt, /^\d{4}-\d{2}-\d{2}$/);
    }
  }
});

test("どの言語にも、プロジェクトの印かまとめの印がある", () => {
  for (const language of MARKER_LANGUAGES)
    assert.ok(language.markers.length + language.groupMarkers.length > 0, language.id);
});

test("印の名前は、ワイルドカードも含めてファイルの名前の全体に当てる", () => {
  assert.equal(markerLanguageOf("package.json"), "node");
  assert.equal(markerLanguageOf("my.package.json"), null);
  assert.equal(markerLanguageOf("App.csproj"), "dotnet");
  assert.equal(markerLanguageOf("App.csproj.bak"), null);
  assert.equal(groupMarkerLanguageOf("All.slnx"), "dotnet");
  assert.equal(
    markerLanguageOf("build.zig"),
    null,
    "一覧にない言語の印は null（断る理由にはしない）",
  );
});

test("hasUnknownLanguage：知識のある言語だけなら false。印が 1 つもないプロジェクトは true", () => {
  const python = { ecosystem: "python" } as Project["stacks"][number];
  assert.equal(hasUnknownLanguage(base), true);
  assert.equal(hasUnknownLanguage({ ...base, stacks: [python] }), false);
  assert.equal(hasUnknownLanguage({ ...base, stacks: [python], unsupported: ["go.mod"] }), true);
});

test("nestedProjectDirs：まとめた部品は除き、知識のある言語の部品は今までどおり別のものとみなす", () => {
  const files = ["go.work", "a/go.mod", "b/go.mod", "web/package.json"];
  assert.deepEqual([...nestedProjectDirs(files, ".")].sort(), ["a", "b", "web"]);
  assert.deepEqual([...nestedProjectDirs(files, ".", ["a", "web"])].sort(), ["b", "web"]);
});
