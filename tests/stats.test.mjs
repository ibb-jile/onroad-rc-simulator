// Testy API statistik jízd. Spuštění: node --test tests/
//  (a) validace a handlery bez databáze vždy;
//  (b) databázové testy jen s STATS_TEST_DATABASE_URL (testovací větev Neonu; test v ní maže data) nebo STATS_TEST_DOCKER=1.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import drive from "../api/stats/drive.js";
import del from "../api/stats/delete.js";
import overview from "../api/stats/overview.js";
import cleanup from "../api/stats/cleanup.js";
import tracks from "../api/stats/tracks.js";
import summary from "../api/stats/summary.js";
import { checkBatch, checkDrive, readBody, sha256hex, sql, tokenOk, bearerOk, setEndpointForTests, sqlEndpoint } from "../api/stats/_lib.js";
import { applySchema, splitStatements } from "../db/apply.mjs";
import { dbMode, setupDb } from "./dbenv.mjs";

const hex = (n) => randomBytes(n / 2).toString("hex");
const URL0 = "http://localhost/api/stats/";
const post = (h, body, headers = {}) =>
  h.fetch(new Request(URL0 + "x", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
const get = (h, headers = {}, q = "") => h.fetch(new Request(URL0 + "x" + q, { method: "GET", headers }));
const bearer = (t) => ({ authorization: `Bearer ${t}` });

function mkDrive(o = {}) {
  return {
    id: hex(32), age_s: 0, version: "0.97", os: "macOS", lang: "cs", source: "web", track: "serccc", geo: 1072330648,
    phys: "full", phys_ver: "g4", control: "radio", dur_s: 312, dist_m: 2140, opponents: 3, race: false, flips: 1,
    marshals: 2, motor: 17.5, fdr: 4.5, grip_f: 100, grip_r: 100, laps_ms: [18432, 18390], ap_laps_ms: [18630],
    laps_cut: 1, ...o,
  };
}
const newInstall = () => ({ install: hex(32), key: hex(64) });
const mkBatch = (inst, drives, o = {}) => ({ v: 1, install: inst.install, key_hash: sha256hex(inst.key), drives, ...o });

// ============ (a) bez databáze ============
describe("validace jízdy", () => {
  test("platná jízda projde a vrátí jen známá pole", () => {
    const r = checkDrive(mkDrive());
    assert.equal(r.ok, true);
    assert.equal(Object.keys(r.drive).length, 24);
  });
  test("neznámý nebo chybějící klíč", () => {
    const d = mkDrive();
    assert.equal(checkDrive({ ...d, extra: 1 }).ok, false);
    const { laps_cut, ...bez } = d;
    assert.equal(checkDrive(bez).ok, false);
  });
  test("vadná jízda s platným id vrátí id, bez platného id ne", () => {
    assert.equal(checkDrive(mkDrive({ os: "Linux" })).id.length, 32);
    assert.equal(checkDrive({ ...mkDrive({ os: "Linux" }), id: "ZZ" }).id, null);
    assert.equal(checkDrive(null).id, null);
    assert.equal(checkDrive([]).ok, false);
  });
  const bad = {
    "age_s mimo rozsah": { age_s: 7776001 },
    "age_s desetinné": { age_s: 1.5 },
    "age_s záporné": { age_s: -1 },
    "verze 0.95": { version: "0.95" },
    "verze se čtyřmi čísly": { version: "0.96.1.0" },
    "verze text": { version: "abc" },
    "systém": { os: "Linux" },
    "jazyk": { lang: "de" },
    "zdroj neznámý": { source: "steam" },
    "zdroj velkými": { source: "Store" },
    "trať velkými": { track: "SERCCC" },
    "trať krátká": { track: "a" },
    "geo záporné": { geo: -1 },
    "geo příliš velké": { geo: 4294967296 },
    "geo desetinné": { geo: 1.5 },
    "geo text": { geo: "5" },
    "fyzika": { phys: "x" },
    "verze fyziky": { phys_ver: "G4" },
    "ovládání": { control: "mouse" },
    "dur_s příliš": { dur_s: 86401, dist_m: 0 },
    "dist_m příliš": { dist_m: 1500001, dur_s: 86400 },
    "průměr nad 40 m/s": { dur_s: 10, dist_m: 401 },
    "soupeři 10": { opponents: 10 },
    "race jako číslo": { race: 1 },
    "flips 10001": { flips: 10001 },
    "marshals záporné": { marshals: -1 },
    "motor 2.9": { motor: 2.9 },
    "motor 40.1": { motor: 40.1 },
    "motor dvě místa": { motor: 17.55 },
    "fdr 0.99": { fdr: 0.99 },
    "fdr 20.01": { fdr: 20.01 },
    "fdr tři místa": { fdr: 4.505 },
    "grip 9": { grip_f: 9 },
    "grip 301": { grip_r: 301 },
    "grip desetinný": { grip_f: 100.5 },
    "kolo 2999 ms": { laps_ms: [2999] },
    "kolo 1200001 ms": { laps_ap: 1, ap_laps_ms: [1200001] },
    "201 kol": { laps_ms: Array(201).fill(20000) },
    "kola ne pole": { laps_ms: "x" },
    "kolo desetinné": { laps_ms: [20000.5] },
    "laps_cut 10001": { laps_cut: 10001 },
  };
  for (const [name, o] of Object.entries(bad)) {
    test(`zamítne: ${name}`, () => {
      const d = mkDrive(o);
      if ("laps_ap" in o) delete d.laps_ap;
      assert.equal(checkDrive(d).ok, false);
    });
  }
  const good = {
    "hranice 0 a 90 dní": { age_s: 7776000 },
    "verze 0.96": { version: "0.96" },
    "verze 1.2.3": { version: "1.2.3" },
    "nulová jízda": { dur_s: 0, dist_m: 0 },
    "průměr přesně 40 m/s": { dur_s: 10, dist_m: 400 },
    "fdr 4.55 a motor 17.5": { fdr: 4.55 },
    "motor 21.5 a fdr 5": { motor: 21.5, fdr: 5 },
    "hranice motoru 3 a 40": { motor: 3, fdr: 1 },
    "geo maximum": { geo: 4294967295 },
    "200 kol": { laps_ms: Array(200).fill(3000), ap_laps_ms: Array(200).fill(1200000) },
    "žádná kola": { laps_ms: [], ap_laps_ms: [] },
  };
  for (const [name, o] of Object.entries(good)) {
    test(`přijme: ${name}`, () => assert.equal(checkDrive(mkDrive(o)).ok, true));
  }
});

describe("validace dávky", () => {
  const ok = () => ({ v: 1, install: hex(32), key_hash: hex(64), drives: [{}] });
  test("platný obal", () => assert.equal(checkBatch(ok()).ok, true));
  test("vadné obaly", () => {
    for (const b of [
      null, [], "x", { ...ok(), v: 2 }, { ...ok(), install: "ABC" }, { ...ok(), install: hex(32).toUpperCase() },
      { ...ok(), key_hash: hex(32) }, { ...ok(), drives: [] }, { ...ok(), drives: Array(21).fill({}) },
      { ...ok(), drives: {} }, { ...ok(), extra: 1 }, { v: 1, install: hex(32), key_hash: hex(64) },
    ]) assert.equal(checkBatch(b).ok, false, JSON.stringify(b)?.slice(0, 80));
    assert.equal(checkBatch({ ...ok(), drives: Array(20).fill({}) }).ok, true);
  });
});

describe("pomocné funkce", () => {
  test("tokenOk a bearerOk", () => {
    assert.equal(tokenOk("abc", "abc"), true);
    assert.equal(tokenOk("abd", "abc"), false);
    assert.equal(tokenOk("", ""), false);
    assert.equal(tokenOk("abc", undefined), false);
    const rq = (h) => new Request("http://x/", { headers: h });
    assert.equal(bearerOk(rq(bearer("tajne")), "tajne"), true);
    assert.equal(bearerOk(rq(bearer("jine")), "tajne"), false);
    assert.equal(bearerOk(rq({ authorization: "tajne" }), "tajne"), false);
    assert.equal(bearerOk(rq(bearer("undefined")), undefined), false);
    assert.equal(bearerOk(rq(bearer("")), ""), false);
  });
  test("readBody čte skutečné bajty bez content-length", async () => {
    const stream = (n) =>
      new ReadableStream({ start(c) { for (let i = 0; i < n; i++) c.enqueue(new Uint8Array(1000)); c.close(); } });
    const mk = (n) => new Request("http://x/", { method: "POST", body: stream(n), duplex: "half" });
    assert.equal((await readBody(mk(5), 5000)).length, 5000);
    assert.equal(await readBody(mk(6), 5000), null);
  });
  test("splitStatements dělí podle -- @split a vynechává prázdné části", () => {
    const parts = splitStatements("-- komentář\n-- @split\nselect 1;\n-- @split\n\n-- @split\nselect 2;");
    assert.deepEqual(parts, ["select 1;", "select 2;"]);
  });
  test("schéma: každý příkaz je jediný (funkce mají $$)", () => {
    assert.ok(splitStatements("select 1\n-- @split\nselect 2").length === 2);
  });
});

describe("handlery bez databáze", () => {
  const saved = { ...process.env };
  after(() => {
    for (const k of ["DATABASE_URL", "STATS_ADMIN_TOKEN", "CRON_SECRET"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const noDb = () => {
    delete process.env.DATABASE_URL;
    delete process.env.STATS_ADMIN_TOKEN;
    delete process.env.CRON_SECRET;
  };
  test("špatná metoda a typ", async () => {
    noDb();
    for (const h of [drive, del]) {
      assert.equal((await get(h)).status, 405);
      assert.equal((await post(h, "{}", { "content-type": "text/plain" })).status, 415);
    }
    const r = await post(drive, "{}", { "content-type": "text/plain" });
    assert.deepEqual(await r.json(), { ok: false, error: "type" });
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal((await post(overview, "{}")).status, 405);
    assert.equal((await post(cleanup, "{}")).status, 405);
  });
  test("velikost těla: podle hlavičky i podle skutečných bajtů", async () => {
    noDb();
    const velke = JSON.stringify({ pad: "x".repeat(65 * 1024) });
    assert.equal((await post(drive, velke)).status, 413);
    // bez content-length, tělo ze streamu
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(velke)); c.close(); } });
    const r = await drive.fetch(new Request(URL0 + "x", { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" }));
    assert.equal(r.status, 413);
    assert.equal((await post(del, "x".repeat(5000))).status, 413);
  });
  test("vadný JSON, vadný obal", async () => {
    noDb();
    assert.deepEqual(await (await post(drive, "{nejson")).json(), { ok: false, error: "json" });
    assert.equal((await post(drive, "\xff\xfe")).status, 400);
    assert.deepEqual(await (await post(drive, { v: 1 })).json(), { ok: false, error: "fields" });
    assert.equal((await post(del, { v: 1, install: hex(32), key: "x" })).status, 400);
    assert.equal((await post(del, { v: 1, install: hex(32), key: hex(64), extra: 1 })).status, 400);
  });
  test("chybějící DATABASE_URL = 503 config", async () => {
    noDb();
    const inst = newInstall();
    const r = await post(drive, mkBatch(inst, [mkDrive()]));
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { ok: false, error: "config" });
    assert.equal((await post(del, { v: 1, install: inst.install, key: inst.key })).status, 503);
    process.env.STATS_ADMIN_TOKEN = "t-admin";
    process.env.CRON_SECRET = "t-cron";
    assert.equal((await get(overview, bearer("t-admin"))).status, 503);
    assert.equal((await get(cleanup, bearer("t-cron"))).status, 503);
  });
  test("přehled a úklid: token, bez nastaveného tajemství vždy 401", async () => {
    noDb();
    assert.equal((await get(overview)).status, 401);
    assert.equal((await get(overview, bearer("undefined"))).status, 401);
    assert.equal((await get(cleanup, bearer(""))).status, 401);
    assert.equal((await get(cleanup, bearer("undefined"))).status, 401);
    process.env.STATS_ADMIN_TOKEN = "t-admin";
    process.env.CRON_SECRET = "t-cron";
    assert.deepEqual(await (await get(overview, bearer("zle"))).json(), { ok: false, error: "auth" });
    assert.equal((await get(cleanup, bearer("t-admin"))).status, 401);
    for (const q of ["?days=0", "?days=366", "?days=abc", "?days=1.5", "?days=-1", "?days="]) {
      assert.equal((await get(overview, bearer("t-admin"), q)).status, 400, q);
    }
  });
  test("tracks: vadné parametry, metoda, hlavičky chyb, 503", async () => {
    noDb();
    const q = (qs, method = "GET") => tracks.fetch(new Request(URL0 + "tracks" + qs, { method }));
    const okq = "?phys=lite&phys_ver=g4&class=17.5T";
    assert.equal((await q(okq, "POST")).status, 405);
    for (const qs of [
      "", "?phys=lite", "?phys=lite&phys_ver=g4", "?phys=x&phys_ver=g4&class=open", "?phys=lite&phys_ver=G4&class=open",
      "?phys=lite&phys_ver=&class=open", "?phys=lite&phys_ver=g4&class=17.5", "?phys=lite&phys_ver=g4&class=OPEN",
      okq + "&x=1", okq + "&phys=full", "?phys=lite&phys_ver=abcdefghijklm&class=open", "?phys=lite&phys_ver=g%204&class=open",
    ]) {
      const r = await q(qs);
      assert.equal(r.status, 400, qs);
      assert.deepEqual(await r.json(), { ok: false, error: "fields" });
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
    const r = await q(okq);
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("cache-control"), "no-store");
  });
  test("summary: metoda, parametry navíc, 503", async () => {
    noDb();
    const q = (qs, method = "GET") => summary.fetch(new Request(URL0 + "summary" + qs, { method }));
    assert.equal((await q("", "POST")).status, 405);
    for (const qs of ["?days=30", "?x"]) {
      const r = await q(qs);
      assert.equal(r.status, 400, qs);
      assert.deepEqual(await r.json(), { ok: false, error: "fields" });
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
    const r = await q("");
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("cache-control"), "no-store");
  });
  test("jen vadné jízdy v dávce: odpověď bez databáze", async () => {
    process.env.DATABASE_URL = "postgresql://u:p@x.invalid/db";
    const inst = newInstall();
    const d = mkDrive({ os: "Linux" });
    const r = await post(drive, mkBatch(inst, [d, { id: "zz" }]));
    assert.deepEqual(await r.json(), { ok: true, done: [d.id], accepted: 0, duplicate: 0, rejected: 2 });
  });
  test("nedostupná databáze = 502 a v odpovědi ani výpisu není připojovací řetězec", async () => {
    process.env.DATABASE_URL = "postgresql://uzivatel:tajneheslo@db-test.invalid/db";
    setEndpointForTests(() => "http://127.0.0.1:1/sql");
    const logy = [];
    const orig = console.error;
    console.error = (...a) => logy.push(a.join(" "));
    try {
      const r = await post(drive, mkBatch(newInstall(), [mkDrive()]));
      assert.equal(r.status, 502);
      const t = await r.text();
      assert.deepEqual(JSON.parse(t), { ok: false, error: "upstream" });
      assert.ok(logy.length >= 1);
      for (const s of [t, ...logy]) assert.ok(!/tajneheslo|uzivatel|db-test/.test(s), s);
    } finally {
      console.error = orig;
      setEndpointForTests(null);
    }
  });
});

// ============ (b) s databází ============
const MODE = dbMode();
describe("databáze", { skip: MODE ? false : "databázové testy přeskočeny: nastav STATS_TEST_DATABASE_URL nebo STATS_TEST_DOCKER=1" }, () => {
  let env;
  const made = [];
  const keep = (i) => (made.push(i.install), i);
  const inst = () => keep(newInstall());
  const raw = (q, p = []) => sql(q, p);
  const one = async (q, p = []) => Object.values((await raw(q, p))[0])[0];
  const send = async (i, drives) => {
    const r = await post(drive, mkBatch(i, drives));
    return { status: r.status, body: await r.json() };
  };
  const prague = (msAgo) =>
    new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Prague" }).format(new Date(Date.now() - msAgo));
  const countDrives = (i) => one("select count(*)::int from stats_drives where install = $1::uuid", [i.install]);
  const savedEnv = {};

  before(async () => {
    for (const k of ["DATABASE_URL", "STATS_ADMIN_TOKEN", "CRON_SECRET"]) savedEnv[k] = process.env[k];
    env = await setupDb();
    process.env.STATS_ADMIN_TOKEN = "t-admin";
    process.env.CRON_SECRET = "t-cron";
  });
  after(async () => {
    try {
      if (env && made.length) await raw("delete from stats_installs where id = any($1::uuid[])", [`{${made.join(",")}}`]);
    } catch {}
    if (env) await env.teardown();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("schéma jde pustit opakovaně", async () => {
    const i = inst();
    await send(i, [mkDrive()]);
    const n = await applySchema();
    assert.ok(n >= 10);
    await applySchema();
    assert.equal(await countDrives(i), 1);
  });

  test("přijetí jízd a opakování téže dávky", async () => {
    const i = inst();
    const ds = [mkDrive(), mkDrive({ track: "roeselare", os: "Windows" })];
    const r1 = await send(i, ds);
    assert.equal(r1.status, 200);
    assert.deepEqual(r1.body, { ok: true, done: ds.map((d) => d.id), accepted: 2, duplicate: 0, rejected: 0 });
    const r2 = await send(i, ds);
    assert.deepEqual(r2.body, { ok: true, done: ds.map((d) => d.id), accepted: 0, duplicate: 2, rejected: 0 });
    assert.equal(await countDrives(i), 2);
    const row = (await raw("select * from stats_drives where install = $1::uuid and id = $2::uuid", [i.install, ds[0].id]))[0];
    assert.equal(row.day, prague(0));
    assert.equal(row.class, "17.5T");
    assert.deepEqual(row.laps_ms, [18432, 18390]);
    // opakované id uvnitř jedné dávky
    const j = inst();
    const d = mkDrive();
    const r3 = await send(j, [d, d, d]);
    assert.deepEqual(r3.body, { ok: true, done: [d.id], accepted: 1, duplicate: 2, rejected: 0 });
  });

  test("den jízdy se počítá z age_s podle hodin serveru v pásmu Europe/Prague", async () => {
    const i = inst();
    const d = mkDrive({ age_s: 3 * 86400 });
    await send(i, [d]);
    const day = await one("select to_char(day, 'YYYY-MM-DD') from stats_drives where install = $1::uuid", [i.install]);
    assert.equal(day, prague(3 * 86400 * 1000));
    assert.equal(await one("select to_char(received, 'YYYY-MM-DD') from stats_drives where install = $1::uuid", [i.install]), prague(0));
  });

  test("souběžné odeslání téže dávky nezdvojí jízdy", async () => {
    const i = inst();
    const ds = Array.from({ length: 5 }, () => mkDrive());
    const rs = await Promise.all(Array.from({ length: 6 }, () => send(i, ds)));
    for (const r of rs) assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(rs.reduce((s, r) => s + r.body.accepted, 0), 5);
    assert.equal(await countDrives(i), 5);
    assert.equal(await one("select count(*)::int from stats_installs where id = $1::uuid", [i.install]), 1);
  });

  test("vadná jízda v dávce neshodí ostatní", async () => {
    const i = inst();
    const a = mkDrive();
    const b = mkDrive({ fdr: 4.555 });
    const r = await send(i, [a, b, { id: "nic" }, "text"]);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, done: [a.id, b.id], accepted: 1, duplicate: 0, rejected: 3 });
    assert.equal(await countDrives(i), 1);
  });

  test("cizí klíč: 403, nic se nezmění; stejné id jízdy u cizí instalace nic nepřepíše ani neprozradí", async () => {
    const a = inst();
    const d = mkDrive({ track: "serccc", dur_s: 100, dist_m: 500 });
    await send(a, [d]);
    // táž instalace, jiný klíč
    const r = await post(drive, mkBatch({ install: a.install, key: hex(64) }, [mkDrive()]));
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { ok: false, error: "key" });
    assert.equal(await countDrives(a), 1);
    // jiná instalace, stejné id jízdy a jiná data
    const b = inst();
    const r2 = await send(b, [{ ...d, track: "jinatrat", dur_s: 999, dist_m: 999 }]);
    assert.deepEqual(r2.body, { ok: true, done: [d.id], accepted: 1, duplicate: 0, rejected: 0 });
    const ra = (await raw("select track, dur_s from stats_drives where install = $1::uuid and id = $2::uuid", [a.install, d.id]))[0];
    assert.deepEqual({ ...ra }, { track: "serccc", dur_s: 100 });
    assert.equal(await countDrives(b), 1);
  });

  test("limit 30 dávek za hodinu na instalaci", async () => {
    const i = inst();
    assert.equal((await send(i, [mkDrive()])).status, 200);
    await raw("update stats_installs set win_count = 29 where id = $1::uuid", [i.install]);
    assert.equal((await send(i, [mkDrive()])).status, 200);
    const r = await send(i, [mkDrive()]);
    assert.equal(r.status, 429);
    assert.deepEqual(r.body, { ok: false, error: "busy" });
    // po hodině se okno obnoví
    await raw("update stats_installs set win_start = now() - interval '61 minutes' where id = $1::uuid", [i.install]);
    assert.equal((await send(i, [mkDrive()])).status, 200);
  });

  test("limit 30 dávek skutečně počítá požadavky", async () => {
    const i = inst();
    const d = mkDrive();
    let last;
    for (let n = 0; n < 31; n++) last = await send(i, [d]);
    assert.equal(last.status, 429);
  });

  test("zdroj instalace: web i store se přijmou a uloží", async () => {
    const i = inst();
    const r = await send(i, [mkDrive({ source: "web" }), mkDrive({ source: "store" })]);
    assert.equal(r.status, 200);
    assert.deepEqual(
      (await raw("select source from stats_drives where install = $1::uuid order by source", [i.install])).map((x) => x.source),
      ["store", "web"],
    );
  });

  test("limit 400 jízd za den na instalaci", async () => {
    const i = inst();
    await send(i, [mkDrive()]);
    await raw(
      `insert into stats_drives (install, id, day, received, version, os, lang, source, track, geo, phys, phys_ver, control,
         dur_s, dist_m, opponents, race, flips, marshals, motor, fdr, grip_f, grip_r, laps_ms, ap_laps_ms, laps_cut)
       select $1::uuid, gen_random_uuid(), (now() at time zone 'Europe/Prague')::date, (now() at time zone 'Europe/Prague')::date,
         '0.97', 'macOS', 'cs', 'web', 'serccc', 1, 'full', 'g4', 'radio', 10, 10, 0, false, 0, 0, 17.5, 4.5, 100, 100, '{}', '{}', 0
       from generate_series(1, 394)`,
      [i.install],
    );
    assert.equal(await countDrives(i), 395);
    const r6 = await send(i, Array.from({ length: 6 }, () => mkDrive()));
    assert.equal(r6.status, 429);
    assert.equal(await countDrives(i), 395);
    const r5 = await send(i, Array.from({ length: 5 }, () => mkDrive()));
    assert.equal(r5.status, 200);
    assert.equal(await countDrives(i), 400);
  });

  test("limity celkem: 300 nových instalací za hodinu a 50 000 jízd za den", async () => {
    const hour = "date_trunc('hour', now())";
    const day = "((now() at time zone 'Europe/Prague')::date::timestamp at time zone 'Europe/Prague')";
    const setc = (kind, b, n) =>
      raw(`insert into stats_counters (kind, bucket, n) values ($1, ${b}, $2::int) on conflict (kind, bucket) do update set n = excluded.n`, [kind, String(n)]);
    const getc = async (kind, b) => (await raw(`select n from stats_counters where kind = $1 and bucket = ${b}`, [kind]))[0]?.n ?? 0;
    const oldInst = await getc("inst", hour);
    const oldDrive = await getc("drive", day);
    try {
      const known = inst();
      await send(known, [mkDrive()]);
      await setc("inst", hour, 300);
      const r = await send(inst(), [mkDrive()]);
      assert.equal(r.status, 429);
      assert.equal((await send(known, [mkDrive()])).status, 200, "známá instalace není omezena limitem nových");
      await setc("inst", hour, oldInst);
      await setc("drive", day, 49999);
      const r2 = await send(known, [mkDrive(), mkDrive()]);
      assert.equal(r2.status, 429);
      assert.equal((await send(known, [mkDrive()])).status, 200);
    } finally {
      await setc("inst", hour, oldInst);
      await setc("drive", day, oldDrive);
    }
  });

  test("smazání: špatný klíč, správný klíč a kaskáda, opakování, neznámá instalace", async () => {
    const i = inst();
    await send(i, [mkDrive(), mkDrive(), mkDrive()]);
    const bad = await post(del, { v: 1, install: i.install, key: hex(64) });
    assert.equal(bad.status, 403);
    assert.deepEqual(await bad.json(), { ok: false, error: "key" });
    assert.equal(await countDrives(i), 3);
    const ok = await post(del, { v: 1, install: i.install, key: i.key });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, deleted: 3 });
    assert.equal(await countDrives(i), 0);
    assert.equal(await one("select count(*)::int from stats_installs where id = $1::uuid", [i.install]), 0);
    const again = await post(del, { v: 1, install: i.install, key: i.key });
    assert.deepEqual(await again.json(), { ok: true, deleted: 0 });
    const unknown = await post(del, { v: 1, install: hex(32), key: hex(64) });
    assert.deepEqual(await unknown.json(), { ok: true, deleted: 0 });
    // po smazání může stejné číslo instalace začít znovu (nový souhlas)
    assert.equal((await send(i, [mkDrive()])).status, 200);
  });

  test("přehled: součty, dny s nulou, třídy, hráči distinct, token", async () => {
    await raw("delete from stats_installs");
    await raw("delete from stats_monthly");
    const A = inst();
    const B = inst();
    const C = inst();
    const D = (o) => mkDrive({ dur_s: 3600, dist_m: 36000, laps_ms: [20000, 21000, 22000], ap_laps_ms: [25000], ...o });
    await send(A, [
      D({ motor: 21.5, fdr: 5.0 }),                         // 21.5T
      D({ motor: 21.5, fdr: 4.95 }),                        // open (převod pod hranicí)
      D({ motor: 17.5, fdr: 4.5, age_s: 86400 * 2 }),       // 17.5T, před dvěma dny
      D({ motor: 17.5, fdr: 4.45 }),                        // open
    ]);
    await send(B, [
      D({ motor: 17.5, fdr: 6.0, os: "Windows", lang: "en", control: "keyboard", phys: "lite", version: "0.98", track: "roeselare", source: "store" }), // 17.5T
      D({ motor: 17.5, fdr: 4.5, grip_f: 99 }),             // open (přilnavost)
      D({ motor: 17.5, fdr: 4.5, grip_r: 101 }),            // open
    ]);
    await send(C, [D({ motor: 13.5, fdr: 5, control: "adapter", age_s: 86400 * 40 })]); // mimo 30 dní, open
    const r = await get(overview, bearer("t-admin"), "?days=30");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const o = await r.json();
    assert.equal(o.ok, true);
    assert.equal(o.days, 30);
    assert.equal(o.to, prague(0));
    assert.equal(o.from, prague(29 * 86400 * 1000));
    assert.deepEqual(o.totals, { players: 2, new_players: 3, drives: 7, laps: 21, ap_laps: 7, hours: 7, km: 252 });
    assert.equal(o.by_day.length, 30);
    assert.equal(o.by_day[0].day, o.from);
    assert.equal(o.by_day[29].day, o.to);
    const days = o.by_day.map((x) => x.day);
    assert.deepEqual(days, [...days].sort());
    assert.equal(new Set(days).size, 30);
    const today = o.by_day[29];
    assert.equal(today.drives, 6);
    assert.equal(today.players, 2);
    assert.equal(today.new_players, 3);
    assert.equal(today.laps, 18);
    assert.equal(today.hours, 6);
    assert.equal(today.km, 216);
    const twoAgo = o.by_day.find((x) => x.day === prague(2 * 86400 * 1000));
    assert.equal(twoAgo.drives, 1);
    assert.equal(twoAgo.players, 1);
    assert.equal(twoAgo.new_players, 0);
    assert.equal(o.by_day.filter((x) => x.drives === 0).length, 28);
    assert.ok(o.by_day.filter((x) => x.drives === 0).every((x) => x.players === 0 && x.laps === 0 && x.hours === 0 && x.km === 0));
    const cls = Object.fromEntries(o.by_class.map((x) => [x.key, x.drives]));
    assert.deepEqual(cls, { "17.5T": 2, "21.5T": 1, open: 4 });
    assert.deepEqual(o.by_class[0].key, "open");
    const key = (list) => Object.fromEntries(list.map((x) => [x.key, { p: x.players, d: x.drives }]));
    assert.deepEqual(key(o.by_os), { macOS: { p: 2, d: 6 }, Windows: { p: 1, d: 1 } });
    assert.deepEqual(key(o.by_version), { "0.97": { p: 2, d: 6 }, "0.98": { p: 1, d: 1 } });
    assert.deepEqual(key(o.by_lang), { cs: { p: 2, d: 6 }, en: { p: 1, d: 1 } });
    assert.equal(o.by_control.find((x) => x.key === "radio").players, 2);
    assert.equal(o.by_control.find((x) => x.key === "keyboard").drives, 1);
    assert.ok(!o.by_control.some((x) => x.key === "adapter"));
    assert.deepEqual(key(o.by_phys), { full: { p: 2, d: 6 }, lite: { p: 1, d: 1 } });
    assert.deepEqual(key(o.by_source), { web: { p: 2, d: 6 }, store: { p: 1, d: 1 } });
    assert.equal(o.by_source[0].key, "web");
    assert.equal(o.by_track.find((x) => x.key === "serccc").drives, 6);
    for (const l of [o.by_version, o.by_os, o.by_lang, o.by_track, o.by_control, o.by_phys, o.by_class, o.by_source]) {
      const pl = l.map((x) => x.players);
      assert.deepEqual(pl, [...pl].sort((a, b) => b - a));
    }
    // verze po dnech: B dnes jel s 0.97 i 0.98, počítá se jen s novější; prázdné dny v seznamu nejsou
    assert.deepEqual(o.by_day_version, [
      { day: prague(2 * 86400 * 1000), version: "0.97", players: 1 },
      { day: prague(0), version: "0.97", players: 1 },
      { day: prague(0), version: "0.98", players: 1 },
    ]);
    for (const d of o.by_day) {
      const s = o.by_day_version.filter((x) => x.day === d.day).reduce((a, x) => a + x.players, 0);
      assert.equal(s, d.players, "součet verzí = hráči za den " + d.day);
    }
    // řazení verzí je číselné: 0.100 je novější než 0.99
    await send(A, [D({ version: "0.99" }), D({ version: "0.100" })]);
    const oV = await (await get(overview, bearer("t-admin"), "?days=1")).json();
    assert.deepEqual(oV.by_day_version.map((x) => x.version), ["0.100", "0.98"]);
    await raw("delete from stats_drives where version in ('0.99', '0.100')");
    const text = JSON.stringify(o);
    for (const x of made) assert.ok(!text.includes(x));
    // 365 dní zahrne i jízdu před 40 dny
    const o365 = await (await get(overview, bearer("t-admin"), "?days=365")).json();
    assert.equal(o365.totals.drives, 8);
    assert.equal(o365.totals.players, 3);
    assert.equal(o365.by_day.length, 365);
    const o1 = await (await get(overview, bearer("t-admin"), "?days=1")).json();
    assert.equal(o1.by_day.length, 1);
    assert.equal(o1.from, o1.to);
    // výchozí 30 dní, token
    assert.equal((await (await get(overview, bearer("t-admin"))).json()).days, 30);
    assert.equal((await get(overview)).status, 401);
    assert.equal((await get(overview, bearer("jiny"))).status, 401);
  });

  test("hranice tříd: motor 21.5 a převod 5.0, motor 17.5 a převod 4.5", async () => {
    const i = inst();
    const cases = [
      [21.5, 5.0, 100, 100, "21.5T"], [21.5, 4.99, 100, 100, "open"], [21.5, 5.01, 100, 100, "21.5T"],
      [17.5, 4.5, 100, 100, "17.5T"], [17.5, 4.49, 100, 100, "open"], [17.5, 4.51, 100, 100, "17.5T"],
      [17.5, 4.5, 100, 99, "open"], [17.5, 4.5, 101, 100, "open"], [21.5, 5.0, 99, 100, "open"],
      [21.0, 5.0, 100, 100, "open"], [13.5, 8.0, 100, 100, "open"],
      // přilnavost 125–145 u obou (včetně krajů), jinak open
      [21.5, 5.0, 125, 125, "21.5T"], [21.5, 5.0, 145, 145, "21.5T"], [17.5, 4.5, 130, 140, "17.5T"],
      [21.5, 4.99, 130, 130, "open"], [17.5, 4.49, 130, 130, "open"], [13.5, 8.0, 130, 130, "open"],
      [21.5, 5.0, 124, 130, "open"], [21.5, 5.0, 130, 146, "open"], [21.5, 5.0, 100, 130, "open"],
      [21.5, 5.0, 130, 100, "open"], [21.5, 5.0, 99, 100, "open"], [21.5, 5.0, 101, 100, "open"],
      [21.5, 5.0, 124, 124, "open"], [21.5, 5.0, 146, 146, "open"],
    ];
    const ds = cases.map(([motor, fdr, grip_f, grip_r]) => mkDrive({ motor, fdr, grip_f, grip_r }));
    let accepted = 0;
    for (let k = 0; k < ds.length; k += 20) accepted += (await send(i, ds.slice(k, k + 20))).body.accepted; // dávka má nejvýš 20 jízd
    assert.equal(accepted, cases.length);
    for (let n = 0; n < cases.length; n++) {
      const c = await one("select class from stats_drives where install = $1::uuid and id = $2::uuid", [i.install, ds[n].id]);
      assert.equal(c, cases[n][4], JSON.stringify(cases[n]));
    }
  });

  test("migrace třídy: staré pravidlo se přepíše, data zůstanou, druhé spuštění nic nepřepisuje", async () => {
    const i = inst();
    const ds = [
      mkDrive({ motor: 21.5, fdr: 5.0, grip_f: 100, grip_r: 100 }),
      mkDrive({ motor: 21.5, fdr: 5.0, grip_f: 130, grip_r: 130 }),
      mkDrive({ motor: 17.5, fdr: 4.5, grip_f: 99, grip_r: 100 }),
    ];
    assert.equal((await send(i, ds)).body.accepted, 3);
    const cls = async () => Promise.all(ds.map((d) => one("select class from stats_drives where install = $1::uuid and id = $2::uuid", [i.install, d.id])));
    assert.deepEqual(await cls(), ["21.5T", "21.5T", "open"]);
    // vrátí sloupec do původní definice (jako živá tabulka před nasazením)
    await raw(`alter table stats_drives drop column class, add column class text generated always as (
      case when grip_f = 100 and grip_r = 100 and motor = 21.5 and fdr >= 5.0 then '21.5T'
           when grip_f = 100 and grip_r = 100 and motor = 17.5 and fdr >= 4.5 then '17.5T' else 'open' end) stored`);
    assert.deepEqual(await cls(), ["21.5T", "open", "open"]);
    const relfile = () => one("select relfilenode::text from pg_class where oid = 'stats_drives'::regclass");
    const before = await relfile();
    await applySchema();
    assert.deepEqual(await cls(), ["21.5T", "21.5T", "open"]);
    const after = await relfile();
    assert.notEqual(after, before, "první spuštění tabulku přepíše");
    await applySchema();
    assert.equal(await relfile(), after, "druhé spuštění tabulku nepřepisuje");
    assert.deepEqual(await cls(), ["21.5T", "21.5T", "open"]);
  });

  test("úklid: jízdy starší 12 měsíců do měsíčních součtů, instalace bez jízd pryč, opakování nic nezdvojí", async () => {
    await raw("delete from stats_installs");
    await raw("delete from stats_monthly");
    const A = inst();
    const B = inst();
    const emptyOld = inst();
    const emptyNew = inst();
    for (const i of [A, B, emptyOld, emptyNew]) await send(i, [mkDrive()]);
    await raw("delete from stats_drives where install = any($1::uuid[])", [`{${emptyOld.install},${emptyNew.install}}`]);
    await raw("update stats_installs set last_day = (now() - interval '13 months')::date where id = $1::uuid", [emptyOld.install]);
    const ins = (i, id, dayExpr, o = {}) =>
      raw(
        `insert into stats_drives (install, id, day, received, version, os, lang, source, track, geo, phys, phys_ver, control,
           dur_s, dist_m, opponents, race, flips, marshals, motor, fdr, grip_f, grip_r, laps_ms, ap_laps_ms, laps_cut)
         values ($1::uuid, $2::uuid, ${dayExpr}, ${dayExpr}, '0.96', 'macOS', 'cs', 'web', $3, 7, 'full', 'g4', 'radio',
           $4::int, $5::int, 0, false, 0, 0, 17.5, 4.5, 100, 100, $6::int[], '{}', 0)`,
        [i.install, id, o.track || "serccc", String(o.dur ?? 100), String(o.dist ?? 500), o.laps || "{20000,21000}"],
      );
    const month = "date_trunc('month', now() - interval '14 months')::date";
    await ins(A, hex(32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"), `${month} + 2`);
    await ins(A, "00000000-0000-0000-0000-000000000002", `${month} + 5`, { laps: "{20000}" });
    await ins(A, "00000000-0000-0000-0000-000000000003", `${month} + 5`, { laps: "{}" });
    await ins(B, "00000000-0000-0000-0000-000000000004", `${month} + 5`);
    await ins(B, "00000000-0000-0000-0000-000000000005", `${month} + 6`, { track: "roeselare" });
    const before = await countDrives(A);
    assert.equal(before, 4);
    const c = await get(cleanup, bearer("t-cron"));
    assert.equal(c.status, 200);
    const cj = await c.json();
    assert.equal(cj.ok, true);
    assert.equal(cj.moved, 5);
    assert.equal(cj.installs_deleted, 1);
    assert.equal(await countDrives(A), 1);
    assert.equal(await countDrives(B), 1);
    assert.equal(await one("select count(*)::int from stats_installs where id = $1::uuid", [emptyOld.install]), 0);
    assert.equal(await one("select count(*)::int from stats_installs where id = $1::uuid", [emptyNew.install]), 1);
    const m = await raw("select track, drives::int, laps::int, dist_m::int, dur_s::int, player_days::int from stats_monthly order by track");
    assert.equal(m.length, 2);
    const ser = m.find((x) => x.track === "serccc");
    assert.deepEqual({ ...ser }, { track: "serccc", drives: 4, laps: 5, dist_m: 2000, dur_s: 400, player_days: 3 });
    const roe = m.find((x) => x.track === "roeselare");
    assert.equal(roe.drives, 1);
    assert.equal(roe.player_days, 1);
    // opakované spuštění nic nezdvojí
    const c2 = await (await get(cleanup, bearer("t-cron"))).json();
    assert.equal(c2.moved, 0);
    assert.equal(c2.installs_deleted, 0);
    assert.equal(await one("select sum(drives)::int from stats_monthly"), 5);
    // pozdější úklid přičte do téhož měsíce
    await ins(B, "00000000-0000-0000-0000-000000000006", `${month} + 9`);
    await get(cleanup, bearer("t-cron"));
    assert.equal(await one("select sum(drives)::int from stats_monthly"), 6);
    assert.equal(await one("select count(*)::int from stats_monthly"), 2);
    // jízdy v přehledu nejsou duplicitně započtené a měsíční součty bez čísla instalace
    const cols = (await raw("select column_name from information_schema.columns where table_name = 'stats_monthly'")).map((x) => x.column_name);
    assert.ok(!cols.includes("install"));
    // auth
    assert.equal((await get(cleanup, bearer("t-admin"))).status, 401);
    assert.equal((await get(cleanup)).status, 401);
  });

  test("tracks: prázdná databáze, počty, týden, geo, hranice 5 hráčů, kvantily, open, oddělení fyziky/verze/třídy", async () => {
    const tr = (qs) => get(tracks, {}, "?" + qs);
    const Q = (phys, ver, cls) => `phys=${phys}&phys_ver=${ver}&class=${encodeURIComponent(cls)}`;
    await raw("delete from stats_installs");
    const empty = await tr(Q("full", "g4", "17.5T"));
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get("cache-control"), "public, s-maxage=300, max-age=60");
    assert.deepEqual(await empty.json(), { ok: true, tracks: [] });

    const acc = {}; // očekávané součty podle "trať/geo"
    const add = (key, install, d) => {
      const a = (acc[key] ??= { installs: new Set(), week: new Set(), laps: 0, dist: 0 });
      a.installs.add(install);
      if (d.age_s < 7 * 86400) a.week.add(install);
      a.laps += d.laps_ms.length;
      a.dist += d.dist_m;
    };
    const play = async (track, geo, laps, o = {}, extra = []) => {
      const i = inst();
      const ds = [mkDrive({ track, geo, laps_ms: laps, ap_laps_ms: [], dist_m: 2000, ...o }), ...extra.map((l) => mkDrive({ track, geo, laps_ms: l, ap_laps_ms: [], dist_m: 2000, ...o }))];
      const r = await send(i, ds);
      assert.equal(r.body.accepted, ds.length);
      for (const d of ds) add(`${track}/${geo}`, i.install, d);
      return i;
    };
    // serccc/1: 6 hráčů ve třídě, nejlepší kola 20000..25000, první hráč má další jízdy s horšími koly
    const bests = [23000, 20000, 25000, 21000, 24000, 22000];
    for (let n = 0; n < 6; n++) await play("serccc", 1, [bests[n] + 5000, bests[n]], {}, n === 0 ? [[40000], [bests[0] + 100]] : []);
    await play("serccc", 1, [15000], { phys: "lite" });                     // jiná fyzika
    await play("serccc", 1, []);                                            // bez kol: hráč, ale ne do kvantilů
    await play("serccc", 1, [26000, 27000], { motor: 13.5 }, [], );          // open
    await play("serccc", 1, [12000], { phys_ver: "g5" });                   // jiná verze fyziky
    await play("serccc", 1, [21500], { age_s: 10 * 86400, motor: 21.5, fdr: 5 }); // 21.5T, starší než týden
    await play("serccc", 2, [30000]);                                      // jiná geometrie téže trati
    await play("serccc", 2, [31000]);
    for (let n = 0; n < 4; n++) await play("roeselare", 3, [19000 + n * 100]);          // 4 hráči
    const five = [18400, 18000, 19000, 18200, 18800];
    for (const b of five) await play("tabor", 4, [b]);                                // přesně 5 hráčů

    const ref = (arr) => {
      const a = [...arr].sort((x, y) => x - y);
      return Array.from({ length: 19 }, (_, k) => a[Math.floor((5 * (k + 1) * a.length + 99) / 100) - 1]);
    };
    const get1 = async (qs) => {
      const r = await tr(qs);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("cache-control"), "public, s-maxage=300, max-age=60");
      const j = await r.json();
      assert.equal(j.ok, true);
      for (const x of made) assert.ok(!JSON.stringify(j).includes(x));
      return j.tracks;
    };
    const row = (list, track, geo) => list.find((t) => t.track === track && t.geo === geo);

    const t = await get1(Q("full", "g4", "17.5T"));
    assert.deepEqual(t.map((x) => [x.track, x.geo]), [["serccc", 1], ["tabor", 4], ["roeselare", 3], ["serccc", 2]]);
    const a1 = row(t, "serccc", 1);
    assert.equal(a1.players, acc["serccc/1"].installs.size);
    assert.equal(a1.players, 11);
    assert.equal(a1.players_week, acc["serccc/1"].week.size);
    assert.equal(a1.players_week, 10);
    assert.equal(a1.laps, acc["serccc/1"].laps);
    assert.equal(a1.km, Math.round(acc["serccc/1"].dist / 100) / 10);
    assert.equal(a1.class_players, 6);
    assert.deepEqual(a1.q, ref(bests));
    assert.equal(a1.q.length, 19);
    assert.deepEqual(a1.q, [...a1.q].sort((x, y) => x - y));
    const a2 = row(t, "serccc", 2);
    assert.equal(a2.players, 2);
    assert.equal(a2.class_players, 2);
    assert.deepEqual(a2.q, []);
    const rb = row(t, "roeselare", 3);
    assert.equal(rb.players, 4);
    assert.equal(rb.class_players, 4);
    assert.deepEqual(rb.q, []);
    const tb = row(t, "tabor", 4);
    assert.equal(tb.class_players, 5);
    assert.deepEqual(tb.q, ref(five));
    assert.equal(tb.q[0], 18000);
    assert.equal(tb.q[18], 19000);
    // open: bez q, ale s počtem hráčů
    const op = await get1(Q("full", "g4", "open"));
    assert.equal(row(op, "serccc", 1).class_players, 1);
    assert.ok(op.every((x) => Array.isArray(x.q) && x.q.length === 0));
    assert.equal(row(op, "serccc", 1).players, 11);
    // jiná třída, fyzika a verze fyziky
    const c215 = await get1(Q("full", "g4", "21.5T"));
    assert.equal(row(c215, "serccc", 1).class_players, 1);
    assert.deepEqual(row(c215, "serccc", 1).q, []);
    assert.equal(row(c215, "tabor", 4).class_players, 0);
    const lite = await get1(Q("lite", "g4", "17.5T"));
    assert.equal(row(lite, "serccc", 1).class_players, 1);
    assert.equal(row(lite, "serccc", 1).players, 11);
    const g5 = await get1(Q("full", "g5", "17.5T"));
    assert.equal(row(g5, "serccc", 1).class_players, 1);
    assert.equal(row(g5, "tabor", 4).class_players, 0);
    const g9 = await get1(Q("full", "g9", "17.5T"));
    assert.ok(g9.every((x) => x.class_players === 0 && x.q.length === 0));
    assert.equal(g9.length, 4);
    // pod 5 hráči nikdy q, i když je hráčů na trati víc v jiných třídách
    assert.deepEqual(row(c215, "serccc", 1).q, []);
  });

  test("summary: hranice 5 hráčů, instalace bez jízdy se nepočítá, starší měsíce zůstanou i po úklidu", async () => {
    await raw("delete from stats_installs");
    await raw("delete from stats_monthly");
    const read = async () => {
      const r = await get(summary);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("cache-control"), "public, s-maxage=3600, stale-while-revalidate=86400, max-age=300");
      const text = await r.text();
      for (const x of made) assert.ok(!text.includes(x));
      return JSON.parse(text);
    };
    assert.deepEqual(await read(), { ok: true, totals: null });
    const is = Array.from({ length: 6 }, () => inst());
    const d = () => mkDrive({ laps_ms: [20000, 21000], ap_laps_ms: [19000], dur_s: 1800, dist_m: 1500 });
    for (const i of is.slice(0, 4)) await send(i, [d()]);
    assert.deepEqual(await read(), { ok: true, totals: null });
    await send(is[4], [d(), d()]);
    // instalace bez uložené jízdy není hráč s jízdou
    await raw("insert into stats_installs (id, key_hash, first_day, last_day) select gen_random_uuid(), key_hash, first_day, last_day from stats_installs limit 1");
    const five = { ok: true, totals: { players: 5, hours: 3, km: 9, laps: 12 } };
    assert.deepEqual(await read(), five);
    // šestý hráč má jízdu starší než 12 měsíců: úklid ji přesune do měsíčních součtů, kola, hodiny a km zůstanou
    await send(is[5], [d(), d()]);
    await raw("update stats_drives set day = day - 400 where install = $1::uuid", [is[5].install]);
    assert.deepEqual((await read()).totals, { players: 6, hours: 4, km: 12, laps: 16 });
    assert.equal((await get(cleanup, bearer("t-cron"))).status, 200);
    assert.equal(await one("select count(*)::int from stats_monthly"), 1);
    assert.deepEqual((await read()).totals, { players: 5, hours: 4, km: 12, laps: 16 });
  });

  test("tracks: nejvýš 100 tratí", async () => {
    await raw("delete from stats_installs");
    const i = inst();
    await send(i, [mkDrive()]);
    await raw(
      `insert into stats_drives (install, id, day, received, version, os, lang, source, track, geo, phys, phys_ver, control,
         dur_s, dist_m, opponents, race, flips, marshals, motor, fdr, grip_f, grip_r, laps_ms, ap_laps_ms, laps_cut)
       select $1::uuid, gen_random_uuid(), (now() at time zone 'Europe/Prague')::date, (now() at time zone 'Europe/Prague')::date,
         '0.97', 'macOS', 'cs', 'web', 'trat' || g, g, 'full', 'g4', 'radio', 10, 10, 0, false, 0, 0, 17.5, 4.5, 100, 100, '{20000}', '{}', 0
       from generate_series(1, 120) g`,
      [i.install],
    );
    const t = (await (await get(tracks, {}, "?phys=full&phys_ver=g4&class=open")).json()).tracks;
    assert.equal(t.length, 100);
  });
});

test("adresa SQL přes HTTP jako v ovladači Neonu: api.<region>, bez hesla a portu", () => {
  assert.equal(
    sqlEndpoint("postgresql://u:p%40ss@ep-abc-123-pooler.eu-central-1.aws.neon.tech:5432/neondb?sslmode=require"),
    "https://api.eu-central-1.aws.neon.tech/sql",
  );

});
