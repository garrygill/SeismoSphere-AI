// Reading the NOAA tsunami warning centres' Atom feeds (National and Pacific centres).
import type { Advisory } from "./intel.ts";

export const TSUNAMI_FEEDS = [
  { url: "https://www.tsunami.gov/events/xml/PAAQAtom.xml", source: "NOAA National Tsunami Warning Center" },
  { url: "https://www.tsunami.gov/events/xml/PHEBAtom.xml", source: "NOAA Pacific Tsunami Warning Center" },
];
const tag = (xml: string, name: string) => { const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i")); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim() : ""; };
const clean = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const field = (html: string, label: string) => { const m = html.match(new RegExp(`${label}:?\\s*</(?:strong|b)>\\s*([^<]+)`, "i")); return m ? m[1].trim() : ""; };

/** One Advisory per bulletin in a feed. The bulletin's own headline and category are kept as issued. */
export function parseTsunamiAtom(xml: string, source: string): Advisory[] {
  const head = xml.split(/<entry[\s>]/i)[0], bulletin = clean(tag(head, "title")), out: Advisory[] = [];
  for (const raw of xml.split(/<entry[\s>]/i).slice(1)) {
    const e = raw.split(/<\/entry>/i)[0], summary = tag(e, "summary"), place = clean(tag(e, "title"));
    const time = Date.parse(tag(e, "updated")), link = summary.match(/href="([^"]+\.txt)"/i) || e.match(/<link[^>]+href="([^"]+)"/i);
    const lat = parseFloat(tag(e, "geo:lat")), lon = parseFloat(tag(e, "geo:long")), mag = parseFloat(field(summary, "Preliminary Magnitude")), category = field(summary, "Category");
    if (isNaN(time) || !link) continue;
    const title = [bulletin ? bulletin.replace(/\s+NUMBER\s+\d+/i, "").replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase()) : "Tsunami bulletin", category && !new RegExp(category, "i").test(bulletin) ? `(${category})` : "", place ? `for ${place.replace(/\s+/g, " ").replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase())}` : ""].filter(Boolean).join(" ");
    out.push({ source, title, url: link[1].trim(), time, category: category || undefined, lat: isNaN(lat) ? undefined : lat, lon: isNaN(lon) ? undefined : lon, mag: isNaN(mag) ? null : mag });
  }
  return out;
}
