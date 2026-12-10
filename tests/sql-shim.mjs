// Zkušební náhrada Neon HTTP /sql nad místním Postgresem v Dockeru: server na 127.0.0.1 mluví tvarem /sql
// (POST /sql, hlavička Neon-Connection-String, tělo {query, params}) a dotazy pouští přes `docker exec -i <kontejner> psql`
// s \bind. Řádky vrací jako JSON, chybu jako stav 400 s {message, code}. Jen pro testy, nic z toho nejde do produkce.
import { createServer } from "node:http";
import { spawn } from "node:child_process";

// Parametr do \bind: v jednoduchých uvozovkách, ' → '' , \ → \\, řídicí znaky jako escape.
export function bindArg(v) {
  if (v === null || v === undefined) throw new Error("shim: NULL parametr \\bind neumí");
  const s = String(v);
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === "'") out += "''";
    else if (ch === "\\") out += "\\\\";
    else if (c === 0) throw new Error("shim: znak NUL");
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += "\\x" + c.toString(16).padStart(2, "0");
    else out += ch;
  }
  return `'${out}'`;
}

function psql(container, script) {
  return new Promise((resolve) => {
    const p = spawn("docker", ["exec", "-i", container, "psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-U", "postgres", "-d", "postgres"]);
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
    p.stdin.end(script);
  });
}

export async function startShim(container) {
  const server = createServer(async (req, res) => {
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    try {
      if (req.method !== "POST" || req.url !== "/sql") return send(404, { message: "not found" });
      if (!req.headers["neon-connection-string"]) return send(400, { message: "chybí Neon-Connection-String", code: "SHIM" });
      let raw = "";
      for await (const c of req) raw += c;
      const { query, params } = JSON.parse(raw);
      if (typeof query !== "string" || !Array.isArray(params)) return send(400, { message: "vadné tělo", code: "SHIM" });
      const isSelect = /^\s*(select|with)\b/i.test(query) && !/\b(insert|update|delete)\b[\s\S]*\breturning\b/i.test(query);
      const q = query.trim().replace(/;+\s*$/, "");
      const wrapped = isSelect ? `select coalesce(json_agg(t), '[]'::json) from (${q}) t` : q;
      const bind = params.length ? ` \\bind ${params.map(bindArg).join(" ")} \\g` : "\n\\g";
      const r = await psql(container, wrapped + bind + "\n");
      if (r.code !== 0) {
        const m = /ERROR:\s+(\w{5}):\s*(.*)/.exec(r.err);
        return send(400, { message: m ? m[2] : "chyba psql", code: m ? m[1] : "XX000" });
      }
      const rows = isSelect ? JSON.parse(r.out.trim()) : [];
      send(200, { command: "SELECT", fields: [], rowCount: rows.length, rows });
    } catch (e) {
      send(400, { message: String(e && e.message), code: "SHIM" });
    }
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { port: server.address().port, close: () => new Promise((ok) => server.close(ok)) };
}
