-- SeismoSphere Live: run the ingestion functions on a schedule.
-- Run this once in the SQL editor AFTER deploying the functions and setting the CRON_SECRET function secret.
-- Replace the two placeholders first. The secret is kept in Supabase Vault, not in the job text.

create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret('https://YOUR-PROJECT-REF.supabase.co', 'live_project_url');
select vault.create_secret('THE-SAME-VALUE-AS-CRON_SECRET', 'live_cron_secret');

create or replace function public.call_live_function(fn text) returns void language plpgsql security definer set search_path = public as $$
begin
  perform net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'live_project_url') || '/functions/v1/' || fn,
    headers := jsonb_build_object('content-type', 'application/json', 'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'live_cron_secret')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 55000);
end $$;
revoke all on function public.call_live_function(text) from public, anon, authenticated;

select cron.schedule('live-usgs',    '* * * * *',    $$select public.call_live_function('ingest-usgs')$$);     -- every minute
select cron.schedule('live-tsunami', '* * * * *',    $$select public.call_live_function('ingest-tsunami')$$);  -- every minute
select cron.schedule('live-emsc',    '*/2 * * * *',  $$select public.call_live_function('ingest-emsc')$$);     -- every 2 minutes
select cron.schedule('live-news',    '*/5 * * * *',  $$select public.call_live_function('ingest-news')$$);     -- every 5 minutes (GDELT rate limit)
