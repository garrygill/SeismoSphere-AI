// Ingest earthquakes from the USGS feeds: new events, revisions, product updates (ShakeMap, PAGER,
// aftershock forecasts, tsunami links), aftershock linking, summaries and notifications.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { job, getJson, eventRow, rowEvent, iso } from "../_shared/server.ts";
import { fromUsgs, buildDetail, netName, hash, USGS } from "../_shared/usgs.ts";
import { aftershocksOf, isSignificant, whatWeKnow, followMatches, distKm, type QuakeEvent, type Follow, type Article } from "../_shared/intel.ts";

const FEEDS = ["all_hour", "2.5_day", "4.5_week", "significant_month"];

Deno.serve(job("USGS", async (sb) => {
  const now = Date.now(), byId = new Map<string, QuakeEvent>();
  for (const f of FEEDS) {
    const j = await getJson(`${USGS}/earthquakes/feed/v1.0/summary/${f}.geojson`);
    for (const x of j.features) if (x.geometry && x.properties.type === "earthquake" && x.properties.mag != null) byId.set(x.id, fromUsgs(x));
  }
  const events = [...byId.values()].filter((e) => e.mag >= 2.5 || isSignificant(e)), ids = events.map((e) => e.id);
  const known = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 200) { const r = await sb.from("events").select("id, mag, depth_km, review_status, alert, admin_pinned, archived_at").in("id", ids.slice(i, i + 200)); for (const x of r.data || []) known.set(x.id, x); }

  const timeline: any[] = [], revisions: any[] = [], fresh: QuakeEvent[] = [];
  const entry = (e: QuakeEvent, category: string, title: string, time: number, status: string, body?: string) =>
    timeline.push({ id: `${e.id}:${category}:${hash(title)}`, event_id: e.id, category, title, body: body ?? null, source: netName(e.source), url: e.url || `${USGS}/earthquakes/eventpage/${e.id}`, published_at: iso(time), status });
  for (const e of events) {
    const old = known.get(e.id);
    if (!old) { fresh.push(e); if (isSignificant(e)) entry(e, "detection", `Earthquake detected: magnitude ${e.mag.toFixed(1)}, ${Math.round(e.depth)} km deep`, e.time, e.reviewStatus === "reviewed" ? "confirmed" : "preliminary", e.place); continue; }
    const changed = Math.abs(old.mag - e.mag) >= 0.05 || Math.abs(old.depth_km - e.depth) >= 1 || old.review_status !== e.reviewStatus || (old.alert || null) !== (e.alert || null);
    if (!changed) continue;
    revisions.push({ event_id: e.id, mag: e.mag, depth_km: e.depth, review_status: e.reviewStatus, alert: e.alert ?? null });
    if (!isSignificant(e)) continue;
    if (Math.abs(old.mag - e.mag) >= 0.05) entry(e, "revision", `Magnitude revised from ${old.mag.toFixed(1)} to ${e.mag.toFixed(1)}`, e.updated, "confirmed");
    if (Math.abs(old.depth_km - e.depth) >= 5) entry(e, "revision", `Depth revised from ${Math.round(old.depth_km)} km to ${Math.round(e.depth)} km`, e.updated, "confirmed");
    if (old.review_status !== "reviewed" && e.reviewStatus === "reviewed") entry(e, "revision", "Location and magnitude reviewed by a seismologist", e.updated, "confirmed");
    if ((old.alert || null) !== (e.alert || null) && e.alert) entry(e, "science", `PAGER alert level ${old.alert ? `changed from ${old.alert.toUpperCase()} to` : "set to"} ${e.alert.toUpperCase()}`, e.updated, "preliminary", "A rapid model estimate of likely impact, not a report of casualties or damage.");
  }
  for (let i = 0; i < events.length; i += 300) { const r = await sb.from("events").upsert(events.slice(i, i + 300).map((e) => eventRow(e, now, known.get(e.id))), { onConflict: "id" }); if (r.error) throw new Error(r.error.message); }
  if (revisions.length) await sb.from("event_revisions").insert(revisions);

  // events still in coverage (some are older than the feeds reach): keep their state current, close coverage when it is over
  const act = await sb.from("events").select("*").in("lifecycle", ["new", "developing", "aftershock_monitoring"]);
  const active = (act.data || []).map((r: any) => ({ r, e: rowEvent(r) }));
  for (const { r, e } of active) {
    const next = eventRow(e, now, r).lifecycle;
    if (next !== r.lifecycle) await sb.from("events").update({ lifecycle: next, archived_at: next === "archived" ? iso(now) : null }).eq("id", r.id);
  }
  // link new events to the mainshock whose aftershock window they fall in
  const mains = active.map((a) => a.e).filter((e) => isSignificant(e));
  for (const e of fresh) {
    const parent = mains.filter((m) => m.id !== e.id && aftershocksOf(m, [e]).length).sort((a, b) => b.mag - a.mag)[0];
    if (!parent) continue;
    e.parentId = parent.id;
    await sb.from("events").update({ parent_id: parent.id }).eq("id", e.id);
    if (e.mag >= 4) timeline.push({ id: `${parent.id}:aftershock:${e.id}`, event_id: parent.id, category: "aftershock", title: `Aftershock: magnitude ${e.mag.toFixed(1)}, ${Math.round(distKm(parent.lon, parent.lat, e.lon, e.lat))} km from the epicentre`,
      body: e.place, source: netName(e.source), url: e.url || "", published_at: iso(e.time), status: e.reviewStatus === "reviewed" ? "confirmed" : "preliminary" });
  }

  // product updates for the most important events, checked more often while an event is developing
  const due = active.filter(({ r, e }) => isSignificant(e) && e.source !== "EMSC" && (!r.detail_checked_at || now - Date.parse(r.detail_checked_at) > (r.lifecycle === "aftershock_monitoring" ? 60 : 5) * 60000))
    .sort((a, b) => (a.r.detail_checked_at ? Date.parse(a.r.detail_checked_at) : 0) - (b.r.detail_checked_at ? Date.parse(b.r.detail_checked_at) : 0)).slice(0, 4);
  for (const { e } of due) {
    try {
      const d = await buildDetail(await getJson(`${USGS}/earthquakes/feed/v1.0/detail/${e.id}.geojson`), (u) => getJson(u));
      for (const t of d.timeline) timeline.push({ id: t.id, event_id: e.id, category: t.category, title: t.title, body: t.body ?? null, source: t.source, url: t.url, published_at: iso(t.time), status: t.status ?? null });
      if (d.advisories.length) await sb.from("advisories").upsert(d.advisories.map((a) => ({ id: a.url, source: a.source, title: a.title, url: a.url, issued_at: iso(a.time), category: "tsunami", event_id: e.id })), { onConflict: "id" });
      const [arts, shocks] = await Promise.all([sb.from("articles").select("*").eq("event_id", e.id).eq("hidden", false).limit(40), sb.from("events").select("*").eq("parent_id", e.id).limit(2000)]);
      const articles: Article[] = (arts.data || []).map((a: any) => ({ url: a.url, title: a.title, publisher: a.publisher, time: Date.parse(a.published_at) }));
      const summary = whatWeKnow(d.event, { now, advisories: d.advisories, articles, aftershocks: (shocks.data || []).map(rowEvent), pager: d.pager, shakemap: d.shakemap, dyfi: d.dyfi, oaf: d.oaf });
      await sb.from("events").update({ detail: { pager: d.pager, shakemap: d.shakemap, dyfi: d.dyfi, oaf: d.oaf, mechanism: d.mechanism, tectonic: d.tectonic, networks: d.networks }, summary, detail_checked_at: iso(now) }).eq("id", e.id);
    } catch (_) { await sb.from("events").update({ detail_checked_at: iso(now) }).eq("id", e.id); }
  }
  for (let i = 0; i < timeline.length; i += 300) await sb.from("timeline_entries").upsert(timeline.slice(i, i + 300), { onConflict: "id", ignoreDuplicates: true });

  await notify(sb, fresh.filter((e) => now - e.time < 6 * 36e5), now);
  return events.length;
}));

/** Tell followers about new earthquakes: an in-app notification for everyone who matches, and an email for those who asked. */
async function notify(sb: SupabaseClient, fresh: QuakeEvent[], now: number) {
  if (!fresh.length) return;
  const [fo, pr] = await Promise.all([sb.from("follows").select("user_id, follow"), sb.from("notification_prefs").select("*")]);
  const prefs = new Map((pr.data || []).map((p: any) => [p.user_id, p])), rows: any[] = [], mails: { to: string; token: string; title: string; body: string; id: string }[] = [];
  for (const e of fresh) {
    const done = new Set<string>();
    for (const f of fo.data || []) {
      const p: any = prefs.get(f.user_id) || { quiet_below: 4.5 };
      if (done.has(f.user_id) || e.mag < (p.quiet_below ?? 4.5) || !followMatches(f.follow as Follow, e, e.parentId)) continue;
      done.add(f.user_id);
      const title = `M ${e.mag.toFixed(1)} · ${e.place}`, body = `Matches “${(f.follow as Follow).label}”. ${e.reviewStatus === "reviewed" ? "Reviewed." : "Preliminary, may be revised."}`;
      rows.push({ user_id: f.user_id, event_id: e.id, title, body });
      if (p.email && p.email_address) mails.push({ to: p.email_address, token: p.unsubscribe_token, title, body, id: e.id });
    }
  }
  if (rows.length) await sb.from("notifications").upsert(rows, { onConflict: "user_id,event_id", ignoreDuplicates: true });
  const key = Deno.env.get("RESEND_API_KEY"), from = Deno.env.get("ALERT_FROM_EMAIL"), site = Deno.env.get("SITE_URL") || "";
  if (!key || !from) return;                         // email alerts stay off until a sending service is configured
  for (const m of mails.slice(0, 200)) {
    const unsub = `${Deno.env.get("SUPABASE_URL")}/functions/v1/unsubscribe?token=${m.token}`;
    await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to: m.to, subject: `SeismoSphere: ${m.title}`, headers: { "List-Unsubscribe": `<${unsub}>` },
        text: `${m.title}\n${m.body}\n\nCoverage: ${site}live/earthquake/${m.id}\n\nThis is a notice that an earthquake was recorded, sent after the event. It is not a warning. Follow your local authorities.\n\nUnsubscribe: ${unsub}` }) }).catch(() => {});
  }
  void now;
}
