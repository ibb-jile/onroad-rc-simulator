// Příprava databáze pro testy a pro tests/serve.mjs, dva režimy:
//  - STATS_TEST_DATABASE_URL: skutečná testovací větev Neonu (nesmí být shodná s DATABASE_URL v prostředí);
//  - STATS_TEST_DOCKER=1: jednorázový kontejner postgres:18-alpine + shim /sql (tests/sql-shim.mjs).
// Bez obou vrací null. Testovací databázi testy přepisují a mažou, proto nikdy produkční.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { applySchema } from "../db/apply.mjs";
import { dbHost, setEndpointForTests } from "../api/stats/_lib.js";
import { startShim } from "./sql-shim.mjs";

export function dbMode() {
  if (process.env.STATS_TEST_DATABASE_URL) return "neon";
  if (process.env.STATS_TEST_DOCKER === "1") return "docker";
  return null;
}

export async function setupDb() {
  const mode = dbMode();
  if (!mode) return null;
  if (mode === "neon") {
    const t = process.env.STATS_TEST_DATABASE_URL;
    const prod = process.env.DATABASE_URL;
    if (prod && (t === prod || (dbHost(t) !== "" && dbHost(t) === dbHost(prod)))) {
      throw new Error("STATS_TEST_DATABASE_URL se shoduje s DATABASE_URL (nebo má stejný host), odmítám běžet.");
    }
    process.env.DATABASE_URL = t;
    await applySchema();
    return { mode, teardown: async () => {} };
  }
  const name = `rcsim-stats-test-${randomBytes(4).toString("hex")}`;
  execFileSync("docker", [
    "run", "--rm", "-d", "--pull=never", "--name", name, "-e", "POSTGRES_PASSWORD=test",
    "--tmpfs", "/var/lib/postgresql", "postgres:18-alpine", "-c", "fsync=off",
  ], { stdio: "ignore" });
  let shim = null;
  const teardown = async () => {
    if (shim) await shim.close();
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    } catch {}
  };
  try {
    // přes TCP: při inicializaci běží dočasný server jen na unixovém soketu a pak se restartuje
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      try {
        execFileSync("docker", ["exec", name, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres", "-Atc", "select 1"], { stdio: "ignore" });
        ready = true;
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!ready) throw new Error("kontejner Postgresu nenaběhl");
    shim = await startShim(name);
    process.env.DATABASE_URL = "postgresql://test:test@stats-test.invalid/test";
    setEndpointForTests(() => `http://127.0.0.1:${shim.port}/sql`);
    await applySchema();
  } catch (e) {
    await teardown();
    throw e;
  }
  return { mode, teardown };
}
