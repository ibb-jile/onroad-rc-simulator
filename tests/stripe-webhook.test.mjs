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
let komentare;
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
  komentare = [];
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
    if (method === "GET" && u.pathname.endsWith("/issues/77/comments")) return Response.json(komentare);
    if (method === "POST" && u.pathname.endsWith("/issues/77/comments")) {
      komentare.push({ id: komentare.length + 1, body: JSON.parse(init.body).body });
      return Response.json(komentare.at(-1), { status: 201 });
    }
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
  assert.deepEqual(zapisy().map((c) => c.method + " " + c.path.replace("/repos/owner/repo", "")), [
    "POST /issues/77/labels",
    "DELETE /issues/77/labels/nezaplaceno",
    "POST /issues/77/labels",
    "POST /issues/77/comments",
    "POST /issues/77/labels",
  ]);
  assert.deepEqual(zapisy()[0].body, { labels: ["zaplaceno"] });
  assert.deepEqual(zapisy()[2].body, { labels: ["faktura: vystavit"] });
  assert.deepEqual(zapisy()[4].body, { labels: ["potvrzeno"] });
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["faktura: vystavit", "potvrzeno", "stitek", "zaplaceno"]);
});

test("async_payment_succeeded se zpracuje stejně", async () => {
  const res = await posli({ ...sessions(), type: "checkout.session.async_payment_succeeded" });
  assert.equal(res.status, 200);
  assert.equal(zapisy().length, 5);
  assert.equal(mails.length, 1);
});

test("více hodnot v1 (rotace tajemství): stačí jedna platná", async () => {
  const telo = JSON.stringify(sessions());
  const hlavicka = podpis(telo, { navic: ["0".repeat(64), "bad"] });
  const res = await handler.fetch(new Request("https://x/", { method: "POST", headers: { "stripe-signature": hlavicka }, body: telo }));
  assert.equal(res.status, 200);
  assert.equal(zapisy().length, 5);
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
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["faktura: vystavit", "potvrzeno", "stitek", "zaplaceno"]);
  assert.equal(mails.length, 1);
  assert.equal(komentare.length, 1);
});

test("částečně provedená změna se dokončí (zaplaceno už je, nezaplaceno zbylo)", async () => {
  issue.labels = [{ name: "stitek" }, { name: "nezaplaceno" }, { name: "zaplaceno" }];
  assert.equal((await posli(sessions())).status, 200);
  assert.deepEqual(zapisy().map((c) => c.method), ["DELETE", "POST", "POST", "POST"]);
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["faktura: vystavit", "potvrzeno", "stitek", "zaplaceno"]);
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
  assert.match(m.body.text, /Fakturu ti pošlu e-mailem do 7 dnů/);
  assert.ok(!/na požádání/.test(m.body.text));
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
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["faktura: vystavit", "potvrzeno", "stitek", "zaplaceno"]);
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
  assert.match(m.text, /invoice by e-mail within 7 days/);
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

// ---- fakturační údaje ----
const OSOBA = {
  customer_details: {
    email: "jan.tajny@example.com",
    name: "Jan Tajný",
    address: { line1: "Tajná 12", line2: "byt 3", postal_code: "602 00", city: "Brno", state: null, country: "CZ" },
    tax_ids: [],
  },
};
const KLUB = (tax_ids, country = "CZ") => ({
  customer_details: { email: "klub@example.com", name: "Petr Pokladník", address: { line1: "Hřišťská 1", postal_code: "11000", city: "Praha", country }, tax_ids },
  collected_information: { business_name: "RC Klub Tajný z.s.", individual_name: null },
});
const faktura = () => komentare.filter((k) => k.body.includes("faktura-udaje:"));
const stitky = () => issue.labels.map((l) => l.name);

test("faktura: po zaplacení právě jeden komentář se všemi údaji a štítek faktura: vystavit", async () => {
  const res = await posli(sessions({ ...KLUB([{ type: "eu_vat", value: "CZ12345678" }]), payment_intent: "pi_3Abc123", amount_total: 4500 }));
  assert.equal(res.status, 200);
  assert.equal(faktura().length, 1);
  assert.ok(stitky().includes("faktura: vystavit"));
  const k = faktura()[0].body;
  assert.ok(k.startsWith(`<!-- faktura-udaje:${ID} -->`));
  for (const kus of ["RC Klub Tajný z.s.", "Petr Pokladník", "klub@example.com", "Hřišťská 1", "11000 Praha", "CZ12345678 (eu_vat)", "45,00 EUR", "`pi_3Abc123`", `\`${ID}\``, "issue #77", "tuzemský odběratel"]) {
    assert.ok(k.includes(kus), kus);
  }
  // datum platby v pražském čase: 1797500000 = 2026-12-17 09:33:20 UTC = 10:33 v Praze
  assert.match(k, /pražský čas\): 2026-12-17 10:33/);
});

test("faktura: datum platby bere z času události a v pražském čase (letní čas, přelom dne)", async () => {
  await posli({ ...sessions(OSOBA), created: Date.UTC(2026, 6, 1, 22, 30) / 1000 }); // 00:30 dalšího dne v Praze (CEST)
  assert.match(faktura()[0].body, /2026-07-02 00:30/);
});

test("faktura: soukromá osoba bez DIČ", async () => {
  await posli(sessions(OSOBA));
  const k = faktura()[0].body;
  assert.match(k, /Název firmy nebo klubu: neuvedeno/);
  assert.match(k, /Jméno: Jan Tajný/);
  assert.match(k, /byt 3/);
  assert.match(k, /DIČ \/ VAT ID: neuvedeno/);
  assert.match(k, /Kupující nezadal DIČ/);
  assert.ok(!/reverse charge/.test(k));
});

test("faktura: DIČ z jiné země EU značí možné přenesení daňové povinnosti, z CZ ne, mimo EU zvlášť", async () => {
  const jak = async (tax_ids, country) => {
    komentare = [];
    issue.labels = [{ name: "stitek" }, { name: "nezaplaceno" }];
    await posli(sessions(KLUB(tax_ids, country)));
    return faktura()[0].body;
  };
  const de = await jak([{ type: "eu_vat", value: "DE123456789" }], "DE");
  assert.match(de, /jiné země EU \(DE, eu_vat\): možné přenesení daňové povinnosti/);
  assert.match(de, /ověř ve VIES; nic nebylo spočítáno/);
  const el = await jak([{ type: "eu_vat", value: "EL123456789" }], "GR");
  assert.match(el, /jiné země EU \(GR/);
  const cz = await jak([{ type: "eu_vat", value: "CZ12345678" }], "CZ");
  assert.ok(!/přenesení/.test(cz));
  const ch = await jak([{ type: "ch_vat", value: "CHE-123.456.789 MWST" }], "CH");
  assert.match(ch, /mimo EU \(CH, ch_vat\)/);
  assert.ok(!/přenesení/.test(ch));
  const gb = await jak([{ type: "gb_vat", value: "GB123456789" }], "GB");
  assert.match(gb, /mimo EU \(GB/);
  const jina = await jak([{ type: "eu_vat", value: "DE123456789" }], "CZ");
  assert.match(jina, /Země v adrese \(CZ\) se liší od země DIČ/);
});

test("faktura: opakovaná událost komentář nezdvojí (ani po odebrání štítku autorem)", async () => {
  await posli(sessions(OSOBA));
  await posli(sessions(OSOBA));
  assert.equal(faktura().length, 1);
  // autor fakturu vystavil a štítek odebral; pozdní opakování od Stripe nesmí nic vrátit ani zdvojit
  issue.labels = issue.labels.filter((l) => l.name !== "faktura: vystavit");
  calls = [];
  assert.equal((await posli(sessions(OSOBA))).status, 200);
  assert.equal(faktura().length, 1);
  assert.ok(!stitky().includes("faktura: vystavit")); // značka v komentáři znamená hotovo, štítek se nevrací
  assert.equal(calls.filter((c) => c.method !== "GET").length, 0);
});

test("faktura: štítek i komentář už jsou: nic se nezapisuje", async () => {
  issue.labels = [{ name: "stitek" }, { name: "zaplaceno" }, { name: "potvrzeno" }, { name: "faktura: vystavit" }];
  komentare = [{ id: 1, body: `<!-- faktura-udaje:${ID} -->\nstarý` }];
  assert.equal((await posli(sessions(OSOBA))).status, 200);
  assert.equal(zapisy().length, 0);
  assert.equal(komentare.length, 1);
});

test("faktura: štítek je, komentář chybí (selhal): další pokus doplní jen komentář", async () => {
  const dal = globalThis.fetch;
  let selhat = true;
  globalThis.fetch = async (url, init) => (selhat && init?.method === "POST" && new URL(url).pathname.endsWith("/comments") ? new Response("x", { status: 500 }) : dal(url, init));
  assert.equal((await posli(sessions(OSOBA))).status, 502);
  assert.ok(stitky().includes("faktura: vystavit"));
  assert.equal(faktura().length, 0);
  selhat = false;
  calls = [];
  assert.equal((await posli(sessions(OSOBA))).status, 200);
  assert.equal(faktura().length, 1);
  assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/labels")).length, 0); // štítek se nepřidává znovu
});

test("faktura: selhání přidání štítku: 5xx, komentář nevznikne, e-mail dorazí a další pokus dokončí vše", async () => {
  const dal = globalThis.fetch;
  let pokus = 0;
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    if (init?.method === "POST" && u.pathname.endsWith("/labels") && JSON.parse(init.body).labels[0] === "faktura: vystavit" && pokus++ === 0) return new Response("x", { status: 500 });
    return dal(url, init);
  };
  assert.equal((await posli(sessions(OSOBA))).status, 502);
  assert.equal(faktura().length, 0);
  assert.ok(stitky().includes("potvrzeno")); // e-mail se přesto dokončil
  assert.equal((await posli(sessions(OSOBA))).status, 200);
  assert.equal(faktura().length, 1);
  assert.ok(stitky().includes("faktura: vystavit"));
  assert.equal(mails.length, 1);
});

test("faktura: text od zákazníka s HTML, zpětnými apostrofy a řídicími znaky nevyskočí z bloku", async () => {
  const zly = "</details><script>alert(1)</script> ```` ``` @autor #1\u202e\u0007\nVložený řádek";
  const res = await posli(sessions({ ...KLUB([{ type: "eu_vat", value: "DE1`````2" }]), collected_information: { business_name: zly }, customer_details: { email: "a@example.com", name: zly, address: { line1: zly, city: "x".repeat(900), country: "CZ" }, tax_ids: [{ type: "eu_vat", value: "DE1`````2" }] } }));
  assert.equal(res.status, 200);
  const k = faktura()[0].body;
  const radky = k.split("\n");
  const ohr = radky.filter((r) => /^`{3,}$/.test(r));
  assert.equal(ohr.length, 2); // otevření a zavření, žádné další ohrazení nevzniklo
  assert.equal(ohr[0], ohr[1]);
  assert.ok(ohr[0].length >= 6); // delší než nejdelší řetěz uvnitř (5)
  const uvnitr = radky.slice(radky.indexOf(ohr[0]) + 1, radky.lastIndexOf(ohr[1])).join("\n");
  assert.ok(uvnitr.includes("<script>")); // zůstává uvnitř bloku jako text
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u202e]/.test(k));
  assert.ok(uvnitr.split("\n").some((r) => r.includes("<script>") && r.includes("Vložený řádek"))); // zalomení se sloučí do jednoho řádku
  assert.ok(Math.max(...radky.map((r) => r.length)) < 1200);
  // mimo blok jen naše texty: žádný text zákazníka
  const mimo = radky.slice(0, radky.indexOf(ohr[0])).concat(radky.slice(radky.lastIndexOf(ohr[1]) + 1)).join("\n");
  assert.ok(!mimo.includes("script") && !mimo.includes("Vložený"));
});

test("faktura: selhání GitHubu při komentáři vrátí 5xx, e-mail dorazí a další pokus dokončí vše", async () => {
  const dal = globalThis.fetch;
  let selhat = true;
  globalThis.fetch = async (url, init) => {
    if (selhat && init?.method === "POST" && new URL(url).pathname.endsWith("/comments")) return new Response("x", { status: 500 });
    return dal(url, init);
  };
  assert.equal((await posli(sessions(OSOBA))).status, 502);
  assert.equal(faktura().length, 0);
  assert.ok(stitky().includes("zaplaceno") && stitky().includes("potvrzeno"));
  assert.equal(mails.length, 1);
  selhat = false;
  assert.equal((await posli(sessions(OSOBA))).status, 200);
  assert.equal(faktura().length, 1);
  assert.ok(stitky().includes("faktura: vystavit"));
  assert.equal(mails.length, 1); // e-mail podruhé neodešel
});

test("faktura: selhání e-mailu nezablokuje fakturační údaje a naopak", async () => {
  resendStatus = 500;
  assert.equal((await posli(sessions(OSOBA))).status, 502);
  assert.equal(faktura().length, 1);
  assert.ok(stitky().includes("faktura: vystavit") && stitky().includes("zaplaceno") && !stitky().includes("potvrzeno"));
});

test("faktura: štítek zaplaceno selže, ostatní kroky přesto proběhnou a další pokus dokončí", async () => {
  const dal = globalThis.fetch;
  let pokus = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "POST" && new URL(url).pathname.endsWith("/labels") && JSON.parse(init.body).labels[0] === "zaplaceno" && pokus++ === 0) return new Response("x", { status: 500 });
    return dal(url, init);
  };
  assert.equal((await posli(sessions(OSOBA))).status, 502);
  assert.equal(faktura().length, 1);
  assert.equal(mails.length, 1);
  assert.equal((await posli(sessions(OSOBA))).status, 200);
  assert.ok(stitky().includes("zaplaceno") && !stitky().includes("nezaplaceno"));
  assert.equal(faktura().length, 1);
});

test("faktura: chybějící údaje (Session bez adresy a bez DIČ) komentář přesto vznikne", async () => {
  await posli(sessions({ customer_details: { email: "a@example.com" } }));
  assert.equal(faktura().length, 1);
  assert.match(faktura()[0].body, /Adresa:/);
});

test("faktura: cizí platba nebo cizí issue nezaloží komentář", async () => {
  await posli(sessions({ metadata: {}, amount_total: 500 }));
  issue.body = "Požadavek, ID `20261216-000000-000000`.";
  await posli(sessions(OSOBA));
  assert.equal(komentare.length, 0);
});

test("faktura: do logu nepatří jméno, adresa ani DIČ", async () => {
  const zaznam = [];
  const puvodni = console.error;
  console.error = (...a) => zaznam.push(a.join(" "));
  const dal = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => (init?.method === "POST" && new URL(url).pathname.endsWith("/comments") ? new Response("x", { status: 500 }) : dal(url, init));
    await posli(sessions(KLUB([{ type: "eu_vat", value: "CZ12345678" }])));
    globalThis.fetch = dal;
    resendStatus = 500;
    await posli(sessions(KLUB([{ type: "eu_vat", value: "CZ12345678" }])));
  } finally {
    console.error = puvodni;
  }
  const log = zaznam.join("\n");
  assert.ok(log.length > 0);
  assert.ok(!/Pokladník|Tajný|Hřišťská|Praha|CZ12345678|klub@example|11000/.test(log));
});
