import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import { REGIONS, inBox, isSignificant, lifecycle, tsunamiStatus, type QuakeEvent, type Article, type Advisory } from "@intel";
import { useLive, ago, utc, coords } from "../lib/store";
import { loadDetail, loadNews, BACKEND, type EventDetail } from "../lib/data";
import * as backend from "../lib/backend";
import { GlobeMap } from "../components/GlobeMap";
import { ConnBadge, EventRow, Panel, Mag, StateBadge, AlertBadge, Src, Explain } from "../components/ui";

const WINDOWS = [["1", "Last hour"], ["24", "Last 24 hours"], ["168", "Last 7 days"], ["720", "Last 30 days"]] as const;
const MAGS = [["0", "All magnitudes"], ["2.5", "M 2.5+"], ["4.5", "M 4.5+"], ["5", "M 5+"], ["6", "M 6+"]] as const;
const DEPTHS = [["all", "All depths"], ["shallow", "Shallow (under 70 km)"], ["mid", "Intermediate (70–300 km)"], ["deep", "Deep (over 300 km)"]] as const;

export default function LivePage() {
  const { regionId } = useParams(), nav = useNavigate();
  const { events, loading, error, now, sources, conn, lastOk } = useLive();
  const [qs] = useSearchParams(), boxP = (qs.get("box") || "").split(",").map(Number);
  // a saved custom area from the workspace arrives as ?box=west,south,east,north&name=...
  const region = useMemo(() => boxP.length === 4 && boxP.every((v) => !isNaN(v)) ? { id: "custom", name: qs.get("name") || "Custom area", west: boxP[0], south: boxP[1], east: boxP[2], north: boxP[3] } : REGIONS.find((r) => r.id === regionId) || null, [regionId, qs]);
  const [hours, setHours] = useState(qs.get("hours") || "24"), [minMag, setMinMag] = useState(qs.get("mag") || "2.5"), [depth, setDepth] = useState(qs.get("depth") || "all"), [q, setQ] = useState(""), [sel, setSel] = useState<QuakeEvent | null>(null);

  const inRegion = useMemo(() => (region ? events.filter((e) => inBox(e.lon, e.lat, region)) : events), [events, region]);
  const list = useMemo(() => inRegion.filter((e) => now - e.time <= +hours * 36e5 && e.mag >= +minMag
    && (depth === "all" || (depth === "shallow" ? e.depth < 70 : depth === "mid" ? e.depth >= 70 && e.depth <= 300 : e.depth > 300))
    && (!q.trim() || e.place.toLowerCase().includes(q.trim().toLowerCase()) || e.id.toLowerCase() === q.trim().toLowerCase())), [inRegion, hours, minMag, depth, q, now]);
  const developing = useMemo(() => inRegion.filter((e) => isSignificant(e) && ["new", "developing", "aftershock_monitoring"].includes(lifecycle(e, now))).sort((a, b) => b.mag - a.mag || b.time - a.time).slice(0, 8), [inRegion, now]);

  // overview numbers, all computed from the loaded catalogue
  const stats = useMemo(() => {
    const d1 = inRegion.filter((e) => now - e.time <= 864e5 && e.mag >= 2.5), w = inRegion.filter((e) => now - e.time <= 7 * 864e5 && e.mag >= 2.5);
    const largest = [...d1].sort((a, b) => b.mag - a.mag)[0], avg = w.length / 7;
    return { day: d1.length, m45: d1.filter((e) => e.mag >= 4.5).length, largest, avg, ratio: avg ? d1.length / avg : null };
  }, [inRegion, now]);

  useEffect(() => { if (sel && !list.some((e) => e.id === sel.id)) setSel(null); }, [list, sel]);
  const focus = useMemo(() => sel ? { lon: sel.lon, lat: sel.lat, dist: 1.7 } : region ? { lon: region.west <= region.east ? (region.west + region.east) / 2 : ((region.west + region.east + 360) / 2 + 540) % 360 - 180, lat: (region.south + region.north) / 2, dist: 2.3 } : null, [sel, region]);

  return (<>
    <div className="pagehead">
      <h1>{region ? region.name : "Live earthquake monitor"}</h1>
      <ConnBadge />
      <span className="small dim" style={{ marginLeft: "auto" }}>{Object.entries(sources).map(([k, v]) => <span key={k} title={v.error} style={{ marginLeft: 12, color: v.ok ? undefined : "var(--warn)" }}>{v.ok ? "●" : "○"} {k}</span>)}</span>
    </div>
    <p className="dim" style={{ marginTop: -8, maxWidth: "70ch" }}>Earthquakes as the seismic networks report them, with official advisories and news coverage attached. Early values are automatic and are revised. Nothing here is a warning or an instruction: follow your local authorities.</p>

    <div className="filters" role="search">
      <select aria-label="Region" value={regionId || ""} onChange={(e) => nav(e.target.value ? `/region/${e.target.value}` : "/")}><option value="">Region: whole world</option>{REGIONS.slice(0, -1).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
      <select aria-label="Magnitude" value={minMag} onChange={(e) => setMinMag(e.target.value)}>{MAGS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      <select aria-label="Depth" value={depth} onChange={(e) => setDepth(e.target.value)}>{DEPTHS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      <select aria-label="Time" value={hours} onChange={(e) => setHours(e.target.value)}>{WINDOWS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      <input type="search" placeholder="Search by place or event ID…" aria-label="Search earthquakes" value={q} onChange={(e) => setQ(e.target.value)} />
    </div>

    <section className="panel" aria-label="Activity overview">
      <div className="stats">
        <div><b>{loading ? "–" : stats.day}</b><span>earthquakes M 2.5+ in 24 hours</span></div>
        <div><b>{loading ? "–" : stats.m45}</b><span>of them M 4.5 or larger</span></div>
        <div><b>{stats.largest ? "M " + stats.largest.mag.toFixed(1) : "–"}</b><span>{stats.largest ? <>largest in 24 h · <Link to={`/earthquake/${stats.largest.id}`}>{stats.largest.place}</Link></> : "largest in 24 hours"}</span></div>
        <div><b>{stats.ratio == null ? "–" : (stats.ratio >= 1 ? "+" : "−") + Math.abs(Math.round((stats.ratio - 1) * 100)) + "%"}</b><span>against the 7-day daily average ({stats.avg.toFixed(0)}/day). Day-to-day swings like this are normal.</span></div>
      </div>
    </section>

    <div className="grid cols-main">
      <div className="stack">
        <GlobeMap events={list} selectedId={sel?.id} onSelect={setSel} focus={focus} now={now} />
        <AnimatePresence mode="wait">
          {sel && <motion.div key={sel.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}><Selected e={sel} now={now} /></motion.div>}
        </AnimatePresence>
        <Panel title={`Recently detected · ${list.length} match${list.length === 1 ? "" : "es"}`} right={<span className="small dim">{WINDOWS.find((w) => w[0] === hours)![1].toLowerCase()}</span>}>
          {loading ? <><div className="skeleton" /><div className="skeleton" /><div className="skeleton" /></>
            : error && !events.length ? <p className="empty">The earthquake feeds could not be reached ({error}). The page retries on its own.</p>
            : list.length === 0 ? <p className="empty">No earthquakes match these filters. Widen the time window or lower the magnitude.</p>
            : <ul className="evlist" style={{ maxHeight: 420, overflowY: "auto" }}>{list.slice(0, 150).map((e) => <li key={e.id}><EventRow e={e} now={now} state={lifecycle(e, now)} selected={sel?.id === e.id} onSelect={setSel} /></li>)}</ul>}
        </Panel>
      </div>
      <div className="stack">
        <Panel title="Significant events being followed" right={<span className="small dim">{developing.length || "none"}</span>}>
          {developing.length === 0 ? <p className="empty">{loading ? "Loading…" : "No significant earthquake is in active coverage" + (region ? " in this region." : ".")}</p>
            : <ul className="evlist">{developing.map((e) => <li key={e.id}><Link className="evrow" to={`/earthquake/${e.id}`}><Mag m={e.mag} /><span style={{ minWidth: 0 }}><span className="t">{e.place}</span><span className="s">{ago(e.time, now)} · {Math.round(e.depth)} km deep</span></span><StateBadge state={lifecycle(e, now)} /></Link></li>)}</ul>}
          <div className="body" style={{ borderTop: "1px solid var(--line)" }}><p className="small dim">An event is followed when it is large, widely felt, or carries an official impact alert. Coverage states describe the monitoring, not the earthquake, which lasts seconds to minutes.</p><Explain k="review" /></div>
        </Panel>
        <Advisories events={developing} />
        <News events={developing} />
      </div>
    </div>
    {conn !== "live" && events.length > 0 && <p className="notice warn">The list above was last refreshed {ago(lastOk || 0, now)}. New earthquakes may be missing until the connection recovers.</p>}
  </>);
}

function Selected({ e, now }: { e: QuakeEvent; now: number }) {
  return (
    <section className="panel">
      <div className="body" style={{ display: "grid", gridTemplateColumns: "auto minmax(0,1fr)", gap: 14, alignItems: "center" }}>
        <Mag m={e.mag} big />
        <div><h3>{e.place}</h3><p className="small dim">{utc(e.time)} · {ago(e.time, now)} · {Math.round(e.depth)} km deep · {coords(e.lon, e.lat)}</p>
          <div className="btns" style={{ marginTop: 8 }}><StateBadge state={lifecycle(e, now)} /><AlertBadge alert={e.alert} /><span className="badge">{e.reviewStatus === "reviewed" ? "Reviewed" : "Automatic"}</span>
            <Link className="btn primary" to={`/earthquake/${e.id}`} style={{ marginLeft: "auto" }}>Open coverage</Link></div></div>
      </div>
    </section>
  );
}

/** Official advisories. In direct mode these come from the tsunami links USGS attaches to each event. */
function Advisories({ events }: { events: QuakeEvent[] }) {
  const [rows, setRows] = useState<{ e?: QuakeEvent; a: Advisory }[] | null>(null), [failed, setFailed] = useState(false), ids = events.slice(0, 4).map((e) => e.id).join(",");
  useEffect(() => {
    let dead = false; setFailed(false);
    (async () => {
      if (BACKEND) { const l = await backend.latest(); if (!dead) setRows(l.advisories.map((a) => ({ a }))); return; }
      const ds = await Promise.allSettled(events.slice(0, 4).filter((e) => e.source !== "EMSC").map((e) => loadDetail(e.id)));
      if (dead) return;
      setFailed(ds.some((d) => d.status === "rejected"));
      setRows(ds.flatMap((d) => (d.status === "fulfilled" ? d.value.advisories.slice(0, 1).map((a) => ({ e: d.value.event, a })) : [])));
    })().catch(() => !dead && setFailed(true));
    return () => { dead = true; };
  }, [ids]);
  return (
    <Panel title="Official advisories">
      {rows == null ? <div className="skeleton" /> : rows.length === 0
        ? <p className="empty">Advisory status unavailable for the events in coverage. That is not the same as no threat. Check <a href="https://www.tsunami.gov/" target="_blank" rel="noopener noreferrer">tsunami.gov</a> and your national agency.</p>
        : <ul className="evlist">{rows.map(({ e, a }) => <li key={a.url} style={{ padding: "10px 14px" }}><b>{a.title}</b>{e && <span className="dim"> · M {e.mag.toFixed(1)} {e.place}</span>}<br /><Src name={a.source} url={a.url} time={a.time} /></li>)}</ul>}
      <div className="body" style={{ borderTop: "1px solid var(--line)" }}><p className="small dim">Bulletins are shown as issued by the warning centres. SeismoSphere does not issue warnings or evacuation advice.{failed ? " Some lookups failed and will be retried." : ""}</p><Explain k="tsunami" /></div>
    </Panel>
  );
}

function News({ events }: { events: QuakeEvent[] }) {
  const [rows, setRows] = useState<(Article & { e?: QuakeEvent })[] | null>(null), [note, setNote] = useState(""), ids = events.slice(0, 2).map((e) => e.id).join(",");
  useEffect(() => {
    let dead = false; setRows(null); setNote("");
    (async () => {
      if (BACKEND) { const l = await backend.latest(); if (!dead) setRows(l.articles); return; }
      const out: (Article & { e?: QuakeEvent })[] = [];
      for (const e of events.slice(0, 2)) { const r = await loadNews(e); if (dead) return; if (r.note) setNote(r.note); out.push(...r.articles.slice(0, 4).map((a) => ({ ...a, e }))); setRows([...out]); }
      if (!dead) setRows(out);
    })().catch(() => { if (!dead) { setRows([]); setNote("News coverage could not be loaded right now."); } });
    return () => { dead = true; };
  }, [ids]);
  return (
    <Panel title="Latest earthquake news">
      {rows == null ? <><div className="skeleton" /><div className="skeleton" /></> : rows.length === 0 ? <p className="empty">{note || (events.length ? "No matching coverage found yet for the events being followed." : "News appears here when a significant earthquake is in coverage.")}</p>
        : <ul className="news">{rows.map((a) => <li key={a.url}><div><a className="h" href={a.url} target="_blank" rel="noopener noreferrer">{a.title}</a><span className="src">{a.publisher} · {ago(a.time)}{a.lang && a.lang !== "English" ? ` · in ${a.lang}` : ""}{a.e ? <> · <Link to={`/earthquake/${a.e.id}`}>M {a.e.mag.toFixed(1)} {a.e.place}</Link></> : null}</span></div></li>)}</ul>}
      <div className="body" style={{ borderTop: "1px solid var(--line)" }}><p className="small dim">Headlines are matched to an earthquake by place, timing and wording, then de-duplicated. They are the publishers' own words and are not verified by SeismoSphere.</p></div>
    </Panel>
  );
}
export type { EventDetail };
export { tsunamiStatus };
