// Společný kód funkcí požadavků na trať (soubory s podtržítkem Vercel nebere jako funkce). Bez závislostí, Node 22+.

export const API = "https://api.github.com";
// Štítky platby na issue: nový požadavek je „nezaplaceno“, webhook Stripe ho přepne na „zaplaceno“.
export const STITEK_NEZAPLACENO = "nezaplaceno";
export const STITEK_ZAPLACENO = "zaplaceno";
// Po úspěšném odeslání potvrzovacího e-mailu zákazníkovi (webhook Stripe) se přidá „potvrzeno“; podle něj se e-mail pošle právě jednou.
export const STITEK_POTVRZENO = "potvrzeno";
// Cena a měna, kterou webhook ověřuje u zaplacené objednávky. Musí odpovídat ceně produktu ve Stripe (STRIPE_PRICE_ID).
export const CENA_CENTY = 4500;
// Částka, kterou webhook očekává. STRIPE_PRICE_CENTS ji jen dočasně přepíše pro zkušební platbu s levnější cenou
// (STRIPE_PRICE_ID na cenu se stejnou částkou); bez proměnné platí CENA_CENTY.
export function cenaCenty() {
  const v = process.env.STRIPE_PRICE_CENTS;
  return v && /^[1-9]\d{1,6}$/.test(v) ? Number(v) : CENA_CENTY;
}
export const MENA = "eur";
// Nezaplacený požadavek drží místo ve frontě tak dlouho, než vyprší platební relace (60 min) a přibude rezerva.
export const DRZENI_MS = 65 * 60 * 1000;

export class GhChyba extends Error {
  constructor(status, popis) {
    super(popis);
    this.status = status;
  }
}

export async function gh(token, method, cesta, body) {
  const res = await fetch(API + cesta, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "onroadrc-track-request",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new GhChyba(res.status, `${method} ${cesta.replace(/\/repos\/[^/]+\/[^/]+/, "")}`);
  return res.json();
}

export function jmenaStitku(issue) {
  return (Array.isArray(issue?.labels) ? issue.labels : []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
}

// "zaplaceno" | "nezaplaceno" | "zdarma" (starší požadavky bez štítku platby jsou bezplatné). Zaplaceno má přednost.
export function stavPlatby(issue) {
  const j = jmenaStitku(issue);
  if (j.includes(STITEK_ZAPLACENO)) return "zaplaceno";
  if (j.includes(STITEK_NEZAPLACENO)) return "nezaplaceno";
  return "zdarma";
}

// Nezaplacené issue mladší než DRZENI_MS drží místo; starší nezaplacené se nepočítá.
export function mladeNezaplacene(issue, ted = Date.now()) {
  const vznik = Date.parse(issue?.created_at);
  return Number.isFinite(vznik) && ted - vznik < DRZENI_MS;
}

// Řídicí znaky pryč, NFC, ořez; jednořádková pole mají bílé znaky sloučené.
export function cisti(v, jednoradek) {
  let s = typeof v === "string" ? v : "";
  s = s.normalize("NFC").replace(/\r\n?/g, "\n");
  s = jednoradek
    ? s.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ")
    : s.replace(/[^\P{Cc}\n]|[\p{Zl}\p{Zp}]/gu, "");
  return s.trim();
}

export function ohrazeni(text) {
  let nejdelsi = 0;
  for (const m of text.match(/`+/g) || []) nejdelsi = Math.max(nejdelsi, m.length);
  return "`".repeat(Math.max(3, nejdelsi + 1));
}

// Zapíše soubory do větve jedním commitem (bloby, strom, commit, posun větve; při souběhu až 3 pokusy).
// soubory: [{ cesta, buf }], zprava: text commitu. Používá formulář na tratě i hlášení chyb ze hry.
export async function zapisSoubory(token, repo, branch, soubory, zprava) {
  const bloby = await Promise.all(
    soubory.map(async ({ buf }) =>
      (await gh(token, "POST", `/repos/${repo}/git/blobs`, { content: buf.toString("base64"), encoding: "base64" })).sha,
    ),
  );
  for (let pokus = 1; pokus <= 3; pokus++) {
    const ref = await gh(token, "GET", `/repos/${repo}/git/ref/heads/${branch}`);
    const hlava = ref.object.sha;
    const commit = await gh(token, "GET", `/repos/${repo}/git/commits/${hlava}`);
    const strom = await gh(token, "POST", `/repos/${repo}/git/trees`, {
      base_tree: commit.tree.sha,
      tree: bloby.map((sha, i) => ({ path: soubory[i].cesta, mode: "100644", type: "blob", sha })),
    });
    const novy = await gh(token, "POST", `/repos/${repo}/git/commits`, {
      message: zprava,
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
