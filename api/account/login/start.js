// POST /api/account/login/start: pošle e-mailem jednorázový kód (Neon Auth). Odpověď je stejná, ať účet existuje, nebo ne.
import { callJson, chyba, dbOdpoved, odpoved, sha256hex } from "../../stats/_lib.js";
import { accountPost, neonConfigured, neonSendOtp, normalizeEmail } from "../_lib.js";

export default {
  async fetch(request) {
    const r = await accountPost(request, ["email", "lang"]);
    if (r.res) return r.res;
    const email = normalizeEmail(r.body.email);
    if (email === null || (r.body.lang !== "cs" && r.body.lang !== "en")) return chyba(400, "fields");
    if (!process.env.DATABASE_URL || !neonConfigured()) return chyba(503, "config");
    try {
      // limit: 5 kódů za hodinu na e-mail (jen otisk) a 200 za hodinu celkem
      const lim = await callJson("account_login_limit($1)", [sha256hex(email)]);
      if (lim.error === "busy") return chyba(429, "busy");
    } catch (e) {
      return dbOdpoved(e);
    }
    const s = await neonSendOtp(email);
    if (s.error === "email") return chyba(400, "fields");
    if (s.error === "busy") return chyba(429, "busy");
    if (!s.ok) return chyba(502, "upstream");
    return odpoved(200, { ok: true });
  },
};
