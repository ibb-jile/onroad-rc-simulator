// Společné odesílání e-mailů přes Resend (HTTP API, bez knihovny). Používá ho přihlašovací kód (account/_otphook.js)
// i potvrzení objednávky trati (stripe-webhook.js). Soubor s podtržítkem Vercel nebere jako funkci. Node 22+.

export const RESEND_TIMEOUT_MS = 5000;
export const DEFAULT_FROM = "Onroad RC Simulator <noreply@onroadrc.cz>";

// Odešle jeden e-mail. `log(druh)` dostane jen druh chyby, nikdy adresu ani obsah.
// { ok: true } | { retry: true } (5xx, 429, 408, síť: zkusit znovu) | { drop: true } (jiné 4xx: opakování nepomůže)
export async function poslatResend({ idempotencyKey, to, mail, replyTo, attachments, log }) {
  const base = String(process.env.RESEND_API_URL || "https://api.resend.com").replace(/\/+$/, "");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), RESEND_TIMEOUT_MS);
  const zprava = { from: process.env.MAIL_FROM || DEFAULT_FROM, to: [to], subject: mail.subject, text: mail.text, html: mail.html };
  if (replyTo) zprava.reply_to = replyTo;
  if (attachments && attachments.length) zprava.attachments = attachments;
  let res;
  try {
    res = await fetch(`${base}/emails`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(zprava),
      signal: ctl.signal,
    });
  } catch (e) {
    log(e && e.name === "AbortError" ? "Resend, časový limit" : "Resend, chyba sítě");
    return { retry: true };
  } finally {
    clearTimeout(timer);
  }
  try {
    await res.arrayBuffer();
  } catch {}
  if (res.ok) return { ok: true };
  log(`Resend, stav ${res.status}`);
  return res.status >= 500 || res.status === 429 || res.status === 408 ? { retry: true } : { drop: true };
}
