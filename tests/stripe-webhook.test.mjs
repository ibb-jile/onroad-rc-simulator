// Testy webhooku Stripe (api/stripe-webhook.js). Spuštění: node --test tests/stripe-webhook.test.mjs
// GitHub se napodobuje náhradním fetchem, žádné skutečné volání (Stripe se nevolá vůbec).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import handler from "../api/stripe-webhook.js";

const SECRET = "whsec_test_neni_skutecny";
const ID = "20261216-101010-abcdef";
const realFetch = globalThis.fetch;
let calls;
let issue;
let ghStatus;

beforeEach(() => {
  calls = [];
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.GITHUB_REQUESTS_TOKEN = "test-token";
  process.env.REQUESTS_REPO = "owner/repo";
  process.env.REQUESTS_LABEL = "stitek";
  issue = { number: 77, labels: [{ name: "stitek" }, { name: "nezaplaceno" }], body: `Požadavek, ID \`${ID}\`.\n` };
  ghStatus = {};
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    const method = init?.method || "GET";
    calls.push({ method, path: u.pathname, body: init?.body ? JSON.parse(init.body) : null });
    const st = ghStatus[method];
    if (st) return new Response("x", { status: st });
    if (method === "GET" && u.pathname.endsWith("/issues/77")) return Response.json(issue);
    if (method === "POST" && u.pathname.endsWith("/issues/77/labels")) {
      issue.labels.push({ name: "zaplaceno" });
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
  data: { object: { object: "checkout.session", mode: "payment", payment_status: "paid", amount_total: 2000, currency: "eur", client_reference_id: ID, metadata: { request_id: ID, issue: "77" }, customer_details: { email: "tajny@example.com", name: "Tajný Jan" }, ...o } },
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
  assert.deepEqual(zapisy().map((c) => c.method + " " + c.path.replace("/repos/owner/repo", "")), ["POST /issues/77/labels", "DELETE /issues/77/labels/nezaplaceno"]);
  assert.deepEqual(zapisy()[0].body, { labels: ["zaplaceno"] });
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["stitek", "zaplaceno"]);
});

test("async_payment_succeeded se zpracuje stejně", async () => {
  const res = await posli({ ...sessions(), type: "checkout.session.async_payment_succeeded" });
  assert.equal(res.status, 200);
  assert.equal(zapisy().length, 2);
});

test("více hodnot v1 (rotace tajemství): stačí jedna platná", async () => {
  const telo = JSON.stringify(sessions());
  const hlavicka = podpis(telo, { navic: ["0".repeat(64), "bad"] });
  const res = await handler.fetch(new Request("https://x/", { method: "POST", headers: { "stripe-signature": hlavicka }, body: telo }));
  assert.equal(res.status, 200);
  assert.equal(zapisy().length, 2);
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
  const zmeneno = telo.replace('"amount_total":2000', '"amount_total":1');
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
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["stitek", "zaplaceno"]);
});

test("částečně provedená změna se dokončí (zaplaceno už je, nezaplaceno zbylo)", async () => {
  issue.labels = [{ name: "stitek" }, { name: "nezaplaceno" }, { name: "zaplaceno" }];
  assert.equal((await posli(sessions())).status, 200);
  assert.deepEqual(zapisy().map((c) => c.method), ["DELETE"]);
  assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["stitek", "zaplaceno"]);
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
