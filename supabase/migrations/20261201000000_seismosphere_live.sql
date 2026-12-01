-- SeismoSphere Live: schema for server-side ingestion, the permanent event archive,
-- real-time delivery, follows and notifications.
-- Public data is world-readable; personal data is visible only to its owner (row-level security).
-- All writes to public data come from the ingestion functions, which use the service role.

create extension if not exists pgcrypto;

-- ---- earthquakes ------------------------------------------------------------------
create table if not exists public.events (
  id            text primary key,                      -- network event id, e.g. us6000uee5 or emsc-20261201_0000120
  source        text not null,                         -- contributing network
  mag           real not null,
  mag_type      text,
  place         text not null,
  lon           double precision not null,
  lat           double precision not null,
  depth_km      real not null,
  origin_time   timestamptz not null,
  updated_at    timestamptz not null,
  review_status text not null default 'automatic',     -- automatic | reviewed | deleted
  tsunami_flag  boolean not null default false,        -- USGS flag only; never shown as "no threat" when false
  alert         text,                                  -- PAGER alert level as issued
  mmi           real,
  cdi           real,
  felt          integer,
  sig           integer,
  url           text,
  region_id     text,
  parent_id     text references public.events(id) on delete set null,   -- mainshock, when this is an aftershock
  also_reported jsonb not null default '[]',           -- the same earthquake in other catalogues
  significant   boolean not null default false,
  lifecycle     text not null default 'preliminary',   -- new | preliminary | reviewed | developing | aftershock_monitoring | archived
  detail        jsonb,                                 -- product summaries: pager, shakemap, dyfi, oaf, mechanism, tectonic, networks
  summary       jsonb,                                 -- "what we know so far": statements with sources, and conflicts
  detail_checked_at timestamptz,
  news_checked_at   timestamptz,
  first_seen    timestamptz not null default now(),
  archived_at   timestamptz,
  admin_pinned  boolean not null default false,        -- keep in active coverage
  admin_hidden  boolean not null default false
);
create index if not exists events_time_idx on public.events (origin_time desc);
create index if not exists events_active_idx on public.events (lifecycle) where lifecycle in ('new', 'developing', 'aftershock_monitoring');
create index if not exists events_place_idx on public.events using gin (to_tsvector('simple', place));

-- every change of magnitude, depth or review status, so revisions are part of the record
create table if not exists public.event_revisions (
  id            bigint generated always as identity primary key,
  event_id      text not null references public.events(id) on delete cascade,
  recorded_at   timestamptz not null default now(),
  mag           real, depth_km real, review_status text, alert text
);
create index if not exists event_revisions_event_idx on public.event_revisions (event_id, recorded_at);

-- the live blog: one row per development, each with its source and link
create table if not exists public.timeline_entries (
  id            text primary key,                      -- deterministic, so re-ingestion cannot duplicate an entry
  event_id      text not null references public.events(id) on delete cascade,
  category      text not null check (category in ('detection', 'revision', 'aftershock', 'advisory', 'science', 'news', 'government', 'infrastructure', 'response')),
  title         text not null,
  body          text,
  source        text not null,
  url           text not null,
  published_at  timestamptz not null,
  status        text check (status in ('confirmed', 'preliminary', 'reported')),
  created_at    timestamptz not null default now()
);
create index if not exists timeline_event_idx on public.timeline_entries (event_id, published_at desc);

create table if not exists public.advisories (
  id            text primary key,                      -- bulletin URL
  source        text not null,                         -- issuing centre
  title         text not null,
  url           text not null,
  issued_at     timestamptz not null,
  category      text,
  lat           double precision, lon double precision, mag real,
  event_id      text references public.events(id) on delete set null,
  created_at    timestamptz not null default now()
);
create index if not exists advisories_time_idx on public.advisories (issued_at desc);

create table if not exists public.articles (
  id            bigint generated always as identity primary key,
  event_id      text not null references public.events(id) on delete cascade,
  url           text not null,
  title         text not null,
  publisher     text not null,
  published_at  timestamptz not null,
  lang          text, country text, image text,
  score         real not null default 0,
  duplicates    integer not null default 0,
  hidden        boolean not null default false,
  created_at    timestamptz not null default now(),
  unique (event_id, url)
);
create index if not exists articles_time_idx on public.articles (published_at desc);

-- ---- operations ---------------------------------------------------------------------
create table if not exists public.ingest_runs (
  id          bigint generated always as identity primary key,
  source      text not null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,
  rows        integer,
  error       text
);
create index if not exists ingest_runs_idx on public.ingest_runs (source, started_at desc);
create or replace view public.ingest_status with (security_invoker = true) as
  select distinct on (source) source, started_at, finished_at, ok, rows, error from public.ingest_runs order by source, started_at desc;

-- ---- people ---------------------------------------------------------------------------
create table if not exists public.profiles (
  user_id   uuid primary key references auth.users(id) on delete cascade,
  is_admin  boolean not null default false
);
create table if not exists public.follows (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  follow     jsonb not null,                           -- {kind: event|place|country|region|bbox|magnitude, ...}
  created_at timestamptz not null default now()
);
create index if not exists follows_user_idx on public.follows (user_id);
create table if not exists public.notification_prefs (
  user_id        uuid primary key references auth.users(id) on delete cascade,
  browser        boolean not null default false,
  email          boolean not null default false,
  email_address  text,
  quiet_below    real not null default 4.5,
  unsubscribe_token uuid not null default gen_random_uuid()
);
create table if not exists public.notifications (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  event_id   text references public.events(id) on delete cascade,
  title      text not null,
  body       text not null,
  created_at timestamptz not null default now(),
  read_at    timestamptz,
  emailed_at timestamptz,
  unique (user_id, event_id)
);
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc);

create or replace function public.is_admin() returns boolean language sql stable security definer set search_path = public as
  $$ select coalesce((select is_admin from public.profiles where user_id = auth.uid()), false) $$;

-- ---- row-level security ------------------------------------------------------------------
alter table public.events            enable row level security;
alter table public.event_revisions   enable row level security;
alter table public.timeline_entries  enable row level security;
alter table public.advisories        enable row level security;
alter table public.articles          enable row level security;
alter table public.ingest_runs       enable row level security;
alter table public.profiles          enable row level security;
alter table public.follows           enable row level security;
alter table public.notification_prefs enable row level security;
alter table public.notifications     enable row level security;

create policy "events are public"            on public.events           for select using (not admin_hidden or public.is_admin());
create policy "revisions are public"         on public.event_revisions  for select using (true);
create policy "timeline is public"           on public.timeline_entries for select using (true);
create policy "advisories are public"        on public.advisories       for select using (true);
create policy "articles are public"          on public.articles         for select using (not hidden or public.is_admin());
create policy "ingest status is public"      on public.ingest_runs      for select using (true);
create policy "admins edit events"           on public.events           for update using (public.is_admin()) with check (public.is_admin());
create policy "admins add timeline entries"  on public.timeline_entries for insert with check (public.is_admin());
create policy "admins hide articles"         on public.articles         for update using (public.is_admin()) with check (public.is_admin());
create policy "own profile"                  on public.profiles         for select using (user_id = auth.uid());
create policy "own follows"                  on public.follows          for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own preferences"              on public.notification_prefs for all using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own notifications"            on public.notifications    for select using (user_id = auth.uid());
create policy "mark own notifications read"  on public.notifications    for update using (user_id = auth.uid()) with check (user_id = auth.uid());

-- a profile row for every new account
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as
  $$ begin insert into public.profiles (user_id) values (new.id) on conflict do nothing; return new; end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- ---- real time ------------------------------------------------------------------------------
-- New rows reach open pages through Supabase Realtime, so nobody has to refresh.
alter publication supabase_realtime add table public.events;
alter publication supabase_realtime add table public.timeline_entries;
alter publication supabase_realtime add table public.advisories;
alter publication supabase_realtime add table public.articles;
alter publication supabase_realtime add table public.notifications;
