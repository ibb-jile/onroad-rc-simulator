# Onroad RC Simulator

Free RC touring car simulator for Mac (Apple silicon): an electric 1/10 touring car on a carpet track.
Website: https://onroadrc.cz/ · Downloads: [Releases](../../releases)

Bezplatný simulátor RC cestovního auta 1/10 na koberci pro Mac s čipem Apple.

The page source is `src/page.html`; `python3 build.py` writes `index.html` for GitHub Pages.

## Track request form

The "Track on request" page `track-request.html` (`https://onroadrc.cz/track-request.html`) is a hand-written static page (no build step; styles and
the CZ/EN switch copied from `src/page.html`, language from `#cs`/`#en`, then `localStorage` key `lang`). It explains the paid service (one track
costs 45 EUR, paid by card through Stripe right when the form is sent), what to send, the steps and a FAQ, and holds the form. The home page only has a short section
`#drahy` with a button to it. The form posts a `multipart/form-data` request to the Vercel function `api/track-request.js`.
The function stores the photos on a branch of a private GitHub repository and opens an issue there. Configuration is
by environment variables on Vercel (values are not in this repository): `GITHUB_REQUESTS_TOKEN`, `REQUESTS_REPO`,
`REQUESTS_BRANCH`, `REQUESTS_LABEL` (optional). Limits: 1 to 8 JPEG photos, 1.5 MB each and 4 MB in total
(the browser downsizes the photos before sending).

Fields: `track` (required), `place`, `kind` (`hala` or `venkovni`), `name`, `email` (required), `size` (dimensions, required, up to 500 characters),
`direction` (driving direction and finish line, required, up to 500), `links` (optional, up to 1000, several lines), `note`, `photos`, and `agree`,
which must be `1` (the sender agrees to the price), otherwise the function answers 400 `agree`. A missing required field gives 400 `fields` with the
name in `field`. The issue body keeps the older lines (`Dráha:`, `Místo:`, `Typ:`, `Jméno:`, `E-mail:`, `Jazyk:`, `Poznámka:`, read by another script)
and adds `Cena:`, `Rozměry:`, `Směr a cíl:` and `Odkazy:`; all sender text stays inside the fenced block.

Public queue: `GET /api/track-request` (same function) returns `{ok, open, max: 6, full, paused, items: [{track, state}]}` and nothing else
(no body, number, link, author or date; the repository is private and holds names and e-mails). It lists the open issues with `REQUESTS_LABEL` (pull
requests excluded), `public, s-maxage=60, max-age=30` on success, `no-store` on errors (503 `config`, 502 `upstream`). The owner controls what is public with
labels on the issue: `fronta: čeká` (`waiting`), `fronta: podklady` (`materials`), `fronta: staví se` (`building`). Only an issue with one of these labels
shows its title (without the prefix "Dráha na přání: "), because titles are typed by strangers; an issue without a label is `new` with `track: null`.
Order: building, waiting, materials, new, oldest first. At most 6 open requests are taken (`MAX_OPEN`): `full` is `open >= 6`, and POST answers
409 `full` before storing any photo (the count is read fresh from GitHub; without `REQUESTS_LABEL` POST answers 503 `config`, because the limit could not be kept).
The page shows the queue, and hides the form when it is full or paused.

Payment (right when the form is sent): `POST /api/track-request` checks the configuration first (503 `config` if any variable below is missing, nothing is
stored), then fields, then the queue limit; then it stores the photos and opens the issue with the labels `REQUESTS_LABEL` and `nezaplaceno`, and then creates a
Stripe Checkout Session with `fetch` to `https://api.stripe.com/v1/checkout/sessions` (no library; one line item with the Stripe price `STRIPE_PRICE_ID`, 45 EUR including VAT, whose product gives the name, description and picture; `payment_intent_data[receipt_email]` so that only track customers get a Stripe receipt, not Ko-fi tippers;
`client_reference_id` and metadata `request_id` and `issue`, expiry 60 minutes, `Idempotency-Key` from the request id, fixed return addresses
`https://onroadrc.cz/track-request.html?platba=ok#cs|en` and `?platba=zrusena`). The answer is `{ok: true, url}`, and the page redirects only to `https://checkout.stripe.com/`.
If Stripe fails after the issue was opened, the answer is 502 `payment` and the issue stays `nezaplaceno`.
Coming back to the page proves nothing: only the webhook `api/stripe-webhook.js` (`https://onroadrc.cz/api/stripe-webhook`) marks a request as paid.
It verifies `Stripe-Signature` (HMAC-SHA256 over the raw body bytes, constant-time compare, 5 minutes tolerance, several `v1` values), handles only
`checkout.session.completed` and `checkout.session.async_payment_succeeded` with `payment_status` paid, 4500 and `eur` and valid metadata (other events and payments
on the same Stripe account, such as Ko-fi, get 200 and nothing happens), checks that the issue has `REQUESTS_LABEL` and the same request id in its body, adds `zaplaceno`
and removes `nezaplaceno`. A repeated event is harmless, a half-done one is finished, a GitHub error answers 5xx so that Stripe retries.

Confirmation email (webhook, after `zaplaceno` was added): the customer gets a confirmation of the contract with the terms of sale as an attachment (§ 1824 of the Czech
Civil Code), sent through Resend (`api/_resend.js`, shared with the sign-in codes; text and HTML built by `api/_potvrzeni.js`). Recipient: `customer_details.email`, else
`customer_email` of the Checkout Session (shape checked; without a valid address nothing is sent and the webhook answers 200). Language: metadata `lang` (`cs` or `en`, set by
`track-request`; anything else means `cs`). The track name is the issue title without the prefix `Dráha na přání: `, cut to 120 characters and escaped in the HTML part. Reply-To is
`info@onroadrc.cz`. Exactly once: after a successful send the webhook adds the label `potvrzeno`; an event whose issue already has it sends nothing, one with `zaplaceno` but no
`potvrzeno` (the last send failed) sends the email. If Resend fails the webhook answers 502 `mail` (Stripe retries, `zaplaceno` stays, `potvrzeno` is not added); Resend gets
`Idempotency-Key: track-confirm-<request id>`, so a retry after a failed label write does not send a second email. The log never contains the address or the name.
The attachment (`obchodni-podminky.html` / `terms-of-sale.html`) is the whole `terms.html`, packed in `api/_terms.js` because Vercel does not guarantee static files to
functions. After every change of `terms.html` run `node tools/generuj-terms.mjs`; a test fails when the module is out of date.
Variables: `RESEND_API_KEY` is now required also here (missing: 503 `config` before any label is changed), `MAIL_FROM` and `RESEND_API_URL` as for the sign-in emails.
Create the label `potvrzeno` in the requests repository before going live.

Billing details (every order gets an invoice, also from a private person; the author issues it by hand in his accounting software, myUcto). `zalozPlatbu` adds fixed parameters to the
Checkout Session (nothing from the form): `billing_address_collection=required`, `tax_id_collection[enabled]=true` (VAT ID optional), `customer_creation=always` (without it Stripe does not
allow tax ID collection in payment mode) and `name_collection[business][enabled]=true` + `name_collection[business][optional]=true` (company or club name, optional). The webhook
(`api/_faktura.js`) reads them from the Checkout Session of the event (`customer_details.name`, `address`, `email`, `tax_ids`; `collected_information.business_name` / `individual_name`, or
the same names in `customer_details`) and, after the payment labels, writes one issue comment "Fakturační údaje": request id, amount and currency, payment date in Prague time
(= date of the taxable supply; the time of the event), `payment_intent`, the buyer's data in a fenced code block (control and bidi characters removed, one line per field, cut to length, fence longer
than any backtick run inside, as in `telo()` of `track-request.js`) and a note for the author about the VAT ID (none; Czech; other EU country = possible reverse charge, verify in VIES; non-EU).
The webhook calculates nothing. It adds the label `faktura: vystavit` and then the comment. Exactly once: the comment starts with the marker `<!-- faktura-udaje:<request id> -->`; every event
looks for the marker among the comments (first 100) and does nothing if it is there, whatever the labels say. Without the marker it adds the label (if missing), then the comment, so a label without a
comment (the comment write failed) is completed by the next attempt, and a late retry from Stripe never brings the label back after the author removed it. The three steps (payment labels, billing comment, confirmation email) are independent: a failure of one does not skip the others,
the webhook then answers 502 at the end and Stripe retries, finished steps are skipped. The log never contains the name, address or VAT ID.
How the author works with it: filter issues by the label `faktura: vystavit`, issue and send the invoice (within 7 days of payment, as promised on the site, in the terms and in the confirmation email), then
remove the label by hand. Do not delete the comment: its marker is what keeps a late retry from Stripe from creating it again.
Labels to create: `faktura: vystavit`.
In the queue an unpaid request younger than 65 minutes holds a place (counts in `open`, is not in `items`); an older unpaid one counts nowhere.
Older requests without a payment label are free and count normally. Refunds are done by hand in the Stripe dashboard.

Setup (values are not in this repository): Vercel variables `STRIPE_SECRET_KEY` (a restricted key that can only write Checkout Sessions), `STRIPE_PRICE_ID` (test and live mode have different prices; the webhook checks 4500 cents EUR, `CENA_CENTY` in `api/_github.js`, so keep them equal) and `STRIPE_WEBHOOK_SECRET`
(the signing secret of the webhook endpoint), besides `GITHUB_REQUESTS_TOKEN`, `REQUESTS_REPO`, `REQUESTS_BRANCH` and `REQUESTS_LABEL` (now required). Stripe webhook endpoint
`https://onroadrc.cz/api/stripe-webhook` with the two events above. Labels in the requests repository: `nezaplaceno`, `zaplaceno`, `potvrzeno`, `faktura: vystavit`, `fronta: čeká`, `fronta: podklady`, `fronta: staví se`.
Tests: `node --test tests/*.test.mjs` (fake GitHub and Stripe, no real calls).

Flood limit: when `REQUESTS_LABEL` is set, the function refuses a request (HTTP 429, `busy`) if 10 or more issues
with that label were created in the last hour. Fill time is measured in the browser (`elapsed`, at least 3 s).

Closing the intake: set `POZASTAVENO = true` in `api/track-request.js` (the function then answers 503 `paused`; the page shows a server error). To close it
properly also hide the form in `track-request.html` and change the button text on the home page. Tests: `node --test tests/track-request.test.mjs`
(fake GitHub, no real calls).

## Bug reports from the game

`POST /api/bug-report` (`api/bug-report.js`, JSON up to 2 MB, no `Origin` header, Node 22+, no dependencies) receives a bug report the player wrote in the
game. It becomes an issue with the labels `chyba ze hry` and `bug` in the private requests repository; the screenshot (JPEG, up to 1 MB) is saved on the
branch `REQUESTS_BRANCH` as `chyby/<id>.jpg` (the shared writer `zapisSoubory` is in `api/_github.js`, the track form uses it too). The contract is the last
section of `docs/statistiky-rozhrani.md` in the game repository. Order of checks: method (405), `Origin` present (403), content type (415), configuration
(503), size (413), strict validation of the fields (400 `fields`), then one read of the issues with the label from the last hour: an issue with the same
`id` in its body gives 200 without creating anything, 20 or more created in the last hour give 429 `busy`; GitHub errors give 502 `upstream`. When only the
screenshot cannot be saved, the issue is still created with a note. The title is fixed and built only from sanitized `[A-Za-z0-9._-]` characters
(`Chyba ze hry (0.119, sokolik)`); everything the player wrote is in fenced blocks (the fence is longer than any backtick run inside), and the log is cut from
the start when the body would exceed 60 000 characters (GitHub allows 65 536). Only a status is written to the log, never content, e-mail or token.
Variables: `GITHUB_REQUESTS_TOKEN`, `REQUESTS_REPO`, `REQUESTS_BRANCH` (all three required; `REQUESTS_LABEL` is not used). The label `chyba ze hry` should exist
in the repository. Tests: `node --test tests/bug-report.test.mjs` (fake GitHub, no real calls). The Vercel Hobby plan allows 12 functions; with this one
there are 11 (`api/**/*.js` without a leading underscore).

## Thank-you list

`thanks.json` holds the names shown in the game menu (game versions newer than 0.108, both the website and the Microsoft Store
build): `{"v": 1, "names": ["Name", "Nickname"]}`. The game downloads it once after each start, with no data about the player.

- Add a name only with that person's consent. This repository is public, so the name also stays in its history.
- A name has at most 40 characters and the list at most 300 names; the game skips longer names and ignores the rest.
- To remove a name, delete it and publish the website. An empty list (`"names": []`) hides the bar in the menu.
- Run `python3 -m json.tool thanks.json` after editing: with invalid JSON the game keeps the last downloaded list, so a removed
  name would stay visible. Do not move the file or redirect its address, the game does not follow redirects.

## Tracks and leaderboards on the home page

The section `#trate` has one card per publicly released track (`.lap`, `data-track` = the track key in the game, `data-img` = the
picture name) and a panel (`#zebricek`) with the selected track and its leaderboard. Pictures are drone-style views from the game:
`img/dron-<name>.jpg` (1280 × 720) and `img/dron-<name>-s.jpg` (640 × 360). A new track needs a card and both pictures.

The script at the end of `src/page.html` reads the public `/api/stats/tracks` (only to get `geo`) and `/api/stats/leaderboard`.
Two constants there follow the game: `PHYS_VER` (the physics version, change it together with the game) and `OLD_GEO` (geometry
ids of retired track versions to hide).

## Drive statistics API

Optional drive statistics sent by the game (the build downloaded from this site since version 0.97, the Microsoft Store
build since version 0.98, only after the player agrees; no name, a random installation number). Each drive carries
`source`: `web` or `store`. The interface is defined by the game repository
(`docs/statistiky-rozhrani.md`). Functions (Node, no dependencies, no `package.json`):

| Route | Method | Purpose |
|---|---|---|
| `/api/stats/drive` | POST | Batch of up to 20 drive summaries (JSON, at most 64 kB). |
| `/api/stats/delete` | POST | Deletes the drives and the installation record (installation number plus secret key). |
| `/api/stats/overview?days=30` | GET | Totals for the workshop tool, `Authorization: Bearer <STATS_ADMIN_TOKEN>`. Never returns installation numbers. Besides the totals it has lists by version, system, language, track, control, physics, class and source (`by_source`: `web`, `store`). |
| `/api/stats/tracks?phys=&phys_ver=&class=` | GET | Public per-track summary for the game (players, players in the last 7 days, laps, km; for the given physics, version and class the number of players and 19 quantiles of players' best laps, only from 5 players and never for `open`). All three parameters are required, unknown ones give 400. Cached 5 minutes (`s-maxage=300, max-age=60`) on 200 only. No installation numbers, no token. |
| `/api/stats/summary` | GET | Public totals for the home page: `{ok, totals: {players, hours, km, laps}}`, no parameters (any gives 400), no breakdown. Hours, km and laps since the start (drives of the last 12 months plus `stats_monthly`), players = installations with at least one stored drive, so within the last 12 months. `totals` is `null` below 5 players. Cached 1 hour on 200 only. A plain read-only query in the function, no database function. |
| `/api/stats/leaderboard?track=&geo=&phys=&phys_ver=&class=` | GET | Public leaderboard of accounts' best laps (phase 3): up to 50 rows `{rank, nick, ms, day}` plus `players`. All five parameters are required, unknown or repeated ones give 400 `fields`; `class` is `21.5T` or `17.5T` only. Only accounts with a nickname that are not hidden. Cached 60 s (`s-maxage=60, max-age=30`) on 200 only. Never returns account or installation numbers. |
| `/api/stats/cleanup` | GET | Daily cleanup from Vercel Cron, `Authorization: Bearer <CRON_SECRET>`; always refused when the secret is not set. |

Shared code is in `api/stats/_lib.js` (files starting with an underscore are not deployed as functions). Responses carry
`cache-control: no-store`. The `Origin` header is not checked and no CORS headers are sent (the game sends none). IP
addresses, installation numbers and request bodies are never logged or stored; on a database error only a generic message
and the Postgres error code are logged.

### Environment variables (Vercel)

- `DATABASE_URL`: Neon connection string (set by the Neon integration). Queries go through Neon's HTTP endpoint
  (`POST https://api.<region host>/sql`, the first label of the database host replaced by `api` as in Neon's serverless
  driver, with the `Neon-Connection-String` header) using plain `fetch`, 5 s timeout. A missing variable
  gives HTTP 503 `config`, an unreachable database 502 `upstream`.
- `STATS_ADMIN_TOKEN`: token for `/api/stats/overview`.
- `CRON_SECRET`: Vercel Cron sends it as `Authorization: Bearer <CRON_SECRET>`.

`vercel.json` pins the functions to `fra1` (Frankfurt, same as the Neon database) and schedules `/api/stats/cleanup` daily
(Hobby plan: once per day, run at any time within the given hour).

### Schema

`db/stats.sql` is idempotent (tables `stats_installs`, `stats_drives`, `stats_monthly`, `stats_counters` and the plpgsql
functions `stats_add`, `stats_delete`, `stats_overview`, `stats_cleanup`; every operation is one atomic query returning JSON).
Apply it (also after every change of the file) with:

    DATABASE_URL='postgresql://…' node db/apply.mjs

The HTTP endpoint takes one statement per request, so the script splits the file at lines `-- @split`. It prints only the
host, never the user or password. Limits (in the database): 30 batches per hour and 400 drives per day per installation,
300 new installations per hour and 50 000 drives per day in total (HTTP 429 `busy`). Duplicate drive ids are skipped, so
re-sending a batch never changes the totals. The day of a drive is the server's day in Europe/Prague minus `age_s`.

### Account API

Optional player account (phase 2), defined in the same interface document (section "Účet"). Deployed on 2026-12-12 together
with the privacy policy that describes it; released game versions do not call it yet (the game keeps it behind a switch
that is off). Email codes are verified
by Neon Auth; our functions only use it to check the email, close its session at once and then issue their own token
(only its SHA-256 is stored; valid 12 months from last use). The email is never stored in our tables, only in the
`neon_auth` schema of the same database. All routes answer `cache-control: no-store`; bodies are JSON with `"v": 1`, at most
4 kB, unknown fields give 400 `fields`.

| Route | Method | Purpose |
|---|---|---|
| `/api/account/login/start` | POST | `{v, email, lang}`: sends a one-time code (the email comes in the language `cs`/`en` given here, via the `otp-hook` webhook; same answer whether the account exists or not). Limits: 5 per hour per email (only a hash is counted) and 200 per hour in total (429 `busy`). |
| `/api/account/login/verify` | POST | `{v, email, code, install?, key_hash?, adopt?}`: verifies the code, creates or finds the account, returns `{token, account}`. `adopt: true` marks the installation's earlier drives with the account (403 `key` for a wrong key; an installation the server has not seen yet is fine, there is just nothing to adopt). 403 `code` / `attempts` for a wrong or exhausted code. |
| `/api/account/otp-hook` | POST | Webhook of Neon Auth (event `send.otp`), not for the game: Neon creates the code and posts it here, the function emails it through Resend (see below). No player token, protected only by the signature. |
| `/api/account/me` | GET | Account of the `Authorization: Bearer <token>` token (also extends its validity). |
| `/api/account/profile` | POST | `{v, nick}`: nickname (3-16 characters, unique ignoring case and diacritics, word filter; `null` removes it). 400 `nick_invalid`, 409 `nick_taken`. |
| `/api/account/logout` | POST | `{v}`: this token stops working. |
| `/api/account/delete` | POST | `{v}`: deletes the account, its tokens, every drive marked with it and the Neon Auth user. |
| `/api/account/export` | GET | Copy of the data: account, email (from `neon_auth`, `null` when that schema does not exist), drives and `best` (the account's best laps). |
| `/api/account/rank?track=&geo=&phys=&phys_ver=&class=` | GET | The account's own best time and rank among visible accounts: `{ms, day, rank, players, listed}` (`ms`, `day`, `rank` are `null` without a time). Same parameters and checks as the leaderboard, `no-store`, 401 `auth`. |
| `/api/account/report` | POST | Not deployed yet. `{v, nick}` with a token: reports another player's nickname. The answer is `{ok: true}` for an existing, unknown, own or already reported one; at most 10 a day per account (429 `busy`). The first pending report of an account opens a GitHub issue (only the nickname in it); a GitHub failure does not fail the report. |
| `/api/account/admin/list` | GET | Not deployed yet. `Authorization: Bearer <STATS_ADMIN_TOKEN>`: pending reports and all nicknames, never emails or account numbers. |
| `/api/account/admin/action` | POST | Not deployed yet. Same token; `{v, action, nick, new_nick?}` with `hide`, `unhide`, `rename` or `dismiss`; closes the account's pending reports. 404 `not_found`, 409 `nick_taken`, 400 `nick_invalid` / `fields`. |

`POST /api/stats/drive` accepts an optional `Authorization: Bearer <token>`: accepted drives are then marked with the
account; an invalid token gives 401 `auth` and nothing is stored. Without the header nothing changes.

All `/api/account/*` routes are served by one function, `api/account.js`, which dispatches to the handlers in
`api/account/_*.js` (`vercel.json` rewrites `/api/account/<path>` to it; the Hobby plan allows at most 12 functions per
deployment). Shared code is in `api/account/_lib.js` (email and nickname rules, token helpers, the plain-`fetch` Neon Auth client with an 8 s
timeout). Extra environment variables on Vercel:

- `NEON_AUTH_BASE_URL`: base URL of the Neon Auth branch (missing: 503 `config` on the login routes).
- `ACCOUNT_ORIGIN`: value of the `Origin` header sent to Neon Auth (default `https://onroadrc.cz`; it must be among the trusted
  origins of Neon Auth).
- `GITHUB_REQUESTS_TOKEN`, `REQUESTS_REPO` (the same as for track requests) for the nickname report issue (label
  `nahlášená přezdívka`), and `STATS_ADMIN_TOKEN` for the two admin routes.

- `RESEND_API_KEY`: Resend API key for the sign-in emails and the track order confirmation (missing: `otp-hook` and `stripe-webhook` answer 503 `config`).
- `MAIL_FROM`: sender of the emails, default `Onroad RC Simulator <noreply@onroadrc.cz>` (the domain must be verified in Resend).
- `RESEND_API_URL`: base URL of the Resend API, default `https://api.resend.com` (only changed in tests).

#### Sign-in code email (webhook `send.otp`)

Neon Auth only creates the code; the email is sent by us. In the Neon Auth settings add a webhook for the event `send.otp`
with the URL `https://onroadrc.cz/api/account/otp-hook` (the earlier Neon sender is then not used). The handler
(`api/account/_otphook.js`):

- reads the raw request body (the router passes the original bytes on; the body is limited to 16 kB, more gives 413) and verifies
  the detached JWS in `Neon-Better-Auth-Signature` over exactly these bytes (Ed25519, key chosen by
  `Neon-Better-Auth-Signature-Kid` from `${NEON_AUTH_BASE_URL}/.well-known/jwks.json`, cached in memory, refreshed for an unknown
  key at most once a minute; signed text is `timestamp "." base64url(body)`). A missing or invalid signature, or a timestamp older
  than 5 minutes (or more than a minute in the future), gives 401. Only the `Neon-Better-Auth-*` headers are read;
- ignores (200) every event other than `send.otp` and every `otp_type` other than `sign-in`;
- takes the language from `login/start` (stored for 15 minutes in `account_login_lang` under the SHA-256 of the lowercase
  email, the same hash as the login limit; no email in the clear). No record means English;
- remembers the event id in `account_otp_events`, so a repeated delivery of the same event sends nothing (200);
- sends the email by `POST {RESEND_API_URL}/emails` (5 s timeout, `Idempotency-Key` = event id). Resend 5xx, 429, 408 or a network
  error give 502 and release the event id (Neon retries up to 3 times within 15 s); any other 4xx is logged and answered 200
  because repeating cannot help. The log never contains an email or a code, only the kind of failure.

If the webhook fails for good (no `RESEND_API_KEY`, Resend down, wrong domain), Neon Auth still answers the game with success
and the player gets no email, so watch the function log for `account: otp-hook` lines. The daily cleanup removes the language
records and event ids.

The nickname rules page is `rules.html`. Reports are in the table `nick_reports` (removed with either account).

Schema (in `db/stats.sql`): `accounts`, `account_tokens`, `account_best` (best lap per account, track, `geo`, physics, physics
version and class; filled by `stats_add` with a token and by sign-in with `adopt`, only from `laps_ms`, never for class `open`;
it outlives the 12-month drive cleanup and `stats/delete` and is removed with the account), the column `stats_drives.account`, the small tables `account_login_lang` and `account_otp_events` (sign-in email language, webhook event ids), and the functions `account_*` and
`stats_add` with a token argument (the old three-argument form remains as a wrapper). Deleting the Neon Auth user is done
with `delete from neon_auth."user"`, skipped when that table does not exist (so the tests and `tests/serve.mjs` work without
it). The database role must be allowed to delete from `neon_auth."user"`. The daily cleanup also removes expired tokens, old
login-limit counters and accounts unused for 24 months (with their drives, best laps and Neon Auth user).

### Retention and cleanup

Drives are kept 12 months. The daily cleanup adds older drives to `stats_monthly` (month, version, OS, track, geometry,
physics, control, class; no installation number) and deletes them, then deletes installations without drives whose
last activity is older than 12 months. Running it again changes nothing.

### Tests

    node --test                                   # validation and handlers without a database (database tests are skipped)
    STATS_TEST_DOCKER=1 node --test               # plus database tests on a throwaway local container
    STATS_TEST_DATABASE_URL='postgresql://…' node --test   # plus database tests on a Neon test branch

The account tests (`tests/account.test.mjs`) run against a local stand-in for Neon Auth (`tests/fake-neon-auth.mjs`, an HTTP
server on 127.0.0.1 that remembers the issued codes and attempts, checks the `Origin` header and records `sign-out` calls);
nothing talks to a real Neon Auth, Vercel or onroadrc.cz. In Docker mode the test creates a small `neon_auth."user"` table in the
throwaway container; against a Neon test branch it never creates or changes the `neon_auth` schema.

`STATS_TEST_DOCKER=1` starts `postgres:18-alpine` (must already be pulled; no volumes, removed afterwards) and a small
server in `tests/sql-shim.mjs` that speaks the Neon `/sql` shape and runs the queries through `docker exec psql`.
`STATS_TEST_DATABASE_URL` must be a separate test branch: the test refuses to run when it equals `DATABASE_URL` (or has the
same host) and it deletes all statistics data in that database. `node tests/serve.mjs <port>` serves the five statistics routes on
`127.0.0.1` with either database mode, for trying the game against the API (`RCSIM_STATS_URL=http://127.0.0.1:<port>/api/stats`;
token for the overview defaults to `test-admin`, for cleanup to `test-cron`). It also serves the `/api/account/*` routes; with
`STATS_TEST_FAKE_NEON_AUTH=1` it starts the Neon Auth stand-in with the fixed code `123456` for any email and points
`NEON_AUTH_BASE_URL` at it (without it, `NEON_AUTH_BASE_URL` from the environment is used, or the account routes answer 503
`config`). This shortcut exists only in `tests/`, never under `api/`.
