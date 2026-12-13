// Správa přezdívek, jen s tokenem STATS_ADMIN_TOKEN (stejná kontrola jako /api/stats/overview). Nikdy e-maily.
// GET /api/account/admin/list: nevyřízená hlášení a všechny přezdívky.
// POST /api/account/admin/action: skrýt, vrátit, přejmenovat nebo zamítnout; každá akce uzavře hlášení účtu.
import { bearerOk, callJson, chyba, dbOdpoved, odpoved, readJsonPost } from "../stats/_lib.js";
import { MAX_ACCOUNT_BODY, nickKey, normalizeNick, tvarTela } from "./_lib.js";

const ACTIONS = ["hide", "unhide", "rename", "dismiss"];
const STAVY = { not_found: 404, taken: 409, fields: 400 };

export const adminList = {
  async fetch(request) {
    if (request.method !== "GET") return chyba(405, "method");
    if (!bearerOk(request, process.env.STATS_ADMIN_TOKEN)) return chyba(401, "auth");
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const out = await callJson("account_admin_list()", []);
      return odpoved(200, { ok: true, reports: out.reports, accounts: out.accounts });
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};

export const adminAction = {
  async fetch(request) {
    if (request.method !== "POST") return chyba(405, "method");
    if (!bearerOk(request, process.env.STATS_ADMIN_TOKEN)) return chyba(401, "auth");
    const r = await readJsonPost(request, MAX_ACCOUNT_BODY);
    if (r.res) return r.res;
    const b = r.body;
    if (!tvarTela(b, ["action", "nick"], ["new_nick"]) || !ACTIONS.includes(b.action)) return chyba(400, "fields");
    const key = nickKey(b.nick);
    if (key === null) return chyba(400, "fields");
    // new_nick patří právě k rename a platí pro něj stejná pravidla jako při volbě hráčem
    if (Object.hasOwn(b, "new_nick") !== (b.action === "rename")) return chyba(400, "fields");
    let n = { nick: "", lower: "" };
    if (b.action === "rename") {
      n = normalizeNick(b.new_nick);
      if (n === null) return chyba(400, "nick_invalid");
    }
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    try {
      const out = await callJson("account_admin_action($1, $2, $3, $4)", [b.action, key, n.nick, n.lower]);
      if (out.error) return chyba(STAVY[out.error] ?? 502, out.error === "taken" ? "nick_taken" : out.error);
      return odpoved(200, { ok: true });
    } catch (e) {
      return dbOdpoved(e);
    }
  },
};
