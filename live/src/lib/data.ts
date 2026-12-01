// Data access for SeismoSphere Live.
// Two modes share one interface:
//   direct  - the browser reads the public USGS and EMSC services itself (no server needed)
//   backend - a Supabase project runs the ingestion functions and the browser reads its tables
// The mode is decided by docs/live/config.js. All credentials used by ingestion stay on the server.
import { type QuakeEvent, type Article, selectArticles, placeTokens, mergeCatalogs, distKm } from "@intel";
import { fromUsgs, buildDetail, netName, USGS, type EventDetail, type Exposure } from "../../../supabase/functions/_shared/usgs.ts";
export { fromUsgs, netName };
export type { EventDetail, Exposure };

export interface LiveConfig { supabaseUrl?: string; supabaseKey?: string; }
export const CONFIG: LiveConfig = (globalThis as any).SEISMO_LIVE_CONFIG || {};
export const BACKEND = !!(CONFIG.supabaseUrl && CONFIG.supabaseKey);

const EMSC = "https://www.seismicportal.eu";

async function getJson(url: string, timeoutMs = 20000): Promise<any> {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: "no-store" });
    if (!r.ok) throw new Error(`${new URL(url).hostname} answered ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

/** One of the USGS summary feeds, e.g. "2.5_week", "4.5_month", "significant_month", "all_day". */
export async function usgsFeed(name: string): Promise<QuakeEvent[]> {
  const j = await getJson(`${USGS}/earthquakes/feed/v1.0/summary/${name}.geojson`);
  return j.features.filter((f: any) => f.geometry && f.properties.type === "earthquake" && f.properties.mag != null).map(fromUsgs);
}

/** Earthquakes from the EMSC (European-Mediterranean Seismological Centre) in the last two days. */
export async function emscRecent(): Promise<QuakeEvent[]> {
  const start = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 19);
  const j = await getJson(`${EMSC}/fdsnws/event/1/query?format=json&minmag=4&limit=300&start=${start}`);
  return (j.features || []).map((f: any) => {
    const p = f.properties, t = Date.parse(p.time);
    return { id: "emsc-" + p.unid, source: "EMSC", mag: p.mag, magType: p.magtype, place: titleCase(p.flynn_region || ""), lon: p.lon, lat: p.lat, depth: Math.abs(p.depth ?? 0),
      time: t, updated: Date.parse(p.lastupdate) || t, reviewStatus: "automatic", url: `${EMSC}/eventdetails.html?unid=${p.unid}` } as QuakeEvent;
  });
}
const titleCase = (s: string) => s.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());

/** USGS and EMSC combined into one list with each earthquake appearing once. */
export async function loadCatalog(): Promise<{ events: QuakeEvent[]; sources: Record<string, { ok: boolean; error?: string }> }> {
  const sources: Record<string, { ok: boolean; error?: string }> = {};
  const grab = async <T,>(name: string, fn: () => Promise<T>, empty: T): Promise<T> => {
    try { const v = await fn(); sources[name] = { ok: true }; return v; } catch (e: any) { sources[name] = { ok: false, error: e.message || String(e) }; return empty; }
  };
  const [week, month, sig, emsc] = await Promise.all([
    grab("USGS", () => usgsFeed("2.5_week"), [] as QuakeEvent[]), grab("USGS (M4.5+, 30 days)", () => usgsFeed("4.5_month"), [] as QuakeEvent[]),
    grab("USGS significant", () => usgsFeed("significant_month"), [] as QuakeEvent[]), grab("EMSC", emscRecent, [] as QuakeEvent[]),
  ]);
  if (!sources.USGS.ok && !sources["USGS (M4.5+, 30 days)"].ok) throw new Error(sources.USGS.error || "USGS feed unavailable");
  const byId = new Map<string, QuakeEvent>();
  for (const e of [...month, ...week, ...sig]) byId.set(e.id, { ...byId.get(e.id), ...e });
  return { events: mergeCatalogs([...byId.values()], emsc), sources };
}

export async function loadDetail(id: string): Promise<EventDetail> {
  return buildDetail(await getJson(`${USGS}/earthquakes/feed/v1.0/detail/${encodeURIComponent(id)}.geojson`), getJson);
}

/** Earthquakes around an event since it happened (for the aftershock list and charts). */
export async function loadSequence(e: QuakeEvent): Promise<QuakeEvent[]> {
  const radius = Math.round(Math.max(60, 10 ** (0.1238 * e.mag + 0.983))), start = new Date(e.time + 1000).toISOString().slice(0, 19);
  const j = await getJson(`${USGS}/fdsnws/event/1/query?format=geojson&latitude=${e.lat}&longitude=${e.lon}&maxradiuskm=${radius}&starttime=${start}&minmagnitude=2.5&orderby=time-asc&limit=2000`, 30000);
  return j.features.filter((f: any) => f.id !== e.id && f.properties.mag != null).map(fromUsgs).filter((a: QuakeEvent) => a.mag <= e.mag + 0.05);
}

/** M>=5 earthquakes within 250 km since 1976, for the historical context charts. */
export async function loadHistory(e: QuakeEvent): Promise<QuakeEvent[]> {
  const j = await getJson(`${USGS}/fdsnws/event/1/query?format=geojson&latitude=${e.lat}&longitude=${e.lon}&maxradiuskm=250&starttime=1976-01-01&endtime=${new Date(e.time - 1000).toISOString().slice(0, 19)}&minmagnitude=5&orderby=time-asc&limit=5000`, 40000);
  return j.features.filter((f: any) => f.properties.mag != null).map(fromUsgs);
}

// ---- news -------------------------------------------------------------------------
// GDELT is a free index of world news. It asks for at most one request every five seconds,
// so results are cached, and the server version of this lookup should be preferred when it exists.
const newsCache = new Map<string, { at: number; list: Article[] }>();
let lastGdelt = 0;
export async function loadNews(e: QuakeEvent): Promise<{ articles: Article[]; note?: string }> {
  const now = Date.now(), hit = newsCache.get(e.id);
  if (hit && now - hit.at < 15 * 60000) return { articles: hit.list };
  try { const s = JSON.parse(localStorage.getItem("ssl.news." + e.id) || "null"); if (s && now - s.at < 15 * 60000) { newsCache.set(e.id, s); return { articles: s.list }; } } catch { /* storage unavailable */ }
  const toks = placeTokens(e.place).slice(0, 2);
  if (!toks.length) return { articles: [], note: "No place name to search news for." };
  const wait = lastGdelt + 5500 - now; if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGdelt = Date.now();
  const days = Math.min(30, Math.max(1, Math.ceil((now - e.time) / 864e5) + 1));
  const q = encodeURIComponent(`(earthquake OR quake OR tsunami) ${toks.map((t) => `"${t}"`).join(" ")}`);
  let r: Response;
  try { r = await fetch(`https://api.gdeltproject.org/api/v2/doc/doc?query=${q}&mode=artlist&format=json&maxrecords=75&timespan=${days}d&sort=datedesc`); }
  catch { return { articles: [], note: "The news index could not be reached from this browser right now. It limits direct requests; with the SeismoSphere server connected, news is collected there instead." }; }
  if (r.status === 429) return { articles: [], note: "The news index is rate-limited right now. Coverage will appear on the next refresh." };
  if (!r.ok) throw new Error("news index answered " + r.status);
  const text = await r.text(); let j: any = {};
  try { j = JSON.parse(text); } catch { return { articles: [], note: "The news index returned no usable result." }; }
  const raw: Article[] = (j.articles || []).map((a: any) => ({ url: a.url, title: a.title, publisher: a.domain, lang: a.language, country: a.sourcecountry, image: a.socialimage || null,
    time: Date.parse(String(a.seendate).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z")) }));
  const list = selectArticles(raw.filter((a) => a.title && !isNaN(a.time)), e, now);
  const rec = { at: now, list }; newsCache.set(e.id, rec);
  try { localStorage.setItem("ssl.news." + e.id, JSON.stringify(rec)); } catch { /* ignore */ }
  return { articles: list };
}

export { distKm };
