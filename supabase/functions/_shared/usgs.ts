// Reading USGS earthquake records. Shared by the browser app and the server functions.
import type { QuakeEvent, TimelineEntry, Advisory } from "./intel.ts";

export const USGS = "https://earthquake.usgs.gov";
export type GetJson = (url: string) => Promise<any>;
/** Short stable fingerprint, so the same development always gets the same timeline id. */
export function hash(s: string): string { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }

export function fromUsgs(f: any): QuakeEvent {
  const p = f.properties, [lon, lat, depth] = f.geometry.coordinates;
  return {
    id: f.id, source: p.net || "us", mag: p.mag ?? 0, magType: p.magType, place: p.place || "Unnamed location", lon, lat, depth: depth ?? 0,
    time: p.time, updated: p.updated, reviewStatus: p.status || "automatic", tsunamiFlag: p.tsunami === 1, alert: p.alert, mmi: p.mmi, cdi: p.cdi,
    felt: p.felt, sig: p.sig, url: p.url,
  };
}

export interface Exposure { mmi: number; population: number; }
export interface EventDetail {
  event: QuakeEvent;
  timeline: TimelineEntry[];
  advisories: Advisory[];
  pager?: { alert?: string | null; url: string; time: number; exposure?: Exposure[]; cities?: { name: string; mmi: number; pop: number }[] } | null;
  shakemap?: { maxmmi?: number | null; maxpga?: number | null; maxpgv?: number | null; url: string; time: number; status?: string; image?: string } | null;
  dyfi?: { responses?: number | null; maxmmi?: number | null; url: string } | null;
  oaf?: { text?: string; url: string; time: number; rows?: { label: string; mag: number; probability: number; lo: number; hi: number }[] } | null;
  mechanism?: { style: string; url: string } | null;
  tectonic?: { text: string; url: string } | null;
  networks: { source: string; mag?: number; depth?: number; time: number }[];
}
const NET: Record<string, string> = { us: "USGS National Earthquake Information Center", ak: "Alaska Earthquake Center", at: "National Tsunami Warning Center", pt: "Pacific Tsunami Warning Center", ci: "Caltech/USGS Southern California", nc: "USGS Northern California", uw: "Pacific Northwest Seismic Network", hv: "Hawaiian Volcano Observatory", nn: "Nevada Seismological Laboratory", pr: "Puerto Rico Seismic Network", us_admin: "USGS" };
export const netName = (s: string) => NET[s] || s.toUpperCase();
const numOr = (v: any) => (v == null || v === "" || isNaN(+v) ? null : +v);

function faultStyle(rake: number): string {
  const r = ((rake + 180) % 360 + 360) % 360 - 180;
  if (Math.abs(r) < 30 || Math.abs(r) > 150) return "strike-slip (blocks sliding past each other)";
  return r > 0 ? "reverse or thrust (crust being squeezed)" : "normal (crust being stretched)";
}

/** Turn a USGS detail record into our event, its timeline, advisories and product summaries. */
export async function buildDetail(j: any, getJson: GetJson): Promise<EventDetail> {
  const id: string = j.id;
  const event = fromUsgs(j), pr = j.properties.products || {}, page = event.url || `${USGS}/earthquakes/eventpage/${id}`;
  const first = (k: string) => (pr[k] && pr[k][0]) || null;
  const tl: TimelineEntry[] = [], adv: Advisory[] = [];
  const add = (category: TimelineEntry["category"], title: string, source: string, url: string, time: number, status: TimelineEntry["status"], body?: string) =>
    tl.push({ id: `${id}:${category}:${time}:${hash(title)}`, eventId: id, category, title, source, url, time, status, body });

  const origins: any[] = [...(pr.origin || [])].sort((a, b) => a.updateTime - b.updateTime);
  const networks = origins.map((o) => ({ source: o.source, mag: numOr(o.properties.magnitude) ?? undefined, depth: numOr(o.properties.depth) ?? undefined, time: o.updateTime }));
  add("detection", `Earthquake detected: magnitude ${event.mag.toFixed(1)}, ${Math.round(event.depth)} km deep`, netName(event.source), page, event.time, event.reviewStatus === "reviewed" ? "confirmed" : "preliminary",
    `Origin time ${new Date(event.time).toISOString().replace("T", " ").slice(0, 19)} UTC. ${event.place}.`);
  for (const o of origins) add("science", `${netName(o.source)} solution: magnitude ${numOr(o.properties.magnitude)?.toFixed(1) ?? "?"}, depth ${numOr(o.properties.depth) != null ? Math.round(+o.properties.depth) + " km" : "not given"}`,
    netName(o.source), `${page}/origin/detail`, o.updateTime, /review/i.test(o.properties["review-status"] || "") ? "confirmed" : "preliminary");
  if (event.reviewStatus === "reviewed") add("revision", "Location and magnitude reviewed by a seismologist", netName(event.source), page, event.updated, "confirmed");

  const sm = first("shakemap"); let shakemap: EventDetail["shakemap"] = null;
  if (sm) {
    const img = sm.contents?.["download/intensity.jpg"]?.url;
    shakemap = { maxmmi: numOr(sm.properties.maxmmi), maxpga: numOr(sm.properties.maxpga), maxpgv: numOr(sm.properties.maxpgv), url: `${page}/shakemap`, time: sm.updateTime, status: sm.properties["map-status"], image: img };
    add("science", `ShakeMap published${shakemap.maxmmi != null ? `: peak intensity ${shakemap.maxmmi.toFixed(1)} (MMI)` : ""}`, "USGS ShakeMap", shakemap.url, sm.updateTime, shakemap.status === "reviewed" ? "confirmed" : "preliminary");
  }
  const pg = first("losspager"); let pager: EventDetail["pager"] = null;
  if (pg) {
    pager = { alert: pg.properties.alertlevel, url: `${page}/pager`, time: pg.updateTime };
    add("science", `PAGER impact estimate: alert level ${String(pg.properties.alertlevel || "pending").toUpperCase()}`, "USGS PAGER", pager.url, pg.updateTime, "preliminary", "A rapid model estimate of likely impact, not a report of casualties or damage.");
    const ex = pg.contents?.["json/exposures.json"]?.url, ct = pg.contents?.["json/cities.json"]?.url;
    await Promise.all([
      ex && getJson(ex).then((x) => { const pe = x.population_exposure; if (pe?.mmi) pager!.exposure = pe.mmi.map((m: number, i: number) => ({ mmi: m, population: pe.aggregated_exposure[i] || 0 })).filter((r: Exposure) => r.mmi >= 4 && r.population > 0); }).catch(() => {}),
      ct && getJson(ct).then((x) => { const list = x.all_cities || x.onepager_cities || []; pager!.cities = list.map((c: any) => ({ name: c.name, mmi: c.mmi, pop: c.pop })).sort((a: any, b: any) => b.mmi - a.mmi || b.pop - a.pop).slice(0, 12); }).catch(() => {}),
    ]);
  }
  const dy = first("dyfi"); let dyfi: EventDetail["dyfi"] = null;
  if (dy) { dyfi = { responses: numOr(dy.properties["num-responses"] ?? dy.properties.numResp), maxmmi: numOr(dy.properties.maxmmi), url: `${page}/dyfi` }; add("science", `Felt reports: ${dyfi.responses ?? 0} responses collected`, "USGS Did You Feel It?", dyfi.url, dy.updateTime, "confirmed"); }
  const mt = first("moment-tensor"); let mechanism: EventDetail["mechanism"] = null;
  if (mt) { const rake = numOr(mt.properties["nodal-plane-1-rake"]); if (rake != null) { mechanism = { style: faultStyle(rake), url: `${page}/moment-tensor` }; add("science", `Fault motion determined: ${mechanism.style.split(" (")[0]}`, netName(mt.source), mechanism.url, mt.updateTime, "confirmed"); } }
  if (first("finite-fault")) add("science", "Rupture (finite-fault) model published", "USGS", `${page}/finite-fault`, first("finite-fault").updateTime, "preliminary");
  if (first("ground-failure")) add("science", "Landslide and liquefaction estimate published", "USGS Ground Failure", `${page}/ground-failure`, first("ground-failure").updateTime, "preliminary");

  for (const l of pr["impact-link"] || []) {
    const text = String(l.properties.text || "").replace(/^\d+\s*-\s*/, ""), url = l.properties.url;
    if (!url || !/tsunami/i.test(text + url)) continue;
    const source = l.source === "pt" ? "NOAA Pacific Tsunami Warning Center" : "NOAA National Tsunami Warning Center";
    adv.push({ source, title: text, url, time: l.updateTime });
    add("advisory", text, source, url, l.updateTime, "confirmed");
  }
  const oafP = first("oaf"); let oaf: EventDetail["oaf"] = null;
  if (oafP) {
    oaf = { url: `${page}/oaf`, time: oafP.updateTime };
    const fu = oafP.contents?.["forecast.json"]?.url;
    if (fu) await getJson(fu).then((x) => {
      const rows: NonNullable<EventDetail["oaf"]>["rows"] = [];
      for (const f of x.forecast || []) for (const b of f.bins || []) rows.push({ label: f.label, mag: b.magnitude, probability: b.probability, lo: b.p95minimum, hi: b.p95maximum });
      oaf!.rows = rows;
      const wk = rows.filter((r) => /week/i.test(r.label)), pick = (m: number) => wk.find((r) => r.mag === m);
      const parts = [5, 6, 7].map(pick).filter(Boolean).map((r) => `${r!.probability < 0.01 ? "less than 1" : r!.probability > 0.99 ? "more than 99" : Math.round(r!.probability * 100)}% for magnitude ${r!.mag} or larger`);
      if (parts.length) oaf!.text = `USGS aftershock forecast for the next week: chance of at least one aftershock is ${parts.join(", ")}.`;
    }).catch(() => {});
    add("science", "USGS aftershock forecast issued", "USGS Operational Aftershock Forecast", oaf.url, oafP.updateTime, "confirmed", oaf.text);
  }
  const gt = first("general-text"); let tectonic: EventDetail["tectonic"] = null;
  const html = gt?.contents?.[""]?.bytes;
  if (typeof html === "string") {
    const text = html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
    if (text) tectonic = { text, url: `${page}/region-info` };
  }
  return { event, timeline: tl.sort((a, b) => b.time - a.time), advisories: adv.sort((a, b) => b.time - a.time), pager, shakemap, dyfi, oaf, mechanism, tectonic, networks };
}

