// Jediná funkce pro všechny adresy /api/account/* (tarif Vercelu dovoluje nejvýš 12 funkcí na nasazení, proto účet
// nemá funkci na každou adresu). vercel.json přepisuje každou známou adresu /api/account/<cesta> zvlášť na
// /api/account?__p=<cesta> (pravidlo s pojmenovanou částí cesty by Vercel doplnil do dotazu jako další parametr a adresy
// s přísnou kontrolou parametrů by ho odmítly); neznámé adresy jdou sem s prázdným __p a končí 404. Místní server
// (tests/serve.mjs) volá s původní cestou. Obsluhy jsou v api/account/_*.js (soubory s podtržítkem se nenasazují).
import { chyba } from "./stats/_lib.js";
import loginStart from "./account/login/_start.js";
import loginVerify from "./account/login/_verify.js";
import me from "./account/_me.js";
import profile from "./account/_profile.js";
import logout from "./account/_logout.js";
import del from "./account/_delete.js";
import exportData from "./account/_export.js";
import rank from "./account/_rank.js";
import report from "./account/_report.js";
import otpHook from "./account/_otphook.js";
import { adminAction, adminList } from "./account/_admin.js";

export const ROUTES = {
  "login/start": loginStart,
  "login/verify": loginVerify,
  me,
  profile,
  logout,
  delete: del,
  export: exportData,
  rank,
  report,
  "admin/list": adminList,
  "admin/action": adminAction,
  "otp-hook": otpHook,
};

export default {
  async fetch(request) {
    const url = new URL(request.url);
    let p = url.searchParams.get("__p");
    if (p === null) {
      const m = url.pathname.match(/^\/api\/account\/(.*)$/);
      p = m ? m[1] : "";
    }
    url.searchParams.delete("__p");
    p = p.replace(/\/+$/, "");
    if (!Object.hasOwn(ROUTES, p)) {
      const res = chyba(404, "not_found");
      res.headers.set("cache-control", "no-store");
      return res;
    }
    url.pathname = `/api/account/${p}`;
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const inner = new Request(url, {
      method: request.method,
      headers: request.headers,
      body: hasBody ? request.body : undefined,
      duplex: "half",
    });
    return ROUTES[p].fetch(inner);
  },
};
