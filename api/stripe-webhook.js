// Webhook Stripe: potvrzuje zaplacení trati. Jediné místo, které přepne požadavek z „nezaplaceno“ na „zaplaceno“;
// návrat zákazníka na stránku nic nedokazuje. Bez závislostí, Node 22+.
// Zpracuje jen checkout.session.completed a checkout.session.async_payment_succeeded s paid, 2000 eur a platnými metadaty.
// Cizí události a platby (stejný účet Stripe používá i Ko-fi) potvrdí 200 a nic neudělá. Do logu nepatří e-mail, jméno ani tělo události.
import { createHmac, timingSafeEqual } from "node:crypto";
import { gh, GhChyba, jmenaStitku, STITEK_NEZAPLACENO, STITEK_ZAPLACENO, CENA_CENTY, MENA } from "./_github.js";

const MAX_BODY = 512 * 1024;
const TOLERANCE_S = 300;
const UDALOSTI = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
const ID_TVAR = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

const odpoved = (status, data) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

// Hlavička: "t=...,v1=...,v1=..."; podepsáno je `${t}.${původní bajty těla}`.
export function podpisOk(hlavicka, telo, secret, ted = Date.now()) {
  if (typeof hlavicka !== "string" || !secret) return false;
  let t = null;
  const v1 = [];
  for (const cast of hlavicka.split(",")) {
    const i = cast.indexOf("=");
    if (i < 0) continue;
    const k = cast.slice(0, i).trim();
    const v = cast.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") v1.push(v);
  }
  if (!t || !/^\d{1,12}$/.test(t) || v1.length === 0) return false;
  if (Math.abs(ted / 1000 - Number(t)) > TOLERANCE_S) return false;
  const ocekavany = createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${t}.`), telo])).digest();
  let shoda = false;
  for (const v of v1) {
    if (!/^[0-9a-f]{64}$/i.test(v)) continue;
    // porovnání v konstantním čase, projdou se všechny podpisy
    if (timingSafeEqual(ocekavany, Buffer.from(v, "hex"))) shoda = true;
  }
  return shoda;
}

export default {
  async fetch(request) {
    if (request.method !== "POST") return odpoved(405, { ok: false, error: "method" });
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    const token = process.env.GITHUB_REQUESTS_TOKEN;
    const repo = process.env.REQUESTS_REPO;
    const label = process.env.REQUESTS_LABEL;
    // Chybějící konfigurace je naše chyba: 5xx, ať Stripe pokus zopakuje.
    if (!secret || !token || !repo || !label) return odpoved(503, { ok: false, error: "config" });

    const delka = Number(request.headers.get("content-length"));
    if (Number.isFinite(delka) && delka > MAX_BODY) return odpoved(413, { ok: false, error: "size" });
    const telo = Buffer.from(await request.arrayBuffer());
    if (telo.length > MAX_BODY) return odpoved(413, { ok: false, error: "size" });
    if (!podpisOk(request.headers.get("stripe-signature"), telo, secret)) return odpoved(400, { ok: false, error: "signature" });

    let udalost;
    try {
      udalost = JSON.parse(telo.toString("utf8"));
    } catch {
      return odpoved(400, { ok: false, error: "body" });
    }
    if (!udalost || !UDALOSTI.has(udalost.type)) return odpoved(200, { ok: true, ignored: true });

    const s = udalost.data?.object;
    const meta = s?.metadata || {};
    const id = meta.request_id;
    const cislo = Number(meta.issue);
    const platne =
      s &&
      s.object === "checkout.session" &&
      s.mode === "payment" &&
      s.payment_status === "paid" &&
      s.amount_total === CENA_CENTY &&
      typeof s.currency === "string" &&
      s.currency.toLowerCase() === MENA &&
      typeof id === "string" &&
      ID_TVAR.test(id) &&
      Number.isInteger(cislo) &&
      cislo > 0 &&
      /^\d+$/.test(String(meta.issue)) &&
      (s.client_reference_id === undefined || s.client_reference_id === null || s.client_reference_id === id);
    if (!platne) return odpoved(200, { ok: true, ignored: true });

    try {
      let issue;
      try {
        issue = await gh(token, "GET", `/repos/${repo}/issues/${cislo}`);
      } catch (e) {
        if (e instanceof GhChyba && e.status === 404) return odpoved(200, { ok: true, ignored: true }); // cizí číslo
        throw e;
      }
      // Musí to být náš požadavek: issue se štítkem požadavků a se stejným ID v těle.
      if (!issue || issue.pull_request || !jmenaStitku(issue).includes(label) || typeof issue.body !== "string" || !issue.body.includes(`ID \`${id}\``)) {
        return odpoved(200, { ok: true, ignored: true });
      }
      const jmena = jmenaStitku(issue);
      if (!jmena.includes(STITEK_ZAPLACENO)) await gh(token, "POST", `/repos/${repo}/issues/${cislo}/labels`, { labels: [STITEK_ZAPLACENO] });
      if (jmena.includes(STITEK_NEZAPLACENO) || !jmena.includes(STITEK_ZAPLACENO)) {
        try {
          await gh(token, "DELETE", `/repos/${repo}/issues/${cislo}/labels/${encodeURIComponent(STITEK_NEZAPLACENO)}`);
        } catch (e) {
          if (!(e instanceof GhChyba && e.status === 404)) throw e; // štítek už tam není
        }
      }
    } catch (e) {
      console.error("stripe-webhook: chyba GitHubu", e instanceof GhChyba ? `${e.status} ${e.message}` : "neočekávaná chyba");
      return odpoved(502, { ok: false, error: "upstream" });
    }
    return odpoved(200, { ok: true });
  },
};
