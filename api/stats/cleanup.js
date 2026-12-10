// GET /api/stats/cleanup: denní úklid z Vercel Cronu (Authorization: Bearer <CRON_SECRET>).
// Jízdy starší 12 měsíců přičte do měsíčních součtů a smaže; instalace bez jízd smaže.
import { bearerOk, callJson, chyba, dbOdpoved, odpoved } from "./_lib.js";

export default {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    if (!bearerOk(request, process.env.CRON_SECRET)) return chyba(401, "auth");
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const out = await callJson("stats_cleanup()", []);
      return odpoved(200, { ok: true, ...out });
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
