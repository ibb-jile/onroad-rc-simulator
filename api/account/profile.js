// POST /api/account/profile: nastaví přezdívku (jedinečná bez ohledu na velikost písmen, s filtrem). nick null ji smaže.
import { chyba, odpoved } from "../stats/_lib.js";
import { accountPost, normalizeNick, runWithToken } from "./_lib.js";

export default {
  async fetch(request) {
    const r = await accountPost(request, ["nick"]);
    if (r.res) return r.res;
    let n = { nick: "", lower: "" };
    if (r.body.nick !== null) {
      n = normalizeNick(r.body.nick);
      if (n === null) return chyba(400, "nick_invalid");
    }
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    const o = await runWithToken(request, "account_profile", [n.nick, n.lower]);
    if (o.res) return o.res;
    if (o.out.error === "taken") return chyba(409, "nick_taken");
    return odpoved(200, { ok: true, account: o.out.account });
  },
};
