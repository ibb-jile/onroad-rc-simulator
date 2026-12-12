// Místní server pro zkoušku hry proti API: node tests/serve.mjs <port>
// Předává /api/stats/* handlerům, databáze podle STATS_TEST_DATABASE_URL nebo STATS_TEST_DOCKER=1 (viz tests/dbenv.mjs).
// Token pro přehled a úklid: STATS_ADMIN_TOKEN a CRON_SECRET z prostředí, jinak "test-admin" a "test-cron".
// Účet (/api/account/*): s STATS_TEST_FAKE_NEON_AUTH=1 se spustí místní náhrada Neon Auth (tests/fake-neon-auth.mjs)
// s pevným kódem 123456 pro libovolný e-mail a NEON_AUTH_BASE_URL na ni ukáže. Bez toho se použije NEON_AUTH_BASE_URL
// z prostředí (bez ní adresy účtu vrací 503 config). Nic takového není v kódu pod api/.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { setupDb } from "./dbenv.mjs";
import drive from "../api/stats/drive.js";
import del from "../api/stats/delete.js";
import overview from "../api/stats/overview.js";
import cleanup from "../api/stats/cleanup.js";
import tracks from "../api/stats/tracks.js";
import leaderboard from "../api/stats/leaderboard.js";
import loginStart from "../api/account/login/start.js";
import loginVerify from "../api/account/login/verify.js";
import accMe from "../api/account/me.js";
import accProfile from "../api/account/profile.js";
import accLogout from "../api/account/logout.js";
import accDelete from "../api/account/delete.js";
import accExport from "../api/account/export.js";
import accRank from "../api/account/rank.js";
import { startFakeNeon } from "./fake-neon-auth.mjs";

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
let fake = null;
if (process.env.STATS_TEST_FAKE_NEON_AUTH === "1") {
  fake = await startFakeNeon({ fixedCode: "123456", origin: process.env.ACCOUNT_ORIGIN || "https://onroadrc.cz" });
  process.env.NEON_AUTH_BASE_URL = fake.url;
}

const routes = { "/api/stats/drive": drive, "/api/stats/delete": del, "/api/stats/overview": overview, "/api/stats/cleanup": cleanup, "/api/stats/tracks": tracks, "/api/stats/leaderboard": leaderboard,
  "/api/account/login/start": loginStart, "/api/account/login/verify": loginVerify, "/api/account/me": accMe,
  "/api/account/profile": accProfile, "/api/account/logout": accLogout, "/api/account/delete": accDelete,
  "/api/account/export": accExport, "/api/account/rank": accRank,
};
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
server.listen(port, "127.0.0.1", () => console.log(`API statistik a účtu běží na http://127.0.0.1:${port}/api/stats a /api/account (databáze: ${db.mode}, Neon Auth: ${fake ? "místní náhrada, kód 123456" : process.env.NEON_AUTH_BASE_URL ? "z prostředí" : "není"})`));
const stop = async () => {
  server.close();
  if (fake) await fake.close();
  await db.teardown();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
