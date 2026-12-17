// Potvrzovací e-mail zákazníkovi po zaplacení objednávky „Trať na přání“ (§ 1824 občanského zákoníku: potvrzení smlouvy
// včetně obchodních podmínek na trvalém nosiči). Čistá funkce bez vedlejších účinků; odesílá ji api/stripe-webhook.js.
import { TERMS_HTML } from "./_terms.js";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const PREDPONA = "Dráha na přání: ";
export const MAX_NAZEV = 120;
export const PRIJEMCE_ODPOVEDI = "info@onroadrc.cz";

// Název trati z nadpisu issue (text od cizího člověka): bez předpony, bez řídicích znaků, jedna řádka, nejvýš 120 znaků.
export function nazevTrati(title) {
  let t = typeof title === "string" ? title : "";
  if (t.startsWith(PREDPONA)) t = t.slice(PREDPONA.length);
  t = t.normalize("NFC").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  return Array.from(t).slice(0, MAX_NAZEV).join("").trim();
}

export function datumPlatby(unixSekundy, lang) {
  const ms = Number.isFinite(unixSekundy) && unixSekundy > 0 ? unixSekundy * 1000 : Date.now();
  return new Intl.DateTimeFormat(lang === "en" ? "en-GB" : "cs-CZ", { timeZone: "Europe/Prague", day: "numeric", month: "long", year: "numeric" }).format(new Date(ms));
}

const T = {
  cs: {
    subject: (n) => `Objednávka trati ${n}: potvrzení`,
    hello: "Ahoj,",
    thanks: "děkuji za objednávku služby „Trať na přání“. Smlouva je uzavřená a tento e-mail je její potvrzení.",
    rows: (d) => [
      ["Číslo objednávky", d.id],
      ["Trať", d.nazev],
      ["Zaplaceno", "45 € včetně DPH"],
      ["Datum", d.datum],
    ],
    next: "Co bude dál",
    steps: [
      "Do 7 dnů od zaplacení ti napíšu, jestli podklady stačí.",
      "Trať postavím a vydám v nové verzi hry nejpozději do 30 dnů od chvíle, kdy mám kompletní podklady.",
      "Potvrzení o platbě ti pošle Stripe zvlášť. Daňový doklad ti na požádání pošlu e-mailem.",
    ],
    withdrawH: "Odstoupení od smlouvy",
    withdraw:
      "Od smlouvy můžeš do 14 dnů od jejího uzavření odstoupit: stačí napsat na info@onroadrc.cz. Když jsem už začal trať stavět, zaplatíš poměrnou část ceny za to, co je hotové, a po dokončení trati právo na odstoupení zaniká. Podrobnosti a vzor odstoupení jsou v přiložených obchodních podmínkách.",
    links: "Obchodní podmínky: https://onroadrc.cz/terms.html · Objednávka a postup: https://onroadrc.cz/track-request.html",
    sellerH: "Prodávající",
    seller: "Bc. Jiří Leták, Janovice 709, 739 11 Janovice, IČO 01985515, DIČ CZ8503065659, info@onroadrc.cz",
    termsFile: "obchodni-podminky.html",
    termsLink: "obchodní podmínky",
    orderLink: "objednávka a postup",
    lang: "cs",
  },
  en: {
    subject: (n) => `Your track order ${n}: confirmation`,
    hello: "Hi,",
    thanks: "thank you for ordering a “Track on request”. The contract is concluded and this e-mail is its confirmation.",
    rows: (d) => [
      ["Order number", d.id],
      ["Track", d.nazev],
      ["Paid", "€45 including VAT"],
      ["Date", d.datum],
    ],
    next: "What happens next",
    steps: [
      "Within 7 days of your payment I will write to you whether the materials are enough.",
      "I will build the track and release it in a new version of the game within 30 days of receiving complete materials.",
      "Stripe sends the payment receipt separately. I will send a tax document by e-mail on request.",
    ],
    withdrawH: "Withdrawal from the contract",
    withdraw:
      "You can withdraw from the contract within 14 days of its conclusion by writing to info@onroadrc.cz. If I have already started building the track, you pay a proportional part of the price for what is done, and once the track is finished the right of withdrawal ends. Details and a model withdrawal text are in the attached terms of sale.",
    links: "Terms of sale: https://onroadrc.cz/terms.html · Order and process: https://onroadrc.cz/track-request.html",
    sellerH: "Seller",
    seller: "Bc. Jiří Leták, Janovice 709, 739 11 Janovice, Czech Republic, company ID 01985515, VAT ID CZ8503065659, info@onroadrc.cz",
    termsFile: "terms-of-sale.html",
    termsLink: "terms of sale",
    orderLink: "order and process",
    lang: "en",
  },
};

// { subject, text, html, attachments } pro "cs" nebo "en" (jiná hodnota znamená češtinu).
export function sestavitPotvrzeni({ lang, id, title, created }) {
  const t = T[lang === "en" ? "en" : "cs"];
  const nazev = nazevTrati(title) || (t.lang === "cs" ? "bez názvu" : "untitled");
  const d = { id, nazev, datum: datumPlatby(created, t.lang) };
  const rows = t.rows(d);
  const subject = t.subject(nazev);
  const text = [
    t.hello,
    "",
    t.thanks,
    "",
    ...rows.map(([k, v]) => `${k}: ${v}`),
    "",
    `${t.next}:`,
    ...t.steps.map((s) => `- ${s}`),
    "",
    `${t.withdrawH}:`,
    t.withdraw,
    "",
    t.links,
    "",
    `${t.sellerH}: ${t.seller}`,
  ].join("\n");
  const p = (s, extra = "") => `<p style="margin:0 0 14px;font-size:15px;line-height:1.5${extra}">${s}</p>`;
  const h = (s) => `<h2 style="margin:22px 0 8px;font-size:17px;color:#17753A">${esc(s)}</h2>`;
  const a = (href, s) => `<a href="${href}" style="color:#17753A">${esc(s)}</a>`;
  const html =
    `<!doctype html><html lang="${t.lang}"><body style="margin:0;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#222;background:#fff">` +
    `<div style="max-width:600px;margin:0 auto">` +
    p(esc(t.hello)) +
    p(esc(t.thanks)) +
    `<table style="border-collapse:collapse;margin:0 0 6px;font-size:15px">` +
    rows.map(([k, v]) => `<tr><td style="padding:4px 18px 4px 0;color:#555;vertical-align:top">${esc(k)}</td><td style="padding:4px 0"><strong>${esc(v)}</strong></td></tr>`).join("") +
    `</table>` +
    h(t.next) +
    `<ul style="margin:0 0 14px;padding-left:20px;font-size:15px;line-height:1.5">${t.steps.map((s) => `<li style="margin-bottom:6px">${esc(s)}</li>`).join("")}</ul>` +
    h(t.withdrawH) +
    p(esc(t.withdraw).replace("info@onroadrc.cz", a("mailto:info@onroadrc.cz", "info@onroadrc.cz"))) +
    p(`${a("https://onroadrc.cz/terms.html", t.termsLink)} · ${a("https://onroadrc.cz/track-request.html", t.orderLink)}`) +
    `<p style="margin:22px 0 0;padding-top:12px;border-top:1px solid #ddd;font-size:12px;line-height:1.5;color:#777"><strong>${esc(t.sellerH)}:</strong> ${esc(t.seller)}</p>` +
    `</div></body></html>`;
  const attachments = [{ filename: t.termsFile, content: Buffer.from(TERMS_HTML, "utf8").toString("base64") }];
  return { subject, text, html, attachments };
}
