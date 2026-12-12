// GET /api/account/rank?track=…&geo=…&phys=…&phys_ver=…&class=…: vlastní čas a pořadí účtu podle tokenu (Authorization: Bearer).
// Stejné parametry a kontroly jako veřejný žebříček. Posune platnost tokenu.
import { chyba, odpoved } from "../stats/_lib.js";
import { boardParams } from "../stats/leaderboard.js";
import { runWithToken } from "./_lib.js";

export default {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    const p = boardParams(request);
    if (p.res) return p.res;
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    const [track, geo, phys, physVer, cls] = p.params;
    const r = await runWithToken(request, "account_rank", [track, geo, phys, physVer, cls]);
    if (r.res) return r.res;
    const o = r.out;
    return odpoved(200, { ok: true, ms: o.ms ?? null, day: o.day ?? null, rank: o.rank ?? null, players: Number(o.players) || 0, listed: o.listed === true });
  },
};
