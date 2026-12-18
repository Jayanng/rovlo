import { createServer } from "node:http";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { openDatabase } from "./db.js";
import { PushWorker } from "./push.js";

export { createApp } from "./app.js";

const config = loadConfig();

// Last line of defence: a stray rejected promise or thrown error
// outside a request is logged and the service keeps serving the
// ledger it holds, instead of one bad input ending the process
// for every shop at once. Request errors are shaped inside the
// app itself; this only catches what escapes it.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});
process.on("uncaughtException", (error) => {
  console.error("Uncaught exception:", error);
});

const server = createServer(createApp(config));

// The push sender worker drains the notification outbox and
// queues the weekly summary on its own interval, beside the
// request handlers. It reads the same database file through
// its own connection; a ledger write queues its notification
// in its own transaction and never waits on this worker. An
// in-memory database has no file to share, so no worker runs.
if (config.dbPath !== ":memory:") {
  const pushWorker = new PushWorker({ db: openDatabase(config.dbPath), config });
  pushWorker.start();
}

server.listen(config.port, () => {
  console.log(`rovlo-backend listening on port ${config.port}`);
});
