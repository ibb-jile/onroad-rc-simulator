// POST /api/stats/drive: dávka souhrnů jízd ze hry. Bez jména, jen s náhodným číslem instalace.
import { MAX_DRIVE_BODY, callJson, checkBatch, checkDrive, chyba, dbOdpoved, odpoved, readJsonPost } from "./_lib.js";

export default {
  async fetch(request) {
    const r = await readJsonPost(request, MAX_DRIVE_BODY);
    if (r.res) return r.res;
    const batch = checkBatch(r.body);
    if (!batch.ok) return chyba(400, "fields");

    const good = [];
    const done = [];
    let rejected = 0;
    for (const d of batch.drives) {
      const c = checkDrive(d);
      if (c.ok) {
        good.push(c.drive);
        if (!done.includes(c.drive.id)) done.push(c.drive.id);
      } else {
        rejected++;
        if (c.id && !done.includes(c.id)) done.push(c.id);
      }
    }
    if (!process.env.DATABASE_URL) return chyba(503, "config");

    let accepted = 0;
    if (good.length > 0) {
      try {
        const out = await callJson("stats_add($1::uuid, $2, $3::jsonb)", [batch.install, batch.key_hash, JSON.stringify(good)]);
        if (out.error === "key") return chyba(403, "key");
        if (out.error === "busy") return chyba(429, "busy");
        accepted = Number(out.accepted) || 0;
      } catch (e) {
        return dbOdpoved(e);
      }
    }
    return odpoved(200, { ok: true, done, accepted, duplicate: good.length - accepted, rejected });
  },
};
