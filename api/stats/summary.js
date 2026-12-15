// GET /api/stats/summary: veřejný souhrn všech jízd pro web (bez tokenu a bez parametrů). Jen čtyři součty, žádný rozpad.
// hours, km a laps jsou od začátku: jízdy za posledních 12 měsíců (stats_drives) a měsíční součty starších (stats_monthly,
// přesouvá je denní úklid, takže se nic nezapočítá dvakrát). players = instalace s aspoň jednou uloženou jízdou, tedy za
// posledních 12 měsíců: starší součty čísla instalací nemají. Pod 5 hráčů se nevrací nic, ať součty nepopisují jednotlivce.
// Dotaz je přímo tady, ne jako funkce v db/stats.sql: jen čte, takže nasazení nepotřebuje měnit databázi.
import { callJson, chyba, dbOdpoved, odpoved } from "./_lib.js";

export const MIN_PLAYERS = 5;

const QUERY = `
  select jsonb_build_object('players', d.players, 'laps', d.laps + m.laps,
    'hours', round((d.dur_s + m.dur_s) / 3600.0), 'km', round((d.dist_m + m.dist_m) / 1000.0))
  from
    (select count(distinct install) as players, coalesce(sum(cardinality(laps_ms)), 0) as laps,
            coalesce(sum(dur_s), 0) as dur_s, coalesce(sum(dist_m), 0) as dist_m from stats_drives) d,
    (select coalesce(sum(laps), 0) as laps, coalesce(sum(dur_s), 0) as dur_s, coalesce(sum(dist_m), 0) as dist_m
       from stats_monthly) m`;

export default {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    if (new URL(request.url).search !== "") return chyba(400, "fields"); // každá adresa navíc by obešla mezipaměť
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const t = await callJson(QUERY, []);
      const totals = t.players >= MIN_PLAYERS ? { players: t.players, hours: t.hours, km: t.km, laps: t.laps } : null;
      const res = odpoved(200, { ok: true, totals });
      res.headers.set("cache-control", "public, s-maxage=3600, stale-while-revalidate=86400, max-age=300");
      return res;
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
