import assert from "node:assert/strict";
import { test } from "node:test";
import { outcomeOfCase, parseJunit } from "./junit.ts";

test("入れ子の testsuite から、テストごとの結果を読む", () => {
  const cases = parseJunit(`<?xml version="1.0"?>
<testsuites><testsuite name="a"><testcase name="起動 &gt; 1 &#x5b; &#65;" classname="x > y"/>
<testsuite name="b"><testcase classname='c' name='二つ目'><failure message="a > b">x</failure></testcase>
<testcase name="三つ目"><error/></testcase><testcase name="四つ目"><skipped/></testcase></testsuite></testsuite></testsuites>`);
  assert.deepEqual(cases, [
    { name: "起動 > 1 [ A", outcome: "pass" },
    { name: "二つ目", outcome: "fail" },
    { name: "三つ目", outcome: "fail" },
    { name: "四つ目", outcome: "skipped" },
  ]);
});

test("出力の CDATA と注釈の中の文字は、結果に数えない", () => {
  const cases = parseJunit(
    '<testsuite><testcase name="a"><system-out><![CDATA[<failure></testcase>]]></system-out><!-- <failure/> --></testcase></testsuite>',
  );
  assert.deepEqual(cases, [{ name: "a", outcome: "pass" }]);
});

test("JUnit XML でないもの・途中で切れたものは読めないとする", () => {
  for (const text of [
    "",
    "ok",
    "<html></html>",
    '<testsuite><testcase name="a"/>',
    '<testsuite><testcase name="a"></testsuite>',
    "<testsuite><testcase/></testsuite>",
    "<testsuite/><testsuite/>",
  ]) {
    assert.equal(parseJunit(text), null, text);
  }
});

test("同じ名前のテストは、1 つでも落ちれば落ちたとする", () => {
  const cases = parseJunit(
    '<testsuite><testcase name="a"/><testcase name="a"><failure/></testcase><testcase name="b"/><testcase name="b"><skipped/></testcase><testcase name="c"/></testsuite>',
  );
  assert.ok(cases);
  assert.equal(outcomeOfCase(cases, "a"), "fail");
  assert.equal(outcomeOfCase(cases, "b"), "skipped");
  assert.equal(outcomeOfCase(cases, "c"), "pass");
  assert.equal(outcomeOfCase(cases, "ない"), null);
});
