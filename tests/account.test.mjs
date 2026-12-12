// Testy API účtu (/api/account/*) a značení jízd účtem. Spuštění: node --test tests/
//  (a) validace, chybějící nastavení a klient Neon Auth bez databáze vždy (proti místní náhradě tests/fake-neon-auth.mjs);
//  (b) databázové testy jen s STATS_TEST_DATABASE_URL (testovací větev Neonu) nebo STATS_TEST_DOCKER=1.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import drive from "../api/stats/drive.js";
import loginStart from "../api/account/login/start.js";
import loginVerify from "../api/account/login/verify.js";
import me from "../api/account/me.js";
import profile from "../api/account/profile.js";
import logout from "../api/account/logout.js";
import del from "../api/account/delete.js";
import exp from "../api/account/export.js";
import cleanup from "../api/stats/cleanup.js";
import { normalizeEmail, normalizeNick, nickNevhodny, readBearer } from "../api/account/_lib.js";
import { sha256hex, sql } from "../api/stats/_lib.js";
import { applySchema } from "../db/apply.mjs";
import { dbMode, setupDb } from "./dbenv.mjs";
import { startFakeNeon } from "./fake-neon-auth.mjs";

const hex = (n) => randomBytes(n / 2).toString("hex");
const URL0 = "http://localhost/api/account/";
const post = (h, body, headers = {}) =>
  h.fetch(new Request(URL0 + "x", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
const get = (h, headers = {}) => h.fetch(new Request(URL0 + "x", { method: "GET", headers }));
const bearer = (t) => ({ authorization: `Bearer ${t}` });
const json = async (r) => ({ status: r.status, body: await r.json(), cache: r.headers.get("cache-control") });
const email = () => `hrac-${hex(8)}@example.test`;

function mkDrive(o = {}) {
  return {
    id: hex(32), age_s: 0, version: "0.97", os: "macOS", lang: "cs", source: "web", track: "serccc", geo: 1072330648,
    phys: "full", phys_ver: "g4", control: "radio", dur_s: 312, dist_m: 2140, opponents: 3, race: false, flips: 1,
    marshals: 2, motor: 17.5, fdr: 4.5, grip_f: 100, grip_r: 100, laps_ms: [18432, 18390], ap_laps_ms: [18630],
    laps_cut: 1, ...o,
  };
}
const newInstall = () => ({ install: hex(32), key: hex(64) });
const mkBatch = (i, drives) => ({ v: 1, install: i.install, key_hash: sha256hex(i.key), drives });

const saved = { ...process.env };
function restoreEnv() {
  for (const k of ["DATABASE_URL", "NEON_AUTH_BASE_URL", "ACCOUNT_ORIGIN", "CRON_SECRET", "STATS_ADMIN_TOKEN"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

// Zachytí console.error / console.log do pole.
function zachytVypisy() {
  const logy = [];
  const o = { error: console.error, log: console.log, warn: console.warn };
  for (const k of Object.keys(o)) console[k] = (...a) => logy.push(a.join(" "));
  return { logy, konec: () => Object.assign(console, o) };
}

// ============ (a) bez databáze ============
describe("pravidla e-mailu a přezdívky", () => {
  test("e-mail: oříznutí, malá písmena, vadné tvary", () => {
    assert.equal(normalizeEmail("  Hrac@Example.COM "), "hrac@example.com");
    for (const x of ["", "a@b", "a@@b.cz", "@b.cz", "a b@c.cz", "a@b..cz", "a@-b.cz", "ab@b.c", null, 5, "<ab@b.cz>", "x".repeat(250) + "@b.cz"]) {
      assert.equal(normalizeEmail(x), null, String(x));
    }
  });
  test("přezdívka: oříznutí a sloučení mezer, diakritika, hranice", () => {
    assert.deepEqual(normalizeNick("  Jiří   Novák "), { nick: "Jiří Novák", lower: "jiri novak" });
    assert.deepEqual(normalizeNick("Ábc_1-2"), { nick: "Ábc_1-2", lower: "abc_1-2" });
    assert.equal(normalizeNick("abc").nick, "abc");
    assert.equal(normalizeNick("a".repeat(16)).nick.length, 16);
    assert.equal(normalizeNick("ž".repeat(16)).nick.length, 16);
    for (const x of ["ab", " a  ", "a".repeat(17), "ab!c", "ab.cd", "ab\tcd", "ab cd", "😀😀😀", "ab/cd", 12345, null, undefined, ""]) {
      assert.equal(normalizeNick(x), null, String(x));
    }
  });
  test("přezdívka: filtr nevhodných slov bez diakritiky, mezer a oddělovačů, bez ohledu na velikost", () => {
    for (const x of ["Kurva", "ku rva", "K-u_r-v_a", "ČURÁK", "Čurák Karel", "HOVNO", "xxFuckxx", "f u c k", "Shit_head", "Hitler"]) {
      assert.equal(nickNevhodny(x), true, x);
      assert.equal(normalizeNick(x), null, x);
    }
    for (const x of ["Karel Novák", "Skokan", "Passat", "Pepa Racer", "Jiří", "Hancock", "Ahoj_123"]) {
      assert.equal(normalizeNick(x) === null, false, x);
    }
  });
  test("hlavička Authorization", () => {
    const r = (h) => readBearer(new Request("http://x/", { headers: h ? { authorization: h } : {} }));
    assert.deepEqual(r(null), { present: false });
    assert.equal(r("Basic abc").token, null);
    assert.equal(r("Bearer abc").token, null);
    assert.equal(r("Bearer " + "A".repeat(64)).token, null);
    const t = hex(64);
    assert.deepEqual(r("Bearer " + t), { present: true, token: t, hash: sha256hex(t) });
  });
});

describe("účet bez databáze", () => {
  let fake;
  before(async () => {
    fake = await startFakeNeon();
  });
  after(async () => {
    await fake.close();
    restoreEnv();
  });
  const nastav = () => {
    process.env.DATABASE_URL = "postgresql://u:p@x.invalid/db";
    process.env.NEON_AUTH_BASE_URL = fake.url;
    delete process.env.ACCOUNT_ORIGIN;
    fake.mode = null;
  };
  const verify = (o = {}) => post(loginVerify, { v: 1, email: "a@example.test", code: "123456", ...o });

  test("metoda, typ, velikost, JSON a tvar těla; vždy no-store", async () => {
    nastav();
    for (const h of [loginStart, loginVerify, profile, logout, del]) {
      const a = await json(await get(h));
      assert.deepEqual([a.status, a.body, a.cache], [405, { ok: false, error: "method" }, "no-store"]);
      assert.equal((await post(h, "{}", { "content-type": "text/plain" })).status, 415);
      assert.equal((await post(h, "x".repeat(4097))).status, 413);
      assert.equal((await post(h, JSON.stringify({ v: 1, pad: "x".repeat(4100) }))).status, 413);
      assert.deepEqual((await json(await post(h, "{nejson"))).body, { ok: false, error: "json" });
      assert.deepEqual((await json(await post(h, { v: 2 }))).body, { ok: false, error: "fields" });
      assert.deepEqual((await json(await post(h, []))).body, { ok: false, error: "fields" });
    }
    for (const h of [me, exp]) assert.equal((await post(h, { v: 1 })).status, 405);
    assert.equal((await post(logout, { v: 1, extra: 1 })).status, 400);
    assert.equal((await post(del, { v: 1, extra: 1 })).status, 400);
    assert.equal((await post(profile, { v: 1 })).status, 400);
    assert.equal((await post(profile, { v: 1, nick: "abc", extra: 1 })).status, 400);
  });

  test("login/start: neplatný e-mail, jazyk a neznámé pole = 400 fields", async () => {
    nastav();
    const ok = { v: 1, email: "a@example.test", lang: "cs" };
    for (const b of [
      { ...ok, email: "nic" }, { ...ok, email: 5 }, { ...ok, lang: "de" }, { v: 1, email: ok.email }, { ...ok, extra: 1 },
      { v: 1, lang: "cs" },
    ]) assert.deepEqual((await json(await post(loginStart, b))).body, { ok: false, error: "fields" }, JSON.stringify(b));
  });

  test("chybějící NEON_AUTH_BASE_URL nebo DATABASE_URL = 503 config", async () => {
    nastav();
    delete process.env.NEON_AUTH_BASE_URL;
    const s = await json(await post(loginStart, { v: 1, email: "a@example.test", lang: "cs" }));
    assert.deepEqual([s.status, s.body], [503, { ok: false, error: "config" }]);
    const v = await json(await verify());
    assert.deepEqual([v.status, v.body], [503, { ok: false, error: "config" }]);
    // vadné tělo je pořád 400 dřív než 503
    assert.equal((await post(loginStart, { v: 1, email: "x", lang: "cs" })).status, 400);
    nastav();
    delete process.env.DATABASE_URL;
    assert.equal((await post(loginStart, { v: 1, email: "a@example.test", lang: "cs" })).status, 503);
    assert.equal((await verify()).status, 503);
    assert.equal((await get(me, bearer(hex(64)))).status, 503);
    assert.equal((await post(logout, { v: 1 }, bearer(hex(64)))).status, 503);
    assert.equal((await post(del, { v: 1 }, bearer(hex(64)))).status, 503);
    assert.equal((await get(exp, bearer(hex(64)))).status, 503);
    assert.equal((await post(profile, { v: 1, nick: "abc" }, bearer(hex(64)))).status, 503);
    assert.equal((await post(profile, { v: 1, nick: "ab" }, bearer(hex(64)))).status, 400);
  });

  test("login/verify: tvar těla (kód, install, key_hash, adopt)", async () => {
    nastav();
    for (const o of [
      { code: "12345" }, { code: "1234567" }, { code: "abcdef" }, { code: 123456 }, { email: "x" },
      { install: hex(32) }, { key_hash: hex(64) }, { install: hex(32), key_hash: hex(32) }, { install: "A".repeat(32), key_hash: hex(64) },
      { adopt: true }, { adopt: "true", install: hex(32), key_hash: hex(64) }, { extra: 1 },
    ]) assert.deepEqual((await json(await verify(o))).body, { ok: false, error: "fields" }, JSON.stringify(o));
  });

  test("adresy s tokenem bez platné hlavičky = 401 auth (bez dotazu do databáze)", async () => {
    nastav();
    for (const h of [{}, { authorization: "Basic abc" }, { authorization: "Bearer abc" }, bearer(hex(64)).authorization && { authorization: "bearer " + hex(64) }]) {
      for (const r of [await get(me, h), await post(logout, { v: 1 }, h), await post(del, { v: 1 }, h), await get(exp, h), await post(profile, { v: 1, nick: "Abc" }, h)]) {
        if (!h.authorization || !/^Bearer [0-9a-f]{64}$/.test(h.authorization)) {
          assert.deepEqual(await r.json(), { ok: false, error: "auth" });
          assert.equal(r.status, 401);
        }
      }
    }
  });

  test("login/verify: špatný kód, vyčerpané pokusy, prošlý kód, Origin a nedostupná služba", async () => {
    nastav();
    const adr = "kod@example.test";
    // bez odeslaného kódu a se špatným kódem
    assert.deepEqual((await json(await verify({ email: adr }))).body, { ok: false, error: "code" });
    fake.codes.set(adr, { code: "654321", attempts: 0, expired: false });
    const w = await json(await verify({ email: adr, code: "111111" }));
    assert.deepEqual([w.status, w.body], [403, { ok: false, error: "code" }]);
    // vyčerpané pokusy
    for (let i = 0; i < 2; i++) assert.equal((await verify({ email: adr, code: "111111" })).status, 403);
    const a = await json(await verify({ email: adr, code: "654321" }));
    assert.deepEqual([a.status, a.body], [403, { ok: false, error: "attempts" }]);
    // prošlý kód se bere jako špatný
    fake.codes.set(adr, { code: "222222", attempts: 0, expired: true });
    assert.deepEqual((await json(await verify({ email: adr, code: "222222" }))).body, { ok: false, error: "code" });
    // špatný Origin (náhrada ho kontroluje): jiná doména než v ACCOUNT_ORIGIN
    process.env.ACCOUNT_ORIGIN = "https://jina.example";
    const logy = zachytVypisy();
    try {
      const o = await json(await verify({ email: adr }));
      assert.deepEqual([o.status, o.body], [502, { ok: false, error: "upstream" }]);
    } finally {
      logy.konec();
    }
    assert.equal(fake.origins.at(-1), "https://jina.example");
    // služba nedostupná = 502
    nastav();
    fake.mode = "down";
    const logy2 = zachytVypisy();
    try {
      const d = await json(await verify());
      assert.deepEqual([d.status, d.body], [502, { ok: false, error: "upstream" }]);
      assert.ok(logy2.logy.length >= 1);
      for (const l of logy2.logy) assert.ok(!/a@example\.test|123456/.test(l), l);
    } finally {
      logy2.konec();
    }
    // nedostupná adresa
    nastav();
    process.env.NEON_AUTH_BASE_URL = "http://127.0.0.1:1";
    const logy3 = zachytVypisy();
    try {
      assert.equal((await verify()).status, 502);
    } finally {
      logy3.konec();
    }
    nastav();
  });
});

// ============ (b) s databází ============
const MODE = dbMode();
describe("účet s databází", { skip: MODE ? false : "databázové testy přeskočeny: nastav STATS_TEST_DATABASE_URL nebo STATS_TEST_DOCKER=1" }, () => {
  let env;
  let fake;
  const hasUserTable = MODE === "docker";
  const authUsers = [];
  const raw = (q, p = []) => sql(q, p);
  const one = async (q, p = []) => Object.values((await raw(q, p))[0])[0];

  before(async () => {
    env = await setupDb();
    fake = await startFakeNeon();
    process.env.NEON_AUTH_BASE_URL = fake.url;
    delete process.env.ACCOUNT_ORIGIN;
    process.env.CRON_SECRET = "t-cron";
    if (hasUserTable) {
      // jen v zahozeném kontejneru: skutečné schéma Neon Auth se v testech nikdy nezakládá ani nemění
      await raw("create schema if not exists neon_auth");
      await raw('create table if not exists neon_auth."user" (id uuid primary key, email text)');
    }
  });
  after(async () => {
    try {
      if (env && authUsers.length) await raw("delete from accounts where auth_user = any($1::uuid[])", [`{${authUsers.join(",")}}`]);
    } catch {}
    if (fake) await fake.close();
    if (env) await env.teardown();
    restoreEnv();
  });

  const start = async (adr) => json(await post(loginStart, { v: 1, email: adr, lang: "cs" }));
  // Celé přihlášení: odešle kód, přečte ho z náhrady, ověří. Vrací odpověď ověření.
  async function prihlas(adr, extra = {}, opts = {}) {
    const s = await start(adr);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const code = fake.codes.get(adr.toLowerCase()).code;
    const v = await json(await post(loginVerify, { v: 1, email: adr, code, ...extra }));
    authUsers.push(fake.userId(adr));
    if (hasUserTable && v.status === 200 && !opts.bezUzivatele) {
      await raw('insert into neon_auth."user" (id, email) values ($1::uuid, $2) on conflict (id) do nothing', [fake.userId(adr), adr.toLowerCase()]);
    }
    return v;
  }
  const ucet = async (extra = {}, opts = {}) => {
    const adr = email();
    const v = await prihlas(adr, extra, opts);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    return { adr, token: v.body.token, id: v.body.account.id, h: bearer(v.body.token), authUser: fake.userId(adr) };
  };
  const poslat = async (inst, drives, headers = {}) => {
    const r = await post(drive, mkBatch(inst, drives), headers);
    return { status: r.status, body: await r.json() };
  };
  const pocetUcet = (id) => one("select count(*)::int from stats_drives where account = $1::uuid", [id]);

  test("schéma jde pustit opakovaně a starý tvar stats_add (3 parametry) dál funguje", async () => {
    await applySchema();
    await applySchema();
    const i = newInstall();
    const d = mkDrive();
    const { callJson } = await import("../api/stats/_lib.js");
    const out = await callJson("stats_add($1::uuid, $2, $3::jsonb)", [i.install, sha256hex(i.key), JSON.stringify([d])]);
    assert.equal(out.accepted, 1);
    assert.equal(await one("select count(*)::int from stats_drives where install = $1::uuid and account is null", [i.install]), 1);
  });

  test("login/start: stejná odpověď pro známý i neznámý e-mail, limit 5 za hodinu na e-mail", async () => {
    const znamy = await ucet();
    const nezname = email();
    const a = await start(znamy.adr);
    const b = await start(nezname);
    assert.deepEqual([a.status, a.body, a.cache], [200, { ok: true }, "no-store"]);
    assert.deepEqual([b.status, b.body, b.cache], [200, { ok: true }, "no-store"]);
    // velikost písmen a mezery kolem e-mailu se počítají jako stejná adresa
    const x = email();
    const kody = [];
    for (let i = 0; i < 5; i++) kody.push((await start(i % 2 ? x.toUpperCase() : ` ${x} `)).status);
    assert.deepEqual(kody, [200, 200, 200, 200, 200]);
    const sest = await start(x);
    assert.deepEqual([sest.status, sest.body], [429, { ok: false, error: "busy" }]);
    assert.equal(fake.sends.filter((e) => e === x).length, 5);
    // jiný e-mail nic neovlivnilo
    assert.equal((await start(email())).status, 200);
  });

  test("login/start: celkový strop 200 za hodinu a vrácení započtení e-mailu", async () => {
    await raw(
      `insert into stats_counters (kind, bucket, n) values ('login', date_trunc('hour', now()), 199)
       on conflict (kind, bucket) do update set n = 199`,
    );
    const a = email();
    const b = email();
    assert.equal((await start(a)).status, 200);
    const odeslano = fake.sends.length;
    const r = await start(b);
    assert.deepEqual([r.status, r.body], [429, { ok: false, error: "busy" }]);
    assert.equal(fake.sends.length, odeslano, "při překročení stropu se nic neodeslalo");
    const kind = "lm:" + sha256hex(b);
    assert.equal(await one("select n from stats_counters where kind = $1 and bucket = date_trunc('hour', now())", [kind]), 0);
    await raw("update stats_counters set n = 0 where kind = 'login'");
  });

  test("login/start: nedostupný Neon Auth = 502 a výpis bez e-mailu", async () => {
    // náhrada bere jen adresy s tečkou v doméně, naše kontrola také; nedostupnost:
    fake.mode = "down";
    const logy = zachytVypisy();
    try {
      const x = email();
      const r = await start(x);
      assert.deepEqual([r.status, r.body], [502, { ok: false, error: "upstream" }]);
      for (const l of logy.logy) assert.ok(!l.includes(x), l);
    } finally {
      logy.konec();
      fake.mode = null;
    }
  });

  test("login/verify: úspěch založí účet, druhé přihlášení vrátí tentýž účet s jiným tokenem, relace Neon Auth ukončena", async () => {
    const adr = email();
    const pred = fake.signOuts.length;
    const v1 = await prihlas(adr);
    assert.equal(v1.status, 200);
    assert.equal(v1.cache, "no-store");
    assert.deepEqual(Object.keys(v1.body).sort(), ["account", "ok", "token"]);
    assert.match(v1.body.token, /^[0-9a-f]{64}$/);
    assert.match(v1.body.account.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual(Object.keys(v1.body.account).sort(), ["id", "nick"]);
    assert.equal(v1.body.account.nick, null);
    assert.equal(fake.signOuts.length, pred + 1);
    assert.equal(fake.sessions.size, 0, "relace Neon Auth je ukončená");
    assert.equal(fake.origins.at(-1), "https://onroadrc.cz");
    const v2 = await prihlas(adr);
    assert.equal(v2.status, 200);
    assert.equal(v2.body.account.id, v1.body.account.id);
    assert.notEqual(v2.body.token, v1.body.token);
    assert.equal(await one("select count(*)::int from accounts where auth_user = $1::uuid", [fake.userId(adr)]), 1);
    assert.equal(await one("select count(*)::int from account_tokens where account = $1::uuid", [v1.body.account.id]), 2);
    // oba tokeny platí
    for (const t of [v1.body.token, v2.body.token]) {
      const m = await json(await get(me, bearer(t)));
      assert.equal(m.status, 200);
      assert.equal(m.cache, "no-store");
      assert.deepEqual(Object.keys(m.body.account).sort(), ["created", "id", "nick"]);
      assert.equal(m.body.account.id, v1.body.account.id);
      assert.match(m.body.account.created, /^\d{4}-\d{2}-\d{2}$/);
    }
    // e-mail velkými písmeny je tentýž uživatel
    const v3 = await prihlas(adr.toUpperCase());
    assert.equal(v3.body.account.id, v1.body.account.id);
  });

  test("login/verify: špatný kód 403 code, vyčerpané pokusy 403 attempts, kód jde použít jen jednou", async () => {
    const adr = email();
    await start(adr);
    const code = fake.codes.get(adr).code;
    const spatny = code === "000000" ? "000001" : "000000";
    const w = await json(await post(loginVerify, { v: 1, email: adr, code: spatny }));
    assert.deepEqual([w.status, w.body], [403, { ok: false, error: "code" }]);
    assert.equal(await one("select count(*)::int from accounts where auth_user = $1::uuid", [fake.userId(adr)]), 0);
    for (let i = 0; i < 2; i++) await post(loginVerify, { v: 1, email: adr, code: spatny });
    const a = await json(await post(loginVerify, { v: 1, email: adr, code }));
    assert.deepEqual([a.status, a.body], [403, { ok: false, error: "attempts" }]);
    await start(adr);
    const code2 = fake.codes.get(adr).code;
    assert.equal((await post(loginVerify, { v: 1, email: adr, code: code2 })).status, 200);
    assert.equal((await post(loginVerify, { v: 1, email: adr, code: code2 })).status, 403);
    authUsers.push(fake.userId(adr));
  });

  test("login/verify s adopt: označí starší jízdy této instalace, cizí instalace a jízdy jiného účtu ne", async () => {
    const i = newInstall();
    const j = newInstall();
    const ds = [mkDrive(), mkDrive(), mkDrive()];
    assert.equal((await poslat(i, ds)).body.accepted, 3);
    assert.equal((await poslat(j, [mkDrive()])).body.accepted, 1);
    // jedna jízda instalace i už patří jinému účtu
    const jiny = await ucet();
    const i2 = newInstall();
    await poslat(i2, [mkDrive()], jiny.h);
    const v = await prihlas(email(), { install: i.install, key_hash: sha256hex(i.key), adopt: true });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(await pocetUcet(v.body.account.id), 3);
    assert.equal(await one("select count(*)::int from stats_drives where install = $1::uuid and account is null", [j.install]), 1);
    assert.equal(await pocetUcet(jiny.id), 1);
    // bez adopt se nic neoznačí, i když instalace je v těle
    const k = newInstall();
    await poslat(k, [mkDrive()]);
    const v2 = await prihlas(email(), { install: k.install, key_hash: sha256hex(k.key) });
    assert.equal(v2.status, 200);
    assert.equal(await pocetUcet(v2.body.account.id), 0);
    // opakované přihlášení s adopt označí jen dosud neoznačené jízdy
    await poslat(i, [mkDrive()]);
    const adr = email();
    const v3 = await prihlas(adr, { install: i.install, key_hash: sha256hex(i.key), adopt: true });
    assert.equal(await pocetUcet(v3.body.account.id), 1);
  });

  test("login/verify s adopt: špatný klíč známé instalace = 403 key, účet ani token se nezaloží", async () => {
    const i = newInstall();
    await poslat(i, [mkDrive()]);
    const adr = email();
    const v = await prihlas(adr, { install: i.install, key_hash: sha256hex(hex(64)), adopt: true }, { bezUzivatele: true });
    assert.deepEqual([v.status, v.body], [403, { ok: false, error: "key" }]);
    assert.equal(await one("select count(*)::int from accounts where auth_user = $1::uuid", [fake.userId(adr)]), 0);
    assert.equal(await one("select count(*)::int from stats_drives where install = $1::uuid and account is null", [i.install]), 1);
  });

  test("login/verify s adopt: instalace, kterou server nezná, není chyba, jen není co převzít", async () => {
    const adr = email();
    const neznama = newInstall().install;
    const v = await prihlas(adr, { install: neznama, key_hash: sha256hex(hex(64)), adopt: true });
    assert.equal(v.status, 200);
    assert.match(v.body.token, /^[0-9a-f]{64}$/);
    assert.equal(await one("select count(*)::int from stats_installs where id = $1::uuid", [neznama]), 0);
    assert.equal(await one("select count(*)::int from stats_drives where account = $1::uuid", [v.body.account.id]), 0);
  });

  test("v našich tabulkách není e-mail ani čitelný token a ve výpisech nic citlivého", async () => {
    const logy = zachytVypisy();
    let adr;
    let v;
    let kod;
    try {
      adr = email();
      await start(adr);
      kod = fake.codes.get(adr).code;
      await post(loginVerify, { v: 1, email: adr, code: kod === "111111" ? "222222" : "111111" });
      v = await json(await post(loginVerify, { v: 1, email: adr, code: kod }));
      fake.mode = "down";
      await post(loginVerify, { v: 1, email: adr, code: kod });
      await start(adr);
      fake.mode = null;
    } finally {
      logy.konec();
      fake.mode = null;
    }
    assert.equal(v.status, 200);
    const i = newInstall();
    await poslat(i, [mkDrive()], bearer(v.body.token));
    const cookieHodnoty = [...fake.signOuts].filter(Boolean);
    assert.ok(cookieHodnoty.length >= 1);
    const hledane = [adr, adr.split("@")[0], v.body.token, ...cookieHodnoty];
    for (const t of ["accounts", "account_tokens", "stats_counters", "stats_drives", "stats_installs"]) {
      const txt = await one(`select coalesce(string_agg(x::text, ' '), '') from ${t} x`);
      for (const h of hledane) assert.ok(!txt.includes(h), `${t} obsahuje citlivý údaj`);
    }
    const tok = await one("select hash from account_tokens where hash = $1", [sha256hex(v.body.token)]);
    assert.equal(tok, sha256hex(v.body.token));
    for (const l of logy.logy) for (const h of [...hledane, kod]) assert.ok(!l.includes(h), `výpis obsahuje citlivý údaj: ${l}`);
  });

  test("profile a me: pravidla přezdívky, diakritika, jedinečnost, filtr, smazání, 401", async () => {
    const a = await ucet();
    const b = await ucet();
    const p1 = await json(await post(profile, { v: 1, nick: "  Jiří   Žluťoučký " }, a.h));
    assert.deepEqual([p1.status, p1.cache], [200, "no-store"]);
    assert.deepEqual(p1.body, { ok: true, account: { id: a.id, nick: "Jiří Žluťoučký" } });
    assert.equal((await json(await get(me, a.h))).body.account.nick, "Jiří Žluťoučký");
    // jedinečnost bez ohledu na velikost písmen
    for (const n of ["jiří žluťoučký", "JIŘÍ  ŽLUŤOUČKÝ"]) {
      const c = await json(await post(profile, { v: 1, nick: n }, b.h));
      assert.deepEqual([c.status, c.body], [409, { ok: false, error: "nick_taken" }], n);
    }
    assert.equal((await json(await get(me, b.h))).body.account.nick, null);
    // vlastní přezdívka jinou velikostí písmen jde změnit
    assert.equal((await post(profile, { v: 1, nick: "JIŘÍ žluťoučký" }, a.h)).status, 200);
    // diakritika se nerozlišuje (táž přezdívka), jiná přezdívka projde
    const bezd = await json(await post(profile, { v: 1, nick: "Jiri Zlutoucky" }, b.h));
    assert.deepEqual([bezd.status, bezd.body], [409, { ok: false, error: "nick_taken" }]);
    assert.equal((await post(profile, { v: 1, nick: "Jiri Zeleny" }, b.h)).status, 200);
    // vadné přezdívky
    for (const n of ["ab", "a".repeat(17), "ab!c", "kurva", "K u R v A", 5, "", "   ", "ab\tcd"]) {
      const c = await json(await post(profile, { v: 1, nick: n }, b.h));
      assert.deepEqual([c.status, c.body], [400, { ok: false, error: "nick_invalid" }], String(n));
    }
    assert.equal((await json(await get(me, b.h))).body.account.nick, "Jiri Zeleny");
    // null přezdívku smaže a uvolní
    const s = await json(await post(profile, { v: 1, nick: null }, b.h));
    assert.deepEqual(s.body, { ok: true, account: { id: b.id, nick: null } });
    assert.equal(await one("select count(*)::int from accounts where nick_lower is not null and id = $1::uuid", [b.id]), 0);
    assert.equal((await post(profile, { v: 1, nick: "Jiří Žluťoučký" }, b.h)).status, 409);
    // bez tokenu a s neznámým tokenem
    assert.equal((await post(profile, { v: 1, nick: "Abc" })).status, 401);
    assert.equal((await post(profile, { v: 1, nick: "Abc" }, bearer(hex(64)))).status, 401);
    assert.deepEqual(await (await get(me, bearer(hex(64)))).json(), { ok: false, error: "auth" });
    assert.equal((await get(me)).status, 401);
  });

  test("logout: token přestane platit, jiný token téhož účtu platí dál", async () => {
    const adr = email();
    const v1 = await prihlas(adr);
    const v2 = await prihlas(adr);
    const l = await json(await post(logout, { v: 1 }, bearer(v1.body.token)));
    assert.deepEqual([l.status, l.body, l.cache], [200, { ok: true }, "no-store"]);
    assert.equal((await get(me, bearer(v1.body.token))).status, 401);
    assert.equal((await get(me, bearer(v2.body.token))).status, 200);
    assert.equal((await post(logout, { v: 1 }, bearer(v1.body.token))).status, 401);
    assert.equal(await one("select count(*)::int from account_tokens where hash = $1", [sha256hex(v1.body.token)]), 0);
  });

  test("platnost tokenu: posun o 12 měsíců při použití, prošlý token = 401", async () => {
    const u = await ucet();
    const h = sha256hex(u.token);
    await raw("update account_tokens set expires = now() + interval '1 day', last_used = (now() - interval '3 months')::date where hash = $1", [h]);
    assert.equal((await get(me, u.h)).status, 200);
    assert.equal(await one("select expires > now() + interval '11 months' and last_used = (now() at time zone 'Europe/Prague')::date from account_tokens where hash = $1", [h]), true);
    await raw("update account_tokens set expires = now() - interval '1 minute' where hash = $1", [h]);
    for (const r of [await get(me, u.h), await post(logout, { v: 1 }, u.h), await get(exp, u.h), await post(del, { v: 1 }, u.h), await post(profile, { v: 1, nick: "Abcd" }, u.h)]) {
      assert.equal(r.status, 401);
    }
    assert.equal((await poslat(newInstall(), [mkDrive()], u.h)).status, 401);
  });

  test("drive s tokenem označí nové jízdy, bez tokenu ne, s neplatným tokenem 401 a nic se neuloží", async () => {
    const u = await ucet();
    const i = newInstall();
    const dStare = mkDrive();
    assert.equal((await poslat(i, [dStare])).body.accepted, 1);
    const d1 = mkDrive();
    const r = await poslat(i, [dStare, d1], u.h);
    assert.deepEqual(r.body, { ok: true, done: [dStare.id, d1.id], accepted: 1, duplicate: 1, rejected: 0 });
    assert.equal(await pocetUcet(u.id), 1);
    assert.equal(await one("select account is null from stats_drives where install = $1::uuid and id = $2::uuid", [i.install, dStare.id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")]), true);
    // bez hlavičky: beze změny, jízdy bez účtu
    const j = newInstall();
    const bez = await poslat(j, [mkDrive()]);
    assert.deepEqual([bez.status, bez.body.accepted], [200, 1]);
    assert.equal(await one("select count(*)::int from stats_drives where install = $1::uuid and account is null", [j.install]), 1);
    // neplatný token (i vadná hlavička): 401, nic se neuloží, ani záznam instalace
    for (const h of [bearer(hex(64)), { authorization: "Basic abc" }, { authorization: "Bearer abc" }, { authorization: "Bearer " }]) {
      const k = newInstall();
      const x = await poslat(k, [mkDrive()], h);
      assert.deepEqual([x.status, x.body], [401, { ok: false, error: "auth" }]);
      assert.equal(await one("select count(*)::int from stats_installs where id = $1::uuid", [k.install]), 0);
      assert.equal(await one("select count(*)::int from stats_drives where install = $1::uuid", [k.install]), 0);
    }
    // jen vadné jízdy: platný token 200, neplatný 401
    const v = newInstall();
    assert.equal((await poslat(v, [mkDrive({ os: "Linux" })], u.h)).status, 200);
    assert.equal((await poslat(v, [mkDrive({ os: "Linux" })], bearer(hex(64)))).status, 401);
    // odhlášený token
    const adr = email();
    const t = (await prihlas(adr)).body.token;
    await post(logout, { v: 1 }, bearer(t));
    const w = newInstall();
    assert.equal((await poslat(w, [mkDrive()], bearer(t))).status, 401);
    assert.equal(await one("select count(*)::int from stats_installs where id = $1::uuid", [w.install]), 0);
  });

  test("drive s tokenem účtu: špatný klíč instalace je dál 403 a jízdy se neoznačí", async () => {
    const u = await ucet();
    const i = newInstall();
    await poslat(i, [mkDrive()]);
    const r = await post(drive, { ...mkBatch(i, [mkDrive()]), key_hash: sha256hex(hex(64)) }, u.h);
    assert.equal(r.status, 403);
    assert.equal(await pocetUcet(u.id), 0);
  });

  test("delete: smaže označené jízdy z obou instalací, tokeny, účet i uživatele v neon_auth; ostatní zůstane", async () => {
    const adr = email();
    const v = await prihlas(adr);
    const v2 = await prihlas(adr);
    const id = v.body.account.id;
    const jiny = await ucet();
    const i1 = newInstall();
    const i2 = newInstall();
    await poslat(i1, [mkDrive(), mkDrive()], bearer(v.body.token));
    await poslat(i2, [mkDrive()], bearer(v2.body.token));
    await poslat(i1, [mkDrive()]); // neoznačená jízda téže instalace
    await poslat(i2, [mkDrive()], jiny.h); // jízda jiného účtu
    assert.equal(await pocetUcet(id), 3);
    // schéma neon_auth může chybět: mazání nesmí spadnout (zkusí se v druhém účtu níž)
    const d = await json(await post(del, { v: 1 }, bearer(v.body.token)));
    assert.deepEqual([d.status, d.body, d.cache], [200, { ok: true, deleted: 3 }, "no-store"]);
    assert.equal(await pocetUcet(id), 0);
    assert.equal(await one("select count(*)::int from accounts where id = $1::uuid", [id]), 0);
    assert.equal(await one("select count(*)::int from account_tokens where account = $1::uuid", [id]), 0);
    assert.equal(await one("select count(*)::int from stats_drives where install = $1::uuid and account is null", [i1.install]), 1);
    assert.equal(await pocetUcet(jiny.id), 1);
    assert.equal((await get(me, bearer(v2.body.token))).status, 401);
    assert.equal((await post(del, { v: 1 }, bearer(v.body.token))).status, 401);
    if (hasUserTable) {
      assert.equal(await one('select count(*)::int from neon_auth."user" where id = $1::uuid', [fake.userId(adr)]), 0);
      assert.equal(await one('select count(*)::int from neon_auth."user" where id = $1::uuid', [jiny.authUser]), 1);
    }
    // stejný e-mail se dá znovu zaregistrovat jako nový účet
    const znovu = await prihlas(adr);
    assert.equal(znovu.status, 200);
    assert.notEqual(znovu.body.account.id, id);
  });

  test("delete a export bez schématu neon_auth nespadnou (email je null)", { skip: hasUserTable ? false : "schéma neon_auth se mění jen v Dockeru" }, async () => {
    await raw('alter table neon_auth."user" rename to user_pryc');
    try {
      const u = await ucet({}, { bezUzivatele: true });
      await poslat(newInstall(), [mkDrive()], u.h);
      const e = await json(await get(exp, u.h));
      assert.equal(e.status, 200);
      assert.equal(e.body.email, null);
      assert.equal(e.body.drives.length, 1);
      const d = await json(await post(del, { v: 1 }, u.h));
      assert.deepEqual(d.body, { ok: true, deleted: 1 });
      assert.equal(await one("select count(*)::int from accounts where id = $1::uuid", [u.id]), 0);
    } finally {
      await raw('alter table neon_auth.user_pryc rename to "user"');
    }
  });

  test("export: účet, e-mail z neon_auth a jízdy ve tvaru z drive + day", async () => {
    const u = await ucet();
    const nick = "Export Test " + hex(4);
    await post(profile, { v: 1, nick }, u.h);
    const i = newInstall();
    const ds = [mkDrive({ age_s: 3 * 86400, laps_ms: [20000, 21000], ap_laps_ms: [], motor: 21.5, fdr: 5 }), mkDrive({ track: "roeselare" })];
    await poslat(i, ds, u.h);
    await poslat(i, [mkDrive()]); // bez účtu, do exportu nepatří
    const e = await json(await get(exp, u.h));
    assert.equal(e.status, 200);
    assert.equal(e.cache, "no-store");
    assert.deepEqual(Object.keys(e.body).sort(), ["account", "drives", "email", "ok"]);
    assert.deepEqual(e.body.account, { id: u.id, nick, created: e.body.account.created });
    assert.equal(e.body.email, hasUserTable ? u.adr : null);
    assert.equal(e.body.drives.length, 2);
    const d0 = e.body.drives.find((x) => x.id === ds[0].id);
    const { age_s, ...ocekavane } = ds[0];
    assert.deepEqual(d0, { ...ocekavane, day: d0.day });
    assert.match(d0.day, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(e.body.drives.every((x) => !("age_s" in x) && !("account" in x) && !("install" in x)));
    assert.equal((await post(exp, { v: 1 }, u.h)).status, 405);
    assert.equal((await get(exp)).status, 401);
  });

  test("úklid: prošlé tokeny, staré čítače limitů, účty 24 měsíců bez použití i s jízdami a uživatelem", async () => {
    const stary = await ucet();
    const mladsi = await ucet();
    const aktivni = await ucet();
    await poslat(newInstall(), [mkDrive()], stary.h);
    await poslat(newInstall(), [mkDrive()], mladsi.h);
    await poslat(newInstall(), [mkDrive()], aktivni.h);
    await raw("update accounts set last_seen = (now() - interval '25 months')::date where id = $1::uuid", [stary.id]);
    await raw("update accounts set last_seen = (now() - interval '23 months')::date where id = $1::uuid", [mladsi.id]);
    // prošlý token živého účtu
    const adr = email();
    const v1 = await prihlas(adr);
    await prihlas(adr);
    await raw("update account_tokens set expires = now() - interval '1 day' where hash = $1", [sha256hex(v1.body.token)]);
    // staré čítače
    await raw("insert into stats_counters (kind, bucket, n) values ('lm:" + "a".repeat(64) + "', now() - interval '2 days', 3), ('login', now() - interval '2 days', 9)");
    await raw("insert into stats_counters (kind, bucket, n) values ('lm:" + "b".repeat(64) + "', date_trunc('hour', now()), 2)");
    // tokeny starého účtu se při smazání účtu odstraní kaskádou
    const c = await json(await cleanup.fetch(new Request(URL0 + "x", { headers: bearer("t-cron") })));
    assert.equal(c.status, 200);
    assert.equal(c.body.ok, true);
    assert.equal(c.body.accounts_deleted, 1);
    assert.ok(c.body.tokens_deleted >= 1);
    assert.equal(await one("select count(*)::int from accounts where id = $1::uuid", [stary.id]), 0);
    assert.equal(await pocetUcet(stary.id), 0);
    assert.equal(await one("select count(*)::int from account_tokens where account = $1::uuid", [stary.id]), 0);
    assert.equal(await one("select count(*)::int from accounts where id = any($1::uuid[])", [`{${mladsi.id},${aktivni.id}}`]), 2);
    assert.equal(await pocetUcet(mladsi.id), 1);
    assert.equal(await pocetUcet(aktivni.id), 1);
    assert.equal(await one("select count(*)::int from account_tokens where hash = $1", [sha256hex(v1.body.token)]), 0);
    assert.equal(await one("select count(*)::int from stats_counters where kind like 'lm:aaaa%' or (kind = 'login' and bucket < now() - interval '1 day')"), 0);
    assert.equal(await one("select count(*)::int from stats_counters where kind like 'lm:bbbb%'"), 1);
    if (hasUserTable) {
      assert.equal(await one('select count(*)::int from neon_auth."user" where id = $1::uuid', [stary.authUser]), 0);
      assert.equal(await one('select count(*)::int from neon_auth."user" where id = $1::uuid', [mladsi.authUser]), 1);
    }
    // opakování nic nezmění
    const c2 = await (await cleanup.fetch(new Request(URL0 + "x", { headers: bearer("t-cron") }))).json();
    assert.equal(c2.accounts_deleted, 0);
    assert.equal(c2.tokens_deleted, 0);
  });

  test("stávající klíče výsledku úklidu zůstaly", async () => {
    const c = await (await cleanup.fetch(new Request(URL0 + "x", { headers: bearer("t-cron") }))).json();
    for (const k of ["moved", "installs_deleted"]) assert.ok(k in c, k);
  });
});
