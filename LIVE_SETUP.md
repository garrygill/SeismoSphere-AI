# SeismoSphere Live: setup

SeismoSphere Live runs in one of two modes.

| | Direct mode (default) | Server mode |
| --- | --- | --- |
| Earthquakes | Browser reads USGS and EMSC | Server ingests USGS and EMSC every minute |
| Tsunami bulletins | Those USGS attaches to an event | Also read straight from NOAA's two warning centres |
| News | Often unavailable (the news index limits browsers) | Collected on the server from GDELT |
| Revision history, permanent archive | Not kept | Kept in the database |
| Updates without refresh | Polling every 60 s plus the EMSC live socket | Supabase Realtime |
| Follows | Saved in the browser | Saved to the account when signed in |
| Email alerts, admin controls | Not available | Available |

Direct mode needs nothing. Server mode needs a Supabase project.

## 1. Create the project and the schema

1. Create a Supabase project (any region).
2. Apply `supabase/migrations/20261201000000_seismosphere_live.sql` (SQL editor, or `supabase db push`).

## 2. Deploy the functions

```sh
supabase link --project-ref YOUR-PROJECT-REF
supabase functions deploy ingest-usgs ingest-emsc ingest-tsunami ingest-news unsubscribe
```

`supabase/config.toml` turns the gateway JWT check off for these functions because they check
callers themselves: a request must carry the scheduler secret or an administrator's sign-in.

## 3. Set the function secrets

Set these with `supabase secrets set NAME=value` or in the dashboard. They exist only on the server.

| Variable | Required | Purpose |
| --- | --- | --- |
| `CRON_SECRET` | yes | Long random string. The scheduler sends it; functions refuse calls without it. |
| `SITE_URL` | for email | Public address of the site, ending in `/`, e.g. `https://garrygill.github.io/SeismoSphere-AI/`. Used for links in emails. |
| `RESEND_API_KEY` | for email | API key of a [Resend](https://resend.com) account. Without it, email alerts stay off. |
| `ALERT_FROM_EMAIL` | for email | Verified sender, e.g. `SeismoSphere <alerts@yourdomain>`. |

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided to functions by Supabase automatically.
No key is needed for USGS, EMSC, NOAA or GDELT; they are public services. GDELT asks for at most one
request every five seconds, which the news function respects.

## 4. Schedule ingestion

Edit the two placeholders in `supabase/schedule.sql` and run it once in the SQL editor.

## 5. Point the site at the project

Edit `live/public/config.js` (and rebuild) or `docs/live/config.js` directly:

```js
window.SEISMO_LIVE_CONFIG = {
  supabaseUrl: "https://YOUR-PROJECT-REF.supabase.co",
  supabaseKey: "sb_publishable_...",   // the PUBLISHABLE key only
};
```

Never put the service-role key, `CRON_SECRET` or `RESEND_API_KEY` in this file.

## 6. Accounts and administrators

- Apply both migrations in `supabase/migrations/` (the second adds profile fields, the research
  workspace table `saved_items` and the `delete_my_account()` function).
- Accounts use email and password with email verification. In the dashboard under
  Authentication → Sign In / Providers keep "Confirm email" on.
- Under Authentication → URL Configuration set the Site URL to the site's `live/` address and add
  `live/welcome`, `live/reset-password` and `live/following` to the allowed redirect URLs.
- Google sign-in: create an OAuth client in Google Cloud Console (type "Web application", authorised
  redirect URI `https://<project-ref>.supabase.co/auth/v1/callback`), then paste its client ID and
  secret under Authentication → Sign In / Providers → Google. The secret stays in Supabase; it never
  goes into this repository. Until this is done the "Continue with Google" button reports that Google
  sign-in is not set up.
- Until `config.js` names a project the account pages say accounts are not switched on, and every
  public page keeps working.
- Make someone an administrator: `update public.profiles set is_admin = true where user_id = '...';`
  Administrators get `/live/admin`: ingestion status, manual runs, ending or pinning coverage, hiding
  events or articles, and adding official timeline entries (each needs a named source and a link).

## Building the Live app

```sh
cd live
npm install
npm test          # unit tests for matching, de-duplication, claims, lifecycle, bulletin parsing
npm run build     # type-checks, then writes docs/live/
npx tsc -p tsconfig.functions.json   # type-checks the server functions
```

## What is and is not automated

Summaries ("What we know so far"), news matching, de-duplication and conflict detection are rule-based
and use no language model. Consequences:

- Statements are assembled only from official record fields and attributed headlines.
- Headlines in other languages are shown in the original, labelled with the language. There is no translation.
- Conflict detection compares figures quoted in headlines (deaths, injuries, missing, magnitude). It cannot
  judge which report is right and says so.
- Government, emergency-response and infrastructure updates are not gathered automatically, because no
  open worldwide feed exists. Administrators can add them with a source and link, and news headlines
  on those topics appear as attributed reports.
- Browser notifications are shown while the site is open in a tab. Background push when the browser is
  closed is not implemented.
