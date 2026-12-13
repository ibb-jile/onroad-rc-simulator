// POST /api/account/otp-hook: webhook Neon Auth `send.otp`. Neon kód vytvoří a pošle ho sem, my ho odešleme e-mailem přes
// Resend (HTTP API) z vlastní domény, česky nebo anglicky podle jazyka, který hra poslala do login/start (uložený k otisku
// e-mailu na 15 minut, bez záznamu angličtina). Bez tokenu hráče, chráněno jen podpisem Neon Auth (detached JWS, Ed25519,
// klíče z JWKS Neon Auth), ověřeným nad původními bajty těla. Chyby se do výpisu zapisují jen jako druh, nikdy e-mail ani kód.
import { createPublicKey, verify } from "node:crypto";
import { callJson, chyba, dbOdpoved, odpoved, readBody, sha256hex } from "../stats/_lib.js";
import { isObj, neonConfigured, normalizeEmail } from "./_lib.js";

export const MAX_HOOK_BODY = 16 * 1024;
export const MAX_SKEW_PAST_MS = 5 * 60 * 1000; // starší razítko se odmítne
export const MAX_SKEW_FUTURE_MS = 60 * 1000; // razítko z budoucnosti víc než o minutu se odmítne
export const JWKS_REFRESH_MS = 60 * 1000; // neznámý kid obnoví JWKS nejvýš jednou za minutu
export const RESEND_TIMEOUT_MS = 5000;
const JWKS_TIMEOUT_MS = 5000;
const DEFAULT_FROM = "Onroad RC Simulator <noreply@onroadrc.cz>";

const logErr = (druh) => console.error(`account: otp-hook, ${druh}`);

// ---------- JWKS ----------
// Paměť procesu: kid -> klíč. Obnova jen při neznámém kid a nejvýš jednou za JWKS_REFRESH_MS (první načtení bez omezení).
let jwks = { keys: new Map(), tried: 0 };
export function resetOtpHookForTests() {
  jwks = { keys: new Map(), tried: 0 };
}

async function loadJwks() {
  const base = String(process.env.NEON_AUTH_BASE_URL || "").replace(/\/+$/, "");
  jwks.tried = Date.now();
  let j;
  try {
    const res = await fetch(`${base}/.well-known/jwks.json`, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) });
    if (!res.ok) return false;
    j = await res.json();
  } catch {
    return false;
  }
  if (!isObj(j) || !Array.isArray(j.keys)) return false;
  const keys = new Map();
  for (const k of j.keys) {
    if (!isObj(k) || typeof k.kid !== "string" || k.kty !== "OKP" || k.crv !== "Ed25519") continue;
    try {
      keys.set(k.kid, createPublicKey({ key: k, format: "jwk" }));
    } catch {}
  }
  jwks.keys = keys;
  return true;
}

// { key } | { error: "kid" (neznámý klíč) | "jwks" (JWKS se nepodařilo načíst) }
async function keyFor(kid) {
  if (jwks.keys.has(kid)) return { key: jwks.keys.get(kid) };
  if (jwks.keys.size === 0 || Date.now() - jwks.tried >= JWKS_REFRESH_MS) {
    const ok = await loadJwks();
    if (jwks.keys.has(kid)) return { key: jwks.keys.get(kid) };
    if (!ok && jwks.keys.size === 0) return { error: "jwks" };
  }
  return { error: "kid" };
}

// ---------- podpis ----------
const b64u = (x) => Buffer.from(x).toString("base64url");

// Ověří podpis nad surovými bajty těla. Vrací null (v pořádku) nebo druh chyby: "podpis" (401) | "jwks" (503).
async function overitPodpis(headers, raw) {
  const sig = headers.get("neon-better-auth-signature");
  const kid = headers.get("neon-better-auth-signature-kid");
  const ts = headers.get("neon-better-auth-timestamp");
  if (!sig || !kid || !ts || !/^[0-9]{1,16}$/.test(ts)) return "podpis";
  const age = Date.now() - Number(ts);
  if (age > MAX_SKEW_PAST_MS || age < -MAX_SKEW_FUTURE_MS) return "razítko";
  const parts = sig.split(".");
  if (parts.length !== 3 || parts[1] !== "" || parts[0] === "" || parts[2] === "") return "podpis";
  try {
    const hdr = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!isObj(hdr) || (hdr.alg !== undefined && hdr.alg !== "EdDSA" && hdr.alg !== "Ed25519")) return "podpis";
    if (hdr.kid !== undefined && hdr.kid !== kid) return "podpis";
  } catch {
    return "podpis";
  }
  const k = await keyFor(kid);
  if (k.error === "jwks") return "jwks";
  if (k.error) return "podpis";
  const payloadB64 = b64u(raw);
  const signingInput = `${parts[0]}.${b64u(`${ts}.${payloadB64}`)}`;
  try {
    return verify(null, Buffer.from(signingInput), k.key, Buffer.from(parts[2], "base64url")) ? null : "podpis";
  } catch {
    return "podpis";
  }
}

// ---------- text e-mailu ----------
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

// Platnost v celých minutách z expires_at (ISO text, nebo číslo v sekundách či milisekundách), nejméně 1; jinak 5.
export function platnostMinut(expiresAt, now = Date.now()) {
  let t = NaN;
  if (typeof expiresAt === "number") t = expiresAt < 1e11 ? expiresAt * 1000 : expiresAt;
  else if (typeof expiresAt === "string") t = /^[0-9]+$/.test(expiresAt) ? Number(expiresAt) * (expiresAt.length <= 10 ? 1000 : 1) : Date.parse(expiresAt);
  if (!Number.isFinite(t)) return 5;
  const m = Math.round((t - now) / 60000);
  return m > 1440 ? 5 : Math.max(1, m);
}

const csMinut = (n) => (n === 1 ? "1 minutu" : n >= 2 && n <= 4 ? `${n} minuty` : `${n} minut`);
const enMinut = (n) => (n === 1 ? "1 minute" : `${n} minutes`);

// Vrací { subject, text, html } pro jazyk "cs", jinak anglicky.
export function sestavitEmail(lang, code, minut) {
  const cs = lang === "cs";
  const subject = cs ? `Kód pro přihlášení: ${code}` : `Sign-in code: ${code}`;
  const text = cs
    ? `Tvůj kód pro přihlášení do Onroad RC Simulatoru je ${code}. Platí ${csMinut(minut)}. Pokud jsi o kód nežádal, tento e-mail ignoruj. — Onroad RC Simulator, onroadrc.cz`
    : `Your Onroad RC Simulator sign-in code is ${code}. It is valid for ${enMinut(minut)}. If you did not request it, ignore this email. — Onroad RC Simulator, onroadrc.cz`;
  const intro = cs ? "Tvůj kód pro přihlášení do Onroad RC Simulatoru:" : "Your Onroad RC Simulator sign-in code:";
  const outro = cs
    ? `Platí ${csMinut(minut)}. Pokud jsi o kód nežádal, tento e-mail ignoruj.`
    : `It is valid for ${enMinut(minut)}. If you did not request it, ignore this email.`;
  const html =
    `<!doctype html><html lang="${cs ? "cs" : "en"}"><body style="margin:0;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#222;background:#fff">` +
    `<p style="margin:0 0 12px;font-size:16px">${esc(intro)}</p>` +
    `<p style="margin:0 0 16px;font-size:32px;font-weight:bold;letter-spacing:6px">${esc(code)}</p>` +
    `<p style="margin:0 0 16px;font-size:14px">${esc(outro)}</p>` +
    `<p style="margin:0;font-size:12px;color:#777">Onroad RC Simulator, onroadrc.cz</p></body></html>`;
  return { subject, text, html };
}

// ---------- Resend ----------
// { ok: true } | { retry: true } (5xx, 429, 408, síť: zkusit znovu) | { drop: true } (jiné 4xx: opakování nepomůže)
async function poslatResend(eventId, to, mail) {
  const base = String(process.env.RESEND_API_URL || "https://api.resend.com").replace(/\/+$/, "");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), RESEND_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${base}/emails`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "content-type": "application/json",
        "idempotency-key": eventId,
      },
      body: JSON.stringify({ from: process.env.MAIL_FROM || DEFAULT_FROM, to: [to], subject: mail.subject, text: mail.text, html: mail.html }),
      signal: ctl.signal,
    });
  } catch (e) {
    logErr(e && e.name === "AbortError" ? "Resend, časový limit" : "Resend, chyba sítě");
    return { retry: true };
  } finally {
    clearTimeout(timer);
  }
  try {
    await res.arrayBuffer();
  } catch {}
  if (res.ok) return { ok: true };
  logErr(`Resend, stav ${res.status}`);
  return res.status >= 500 || res.status === 429 || res.status === 408 ? { retry: true } : { drop: true };
}

export default {
  async fetch(request) {
    if (request.method !== "POST") return chyba(405, "method");
    const raw = await readBody(request, MAX_HOOK_BODY);
    if (raw === null) return chyba(413, "size");
    if (!neonConfigured()) {
      logErr("config");
      return chyba(503, "config");
    }
    const p = await overitPodpis(request.headers, raw);
    if (p === "jwks") {
      logErr("JWKS se nepodařilo načíst");
      return chyba(503, "upstream");
    }
    if (p) {
      logErr(`neplatný podpis (${p})`);
      return chyba(401, "signature");
    }

    let body;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      logErr("tělo není JSON");
      return chyba(400, "json");
    }
    if (!isObj(body)) return chyba(400, "fields");
    if (body.event_type !== "send.otp") return odpoved(200, { ok: true, ignored: true });
    const data = body.event_data;
    if (!isObj(data) || data.otp_type !== "sign-in") return odpoved(200, { ok: true, ignored: true });
    const eventId = typeof body.event_id === "string" ? body.event_id : request.headers.get("neon-better-auth-event-id");
    const to = isObj(body.user) ? normalizeEmail(body.user.email) : null;
    if (typeof eventId !== "string" || eventId === "" || eventId.length > 200 || /[^\x21-\x7e]/.test(eventId) || to === null || typeof data.otp_code !== "string" || !/^[0-9]{6}$/.test(data.otp_code)) {
      logErr("neúplná data");
      return chyba(400, "fields");
    }

    if (!process.env.RESEND_API_KEY || !process.env.DATABASE_URL) {
      logErr("config");
      return chyba(503, "config");
    }
    let claim;
    try {
      claim = await callJson("account_otp_claim($1, $2)", [eventId, sha256hex(to)]);
    } catch (e) {
      return dbOdpoved(e);
    }
    if (claim.dup) return odpoved(200, { ok: true, duplicate: true });

    const mail = sestavitEmail(claim.lang === "cs" ? "cs" : "en", data.otp_code, platnostMinut(data.expires_at));
    const r = await poslatResend(eventId, to, mail);
    if (r.retry) {
      // další pokus Neon Auth smí e-mail poslat znovu
      try {
        await callJson("account_otp_release($1)", [eventId]);
      } catch {
        logErr("uvolnění události selhalo");
      }
      return chyba(502, "upstream");
    }
    return odpoved(200, { ok: true });
  },
};
