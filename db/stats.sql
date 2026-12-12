-- Statistiky jízd Onroad RC Simulatoru: schéma a funkce (idempotentní, jde pustit opakovaně).
-- Každý příkaz je oddělený řádkem "-- @split" (HTTP /sql bere vždy jen jeden příkaz), viz db/apply.mjs.
-- Rozhraní: docs/statistiky-rozhrani.md ve repozitáři hry.

create table if not exists stats_installs (
  id uuid primary key,
  key_hash text not null,
  first_day date not null,
  last_day date not null,
  win_start timestamptz not null default now(),
  win_count integer not null default 0
);
-- @split
create table if not exists stats_drives (
  install uuid not null references stats_installs (id) on delete cascade,
  id uuid not null,
  day date not null,
  received date not null,
  version text not null,
  os text not null,
  lang text not null,
  source text not null,
  track text not null,
  geo bigint not null,
  phys text not null,
  phys_ver text not null,
  control text not null,
  dur_s integer not null,
  dist_m integer not null,
  opponents smallint not null,
  race boolean not null,
  flips integer not null,
  marshals integer not null,
  motor numeric(4, 1) not null,
  fdr numeric(4, 2) not null,
  grip_f integer not null,
  grip_r integer not null,
  laps_ms integer[] not null,
  ap_laps_ms integer[] not null,
  laps_cut integer not null,
  class text generated always as (
    case
      when grip_f = 100 and grip_r = 100 and motor = 21.5 and fdr >= 5.0 then '21.5T'
      when grip_f = 100 and grip_r = 100 and motor = 17.5 and fdr >= 4.5 then '17.5T'
      else 'open'
    end
  ) stored,
  primary key (install, id)
);
-- @split
create index if not exists stats_drives_day_idx on stats_drives (day);
-- @split
create index if not exists stats_drives_install_idx on stats_drives (install, received);
-- @split
create table if not exists stats_monthly (
  month date not null,
  version text not null,
  os text not null,
  track text not null,
  geo bigint not null,
  phys text not null,
  control text not null,
  class text not null,
  drives bigint not null default 0,
  laps bigint not null default 0,
  dist_m bigint not null default 0,
  dur_s bigint not null default 0,
  player_days bigint not null default 0,
  primary key (month, version, os, track, geo, phys, control, class)
);
-- @split
-- Počítadla limitů celkem (bez čísel instalací): 'inst' po hodinách, 'drive' po dnech.
create table if not exists stats_counters (
  kind text not null,
  bucket timestamptz not null,
  n integer not null default 0,
  primary key (kind, bucket)
);
-- @split
-- Zvýší počítadlo o p_add, jen když by nepřekročilo strop. Vrací, jestli se to povedlo.
create or replace function stats_bump(p_kind text, p_bucket timestamptz, p_add integer, p_cap integer)
returns boolean language plpgsql as $$
declare
  v integer;
begin
  insert into stats_counters as c (kind, bucket, n) values (p_kind, p_bucket, p_add)
  on conflict (kind, bucket) do update set n = c.n + p_add where c.n + p_add <= p_cap
  returning c.n into v;
  return found;
end $$;
-- @split
-- ---------- Účet (fáze 2, viz docs/statistiky-rozhrani.md ve repozitáři hry) ----------
-- E-mail se do našich tabulek neukládá, je jen v Neon Auth (schéma neon_auth). Token zná server jen jako otisk SHA-256.
create table if not exists accounts (
  id uuid primary key default gen_random_uuid(),
  auth_user uuid not null unique,
  nick text,
  nick_lower text unique,
  created date not null default (now() at time zone 'Europe/Prague')::date,
  last_seen date not null default (now() at time zone 'Europe/Prague')::date,
  hidden boolean not null default false
);
-- @split
create table if not exists account_tokens (
  hash text primary key,
  account uuid not null references accounts (id) on delete cascade,
  created date not null default (now() at time zone 'Europe/Prague')::date,
  last_used date not null default (now() at time zone 'Europe/Prague')::date,
  expires timestamptz not null default now() + interval '12 months'
);
-- @split
create index if not exists account_tokens_account_idx on account_tokens (account);
-- @split
alter table stats_drives add column if not exists account uuid references accounts (id) on delete cascade;
-- @split
create index if not exists stats_drives_account_idx on stats_drives (account) where account is not null;
-- @split
-- Ověří token (jeho otisk): platný vrátí číslo účtu, posune platnost na 12 měsíců a zapíše poslední použití, jinak null.
create or replace function account_auth_id(p_hash text)
returns uuid language plpgsql as $$
declare
  v_today date := (now() at time zone 'Europe/Prague')::date;
  v_acc uuid;
begin
  update account_tokens set last_used = v_today, expires = now() + interval '12 months'
   where hash = p_hash and expires > now()
  returning account into v_acc;
  if not found then
    return null;
  end if;
  update accounts set last_seen = v_today where id = v_acc;
  return v_acc;
end $$;
-- @split
-- Limity odeslání kódu: 5 za hodinu na e-mail (jen jeho otisk) a 200 za hodinu celkem. Nejdřív e-mail, ať jedna adresa
-- nespotřebuje celkový strop; když neprojde strop, vrátí se i započtení e-mailu.
create or replace function account_login_limit(p_email_hash text)
returns jsonb language plpgsql as $$
declare
  v_hour timestamptz := date_trunc('hour', now());
begin
  if not stats_bump('lm:' || p_email_hash, v_hour, 1, 5) then
    return jsonb_build_object('error', 'busy');
  end if;
  if not stats_bump('login', v_hour, 1, 200) then
    update stats_counters set n = n - 1 where kind = 'lm:' || p_email_hash and bucket = v_hour;
    return jsonb_build_object('error', 'busy');
  end if;
  return jsonb_build_object('ok', true);
end $$;
-- @split
-- Po ověření e-mailu: založí účet (nebo najde existující podle uživatele z Neon Auth), uloží otisk nového tokenu
-- a s p_adopt označí účtem dosavadní jízdy instalace. Špatná instalace či klíč = error key a nic se nezmění.
-- p_install a p_key jsou při p_adopt = false ignorované (hra smí poslat prázdný řetězec).
create or replace function account_login(p_auth_user uuid, p_token_hash text, p_install text, p_key text, p_adopt boolean)
returns jsonb language plpgsql as $$
declare
  v_today date := (now() at time zone 'Europe/Prague')::date;
  v_acc accounts%rowtype;
  v_inst stats_installs%rowtype;
  v_adopted integer := 0;
begin
  if p_adopt then
    -- Instalace, od které server ještě nic nedostal, není chyba: jen není co převzít (v_inst.id zůstane null).
    select * into v_inst from stats_installs where id = nullif(p_install, '')::uuid;
    if found and v_inst.key_hash <> p_key then
      return jsonb_build_object('error', 'key');
    end if;
  end if;
  insert into accounts as a (auth_user) values (p_auth_user)
  on conflict (auth_user) do update set last_seen = v_today
  returning * into v_acc;
  insert into account_tokens (hash, account) values (p_token_hash, v_acc.id);
  if p_adopt then
    update stats_drives set account = v_acc.id where install = v_inst.id and account is null;
    get diagnostics v_adopted = row_count;
  end if;
  return jsonb_build_object('account', jsonb_build_object('id', v_acc.id, 'nick', v_acc.nick), 'adopted', v_adopted);
end $$;
-- @split
create or replace function account_me(p_hash text)
returns jsonb language plpgsql as $$
declare
  v_acc uuid := account_auth_id(p_hash);
  v_row accounts%rowtype;
begin
  if v_acc is null then
    return jsonb_build_object('error', 'auth');
  end if;
  select * into v_row from accounts where id = v_acc;
  return jsonb_build_object('account', jsonb_build_object('id', v_row.id, 'nick', v_row.nick, 'created', v_row.created));
end $$;
-- @split
-- Přezdívka: p_nick a p_lower jsou už upravené (NFC; malá písmena bez diakritiky počítá aplikace); prázdný řetězec přezdívku smaže.
create or replace function account_profile(p_hash text, p_nick text, p_lower text)
returns jsonb language plpgsql as $$
declare
  v_acc uuid := account_auth_id(p_hash);
  v_row accounts%rowtype;
begin
  if v_acc is null then
    return jsonb_build_object('error', 'auth');
  end if;
  update accounts set nick = nullif(p_nick, ''), nick_lower = nullif(p_lower, '') where id = v_acc
  returning * into v_row;
  return jsonb_build_object('account', jsonb_build_object('id', v_row.id, 'nick', v_row.nick));
exception when unique_violation then
  return jsonb_build_object('error', 'taken');
end $$;
-- @split
create or replace function account_logout(p_hash text)
returns jsonb language plpgsql as $$
begin
  delete from account_tokens where hash = p_hash and expires > now();
  if not found then
    return jsonb_build_object('error', 'auth');
  end if;
  return jsonb_build_object('ok', true);
end $$;
-- @split
-- Smaže účet, jeho tokeny, všechny jízdy označené účtem (i z jiných instalací) a uživatele v Neon Auth (když schéma je).
create or replace function account_delete(p_hash text)
returns jsonb language plpgsql as $$
declare
  v_acc uuid := account_auth_id(p_hash);
  v_auth uuid;
  v_n integer;
begin
  if v_acc is null then
    return jsonb_build_object('error', 'auth');
  end if;
  select auth_user into v_auth from accounts where id = v_acc for update;
  delete from stats_drives where account = v_acc;
  get diagnostics v_n = row_count;
  if to_regclass('neon_auth."user"') is not null then
    execute 'delete from neon_auth."user" where id::text = $1' using v_auth::text;
  end if;
  delete from accounts where id = v_acc;
  return jsonb_build_object('deleted', v_n);
end $$;
-- @split
-- Kopie údajů: účet, e-mail z Neon Auth (bez schématu null) a jízdy ve tvaru z POST /api/stats/drive, místo age_s je day.
create or replace function account_export(p_hash text)
returns jsonb language plpgsql as $$
declare
  v_acc uuid := account_auth_id(p_hash);
  v_row accounts%rowtype;
  v_email text := null;
  v_drives jsonb;
begin
  if v_acc is null then
    return jsonb_build_object('error', 'auth');
  end if;
  select * into v_row from accounts where id = v_acc;
  if to_regclass('neon_auth."user"') is not null then
    execute 'select email::text from neon_auth."user" where id::text = $1' into v_email using v_row.auth_user::text;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', replace(s.id::text, '-', ''), 'day', to_char(s.day, 'YYYY-MM-DD'), 'version', s.version, 'os', s.os,
    'lang', s.lang, 'source', s.source, 'track', s.track, 'geo', s.geo, 'phys', s.phys, 'phys_ver', s.phys_ver,
    'control', s.control, 'dur_s', s.dur_s, 'dist_m', s.dist_m, 'opponents', s.opponents, 'race', s.race,
    'flips', s.flips, 'marshals', s.marshals, 'motor', s.motor, 'fdr', s.fdr, 'grip_f', s.grip_f, 'grip_r', s.grip_r,
    'laps_ms', to_jsonb(s.laps_ms), 'ap_laps_ms', to_jsonb(s.ap_laps_ms), 'laps_cut', s.laps_cut
  ) order by s.day, s.id), '[]'::jsonb) into v_drives
  from stats_drives s where s.account = v_acc;
  return jsonb_build_object(
    'account', jsonb_build_object('id', v_row.id, 'nick', v_row.nick, 'created', v_row.created),
    'email', to_jsonb(v_email),
    'drives', v_drives);
end $$;
-- @split
-- p_token: otisk tokenu účtu, nebo prázdný řetězec bez účtu. Neplatný token = error auth ještě před jakýmkoli zápisem.
create or replace function stats_add(p_install uuid, p_key text, p_drives jsonb, p_token text)
returns jsonb language plpgsql as $$
declare
  v_acc uuid := null;
  v_now timestamptz := now();
  v_today date := (now() at time zone 'Europe/Prague')::date;
  v_hour timestamptz := date_trunc('hour', now());
  v_daybucket timestamptz := (v_today::timestamp at time zone 'Europe/Prague');
  v_inst stats_installs%rowtype;
  v_new jsonb;
  v_cnt integer;
  v_have integer;
begin
  if p_token <> '' then
    v_acc := account_auth_id(p_token);
    if v_acc is null then
      return jsonb_build_object('error', 'auth');
    end if;
  end if;
  select * into v_inst from stats_installs where id = p_install for update;
  if not found then
    if not stats_bump('inst', v_hour, 1, 300) then
      return jsonb_build_object('error', 'busy');
    end if;
    insert into stats_installs (id, key_hash, first_day, last_day, win_start)
    values (p_install, p_key, v_today, v_today, v_now)
    on conflict (id) do nothing;
    select * into v_inst from stats_installs where id = p_install for update;
    if not found then
      return jsonb_build_object('error', 'busy');
    end if;
  end if;

  if v_inst.key_hash <> p_key then
    return jsonb_build_object('error', 'key');
  end if;

  -- limit dávek: nejvýš 30 za hodinu (pevné okno)
  if v_inst.win_start < v_now - interval '1 hour' then
    v_inst.win_start := v_now;
    v_inst.win_count := 0;
  end if;
  if v_inst.win_count >= 30 then
    return jsonb_build_object('error', 'busy');
  end if;
  update stats_installs
     set win_start = v_inst.win_start, win_count = v_inst.win_count + 1, last_day = v_today
   where id = p_install;

  -- jen nové jízdy (bez dřív přijatých a bez opakovaných id v dávce)
  select coalesce(jsonb_agg(e.obj order by e.ord), '[]'::jsonb) into v_new
  from (
    select distinct on (x.obj ->> 'id') x.obj, x.ord
    from jsonb_array_elements(p_drives) with ordinality as x(obj, ord)
    where not exists (
      select 1 from stats_drives s where s.install = p_install and s.id = (x.obj ->> 'id')::uuid
    )
    order by x.obj ->> 'id', x.ord
  ) e;
  v_cnt := jsonb_array_length(v_new);
  if v_cnt = 0 then
    return jsonb_build_object('accepted', 0);
  end if;

  select count(*) into v_have from stats_drives where install = p_install and received = v_today;
  if v_have + v_cnt > 400 then
    return jsonb_build_object('error', 'busy');
  end if;
  if not stats_bump('drive', v_daybucket, v_cnt, 50000) then
    return jsonb_build_object('error', 'busy');
  end if;

  insert into stats_drives (install, id, day, received, version, os, lang, source, track, geo, phys, phys_ver,
    control, dur_s, dist_m, opponents, race, flips, marshals, motor, fdr, grip_f, grip_r,
    laps_ms, ap_laps_ms, laps_cut, account)
  select p_install, d.id::uuid,
    ((v_now - make_interval(secs => d.age_s)) at time zone 'Europe/Prague')::date, v_today,
    d.version, d.os, d.lang, d.source, d.track, d.geo, d.phys, d.phys_ver,
    d.control, d.dur_s, d.dist_m, d.opponents, d.race, d.flips, d.marshals, d.motor, d.fdr, d.grip_f, d.grip_r,
    array(select jsonb_array_elements_text(d.laps_ms)::integer),
    array(select jsonb_array_elements_text(d.ap_laps_ms)::integer),
    d.laps_cut, v_acc
  from jsonb_to_recordset(v_new) as d(
    id text, age_s integer, version text, os text, lang text, source text, track text, geo bigint,
    phys text, phys_ver text, control text, dur_s integer, dist_m integer, opponents smallint,
    race boolean, flips integer, marshals integer, motor numeric, fdr numeric, grip_f integer, grip_r integer,
    laps_ms jsonb, ap_laps_ms jsonb, laps_cut integer)
  on conflict (install, id) do nothing;
  get diagnostics v_cnt = row_count;
  return jsonb_build_object('accepted', v_cnt);
end $$;
-- @split
-- Starý tvar bez tokenu (jízdy bez účtu).
create or replace function stats_add(p_install uuid, p_key text, p_drives jsonb)
returns jsonb language sql as $$ select stats_add(p_install, p_key, p_drives, '') $$;
-- @split
create or replace function stats_delete(p_install uuid, p_key text)
returns jsonb language plpgsql as $$
declare
  v_inst stats_installs%rowtype;
  v_n integer;
begin
  select * into v_inst from stats_installs where id = p_install for update;
  if not found then
    return jsonb_build_object('deleted', 0);
  end if;
  if v_inst.key_hash <> p_key then
    return jsonb_build_object('error', 'key');
  end if;
  select count(*) into v_n from stats_drives where install = p_install;
  delete from stats_installs where id = p_install;
  return jsonb_build_object('deleted', v_n);
end $$;
-- @split
create or replace function stats_overview(p_days integer)
returns jsonb language sql stable as $$
  with
  rng as (
    select ((now() at time zone 'Europe/Prague')::date - (p_days - 1)) as f, (now() at time zone 'Europe/Prague')::date as t
  ),
  d as (
    select s.install, s.day, s.version, s.os, s.lang, s.source, s.track, s.control, s.phys, s.class,
           cardinality(s.laps_ms) as laps, cardinality(s.ap_laps_ms) as ap_laps, s.dur_s, s.dist_m
    from stats_drives s, rng where s.day between rng.f and rng.t
  ),
  g as (
    select v.dim, v.k, count(distinct d.install) as players, count(*) as drives, sum(d.laps) as laps,
           sum(d.dur_s) as dur_s, sum(d.dist_m) as dist_m
    from d cross join lateral (values
      ('version', d.version), ('os', d.os), ('lang', d.lang), ('track', d.track),
      ('control', d.control), ('phys', d.phys), ('class', d.class), ('source', d.source)) as v(dim, k)
    group by v.dim, v.k
  ),
  bd as (
    select d.day, count(distinct d.install) as players, count(*) as drives, sum(d.laps) as laps,
           sum(d.dur_s) as dur_s, sum(d.dist_m) as dist_m
    from d group by d.day
  ),
  nd as (
    select i.first_day as day, count(*) as n from stats_installs i, rng where i.first_day between rng.f and rng.t group by i.first_day
  )
  select jsonb_build_object(
    'generated', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'days', p_days,
    'from', (select to_char(f, 'YYYY-MM-DD') from rng),
    'to', (select to_char(t, 'YYYY-MM-DD') from rng),
    'totals', jsonb_build_object(
      'players', (select count(distinct install) from d),
      'new_players', (select coalesce(sum(n), 0) from nd),
      'drives', (select count(*) from d),
      'laps', (select coalesce(sum(laps), 0) from d),
      'ap_laps', (select coalesce(sum(ap_laps), 0) from d),
      'hours', (select round(coalesce(sum(dur_s), 0) / 3600.0, 1) from d),
      'km', (select round(coalesce(sum(dist_m), 0) / 1000.0, 1) from d)),
    'by_day', (
      select jsonb_agg(jsonb_build_object(
        'day', to_char(gs.ts, 'YYYY-MM-DD'),
        'players', coalesce(bd.players, 0),
        'new_players', coalesce(nd.n, 0),
        'drives', coalesce(bd.drives, 0),
        'laps', coalesce(bd.laps, 0),
        'hours', round(coalesce(bd.dur_s, 0) / 3600.0, 1),
        'km', round(coalesce(bd.dist_m, 0) / 1000.0, 1)) order by gs.ts)
      from rng, generate_series(rng.f::timestamp, rng.t::timestamp, interval '1 day') as gs(ts)
      left join bd on bd.day = gs.ts::date
      left join nd on nd.day = gs.ts::date),
    'by_version', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'version'), '[]'::jsonb),
    'by_os', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'os'), '[]'::jsonb),
    'by_lang', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'lang'), '[]'::jsonb),
    'by_track', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'track'), '[]'::jsonb),
    'by_control', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'control'), '[]'::jsonb),
    'by_phys', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'phys'), '[]'::jsonb),
    'by_class', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'class'), '[]'::jsonb),
    'by_source', coalesce((select jsonb_agg(jsonb_build_object('key', k, 'players', players, 'drives', drives, 'laps', laps,
        'hours', round(dur_s / 3600.0, 1), 'km', round(dist_m / 1000.0, 1)) order by players desc, drives desc, k) from g where dim = 'source'), '[]'::jsonb)
  )
$$;
-- @split
create or replace function stats_cleanup()
returns jsonb language plpgsql as $$
declare
  v_today date := (now() at time zone 'Europe/Prague')::date;
  v_cut date := (v_today - interval '12 months')::date;
  v_moved bigint;
  v_inst integer;
  v_tokens integer;
  v_accounts integer;
  v_acut date := (v_today - interval '24 months')::date;
begin
  with old as (
    delete from stats_drives where day < v_cut
    returning install, day, version, os, track, geo, phys, control, class, laps_ms, dur_s, dist_m
  ),
  agg as (
    select date_trunc('month', day)::date as month, version, os, track, geo, phys, control, class,
           count(*) as drives, sum(cardinality(laps_ms)) as laps, sum(dist_m) as dist_m, sum(dur_s) as dur_s,
           count(distinct install::text || day::text) as player_days
    from old group by 1, 2, 3, 4, 5, 6, 7, 8
  ),
  ins as (
    insert into stats_monthly as m (month, version, os, track, geo, phys, control, class, drives, laps, dist_m, dur_s, player_days)
    select month, version, os, track, geo, phys, control, class, drives, laps, dist_m, dur_s, player_days from agg
    on conflict (month, version, os, track, geo, phys, control, class) do update set
      drives = m.drives + excluded.drives, laps = m.laps + excluded.laps, dist_m = m.dist_m + excluded.dist_m,
      dur_s = m.dur_s + excluded.dur_s, player_days = m.player_days + excluded.player_days
    returning 1
  )
  select coalesce((select sum(drives) from agg), 0) + 0 * (select count(*) from ins) into v_moved;

  delete from stats_installs i
   where i.last_day < v_cut and not exists (select 1 from stats_drives s where s.install = i.id);
  get diagnostics v_inst = row_count;

  delete from stats_counters where bucket < now() - interval '3 days';
  -- čítače limitů odeslání kódů (otisk e-mailu) stačí den
  delete from stats_counters where (kind like 'lm:%' or kind = 'login') and bucket < now() - interval '1 day';

  -- účty: prošlé tokeny pryč; účet 24 měsíců bez použití se smaže i s jízdami a uživatelem v Neon Auth
  delete from account_tokens where expires < now();
  get diagnostics v_tokens = row_count;
  delete from stats_drives where account in (select id from accounts where last_seen < v_acut);
  if to_regclass('neon_auth."user"') is not null then
    execute 'delete from neon_auth."user" where id::text in (select auth_user::text from accounts where last_seen < $1)' using v_acut;
  end if;
  delete from accounts where last_seen < v_acut;
  get diagnostics v_accounts = row_count;
  return jsonb_build_object('moved', v_moved, 'installs_deleted', v_inst, 'tokens_deleted', v_tokens, 'accounts_deleted', v_accounts);
end $$;
-- @split
-- Veřejný souhrn tratí pro hru (GET /api/stats/tracks). players, players_week, laps, km přes všechny fyziky a třídy;
-- class_players a q jen pro zadanou fyziku, verzi a třídu (nejlepší kolo každého hráče, 19 kvantilů po 5 %,
-- percentile_disc počítaný celočíselně: prvek ceil(5k·n/100); q jen od 5 hráčů a nikdy pro 'open').
create or replace function stats_tracks(p_phys text, p_phys_ver text, p_class text)
returns jsonb language sql stable as $$
  with
  today as (select (now() at time zone 'Europe/Prague')::date as t),
  a as (
    select s.track, s.geo, count(distinct s.install) as players,
           count(distinct s.install) filter (where s.day >= today.t - 6) as players_week,
           sum(cardinality(s.laps_ms)) as laps, sum(s.dist_m) as dist_m
    from stats_drives s, today group by s.track, s.geo
  ),
  b as (
    select s.track, s.geo, s.install, min(l.m) as best
    from stats_drives s
    cross join lateral (select min(x) as m from unnest(s.laps_ms) as x) l
    where s.phys = p_phys and s.phys_ver = p_phys_ver and s.class = p_class and l.m is not null
    group by s.track, s.geo, s.install
  ),
  c as (
    select track, geo, count(*) as cp, array_agg(best order by best) as arr from b group by track, geo
  ),
  z as (
    select a.*, coalesce(c.cp, 0) as class_players,
           case when p_class <> 'open' and c.cp >= 5
                then array(select c.arr[(5 * k * c.cp + 99) / 100] from generate_series(1, 19) as k order by k)
                else '{}'::integer[] end as q
    from a left join c on c.track = a.track and c.geo = a.geo
    order by a.players desc, a.track, a.geo
    limit 100
  )
  select jsonb_build_object('tracks', coalesce(
    (select jsonb_agg(jsonb_build_object(
        'track', track, 'geo', geo, 'players', players, 'players_week', players_week, 'laps', laps,
        'km', round(dist_m / 1000.0, 1), 'class_players', class_players, 'q', to_jsonb(q))
      order by players desc, track, geo) from z), '[]'::jsonb))
$$;
