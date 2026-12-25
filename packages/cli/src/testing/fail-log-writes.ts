/**
 * 決めた文字列を含むログの書き込みを、ディスクがいっぱいのときと同じエラーで失敗させる（docs/decisions.md「#461」）。
 * createWriteStream が使う fs.write・fs.writev だけを差し替えるので、writeFileSync などで書く記録には影響しない。記録の
 * 書き込みは failRecordWrites で失敗させる。CLI を起動する E2E では、NODE_OPTIONS の --import で読み込み、環境変数
 * TEST_FAIL_LOG_WRITES に文字列を、TEST_FAIL_RECORD_WRITES に正規表現を渡す
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

type Callback = (error: NodeJS.ErrnoException | null, ...rest: unknown[]) => void;

/** 差し替えて、元に戻す関数を返す */
export function failLogWrites(marker: string): () => void {
  const original = { write: fs.write, writev: fs.writev };
  const replace = (name: "write" | "writev"): void => {
    const call = original[name] as unknown as (...args: unknown[]) => void;
    const replaced = (...args: unknown[]): void => {
      const data = args[1];
      const chunks = (Array.isArray(data) ? data : [data]) as (Buffer | string)[];
      if (!chunks.some((chunk) => Buffer.from(chunk as Buffer).includes(marker))) {
        call(...args);
        return;
      }
      const error = Object.assign(new Error(`ENOSPC: no space left on device, ${name}`), {
        code: "ENOSPC",
      });
      process.nextTick(args.at(-1) as Callback, error);
    };
    Object.assign(fs, { [name]: replaced });
  };
  replace("write");
  replace("writev");
  return () => void Object.assign(fs, original);
}

/** 正規表現に合う中身の、同期の書き込み（writeFileSync・writeSync）を失敗させ、元に戻す関数を返す */
export function failRecordWrites(pattern: RegExp): () => void {
  const original = { writeFileSync: fs.writeFileSync, writeSync: fs.writeSync };
  const replace = (name: "writeFileSync" | "writeSync"): void => {
    const call = original[name] as unknown as (...args: unknown[]) => unknown;
    const replaced = (...args: unknown[]): unknown => {
      if (typeof args[1] !== "string" || !pattern.test(args[1])) return call(...args);
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    };
    Object.assign(fs, { [name]: replaced });
  };
  replace("writeFileSync");
  replace("writeSync");
  // 名前で読み込んだ側にも効かせる
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, original);
    syncBuiltinESMExports();
  };
}

const { TEST_FAIL_LOG_WRITES: marker, TEST_FAIL_RECORD_WRITES: records } = process.env;
if (marker !== undefined && marker !== "") failLogWrites(marker);
if (records !== undefined && records !== "") failRecordWrites(new RegExp(records));
