// Testy příjmu hlášení chyb ze hry (api/bug-report.js). Spuštění: node --test tests/bug-report.test.mjs
// GitHub se napodobuje náhradním fetchem, žádné skutečné volání.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import handler from "../api/bug-report.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const ID = "0123456789abcdef0123456789abcdef";
const realFetch = globalThis.fetch;
const realError = console.error;
let calls;
let nedavne;
let chybyPrepis; // (method, path) => Response | undefined
let logy;

function gh(url, init) {
  const u = new URL(url);
  const method = init?.method || "GET";
  calls.push({ method, path: u.pathname, search: u.search, body: init?.body ? JSON.parse(init.body) : null });
  const pre = chybyPrepis?.(method, u.pathname);
  if (pre) return pre;
  const json = (o) => Response.json(o);
  if (u.pathname.endsWith("/issues") && method === "GET") return json(nedavne);
  if (u.pathname.endsWith("/git/blobs")) return json({ sha: "blob1" });
  if (u.pathname.includes("/git/ref/heads/")) return json({ object: { sha: "head1" } });
  if (u.pathname.endsWith("/git/commits/head1")) return json({ tree: { sha: "tree1" } });
  if (u.pathname.endsWith("/git/trees")) return json({ sha: "tree2" });
  if (u.pathname.endsWith("/git/commits")) return json({ sha: "commit2" });
  if (u.pathname.includes("/git/refs/heads/")) return json({});
  if (u.pathname.endsWith("/issues") && method === "POST") return json({ number: 5, labels: JSON.parse(init.body).labels });
  return new Response("nope", { status: 404 });
}

beforeEach(() => {
  calls = [];
  nedavne = [];
  chybyPrepis = null;
  logy = [];
  process.env.GITHUB_REQUESTS_TOKEN = "tajny-token-123";
  process.env.REQUESTS_REPO = "owner/repo";
  process.env.REQUESTS_BRANCH = "podklady";
  globalThis.fetch = async (url, init) => gh(url, init);
  console.error = (...a) => logy.push(a.join(" "));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

const info = () => ({
  version: "0.119", source: "web", lang: "cs", os: "macOS 27.3.0", gpu: "Apple M4",
  track: "sokolik", phys: "lite", quality: "medium", render: "1920x1080",
});
const hlaseni = (prepis = {}) => ({
  v: 1, id: ID, text: "Po nárazu do mantinelu auto zmizelo.", email: "jan@example.com", info: info(),
  setup: { motor: 17.5, fdr: 4.5, abs: true, nazev: "muj" }, log: "radek 1\nradek 2", shot: JPEG.toString("base64"), ...prepis,
});
function posli(b, { headers = {}, method = "POST", raw } = {}) {
  return handler.fetch(
    new Request("https://onroadrc.cz/api/bug-report", {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: method === "GET" ? undefined : raw ?? JSON.stringify(b),
    }),
  );
}
const issue = () => calls.find((c) => c.method === "POST" && c.path.endsWith("/issues"));
const kod = async (res) => (await res.json()).error;
const zapisy = () => calls.filter((c) => c.path.includes("/git/"));

test("úspěch: snímek do větve, issue se štítky a pevným titulkem", async () => {
  const res = await posli(hlaseni());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const i = issue();
  assert.equal(i.body.title, "Chyba ze hry (0.119, sokolik)");
  assert.deepEqual(i.body.labels, ["chyba ze hry", "bug"]);
  const t = i.body.body;
  assert.ok(t.includes(`\`${ID}\``));
  assert.ok(t.includes("Po nárazu do mantinelu auto zmizelo."));
  assert.ok(t.includes("jan@example.com"));
  assert.ok(t.includes("version: 0.119") && t.includes("gpu: Apple M4"));
  assert.ok(t.includes("motor: 17.5") && t.includes("abs: true"));
  assert.ok(t.includes(`https://github.com/owner/repo/blob/podklady/chyby/${ID}.jpg?raw=true`));
  assert.ok(t.includes("<details>") && t.includes("radek 2"));
  const strom = calls.find((c) => c.path.endsWith("/git/trees"));
  assert.equal(strom.body.tree[0].path, `chyby/${ID}.jpg`);
  const cteni = calls.find((c) => c.method === "GET" && c.path.endsWith("/issues"));
  assert.ok(cteni.search.includes("state=all") && cteni.search.includes("per_page=100") && cteni.search.includes("since="));
  assert.equal(new URLSearchParams(cteni.search).get("labels"), "chyba ze hry");
  assert.deepEqual(logy, []);
});

test("bez snímku a bez logu, bez e-mailu", async () => {
  const res = await posli(hlaseni({ shot: "", log: "", email: "", setup: {} }));
  assert.equal(res.status, 200);
  assert.equal(zapisy().length, 0, "nic se nezapisuje do větve");
  const t = issue().body.body;
  assert.ok(t.includes("neuveden") && t.includes("nepřiložen") && !t.includes("<details>"));
  assert.ok(!t.includes("!["));
});

test("opakované id: 200 a nic se nezakládá", async () => {
  nedavne = [{ number: 3, body: `Hlášení, ID \`${ID}\`.`, created_at: new Date().toISOString() }];
  const res = await posli(hlaseni());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.ok(!issue());
  assert.equal(zapisy().length, 0);
});

test("opakované id má přednost před limitem 429", async () => {
  nedavne = Array.from({ length: 25 }, (_, n) => ({ number: n, body: n === 7 ? ID : "x", created_at: new Date().toISOString() }));
  assert.equal((await posli(hlaseni())).status, 200);
  assert.ok(!issue());
});

test("429 busy při 20 issue za poslední hodinu, starší se nepočítají", async () => {
  const ted = new Date().toISOString();
  nedavne = Array.from({ length: 20 }, (_, n) => ({ number: n, body: "x", created_at: ted }));
  const res = await posli(hlaseni());
  assert.equal(res.status, 429);
  assert.equal(await kod(res), "busy");
  assert.ok(!issue());
  assert.equal(zapisy().length, 0);
  const stare = new Date(Date.now() - 2 * 3600000).toISOString();
  nedavne = [...nedavne.slice(0, 19), { number: 99, body: "x", created_at: stare }];
  assert.equal((await posli(hlaseni())).status, 200);
});

test("pull requesty se nepočítají", async () => {
  const ted = new Date().toISOString();
  nedavne = Array.from({ length: 30 }, (_, n) => ({ number: n, body: "x", created_at: ted, pull_request: {} }));
  assert.equal((await posli(hlaseni())).status, 200);
});

test("metoda, origin, typ, konfigurace, velikost", async () => {
  let r = await posli(null, { method: "GET" });
  assert.equal(r.status, 405);
  assert.equal(await kod(r), "method");
  r = await posli(hlaseni(), { headers: { origin: "https://onroadrc.cz" } });
  assert.equal(r.status, 403);
  assert.equal(await kod(r), "origin");
  r = await posli(hlaseni(), { headers: { "content-type": "text/plain" } });
  assert.equal(r.status, 415);
  assert.equal(await kod(r), "type");
  for (const v of ["GITHUB_REQUESTS_TOKEN", "REQUESTS_REPO", "REQUESTS_BRANCH"]) {
    const stara = process.env[v];
    delete process.env[v];
    r = await posli(hlaseni());
    assert.equal(r.status, 503, v);
    assert.equal(await kod(r), "config");
    process.env[v] = stara;
  }
  r = await posli(null, { raw: JSON.stringify(hlaseni({ log: "a".repeat(2 * 1024 * 1024) })) });
  assert.equal(r.status, 413);
  assert.equal(await kod(r), "size");
  assert.equal(calls.length, 0, "před validací nic nevolá GitHub");
});

test("validační chyby: 400 fields a nic se nevolá", async () => {
  const zmenInfo = (k, v) => ({ ...info(), [k]: v });
  const bezId = hlaseni();
  delete bezId.id;
  const bezGpu = info();
  delete bezGpu.gpu;
  const zly = {
    "neznámý klíč": { ...hlaseni(), extra: 1 },
    "chybí id": bezId,
    "v=2": hlaseni({ v: 2 }),
    "id velká písmena": hlaseni({ id: ID.toUpperCase() }),
    "id krátké": hlaseni({ id: "abc" }),
    "text krátký": hlaseni({ text: "krátké" }),
    "text dlouhý": hlaseni({ text: "x".repeat(3001) }),
    "text ne řetězec": hlaseni({ text: 5 }),
    "text jen mezery": hlaseni({ text: " ".repeat(40) }),
    "e-mail vadný": hlaseni({ email: "neni email" }),
    "e-mail dlouhý": hlaseni({ email: "a".repeat(200) + "@x.cz" }),
    "e-mail s novým řádkem": hlaseni({ email: "a@b.cz\n@x" }),
    "info neznámý klíč": hlaseni({ info: { ...info(), foo: "x" } }),
    "info chybí klíč": hlaseni({ info: bezGpu }),
    "info dlouhý řetězec": hlaseni({ info: zmenInfo("gpu", "g".repeat(121)) }),
    "info source": hlaseni({ info: zmenInfo("source", "steam") }),
    "info lang": hlaseni({ info: zmenInfo("lang", "de") }),
    "info phys": hlaseni({ info: zmenInfo("phys", "x") }),
    "info quality": hlaseni({ info: zmenInfo("quality", "best") }),
    "info není objekt": hlaseni({ info: [] }),
    "setup klíč velké písmeno": hlaseni({ setup: { Motor: 1 } }),
    "setup dlouhý klíč": hlaseni({ setup: { ["a".repeat(41)]: 1 } }),
    "setup hodnota objekt": hlaseni({ setup: { a: {} } }),
    "setup dlouhý řetězec": hlaseni({ setup: { a: "x".repeat(61) } }),
    "setup null": hlaseni({ setup: { a: null } }),
    "setup 101 klíčů": hlaseni({ setup: Object.fromEntries(Array.from({ length: 101 }, (_, n) => [`k${n}`, n])) }),
    "setup pole": hlaseni({ setup: [1] }),
    "log dlouhý": hlaseni({ log: "x".repeat(20001) }),
    "log číslo": hlaseni({ log: 1 }),
    "snímek není base64": hlaseni({ shot: "!!!!" }),
    "snímek není JPEG": hlaseni({ shot: Buffer.from("PNGDATA!").toString("base64") }),
    "snímek bez zarovnání": hlaseni({ shot: JPEG.toString("base64").replace(/=+$/, "") }),
    "snímek > 1 MB": hlaseni({ shot: Buffer.concat([JPEG, Buffer.alloc(1000000)]).toString("base64") }),
    "tělo pole": [],
    "tělo číslo": 5,
  };
  for (const [nazev, b] of Object.entries(zly)) {
    const r = await posli(b);
    assert.equal(r.status, 400, nazev);
    assert.equal(await kod(r), "fields", nazev);
  }
  for (const raw of ["{", "", '{"v":1,"id":"\\ud800"']) {
    assert.equal((await posli(null, { raw })).status, 400, raw);
  }
  assert.equal((await posli(null, { raw: Buffer.from([0xff, 0xfe]) })).status, 400);
  assert.equal(calls.length, 0);
});

test("prototype pasti: __proto__, constructor, prototype v těle, info i setup", async () => {
  const pasti = [
    '{"__proto__":{"x":1},"v":1}',
    JSON.stringify(hlaseni()).replace("{", '{"__proto__":{"polluted":1},'),
    JSON.stringify(hlaseni({ setup: {} })).replace('"setup":{}', '"setup":{"__proto__":1}'),
    JSON.stringify(hlaseni({ setup: {} })).replace('"setup":{}', '"setup":{"constructor":1}'),
    JSON.stringify(hlaseni({ setup: {} })).replace('"setup":{}', '"setup":{"prototype":1}'),
    JSON.stringify(hlaseni()).replace('"version"', '"__proto__"'),
  ];
  for (const raw of pasti) assert.equal((await posli(null, { raw })).status, 400, raw);
  assert.equal({}.polluted, undefined);
  assert.equal(calls.length, 0);
});

test("injekce: ohrazení, zmínky, details a odkazy na issue nic nerozbijí", async () => {
  const zlo = "```\n@vlastnik #1 ```` </details><details> ![x](http://e) [a](b)\n```````\n@tym/dev";
  const res = await posli(
    hlaseni({
      text: zlo,
      email: "a`b`@x.cz",
      log: zlo + "\n</details>\n```",
      setup: { a: "```@x #1" },
      info: { ...info(), version: "1.0 ```@x", gpu: "`#1` </details>", track: "@a/b #2" },
    }),
  );
  assert.equal(res.status, 200);
  const i = issue();
  assert.match(i.body.title, /^Chyba ze hry \([A-Za-z0-9._-]+, [A-Za-z0-9._-]+\)$/);
  const t = i.body.body;
  const bloky = [...t.matchAll(/^(`{3,})\n([\s\S]*?)\n\1$/gm)];
  assert.equal(bloky.length, 5, "text, e-mail, info, setup, log");
  for (const [, ohr, obsah] of bloky) {
    const nej = Math.max(0, ...(obsah.match(/`+/g) || []).map((s) => s.length));
    assert.ok(ohr.length > nej, "ohrazení je delší než kterákoli řada uvnitř");
  }
  const bezBloku = t.replace(/^(`{3,})\n[\s\S]*?\n\1$/gm, "");
  assert.ok(!bezBloku.includes("@"), "zmínka mimo blok");
  assert.ok(!/#\d/.test(bezBloku), "odkaz na issue mimo blok");
  assert.equal((bezBloku.match(/<details>/g) || []).length, 1);
  assert.equal((bezBloku.match(/<\/details>/g) || []).length, 1);
});

test("maximální hlášení se vejde do limitu GitHubu (65 536 znaků), i s backticky", async () => {
  const setup = Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`k${String(n).padStart(2, "0")}${"x".repeat(36)}`, "`".repeat(60)]));
  const info = { version: "v".repeat(120), source: "store", lang: "en", os: "`".repeat(120), gpu: "`".repeat(120), track: "`".repeat(120), phys: "full", quality: "ultra", render: "`".repeat(120) };
  const varianty = [
    { text: "`".repeat(3000), log: "`".repeat(20000) },
    { text: "ř".repeat(3000), log: ("řádek ```` \n").repeat(1600).slice(0, 20000) },
    { text: "😀".repeat(3000), log: "😀".repeat(20000) },
    { text: "`".repeat(3000), log: "`\n".repeat(10000) },
  ];
  for (const m of varianty) {
    calls = [];
    const res = await posli(hlaseni({ ...m, setup, info, email: "a".repeat(190) + "@x.cz" }));
    assert.equal(res.status, 200);
    const t = issue().body.body;
    assert.ok(t.length <= 65536, `délka ${t.length}`);
    assert.ok(t.includes("Popis od hráče"));
  }
});

test("dlouhý log se zkrátí od začátku, konec zůstane", async () => {
  const log = "`".repeat(19990) + "KONEC";
  assert.equal((await posli(hlaseni({ log }))).status, 200);
  const t = issue().body.body;
  assert.ok(t.length <= 65536);
  assert.ok(t.includes("KONEC"));
  assert.ok(t.includes("Log byl zkrácen"));
});

test("selhání snímku: issue vznikne s poznámkou", async () => {
  chybyPrepis = (m, p) => (p.endsWith("/git/blobs") ? new Response("x", { status: 500 }) : undefined);
  const res = await posli(hlaseni());
  assert.equal(res.status, 200);
  const t = issue().body.body;
  assert.ok(t.includes("Snímek hry se nepodařilo uložit."));
  assert.ok(!t.includes("!["));
  assert.ok(logy.some((l) => l.includes("snímek")));
});

test("GitHub 500 při čtení i zakládání: 502 upstream", async () => {
  chybyPrepis = (m, p) => (p.endsWith("/issues") && m === "GET" ? new Response("x", { status: 500 }) : undefined);
  let r = await posli(hlaseni());
  assert.equal(r.status, 502);
  assert.equal(await kod(r), "upstream");
  chybyPrepis = (m, p) => (p.endsWith("/issues") && m === "POST" ? new Response("x", { status: 500 }) : undefined);
  r = await posli(hlaseni());
  assert.equal(r.status, 502);
  assert.equal(await kod(r), "upstream");
});

test("do console.error nejde obsah, e-mail ani token", async () => {
  const tajne = ["tajny-token-123", "jan@example.com", "Po nárazu do mantinelu", "radek 1", ID];
  chybyPrepis = (m, p) => (p.includes("/git/") || p.endsWith("/issues") ? new Response("tajny-token-123 jan@example.com", { status: 500 }) : undefined);
  await posli(hlaseni());
  chybyPrepis = (m, p) => (p.endsWith("/issues") && m === "GET" ? new Response("x", { status: 502 }) : undefined);
  await posli(hlaseni());
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed https://x?token=tajny-token-123 jan@example.com");
  };
  await posli(hlaseni());
  assert.ok(logy.length >= 3);
  for (const l of logy) for (const s of tajne) assert.ok(!l.includes(s), `${s} v: ${l}`);
});
