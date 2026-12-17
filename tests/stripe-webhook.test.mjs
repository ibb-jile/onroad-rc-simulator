// Testy webhooku Stripe (api/stripe-webhook.js). Spuštění: node --test tests/stripe-webhook.test.mjs
// GitHub i Resend se napodobují náhradním fetchem, žádné skutečné volání (Stripe se nevolá vůbec).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import handler from "../api/stripe-webhook.js";
import { TERMS_HTML } from "../api/_terms.js";
import { obsahModulu } from "../tools/generuj-terms.mjs";

const SECRET = "whsec_test_neni_skutecny";
const ID = "20261216-101010-abcdef";
const realFetch = globalThis.fetch;
let calls;
let issue;
let ghStatus;
let mails;
let resendStatus;

beforeEach(() => {
  calls = [];
  mails = [];
  resendStatus = 200;
  delete process.env.RESEND_API_URL;
  delete process.env.MAIL_FROM;
  process.env.RESEND_API_KEY = "re_test_key";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.GITHUB_REQUESTS_TOKEN = "test-token";
  process.env.REQUESTS_REPO = "owner/repo";
  process.env.REQUESTS_LABEL = "stitek";
  issue = { number: 77, title: "Dráha na přání: Hala Brno", labels: [{ name: "stitek" }, { name: "nezaplaceno" }], body: `Požadavek, ID \`${ID}\`.\n` };
  ghStatus = {};
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    const method = init?.method || "GET";
    if (u.host === "api.resend.com") {
      mails.push({ path: u.pathname, headers: init.headers, body: JSON.parse(init.body) });
      return resendStatus === 200 ? Response.json({ id: "r1" }) : new Response("x", { status: resendStatus });
    }
    calls.push({ method, path: u.pathname, body: init?.body ? JSON.parse(init.body) : null });
    const st = ghStatus[method];
    if (st) return new Response("x", { status: st });
    if (method === "GET" && u.pathname.endsWith("/issues/77")) return Response.json(issue);
    if (method === "POST" && u.pathname.endsWith("/issues/77/labels")) {
      for (const n of init ? JSON.parse(init.body).labels : []) if (!issue.labels.some((l) => l.name === n)) issue.labels.push({ name: n });
      return Response.json(issue.labels);
    }
    if (method === "DELETE" && u.pathname.includes("/issues/77/labels/")) {
      issue.labels = issue.labels.filter((l) => l.name !== decodeURIComponent(u.pathname.split("/").pop()));
      return Response.json(issue.labels);
    }
    return new Response("nope", { status: 404 });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const sessions = (o = {}) => ({
  type: "checkout.session.completed",
  data: { object: { object: "checkout.session", mode: "payment", payment_status: "paid", amount_total: 4500, currency: "eur", client_reference_id: ID, created: 1797500000, metadata: { request_id: ID, issue: "77", lang: "cs" }, customer_details: { email: "tajny@example.com", name: "Tajný Jan" }, ...o } },
});
function podpis(telo, { t = Math.floor(Date.now() / 1000), secret = SECRET, navic = [] } = {}) {
  const v1 = createHmac("sha256", secret).update(`${t}.${telo}`).digest("hex");
  return `t=${t},${navic.map((x) => `v1=${x}`).join(",")}${navic.length ? "," : ""}v1=${v1}`;
}
function posli(udalost, opt = {}, hlavicky = {}) {
  const telo = typeof udalost === "string" ? udalost : JSON.stringify(udalost);
  return handler.fetch(new Request("https://onroadrc.cz/api/stripe-webhook", { method: "POST", headers: { "stripe-signature": podpis(telo, opt), ...hlavicky }, body: telo }));
}
const zapisy = () => calls.filter((c) => c.method !== "GET");

test("jen POST", async () => {
  const res = await handler.fetch(new Request("https://onroadrc.cz/api/stripe-webhook", { method: "GET" }));
  assert.equal(res.status, 405);
});

test("platná platba: přidá štítek zaplaceno a odebere nezaplaceno", async () => {
  const res = await posli(sessions());
  assert.equal(res.status, 200);
  assert.deepEqual(zapisy().map((c) => c.method + " " + c.path.replace("/repos/owner/repo", "")), ["POST /issues/77/labels", "DELETE /issues/77/labels/nezaplaceno", "POST /issues/77/labels"]);
  assert.deepEqual(zapisy()[0].body, { labels: ["zaplaceno"] });
  assert.deepEqual(zapisy()[2].body, { labels: ["potvrzeno"] });
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["potvrzeno", "stitek", "zaplaceno"]);
});

test("async_payment_succeeded se zpracuje stejně", async () => {
  const res = await posli({ ...sessions(), type: "checkout.session.async_payment_succeeded" });
  assert.equal(res.status, 200);
  assert.equal(zapisy().length, 3);
  assert.equal(mails.length, 1);
});

test("více hodnot v1 (rotace tajemství): stačí jedna platná", async () => {
  const telo = JSON.stringify(sessions());
  const hlavicka = podpis(telo, { navic: ["0".repeat(64), "bad"] });
  const res = await handler.fetch(new Request("https://x/", { method: "POST", headers: { "stripe-signature": hlavicka }, body: telo }));
  assert.equal(res.status, 200);
  assert.equal(zapisy().length, 3);
});

test("chybný, chybějící, starý a budoucí podpis: 400 a nic se nevolá", async () => {
  const telo = JSON.stringify(sessions());
  const volej = (h) => handler.fetch(new Request("https://x/", { method: "POST", headers: h ? { "stripe-signature": h } : {}, body: telo }));
  assert.equal((await volej(podpis(telo, { secret: "jine" }))).status, 400);
  assert.equal((await volej(null)).status, 400);
  assert.equal((await volej("t=1,v1=abc")).status, 400);
  assert.equal((await volej(podpis(telo, { t: Math.floor(Date.now() / 1000) - 301 }))).status, 400);
  assert.equal((await volej(podpis(telo, { t: Math.floor(Date.now() / 1000) + 301 }))).status, 400);
  assert.equal((await volej(podpis(telo, { t: Math.floor(Date.now() / 1000) - 299 }))).status, 200);
  calls = [];
  assert.equal((await volej(podpis(telo, { t: 1 }))).status, 400);
  assert.equal(calls.length, 0);
});

test("změněné tělo: 400", async () => {
  const telo = JSON.stringify(sessions());
  const hlavicka = podpis(telo);
  const zmeneno = telo.replace('"amount_total":4500', '"amount_total":1');
  const res = await handler.fetch(new Request("https://x/", { method: "POST", headers: { "stripe-signature": hlavicka }, body: zmeneno }));
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});

test("podpis se počítá z původních bajtů (mezery a pořadí klíčů se nenormalizují)", async () => {
  const telo = JSON.stringify(sessions(), null, 2);
  const res = await posli(telo);
  assert.equal(res.status, 200);
});

test("neplatné tělo s platným podpisem: 400", async () => {
  assert.equal((await posli("{nejson")).status, 400);
});

test("cizí událost: 200 a nic se nevolá", async () => {
  for (const type of ["payment_intent.succeeded", "checkout.session.expired", "charge.refunded"]) {
    const res = await posli({ ...sessions(), type });
    assert.equal(res.status, 200);
  }
  assert.equal(calls.length, 0);
});

test("cizí platba (Ko-fi, jiná částka, měna, nezaplaceno, bez metadat): 200 a nic se nezmění", async () => {
  for (const o of [
    { metadata: {} },
    { metadata: { request_id: ID } },
    { metadata: { request_id: "x", issue: "77" } },
    { metadata: { request_id: ID, issue: "77abc" } },
    { metadata: { request_id: ID, issue: "-1" } },
    { amount_total: 1999 },
    { amount_total: 20000 },
    { currency: "czk" },
    { payment_status: "unpaid" },
    { payment_status: "no_payment_required" },
    { mode: "subscription" },
    { client_reference_id: "20261216-999999-ffffff" },
  ]) {
    const res = await posli(sessions(o));
    assert.equal(res.status, 200, JSON.stringify(o));
  }
  assert.equal(calls.length, 0);
});

test("STRIPE_PRICE_CENTS: zkušební levnější cena se přijme, 4500 pak ne; neplatná hodnota se ignoruje", async () => {
  process.env.STRIPE_PRICE_CENTS = "100";
  try {
    assert.equal((await posli(sessions({ amount_total: 4500 }))).status, 200);
    assert.ok(!issue.labels.some((l) => l.name === "zaplaceno"));
    await posli(sessions({ amount_total: 100 }));
    assert.ok(issue.labels.some((l) => l.name === "zaplaceno"));
  } finally {
    delete process.env.STRIPE_PRICE_CENTS;
  }
  process.env.STRIPE_PRICE_CENTS = "0";
  try {
    assert.equal((await posli(sessions({ amount_total: 0 }))).status, 200);
  } finally {
    delete process.env.STRIPE_PRICE_CENTS;
  }
});

test("nesouhlasící ID: issue patří jinému požadavku, nic se nezmění", async () => {
  issue.body = "Požadavek, ID `20261216-000000-000000`.";
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(zapisy().length, 0);
});

test("issue bez štítku požadavků, pull request a neexistující číslo: 200 a nic se nezmění", async () => {
  issue.labels = [{ name: "jiny" }];
  assert.equal((await posli(sessions())).status, 200);
  issue.labels = [{ name: "stitek" }];
  issue.pull_request = {};
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(zapisy().length, 0);
  assert.equal((await posli(sessions({ metadata: { request_id: ID, issue: "999" } }))).status, 200);
  assert.equal(zapisy().length, 0);
});

test("opakovaná událost nic nepokazí", async () => {
  assert.equal((await posli(sessions())).status, 200);
  calls = [];
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(zapisy().length, 0);
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["potvrzeno", "stitek", "zaplaceno"]);
  assert.equal(mails.length, 1);
});

test("částečně provedená změna se dokončí (zaplaceno už je, nezaplaceno zbylo)", async () => {
  issue.labels = [{ name: "stitek" }, { name: "nezaplaceno" }, { name: "zaplaceno" }];
  assert.equal((await posli(sessions())).status, 200);
  assert.deepEqual(zapisy().map((c) => c.method), ["DELETE", "POST"]);
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["potvrzeno", "stitek", "zaplaceno"]);
});

test("štítek nezaplaceno už nebyl (404 při odebrání) není chyba", async () => {
  ghStatus.DELETE = 404;
  assert.equal((await posli(sessions())).status, 200);
});

test("chyba GitHubu: 5xx, ať Stripe zopakuje", async () => {
  ghStatus.GET = 500;
  assert.equal((await posli(sessions())).status, 502);
  ghStatus = { POST: 500 };
  assert.equal((await posli(sessions())).status, 502);
  ghStatus = { DELETE: 500 };
  assert.equal((await posli(sessions())).status, 502);
});

test("chybějící konfigurace: 503", async () => {
  delete process.env.STRIPE_WEBHOOK_SECRET;
  assert.equal((await posli(sessions())).status, 503);
});

test("chybějící RESEND_API_KEY: 503 config hned na začátku, štítky se nezmění", async () => {
  delete process.env.RESEND_API_KEY;
  const res = await posli(sessions());
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { ok: false, error: "config" });
  assert.equal(calls.length, 0);
  assert.equal(mails.length, 0);
});

// ---- potvrzovací e-mail ----
test("e-mail odejde jednou: adresát, jazyk, předmět, příloha, reply_to, Idempotency-Key", async () => {
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(mails.length, 1);
  const m = mails[0];
  assert.equal(m.path, "/emails");
  assert.deepEqual(m.body.to, ["tajny@example.com"]);
  assert.equal(m.body.from, "Onroad RC Simulator <noreply@onroadrc.cz>");
  assert.equal(m.body.reply_to, "info@onroadrc.cz");
  assert.equal(m.body.subject, "Objednávka trati Hala Brno: potvrzení");
  assert.equal(m.headers["idempotency-key"], `track-confirm-${ID}`);
  assert.equal(m.headers.authorization, "Bearer re_test_key");
  assert.match(m.body.text, /Číslo objednávky: 20261216-101010-abcdef/);
  assert.match(m.body.text, /45 € včetně DPH/);
  assert.match(m.body.text, /Do 7 dnů/);
  assert.match(m.body.text, /do 30 dnů/);
  assert.match(m.body.text, /do 14 dnů/);
  assert.match(m.body.text, /IČO 01985515, DIČ CZ8503065659/);
  assert.match(m.body.text, /https:\/\/onroadrc\.cz\/terms\.html/);
  assert.match(m.body.text, /https:\/\/onroadrc\.cz\/track-request\.html/);
  assert.match(m.body.text, /17\. prosince 2026/);
  assert.equal(m.body.attachments.length, 1);
  assert.equal(m.body.attachments[0].filename, "obchodni-podminky.html");
  assert.equal(Buffer.from(m.body.attachments[0].content, "base64").toString("utf8"), readFileSync(new URL("../terms.html", import.meta.url), "utf8"));
  // štítek „potvrzeno“ je přidán až po odeslání
  assert.ok(issue.labels.some((l) => l.name === "potvrzeno"));
});

test("opakovaná událost s už přidaným potvrzeno nepošle nic", async () => {
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(mails.length, 1);
  calls = [];
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(mails.length, 1);
  assert.equal(zapisy().length, 0);
});

test("dřívější selhání (zaplaceno bez potvrzeno) e-mail pošle", async () => {
  issue.labels = [{ name: "stitek" }, { name: "zaplaceno" }];
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(mails.length, 1);
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["potvrzeno", "stitek", "zaplaceno"]);
});

test("selhání Resendu: 5xx, potvrzeno se nepřidá, zaplaceno zůstane; další pokus pošle", async () => {
  for (const st of [500, 429, 422]) {
    issue.labels = [{ name: "stitek" }, { name: "nezaplaceno" }];
    mails = [];
    resendStatus = st;
    const res = await posli(sessions());
    assert.ok(res.status >= 500, String(st));
    assert.equal(mails.length, 1);
    const jm = issue.labels.map((l) => l.name);
    assert.ok(jm.includes("zaplaceno") && !jm.includes("potvrzeno") && !jm.includes("nezaplaceno"));
  }
  resendStatus = 200;
  mails = [];
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(mails.length, 1);
  assert.ok(issue.labels.some((l) => l.name === "potvrzeno"));
});

test("chyba sítě Resendu: 5xx", async () => {
  const dal = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).host === "api.resend.com") throw new TypeError("síť");
    return dal(url, init);
  };
  assert.equal((await posli(sessions())).status, 502);
  assert.ok(!issue.labels.some((l) => l.name === "potvrzeno"));
});

test("selže přidání potvrzeno po odeslání: 5xx, další pokus pošle znovu se stejným Idempotency-Key", async () => {
  const dal = globalThis.fetch;
  let pokus = 0;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (init?.method === "POST" && u.pathname.endsWith("/labels") && JSON.parse(init.body).labels[0] === "potvrzeno" && pokus++ === 0) return new Response("x", { status: 500 });
    return dal(url, init);
  };
  assert.equal((await posli(sessions())).status, 502);
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(mails.length, 2);
  assert.equal(mails[0].headers["idempotency-key"], mails[1].headers["idempotency-key"]);
});

test("název s HTML značkami je v HTML escapovaný, délka 120 znaků, bez předpony", async () => {
  issue.title = `Dráha na přání: <script>alert(1)</script> & "x"\n${"A".repeat(200)}`;
  assert.equal((await posli(sessions())).status, 200);
  const { html, text, subject } = mails[0].body;
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;x&quot;"));
  assert.ok(!subject.includes("Dráha na přání"));
  assert.ok(!/[\r\n]/.test(subject));
  const nazev = text.match(/^Trať: (.*)$/m)[1];
  assert.equal(Array.from(nazev).length, 120);
});

test("cizí platba (Ko-fi) a nesouhlasící ID nepošlou nic", async () => {
  assert.equal((await posli(sessions({ metadata: {}, amount_total: 500 }))).status, 200);
  assert.equal((await posli(sessions({ metadata: { request_id: ID } }))).status, 200);
  issue.body = "Požadavek, ID `20261216-000000-000000`.";
  assert.equal((await posli(sessions())).status, 200);
  assert.equal(mails.length, 0);
});

test("anglická objednávka dostane anglický e-mail a přílohu terms-of-sale.html", async () => {
  assert.equal((await posli(sessions({ metadata: { request_id: ID, issue: "77", lang: "en" } }))).status, 200);
  const m = mails[0].body;
  assert.equal(m.subject, "Your track order Hala Brno: confirmation");
  assert.match(m.text, /^Hi,/);
  assert.match(m.text, /Order number: 20261216-101010-abcdef/);
  assert.match(m.text, /€45 including VAT/);
  assert.match(m.text, /17 December 2026/);
  assert.match(m.html, /<html lang="en">/);
  assert.equal(m.attachments[0].filename, "terms-of-sale.html");
});

test("neplatný nebo chybějící lang znamená češtinu", async () => {
  for (const lang of ["de", undefined, "EN", 5]) {
    mails = [];
    issue.labels = [{ name: "stitek" }, { name: "nezaplaceno" }];
    assert.equal((await posli(sessions({ metadata: { request_id: ID, issue: "77", lang } }))).status, 200);
    assert.equal(mails[0].body.subject, "Objednávka trati Hala Brno: potvrzení", String(lang));
  }
});

test("adresa: customer_details.email má přednost, jinak customer_email, neplatná se nepoužije", async () => {
  assert.equal((await posli(sessions({ customer_details: { email: "neni adresa" }, customer_email: "zaloha@example.com" }))).status, 200);
  assert.deepEqual(mails[0].body.to, ["zaloha@example.com"]);
  mails = [];
  issue.labels = [{ name: "stitek" }, { name: "zaplaceno" }];
  assert.equal((await posli(sessions({ customer_details: null, customer_email: "a b@x" }))).status, 200);
  assert.equal(mails.length, 0);
  assert.ok(!issue.labels.some((l) => l.name === "potvrzeno"));
});

test("api/_terms.js je aktuální vůči terms.html (po změně spusť node tools/generuj-terms.mjs)", () => {
  assert.equal(readFileSync(new URL("../api/_terms.js", import.meta.url), "utf8"), obsahModulu());
  assert.equal(TERMS_HTML, readFileSync(new URL("../terms.html", import.meta.url), "utf8"));
});

test("příliš velké tělo: 413", async () => {
  const res = await handler.fetch(new Request("https://x/", { method: "POST", headers: { "stripe-signature": "t=1,v1=a" }, body: "x".repeat(600 * 1024) }));
  assert.equal(res.status, 413);
});

test("do logu nepatří e-mail, jméno ani tělo události", async () => {
  const zaznam = [];
  const puvodni = console.error;
  console.error = (...a) => zaznam.push(a.join(" "));
  try {
    ghStatus.GET = 500;
    await posli(sessions());
  } finally {
    console.error = puvodni;
  }
  const log = zaznam.join("\n");
  assert.ok(log.length > 0);
  assert.ok(!/tajny@example|Tajný|amount_total|payment_status/.test(log));
});

test("do logu nepatří e-mail ani jméno ani při selhání Resendu", async () => {
  const zaznam = [];
  const puvodni = console.error;
  console.error = (...a) => zaznam.push(a.join(" "));
  try {
    resendStatus = 500;
    await posli(sessions());
    resendStatus = 200;
    await posli(sessions({ customer_details: { email: "zly" } }));
  } finally {
    console.error = puvodni;
  }
  const log = zaznam.join("\n");
  assert.ok(log.length > 0);
  assert.ok(!/tajny@example|Tajný|zly/.test(log));
});
