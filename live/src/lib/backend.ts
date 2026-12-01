// Supabase adapter. Only used when docs/live/config.js names a project; otherwise the app runs in direct mode.
// Schema: supabase/migrations/0001_live.sql. Only the publishable key is used here; ingestion secrets stay on the server.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { QuakeEvent, TimelineEntry, Article, Advisory, Follow } from "@intel";
import { CONFIG, BACKEND, type EventDetail } from "./data";
import type { Prefs } from "./store";

export interface User { id: string; email: string; admin: boolean; }
let client: SupabaseClient | null = null;
const db = () => (client ||= createClient(CONFIG.supabaseUrl!, CONFIG.supabaseKey!, { auth: { persistSession: true, detectSessionInUrl: true } }));
const ms = (s: string | null) => (s ? Date.parse(s) : 0);

export const rowToEvent = (r: any): QuakeEvent => ({
  id: r.id, source: r.source, mag: r.mag, magType: r.mag_type, place: r.place, lon: r.lon, lat: r.lat, depth: r.depth_km, time: ms(r.origin_time), updated: ms(r.updated_at),
  reviewStatus: r.review_status, tsunamiFlag: r.tsunami_flag, alert: r.alert, mmi: r.mmi, cdi: r.cdi, felt: r.felt, sig: r.sig, url: r.url, firstSeen: ms(r.first_seen),
  parentId: r.parent_id, alsoReportedBy: r.also_reported || [],
});

export async function listEvents(): Promise<{ events: QuakeEvent[]; sources: Record<string, { ok: boolean; error?: string }> }> {
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const [ev, runs] = await Promise.all([
    db().from("events").select("*").gte("origin_time", since).eq("admin_hidden", false).order("origin_time", { ascending: false }).limit(3000),
    db().from("ingest_status").select("*"),
  ]);
  if (ev.error) throw new Error(ev.error.message);
  const sources: Record<string, { ok: boolean; error?: string }> = {};
  for (const r of runs.data || []) sources[r.source] = { ok: r.ok && Date.now() - ms(r.finished_at) < 10 * 60000, error: r.ok ? undefined : r.error || "last run failed" };
  return { events: (ev.data || []).map(rowToEvent), sources };
}

/** Everything the server holds for one event, including its permanent timeline. Null if the event is not in the archive. */
export async function eventBundle(id: string): Promise<(Partial<EventDetail> & { event: QuakeEvent; timeline: TimelineEntry[]; advisories: Advisory[]; articles: Article[]; lifecycle?: string }) | null> {
  if (!BACKEND) return null;
  const [e, t, a, n] = await Promise.all([
    db().from("events").select("*").eq("id", id).maybeSingle(),
    db().from("timeline_entries").select("*").eq("event_id", id).order("published_at", { ascending: false }).limit(500),
    db().from("advisories").select("*").eq("event_id", id).order("issued_at", { ascending: false }),
    db().from("articles").select("*").eq("event_id", id).eq("hidden", false).order("score", { ascending: false }).limit(40),
  ]);
  if (e.error || !e.data) return null;
  return {
    ...(e.data.detail || {}), event: rowToEvent(e.data), lifecycle: e.data.lifecycle,
    timeline: (t.data || []).map((r: any) => ({ id: r.id, eventId: r.event_id, category: r.category, title: r.title, body: r.body, source: r.source, url: r.url, time: ms(r.published_at), status: r.status })),
    advisories: (a.data || []).map((r: any) => ({ source: r.source, title: r.title, url: r.url, time: ms(r.issued_at), category: r.category, lat: r.lat, lon: r.lon, mag: r.mag })),
    articles: (n.data || []).map((r: any) => ({ url: r.url, title: r.title, publisher: r.publisher, time: ms(r.published_at), lang: r.lang, country: r.country, image: r.image, score: r.score, duplicates: r.duplicates })),
  };
}

export async function latest(): Promise<{ articles: (Article & { eventId: string })[]; advisories: Advisory[] }> {
  if (!BACKEND) return { articles: [], advisories: [] };
  const [n, a] = await Promise.all([
    db().from("articles").select("*").eq("hidden", false).order("published_at", { ascending: false }).limit(30),
    db().from("advisories").select("*").order("issued_at", { ascending: false }).limit(20),
  ]);
  return {
    articles: (n.data || []).map((r: any) => ({ eventId: r.event_id, url: r.url, title: r.title, publisher: r.publisher, time: ms(r.published_at), lang: r.lang, image: r.image, score: r.score, duplicates: r.duplicates })),
    advisories: (a.data || []).map((r: any) => ({ source: r.source, title: r.title, url: r.url, time: ms(r.issued_at), category: r.category, lat: r.lat, lon: r.lon, mag: r.mag })),
  };
}

/** Realtime: call back whenever the server writes something new. Returns an unsubscribe function. */
export function subscribe(onChange: () => void): () => void {
  if (!BACKEND) return () => {};
  const ch = db().channel("live").on("postgres_changes", { event: "*", schema: "public", table: "events" }, onChange)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "timeline_entries" }, onChange)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "advisories" }, onChange)
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "articles" }, onChange).subscribe();
  return () => { db().removeChannel(ch); };
}

// ---- accounts, follows, notifications ---------------------------------------------
export async function currentUser(): Promise<User | null> {
  if (!BACKEND) return null;
  const { data } = await db().auth.getUser(); if (!data.user) return null;
  const p = await db().from("profiles").select("is_admin").eq("user_id", data.user.id).maybeSingle();
  return { id: data.user.id, email: data.user.email || "", admin: !!p.data?.is_admin };
}
export async function signIn(email: string, redirect: string): Promise<string> {
  if (!BACKEND) return "Accounts need the server to be set up. Your follows are saved in this browser.";
  const { error } = await db().auth.signInWithOtp({ email, options: { emailRedirectTo: redirect } });
  return error ? error.message : "Check your inbox for a sign-in link.";
}
export function signOut() { if (BACKEND) db().auth.signOut(); }
export async function saveFollows(user: User, follows: Follow[], prefs: Prefs) {
  await db().from("notification_prefs").upsert({ user_id: user.id, browser: prefs.browser, email: prefs.email, email_address: prefs.emailAddress || user.email, quiet_below: prefs.quietBelow });
  await db().from("follows").delete().eq("user_id", user.id);
  if (follows.length) await db().from("follows").insert(follows.map((f) => ({ user_id: user.id, follow: f })));
}

// ---- administration (rows are protected by row-level security; these only work for admins) ----
export const admin = {
  runs: async () => (await db().from("ingest_runs").select("*").order("started_at", { ascending: false }).limit(60)).data || [],
  setEvent: async (id: string, patch: Record<string, unknown>) => (await db().from("events").update(patch).eq("id", id)).error?.message || "Saved",
  addEntry: async (e: { event_id: string; category: string; title: string; body?: string; source: string; url: string }) =>
    (await db().from("timeline_entries").insert({ ...e, id: `${e.event_id}:admin:${Date.now()}`, published_at: new Date().toISOString(), status: "confirmed" })).error?.message || "Added",
  hideArticle: async (eventId: string, url: string) => (await db().from("articles").update({ hidden: true }).eq("event_id", eventId).eq("url", url)).error?.message || "Hidden",
  runNow: async (fn: string) => { const r = await db().functions.invoke(fn, { body: {} }); return r.error ? r.error.message : "Started"; },
};
