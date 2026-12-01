import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "fs";
import { parseTsunamiAtom } from "../../../supabase/functions/_shared/noaa.ts";
import { advisoryMatches, type QuakeEvent } from "@intel";

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom" xmlns:geo="http://www.w3.org/2003/01/geo/wgs84_pos#">
<id>urn:uuid:1</id><title>        TSUNAMI INFORMATION STATEMENT NUMBER   1        </title><updated>2026-11-30T13:45:59Z</updated>
<entry><title>CHIAPAS  MEXICO</title><updated>2026-11-30T13:45:59Z</updated><geo:lat>16.367</geo:lat><geo:long>-93.758</geo:long>
<summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><strong>Category:</strong> Information<br/><strong>Bulletin Issue Time: </strong> 2026.11.30 13:45:59 UTC <br/><strong>Preliminary Magnitude: </strong>6.8(Mwp)<br/><strong>Lat/Lon: </strong>16.367 / -93.758<br/><strong>Affected Region: </strong>CHIAPAS  MEXICO<br/><strong>Definition: </strong><a href="https://www.tsunami.gov/events/PHEB/2026/11/30/26334002/1/WEGM42/WEGM42.txt">View bulletin</a></div></summary></entry></feed>`;

describe("NOAA tsunami feed", () => {
  it("reads a bulletin with its place, magnitude, time and link", () => {
    const [a] = parseTsunamiAtom(SAMPLE, "NOAA Pacific Tsunami Warning Center");
    expect(a.title).toBe("Tsunami Information Statement for Chiapas Mexico");
    expect(a.url).toBe("https://www.tsunami.gov/events/PHEB/2026/11/30/26334002/1/WEGM42/WEGM42.txt");
    expect(a.mag).toBe(6.8); expect(a.lat).toBeCloseTo(16.367); expect(a.lon).toBeCloseTo(-93.758);
    expect(new Date(a.time).toISOString()).toBe("2026-11-30T13:45:59.000Z");
  });
  it("matches the bulletin to the right earthquake only", () => {
    const [a] = parseTsunamiAtom(SAMPLE, "PTWC");
    const mexico: QuakeEvent = { id: "m", source: "us", mag: 6.8, place: "4 km ESE of Nueva Palestina, Mexico", lon: -93.8, lat: 16.4, depth: 139, time: Date.parse("2026-11-30T13:38:00Z"), updated: 0, reviewStatus: "reviewed" };
    expect(advisoryMatches(a, mexico)).toBe(true);
    expect(advisoryMatches(a, { ...mexico, lon: 177.1, lat: 51.8 })).toBe(false);
  });
  it("parses the live feeds captured from tsunami.gov", () => {
    for (const f of ["PAAQAtom.xml", "PHEBAtom.xml"]) {
      const p = "/tmp/claude-0/-home-user-feura/1630907f-857a-54d5-add9-dd171c2dfed4/scratchpad/probe/" + f;
      if (!existsSync(p)) continue;
      const list = parseTsunamiAtom(readFileSync(p, "utf8"), "NOAA");
      expect(list.length).toBeGreaterThan(0);
      for (const a of list) { expect(a.url).toMatch(/^https:\/\/www\.tsunami\.gov\//); expect(isNaN(a.time)).toBe(false); expect(a.title.length).toBeGreaterThan(8); }
    }
  });
});
