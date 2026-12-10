// GET /api/stats/tracks?phys=lite&phys_ver=g4&class=17.5T: veřejný souhrn tratí pro hru (bez tokenu, bez čísel instalací).
import { callJson, chyba, dbOdpoved, odpoved } from "./_lib.js";

const KEYS = ["phys", "phys_ver", "class"];

export default {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    const sp = new URL(request.url).searchParams;
    for (const k of new Set(sp.keys())) if (!KEYS.includes(k)) return chyba(400, "fields");
    for (const k of KEYS) if (sp.getAll(k).length !== 1) return chyba(400, "fields");
    const phys = sp.get("phys");
    const physVer = sp.get("phys_ver");
    const cls = sp.get("class");
    if (phys !== "full" && phys !== "lite") return chyba(400, "fields");
    if (!/^[a-z0-9.]{1,12}$/.test(physVer)) return chyba(400, "fields");
    if (!["21.5T", "17.5T", "open"].includes(cls)) return chyba(400, "fields");
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const out = await callJson("stats_tracks($1, $2, $3)", [phys, physVer, cls]);
      const res = odpoved(200, { ok: true, ...out });
      res.headers.set("cache-control", "public, s-maxage=300, max-age=60");
      return res;
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
