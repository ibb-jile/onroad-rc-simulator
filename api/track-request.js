// Příjem požadavku na dráhu z formuláře na webu: uloží ho jako issue do soukromého repozitáře
// (fotky do zvláštní větve) a založí platbu přes Stripe Checkout. Bez závislostí, jen Node 22+ (fetch, FormData, Response).
// Zaplacení potvrzuje jen webhook (api/stripe-webhook.js), návrat na stránku nic nedokazuje.
import { gh, GhChyba, jmenaStitku, stavPlatby, mladeNezaplacene, STITEK_NEZAPLACENO } from "./_github.js";

const MAX_PHOTOS = 8;
const MAX_ONE = 1500000;
const MAX_SUM = 4000000;
// Veřejná fronta: najednou se bere nejvýš tolik otevřených požadavků.
const MAX_OPEN = 6;
// Štítky, kterými majitel schválí zveřejnění názvu a nastaví stav. Issue bez nich je „new“ a název se nezveřejní.
const STAVY = { "fronta: čeká": "waiting", "fronta: podklady": "materials", "fronta: staví se": "building" };
const PORADI = { building: 0, waiting: 1, materials: 2, new: 3 };
const PREDPONA = "Dráha na přání: ";
// Zavření příjmu: true = funkce nic nepřijímá a vrací 503 `paused` (stránka track-request.html pak ukáže chybu serveru).
// Od 2026-12-16 je příjem otevřený (placené tratě, formulář je na track-request.html).
const POZASTAVENO = false;

function odpoved(status, data) {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}
const chyba = (status, error, extra) => odpoved(status, { ok: false, error, ...extra });

function puvodOk(origin) {
  if (!origin) return false;
  return (
    origin === "https://onroadrc.cz" ||
    origin === "https://www.onroadrc.cz" ||
    /^https:\/\/onroad-rc-simulator(-[a-z0-9-]+)?\.vercel\.app$/.test(origin)
  );
}

// Řídicí znaky pryč, NFC, ořez; jednořádková pole mají bílé znaky sloučené.
function cisti(v, jednoradek) {
  let s = typeof v === "string" ? v : "";
  s = s.normalize("NFC").replace(/\r\n?/g, "\n");
  s = jednoradek
    ? s.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ")
    : s.replace(/[^\P{Cc}\n]|[\p{Zl}\p{Zp}]/gu, "");
  return s.trim();
}

function ohrazeni(text) {
  let nejdelsi = 0;
  for (const m of text.match(/`+/g) || []) nejdelsi = Math.max(nejdelsi, m.length);
  return "`".repeat(Math.max(3, nejdelsi + 1));
}

function idPozadavku() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const cas = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const nahoda = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => p(b.toString(16))).join("");
  return `${cas}-${nahoda}`;
}

async function zapisFotky(token, repo, branch, id, fotky) {
  const bloby = await Promise.all(
    fotky.map(async (buf) =>
      (await gh(token, "POST", `/repos/${repo}/git/blobs`, { content: buf.toString("base64"), encoding: "base64" })).sha,
    ),
  );
  for (let pokus = 1; pokus <= 3; pokus++) {
    const ref = await gh(token, "GET", `/repos/${repo}/git/ref/heads/${branch}`);
    const hlava = ref.object.sha;
    const commit = await gh(token, "GET", `/repos/${repo}/git/commits/${hlava}`);
    const strom = await gh(token, "POST", `/repos/${repo}/git/trees`, {
      base_tree: commit.tree.sha,
      tree: bloby.map((sha, i) => ({ path: `pozadavky/${id}/${i + 1}.jpg`, mode: "100644", type: "blob", sha })),
    });
    const novy = await gh(token, "POST", `/repos/${repo}/git/commits`, {
      message: `Požadavek na dráhu ${id}`,
      tree: strom.sha,
      parents: [hlava],
    });
    try {
      await gh(token, "PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha: novy.sha, force: false });
      return;
    } catch (e) {
      if (!(e instanceof GhChyba && (e.status === 409 || e.status === 422)) || pokus === 3) throw e;
    }
  }
}

// Otevřené požadavky (bez pull requestů) se štítkem požadavku, které se počítají do fronty: zaplacené, bezplatné starší
// a nezaplacené mladší než 65 minut (drží místo). Vždy čerstvě z GitHubu.
async function otevrene(token, repo, label) {
  const seznam = await gh(token, "GET", `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`);
  const ted = Date.now();
  return (Array.isArray(seznam) ? seznam : []).filter(
    (i) => i && !i.pull_request && (stavPlatby(i) !== "nezaplaceno" || mladeNezaplacene(i, ted)),
  );
}

// Veřejný pohled na frontu: jen název (u schválených) a stav. Nikdy tělo, číslo, odkaz, autor ani datum.
async function fronta() {
  const hlavicky = { "cache-control": "no-store" };
  const token = process.env.GITHUB_REQUESTS_TOKEN;
  const repo = process.env.REQUESTS_REPO;
  const label = process.env.REQUESTS_LABEL;
  if (!token || !repo || !label) return chyba(503, "config");
  let seznam;
  try {
    seznam = await otevrene(token, repo, label);
  } catch (e) {
    console.error("track-request: fronta, chyba GitHubu", e instanceof GhChyba ? `${e.status} ${e.message}` : "neočekávaná chyba");
    return chyba(502, "upstream");
  }
  const polozky = seznam
    .filter((i) => stavPlatby(i) !== "nezaplaceno") // čekající na platbu drží místo, ale nezobrazují se
    .map((i) => {
      const jmena = jmenaStitku(i);
      const nazev = jmena.find((n) => Object.hasOwn(STAVY, n));
      const state = nazev ? STAVY[nazev] : "new";
      let track = null;
      if (nazev && typeof i.title === "string") {
        track = i.title.startsWith(PREDPONA) ? i.title.slice(PREDPONA.length) : i.title;
        track = cisti(track, true).slice(0, 120) || null;
      }
      return { track, state, vznik: Date.parse(i.created_at) || 0 };
    })
    .sort((a, b) => PORADI[a.state] - PORADI[b.state] || a.vznik - b.vznik);
  const open = seznam.length;
  return Response.json(
    { ok: true, open, max: MAX_OPEN, full: open >= MAX_OPEN, paused: POZASTAVENO, items: polozky.map(({ track, state }) => ({ track, state })) },
    { headers: { ...hlavicky, "cache-control": "public, s-maxage=60, max-age=30" } },
  );
}

const STRIPE_VERZE = "2026-09-30.endive";

// Stripe Checkout Session (bez knihovny). Vrací adresu platební stránky, nebo null. Cena je produkt ve Stripe (STRIPE_PRICE_ID,
// 45 € včetně DPH; název, popis a obrázek bere Stripe z produktu), návratové adresy jsou pevné. Nic z toho nejde z formuláře.
// Potvrzení o platbě dostane jen zákazník trati (receipt_email), ne lidé, kteří posílají tip přes Ko-fi.
async function zalozPlatbu(klic, cena, id, cisloIssue, p) {
  const en = p.lang === "en";
  const nav = (stav) => `https://onroadrc.cz/track-request.html?platba=${stav}#${en ? "en" : "cs"}`;
  const t = new URLSearchParams({
    mode: "payment",
    // Jen karta (s Apple a Google Pay). Od verze API 2026-09-30.endive se píše allowed_payment_method_types a nejde dohromady
    // s Managed Payments, které má účet zapnuté jako výchozí: prodávajícím jsme my (cena 45 € včetně české DPH), ne Stripe.
    "allowed_payment_method_types[0]": "card",
    "managed_payments[enabled]": "false",
    "line_items[0][quantity]": "1",
    "line_items[0][price]": cena,
    customer_email: p.email,
    "payment_intent_data[receipt_email]": p.email,
    locale: en ? "en" : "cs",
    client_reference_id: id,
    "metadata[request_id]": id,
    "metadata[issue]": String(cisloIssue),
    "metadata[lang]": en ? "en" : "cs", // jazyk potvrzovacího e-mailu po zaplacení
    expires_at: String(Math.floor(Date.now() / 1000) + 3600),
    success_url: nav("ok"),
    cancel_url: nav("zrusena"),
  });
  try {
    const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${klic}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `track-request-${id}`,
        // Pevná verze API: testovací a živý klíč mohou mít různou výchozí verzi (živý selhal na payment_method_types).
        "Stripe-Version": STRIPE_VERZE,
      },
      body: t.toString(),
    });
    if (!res.ok) {
      console.error("track-request: chyba Stripe", res.status);
      return null;
    }
    const j = await res.json();
    return typeof j?.url === "string" && j.url.startsWith("https://checkout.stripe.com/") ? j.url : null;
  } catch {
    console.error("track-request: chyba Stripe (síť)");
    return null;
  }
}

function telo(id, p, repo, branch, pocet) {
  const radky = [
    `Dráha: ${p.track}`,
    `Místo: ${p.place}`,
    `Typ: ${p.kind === "hala" ? "hala" : p.kind === "venkovni" ? "venkovní" : "neuvedeno"}`,
    `Jméno: ${p.name}`,
    `E-mail: ${p.email}`,
    `Jazyk: ${p.lang}`,
    "Cena: 45 € (odesílatel souhlasil)",
    `Rozměry: ${p.size}`,
    `Směr a cíl: ${p.direction}`,
    `Odkazy:${p.links ? "\n" + p.links.replace(/^/gm, "  ") : " neuvedeno"}`,
    "",
    "Poznámka:",
    p.note,
  ].join("\n");
  const o = ohrazeni(radky);
  const fotky = Array.from(
    { length: pocet },
    (_, i) => `![foto ${i + 1}](https://github.com/${repo}/blob/${branch}/pozadavky/${id}/${i + 1}.jpg?raw=true)`,
  );
  return [`Požadavek z formuláře na webu onroadrc.cz, ID \`${id}\`.`, "", o, radky, o, "", "### Fotky", "", ...fotky, ""].join("\n");
}

export default {
  async fetch(request) {
    if (request.method === "GET") return fronta();
    if (request.method !== "POST") return chyba(405, "method");
    if (POZASTAVENO) return chyba(503, "paused");
    if (!puvodOk(request.headers.get("origin"))) return chyba(403, "origin");
    if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("multipart/form-data")) return chyba(415, "type");

    // Konfigurace se kontroluje první, aby se bez ní nic neuložilo. Bez štítku by nešlo hlídat frontu, proto je povinný;
    // bez Stripe klíče a podpisu webhooku by nešlo zaplatit ani zaplacení potvrdit.
    const token = process.env.GITHUB_REQUESTS_TOKEN;
    const repo = process.env.REQUESTS_REPO;
    const branch = process.env.REQUESTS_BRANCH;
    const label = process.env.REQUESTS_LABEL;
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    const stripeCena = process.env.STRIPE_PRICE_ID;
    if (!token || !repo || !branch || !label || !stripeKey || !process.env.STRIPE_WEBHOOK_SECRET || !/^price_[A-Za-z0-9]+$/.test(stripeCena || "")) return chyba(503, "config");

    let form;
    try {
      form = await request.formData();
    } catch {
      return chyba(400, "fields");
    }

    // Past na roboty: vyplněné skryté pole, tiše děkujeme a nic neděláme.
    const text = (k) => (typeof form.get(k) === "string" ? form.get(k) : "");
    if (text("hp").trim() !== "") return odpoved(200, { ok: true });
    // Doba vyplnění měřená v prohlížeči (nezávisí na hodinách).
    const elapsed = Number(text("elapsed"));
    if (!text("elapsed").trim() || !Number.isFinite(elapsed) || elapsed < 3000) return chyba(400, "fast");

    const p = {
      track: cisti(text("track"), true),
      place: cisti(text("place"), true),
      kind: cisti(text("kind"), true),
      email: cisti(text("email"), true),
      name: cisti(text("name"), true),
      note: cisti(text("note"), false),
      lang: cisti(text("lang"), true),
      size: cisti(text("size"), true),
      direction: cisti(text("direction"), true),
      links: cisti(text("links"), false),
    };
    if (p.kind !== "hala" && p.kind !== "venkovni") p.kind = "";
    if (p.lang !== "cs" && p.lang !== "en") p.lang = "cs";
    const pole = (f) => chyba(400, "fields", { field: f });
    if (p.track.length < 2 || p.track.length > 120) return pole("track");
    if (p.place.length > 120) return pole("place");
    if (p.email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) return pole("email");
    if (p.name.length > 80) return pole("name");
    if (p.note.length > 3000) return pole("note");
    if (!p.size || p.size.length > 500) return pole("size");
    if (!p.direction || p.direction.length > 500) return pole("direction");
    if (p.links.length > 1000) return pole("links");
    if (text("agree") !== "1") return chyba(400, "agree");

    const soubory = form.getAll("photos").filter((f) => typeof f !== "string");
    if (soubory.length < 1 || soubory.length > MAX_PHOTOS) return chyba(400, "photos");
    const fotky = [];
    let soucet = 0;
    for (const f of soubory) {
      if (f.size > MAX_ONE) return chyba(413, "size");
      const buf = Buffer.from(await f.arrayBuffer());
      if (buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return chyba(400, "photos");
      soucet += buf.length;
      fotky.push(buf);
    }
    if (soucet > MAX_SUM) return chyba(413, "size");

    const id = idPozadavku();
    let issue;
    try {
      // Fronta: při plné frontě se nic neukládá (počet bez cache).
      if ((await otevrene(token, repo, label)).length >= MAX_OPEN) return chyba(409, "full");
      // Strop proti zahlcení: 10 a více požadavků za poslední hodinu.
      {
        const od = new Date(Date.now() - 3600000).toISOString();
        const nedavne = await gh(token, "GET", `/repos/${repo}/issues?state=all&labels=${encodeURIComponent(label)}&since=${encodeURIComponent(od)}&per_page=20`);
        if (Array.isArray(nedavne) && nedavne.length >= 10) return chyba(429, "busy");
      }
      await zapisFotky(token, repo, branch, id, fotky);
      issue = await gh(token, "POST", `/repos/${repo}/issues`, {
        title: `Dráha na přání: ${p.track}`,
        body: telo(id, p, repo, branch, fotky.length),
        labels: [label, STITEK_NEZAPLACENO],
      });
    } catch (e) {
      console.error("track-request: chyba GitHubu", e instanceof GhChyba ? `${e.status} ${e.message}` : "neočekávaná chyba");
      return chyba(502, "upstream");
    }
    // Platba: issue už existuje jako „nezaplaceno“ (drží místo ve frontě 65 minut). Selže-li Stripe, zůstane tak.
    const url = await zalozPlatbu(stripeKey, stripeCena, id, issue?.number, p);
    if (!url) return chyba(502, "payment");
    return odpoved(200, { ok: true, url });
  },
};