// SeismoSphere Live: event intelligence without a language model.
// Pure functions shared by the browser app and the server functions. Nothing here invents content:
// every statement it produces is assembled from a field of an official record or from an
// attributed headline, and each carries its source.

export type Lifecycle = "new" | "preliminary" | "reviewed" | "developing" | "aftershock_monitoring" | "archived";

export interface QuakeEvent {
  id: string;
  source: string;                 // contributing network, e.g. "us", "ak", "EMSC"
  mag: number;
  magType?: string | null;
  place: string;
  lon: number;
  lat: number;
  depth: number;                  // km
  time: number;                   // origin time, ms since epoch
  updated: number;                // last update of the official record, ms
  reviewStatus: "automatic" | "reviewed" | "deleted" | string;
  tsunamiFlag?: boolean;          // USGS flag: event is in a region where tsunami evaluation applies
  alert?: string | null;          // PAGER alert level (green/yellow/orange/red) if issued
  mmi?: number | null;            // maximum estimated instrumental intensity (ShakeMap)
  cdi?: number | null;            // maximum reported intensity (Did You Feel It)
  felt?: number | null;
  sig?: number | null;            // USGS significance score
  url?: string;
  firstSeen?: number;             // when our system first saw it
  parentId?: string | null;       // mainshock this event is an aftershock of, if matched
  alsoReportedBy?: { source: string; mag: number; id: string }[];
}

export interface TimelineEntry {
  id: string;
  eventId: string;
  category: "detection" | "revision" | "aftershock" | "advisory" | "science" | "news" | "government" | "infrastructure" | "response";
  title: string;
  body?: string;
  source: string;
  url: string;
  time: number;                   // publication time of the underlying record
  status?: "confirmed" | "preliminary" | "reported";
}

export interface Article {
  url: string;
  title: string;
  publisher: string;              // domain
  time: number;
  lang?: string;
  country?: string;
  image?: string | null;
  summary?: string;
  score?: number;
  cluster?: number;
  duplicates?: number;
}

export interface Advisory { source: string; title: string; url: string; time: number; category?: string; lat?: number; lon?: number; mag?: number | null; }

export interface Statement { text: string; source: string; url?: string; kind: "confirmed" | "preliminary" | "reported" | "forecast" | "unknown"; time?: number; }

// ---- geometry -----------------------------------------------------------------
const R = 6371, D2R = Math.PI / 180;
export function distKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const a = Math.sin((lat2 - lat1) * D2R / 2) ** 2 + Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin((lon2 - lon1) * D2R / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

// ---- significance and lifecycle -----------------------------------------------
/** Whether an event gets its own coverage page. Magnitude is one input, not the only one. */
export function isSignificant(e: QuakeEvent): boolean {
  if (["yellow", "orange", "red"].includes(e.alert ?? "") || e.mag >= 6) return true;
  // smaller earthquakes qualify when they are widely felt or strongly shaken, but not below magnitude 4.5
  return e.mag >= 4.5 && ((e.sig ?? 0) >= 600 || (e.felt ?? 0) >= 500 || (e.mmi ?? 0) >= 6.5);
}

/** How long aftershock monitoring stays open, in days (longer for larger events). */
export const monitoringDays = (mag: number) => (mag >= 7.5 ? 60 : mag >= 7 ? 30 : mag >= 6 ? 14 : 5);

/**
 * Monitoring state of our coverage. This describes the coverage, not the earthquake:
 * the shaking itself lasts seconds to minutes and is over long before coverage ends.
 */
export function lifecycle(e: QuakeEvent, now: number): Lifecycle {
  const ageH = (now - e.time) / 36e5, sig = isSignificant(e);
  if (e.reviewStatus !== "reviewed" && ageH < 1) return "new";
  if (sig && ageH < 72) return "developing";
  if (sig && ageH < monitoringDays(e.mag) * 24) return "aftershock_monitoring";
  if (e.reviewStatus !== "reviewed" && ageH < 14 * 24) return "preliminary";
  if (ageH < 7 * 24) return "reviewed";
  return "archived";
}
export const LIFECYCLE_LABEL: Record<Lifecycle, string> = {
  new: "Newly detected", preliminary: "Preliminary", reviewed: "Reviewed", developing: "Developing",
  aftershock_monitoring: "Aftershock monitoring", archived: "Archived",
};

// ---- matching -------------------------------------------------------------------
const gkL = (m: number) => 10 ** (0.1238 * m + 0.983);
const gkT = (m: number) => (m >= 6.5 ? 10 ** (0.032 * m + 2.7389) : 10 ** (0.5409 * m - 0.547));

/** Events that fall inside the standard space-time window after a mainshock (Gardner & Knopoff 1974). */
export function aftershocksOf(main: QuakeEvent, all: QuakeEvent[]): QuakeEvent[] {
  const L = gkL(main.mag), T = gkT(main.mag) * 864e5;
  return all.filter((e) => e.id !== main.id && e.time > main.time && e.time - main.time <= T && e.mag <= main.mag && distKm(main.lon, main.lat, e.lon, e.lat) <= L)
    .sort((a, b) => a.time - b.time);
}

/** The same earthquake reported by two networks: close in time and space, similar size. */
export function sameEvent(a: { time: number; lon: number; lat: number; mag: number }, b: { time: number; lon: number; lat: number; mag: number }): boolean {
  return Math.abs(a.time - b.time) <= 30000 && distKm(a.lon, a.lat, b.lon, b.lat) <= 100 && Math.abs(a.mag - b.mag) <= 1;
}

/** Fold a second catalogue into the first, keeping one record per earthquake. */
export function mergeCatalogs(primary: QuakeEvent[], secondary: QuakeEvent[]): QuakeEvent[] {
  const out = primary.map((e) => ({ ...e })), byMinute = new Map<number, QuakeEvent[]>();
  for (const e of out) { const k = Math.floor(e.time / 60000); for (const kk of [k - 1, k, k + 1]) { if (!byMinute.has(kk)) byMinute.set(kk, []); byMinute.get(kk)!.push(e); } }
  for (const s of secondary) {
    const hit = (byMinute.get(Math.floor(s.time / 60000)) || []).find((p) => sameEvent(p, s));
    if (hit) { (hit.alsoReportedBy ||= []).push({ source: s.source, mag: s.mag, id: s.id }); } else out.push({ ...s });
  }
  return out.sort((a, b) => b.time - a.time);
}

/** Does an advisory bulletin refer to this earthquake? Bulletins carry an epicentre and a preliminary magnitude. */
export function advisoryMatches(a: Advisory, e: QuakeEvent): boolean {
  if (a.lat == null || a.lon == null) return false;
  return a.time >= e.time - 5 * 60000 && a.time <= e.time + 3 * 864e5 && distKm(a.lon, a.lat, e.lon, e.lat) <= 250 && (a.mag == null || Math.abs(a.mag - e.mag) <= 1);
}

// ---- news -----------------------------------------------------------------------
const QUAKE_WORDS = ["earthquake", "quake", "tremor", "temblor", "aftershock", "tsunami", "seism", "sismo", "terremoto", "temblor", "séisme", "erdbeben", "deprem", "gempa", "zemljotres", "землетряс", "地震", "지진", "زلزال", "भूकंप", "lindol", "σεισμ"];
// Outlets with established corrections policies and wire services, used only to rank, never to exclude.
const TIER1 = ["reuters.com", "apnews.com", "bbc.com", "bbc.co.uk", "afp.com", "nhk.or.jp", "aljazeera.com", "theguardian.com", "nytimes.com", "washingtonpost.com", "cbc.ca", "abc.net.au", "dw.com", "france24.com", "npr.org", "kyodonews.net", "usgs.gov", "noaa.gov", "tsunami.gov", "un.org", "reliefweb.int", "ifrc.org"];
const STOP = new Set(["of", "the", "near", "off", "coast", "region", "km", "north", "south", "east", "west", "island", "islands", "sea", "central", "northern", "southern", "eastern", "western", "and", "area"]);

/** Words in an official place description that identify the area ("62 km NNW of Yelizovo, Russia" -> yelizovo, russia). */
export function placeTokens(place: string): string[] {
  const s = place.replace(/^\s*\d+\s*km\s+[NSEW]{1,3}\s+of\s+/i, "").toLowerCase();
  return [...new Set((s.match(/[\p{L}][\p{L}'-]{2,}/gu) || []).filter((w) => !STOP.has(w)))];
}
const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/** Relevance of an article to an event, 0 to 1, from wording, timing and outlet. Below 0.35 is treated as unrelated. */
export function relevance(a: Article, e: QuakeEvent, now: number): number {
  const t = fold(a.title), toks = placeTokens(e.place).map(fold);
  if (a.time < e.time - 10 * 60000 || a.time > e.time + 30 * 864e5) return 0;
  const quake = QUAKE_WORDS.some((w) => t.includes(fold(w)));
  const placeHits = toks.filter((w) => t.includes(w)).length, placeScore = toks.length ? Math.min(1, placeHits / Math.min(2, toks.length)) : 0;
  if (!quake && placeScore < 1) return 0;
  const hours = (a.time - e.time) / 36e5, timing = hours <= 48 ? 1 : hours <= 168 ? 0.7 : 0.4;
  const outlet = TIER1.some((d) => a.publisher.endsWith(d)) ? 1 : 0.5;
  const magHit = new RegExp(`\\b${e.mag.toFixed(1).replace(".", "[.,]")}\\b`).test(a.title) ? 1 : 0;
  const fresh = Math.max(0, 1 - (now - a.time) / (14 * 864e5));
  return Math.min(1, (quake ? 0.3 : 0) + 0.35 * placeScore + 0.1 * timing + 0.1 * outlet + 0.1 * magHit + 0.05 * fresh);
}

const titleKey = (t: string) => new Set(fold(t).replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter((w) => w.length > 3));
const jaccard = (a: Set<string>, b: Set<string>) => { let n = 0; for (const x of a) if (b.has(x)) n++; return n / Math.max(1, a.size + b.size - n); };

/** Group articles that report the same development and keep the best one of each group. */
export function dedupeArticles(list: Article[]): Article[] {
  const keys = list.map((a) => titleKey(a.title)), cluster = new Array(list.length).fill(-1); let n = 0;
  for (let i = 0; i < list.length; i++) {
    if (cluster[i] >= 0) continue;
    cluster[i] = n;
    for (let j = i + 1; j < list.length; j++) if (cluster[j] < 0 && (jaccard(keys[i], keys[j]) >= 0.6 || list[i].url === list[j].url)) cluster[j] = n;
    n++;
  }
  const best: Article[] = [];
  for (let c = 0; c < n; c++) {
    const members = list.filter((_, i) => cluster[i] === c).sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.time - b.time);
    best.push({ ...members[0], cluster: c, duplicates: members.length - 1 });
  }
  return best.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.time - a.time);
}

/** Score, filter and de-duplicate a raw article list for one event. */
export function selectArticles(raw: Article[], e: QuakeEvent, now: number, limit = 20): Article[] {
  return dedupeArticles(raw.map((a) => ({ ...a, score: relevance(a, e, now) })).filter((a) => (a.score ?? 0) >= 0.35)).slice(0, limit);
}

export interface Claim { kind: "deaths" | "injured" | "missing" | "tsunami" | "magnitude" | "damage" | "transport" | "power"; value?: number; text: string; publisher: string; url: string; time: number; }
const NUM = "(\\d{1,3}(?:[,.]\\d{3})*|\\d+)";
const num = (s: string) => parseInt(s.replace(/[,.]/g, ""), 10);

/** Pull checkable claims out of a headline. They are always shown attributed, never as fact. */
export function extractClaims(a: Article): Claim[] {
  const t = a.title, out: Claim[] = [], base = { text: t, publisher: a.publisher, url: a.url, time: a.time };
  let m: RegExpMatchArray | null;
  if ((m = t.match(new RegExp(`(?:at least |more than |over )?${NUM}\\s+(?:people\\s+)?(?:dead|killed|deaths|die[sd]?)`, "i"))) || (m = t.match(new RegExp(`(?:death toll|kills|killed|deaths?)\\D{0,40}?${NUM}`, "i")))) out.push({ kind: "deaths", value: num(m[1]), ...base });
  if ((m = t.match(new RegExp(`${NUM}\\s+(?:people\\s+)?(?:injured|hurt|wounded)`, "i"))) || (m = t.match(new RegExp(`(?:injures?|injuring)\\s+(?:at least |more than )?${NUM}`, "i")))) out.push({ kind: "injured", value: num(m[1]), ...base });
  if ((m = t.match(new RegExp(`${NUM}\\s+(?:people\\s+)?missing`, "i")))) out.push({ kind: "missing", value: num(m[1]), ...base });
  if (/tsunami/i.test(t)) out.push({ kind: "tsunami", ...base });
  if ((m = t.match(/\b(?:magnitude|M)\s?-?\s?(\d\.\d)\b/i)) || (m = t.match(/\b(\d\.\d)[- ]magnitude\b/i))) out.push({ kind: "magnitude", value: parseFloat(m[1]), ...base });
  if (/\b(collaps|destroy|damag|rubble|buildings? down)/i.test(t)) out.push({ kind: "damage", ...base });
  if (/\b(airport|flights?|rail|trains?|highway|roads? closed|bridge|port)\b/i.test(t)) out.push({ kind: "transport", ...base });
  if (/\b(power (?:outage|cut)|blackout|without (?:power|electricity))\b/i.test(t)) out.push({ kind: "power", ...base });
  return out;
}

export interface Conflict { kind: string; note: string; claims: Claim[]; }
/** Where reports disagree on a number, or differ from the official magnitude. */
export function findConflicts(claims: Claim[], e: QuakeEvent): Conflict[] {
  const out: Conflict[] = [];
  for (const kind of ["deaths", "injured", "missing"] as const) {
    const c = claims.filter((x) => x.kind === kind && x.value != null), vals = [...new Set(c.map((x) => x.value))];
    if (vals.length > 1) out.push({ kind, note: `Reports give different figures for ${kind === "deaths" ? "deaths" : kind === "injured" ? "injuries" : "people missing"} (${Math.min(...(vals as number[]))} to ${Math.max(...(vals as number[]))}). Early figures often change; none is confirmed here.`, claims: c.sort((a, b) => b.time - a.time) });
  }
  const mags = claims.filter((x) => x.kind === "magnitude" && x.value != null && Math.abs((x.value as number) - e.mag) >= 0.3);
  if (mags.length) out.push({ kind: "magnitude", note: `Some headlines quote a magnitude different from the current official value (M ${e.mag.toFixed(1)}). Agencies use different methods, and early values are revised.`, claims: mags });
  return out;
}

// ---- aftershocks ---------------------------------------------------------------
/** Generic aftershock expectation (Reasenberg & Jones 1989). Used only when no official forecast exists. */
export function aftershockOutlook(mainMag: number, minMag: number, fromDays: number, toDays: number) {
  const a = -1.67, b = 0.91, c = 0.05, p = 1.08;
  const n = 10 ** (a + b * (mainMag - minMag)) * (((toDays + c) ** (1 - p) - (fromDays + c) ** (1 - p)) / (1 - p));
  return { expected: n, probability: 1 - Math.exp(-n) };
}

// ---- official status helpers ----------------------------------------------------
export interface TsunamiStatus { level: "official" | "flagged" | "unavailable"; text: string; source?: string; url?: string; time?: number; }
/**
 * Tsunami status comes only from official bulletins. With none on record the status is
 * "unavailable", which is not the same as "no threat".
 */
export function tsunamiStatus(e: QuakeEvent, advisories: Advisory[]): TsunamiStatus {
  const mine = advisories.filter((a) => a.time >= e.time - 5 * 60000).sort((a, b) => b.time - a.time)[0];
  if (mine) return { level: "official", text: mine.title, source: mine.source, url: mine.url, time: mine.time };
  if (e.tsunamiFlag) return { level: "flagged", text: "USGS has flagged this event for tsunami evaluation. Check the tsunami warning centres for current bulletins.", source: "USGS", url: "https://www.tsunami.gov/" };
  return { level: "unavailable", text: "Advisory status unavailable", url: "https://www.tsunami.gov/" };
}

const pct = (p: number) => (p < 0.005 ? "<1%" : p > 0.99 ? ">99%" : Math.round(p * 100) + "%");
export const mmiWord = (i: number) => ["not felt", "not felt", "weak", "weak", "light", "moderate", "strong", "very strong", "severe", "violent", "extreme"][Math.max(0, Math.min(10, Math.round(i)))];
export const roman = (i: number) => ["I", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"][Math.max(0, Math.min(10, Math.round(i)))];

export interface KnowContext {
  now: number; advisories: Advisory[]; articles: Article[]; aftershocks: QuakeEvent[];
  pager?: { alert?: string | null; url?: string; time?: number } | null;
  shakemap?: { maxmmi?: number | null; url?: string; time?: number; status?: string } | null;
  dyfi?: { responses?: number | null; maxmmi?: number | null; url?: string } | null;
  oaf?: { text?: string; url?: string; time?: number } | null;
  tectonic?: string | null;
}

/**
 * "What we know so far": statements grouped by how firm they are. Confirmed items come from reviewed
 * official records, preliminary ones from automatic solutions, reported ones from attributed headlines,
 * and forecasts are probabilities. Nothing is written that is not in one of those sources.
 */
export function whatWeKnow(e: QuakeEvent, ctx: KnowContext): { statements: Statement[]; conflicts: Conflict[]; updated: number } {
  const s: Statement[] = [], usgs = e.source.toUpperCase() === "EMSC" ? "EMSC" : "USGS", url = e.url;
  const reviewed = e.reviewStatus === "reviewed", kind = reviewed ? "confirmed" : "preliminary";
  const when = new Date(e.time).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  s.push({ kind, source: usgs, url, time: e.updated, text: `A magnitude ${e.mag.toFixed(1)} earthquake occurred ${e.place.match(/^\d/) ? e.place : "near " + e.place} at ${when}, ${Math.round(e.depth)} km below the surface.${reviewed ? "" : " This is an automatic solution and may be revised."}` });
  for (const o of e.alsoReportedBy || []) s.push({ kind: "preliminary", source: o.source, text: `${o.source} lists the same earthquake at magnitude ${o.mag.toFixed(1)}. Agencies use different stations and methods, so small differences are normal.` });
  if (ctx.shakemap?.maxmmi != null) s.push({ kind: ctx.shakemap.status === "reviewed" ? "confirmed" : "preliminary", source: "USGS ShakeMap", url: ctx.shakemap.url, time: ctx.shakemap.time, text: `Estimated peak shaking intensity is ${roman(ctx.shakemap.maxmmi)} (${mmiWord(ctx.shakemap.maxmmi)}) on the Modified Mercalli scale.` });
  if (ctx.dyfi?.responses) s.push({ kind: "confirmed", source: "USGS Did You Feel It?", url: ctx.dyfi.url, text: `${ctx.dyfi.responses.toLocaleString("en-US")} people have reported feeling it${ctx.dyfi.maxmmi != null ? `, with the strongest reports at intensity ${roman(ctx.dyfi.maxmmi)}` : ""}.` });
  if (ctx.pager?.alert) s.push({ kind: "preliminary", source: "USGS PAGER", url: ctx.pager.url, time: ctx.pager.time, text: `PAGER alert level is ${ctx.pager.alert.toUpperCase()}. This is USGS's rapid estimate of the likely scale of casualties and economic losses, not a count of either.` });
  const ts = tsunamiStatus(e, ctx.advisories);
  s.push(ts.level === "official" ? { kind: "confirmed", source: ts.source!, url: ts.url, time: ts.time, text: `Latest official tsunami bulletin: ${ts.text}.` }
    : ts.level === "flagged" ? { kind: "unknown", source: "USGS", url: ts.url, text: ts.text }
    : { kind: "unknown", source: "SeismoSphere", url: ts.url, text: "Tsunami advisory status unavailable. No official bulletin is on record here, which does not mean there is no threat. Check your national warning centre." });
  const big = ctx.aftershocks.filter((a) => a.mag >= 4.5), top = [...ctx.aftershocks].sort((a, b) => b.mag - a.mag)[0];
  if (ctx.aftershocks.length) s.push({ kind: "confirmed", source: usgs, url, text: `${ctx.aftershocks.length} aftershock${ctx.aftershocks.length === 1 ? "" : "s"} recorded so far${big.length ? `, ${big.length} of magnitude 4.5 or larger` : ""}. The largest was magnitude ${top.mag.toFixed(1)}.` });
  const ageD = Math.max(0, (ctx.now - e.time) / 864e5);
  if (ctx.oaf?.text) s.push({ kind: "forecast", source: "USGS aftershock forecast", url: ctx.oaf.url, time: ctx.oaf.time, text: ctx.oaf.text });
  else if (e.mag >= 5) {
    const m = Math.max(5, Math.floor(e.mag - 1)), w = aftershockOutlook(e.mag, m, ageD, ageD + 7), same = aftershockOutlook(e.mag, e.mag, ageD, ageD + 7);
    s.push({ kind: "forecast", source: "SeismoSphere (generic Reasenberg–Jones model)", text: `In the next 7 days the chance of at least one aftershock of magnitude ${m} or larger is about ${pct(w.probability)}, and of one as large as the mainshock about ${pct(same.probability)}. These are averages for typical sequences and say nothing about exact times or places.` });
  }
  // attributed reports: the newest headline for each kind of claim
  const claims = ctx.articles.flatMap(extractClaims), seen = new Set<string>();
  for (const c of claims.sort((a, b) => b.time - a.time)) {
    if (seen.has(c.kind) || c.kind === "magnitude") continue; seen.add(c.kind);
    s.push({ kind: "reported", source: c.publisher, url: c.url, time: c.time, text: `${c.publisher} reports: “${c.text}”` });
  }
  return { statements: s, conflicts: findConflicts(claims, e), updated: Math.max(e.updated, ...s.map((x) => x.time || 0)) };
}

// ---- follows ---------------------------------------------------------------------
export type Follow =
  | { kind: "event"; id: string; label: string }
  | { kind: "place"; label: string; lon: number; lat: number; radiusKm: number; minMag: number }
  | { kind: "country"; label: string; match: string; minMag: number }
  | { kind: "region"; label: string; regionId: string; minMag: number }
  | { kind: "bbox"; label: string; west: number; south: number; east: number; north: number; minMag: number }
  | { kind: "magnitude"; label: string; minMag: number };

export interface Region { id: string; name: string; west: number; south: number; east: number; north: number; }
export const REGIONS: Region[] = [
  { id: "north-america-west", name: "West Coast, North America", west: -135, south: 30, east: -112, north: 52 },
  { id: "alaska-aleutians", name: "Alaska and Aleutians", west: 165, south: 48, east: -130, north: 72 },
  { id: "central-america-caribbean", name: "Mexico, Central America and Caribbean", west: -118, south: 5, east: -58, north: 30 },
  { id: "south-america", name: "South America", west: -85, south: -58, east: -60, north: 13 },
  { id: "japan-kuril-kamchatka", name: "Japan, Kurils and Kamchatka", west: 127, south: 24, east: 165, north: 60 },
  { id: "southeast-asia", name: "Indonesia and the Philippines", west: 92, south: -12, east: 132, north: 22 },
  { id: "southwest-pacific", name: "New Zealand and Southwest Pacific", west: 140, south: -50, east: -165, north: 0 },
  { id: "himalaya-central-asia", name: "Himalaya and Central Asia", west: 60, south: 20, east: 105, north: 48 },
  { id: "middle-east", name: "Türkiye, Iran and Middle East", west: 24, south: 12, east: 64, north: 44 },
  { id: "mediterranean-europe", name: "Mediterranean and Europe", west: -12, south: 30, east: 30, north: 62 },
  { id: "africa", name: "Africa", west: -20, south: -36, east: 52, north: 30 },
  { id: "mid-ocean", name: "Mid-ocean ridges and remote", west: -180, south: -90, east: 180, north: 90 },
];
export function inBox(lon: number, lat: number, b: { west: number; south: number; east: number; north: number }): boolean {
  if (lat < b.south || lat > b.north) return false;
  return b.west <= b.east ? lon >= b.west && lon <= b.east : lon >= b.west || lon <= b.east;   // boxes may cross the date line
}
/** The first named region containing a point (the catch-all region is last). */
export const regionOf = (lon: number, lat: number): Region => REGIONS.find((r) => inBox(lon, lat, r))!;

export function followMatches(f: Follow, e: QuakeEvent, parentId?: string | null): boolean {
  switch (f.kind) {
    case "event": return e.id === f.id || parentId === f.id || e.parentId === f.id;
    case "place": return e.mag >= f.minMag && distKm(f.lon, f.lat, e.lon, e.lat) <= f.radiusKm;
    case "country": return e.mag >= f.minMag && fold(e.place).includes(fold(f.match));
    case "region": { const r = REGIONS.find((x) => x.id === f.regionId); return !!r && e.mag >= f.minMag && inBox(e.lon, e.lat, r); }
    case "bbox": return e.mag >= f.minMag && inBox(e.lon, e.lat, f);
    case "magnitude": return e.mag >= f.minMag;
  }
}

// ---- plain-language explanations (educational mode) -------------------------------
export const GLOSSARY: Record<string, { term: string; plain: string; source: string; url: string }> = {
  magnitude: { term: "Magnitude", plain: "One number for the energy released at the source. Each whole step is about 32 times more energy. It does not change with where you are.", source: "USGS", url: "https://www.usgs.gov/programs/earthquake-hazards/earthquake-magnitude-energy-release-and-shaking-intensity" },
  intensity: { term: "Intensity (MMI)", plain: "How strong the shaking was at one place, from I (not felt) to X (extreme). It falls with distance and depends on the ground.", source: "USGS", url: "https://www.usgs.gov/programs/earthquake-hazards/modified-mercalli-intensity-scale" },
  depth: { term: "Focal depth", plain: "How far below the surface the rupture started. Shallow earthquakes (under about 70 km) shake the surface harder than deep ones of the same size.", source: "USGS", url: "https://www.usgs.gov/programs/earthquake-hazards/determining-depth-earthquake" },
  review: { term: "Automatic and reviewed", plain: "The first location and size are computed automatically within minutes. A seismologist then checks them, and the values can change.", source: "USGS", url: "https://earthquake.usgs.gov/data/comcat/data-eventterms.php" },
  pager: { term: "PAGER alert", plain: "A rapid USGS estimate of how serious the human and economic impact is likely to be, from green to red. It is an estimate made from shaking and population maps, not a report of what happened.", source: "USGS", url: "https://earthquake.usgs.gov/data/pager/" },
  shakemap: { term: "ShakeMap", plain: "A USGS map of how strongly the ground shook, combining instrument readings with models. Early versions are refined as data arrive.", source: "USGS", url: "https://earthquake.usgs.gov/data/shakemap/" },
  aftershock: { term: "Aftershock", plain: "A smaller earthquake that follows a larger one nearby. Aftershocks become less frequent with time but can continue for weeks or longer.", source: "USGS", url: "https://www.usgs.gov/programs/earthquake-hazards/science/aftershock-forecast-overview" },
  forecast: { term: "Forecast, not prediction", plain: "A forecast gives the chance of earthquakes over a period and area. Nobody can predict the exact time, place and size of an earthquake.", source: "USGS", url: "https://www.usgs.gov/faqs/can-you-predict-earthquakes" },
  tsunami: { term: "Tsunami bulletin", plain: "Warning centres issue bulletins within minutes of a large undersea earthquake. Only they, and local authorities, decide on warnings and evacuations.", source: "NOAA", url: "https://www.tsunami.gov/?page=message_definitions" },
};
