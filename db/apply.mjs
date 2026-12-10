// Pustí db/stats.sql proti databázi: DATABASE_URL=postgresql://… node db/apply.mjs
// Neon HTTP /sql bere jen jeden příkaz, proto se soubor dělí na příkazy po řádcích "-- @split".
// Vypíše jen host (bez uživatele a hesla). Bez závislostí.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { sql, dbHost } from "../api/stats/_lib.js";

export function splitStatements(text) {
  return text
    .split(/^-- @split\s*$/m)
    .map((s) => s.trim())
    .filter((s) => s.replace(/^--.*$/gm, "").trim() !== "");
}

export async function applySchema(run = (q) => sql(q, [], { timeoutMs: 30000 })) {
  const file = fileURLToPath(new URL("./stats.sql", import.meta.url));
  const parts = splitStatements(await readFile(file, "utf8"));
  for (const q of parts) await run(q);
  return parts.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = dbHost();
  if (!host) {
    console.error("Chybí DATABASE_URL.");
    process.exit(2);
  }
  console.log(`Databáze: ${host}`);
  try {
    const n = await applySchema();
    console.log(`Hotovo, ${n} příkazů.`);
  } catch (e) {
    console.error(`Chyba databáze${e && e.code ? ` (kód ${e.code})` : ""}.`);
    process.exit(1);
  }
}
