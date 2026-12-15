import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { NoteInput, NoteStore } from "./notes.ts";

export type AppOptions = {
  store: NoteStore;
  /** 書き換え（POST・DELETE）に要る API キー。渡さなければ書き換えはすべて 401 */
  apiKey?: string | undefined;
};

/** エラーの応答はすべてこの形にする */
export type ErrorBody = { error: { code: string; message: string } };

function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}

const noteSchema = {
  type: "object",
  required: ["id", "title", "body"],
  properties: {
    id: { type: "integer" },
    title: { type: "string" },
    body: { type: "string" },
  },
} as const;

const idParams = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: "^[1-9][0-9]{0,8}$" } },
} as const;

function sameKey(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Authorization: Bearer <API キー> を確かめる。合わなければ 401 を返して false */
function authorize(
  request: FastifyRequest,
  reply: FastifyReply,
  apiKey: string | undefined,
): boolean {
  const header = request.headers.authorization ?? "";
  const match = /^Bearer (.+)$/.exec(header);
  if (apiKey === undefined || match?.[1] === undefined || !sameKey(match[1], apiKey)) {
    void reply
      .code(401)
      .header("www-authenticate", "Bearer")
      .send(errorBody("unauthorized", "API キーが正しくありません"));
    return false;
  }
  return true;
}

/** メモの API。ルーティングと入力の形の検証はここ、中身の検証と保存は notes.ts */
export function createApp(options: AppOptions): FastifyInstance {
  // 型の変換と余計な項目の除去をしない（{"title": 1} や知らない項目は 400 にする）。パスの id は文字列で受けて数にする
  const app = Fastify({
    logger: false,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  const { store, apiKey } = options;

  app.setErrorHandler((error: { statusCode?: number; message: string }, _request, reply) => {
    const status = error.statusCode ?? 500;
    if (status === 400) {
      return reply.code(400).send(errorBody("invalid_request", error.message));
    }
    if (status === 415) {
      return reply
        .code(415)
        .send(errorBody("unsupported_media_type", "本文は application/json にしてください"));
    }
    return reply.code(500).send(errorBody("internal", "サーバーの内部でエラーが起きました"));
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send(errorBody("not_found", `${request.method} ${request.url} はありません`)),
  );

  app.get("/health", async () => ({ status: "ok" }));

  app.get(
    "/notes",
    {
      schema: {
        response: {
          200: {
            type: "object",
            required: ["notes"],
            properties: { notes: { type: "array", items: noteSchema } },
          },
        },
      },
    },
    async () => ({ notes: store.list() }),
  );

  app.get<{ Params: { id: string } }>(
    "/notes/:id",
    { schema: { params: idParams, response: { 200: noteSchema } } },
    async (request, reply) => {
      const note = store.get(Number(request.params.id));
      if (note === undefined) {
        return reply
          .code(404)
          .send(errorBody("not_found", `メモ ${request.params.id} はありません`));
      }
      return note;
    },
  );

  app.post<{ Body: NoteInput; Headers: { "idempotency-key"?: string } }>(
    "/notes",
    {
      schema: {
        body: {
          type: "object",
          required: ["title"],
          additionalProperties: false,
          properties: { title: { type: "string" }, body: { type: "string" } },
        },
        response: { 200: noteSchema, 201: noteSchema },
      },
    },
    async (request, reply) => {
      if (!authorize(request, reply, apiKey)) return reply;
      const key = request.headers["idempotency-key"];
      const result = store.create(request.body, key === "" ? undefined : key);
      switch (result.kind) {
        case "created":
          return reply.code(201).header("location", `/notes/${result.note.id}`).send(result.note);
        case "replayed":
          return reply.code(200).header("location", `/notes/${result.note.id}`).send(result.note);
        case "invalid":
          return reply.code(400).send(errorBody("invalid_request", result.message));
        case "conflict":
          return reply.code(409).send(errorBody("idempotency_conflict", result.message));
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/notes/:id",
    { schema: { params: idParams } },
    async (request, reply) => {
      if (!authorize(request, reply, apiKey)) return reply;
      if (!store.remove(Number(request.params.id))) {
        return reply
          .code(404)
          .send(errorBody("not_found", `メモ ${request.params.id} はありません`));
      }
      return reply.code(204).send();
    },
  );

  return app;
}
