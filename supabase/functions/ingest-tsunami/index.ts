// Ingest official tsunami bulletins from NOAA and attach each to the earthquake it refers to.
// Bulletins are stored and shown as issued; nothing here interprets or extends them.
import { job, getText, rowEvent, iso } from "../_shared/server.ts";
import { TSUNAMI_FEEDS, parseTsunamiAtom } from "../_shared/noaa.ts";
import { advisoryMatches } from "../_shared/intel.ts";

Deno.serve(job("NOAA tsunami", async (sb) => {
  const all = [];
  for (const f of TSUNAMI_FEEDS) all.push(...parseTsunamiAtom(await getText(f.url, 1000), f.source));
  if (!all.length) return 0;
  const since = iso(Math.min(...all.map((a) => a.time)) - 3 * 864e5);
  const ev = await sb.from("events").select("*").gte("origin_time", since).gte("mag", 5).limit(2000);
  const events = (ev.data || []).map(rowEvent), known = new Set(((await sb.from("advisories").select("id").in("id", all.map((a) => a.url))).data || []).map((r: any) => r.id));
  const timeline = [];
  for (const a of all) {
    const e = events.filter((x) => advisoryMatches(a, x)).sort((p, q) => q.mag - p.mag)[0];
    await sb.from("advisories").upsert({ id: a.url, source: a.source, title: a.title, url: a.url, issued_at: iso(a.time), category: a.category ?? null, lat: a.lat ?? null, lon: a.lon ?? null, mag: a.mag ?? null, event_id: e?.id ?? null }, { onConflict: "id" });
    if (e && !known.has(a.url)) timeline.push({ id: `${e.id}:advisory:${a.url}`, event_id: e.id, category: "advisory", title: a.title, source: a.source, url: a.url, published_at: iso(a.time), status: "confirmed" });
  }
  if (timeline.length) await sb.from("timeline_entries").upsert(timeline, { onConflict: "id", ignoreDuplicates: true });
  return all.length;
}));
