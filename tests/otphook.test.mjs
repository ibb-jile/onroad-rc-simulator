// Testy webhooku Neon Auth send.otp (POST /api/account/otp-hook): podpis, jazyk e-mailu, opakované doručení, chyby Resendu.
// JWKS i Resend jsou místní HTTP servery, nic nemluví se skutečnou službou. Část bez databáze běží vždy, část s databází jen
// s STATS_TEST_DATABASE_URL nebo STATS_TEST_DOCKER=1 (jazyk e-mailu a idempotence jsou v databázi).
import { test, describe, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import router from "../api/account.js";
import loginStart from "../api/account/login/_start.js";
import cleanup from "../api/stats/cleanup.js";
import { platnostMinut, resetOtpHookForTests } from "../api/account/_otphook.js";
import { sha256hex, sql } from "../api/stats/_lib.js";
import { dbMode, setupDb } from "./dbenv.mjs";
import { startFakeNeon } from "./fake-neon-auth.mjs";

const b64u = (x) => Buffer.from(x).toString("base64url");
const hex = (n) => randomBytes(n / 2).toString("hex");
const KID = "test-kid-1";
const ENV = ["DATABASE_URL", "NEON_AUTH_BASE_URL", "RESEND_API_KEY", "RESEND_API_URL", "MAIL_FROM", "CRON_SECRET"];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
const restoreEnv = () => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
};

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const jwk = { ...publicKey.export({ format: "jwk" }), kid: KID };
const other = generateKeyPairSync("ed25519");

// Podpis přesně podle postupu Neon Auth (detached JWS nad `timestamp.base64url(raw)`).
function podepsat(raw, { ts = Date.now(), kid = KID, key = privateKey } = {}) {
  const header = b64u(JSON.stringify({ alg: "EdDSA", kid }));
  const input = `${header}.${b64u(`${ts}.${b64u(raw)}`)}`;
  return {
    "content-type": "application/json",
    "neon-better-auth-signature": `${header}..${b64u(sign(null, Buffer.from(input), key))}`,
    "neon-better-auth-signature-kid": kid,
    "neon-better-auth-timestamp": String(ts),
    "neon-better-auth-event-type": "send.otp",
  };
}

const udalost = (o = {}) => ({
  event_id: "ev-" + hex(12),
  event_type: "send.otp",
  timestamp: new Date().toISOString(),
  context: {},
  user: { email: `hrac-${hex(8)}@example.test` },
  event_data: { otp_code: String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000)), otp_type: "sign-in", expires_at: new Date(Date.now() + 5 * 60000).toISOString(), ip_address: "1.2.3.4", user_agent: "x" },
  ...o,
});
// Pošle přes router (jako ve Vercelu: přepsaná adresa s __p), tělo jako přesný řetězec.
const hook = (raw, headers) => router.fetch(new Request("https://onroadrc.test/api/account?__p=otp-hook", { method: "POST", headers, body: raw }));
async function poslat(ev, { podpis = {}, upravit = null } = {}) {
  const raw = JSON.stringify(ev);
  const h = podepsat(raw, podpis);
  const r = await hook(upravit ? upravit(raw) : raw, h);
  return { status: r.status, body: await r.json() };
}

// Místní náhrada Resendu.
async function startFakeResend() {
  const st = { calls: [], status: 200 };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    st.calls.push({ url: req.url, method: req.method, headers: req.headers, body: raw ? JSON.parse(raw) : null });
    res.writeHead(st.status, { "content-type": "application/json" });
    res.end(JSON.stringify(st.status < 300 ? { id: "r1" } : { message: "x" }));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  st.url = `http://127.0.0.1:${server.address().port}`;
  st.close = () => new Promise((ok) => server.close(ok));
  return st;
}

// Zachytí výpisy; po testech se kontroluje, že v nich není e-mail ani kód.
const logy = [];
const puvodniLog = { error: console.error, log: console.log, warn: console.warn };
const zachyt = () => { for (const k of Object.keys(puvodniLog)) console[k] = (...a) => logy.push(a.join(" ")); };
const uvolni = () => Object.assign(console, puvodniLog);

let fake;
let resend;
const MODE = dbMode();

async function spolecnyStart() {
  fake = await startFakeNeon({ jwks: { keys: [jwk] } });
  resend = await startFakeResend();
  process.env.NEON_AUTH_BASE_URL = fake.url;
  process.env.RESEND_API_KEY = "re_test_key";
  process.env.RESEND_API_URL = resend.url;
  delete process.env.MAIL_FROM;
  zachyt();
}
async function spolecnyKonec() {
  uvolni();
  if (fake) await fake.close();
  if (resend) await resend.close();
  restoreEnv();
}
function bezNaVypisech(...tajne) {
  const vse = logy.join("\n");
  for (const t of tajne) assert.ok(!vse.includes(t), "tajný údaj ve výpisu");
}

describe("webhook send.otp: podpis a zpracování bez databáze", () => {
  before(async () => {
    await spolecnyStart();
    process.env.DATABASE_URL = "postgresql://u:p@x.invalid/db"; // sem se v těchto testech nedojde
  });
  after(spolecnyKonec);
  beforeEach(() => { resetOtpHookForTests(); resend.calls.length = 0; resend.status = 200; process.env.RESEND_API_KEY = "re_test_key"; });

  test("špatná metoda 405, chybějící hlavičky 401", async () => {
    const g = await router.fetch(new Request("https://x.test/api/account/otp-hook"));
    assert.equal(g.status, 405);
    const r = await hook(JSON.stringify(udalost()), { "content-type": "application/json" });
    assert.equal(r.status, 401);
    assert.equal(resend.calls.length, 0);
  });
  test("podpis jiným klíčem, cizí kid, upravené tělo, staré a budoucí razítko: 401, nic se neodešle", async () => {
    const ev = udalost();
    assert.equal((await poslat(ev, { podpis: { key: other.privateKey } })).status, 401);
    assert.equal((await poslat(ev, { podpis: { kid: "cizi-kid" } })).status, 401);
    assert.equal((await poslat(ev, { upravit: (raw) => raw.replace(ev.event_data.otp_code, "000000") })).status, 401);
    assert.equal((await poslat(ev, { upravit: (raw) => raw + " " })).status, 401);
    assert.equal((await poslat(ev, { podpis: { ts: Date.now() - 6 * 60000 } })).status, 401);
    assert.equal((await poslat(ev, { podpis: { ts: Date.now() + 5 * 60000 } })).status, 401);
    // razítko v hlavičce nesedí s tím, nad čím se podepsalo
    const raw = JSON.stringify(ev);
    const h = podepsat(raw);
    h["neon-better-auth-timestamp"] = String(Date.now() - 1000);
    assert.equal((await hook(raw, h)).status, 401);
    // zkažený podpis
    const h2 = podepsat(raw);
    h2["neon-better-auth-signature"] = h2["neon-better-auth-signature"].slice(0, -4) + "AAAA";
    assert.equal((await hook(raw, h2)).status, 401);
    assert.equal(resend.calls.length, 0);
  });
  test("starší razítko do 5 minut projde přes podpis; JWKS se cachuje a neznámý kid ho neobnovuje častěji než za minutu", async () => {
    const hits0 = fake.jwksHits;
    const ev = udalost({ event_type: "jina.udalost" });
    const r = await poslat(ev, { podpis: { ts: Date.now() - 4 * 60000 } });
    assert.equal(r.status, 200);
    assert.equal(fake.jwksHits, hits0 + 1);
    await poslat(ev);
    assert.equal(fake.jwksHits, hits0 + 1, "druhé volání bere klíč z paměti");
    assert.equal((await poslat(ev, { podpis: { kid: "cizi" } })).status, 401);
    assert.equal((await poslat(ev, { podpis: { kid: "cizi2" } })).status, 401);
    assert.equal(fake.jwksHits, hits0 + 1, "neznámý kid do minuty JWKS nenačítá znovu");
  });
  test("JWKS nedostupný: 503 (Neon to zkusí znovu)", async () => {
    const puvodni = process.env.NEON_AUTH_BASE_URL;
    process.env.NEON_AUTH_BASE_URL = "http://127.0.0.1:1";
    try {
      assert.equal((await poslat(udalost())).status, 503);
    } finally {
      process.env.NEON_AUTH_BASE_URL = puvodni;
    }
  });
  test("jiný event_type a jiný otp_type: 200 a nic se neodešle", async () => {
    assert.equal((await poslat(udalost({ event_type: "user.created" }))).status, 200);
    for (const t of ["email-verification", "forget-password"]) {
      const ev = udalost();
      ev.event_data.otp_type = t;
      assert.equal((await poslat(ev)).status, 200, t);
    }
    assert.equal(resend.calls.length, 0);
  });
  test("tělo nad 16 kB se odmítne, vadný JSON a neúplná data 400", async () => {
    const velke = JSON.stringify(udalost({ context: { x: "a".repeat(17 * 1024) } }));
    assert.equal((await hook(velke, podepsat(velke))).status, 413);
    const bad = "{nejson";
    assert.equal((await hook(bad, podepsat(bad))).status, 400);
    const ev = udalost();
    ev.event_data.otp_code = "12";
    assert.equal((await poslat(ev)).status, 400);
    assert.equal(resend.calls.length, 0);
  });
  test("chybí RESEND_API_KEY: 503 a zápis do výpisu bez e-mailu", async () => {
    delete process.env.RESEND_API_KEY;
    const ev = udalost();
    assert.equal((await poslat(ev)).status, 503);
    assert.equal(resend.calls.length, 0);
    bezNaVypisech(ev.user.email, ev.event_data.otp_code);
    assert.ok(logy.some((l) => /otp-hook, config/.test(l)));
  });
  test("platnost z expires_at v minutách, nejméně 1, jinak 5", () => {
    const now = Date.UTC(2026, 11, 8, 12, 0, 0);
    assert.equal(platnostMinut(new Date(now + 5 * 60000).toISOString(), now), 5);
    assert.equal(platnostMinut(new Date(now + 10 * 60000).toISOString(), now), 10);
    assert.equal(platnostMinut(new Date(now + 5000).toISOString(), now), 1);
    assert.equal(platnostMinut(new Date(now - 5000).toISOString(), now), 1);
    assert.equal(platnostMinut(now + 120000, now), 2);
    assert.equal(platnostMinut(Math.floor((now + 180000) / 1000), now), 3);
    for (const x of [undefined, null, "blbost", {}, new Date(now + 3 * 86400000).toISOString()]) assert.equal(platnostMinut(x, now), 5, String(x));
  });
});

describe("webhook send.otp: s databází", { skip: MODE ? false : "databázové testy přeskočeny: nastav STATS_TEST_DATABASE_URL nebo STATS_TEST_DOCKER=1" }, () => {
  let env;
  before(async () => {
    env = await setupDb();
    await spolecnyStart();
    process.env.CRON_SECRET = "t-cron";
  });
  after(async () => {
    await spolecnyKonec();
    if (env) await env.teardown();
  });
  beforeEach(() => { resetOtpHookForTests(); resend.calls.length = 0; resend.status = 200; process.env.RESEND_API_KEY = "re_test_key"; delete process.env.MAIL_FROM; });

  const start = async (adr, lang) =>
    loginStart.fetch(new Request("https://x.test/api/account/login/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ v: 1, email: adr, lang }) }));

  test("jazyk uložený přes login/start: česky i anglicky, e-mail s kódem a bez jiných odkazů", async () => {
    for (const [lang, subj, txt] of [["cs", "Kód pro přihlášení: ", "Tvůj kód pro přihlášení do Onroad RC Simulatoru je "], ["en", "Sign-in code: ", "Your Onroad RC Simulator sign-in code is "]]) {
      const ev = udalost();
      assert.equal((await start(ev.user.email, lang)).status, 200);
      const r = await poslat(ev);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(resend.calls.length, 1);
      const c = resend.calls.pop();
      assert.equal(c.url, "/emails");
      assert.equal(c.method, "POST");
      assert.equal(c.headers.authorization, "Bearer re_test_key");
      assert.equal(c.headers["idempotency-key"], ev.event_id);
      assert.equal(c.body.from, "Onroad RC Simulator <noreply@onroadrc.cz>");
      assert.deepEqual(c.body.to, [ev.user.email]);
      assert.equal(c.body.subject, subj + ev.event_data.otp_code);
      assert.ok(c.body.text.startsWith(txt + ev.event_data.otp_code + "."), c.body.text);
      assert.ok(c.body.text.endsWith("— Onroad RC Simulator, onroadrc.cz"));
      assert.ok(c.body.html.includes(`>${ev.event_data.otp_code}<`));
      assert.ok(!/https?:\/\/|<img/i.test(c.body.html + c.body.text));
      if (lang === "cs") assert.ok(c.body.text.includes("Platí 5 minut."));
      else assert.ok(c.body.text.includes("valid for 5 minutes."));
    }
  });
  test("e-mail se normalizuje shodně v login/start a ve webhooku (velká písmena a mezery)", async () => {
    const ev = udalost();
    ev.user.email = ev.user.email.toLowerCase();
    assert.equal((await start("  " + ev.user.email.toUpperCase().replace("EXAMPLE.TEST", "Example.Test") + " ", "cs")).status, 200);
    assert.equal((await poslat(ev)).status, 200);
    assert.ok(resend.calls[0].body.subject.startsWith("Kód pro přihlášení"));
  });
  test("bez záznamu o jazyku a se starým záznamem (nad 15 minut) je e-mail anglicky; platnost podle expires_at", async () => {
    const ev = udalost();
    ev.event_data.expires_at = new Date(Date.now() + 10 * 60000).toISOString();
    assert.equal((await poslat(ev)).status, 200);
    assert.ok(resend.calls[0].body.subject.startsWith("Sign-in code: "));
    assert.ok(resend.calls[0].body.text.includes("valid for 10 minutes."));
    const ev2 = udalost();
    assert.equal((await start(ev2.user.email, "cs")).status, 200);
    await sql("update account_login_lang set created = now() - interval '16 minutes' where email_hash = $1", [sha256hex(ev2.user.email)]);
    assert.equal((await poslat(ev2)).status, 200);
    assert.ok(resend.calls[1].body.subject.startsWith("Sign-in code: "));
    const rows = await sql("select count(*)::int as n from account_login_lang where email_hash = $1", [sha256hex(ev2.user.email)]);
    assert.equal(Object.values(rows[0])[0], 0, "starý záznam se při čtení smaže");
    // česky a 1 minuta, 3 minuty (skloňování)
    const ev3 = udalost();
    ev3.event_data.expires_at = new Date(Date.now() + 20000).toISOString();
    await start(ev3.user.email, "cs");
    await poslat(ev3);
    assert.ok(resend.calls[2].body.text.includes("Platí 1 minutu."));
    const ev4 = udalost();
    ev4.event_data.expires_at = new Date(Date.now() + 180000).toISOString();
    await start(ev4.user.email, "cs");
    await poslat(ev4);
    assert.ok(resend.calls[3].body.text.includes("Platí 3 minuty."));
  });
  test("vlastní odesílatel z MAIL_FROM", async () => {
    process.env.MAIL_FROM = "Test <test@example.test>";
    assert.equal((await poslat(udalost())).status, 200);
    assert.equal(resend.calls[0].body.from, "Test <test@example.test>");
  });
  test("opakované doručení téhož event_id: Resend jen jednou, druhé doručení 200", async () => {
    const ev = udalost();
    assert.equal((await poslat(ev)).status, 200);
    const d = await poslat(ev);
    assert.equal(d.status, 200);
    assert.equal(d.body.duplicate, true);
    assert.equal(resend.calls.length, 1);
  });
  test("Resend 500: 502 a event se uvolní, další doručení se znovu pokusí; Resend 429 je taky 502", async () => {
    const ev = udalost();
    resend.status = 500;
    assert.equal((await poslat(ev)).status, 502);
    resend.status = 429;
    assert.equal((await poslat(ev)).status, 502);
    resend.status = 200;
    assert.equal((await poslat(ev)).status, 200);
    assert.equal(resend.calls.length, 3);
    assert.equal((await poslat(ev)).body.duplicate, true);
    assert.equal(resend.calls.length, 3);
  });
  test("Resend nedostupný (síť): 502", async () => {
    const puvodni = process.env.RESEND_API_URL;
    process.env.RESEND_API_URL = "http://127.0.0.1:1";
    try {
      assert.equal((await poslat(udalost())).status, 502);
    } finally {
      process.env.RESEND_API_URL = puvodni;
    }
  });
  test("Resend 422: zapíše se a vrátí 200 (opakování nepomůže), event zůstane zabraný", async () => {
    const ev = udalost();
    resend.status = 422;
    assert.equal((await poslat(ev)).status, 200);
    assert.equal(resend.calls.length, 1);
    resend.status = 200;
    assert.equal((await poslat(ev)).body.duplicate, true);
    assert.equal(resend.calls.length, 1);
    assert.ok(logy.some((l) => /Resend, stav 422/.test(l)));
  });
  test("denní úklid maže staré jazyky a čísla událostí, čerstvé nechá", async () => {
    await sql("insert into account_login_lang (email_hash, lang, created) values ('h-old', 'cs', now() - interval '2 hours'), ('h-new', 'en', now())");
    await sql("insert into account_otp_events (event_id, created) values ('e-old', now() - interval '2 days'), ('e-new', now())");
    const c = await cleanup.fetch(new Request("https://x.test/api/stats/cleanup", { headers: { authorization: "Bearer t-cron" } }));
    assert.equal(c.status, 200);
    const n = async (q) => Object.values((await sql(q))[0])[0];
    assert.equal(await n("select count(*)::int from account_login_lang where email_hash in ('h-old','h-new')"), 1);
    assert.equal(await n("select count(*)::int from account_otp_events where event_id in ('e-old','e-new')"), 1);
    assert.equal(await n("select count(*)::int from account_login_lang where email_hash = 'h-new'"), 1);
  });
  test("ve výpisech není žádný e-mail ani kód", () => {
    assert.ok(logy.length > 0);
    bezNaVypisech("@example.test", "re_test_key");
    assert.ok(!logy.some((l) => /\b[0-9]{6}\b/.test(l)), "šestimístný kód ve výpisu");
  });
});
