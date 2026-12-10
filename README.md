# Onroad RC Simulator

Free RC touring car simulator for Mac (Apple silicon): an electric 1/10 touring car on a carpet track.
Website: https://onroadrc.cz/ · Downloads: [Releases](../../releases)

Bezplatný simulátor RC cestovního auta 1/10 na koberci pro Mac s čipem Apple.

The page source is `src/page.html`; `python3 build.py` writes `index.html` for GitHub Pages.

## Track request form

The "More tracks on request" form posts a `multipart/form-data` request to the Vercel function `api/track-request.js`.
The function stores the photos on a branch of a private GitHub repository and opens an issue there. Configuration is
by environment variables on Vercel (values are not in this repository): `GITHUB_REQUESTS_TOKEN`, `REQUESTS_REPO`,
`REQUESTS_BRANCH`, `REQUESTS_LABEL` (optional). Limits: 1 to 8 JPEG photos, 1.5 MB each and 4 MB in total
(the browser downsizes the photos before sending).

Flood limit: when `REQUESTS_LABEL` is set, the function refuses a request (HTTP 429, `busy`) if 10 or more issues
with that label were created in the last hour. Fill time is measured in the browser (`elapsed`, at least 3 s).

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

### Retention and cleanup

Drives are kept 12 months. The daily cleanup adds older drives to `stats_monthly` (month, version, OS, track, geometry,
physics, control, class; no installation number) and deletes them, then deletes installations without drives whose
last activity is older than 12 months. Running it again changes nothing.

### Tests

    node --test                                   # validation and handlers without a database (database tests are skipped)
    STATS_TEST_DOCKER=1 node --test               # plus database tests on a throwaway local container
    STATS_TEST_DATABASE_URL='postgresql://…' node --test   # plus database tests on a Neon test branch

`STATS_TEST_DOCKER=1` starts `postgres:18-alpine` (must already be pulled; no volumes, removed afterwards) and a small
server in `tests/sql-shim.mjs` that speaks the Neon `/sql` shape and runs the queries through `docker exec psql`.
`STATS_TEST_DATABASE_URL` must be a separate test branch: the test refuses to run when it equals `DATABASE_URL` (or has the
same host) and it deletes all statistics data in that database. `node tests/serve.mjs <port>` serves the five routes on
`127.0.0.1` with either database mode, for trying the game against the API (`RCSIM_STATS_URL=http://127.0.0.1:<port>/api/stats`;
token for the overview defaults to `test-admin`, for cleanup to `test-cron`).
