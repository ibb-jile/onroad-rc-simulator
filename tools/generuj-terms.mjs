// Vygeneruje api/_terms.js z terms.html: obchodní podmínky jako řetězec, který se posílá zákazníkovi jako příloha
// potvrzení objednávky. Vercel statické soubory funkcím nezaručuje, proto jsou podmínky zabalené v modulu.
// Po každé změně terms.html spusť: node tools/generuj-terms.mjs (test tests/stripe-webhook.test.mjs hlídá, že je modul aktuální).
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const koren = new URL("../", import.meta.url);
export function obsahModulu() {
  const html = readFileSync(fileURLToPath(new URL("terms.html", koren)), "utf8");
  return (
    "// Generováno skriptem tools/generuj-terms.mjs z terms.html, ručně neupravovat.\n" +
    `export const TERMS_HTML = ${JSON.stringify(html)};\n`
  );
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(fileURLToPath(new URL("api/_terms.js", koren)), obsahModulu());
  console.log("api/_terms.js zapsán");
}
