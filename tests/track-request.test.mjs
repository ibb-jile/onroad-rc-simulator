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

function gh(url, init) {
  const u = new URL(url);
  const method = init?.method || "GET";
  calls.push({ method, path: u.pathname, search: u.search, body: init?.body ? JSON.parse(init.body) : null });
  const json = (o) => Response.json(o);
  if (u.pathname.endsWith("/issues") && method === "GET") return json(u.searchParams.get("state") === "open" ? otevrena : nedavne);
  if (u.pathname.endsWith("/git/blobs")) return json({ sha: "blob" + calls.length });
  if (u.pathname.includes("/git/ref/heads/")) return json({ object: { sha: "head1" } });
  if (u.pathname.endsWith("/git/commits/head1")) return json({ tree: { sha: "tree1" } });
  if (u.pathname.endsWith("/git/trees")) return json({ sha: "tree2" });
  if (u.pathname.endsWith("/git/commits")) return json({ sha: "commit2" });
  if (u.pathname.includes("/git/refs/heads/")) return json({});
  if (u.pathname.endsWith("/issues") && method === "POST") return json({ number: 1 });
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
  assert.deepEqual(await res.json(), { ok: true });
  const i = issue();
  assert.ok(i, "issue se měl vytvořit");
  assert.equal(i.body.title, "Dráha na přání: Testovací dráha");
  assert.deepEqual(i.body.labels, ["stitek"]);
  const t = i.body.body;
  for (const r of [
    "Dráha: Testovací dráha",
    "Místo: Praha, Česko",
    "Typ: venkovní",
    "Jméno: Jan Test",
    "E-mail: jan@example.com",
    "Jazyk: cs",
    "Cena: 20 € (odesílatel souhlasil)",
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
  assert.equal(j.max, 10);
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

test("GET fronty: 9 otevřených není plno, 10 je plno", async () => {
  otevrena = Array.from({ length: 9 }, (_, i) => zadost("n" + i, [], "2026-12-01T10:00:00Z"));
  assert.equal((await (await dotaz()).json()).full, false);
  otevrena.push(zadost("n9", [], "2026-12-01T10:00:00Z"));
  const j = await (await dotaz()).json();
  assert.equal(j.open, 10);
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

test("POST při 9 otevřených projde, při 10 skončí 409 a žádná fotka se neuloží", async () => {
  otevrena = Array.from({ length: 9 }, () => zadost("n", [], "2026-12-01T10:00:00Z"));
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
