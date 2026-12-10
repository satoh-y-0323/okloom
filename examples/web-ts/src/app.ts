import type { IncomingMessage, ServerResponse } from "node:http";
import type { TaskStore } from "./tasks.ts";
import { renderPage } from "./views.ts";

const MAX_BODY_BYTES = 10_000;

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) throw new Error("body too large");
  }
  return new URLSearchParams(body);
}

function send(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, { "content-type": `${contentType}; charset=utf-8` });
  res.end(body);
}

function redirectHome(res: ServerResponse): void {
  res.writeHead(303, { location: "/" });
  res.end();
}

/** リクエストを処理する関数を返す。node:http の createServer にそのまま渡せる。 */
export function createApp(store: TaskStore) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/") {
      send(res, 200, "text/html", renderPage(store.list()));
      return;
    }

    if (method === "GET" && url.pathname === "/api/tasks") {
      send(res, 200, "application/json", JSON.stringify(store.list()));
      return;
    }

    if (method === "POST" && url.pathname === "/tasks") {
      let form: URLSearchParams;
      try {
        form = await readForm(req);
      } catch {
        send(res, 413, "text/plain", "Payload Too Large");
        return;
      }
      const title = form.get("title") ?? "";
      const result = store.add(title);
      if (!result.ok) {
        send(res, 400, "text/html", renderPage(store.list(), { error: result.error, title }));
        return;
      }
      redirectHome(res);
      return;
    }

    const rename = /^\/tasks\/(\d+)\/rename$/.exec(url.pathname);
    if (method === "POST" && rename !== null) {
      let form: URLSearchParams;
      try {
        form = await readForm(req);
      } catch {
        send(res, 413, "text/plain", "Payload Too Large");
        return;
      }
      const id = Number(rename[1]);
      const title = form.get("title") ?? "";
      const result = store.rename(id, title);
      if (!result.ok) {
        if (result.reason === "not-found") {
          send(res, 404, "text/plain", "Not Found");
          return;
        }
        send(
          res,
          400,
          "text/html",
          renderPage(store.list(), { error: result.error, editing: { id, title } }),
        );
        return;
      }
      redirectHome(res);
      return;
    }

    const action = /^\/tasks\/(\d+)\/(toggle|delete)$/.exec(url.pathname);
    if (method === "POST" && action !== null) {
      const id = Number(action[1]);
      const found = action[2] === "toggle" ? store.toggle(id) : store.remove(id);
      if (!found) {
        send(res, 404, "text/plain", "Not Found");
        return;
      }
      redirectHome(res);
      return;
    }

    send(res, 404, "text/plain", "Not Found");
  };
}
