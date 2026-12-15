import { createApp } from "./app.ts";
import { createNoteStore } from "./notes.ts";

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "localhost";

const app = createApp({
  store: createNoteStore(process.env.DATA_FILE || undefined),
  apiKey: process.env.API_KEY || undefined,
});

const address = await app.listen({ port, host });
// E2E はこの行を待って、実際のポート（PORT=0 のとき）を読む
console.log(`メモの API: ${address}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
