// POST /api/stats/delete: smaže jízdy i záznam instalace podle čísla instalace a tajného klíče.
import { MAX_DELETE_BODY, callJson, chyba, dbOdpoved, odpoved, readJsonPost, sha256hex } from "./_lib.js";

export default {
  async fetch(request) {
    const r = await readJsonPost(request, MAX_DELETE_BODY);
    if (r.res) return r.res;
    const b = r.body;
    const keys = b && typeof b === "object" && !Array.isArray(b) ? Object.keys(b) : [];
    if (
      keys.length !== 3 || !["v", "install", "key"].every((k) => keys.includes(k)) || b.v !== 1 ||
      typeof b.install !== "string" || !/^[0-9a-f]{32}$/.test(b.install) ||
      typeof b.key !== "string" || !/^[0-9a-f]{64}$/.test(b.key)
    ) return chyba(400, "fields");
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const out = await callJson("stats_delete($1::uuid, $2)", [b.install, sha256hex(b.key)]);
      if (out.error === "key") return chyba(403, "key");
      return odpoved(200, { ok: true, deleted: Number(out.deleted) || 0 });
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
