// Webhook Stripe: potvrzuje zaplacení trati. Jediné místo, které přepne požadavek z „nezaplaceno“ na „zaplaceno“;
// návrat zákazníka na stránku nic nedokazuje. Bez závislostí, Node 22+.
// Zpracuje jen checkout.session.completed a checkout.session.async_payment_succeeded s paid, 4500 eur a platnými metadaty.
// Cizí události a platby (stejný účet Stripe používá i Ko-fi) potvrdí 200 a nic neudělá. Do logu nepatří e-mail, jméno ani tělo události.
// Po zaplacení pošle zákazníkovi potvrzení smlouvy s obchodními podmínkami (api/_potvrzeni.js) a přidá štítek „potvrzeno“; bez něj
// se e-mail pošle znovu při dalším pokusu Stripe, se štítkem už ne. Resend dostane Idempotency-Key z ID požadavku.
// K požadavku zapíše i fakturační údaje z platební relace (štítek „faktura: vystavit“ + komentář, api/_faktura.js), také právě jednou.
import { createHmac, timingSafeEqual } from "node:crypto";
import { gh, GhChyba, jmenaStitku, STITEK_NEZAPLACENO, STITEK_ZAPLACENO, STITEK_POTVRZENO, cenaCenty, MENA } from "./_github.js";
import { sestavitFakturacniKomentar, znackaFaktury, STITEK_FAKTURA } from "./_faktura.js";
import { poslatResend } from "./_resend.js";
import { sestavitPotvrzeni, PRIJEMCE_ODPOVEDI } from "./_potvrzeni.js";

const MAX_BODY = 512 * 1024;
const TOLERANCE_S = 300;
const UDALOSTI = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
const ID_TVAR = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const EMAIL_TVAR = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const logMail = (druh) => console.error(`stripe-webhook: e-mail, ${druh}`);

const logGh = (e) => console.error("stripe-webhook: chyba GitHubu", e instanceof GhChyba ? `${e.status} ${e.message}` : "neočekávaná chyba");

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
    if (!secret || !token || !repo || !label || !process.env.RESEND_API_KEY) return odpoved(503, { ok: false, error: "config" });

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
      s.amount_total === cenaCenty() &&
      typeof s.currency === "string" &&
      s.currency.toLowerCase() === MENA &&
      typeof id === "string" &&
      ID_TVAR.test(id) &&
      Number.isInteger(cislo) &&
      cislo > 0 &&
      /^\d+$/.test(String(meta.issue)) &&
      (s.client_reference_id === undefined || s.client_reference_id === null || s.client_reference_id === id);
    if (!platne) return odpoved(200, { ok: true, ignored: true });

    // Tři na sobě nezávislé kroky: štítek platby, fakturační údaje, potvrzovací e-mail. Selhání jednoho ostatní nezastaví;
    // po průchodu všemi se při jakékoli chybě odpoví 5xx a Stripe událost zopakuje (hotové kroky se pak přeskočí).
    let issue;
    try {
      issue = await gh(token, "GET", `/repos/${repo}/issues/${cislo}`);
    } catch (e) {
      if (e instanceof GhChyba && e.status === 404) return odpoved(200, { ok: true, ignored: true }); // cizí číslo
      logGh(e);
      return odpoved(502, { ok: false, error: "upstream" });
    }
    // Musí to být náš požadavek: issue se štítkem požadavků a se stejným ID v těle.
    if (!issue || issue.pull_request || !jmenaStitku(issue).includes(label) || typeof issue.body !== "string" || !issue.body.includes(`ID \`${id}\``)) {
      return odpoved(200, { ok: true, ignored: true });
    }
    const jmena = jmenaStitku(issue);
    const chyby = [];
    let vysledek = { ok: true };

    try {
      if (!jmena.includes(STITEK_ZAPLACENO)) await gh(token, "POST", `/repos/${repo}/issues/${cislo}/labels`, { labels: [STITEK_ZAPLACENO] });
      if (jmena.includes(STITEK_NEZAPLACENO) || !jmena.includes(STITEK_ZAPLACENO)) {
        try {
          await gh(token, "DELETE", `/repos/${repo}/issues/${cislo}/labels/${encodeURIComponent(STITEK_NEZAPLACENO)}`);
        } catch (e) {
          if (!(e instanceof GhChyba && e.status === 404)) throw e; // štítek už tam není
        }
      }
    } catch (e) {
      logGh(e);
      chyby.push("upstream");
    }

    // Fakturační údaje: štítek „faktura: vystavit“ a komentář s údaji právě jednou. Štítek se přidává první a komentář až po něm, takže
    // značka v komentáři znamená „hotovo“ i poté, co autor štítek po vystavení faktury odebral (pozdní opakování od Stripe ho nevrátí).
    // Štítek bez komentáře (komentář selhal) dokončí další pokus.
    try {
      const znacka = znackaFaktury(id);
      const komentare = await gh(token, "GET", `/repos/${repo}/issues/${cislo}/comments?per_page=100`);
      const uz = Array.isArray(komentare) && komentare.some((k) => typeof k?.body === "string" && k.body.includes(znacka));
      if (!uz) {
        if (!jmena.includes(STITEK_FAKTURA)) await gh(token, "POST", `/repos/${repo}/issues/${cislo}/labels`, { labels: [STITEK_FAKTURA] });
        await gh(token, "POST", `/repos/${repo}/issues/${cislo}/comments`, {
          body: sestavitFakturacniKomentar({ id, session: s, udalost, mena: MENA, issueCislo: cislo }),
        });
      }
    } catch (e) {
      logGh(e);
      chyby.push("upstream");
    }

    if (!jmena.includes(STITEK_POTVRZENO)) {
      try {
        // Potvrzení smlouvy zákazníkovi. Adresa z platební relace, ne z formuláře.
        const adresa = [s.customer_details?.email, s.customer_email].find((x) => typeof x === "string" && x.length <= 200 && EMAIL_TVAR.test(x.trim()));
        if (!adresa) {
          logMail("chybí platná adresa zákazníka"); // opakování nepomůže, štítek „potvrzeno“ zůstane chybět
          vysledek = { ok: true, mail: "skipped" };
        } else {
          const mail = sestavitPotvrzeni({ lang: meta.lang, id, title: issue.title, created: Number(s.created) || Number(udalost.created) });
          const r = await poslatResend({
            idempotencyKey: `track-confirm-${id}`,
            to: adresa.trim(),
            mail,
            replyTo: PRIJEMCE_ODPOVEDI,
            attachments: mail.attachments,
            log: logMail,
          });
          if (!r.ok) chyby.push("mail"); // „zaplaceno“ zůstává, potvrzeno se nepřidá
          else await gh(token, "POST", `/repos/${repo}/issues/${cislo}/labels`, { labels: [STITEK_POTVRZENO] });
        }
      } catch (e) {
        logGh(e);
        chyby.push("upstream");
      }
    }
    if (chyby.length) return odpoved(502, { ok: false, error: chyby.includes("upstream") ? "upstream" : "mail" });
    return odpoved(200, vysledek);
  },
};
