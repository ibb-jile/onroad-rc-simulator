// Místní náhrada Neon Auth pro testy (a pro tests/serve.mjs): malý HTTP server s tvary odpovědí zjištěnými na skutečné
// službě. Pamatuje si vydané kódy a pokusy, kontroluje hlavičku Origin a zaznamenává volání sign-out.
// Jen pro testy, nic z toho nejde do produkce.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";

// Číslo uživatele podle e-mailu (stabilní, ve tvaru uuid).
export function fakeUserId(email) {
  const h = createHash("sha256").update("fake-neon:" + email.toLowerCase()).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// opts.fixedCode: pevný kód platný pro libovolný e-mail (i bez odeslání), jinak náhodný kód na každé odeslání.
// opts.origin: očekávaná hlavička Origin (výchozí https://onroadrc.cz).
// opts.jwks: objekt, který se vrací na GET /.well-known/jwks.json (pro zkoušku webhooku send.otp); state.jwksHits počítá volání.
export async function startFakeNeon(opts = {}) {
  const origin = opts.origin || "https://onroadrc.cz";
  const state = {
    codes: new Map(), // e-mail -> { code, attempts, expired }
    sends: [], // e-maily, na které se kód odeslal
    verifies: [], // { email, ok }
    signOuts: [], // hodnoty cookie z volání sign-out
    sessions: new Set(), // otevřené relace (hodnota cookie)
    origins: [], // hlavičky Origin ze všech volání
    jwksHits: 0,
    mode: null, // null | "down" (všechna volání končí 500)
    userId: fakeUserId,
  };
  const server = createServer(async (req, res) => {
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(obj));
    };
    let raw = "";
    for await (const c of req) raw += c;
    state.origins.push(req.headers.origin || "");
    if (state.mode === "down") return send(500, { code: "INTERNAL_SERVER_ERROR" });
    if (req.method === "GET" && req.url === "/.well-known/jwks.json" && opts.jwks) {
      state.jwksHits++;
      return send(200, opts.jwks);
    }
    if (req.method !== "POST") return send(404, { code: "NOT_FOUND" });
    if (req.headers.origin !== origin) return send(403, { code: "INVALID_ORIGIN" });
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return send(400, { code: "INVALID_JSON" });
    }
    const email = typeof body.email === "string" ? body.email.toLowerCase() : "";
    if (req.url === "/email-otp/send-verification-otp") {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || body.type !== "sign-in") return send(400, { code: "INVALID_EMAIL" });
      state.sends.push(email);
      state.codes.set(email, {
        code: opts.fixedCode || String(100000 + (randomBytes(4).readUInt32BE(0) % 900000)),
        attempts: 0,
        expired: false,
      });
      return send(200, { success: true });
    }
    if (req.url === "/sign-in/email-otp") {
      const entry = state.codes.get(email) || (opts.fixedCode ? { code: opts.fixedCode, attempts: 0, expired: false } : null);
      if (!entry) return send(400, { code: "INVALID_OTP" });
      if (entry.attempts >= 3) {
        state.codes.delete(email);
        return send(403, { code: "TOO_MANY_ATTEMPTS" });
      }
      if (entry.expired) return send(400, { code: "OTP_EXPIRED" });
      if (body.otp !== entry.code) {
        entry.attempts++;
        state.verifies.push({ email, ok: false });
        return send(400, { code: "INVALID_OTP" });
      }
      state.codes.delete(email);
      state.verifies.push({ email, ok: true });
      const session = randomBytes(24).toString("base64url") + "." + randomBytes(16).toString("base64url");
      state.sessions.add(session);
      return send(
        200,
        { token: randomBytes(16).toString("hex"), user: { id: fakeUserId(email), email, name: "", emailVerified: true } },
        { "set-cookie": [`__Secure-neon-auth.session_token=${session}; Path=/; HttpOnly; Secure; SameSite=Lax`] },
      );
    }
    if (req.url === "/sign-out") {
      const m = /(?:^|;\s*)__Secure-neon-auth\.session_token=([^;]*)/.exec(req.headers.cookie || "");
      state.signOuts.push(m ? m[1] : null);
      if (!m || !state.sessions.has(m[1])) return send(200, { success: false });
      state.sessions.delete(m[1]);
      return send(200, { success: true });
    }
    send(404, { code: "NOT_FOUND" });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  state.url = `http://127.0.0.1:${server.address().port}`;
  state.close = () => new Promise((ok) => server.close(ok));
  return state;
}
