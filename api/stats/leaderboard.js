// GET /api/stats/leaderboard?track=…&geo=…&phys=…&phys_ver=…&class=…: veřejný žebříček nejlepších kol účtů (bez tokenu).
// Vrací jen přezdívku, čas a den, nikdy číslo účtu ani instalace. Rozhraní: docs/statistiky-rozhrani.md, oddíl Žebříčky.
import { callJson, chyba, dbOdpoved, odpoved } from "./_lib.js";

export const BOARD_KEYS = ["track", "geo", "phys", "phys_ver", "class"];

// Zkontroluje parametry žebříčku. Vrací { params: [track, geo, phys, phys_ver, class] } nebo { res } (400 fields).
export function boardParams(request) {
  const sp = new URL(request.url).searchParams;
  for (const k of new Set(sp.keys())) if (!BOARD_KEYS.includes(k)) return { res: chyba(400, "fields") };
  for (const k of BOARD_KEYS) if (sp.getAll(k).length !== 1) return { res: chyba(400, "fields") };
  const [track, geo, phys, physVer, cls] = BOARD_KEYS.map((k) => sp.get(k));
  if (!/^[a-z0-9_]{1,40}$/.test(track)) return { res: chyba(400, "fields") };
  if (!/^(0|[1-9][0-9]{0,9})$/.test(geo) || Number(geo) > 4294967295) return { res: chyba(400, "fields") };
  if (phys !== "full" && phys !== "lite") return { res: chyba(400, "fields") };
  if (!/^[a-z0-9.]{1,12}$/.test(physVer)) return { res: chyba(400, "fields") };
  if (!["21.5T", "17.5T", "open"].includes(cls)) return { res: chyba(400, "fields") };
  return { params: [track, geo, phys, physVer, cls] };
}

export default {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    const p = boardParams(request);
    if (p.res) return p.res;
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const out = await callJson("stats_leaderboard($1, $2::bigint, $3, $4, $5)", p.params);
      const res = odpoved(200, { ok: true, players: Number(out.players) || 0, rows: out.rows });
      res.headers.set("cache-control", "public, s-maxage=60, max-age=30");
      return res;
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
