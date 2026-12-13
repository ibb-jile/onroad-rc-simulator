// Společný kód API účtu (soubory s podtržítkem Vercel nebere jako funkce). Bez závislostí, Node 22+.
// Rozhraní: docs/statistiky-rozhrani.md ve repozitáři hry, oddíl „Účet“. Databáze, odpovědi a čtení těla jsou
// ze společného kódu statistik, tady je ověření e-mailu a přezdívky, tokeny a klient Neon Auth.
import { randomBytes } from "node:crypto";
import { callJson, chyba, dbOdpoved, readJsonPost, sha256hex } from "../stats/_lib.js";

export const MAX_ACCOUNT_BODY = 4 * 1024;
export const NEON_TIMEOUT_MS = 8000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const jeHex32 = (s) => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
export const jeHex64 = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
export const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ---------- e-mail ----------
// Vrací e-mail oříznutý a malými písmeny, nebo null. Záměrně jen hrubá kontrola, skutečné ověření dělá doručení kódu.
export function normalizeEmail(s) {
  if (typeof s !== "string") return null;
  const e = s.trim().toLowerCase();
  if (e.length < 6 || e.length > 254) return null;
  if (/[\s\u0000-\u001f\u007f<>(),;:\\"[\]]/.test(e)) return null;
  const parts = e.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (local.length < 1 || local.length > 64) return null;
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((l) => l.length < 1 || l.length > 63 || l.startsWith("-") || l.endsWith("-"))) return null;
  if (labels[labels.length - 1].length < 2) return null;
  return e;
}

// ---------- přezdívka ----------
// Krátký seznam hrubých českých a anglických vulgarismů. Porovnává se na přezdívce bez diakritiky, mezer a oddělovačů,
// malými písmeny, jako část textu.
const NEVHODNA_SLOVA = [
  "kurva", "kurvy", "kurev", "zkurv", "curak", "kokot", "pojeb", "mrdat", "mrdka", "zmrd", "hovno", "hovn", "prdel",
  "debil", "buzer", "buzna", "cernoch", "hitler",
  "fuck", "shit", "bitch", "cunt", "whore", "slut", "asshole", "pussy", "penis", "nigger", "nigga", "faggot", "rapist",
];

export function zjednodusit(s) {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function nickNevhodny(nick) {
  const z = zjednodusit(nick);
  return NEVHODNA_SLOVA.some((w) => z.includes(w));
}

// Úprava zapsané přezdívky (NFC, ořez, sloučení mezer) a klíč pro jedinečnost (malými písmeny bez diakritiky).
const upravitNick = (s) => s.normalize("NFC").replace(/ {2,}/g, " ").replace(/^ +| +$/g, "");
const klicNicku = (nick) => nick.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");

// Klíč pro vyhledání existující přezdívky (nahlášení, správa). Záměrně bez pravidel a filtru slov: přezdívka, kterou by
// dnešní filtr už nepustil, musí jít nahlásit i skrýt. Vrací null, když to přezdívka být nemůže (ne řetězec, prázdná,
// delší než 64 znaků, řídicí znaky nebo neúplný pár UTF-16, který by databáze odmítla).
export function nickKey(s) {
  if (typeof s !== "string" || !s.isWellFormed() || /\p{Cc}/u.test(s)) return null;
  const nick = upravitNick(s);
  if (nick === "" || [...nick].length > 64) return null;
  return klicNicku(nick);
}

// Vrací { nick, lower } (nick po NFC, oříznutí a sloučení mezer; lower malými písmeny a bez diakritiky pro jedinečnost,
// takže „Jiří“ a „Jiri“ jsou táž přezdívka) nebo null.
export function normalizeNick(s) {
  if (typeof s !== "string") return null;
  const nick = upravitNick(s);
  const len = [...nick].length;
  if (len < 3 || len > 16) return null;
  if (!/^[\p{L}\p{N} _-]+$/u.test(nick)) return null;
  if (nickNevhodny(nick)) return null;
  return { nick, lower: klicNicku(nick) };
}

// ---------- kontrola těla ----------
// Tělo musí být objekt s v = 1, všemi povinnými poli a jinými jen volitelnými. Vrací true, když je tvar v pořádku.
export function tvarTela(b, povinna, volitelna = []) {
  if (!isObj(b) || b.v !== 1) return false;
  return (
    povinna.every((k) => Object.hasOwn(b, k)) &&
    Object.keys(b).every((k) => k === "v" || povinna.includes(k) || volitelna.includes(k))
  );
}

// Společný začátek POST účtu: metoda, typ, velikost, JSON, tvar. Vrací { body } nebo { res }.
export async function accountPost(request, povinna, volitelna = []) {
  const r = await readJsonPost(request, MAX_ACCOUNT_BODY);
  if (r.res) return r;
  if (!tvarTela(r.body, povinna, volitelna)) return { res: chyba(400, "fields") };
  return r;
}

// ---------- tokeny ----------
export const newToken = () => randomBytes(32).toString("hex");

// Hlavička Authorization: { present: false } bez hlavičky, { present: true, token: null } když to není Bearer s 64 hex
// znaky, jinak { present: true, token, hash } (hash = SHA-256 textu tokenu).
export function readBearer(request) {
  const h = request.headers.get("authorization");
  if (h === null) return { present: false };
  const m = /^Bearer ([0-9a-f]{64})$/.exec(h);
  return m ? { present: true, token: m[1], hash: sha256hex(m[1]) } : { present: true, token: null };
}

// Pustí SQL funkci účtu: $1 je otisk tokenu z hlavičky, další parametry za ním. Vrací { out } nebo { res } (401 auth,
// chyba databáze). Funkce účtu při neplatném tokenu vrací { error: "auth" }.
export async function runWithToken(request, fn, params = []) {
  const b = readBearer(request);
  if (!b.present || !b.token) return { res: chyba(401, "auth") };
  const marks = ["$1", ...params.map((_, i) => `$${i + 2}`)];
  try {
    const out = await callJson(`${fn}(${marks.join(", ")})`, [b.hash, ...params]);
    if (out.error === "auth") return { res: chyba(401, "auth") };
    return { out };
  } catch (e) {
    return { res: dbOdpoved(e) };
  }
}

// ---------- klient Neon Auth ----------
// Holý fetch, časový limit 8 s. Základ adresy z NEON_AUTH_BASE_URL, hlavička Origin z ACCOUNT_ORIGIN. Do výpisů jde jen
// operace, stav a kód chyby Neon Auth (velká písmena), nikdy e-mail, kód, token ani cookie.
export const neonConfigured = () => Boolean(process.env.NEON_AUTH_BASE_URL);

async function neonPost(op, path, body, extra = {}) {
  const base = String(process.env.NEON_AUTH_BASE_URL || "").replace(/\/+$/, "");
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: process.env.ACCOUNT_ORIGIN || "https://onroadrc.cz",
        ...extra,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(NEON_TIMEOUT_MS),
    });
  } catch (e) {
    console.error(`account: Neon Auth ${op}, ${e && (e.name === "TimeoutError" || e.name === "AbortError") ? "časový limit" : "chyba sítě"}`);
    return { res: null };
  }
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return { res, json };
}

const kodChyby = (j) => (isObj(j) && typeof j.code === "string" && /^[A-Z_]{1,40}$/.test(j.code) ? j.code : "");

// Odešle jednorázový kód. { ok: true } | { error: "email" | "busy" | "upstream" }.
export async function neonSendOtp(email) {
  const { res, json } = await neonPost("odeslání kódu", "/email-otp/send-verification-otp", { email, type: "sign-in" });
  if (!res) return { error: "upstream" };
  if (res.status === 200 && isObj(json) && json.success === true) return { ok: true };
  const code = kodChyby(json);
  console.error(`account: Neon Auth odeslání kódu, stav ${res.status} ${code}`.trim());
  if (res.status === 400 && code === "INVALID_EMAIL") return { error: "email" };
  if (res.status === 429) return { error: "busy" };
  return { error: "upstream" };
}

// Ověří kód. { ok: true, user: <uuid malými písmeny>, cookie: <cookie relace pro sign-out nebo null> }
// | { error: "code" | "attempts" | "busy" | "upstream" }. Prošlý kód se bere jako špatný (jakýkoli jiný 400).
export async function neonVerifyOtp(email, code) {
  const { res, json } = await neonPost("ověření kódu", "/sign-in/email-otp", { email, otp: code });
  if (!res) return { error: "upstream" };
  if (res.status === 200 && isObj(json) && isObj(json.user) && typeof json.user.id === "string" && UUID.test(json.user.id.toLowerCase())) {
    let cookie = null;
    try {
      for (const c of res.headers.getSetCookie()) {
        const m = /^([^=;]*neon-auth\.session_token=[^;]*)/.exec(c);
        if (m) cookie = m[1];
      }
    } catch {}
    return { ok: true, user: json.user.id.toLowerCase(), cookie };
  }
  const kod = kodChyby(json);
  console.error(`account: Neon Auth ověření kódu, stav ${res.status} ${kod}`.trim());
  if (res.status === 403 && kod === "TOO_MANY_ATTEMPTS") return { error: "attempts" };
  if (res.status === 400) return { error: "code" };
  if (res.status === 429) return { error: "busy" };
  return { error: "upstream" };
}

// Ukončí relaci Neon Auth (cookie z ověření). Selhání se jen zapíše do výpisu.
export async function neonSignOut(cookie) {
  if (!cookie) {
    console.error("account: Neon Auth sign-out nemá cookie relace");
    return false;
  }
  const { res, json } = await neonPost("sign-out", "/sign-out", {}, { cookie });
  if (res && res.status === 200) return true;
  if (res) console.error(`account: Neon Auth sign-out, stav ${res.status} ${kodChyby(json)}`.trim());
  return false;
}
