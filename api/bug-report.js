// Příjem hlášení chyby ze hry (POST /api/bug-report): z hlášení vznikne issue se štítkem „chyba ze hry“ v soukromém
// repozitáři, snímek se uloží do větve s podklady. Rozhraní: docs/statistiky-rozhrani.md ve repozitáři hry (oddíl
// „Hlášení chyby ze hry“). Bez závislostí, jen Node 22+.
import { gh, GhChyba, jmenaStitku, zapisSoubory, cisti, ohrazeni } from "./_github.js";
import { readBody, odpoved, chyba } from "./stats/_lib.js";

const MAX_BODY = 2 * 1024 * 1024;
const MAX_SHOT = 1000000;
const MAX_SHOT_B64 = Math.ceil(MAX_SHOT / 3) * 4;
const MAX_LOG = 20000;
const MAX_TEXT = 3000;
const MAX_ISSUE_PER_HOUR = 20;
// GitHub přijme tělo issue do 65 536 znaků; držíme rezervu.
const LIMIT_TELA = 60000;
const STITKY = ["chyba ze hry", "bug"];
const STITEK_HLEDANI = STITKY[0];

const BODY_KEYS = ["v", "id", "text", "email", "info", "setup", "log", "shot"];
const BODY_POVINNE = ["v", "id", "text", "info"];
const INFO_KEYS = ["version", "source", "lang", "os", "gpu", "track", "phys", "quality", "render"];
const ZAKAZANE_KLICE = new Set(["__proto__", "constructor", "prototype"]);
const HEX32 = /^[0-9a-f]{32}$/;
const EMAIL = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u;

const jeObjekt = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const delka = (s) => Array.from(s).length;
const ownKeys = (o) => Object.keys(o);

const pole = () => chyba(400, "fields");

// Vrací { p } s vyčištěnými hodnotami, nebo { res } s odpovědí 400.
function over(b) {
  if (!jeObjekt(b)) return { res: pole("body") };
  for (const k of ownKeys(b)) if (!BODY_KEYS.includes(k)) return { res: pole(k) };
  for (const k of BODY_POVINNE) if (!Object.hasOwn(b, k)) return { res: pole(k) };
  if (b.v !== 1) return { res: pole("v") };
  if (typeof b.id !== "string" || !HEX32.test(b.id)) return { res: pole("id") };

  if (typeof b.text !== "string") return { res: pole("text") };
  const text = cisti(b.text, false);
  const dt = delka(text);
  if (dt < 10 || dt > MAX_TEXT) return { res: pole("text") };

  const emailRaw = Object.hasOwn(b, "email") ? b.email : "";
  if (typeof emailRaw !== "string") return { res: pole("email") };
  const email = emailRaw.trim();
  if (email !== "" && (email.length > 200 || !EMAIL.test(email))) return { res: pole("email") };

  if (!jeObjekt(b.info)) return { res: pole("info") };
  const ik = ownKeys(b.info);
  if (ik.length !== INFO_KEYS.length || !INFO_KEYS.every((k) => Object.hasOwn(b.info, k))) return { res: pole("info") };
  const info = Object.create(null);
  for (const k of INFO_KEYS) {
    const v = b.info[k];
    if (typeof v !== "string" || v.length > 120) return { res: pole("info") };
    info[k] = cisti(v, true);
  }
  if (info.version === "") return { res: pole("info") };
  if (!["web", "store"].includes(info.source)) return { res: pole("info") };
  if (!["cs", "en"].includes(info.lang)) return { res: pole("info") };
  if (!["full", "lite"].includes(info.phys)) return { res: pole("info") };
  if (!["low", "medium", "high", "ultra"].includes(info.quality)) return { res: pole("info") };

  const setup = Object.create(null);
  if (Object.hasOwn(b, "setup")) {
    if (!jeObjekt(b.setup)) return { res: pole("setup") };
    const sk = ownKeys(b.setup);
    if (sk.length > 100) return { res: pole("setup") };
    for (const k of sk) {
      if (ZAKAZANE_KLICE.has(k) || !/^[a-z0-9_]{1,40}$/.test(k)) return { res: pole("setup") };
      const v = b.setup[k];
      if (typeof v === "number") {
        if (!Number.isFinite(v)) return { res: pole("setup") };
        setup[k] = v;
      } else if (typeof v === "boolean") setup[k] = v;
      else if (typeof v === "string" && v.length <= 60) setup[k] = cisti(v, true);
      else return { res: pole("setup") };
    }
  }

  let log = "";
  if (Object.hasOwn(b, "log")) {
    if (typeof b.log !== "string" || delka(b.log) > MAX_LOG) return { res: pole("log") };
    log = cisti(b.log.replace(/\t/g, "    "), false);
  }

  let shot = null;
  if (Object.hasOwn(b, "shot")) {
    if (typeof b.shot !== "string") return { res: pole("shot") };
    if (b.shot !== "") {
      if (b.shot.length > MAX_SHOT_B64 || b.shot.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.shot)) return { res: pole("shot") };
      const buf = Buffer.from(b.shot, "base64");
      if (buf.length > MAX_SHOT || buf.length < 3 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return { res: pole("shot") };
      shot = buf;
    }
  }
  return { p: { id: b.id, text, email, info, setup, log, shot } };
}

// Součást titulku: jen [A-Za-z0-9._-], nejvýš 30 znaků.
const cast = (s) => s.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 30) || "neznamo";

function blok(text) {
  const o = ohrazeni(text);
  return `${o}\n${text}\n${o}`;
}

function telo(p, repo, branch, snimek, logVlozeny, logZkracen) {
  const info = Object.entries(p.info).map(([k, v]) => `${k}: ${v}`).join("\n");
  const setup = Object.entries(p.setup).map(([k, v]) => `${k}: ${v}`).join("\n");
  const casti = [
    `Hlášení chyby ze hry, ID \`${p.id}\`.`,
    "",
    "### Popis od hráče",
    "",
    blok(p.text),
    "",
    "### E-mail",
    "",
    p.email ? blok(p.email) : "neuveden",
    "",
    "### Info",
    "",
    blok(info),
    "",
    "### Nastavení auta",
    "",
    setup ? blok(setup) : "neuvedeno",
    "",
    "### Snímek",
    "",
  ];
  if (snimek === "ulozen") casti.push(`![snímek](https://github.com/${repo}/blob/${branch}/chyby/${p.id}.jpg?raw=true)`);
  else if (snimek === "selhal") casti.push("Snímek hry se nepodařilo uložit.");
  else casti.push("nepřiložen");
  casti.push("", "### Log");
  if (logVlozeny) {
    casti.push("");
    if (logZkracen) casti.push("Log byl zkrácen (začátek vynechán), aby se vešel do issue.", "");
    casti.push("<details>", "<summary>Konec deníku hry</summary>", "", blok(logVlozeny), "", "</details>");
  } else casti.push("", p.log ? "nevešel se do issue" : "nepřiložen");
  return casti.join("\n") + "\n";
}

// Tělo se vejde do limitu GitHubu: při potřebě se z logu ponechá jen konec (po celých znacích).
function sestavTelo(p, repo, branch, snimek) {
  const znaky = Array.from(p.log);
  let n = znaky.length;
  for (;;) {
    const log = n > 0 ? znaky.slice(znaky.length - n).join("") : "";
    const t = telo(p, repo, branch, snimek, log, log !== "" && n < znaky.length);
    if (t.length <= LIMIT_TELA || n === 0) return t;
    n = Math.floor(n * 0.8);
  }
}

export default {
  async fetch(request) {
    if (request.method !== "POST") return chyba(405, "method");
    if (request.headers.get("origin") !== null) return chyba(403, "origin");
    if (!/^application\/json\s*(;|$)/i.test(request.headers.get("content-type") || "")) return chyba(415, "type");

    const token = process.env.GITHUB_REQUESTS_TOKEN;
    const repo = process.env.REQUESTS_REPO;
    const branch = process.env.REQUESTS_BRANCH;
    if (!token || !repo || !branch || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return chyba(503, "config");

    const raw = await readBody(request, MAX_BODY);
    if (raw === null) return chyba(413, "size");
    let json;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      return chyba(400, "fields");
    }
    const { p, res } = over(json);
    if (res) return res;

    try {
      const od = new Date(Date.now() - 3600000).toISOString();
      const nedavne = await gh(
        token,
        "GET",
        `/repos/${repo}/issues?state=all&labels=${encodeURIComponent(STITEK_HLEDANI)}&since=${encodeURIComponent(od)}&per_page=100`,
      );
      const seznam = (Array.isArray(nedavne) ? nedavne : []).filter((i) => i && !i.pull_request);
      if (seznam.some((i) => typeof i.body === "string" && i.body.includes(p.id))) return odpoved(200, { ok: true });
      const hranice = Date.now() - 3600000;
      if (seznam.filter((i) => Date.parse(i.created_at) >= hranice).length >= MAX_ISSUE_PER_HOUR) return chyba(429, "busy");

      let snimek = "zadny";
      if (p.shot) {
        try {
          await zapisSoubory(token, repo, branch, [{ cesta: `chyby/${p.id}.jpg`, buf: p.shot }], `Chyba ze hry ${p.id}`);
          snimek = "ulozen";
        } catch (e) {
          console.error("bug-report: snímek se neuložil", e instanceof GhChyba ? `${e.status} ${e.message}` : "neočekávaná chyba");
          snimek = "selhal";
        }
      }
      const issue = await gh(token, "POST", `/repos/${repo}/issues`, {
        title: `Chyba ze hry (${cast(p.info.version)}, ${cast(p.info.track)})`,
        body: sestavTelo(p, repo, branch, snimek),
        labels: STITKY,
      });
      // Bez štítku by přestal platit hodinový strop i kontrola opakovaného ID (obojí hledá podle štítku).
      if (!jmenaStitku(issue).includes(STITEK_HLEDANI)) console.error("bug-report: issue nemá štítek, strop a opakování se nehlídají");
    } catch (e) {
      console.error("bug-report: chyba GitHubu", e instanceof GhChyba ? `${e.status} ${e.message}` : "neočekávaná chyba");
      return chyba(502, "upstream");
    }
    return odpoved(200, { ok: true });
  },
};
