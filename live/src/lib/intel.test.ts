import { describe, it, expect } from "vitest";
import { lifecycle, isSignificant, aftershocksOf, mergeCatalogs, selectArticles, extractClaims, findConflicts, tsunamiStatus, whatWeKnow, followMatches, regionOf, advisoryMatches, placeTokens, type QuakeEvent, type Article } from "@intel";

const H = 36e5, now = Date.UTC(2026, 11, 1, 12);
const ev = (o: Partial<QuakeEvent> = {}): QuakeEvent => ({ id: "us1", source: "us", mag: 7.4, place: "295 km ESE of Attu Station, Alaska", lon: 177.15, lat: 51.77, depth: 10, time: now - 30 * H, updated: now - H, reviewStatus: "reviewed", ...o });
const art = (title: string, publisher = "reuters.com", dt = 2 * H, url = "https://x/" + title.length): Article => ({ url, title, publisher, time: now - 30 * H + dt });

describe("lifecycle", () => {
  it("is new while automatic and under an hour old", () => expect(lifecycle(ev({ time: now - 0.5 * H, reviewStatus: "automatic", mag: 4.8 }), now)).toBe("new"));
  it("is developing for a significant event in its first three days", () => expect(lifecycle(ev(), now)).toBe("developing"));
  it("moves to aftershock monitoring, then archive", () => {
    expect(lifecycle(ev({ time: now - 10 * 24 * H }), now)).toBe("aftershock_monitoring");
    expect(lifecycle(ev({ time: now - 90 * 24 * H }), now)).toBe("archived");
  });
  it("keeps small reviewed events out of developing", () => expect(lifecycle(ev({ mag: 4.6, time: now - 5 * H }), now)).toBe("reviewed"));
  it("does not let magnitude alone decide significance", () => {
    expect(isSignificant(ev({ mag: 5.2, alert: "orange" }))).toBe(true);
    expect(isSignificant(ev({ mag: 5.8, alert: "green", sig: 400 }))).toBe(false);
  });
});

describe("matching", () => {
  it("finds aftershocks inside the space-time window only", () => {
    const main = ev(), list = [ev({ id: "a", mag: 5.1, time: main.time + 2 * H, lon: 177.4 }), ev({ id: "b", mag: 5.0, time: main.time + 2 * H, lon: -120, lat: 35 }), ev({ id: "c", mag: 5.0, time: main.time - H })];
    expect(aftershocksOf(main, list).map((e) => e.id)).toEqual(["a"]);
  });
  it("merges the same earthquake from two networks into one record", () => {
    const out = mergeCatalogs([ev()], [ev({ id: "emsc1", source: "EMSC", mag: 7.3, time: ev().time + 4000, lon: 177.3 }), ev({ id: "emsc2", source: "EMSC", mag: 5.2, lon: 20, lat: 38 })]);
    expect(out.length).toBe(2);
    expect(out.find((e) => e.id === "us1")!.alsoReportedBy).toEqual([{ source: "EMSC", mag: 7.3, id: "emsc1" }]);
  });
  it("matches a tsunami bulletin by time, place and size", () => {
    expect(advisoryMatches({ source: "NTWC", title: "x", url: "u", time: ev().time + 6 * 60000, lat: 51.8, lon: 177.0, mag: 7.5 }, ev())).toBe(true);
    expect(advisoryMatches({ source: "PTWC", title: "x", url: "u", time: ev().time + 6 * 60000, lat: 16.4, lon: -93.8, mag: 6.8 }, ev())).toBe(false);
  });
  it("assigns regions, including across the date line", () => {
    expect(regionOf(177.15, 51.77).id).toBe("alaska-aleutians");
    expect(regionOf(139.7, 35.7).id).toBe("japan-kuril-kamchatka");
    expect(regionOf(-30, -40).id).toBe("mid-ocean");
  });
});

describe("news", () => {
  it("reads the place out of an official description", () => expect(placeTokens("62 km NNW of Yelizovo, Russia")).toEqual(["yelizovo", "russia"]));
  it("keeps related articles, drops unrelated and duplicate ones", () => {
    const raw = [art("Magnitude 7.4 earthquake strikes off Alaska's Aleutian Islands"), art("Strong 7.4 magnitude earthquake strikes off Alaska Aleutian Islands", "example.net", 3 * H, "https://y/1"),
      art("Alaska senator announces re-election bid", "apnews.com"), art("Tsunami alert cancelled after Alaska earthquake", "apnews.com", 4 * H, "https://z/2"), art("Earthquake rattles Alaska", "old.com", -5 * H, "https://o/1")];
    const out = selectArticles(raw, ev(), now);
    expect(out.map((a) => a.publisher).sort()).toEqual(["apnews.com", "reuters.com"]);
    expect(out.find((a) => a.publisher === "reuters.com")!.duplicates).toBe(1);
  });
  it("extracts attributed figures and flags disagreement", () => {
    const claims = [art("Alaska earthquake: at least 3 dead, officials say"), art("Death toll from Alaska quake rises to 7", "apnews.com", 9 * H), art("6.9-magnitude quake hits Aleutians", "example.net")].flatMap(extractClaims);
    expect(claims.filter((c) => c.kind === "deaths").map((c) => c.value)).toEqual([3, 7]);
    const conflicts = findConflicts(claims, ev());
    expect(conflicts.map((c) => c.kind)).toEqual(["deaths", "magnitude"]);
    expect(conflicts[0].note).toContain("none is confirmed");
  });
});

describe("public-safety wording", () => {
  it("never reports 'no threat' when no bulletin exists", () => {
    expect(tsunamiStatus(ev(), []).text).toBe("Advisory status unavailable");
    expect(tsunamiStatus(ev({ tsunamiFlag: true }), []).level).toBe("flagged");
    expect(tsunamiStatus(ev(), [{ source: "NTWC", title: "Tsunami Alert Cancellation", url: "u", time: ev().time + H }]).level).toBe("official");
  });
  it("labels every statement with a source and a firmness, and invents no casualty figure", () => {
    const k = whatWeKnow(ev({ reviewStatus: "automatic" }), { now, advisories: [], articles: [art("Alaska earthquake: at least 3 dead, officials say")], aftershocks: [] });
    expect(k.statements.every((s) => s.source && s.kind)).toBe(true);
    expect(k.statements[0].kind).toBe("preliminary");
    const reported = k.statements.filter((s) => /dead/.test(s.text));
    expect(reported.length).toBe(1);
    expect(reported[0].kind).toBe("reported");
    expect(reported[0].text.startsWith("reuters.com reports:")).toBe(true);
    expect(k.statements.find((s) => s.kind === "forecast")!.text).toContain("say nothing about exact times or places");
  });
});

describe("follows", () => {
  it("matches by event, place, region and magnitude", () => {
    expect(followMatches({ kind: "event", id: "us1", label: "" }, ev({ id: "after1", parentId: "us1", mag: 5 }))).toBe(true);
    expect(followMatches({ kind: "place", label: "Tokyo", lon: 139.7, lat: 35.7, radiusKm: 300, minMag: 5 }, ev())).toBe(false);
    expect(followMatches({ kind: "region", label: "", regionId: "alaska-aleutians", minMag: 6 }, ev())).toBe(true);
    expect(followMatches({ kind: "magnitude", label: "", minMag: 7.5 }, ev())).toBe(false);
    expect(followMatches({ kind: "country", label: "", match: "Alaska", minMag: 5 }, ev())).toBe(true);
  });
});
