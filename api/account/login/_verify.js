// POST /api/account/login/verify: ověří kód z e-mailu (Neon Auth), založí nebo najde účet a vydá token pro hru.
// Relaci Neon Auth hned ukončí; e-mail ani token relace se neukládají ani nevracejí.
import { callJson, chyba, dbOdpoved, odpoved, sha256hex } from "../../stats/_lib.js";
import { accountPost, jeHex32, jeHex64, neonConfigured, neonSignOut, neonVerifyOtp, newToken, normalizeEmail } from "../_lib.js";

export default {
  async fetch(request) {
    const r = await accountPost(request, ["email", "code"], ["install", "key_hash", "adopt"]);
    if (r.res) return r.res;
    const b = r.body;
    const email = normalizeEmail(b.email);
    if (email === null || typeof b.code !== "string" || !/^[0-9]{6}$/.test(b.code)) return chyba(400, "fields");
    const maInstall = Object.hasOwn(b, "install");
    const maKlic = Object.hasOwn(b, "key_hash");
    if (maInstall !== maKlic) return chyba(400, "fields");
    if (maInstall && (!jeHex32(b.install) || !jeHex64(b.key_hash))) return chyba(400, "fields");
    if (Object.hasOwn(b, "adopt") && typeof b.adopt !== "boolean") return chyba(400, "fields");
    const adopt = b.adopt === true;
    if (adopt && !maInstall) return chyba(400, "fields");
    if (!process.env.DATABASE_URL || !neonConfigured()) return chyba(503, "config");

    const v = await neonVerifyOtp(email, b.code);
    if (v.error === "code") return chyba(403, "code");
    if (v.error === "attempts") return chyba(403, "attempts");
    if (v.error === "busy") return chyba(429, "busy");
    if (!v.ok) return chyba(502, "upstream");
    // Relace Neon Auth už není potřeba. Selhání ukončení se jen zapíše a přihlášení pokračuje.
    await neonSignOut(v.cookie);

    const token = newToken();
    try {
      const out = await callJson("account_login($1::uuid, $2, $3, $4, $5::boolean)", [
        v.user, sha256hex(token), adopt ? b.install : "", adopt ? b.key_hash : "", adopt ? "true" : "false",
      ]);
      if (out.error === "key") return chyba(403, "key");
      return odpoved(200, { ok: true, token, account: out.account });
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
