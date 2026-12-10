// GET /api/stats/overview?days=30: součty pro Dílnu, jen s tokenem STATS_ADMIN_TOKEN. Žádná čísla instalací.
import { bearerOk, callJson, chyba, dbOdpoved, odpoved } from "./_lib.js";

export default {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    if (!bearerOk(request, process.env.STATS_ADMIN_TOKEN)) return chyba(401, "auth");
    const raw = new URL(request.url).searchParams.get("days");
    let days = 30;
    if (raw !== null) {
      if (!/^\d{1,3}$/.test(raw)) return chyba(400, "fields");
      days = Number(raw);
      if (days < 1 || days > 365) return chyba(400, "fields");
    }
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const out = await callJson("stats_overview($1::int)", [days]);
      return odpoved(200, { ok: true, ...out });
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
