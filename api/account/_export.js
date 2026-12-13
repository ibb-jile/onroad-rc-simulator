// GET /api/account/export: kopie údajů účtu (účet, e-mail z Neon Auth, jízdy označené účtem, nejlepší kola účtu, vlastní hlášení přezdívek).
import { chyba, odpoved } from "../stats/_lib.js";
import { runWithToken } from "./_lib.js";

export default {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    const r = await runWithToken(request, "account_export");
    if (r.res) return r.res;
    return odpoved(200, { ok: true, account: r.out.account, email: r.out.email ?? null, drives: r.out.drives, best: r.out.best ?? [], reports: r.out.reports ?? [] });
  },
};
