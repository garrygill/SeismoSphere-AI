-- Accounts: profile details chosen at sign-up, and the personal research workspace.

alter table public.profiles add column if not exists display_name text;
alter table public.profiles add column if not exists purpose text check (purpose in ('scientist', 'student', 'emergency', 'government', 'public'));
alter table public.profiles add column if not exists created_at timestamptz not null default now();

-- the sign-up form passes the name and purpose as account metadata; copy them into the profile
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (user_id, display_name, purpose)
  values (new.id, nullif(new.raw_user_meta_data ->> 'display_name', ''),
          case when new.raw_user_meta_data ->> 'purpose' in ('scientist', 'student', 'emergency', 'government', 'public') then new.raw_user_meta_data ->> 'purpose' end)
  on conflict (user_id) do nothing;
  return new;
end $$;

-- people may edit their own name and purpose, and nothing else (in particular not is_admin)
create policy "edit own profile" on public.profiles for update using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke update on public.profiles from authenticated, anon;
grant update (display_name, purpose) on public.profiles to authenticated;

-- saved regions, saved map views and other workspace items
create table if not exists public.saved_items (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  kind       text not null check (kind in ('region', 'view')),
  name       text not null check (char_length(name) between 1 and 80),
  data       jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists saved_items_user_idx on public.saved_items (user_id, created_at desc);
alter table public.saved_items enable row level security;
create policy "own saved items" on public.saved_items for all using (user_id = auth.uid()) with check (user_id = auth.uid());

-- let a signed-in person remove their own account and everything attached to it
create or replace function public.delete_my_account() returns void language plpgsql security definer set search_path = public, auth as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  delete from auth.users where id = auth.uid();
end $$;
revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
