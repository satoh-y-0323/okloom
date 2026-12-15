import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 値を伏せるヘッダー（証拠に秘密を残さない） */
const SECRET_HEADERS = new Set(["authorization", "cookie", "set-cookie", "x-api-key"]);

type HarHeader = { name: string; value: string };

type HarEntry = {
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    headers: HarHeader[];
    queryString: HarHeader[];
    cookies: [];
    headersSize: -1;
    bodySize: number;
    postData?: { mimeType: string; text: string };
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    headers: HarHeader[];
    cookies: [];
    content: { size: number; mimeType: string; text: string };
    redirectURL: string;
    headersSize: -1;
    bodySize: number;
  };
  cache: Record<string, never>;
  timings: { send: number; wait: number; receive: number };
};

function headerList(headers: Headers): HarHeader[] {
  return [...headers.entries()].map(([name, value]) => ({
    name,
    value: SECRET_HEADERS.has(name.toLowerCase()) ? "[REDACTED]" : value,
  }));
}

export type Recorder = {
  /** fetch と同じ形でリクエストを送り、リクエストと応答を記録する */
  readonly fetch: (url: string, init?: RequestInit) => Promise<Response>;
  /** 記録を HAR 1.2 の形でファイルに書く */
  readonly write: (file: string) => void;
};

/** リクエストと応答を HAR（HTTP Archive）で記録する。E2E の証拠にする */
export function createRecorder(): Recorder {
  const entries: HarEntry[] = [];
  return {
    async fetch(url, init = {}) {
      const started = new Date();
      const startedMs = performance.now();
      const response = await fetch(url, init);
      const text = await response.text();
      const time = Math.round(performance.now() - startedMs);
      const requestHeaders = new Headers(init.headers);
      const body = typeof init.body === "string" ? init.body : undefined;
      const parsed = new URL(url);
      entries.push({
        startedDateTime: started.toISOString(),
        time,
        request: {
          method: init.method ?? "GET",
          url,
          httpVersion: "HTTP/1.1",
          headers: headerList(requestHeaders),
          queryString: [...parsed.searchParams.entries()].map(([name, value]) => ({
            name,
            value,
          })),
          cookies: [],
          headersSize: -1,
          bodySize: body === undefined ? 0 : Buffer.byteLength(body),
          ...(body === undefined
            ? {}
            : {
                postData: {
                  mimeType: requestHeaders.get("content-type") ?? "",
                  text: body,
                },
              }),
        },
        response: {
          status: response.status,
          statusText: response.statusText,
          httpVersion: "HTTP/1.1",
          headers: headerList(response.headers),
          cookies: [],
          content: {
            size: Buffer.byteLength(text),
            mimeType: response.headers.get("content-type") ?? "",
            text,
          },
          redirectURL: response.headers.get("location") ?? "",
          headersSize: -1,
          bodySize: Buffer.byteLength(text),
        },
        cache: {},
        timings: { send: 0, wait: time, receive: 0 },
      });
      // 本文は読み終えたので、呼んだ側が読めるように作り直す
      return new Response(response.status === 204 ? null : text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    },
    write(file) {
      mkdirSync(dirname(file), { recursive: true });
      const har = {
        log: {
          version: "1.2",
          creator: { name: "okloom-example-api-ts e2e", version: "1" },
          entries,
        },
      };
      writeFileSync(file, `${JSON.stringify(har, null, 2)}\n`);
    },
  };
}
