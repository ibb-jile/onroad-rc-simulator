// POST /api/account/delete: smaže účet, tokeny, všechny jízdy označené účtem a uživatele v Neon Auth.
import { chyba, odpoved } from "../stats/_lib.js";
import { accountPost, runWithToken } from "./_lib.js";

export default {
  async fetch(request) {
    const r = await accountPost(request, []);
    if (r.res) return r.res;
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    const o = await runWithToken(request, "account_delete");
    if (o.res) return o.res;
    return odpoved(200, { ok: true, deleted: Number(o.out.deleted) || 0 });
  },
};
