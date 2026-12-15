import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describedE2eCommands,
  type ProbeRun,
  platformAvailability,
  platformCommands,
  probePlatform,
} from "./mobile-platforms.ts";

/** 道具ごとの終了コードと出力を決めた偽物。表にない道具は起動できない（null） */
function tools(table: Record<string, { status: number; stdout?: string }>): ProbeRun {
  return (command, args) => {
    const entry = table[[command, ...args].join(" ")];
    return entry === undefined
      ? { status: null, stdout: "" }
      : { status: entry.status, stdout: entry.stdout ?? "" };
  };
}

const IOS_RUNTIMES =
  "== Runtimes ==\niOS 27.2 (27.2 - 24B8117) - com.apple.CoreSimulator.SimRuntime.iOS-27-2\n";

test("iOS は macOS で simctl が iOS のランタイムを返すときだけ動かせる（M7 #235）", () => {
  const ok = tools({ "xcrun simctl list runtimes": { status: 0, stdout: IOS_RUNTIMES } });
  assert.equal(probePlatform("ios", { os: "darwin", run: ok }), null);
  assert.match(probePlatform("ios", { os: "linux", run: ok }) ?? "", /macOS でだけ/);
  assert.match(probePlatform("ios", { os: "win32", run: ok }) ?? "", /macOS でだけ/);
  assert.match(probePlatform("ios", { os: "darwin", run: tools({}) }) ?? "", /Xcode が入って/);
  assert.match(
    probePlatform("ios", {
      os: "darwin",
      run: tools({ "xcrun simctl list runtimes": { status: 69 } }),
    }) ?? "",
    /終了コード 69/,
  );
  assert.match(
    probePlatform("ios", {
      os: "darwin",
      run: tools({ "xcrun simctl list runtimes": { status: 0, stdout: "== Runtimes ==\n" } }),
    }) ?? "",
    /ランタイムが入っていません/,
  );
});

test("Android は adb があり、エミュレーターの仮想化が使えるときだけ動かせる（M7 #235）", () => {
  const ok = tools({ "adb version": { status: 0 }, "emulator -accel-check": { status: 0 } });
  for (const os of ["linux", "darwin", "win32"] as const)
    assert.equal(probePlatform("android", { os, run: ok }), null, os);
  assert.match(probePlatform("android", { os: "linux", run: tools({}) }) ?? "", /adb/);
  const noAccel = tools({ "adb version": { status: 0 }, "emulator -accel-check": { status: 1 } });
  assert.match(probePlatform("android", { os: "linux", run: noAccel }) ?? "", /KVM/);
  assert.match(
    probePlatform("android", { os: "win32", run: noAccel }) ?? "",
    /ハイパーバイザー プラットフォーム/,
  );
  assert.match(
    probePlatform("android", { os: "linux", run: tools({ "adb version": { status: 0 } }) }) ?? "",
    /emulator を起動できません/,
  );
});

const config = {
  e2e: {
    commands: ["npm run e2e:web"],
    evidence: ["e2e-results"],
    tests: [],
    platforms: {
      android: { commands: ["dart run tool/e2e.dart android"] },
      ios: { commands: ["dart run tool/e2e.dart ios"] },
    },
  },
};

test("設定の OS を、この機械で動かせるものと未確認に分け、動かせる OS のコマンドだけを並べる（M7 #235）", () => {
  const linux = platformAvailability(config, {
    env: {},
    os: "linux",
    run: tools({ "adb version": { status: 0 }, "emulator -accel-check": { status: 0 } }),
  });
  assert.deepEqual(linux.available, ["android"]);
  assert.deepEqual(
    linux.unverified.map((u) => u.platform),
    ["ios"],
  );
  assert.deepEqual(platformCommands(config, linux.available), ["dart run tool/e2e.dart android"]);
  assert.deepEqual(platformAvailability({ e2e: { ...config.e2e, platforms: {} } }), {
    available: [],
    unverified: [],
  });
});

test("環境変数 OKLOOM_MOBILE_PLATFORMS で、道具を確かめずに動かす OS を決める（M7 #235）", () => {
  const never: ProbeRun = () => {
    throw new Error("道具を動かさないはず");
  };
  const both = platformAvailability(config, {
    env: { OKLOOM_MOBILE_PLATFORMS: "ios, Android" },
    run: never,
  });
  assert.deepEqual(both.available, ["android", "ios"]);
  const none = platformAvailability(config, {
    env: { OKLOOM_MOBILE_PLATFORMS: "none" },
    run: never,
  });
  assert.deepEqual(none.available, []);
  assert.match(none.unverified[0]?.reason ?? "", /OKLOOM_MOBILE_PLATFORMS/);
});

test("作業役に見せる E2E のコマンドには、OS ごとのものに OS を添える（M7 #235）", () => {
  assert.deepEqual(describedE2eCommands(config), [
    "npm run e2e:web",
    "dart run tool/e2e.dart android（Android の E2E。検証ゲートは、この機械で Android を動かせるときだけ動かす）",
    "dart run tool/e2e.dart ios（iOS の E2E。検証ゲートは、この機械で iOS を動かせるときだけ動かす）",
  ]);
});
