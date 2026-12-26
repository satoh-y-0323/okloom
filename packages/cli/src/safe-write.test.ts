import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isLink } from "./real-path.ts";
import {
  appendInside,
  copyInside,
  createLockFile,
  freshDirInside,
  LogWriteError,
  linkInside,
  makeDirInside,
  openLog,
  realRoot,
  removeInside,
  UnsafePathError,
  writeInside,
  writeRecord,
} from "./safe-write.ts";

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "okloom-safe-write-")));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

let count = 0;
/** 書く場所と、その外（keep.txt がある） */
function place(): { readonly root: string; readonly outside: string; readonly keep: string } {
  const dir = join(base, String(++count));
  const root = join(dir, "root");
  const outside = join(dir, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside);
  const keep = join(outside, "keep.txt");
  writeFileSync(keep, "keep");
  return { root, outside, keep };
}

test("途中のディレクトリを作って書き、置き換えても一時ファイルを残さない", () => {
  const { root } = place();
  assert.equal(writeInside(root, "a/b/c.txt", "1"), join(root, "a", "b", "c.txt"));
  writeInside(root, join(root, "a", "b", "c.txt"), "2");
  assert.equal(readFileSync(join(root, "a", "b", "c.txt"), "utf8"), "2");
  assert.deepEqual(readdirSync(join(root, "a", "b")), ["c.txt"]);
  // 決めた場所がまだなければ作る
  writeInside(join(root, "new", "deep"), "x.txt", "3");
  assert.equal(readFileSync(join(root, "new", "deep", "x.txt"), "utf8"), "3");
});

test("途中か決めた場所そのものがリンクなら、中を指していても書かない", () => {
  const { root, outside } = place();
  symlinkSync(outside, join(root, "out"), "junction");
  mkdirSync(join(root, "real"));
  symlinkSync(join(root, "real"), join(root, "in"), "junction");
  for (const path of ["out/x.txt", "out/new/x.txt", "in/x.txt"]) {
    assert.throws(() => writeInside(root, path, "x"), UnsafePathError, path);
    assert.throws(() => makeDirInside(root, path), /リンク/, path);
    assert.throws(() => freshDirInside(root, path), /リンク/, path);
  }
  assert.throws(() => writeInside(join(root, "out"), "x.txt", "x"), /リンク/);
  assert.deepEqual(readdirSync(outside), ["keep.txt"]);
  assert.deepEqual(readdirSync(join(root, "real")), []);
  // 決めた場所より上のリンクと、利用者が指した場所のリンクには従う
  writeInside(join(root, "in", "sub"), "x.txt", "x");
  assert.equal(readFileSync(join(root, "real", "sub", "x.txt"), "utf8"), "x");
  assert.equal(realRoot(join(root, "in")), join(root, "real"));
});

test("途中がファイルなら書かず、決めた場所の外と、場所そのものも断る", () => {
  const { root } = place();
  writeFileSync(join(root, "file"), "f");
  assert.throws(() => writeInside(root, "file/x.txt", "x"), UnsafePathError);
  for (const path of ["../x.txt", "a/../../x.txt", ".", "", join(base, "x.txt")]) {
    assert.throws(() => writeInside(root, path, "x"), UnsafePathError, path);
  }
  assert.equal(readFileSync(join(root, "file"), "utf8"), "f");
  // 名前が .. で始まるだけのファイルは、中にある
  writeInside(root, "..x", "x");
  assert.ok(existsSync(join(root, "..x")));
});

test("書く先がリンクか、外からも見えるファイルなら、外の中身を変えずに置き換える", () => {
  const { root, outside, keep } = place();
  linkSync(keep, join(root, "hard"));
  symlinkSync(outside, join(root, "dir"), "junction");
  const names = ["hard", "dir"];
  try {
    symlinkSync(keep, join(root, "soft"), "file");
    symlinkSync(join(outside, "none.txt"), join(root, "dangling"), "file");
    names.push("soft", "dangling");
  } catch (error) {
    // Windows でファイルのシンボリックリンクを作る権限がない
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
  for (const name of names) {
    writeInside(root, name, "new");
    assert.equal(isLink(join(root, name)), false, name);
    assert.equal(readFileSync(join(root, name), "utf8"), "new", name);
  }
  assert.deepEqual(readdirSync(outside), ["keep.txt"]);
  assert.equal(readFileSync(keep, "utf8"), "keep");
});

test("書く先がディレクトリなら、何も変えずに失敗し、一時ファイルを残さない", () => {
  const { root } = place();
  mkdirSync(join(root, "dir"));
  assert.throws(() => writeInside(root, "dir", "x"));
  assert.deepEqual(readdirSync(root), ["dir"]);
});

test("前からあるファイルの権限を引き継ぐ", { skip: process.platform === "win32" }, () => {
  const { root } = place();
  writeFileSync(join(root, "run.sh"), "1");
  chmodSync(join(root, "run.sh"), 0o755);
  writeInside(root, "run.sh", "2");
  assert.equal(statSync(join(root, "run.sh")).mode & 0o777, 0o755);
});

test("写すのは、ふつうのファイルだけ", () => {
  const { root, outside, keep } = place();
  copyInside(root, "a/copy.txt", keep);
  assert.equal(readFileSync(join(root, "a", "copy.txt"), "utf8"), "keep");
  const link = join(root, "link");
  symlinkSync(outside, link, "junction");
  assert.throws(() => copyInside(root, "b", link), UnsafePathError);
  assert.throws(() => copyInside(root, "b", join(outside, "none")), UnsafePathError);
  assert.equal(existsSync(join(root, "b")), false);
});

test("空のディレクトリとログを用意するとき、前にあったリンクは、リンクだけを外す", async () => {
  const { root, outside, keep } = place();
  symlinkSync(outside, join(root, "evidence"), "junction");
  freshDirInside(root, "evidence");
  assert.deepEqual(readdirSync(join(root, "evidence")), []);
  writeInside(root, "evidence/old.txt", "old");
  freshDirInside(root, "evidence");
  assert.deepEqual(readdirSync(join(root, "evidence")), []);

  mkdirSync(join(root, "logs"));
  linkSync(keep, join(root, "logs", "check.log"));
  const log = openLog(join(root, "logs", "check.log"));
  log.end("log");
  await once(log, "close");
  assert.equal(readFileSync(join(root, "logs", "check.log"), "utf8"), "log");
  assert.deepEqual(readdirSync(outside), ["keep.txt"]);
  assert.equal(readFileSync(keep, "utf8"), "keep");
});

test("ほかのプログラムが開いたままでも、実行記録は書き終える。ほかの所では、書かずに理由を示して止まる", () => {
  const { root } = place();
  const file = join(root, "run.json");
  writeFileSync(file, "old");
  const fd = openSync(file, "r");
  try {
    if (process.platform === "win32") {
      assert.throws(
        () => writeInside(root, "run.json", "new"),
        /開いているので、書かずに止めました/,
      );
      assert.equal(readFileSync(file, "utf8"), "old");
      assert.deepEqual(readdirSync(root), ["run.json"]);
    }
    writeRecord(root, "run.json", "new");
    assert.equal(readFileSync(file, "utf8"), "new");
    if (process.platform === "win32") {
      // 別の名前でも見えるファイルには、記録でも直接は書かない
      linkSync(file, join(root, "other"));
      assert.throws(() => writeRecord(root, "run.json", "newer"), UnsafePathError);
      assert.equal(readFileSync(join(root, "other"), "utf8"), "new");
      rmSync(join(root, "other"));
    }
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.deepEqual(readdirSync(root), ["run.json"]);
});

/** node:fs の関数を 1 つ、body の間だけ差し替える */
function patched(name: "writeFileSync" | "renameSync", by: () => void, body: () => void): void {
  const original = fs[name];
  Object.assign(fs, {
    [name]: (...args: never[]) => {
      (original as (...a: never[]) => void)(...args);
      Object.assign(fs, { [name]: original });
      syncBuiltinESMExports();
      by();
    },
  });
  syncBuiltinESMExports();
  try {
    body();
  } finally {
    Object.assign(fs, { [name]: original });
    syncBuiltinESMExports();
  }
}

test("書いている間に途中のディレクトリが別のものに替わったら、書いたものを残さずに止まる", () => {
  for (const name of ["writeFileSync", "renameSync"] as const) {
    const { root, outside } = place();
    const dir = join(root, "a");
    mkdirSync(dir);
    // 書いたものごと、ディレクトリの先が別の場所になる
    const swap = (): void => {
      renameSync(dir, join(outside, "moved"));
      symlinkSync(join(outside, "moved"), dir, "junction");
    };
    patched(name, swap, () => {
      assert.throws(() => writeInside(root, "a/x.txt", "x"), /別のものに替わった/, name);
    });
    assert.deepEqual(readdirSync(join(outside, "moved")), [], name);
  }
});

test("書き込みも許さないプログラムが開いている間は、実行記録の置き換えと直接の書き込みをくり返す", {
  skip: process.platform !== "win32",
}, () => {
  const { root } = place();
  const file = join(root, "run.json");
  writeFileSync(file, "old");
  const originals = { renameSync: fs.renameSync, copyFileSync: fs.copyFileSync };
  /** opens 回目の直接の書き込みの後に、相手がファイルを閉じる。閉じないなら null */
  const held = (opens: number | null, body: () => void): number => {
    let copies = 0;
    const refuse = (code: string): never => {
      throw Object.assign(new Error(code), { code });
    };
    fs.renameSync = (...args) =>
      opens === null || copies < opens ? refuse("EPERM") : originals.renameSync(...args);
    fs.copyFileSync = () => {
      copies += 1;
      refuse("EBUSY");
    };
    syncBuiltinESMExports();
    try {
      body();
    } finally {
      Object.assign(fs, originals);
      syncBuiltinESMExports();
    }
    return copies;
  };
  assert.equal(
    held(3, () => writeRecord(root, "run.json", "new")),
    3,
  );
  assert.equal(readFileSync(file, "utf8"), "new");
  held(null, () =>
    assert.throws(
      () => writeRecord(root, "run.json", "newer"),
      /開いているので、書かずに止めました/,
    ),
  );
  assert.equal(readFileSync(file, "utf8"), "new");
  assert.deepEqual(readdirSync(root), ["run.json"]);
});

test("書いた一時ファイルが、決めた場所にふつうのファイルとしてなければ、置き換えずに止まる", () => {
  const { root } = place();
  const file = writeInside(root, "x.txt", "前");
  const temporary = (): string => {
    const name = readdirSync(root).find((entry) => entry.endsWith(".tmp"));
    assert.ok(name);
    return join(root, name);
  };
  const changes = [
    (): void => rmSync(temporary()),
    (): void => {
      const path = temporary();
      rmSync(path);
      symlinkSync(base, path, "junction");
    },
  ];
  for (const change of changes) {
    patched("writeFileSync", change, () => {
      assert.throws(() => writeInside(root, "x.txt", "後"), UnsafePathError);
    });
    assert.equal(readFileSync(file, "utf8"), "前");
  }
});

test("ログの置き場所を一時ディレクトリの中に作れば、一時ディレクトリがリンクでも開ける", async () => {
  const { root, outside } = place();
  symlinkSync(outside, join(root, "tmp"), "junction");
  mkdirSync(join(root, "tmp", "scratch"));
  const log = openLog(join(root, "tmp", "scratch", "logs", "1.log"));
  log.end("log");
  await once(log, "close");
  assert.equal(readFileSync(join(outside, "scratch", "logs", "1.log"), "utf8"), "log");
});

test("書き足すのは、前からあるふつうのファイルだけ", () => {
  const { root, outside, keep } = place();
  assert.equal(appendInside(root, "a.txt", "1"), false);
  assert.equal(existsSync(join(root, "a.txt")), false);
  writeInside(root, "a.txt", "1");
  assert.equal(appendInside(root, "a.txt", "2"), true);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "12");
  linkSync(keep, join(root, "hard"));
  symlinkSync(outside, join(root, "out"), "junction");
  assert.equal(appendInside(root, "hard", "x"), false);
  assert.equal(appendInside(root, "out", "x"), false);
  assert.throws(() => appendInside(root, "out/keep.txt", "x"), UnsafePathError);
  assert.equal(readFileSync(keep, "utf8"), "keep");
});

test("リンクを戻すとき、いまあるものだけを置き換える", () => {
  const { root, outside } = place();
  writeInside(root, "link", "file");
  for (let round = 0; round < 2; round += 1) {
    linkInside(root, "link", outside, "junction");
    assert.equal(isLink(join(root, "link")), true);
  }
  assert.deepEqual(readdirSync(outside), ["keep.txt"]);
});

test("消すのは、途中にリンクのない中のファイルだけ。リンクは、リンクだけを消す", () => {
  const { root, outside, keep } = place();
  symlinkSync(outside, join(root, "out"), "junction");
  assert.throws(() => removeInside(root, "out/keep.txt"), UnsafePathError);
  assert.throws(() => removeInside(root, keep), UnsafePathError);
  linkSync(keep, join(root, "hard"));
  removeInside(root, "hard");
  removeInside(root, "none/x.txt");
  assert.deepEqual(readdirSync(root), ["out"]);
  assert.equal(readFileSync(keep, "utf8"), "keep");
});

test("書いている途中で止められても、前の中身か新しい中身のどちらかが読める", async () => {
  const { root } = place();
  const file = join(root, "run.json");
  const text = (n: number): string => JSON.stringify({ n, fill: String(n % 10).repeat(200_000) });
  writeFileSync(file, text(0));
  const script = `
    const { writeInside } = await import(${JSON.stringify(new URL("./safe-write.ts", import.meta.url).href)});
    for (let n = 1; ; n += 1) {
      writeInside(${JSON.stringify(root)}, "run.json",
        JSON.stringify({ n, fill: String(n % 10).repeat(200_000) }));
      if (n === 3) process.stdout.write("writing");
    }`;
  for (let round = 0; round < 5; round += 1) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const closed = once(child, "close");
    await once(child.stdout, "data");
    child.kill("SIGKILL");
    await closed;
    const read = JSON.parse(readFileSync(file, "utf8")) as { n: number; fill: string };
    assert.equal(read.fill, String(read.n % 10).repeat(200_000));
  }
});

test("印のファイル：書き切れなければ、印も開いたままの口も残さず、もとの理由を投げる（#461）", () => {
  const { root } = place();
  const path = join(root, "merge.lock");
  const original = { writeSync: fs.writeSync, closeSync: fs.closeSync, unlinkSync: fs.unlinkSync };
  const closed: number[] = [];
  const patch = (over: Partial<typeof fs>): void => {
    Object.assign(fs, over);
    syncBuiltinESMExports();
  };
  try {
    patch({
      writeSync: ((fd: number, text: string) =>
        original.writeSync(fd, text.slice(0, 1))) as typeof fs.writeSync,
      closeSync: (fd) => {
        closed.push(fd);
        original.closeSync(fd);
      },
    });
    assert.throws(() => createLockFile(path, "持ち主"), /順番の印（merge\.lock）.*9 バイトのうち/);
    assert.equal(closed.length, 1);
    assert.equal(existsSync(path), false);
    // 後始末も失敗したとき
    patch({
      writeSync: () => {
        throw Object.assign(new Error("full"), { code: "ENOSPC" });
      },
      unlinkSync: () => {
        throw new Error("消せない");
      },
    });
    assert.throws(
      () => createLockFile(path, "持ち主"),
      (error) => error instanceof LogWriteError && /ENOSPC/.test(error.message),
    );
    assert.equal(closed.length, 2);
  } finally {
    patch(original);
  }
  rmSync(path);
  createLockFile(path, "持ち主");
  assert.equal(readFileSync(path, "utf8"), "持ち主");
  assert.throws(() => createLockFile(path, "次"), { code: "EEXIST" });
});
