import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { createTaskStore } from "./tasks.ts";

const port = Number(process.env.PORT ?? 3000);

createServer(createApp(createTaskStore())).listen(port, () => {
  console.log(`タスク一覧: http://localhost:${port}`);
});
