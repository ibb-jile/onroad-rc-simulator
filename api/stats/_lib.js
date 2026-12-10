// Společný kód API statistik jízd (soubory s podtržítkem Vercel nebere jako funkce). Bez závislostí, Node 22+.
// Rozhraní: docs/statistiky-rozhrani.md ve repozitáři hry.
import { createHash, timingSafeEqual } from "node:crypto";

export const MAX_DRIVE_BODY = 64 * 1024;
export const MAX_DELETE_BODY = 4 * 1024;
export const SQL_TIMEOUT_MS = 5000;

// ---------- odpovědi ----------
export function odpoved(status, data) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}
export const chyba = (status, error) => odpoved(status, { ok: false, error });

// ---------- databáze (Neon HTTP /sql, holý fetch) ----------
export class DbError extends Error {
  // code: kód chyby Postgresu (5 znaků), nebo "network" / "timeout" / "http<stav>" / "format"
  constructor(code) {
    super("chyba databáze");
    this.code = code;
  }
}

function pgUrl(url) {
  return new URL("http:" + url.replace(/^postgres(ql)?:/i, ""));
}

// Host z DATABASE_URL (bez uživatele a hesla) nebo "" když chybí či je vadná.
export function dbHost(url = process.env.DATABASE_URL) {
  if (!url) return "";
  try {
    return pgUrl(url).host;
  } catch {
    return "";
  }
}

// Adresa SQL přes HTTP jako v ovladači @neondatabase/serverless (src/shims/net/index.ts): první část hostu nahradí
// "api." (ep-xxx-pooler.eu-central-1.aws.neon.tech → api.eu-central-1.aws.neon.tech), databázi určí hlavička.
export function sqlEndpoint(url) {
  return `https://${pgUrl(url).hostname.replace(/^[^.]+\./, "api.")}/sql`;
}

// Jen pro testy: funkce (host) => adresa /sql. V produkci je vždy sqlEndpoint(DATABASE_URL).
let endpointForTests = null;
export function setEndpointForTests(fn) {
  endpointForTests = fn;
}

// Pustí jeden příkaz s parametry; vrací pole řádků (objekty). Parametry jen řetězce, čísla, null.
export async function sql(query, params = [], { timeoutMs = SQL_TIMEOUT_MS } = {}) {
  const url = process.env.DATABASE_URL;
  const host = dbHost(url);
  if (!host) throw new DbError("config");
  const endpoint = endpointForTests ? endpointForTests(host) : sqlEndpoint(url);
  let res;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: { "Neon-Connection-String": url, "Content-Type": "application/json" },
      body: JSON.stringify({ query, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new DbError(e && (e.name === "TimeoutError" || e.name === "AbortError") ? "timeout" : "network");
  }
  if (res.status === 400) {
    let code = "400";
    try {
      const j = await res.json();
      if (j && typeof j.code === "string") code = j.code;
    } catch {}
    throw new DbError(code);
  }
  if (!res.ok) throw new DbError(`http${res.status}`);
  let j;
  try {
    j = await res.json();
  } catch {
    throw new DbError("format");
  }
  return Array.isArray(j && j.rows) ? j.rows : [];
}

// Zavolá SQL funkci vracející jsonb a vrátí rozparsovaný objekt.
export async function callJson(query, params) {
  const rows = await sql(`select (${query})::text as r`, params);
  const row = rows[0];
  const v = Array.isArray(row) ? row[0] : row && row.r;
  if (typeof v !== "string") throw new DbError("format");
  try {
    return JSON.parse(v);
  } catch {
    throw new DbError("format");
  }
}

// Obecné ošetření chyby databáze: do výpisu jen kód, nikdy připojovací řetězec ani data.
export function dbOdpoved(e) {
  const code = e instanceof DbError ? e.code : "unknown";
  if (code === "config") return chyba(503, "config");
  console.error(`stats: chyba databáze, kód ${code}`);
  return chyba(502, "upstream");
}

// ---------- tělo požadavku ----------
// Čte skutečně přijaté bajty a při překročení stropu čtení přeruší. Vrací Uint8Array, nebo null při překročení.
export async function readBody(request, max) {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > max) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      try {
        await reader.cancel();
      } catch {}
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

// Společný začátek POST s JSON: metoda, typ, velikost, JSON. Vrací { body } nebo { res }.
export async function readJsonPost(request, max) {
  if (request.method !== "POST") return { res: chyba(405, "method") };
  if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") || "")) return { res: chyba(415, "type") };
  const raw = await readBody(request, max);
  if (raw === null) return { res: chyba(413, "size") };
  try {
    return { body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) };
  } catch {
    return { res: chyba(400, "json") };
  }
}

// ---------- tajemství ----------
export function sha256hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Porovnání v konstantním čase (obě strany se nejdřív zahashují, takže mají stejnou délku).
export function tokenOk(given, expected) {
  if (typeof given !== "string" || typeof expected !== "string" || expected === "") return false;
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

// Hlavička "Authorization: Bearer <token>" proti tajemství z prostředí; bez nastaveného tajemství vždy false.
export function bearerOk(request, secret) {
  if (!secret) return false;
  const h = request.headers.get("authorization") || "";
  const m = /^Bearer (.+)$/.exec(h);
  return m ? tokenOk(m[1], secret) : false;
}

// ---------- validace ----------
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v, lo, hi) => typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi;
const decimals = (v, lo, hi, places) => {
  if (typeof v !== "number" || !Number.isFinite(v) || v < lo || v > hi) return false;
  const k = 10 ** places;
  return Math.abs(v * k - Math.round(v * k)) < 1e-9;
};
const sameKeys = (o, keys) => {
  const have = Object.keys(o);
  return have.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
};
const lapsOk = (a) => Array.isArray(a) && a.length <= 200 && a.every((x) => isInt(x, 3000, 1200000));

export const BATCH_KEYS = ["v", "install", "key_hash", "drives"];
export const DRIVE_KEYS = [
  "id", "age_s", "version", "os", "lang", "source", "track", "geo", "phys", "phys_ver", "control",
  "dur_s", "dist_m", "opponents", "race", "flips", "marshals", "motor", "fdr", "grip_f", "grip_r",
  "laps_ms", "ap_laps_ms", "laps_cut",
];

// Obal dávky. Vrací { ok: true, install, key_hash, drives } (jízdy ještě nezkontrolované) nebo { ok: false }.
export function checkBatch(body) {
  if (!isObj(body) || !sameKeys(body, BATCH_KEYS)) return { ok: false };
  if (body.v !== 1) return { ok: false };
  if (typeof body.install !== "string" || !HEX32.test(body.install)) return { ok: false };
  if (typeof body.key_hash !== "string" || !HEX64.test(body.key_hash)) return { ok: false };
  if (!Array.isArray(body.drives) || body.drives.length < 1 || body.drives.length > 20) return { ok: false };
  return { ok: true, install: body.install, key_hash: body.key_hash, drives: body.drives };
}

function versionOk(s) {
  const m = /^(\d{1,3})\.(\d{1,3})(?:\.(\d{1,3}))?$/.exec(s);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 0 || minor >= 96;
}

// Jedna jízda. Vrací { ok: true, drive } (jen známá pole) nebo { ok: false, id } (id jen když je platné).
export function checkDrive(d) {
  const id = isObj(d) && typeof d.id === "string" && HEX32.test(d.id) ? d.id : null;
  const bad = { ok: false, id };
  if (!isObj(d) || id === null || !sameKeys(d, DRIVE_KEYS)) return bad;
  const str = (v) => typeof v === "string";
  if (!isInt(d.age_s, 0, 7776000)) return bad;
  if (!str(d.version) || !versionOk(d.version)) return bad;
  if (d.os !== "macOS" && d.os !== "Windows") return bad;
  if (d.lang !== "cs" && d.lang !== "en") return bad;
  if (d.source !== "web" && d.source !== "store") return bad;
  if (!str(d.track) || !/^[a-z0-9_]{2,40}$/.test(d.track)) return bad;
  if (!isInt(d.geo, 0, 4294967295)) return bad;
  if (d.phys !== "full" && d.phys !== "lite") return bad;
  if (!str(d.phys_ver) || !/^[a-z0-9.]{1,12}$/.test(d.phys_ver)) return bad;
  if (!["radio", "adapter", "gamepad", "keyboard"].includes(d.control)) return bad;
  if (!isInt(d.dur_s, 0, 86400) || !isInt(d.dist_m, 0, 1500000)) return bad;
  if (d.dist_m > 40 * d.dur_s) return bad;
  if (!isInt(d.opponents, 0, 9)) return bad;
  if (typeof d.race !== "boolean") return bad;
  if (!isInt(d.flips, 0, 10000) || !isInt(d.marshals, 0, 10000)) return bad;
  if (!decimals(d.motor, 3, 40, 1)) return bad;
  if (!decimals(d.fdr, 1, 20, 2)) return bad;
  if (!isInt(d.grip_f, 10, 300) || !isInt(d.grip_r, 10, 300)) return bad;
  if (!lapsOk(d.laps_ms) || !lapsOk(d.ap_laps_ms)) return bad;
  if (!isInt(d.laps_cut, 0, 10000)) return bad;
  const drive = {};
  for (const k of DRIVE_KEYS) drive[k] = d[k];
  return { ok: true, drive };
}
