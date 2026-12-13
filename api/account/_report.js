// POST /api/account/report: přihlášený hráč nahlásí cizí přezdívku ze žebříčku. Odpověď je pro existující, neexistující,
// vlastní i opakovaně nahlášenou přezdívku stejná. Při prvním nevyřízeném hlášení účtu se založí issue v soukromém
// repozitáři (GITHUB_REQUESTS_TOKEN, REQUESTS_REPO); v něm je jen přezdívka, nic o nahlašovateli ani o účtu. Když se to
// nepovede, hlášení platí.
import { chyba, odpoved } from "../stats/_lib.js";
import { accountPost, nickKey, runWithToken } from "./_lib.js";

const GITHUB_API = "https://api.github.com";
const GITHUB_TIMEOUT_MS = 6000;
export const REPORT_LABEL = "nahlášená přezdívka";

// Jen pro testy: adresa náhrady GitHubu (null = zpět skutečný GitHub).
let apiForTests = null;
export function setGithubApiForTests(url) {
  apiForTests = url;
}

// Ohrazení bloku kódu delší než nejdelší řada zpětných apostrofů v textu.
function ohrazeni(text) {
  let nejdelsi = 0;
  for (const m of text.match(/`+/g) || []) nejdelsi = Math.max(nejdelsi, m.length);
  return "`".repeat(Math.max(3, nejdelsi + 1));
}

async function zalozIssue(nick) {
  const token = process.env.GITHUB_REQUESTS_TOKEN;
  const repo = process.env.REQUESTS_REPO;
  if (!token || !repo) {
    console.error("account: hlášení přezdívky bez issue, chybí nastavení GitHubu");
    return;
  }
  const o = ohrazeni(nick);
  const body = [
    "Hráč nahlásil přezdívku v online žebříčku.", "", o, nick, o, "",
    "Seznam hlášení a zásahy: skill `rcsim-nicknames` (`GET /api/account/admin/list`).",
  ].join("\n");
  try {
    const res = await fetch(`${apiForTests ?? GITHUB_API}/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "onroadrc-nick-report",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ title: "Nahlášená přezdívka v žebříčku", body, labels: [REPORT_LABEL] }),
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
    // do výpisu jen stav, nikdy přezdívka ani token
    if (!res.ok) console.error(`account: hlášení přezdívky bez issue, GitHub ${res.status}`);
  } catch {
    console.error("account: hlášení přezdívky bez issue, GitHub neodpovídá");
  }
}

export default {
  async fetch(request) {
    const r = await accountPost(request, ["nick"]);
    if (r.res) return r.res;
    const key = nickKey(r.body.nick);
    if (key === null) return chyba(400, "fields");
    if (!process.env.DATABASE_URL) return chyba(503, "config");
    const o = await runWithToken(request, "account_report", [key]);
    if (o.res) return o.res;
    if (o.out.error === "busy") return chyba(429, "busy");
    if (o.out.first === true) await zalozIssue(String(o.out.nick));
    return odpoved(200, { ok: true });
  },
};
