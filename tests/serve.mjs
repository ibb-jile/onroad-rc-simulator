// Místní server pro zkoušku hry proti API: node tests/serve.mjs <port>
// Předává /api/stats/* handlerům, databáze podle STATS_TEST_DATABASE_URL nebo STATS_TEST_DOCKER=1 (viz tests/dbenv.mjs).
// Token pro přehled a úklid: STATS_ADMIN_TOKEN a CRON_SECRET z prostředí, jinak "test-admin" a "test-cron".
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { setupDb } from "./dbenv.mjs";
import drive from "../api/stats/drive.js";
import del from "../api/stats/delete.js";
import overview from "../api/stats/overview.js";
import cleanup from "../api/stats/cleanup.js";
import tracks from "../api/stats/tracks.js";

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("Použití: node tests/serve.mjs <port>");
  process.exit(2);
}
const db = await setupDb();
if (!db) {
  console.error("Nastav STATS_TEST_DATABASE_URL (testovací větev Neonu) nebo STATS_TEST_DOCKER=1.");
  process.exit(2);
}
process.env.STATS_ADMIN_TOKEN ||= "test-admin";
process.env.CRON_SECRET ||= "test-cron";

const routes = { "/api/stats/drive": drive, "/api/stats/delete": del, "/api/stats/overview": overview, "/api/stats/cleanup": cleanup, "/api/stats/tracks": tracks };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const h = routes[url.pathname];
  if (!h) {
    res.writeHead(404, { "content-type": "text/plain" });
    return res.end("not found");
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const request = new Request(url, {
    method: req.method,
    headers: req.headers,
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: "half",
  });
  const r = await h.fetch(request);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
});
server.listen(port, "127.0.0.1", () => console.log(`API statistik běží na http://127.0.0.1:${port}/api/stats (databáze: ${db.mode})`));
const stop = async () => {
  server.close();
  await db.teardown();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
