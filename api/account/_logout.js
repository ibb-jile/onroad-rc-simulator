// POST /api/account/logout: token z hlavičky přestane platit (ostatní tokeny účtu platí dál).
import { chyba, odpoved } from "../stats/_lib.js";
import { accountPost, runWithToken } from "./_lib.js";

export default {
  async fetch(request) {
    const r = await accountPost(request, []);
    if (r.res) return r.res;
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    const o = await runWithToken(request, "account_logout");
    if (o.res) return o.res;
    return odpoved(200, { ok: true });
  },
};
