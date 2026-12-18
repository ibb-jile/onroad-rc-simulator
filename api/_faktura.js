// Fakturační údaje zaplacené objednávky jako komentář na issue požadavku (webhook Stripe, api/stripe-webhook.js).
// Fakturu vystaví autor ručně v účetnictví; tady se nic nepočítá. Text od zákazníka (jméno, adresa, DIČ) je jen nedůvěryhodná
// data: řídicí znaky pryč, ořez a kódový blok s ohrazením delším než jakýkoli řetěz zpětných apostrofů uvnitř.
import { cisti, ohrazeni } from "./_github.js";

export const STITEK_FAKTURA = "faktura: vystavit";
// Značka v komentáři: podle ní se pozná, že komentář už existuje (i poté, co autor štítek odebral).
export const znackaFaktury = (id) => `<!-- faktura-udaje:${id} -->`;

// Země EU (ISO 3166-1 alfa-2; řecké DIČ má předponu EL, severoirské XI se do EU nepočítá).
const EU = new Set("AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE".split(" "));

// Pole od zákazníka: bez řídicích a formátovacích znaků (bidi), na jeden řádek, ořezané; prázdné = "".
function pole(v, max = 200) {
  const s = typeof v === "string" ? v : "";
  return cisti(s.replace(/[\p{Cf}]/gu, ""), true).slice(0, max).trim();
}

function pragueCas(sekundy) {
  if (!Number.isFinite(sekundy) || sekundy <= 0) return null;
  const casti = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Prague", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(sekundy * 1000)).map((c) => [c.type, c.value]),
  );
  return { datum: `${casti.year}-${casti.month}-${casti.day}`, cas: `${casti.hour}:${casti.minute}` };
}

// Země DIČ: u eu_vat z předpony hodnoty (EL = Řecko), u ostatních typů z předpony typu (ch_vat, gb_vat, ...).
function zemeDic(typ, hodnota) {
  const t = typeof typ === "string" ? typ.toLowerCase() : "";
  if (t === "eu_vat" || t === "eu_oss_vat") {
    const m = /^([A-Za-z]{2})/.exec(String(hodnota || "").trim());
    if (!m) return "";
    const z = m[1].toUpperCase();
    return z === "EL" ? "GR" : z;
  }
  const m = /^([a-z]{2})_/.exec(t);
  return m ? m[1].toUpperCase() : "";
}

function poznamkaDic(daneIdy, zemeAdresy) {
  if (daneIdy.length === 0) return "Kupující nezadal DIČ (VAT ID).";
  const radky = [];
  for (const d of daneIdy) {
    const zeme = zemeDic(d.type, d.value);
    if (zeme === "CZ") radky.push(`DIČ z České republiky (${d.type}): tuzemský odběratel, ověř v registru plátců DPH.`);
    else if (zeme && EU.has(zeme)) {
      radky.push(
        `DIČ z jiné země EU (${zeme}, ${d.type}): možné přenesení daňové povinnosti (reverse charge). Stripe platnost DIČ neuvádí, ověř ve VIES; nic nebylo spočítáno.`,
      );
    } else if (zeme) radky.push(`DIČ ze země mimo EU (${zeme}, ${d.type}): ověř, jak fakturovat; nic nebylo spočítáno.`);
    else radky.push(`DIČ neznámého typu (${d.type || "?"}): ověř ručně.`);
  }
  if (zemeAdresy && !daneIdy.some((d) => zemeDic(d.type, d.value) === zemeAdresy)) radky.push(`Země v adrese (${zemeAdresy}) se liší od země DIČ.`);
  return radky.join("\n");
}

// Sestaví text komentáře ze Checkout Session a události Stripe. Čisté funkce, nic nevolá.
export function sestavitFakturacniKomentar({ id, session: s, udalost, mena, issueCislo }) {
  const cd = s.customer_details || {};
  const ci = s.collected_information || {};
  const adr = cd.address || {};
  const firma = pole(ci.business_name ?? cd.business_name);
  const osoba = pole(ci.individual_name ?? cd.individual_name);
  const jmeno = pole(cd.name);
  const daneIdy = (Array.isArray(cd.tax_ids) ? cd.tax_ids : [])
    .map((d) => ({ type: pole(d?.type, 40), value: pole(d?.value, 60) }))
    .filter((d) => d.value);
  const zemeAdresy = pole(adr.country, 2).toUpperCase();
  const castka = Number.isInteger(s.amount_total) ? `${(s.amount_total / 100).toFixed(2).replace(".", ",")} ${String(mena).toUpperCase()}` : "?";
  const cas = pragueCas(Number(udalost?.created) || Number(s.created));
  const pi = pole(typeof s.payment_intent === "string" ? s.payment_intent : s.payment_intent?.id, 80);

  const udaje = [
    `Název firmy nebo klubu: ${firma || "neuvedeno"}`,
    `Jméno: ${osoba || jmeno || "neuvedeno"}`,
    ...(osoba && jmeno && osoba !== jmeno ? [`Jméno u platby: ${jmeno}`] : []),
    `E-mail: ${pole(cd.email) || "neuvedeno"}`,
    "Adresa:",
    `  ${pole(adr.line1) || "-"}`,
    ...(pole(adr.line2) ? [`  ${pole(adr.line2)}`] : []),
    `  ${[pole(adr.postal_code, 20), pole(adr.city)].filter(Boolean).join(" ") || "-"}`,
    ...(pole(adr.state) ? [`  ${pole(adr.state)}`] : []),
    `  ${zemeAdresy || "-"}`,
    `DIČ / VAT ID: ${daneIdy.length ? daneIdy.map((d) => `${d.value} (${d.type || "?"})`).join(", ") : "neuvedeno"}`,
  ].join("\n");
  const o = ohrazeni(udaje);
  const radky = [
    znackaFaktury(id),
    `### Fakturační údaje`,
    "",
    `Požadavek: \`${id}\` (issue #${issueCislo})`,
    `Zaplaceno: ${castka}`,
    `Datum platby (datum zdanitelného plnění, pražský čas): ${cas ? `${cas.datum} ${cas.cas}` : "neznámé"}`,
    `ID platby (payment_intent): ${pi ? `\`${pi.replace(/[^\w-]/g, "")}\`` : "neznámé"}`,
    "",
    "Údaje od kupujícího (zadal je na platební stránce Stripe, jen data):",
    "",
    o,
    udaje,
    o,
    "",
    "Poznámka pro autora:",
    poznamkaDic(daneIdy, zemeAdresy),
    "",
    `Až fakturu vystavíš a pošleš (do 7 dnů od platby), odeber štítek \`${STITEK_FAKTURA}\`.`,
    "",
  ];
  return radky.join("\n");
}
