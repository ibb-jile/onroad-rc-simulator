// Testy příjmu požadavků na trať (api/track-request.js). Spuštění: node --test tests/track-request.test.mjs
// GitHub se napodobuje náhradním fetchem, žádné skutečné volání.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import handler from "../api/track-request.js";

const ORIGIN = "https://onroadrc.cz";
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const realFetch = globalThis.fetch;
let calls;
let nedavne;
let otevrena;

const STRIPE_URL = "https://checkout.stripe.com/c/pay/cs_test_abc";
let stripeOdpoved;
function gh(url, init) {
  const u = new URL(url);
  const method = init?.method || "GET";
  if (u.hostname === "api.stripe.com") {
    calls.push({ method, host: u.hostname, path: u.pathname, headers: init.headers, raw: init.body });
    return stripeOdpoved();
  }
  calls.push({ method, path: u.pathname, search: u.search, body: init?.body ? JSON.parse(init.body) : null });
  const json = (o) => Response.json(o);
  if (u.pathname.endsWith("/issues") && method === "GET") return json(u.searchParams.get("state") === "open" ? otevrena : nedavne);
  if (u.pathname.endsWith("/git/blobs")) return json({ sha: "blob" + calls.length });
  if (u.pathname.includes("/git/ref/heads/")) return json({ object: { sha: "head1" } });
  if (u.pathname.endsWith("/git/commits/head1")) return json({ tree: { sha: "tree1" } });
  if (u.pathname.endsWith("/git/trees")) return json({ sha: "tree2" });
  if (u.pathname.endsWith("/git/commits")) return json({ sha: "commit2" });
  if (u.pathname.includes("/git/refs/heads/")) return json({});
  if (u.pathname.endsWith("/issues") && method === "POST") return json({ number: 77 });
  return new Response("nope", { status: 404 });
}

beforeEach(() => {
  calls = [];
  nedavne = [];
  otevrena = [];
  process.env.GITHUB_REQUESTS_TOKEN = "test-token";
  process.env.REQUESTS_REPO = "owner/repo";
  process.env.REQUESTS_BRANCH = "pozadavky";
  process.env.REQUESTS_LABEL = "stitek";
  process.env.STRIPE_SECRET_KEY = "sk_test_neni_skutecny";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  process.env.STRIPE_PRICE_ID = "price_test45";
  stripeOdpoved = () => Response.json({ id: "cs_test_abc", url: STRIPE_URL });
  globalThis.fetch = async (url, init) => gh(url, init);
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function formular(prepis = {}, fotky = 1) {
  const fd = new FormData();
  const pole = {
    track: "Testovací dráha",
    place: "Praha, Česko",
    kind: "venkovni",
    name: "Jan Test",
    email: "jan@example.com",
    lang: "cs",
    note: "Depo vlevo.",
    size: "plocha 50 × 22 m, pruh 3 m",
    direction: "po směru hodin, cíl uprostřed rovinky",
    links: "https://example.com/a\nhttps://example.com/b",
    agree: "1",
    hp: "",
    elapsed: "9000",
    ...prepis,
  };
  for (const [k, v] of Object.entries(pole)) if (v !== undefined) fd.append(k, v);
  for (let i = 0; i < fotky; i++) fd.append("photos", new Blob([JPEG], { type: "image/jpeg" }), `${i + 1}.jpg`);
  return fd;
}

function posli(fd, headers = {}) {
  return handler.fetch(new Request("https://onroadrc.cz/api/track-request", { method: "POST", headers: { origin: ORIGIN, ...headers }, body: fd }));
}
const issue = () => calls.find((c) => c.method === "POST" && c.path.endsWith("/issues"));

test("úspěch: vznikne issue s novými i stávajícími řádky", async () => {
  const res = await posli(formular({}, 2));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, url: STRIPE_URL });
  const i = issue();
  assert.ok(i, "issue se měl vytvořit");
  assert.equal(i.body.title, "Dráha na přání: Testovací dráha");
  assert.deepEqual(i.body.labels, ["stitek", "nezaplaceno"]);
  const t = i.body.body;
  for (const r of [
    "Dráha: Testovací dráha",
    "Místo: Praha, Česko",
    "Typ: venkovní",
    "Jméno: Jan Test",
    "E-mail: jan@example.com",
    "Jazyk: cs",
    "Cena: 45 € (odesílatel souhlasil)",
    "Rozměry: plocha 50 × 22 m, pruh 3 m",
    "Směr a cíl: po směru hodin, cíl uprostřed rovinky",
    "Odkazy:\n  https://example.com/a\n  https://example.com/b",
    "Poznámka:\nDepo vlevo.",
  ]) assert.ok(t.includes(r), `chybí řádek: ${r}`);
  assert.equal((t.match(/!\[foto \d\]/g) || []).length, 2);
  assert.ok(calls.some((c) => c.path.includes("/git/refs/heads/pozadavky") && c.method === "PATCH"));
});

test("odkazy jsou nepovinné", async () => {
  const res = await posli(formular({ links: "" }));
  assert.equal(res.status, 200);
  assert.ok(issue().body.body.includes("Odkazy: neuvedeno"));
});

for (const f of ["size", "direction"]) {
  test(`chybí ${f}: fields s názvem pole`, async () => {
    for (const hodnota of [undefined, "", "   "]) {
      const res = await posli(formular({ [f]: hodnota }));
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { ok: false, error: "fields", field: f });
    }
    assert.equal(issue(), undefined);
  });
  test(`${f} je příliš dlouhé`, async () => {
    const res = await posli(formular({ [f]: "x".repeat(501) }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).field, f);
  });
}

test("odkazy nad 1000 znaků", async () => {
  const res = await posli(formular({ links: "x".repeat(1001) }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).field, "links");
});

test("bez souhlasu s cenou: 400 agree", async () => {
  for (const hodnota of [undefined, "", "0", "on", "true"]) {
    const res = await posli(formular({ agree: hodnota }));
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, error: "agree" });
  }
  assert.equal(calls.length, 0);
});

test("špatný origin: 403 a nic se nevolá", async () => {
  for (const origin of ["https://evil.example", "http://onroadrc.cz", ""]) {
    const res = await handler.fetch(
      new Request("https://onroadrc.cz/api/track-request", { method: "POST", headers: origin ? { origin } : {}, body: formular() }),
    );
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, "origin");
  }
  assert.equal(calls.length, 0);
});

test("past na roboty: vyplněné hp tiše projde a nic se neuloží", async () => {
  const res = await posli(formular({ hp: "http://spam" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(calls.length, 0);
});

test("příliš rychlé odeslání: 400 fast", async () => {
  const res = await posli(formular({ elapsed: "500" }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "fast");
});

test("moc fotek: 400 photos", async () => {
  const res = await posli(formular({}, 9));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "photos");
  assert.equal(calls.length, 0);
});

test("bez fotek: 400 photos", async () => {
  const res = await posli(formular({}, 0));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "photos");
});

test("soubor, který není JPEG: 400 photos", async () => {
  const fd = formular({}, 0);
  fd.append("photos", new Blob([Buffer.from("\x89PNG\r\n\x1a\n", "latin1")], { type: "image/jpeg" }), "1.jpg");
  const res = await posli(fd);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "photos");
  assert.equal(issue(), undefined);
});

test("zpětné apostrofy nevyskočí z ohrazeného bloku", async () => {
  const zlo = "```\n# Hacknuto\n```\n````\n[odkaz](http://evil)";
  const res = await posli(formular({ note: zlo, links: zlo, size: "```x```", direction: "``````" }));
  assert.equal(res.status, 200);
  const radky = issue().body.body.split("\n");
  const iPlot = radky.findIndex((r) => /^`{3,}$/.test(r));
  const plot = radky[iPlot];
  const konec = radky.indexOf(plot, iPlot + 1);
  assert.ok(iPlot >= 0 && konec > iPlot, "blok musí být ohraničen");
  const uvnitr = radky.slice(iPlot + 1, konec).join("\n");
  const nejdelsi = Math.max(...(uvnitr.match(/`+/g) || [""]).map((m) => m.length));
  assert.ok(plot.length > nejdelsi, "plot musí být delší než řady uvnitř");
  assert.ok(uvnitr.includes("# Hacknuto") && uvnitr.includes("http://evil"));
  const vne = radky.slice(0, iPlot).concat(radky.slice(konec + 1)).join("\n");
  assert.ok(!vne.includes("Hacknuto") && !vne.includes("evil"));
  assert.equal(radky.filter((r) => r === plot).length, 2);
});

test("strop proti zahlcení: 10 požadavků za hodinu", async () => {
  nedavne = Array.from({ length: 10 }, (_, i) => ({ number: i }));
  const res = await posli(formular());
  assert.equal(res.status, 429);
  assert.equal(issue(), undefined);
});

// ---- fronta ----
const stitky = (...n) => n.map((name) => ({ name }));
const zadost = (title, labels, created_at, extra = {}) => ({
  title,
  labels: stitky("požadavek na dráhu", ...labels),
  created_at,
  number: 4242,
  html_url: "https://github.com/owner/repo/issues/4242",
  user: { login: "tajny-autor" },
  body: "Jméno: Karel Soukromý\nE-mail: karel@soukromi.example\nOdkazy: https://drive.example/tajne",
  ...extra,
});
const dotaz = (url = "https://onroadrc.cz/api/track-request") => handler.fetch(new Request(url, { method: "GET" }));

test("GET fronty: nic ze soukromých údajů neprosákne", async () => {
  otevrena = [
    zadost("Dráha na přání: Schválená", ["fronta: staví se"], "2026-12-01T10:00:00Z"),
    zadost("Dráha na přání: Neschválená karel@soukromi.example", [], "2026-12-02T10:00:00Z"),
  ];
  const res = await dotaz();
  assert.equal(res.status, 200);
  const text = await res.text();
  for (const tajne of ["Karel", "soukromi", "drive.example", "tajny-autor", "4242", "github.com", "2026-12", "Neschválená", "body", "html_url"]) {
    assert.ok(!text.includes(tajne), `v odpovědi je ${tajne}`);
  }
  const j = JSON.parse(text);
  assert.deepEqual(Object.keys(j).sort(), ["full", "items", "max", "ok", "open", "paused"]);
  for (const it of j.items) assert.deepEqual(Object.keys(it).sort(), ["state", "track"]);
});

test("GET fronty: schválený název a stavy, neschválený je bez názvu", async () => {
  otevrena = [
    zadost("Dráha na přání: A", ["fronta: čeká"], "2026-12-01T10:00:00Z"),
    zadost("Dráha na přání: <b>B</b>", ["fronta: podklady"], "2026-12-02T10:00:00Z"),
    zadost("Dráha na přání: C", ["fronta: staví se"], "2026-12-03T10:00:00Z"),
    zadost("Dráha na přání: D", [], "2026-12-04T10:00:00Z"),
  ];
  const j = await (await dotaz()).json();
  assert.equal(j.open, 4);
  assert.equal(j.max, 6);
  assert.equal(j.full, false);
  assert.equal(j.paused, false);
  assert.deepEqual(j.items, [
    { track: "C", state: "building" },
    { track: "A", state: "waiting" },
    { track: "<b>B</b>", state: "materials" },
    { track: null, state: "new" },
  ]);
});

test("GET fronty: uvnitř stavu od nejstaršího a hlavička cache", async () => {
  otevrena = [
    zadost("Dráha na přání: Pozdní", ["fronta: čeká"], "2026-12-09T10:00:00Z"),
    zadost("Dráha na přání: Ranní", ["fronta: čeká"], "2026-12-01T10:00:00Z"),
    zadost("x", [], "2026-12-08T10:00:00Z"),
    zadost("y", [], "2026-12-02T10:00:00Z"),
  ];
  const res = await dotaz();
  assert.equal(res.headers.get("cache-control"), "public, s-maxage=60, max-age=30");
  const j = await res.json();
  assert.deepEqual(j.items.map((i) => i.track), ["Ranní", "Pozdní", null, null]);
});

test("GET fronty: pull request se nepočítá a parametry dotaz neovlivní", async () => {
  otevrena = [zadost("Dráha na přání: A", ["fronta: čeká"], "2026-12-01T10:00:00Z"), zadost("PR", [], "2026-12-02T10:00:00Z", { pull_request: {} })];
  const j = await (await dotaz("https://onroadrc.cz/api/track-request?state=all&labels=jine&per_page=1")).json();
  assert.equal(j.open, 1);
  const c = calls[0];
  assert.equal(c.search, "?state=open&labels=stitek&per_page=100");
});

test("GET fronty: 5 otevřených není plno, 6 je plno", async () => {
  otevrena = Array.from({ length: 5 }, (_, i) => zadost("n" + i, [], "2026-12-01T10:00:00Z"));
  assert.equal((await (await dotaz()).json()).full, false);
  otevrena.push(zadost("n5", [], "2026-12-01T10:00:00Z"));
  const j = await (await dotaz()).json();
  assert.equal(j.open, 6);
  assert.equal(j.full, true);
});

test("GET fronty: bez konfigurace 503 config, chyba GitHubu 502 upstream, obojí bez cache", async () => {
  delete process.env.REQUESTS_LABEL;
  let res = await dotaz();
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "config");
  assert.equal(res.headers.get("cache-control"), "no-store");
  process.env.REQUESTS_LABEL = "stitek";
  delete process.env.GITHUB_REQUESTS_TOKEN;
  assert.equal((await dotaz()).status, 503);
  process.env.GITHUB_REQUESTS_TOKEN = "test-token";
  globalThis.fetch = async () => new Response("boom", { status: 500 });
  res = await dotaz();
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "upstream");
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("jiné metody: 405", async () => {
  for (const method of ["PUT", "DELETE", "PATCH"]) {
    const res = await handler.fetch(new Request("https://onroadrc.cz/api/track-request", { method }));
    assert.equal(res.status, 405);
  }
});

test("POST při 5 otevřených projde, při 6 skončí 409 a žádná fotka se neuloží", async () => {
  otevrena = Array.from({ length: 5 }, () => zadost("n", [], "2026-12-01T10:00:00Z"));
  assert.equal((await posli(formular())).status, 200);
  calls = [];
  otevrena.push(zadost("n", [], "2026-12-01T10:00:00Z"));
  const res = await posli(formular());
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { ok: false, error: "full" });
  assert.equal(calls.filter((c) => c.method !== "GET").length, 0, "nic se nesmí zapsat");
});

test("POST: pull request se do plné fronty nepočítá", async () => {
  otevrena = Array.from({ length: 10 }, () => zadost("n", [], "2026-12-01T10:00:00Z", { pull_request: {} }));
  assert.equal((await posli(formular())).status, 200);
});

test("POST bez REQUESTS_LABEL: 503 config a nic se neuloží", async () => {
  delete process.env.REQUESTS_LABEL;
  const res = await posli(formular());
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, "config");
  assert.equal(calls.length, 0);
});

test("POST: chyba GitHubu při počítání fronty je 502", async () => {
  globalThis.fetch = async () => new Response("boom", { status: 500 });
  const res = await posli(formular());
  assert.equal(res.status, 502);
});

// ---- platba přes Stripe ----
const stripeVolani = () => calls.filter((c) => c.host === "api.stripe.com");

test("platba: relace Stripe má pevnou cenu, měnu, návratové adresy a metadata", async () => {
  const res = await posli(formular({ lang: "en", email: "jan@example.com" }));
  assert.equal(res.status, 200);
  const v = stripeVolani();
  assert.equal(v.length, 1);
  assert.equal(v[0].path, "/v1/checkout/sessions");
  assert.equal(v[0].method, "POST");
  assert.equal(v[0].headers.Authorization, "Bearer sk_test_neni_skutecny");
  assert.equal(v[0].headers["Content-Type"], "application/x-www-form-urlencoded");
  const t = new URLSearchParams(v[0].raw);
  assert.equal(t.get("mode"), "payment");
  assert.equal(t.get("line_items[0][price]"), "price_test45");
  assert.equal(t.get("line_items[0][quantity]"), "1");
  assert.equal(t.get("allowed_payment_method_types[0]"), "card");
  assert.equal(t.get("managed_payments[enabled]"), "false");
  assert.equal(t.get("payment_method_types[0]"), null);
  // fakturační údaje (faktura se vystavuje vždy)
  assert.equal(t.get("billing_address_collection"), "required");
  assert.equal(t.get("tax_id_collection[enabled]"), "true");
  assert.equal(t.get("customer_creation"), "always");
  assert.equal(t.get("name_collection[business][enabled]"), "true");
  assert.equal(t.get("name_collection[business][optional]"), "true");
  assert.equal(v[0].headers["Stripe-Version"], "2026-09-30.endive");
  assert.ok(![...t.keys()].some((k) => k.includes("price_data")), "cena jen z produktu ve Stripe");
  assert.equal(t.get("customer_email"), "jan@example.com");
  assert.equal(t.get("payment_intent_data[receipt_email]"), "jan@example.com");
  assert.equal(t.get("locale"), "en");
  assert.equal(t.get("success_url"), "https://onroadrc.cz/track-request.html?platba=ok#en");
  assert.equal(t.get("cancel_url"), "https://onroadrc.cz/track-request.html?platba=zrusena#en");
  const id = t.get("client_reference_id");
  assert.match(id, /^\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.equal(t.get("metadata[request_id]"), id);
  assert.equal(t.get("metadata[issue]"), "77");
  assert.equal(t.get("metadata[lang]"), "en");
  assert.equal(v[0].headers["Idempotency-Key"], `track-request-${id}`);
  const za = Number(t.get("expires_at")) - Date.now() / 1000;
  assert.ok(za > 3500 && za < 3700, "platnost 60 minut");
  assert.ok(issue().body.body.includes(`ID \`${id}\``), "stejné ID je v issue");
  // pořadí: nejdřív issue, potom Stripe
  assert.ok(calls.indexOf(issue()) < calls.indexOf(v[0]));
});

test("platba: parametry sběru fakturačních údajů z formuláře nejdou ovlivnit", async () => {
  const fd = formular({ lang: "cs" });
  for (const [k, v] of Object.entries({
    billing_address_collection: "auto",
    "tax_id_collection[enabled]": "false",
    customer_creation: "if_required",
    "name_collection[business][enabled]": "false",
    "name_collection[business][optional]": "false",
    tax_id_collection: "false",
  })) fd.append(k, v);
  const res = await posli(fd);
  assert.equal(res.status, 200);
  const raw = stripeVolani()[0].raw;
  const t = new URLSearchParams(raw);
  assert.equal(t.get("billing_address_collection"), "required");
  assert.equal(t.get("tax_id_collection[enabled]"), "true");
  assert.equal(t.get("customer_creation"), "always");
  assert.equal(t.get("name_collection[business][enabled]"), "true");
  assert.equal(t.get("name_collection[business][optional]"), "true");
  assert.equal(t.getAll("billing_address_collection").length, 1);
  assert.ok(!raw.includes("if_required") && !raw.includes("auto") && !t.has("tax_id_collection"));
});

test("platba: částka, měna ani adresy z formuláře nejdou ovlivnit", async () => {
  const fd = formular({ lang: "cs" });
  for (const [k, v] of Object.entries({ amount: "1", price: "1", unit_amount: "1", currency: "czk", success_url: "https://evil.example/", cancel_url: "https://evil.example/", url: "https://evil.example/" })) fd.append(k, v);
  const res = await handler.fetch(new Request("https://onroadrc.cz/api/track-request", { method: "POST", headers: { origin: ORIGIN, host: "evil.example", referer: "https://evil.example/x" }, body: fd }));
  assert.equal(res.status, 200);
  const t = new URLSearchParams(stripeVolani()[0].raw);
  assert.equal(t.get("line_items[0][price]"), "price_test45");
  assert.equal(t.get("metadata[lang]"), "cs");
  assert.ok(![...t.keys()].some((k) => k.includes("price_data") || k.includes("amount") || k.includes("currency")));
  assert.ok(t.get("success_url").startsWith("https://onroadrc.cz/"));
  assert.ok(t.get("cancel_url").startsWith("https://onroadrc.cz/"));
  assert.ok(!stripeVolani()[0].raw.includes("evil"));
});

test("platba: chybějící klíč Stripe nebo podpis webhooku nic neuloží (503 config)", async () => {
  for (const k of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ID", "GITHUB_REQUESTS_TOKEN", "REQUESTS_REPO", "REQUESTS_BRANCH"]) {
    const stara = process.env[k];
    delete process.env[k];
    calls = [];
    const res = await posli(formular());
    assert.equal(res.status, 503, k);
    assert.equal((await res.json()).error, "config");
    assert.equal(calls.length, 0, `${k}: nic se nesmí volat`);
    process.env[k] = stara;
  }
});

test("platba: selže-li Stripe po založení issue, odpověď je 502 payment a issue zůstane nezaplacené", async () => {
  for (const odp of [() => new Response("boom", { status: 500 }), () => Response.json({ url: "https://evil.example/pay" }), () => Response.json({}), () => { throw new Error("síť"); }]) {
    calls = [];
    stripeOdpoved = odp;
    const res = await posli(formular());
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { ok: false, error: "payment" });
    assert.deepEqual(issue().body.labels, ["stitek", "nezaplaceno"]);
  }
});

test("platba: chyba GitHubu před issue je 502 upstream a Stripe se nevolá", async () => {
  const puvodni = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).includes("/git/blobs") ? new Response("x", { status: 500 }) : puvodni(url, init));
  const res = await posli(formular());
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, "upstream");
  assert.equal(stripeVolani().length, 0);
});

// ---- fronta a nezaplacené požadavky ----
const pred = (min) => new Date(Date.now() - min * 60000).toISOString();

test("fronta: nezaplacené mladší než 65 minut drží místo, ale není vidět; starší se nepočítá", async () => {
  otevrena = [
    zadost("Dráha na přání: Zaplacená", ["nezaplaceno", "zaplaceno", "fronta: čeká"], pred(500)),
    zadost("Dráha na přání: Čeká na platbu", ["nezaplaceno"], pred(10)),
    zadost("Dráha na přání: Opuštěná", ["nezaplaceno", "fronta: staví se"], pred(66)),
    zadost("Dráha na přání: Stará zdarma", [], pred(5000)),
  ];
  const text = await (await dotaz()).text();
  const j = JSON.parse(text);
  assert.equal(j.open, 3);
  assert.deepEqual(j.items, [{ track: "Zaplacená", state: "waiting" }, { track: null, state: "new" }]);
  assert.ok(!text.includes("platb") && !text.includes("Opuštěná"));
});

test("fronta: hranice 65 minut (64 drží, 66 ne)", async () => {
  otevrena = [zadost("a", ["nezaplaceno"], pred(64)), zadost("b", ["nezaplaceno"], pred(66))];
  assert.equal((await (await dotaz()).json()).open, 1);
});

test("POST: šest mladých nezaplacených požadavků plní frontu, staré ne", async () => {
  otevrena = Array.from({ length: 6 }, () => zadost("n", ["nezaplaceno"], pred(30)));
  let res = await posli(formular());
  assert.equal(res.status, 409);
  assert.equal(stripeVolani().length, 0);
  otevrena = Array.from({ length: 6 }, () => zadost("n", ["nezaplaceno"], pred(120)));
  res = await posli(formular());
  assert.equal(res.status, 200);
});
