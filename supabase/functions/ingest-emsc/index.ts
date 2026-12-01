// Ingest earthquakes from the EMSC and reconcile them with the USGS record, so each
// earthquake appears once and differences between agencies are visible.
import { job, getJson, eventRow, rowEvent, iso } from "../_shared/server.ts";
import { sameEvent, type QuakeEvent } from "../_shared/intel.ts";

Deno.serve(job("EMSC", async (sb) => {
  const now = Date.now(), start = new Date(now - 2 * 864e5).toISOString().slice(0, 19);
  const j = await getJson(`https://www.seismicportal.eu/fdsnws/event/1/query?format=json&minmag=4&limit=400&start=${start}`);
  const emsc: QuakeEvent[] = (j.features || []).map((f: any) => { const p = f.properties, t = Date.parse(p.time);
    return { id: "emsc-" + p.unid, source: "EMSC", mag: p.mag, magType: p.magtype, place: String(p.flynn_region || "").toLowerCase().replace(/\b\p{L}/gu, (c: string) => c.toUpperCase()), lon: p.lon, lat: p.lat,
      depth: Math.abs(p.depth ?? 0), time: t, updated: Date.parse(p.lastupdate) || t, reviewStatus: "automatic", url: `https://www.seismicportal.eu/eventdetails.html?unid=${p.unid}` }; });
  const ours = ((await sb.from("events").select("*").gte("origin_time", iso(now - 2.1 * 864e5)).limit(3000)).data || []).map(rowEvent);
  let n = 0;
  for (const e of emsc) {
    const hit = ours.find((o) => o.source !== "EMSC" && sameEvent(o, e));
    if (hit) {
      const list = (hit.alsoReportedBy || []).filter((x) => x.source !== "EMSC").concat({ source: "EMSC", mag: e.mag, id: e.id });
      if (JSON.stringify(list) !== JSON.stringify(hit.alsoReportedBy || [])) { await sb.from("events").update({ also_reported: list }).eq("id", hit.id); hit.alsoReportedBy = list; n++; }
      await sb.from("events").delete().eq("id", e.id);             // an EMSC-only record becomes redundant once USGS lists the event
    } else if (e.mag >= 4.5) { await sb.from("events").upsert(eventRow(e, now), { onConflict: "id" }); n++; }
  }
  return n;
}));
