import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { motion } from "motion/react";
import { whatWeKnow, lifecycle, aftershocksOf, tsunamiStatus, roman, mmiWord, aftershockOutlook, distKm, type QuakeEvent, type TimelineEntry, type Article, type Follow } from "@intel";
import { useLive, ago, utc, local, solarTime, coords, people, appUrl, BASE, SITE } from "../lib/store";
import { loadDetail, loadSequence, loadHistory, loadNews, netName, BACKEND, type EventDetail } from "../lib/data";
import * as backend from "../lib/backend";
import { GlobeMap, assets } from "../components/GlobeMap";
import { Mag, StateBadge, AlertBadge, Src, Explain, Panel, Bars, Icon, shareEvent, ConnBadge } from "../components/ui";

const FILTERS = [["all", "All"], ["science", "Scientific updates"], ["news", "News coverage"], ["advisory", "Emergency advisories"], ["aftershock", "Aftershocks"]] as const;
const CAT_LABEL: Record<string, string> = { detection: "Detection", revision: "Revision", science: "Scientific", aftershock: "Aftershock", advisory: "Advisory", news: "News", government: "Government", infrastructure: "Infrastructure", response: "Response" };
const inFilter = (f: string, c: string) => f === "all" || (f === "science" ? ["science", "detection", "revision"].includes(c) : f === "advisory" ? ["advisory", "government", "response", "infrastructure"].includes(c) : c === f);
// Shaking falls with distance. These rings use a published global relation (Allen, Wald & Worden 2012) and are estimates.
function mmiAt(M: number, epi: number, depth: number) { const rh = Math.hypot(epi, depth), rm = -0.209 + 2.042 * Math.exp(M - 5); let I = 2.085 + 1.428 * M - 1.402 * Math.log(Math.sqrt(rh * rh + rm * rm)); if (rh > 50) I += 0.078 * Math.log(rh / 50); return I; }
function ringKm(M: number, depth: number, level: number) { if (mmiAt(M, 0, depth) < level) return 0; let lo = 0, hi = 3000; for (let i = 0; i < 36; i++) { const m = (lo + hi) / 2; if (mmiAt(M, m, depth) >= level) lo = m; else hi = m; } return lo; }
const RING_LEVELS = [{ level: 7.5, color: "#ef3b2c" }, { level: 6.5, color: "#fc8d3c" }, { level: 5.5, color: "#fecc5c" }, { level: 4.5, color: "#c7e96b" }];

export default function EventPage() {
  const id = decodeURIComponent(useParams().eventId || ""), { events, now, follow, unfollow, isFollowing, edu } = useLive();
  const [d, setD] = useState<EventDetail | null>(null), [err, setErr] = useState<string | null>(null), [seq, setSeq] = useState<QuakeEvent[] | null>(null);
  const [news, setNews] = useState<Article[] | null>(null), [newsNote, setNewsNote] = useState(""), [filter, setFilter] = useState("all"), [msg, setMsg] = useState("");
  const [serverTl, setServerTl] = useState<TimelineEntry[]>([]);
  const fromFeed = events.find((e) => e.id === id);

  useEffect(() => {
    let dead = false; setD(null); setErr(null); setSeq(null); setNews(null); setServerTl([]);
    const run = async () => {
      try {
        const b = await backend.eventBundle(id);                       // the permanent archive, when a server exists
        if (b && !dead) { setServerTl(b.timeline); if (b.articles.length) setNews(b.articles); }
        const det = await loadDetail(id);
        if (dead) return; setD(det);
        loadSequence(det.event).then((s) => !dead && setSeq(s)).catch(() => !dead && setSeq([]));
        if (!b?.articles.length) loadNews(det.event).then((r) => { if (!dead) { setNews(r.articles); setNewsNote(r.note || ""); } }).catch(() => { if (!dead) { setNews([]); setNewsNote("News coverage could not be loaded right now."); } });
      } catch (e: any) { if (!dead) setErr(e.message || "Could not load this event."); }
    };
    run(); const t = window.setInterval(run, 120000);          // keep the page current without a reload
    return () => { dead = true; window.clearInterval(t); };
  }, [id]);

  const e = d?.event || fromFeed;
  const after = useMemo(() => (e && seq ? aftershocksOf(e, seq) : []), [e, seq]);
  const know = useMemo(() => (d ? whatWeKnow(d.event, { now, advisories: d.advisories, articles: news || [], aftershocks: after, pager: d.pager, shakemap: d.shakemap, dyfi: d.dyfi, oaf: d.oaf, tectonic: d.tectonic?.text }) : null), [d, news, after, now]);
  const timeline = useMemo(() => {
    if (!d) return [] as TimelineEntry[];
    const t: TimelineEntry[] = [...d.timeline];
    for (const a of after.filter((x) => x.mag >= 4).slice(-60)) t.push({ id: "as:" + a.id, eventId: id, category: "aftershock", title: `Aftershock: magnitude ${a.mag.toFixed(1)}, ${Math.round(distKm(d.event.lon, d.event.lat, a.lon, a.lat))} km from the epicentre`, source: netName(a.source), url: a.url || "", time: a.time, status: a.reviewStatus === "reviewed" ? "confirmed" : "preliminary" });
    for (const n of (news || []).slice(0, 12)) t.push({ id: "n:" + n.url, eventId: id, category: "news", title: n.title, source: n.publisher, url: n.url, time: n.time, status: "reported" });
    const seen = new Set(t.map((x) => x.url + x.title));
    for (const s of serverTl) if (!seen.has(s.url + s.title)) t.push(s);
    return t.sort((a, b) => b.time - a.time);
  }, [d, after, news, serverTl, id]);

  if (err && !e) return <div className="stack"><Link to="/">← Live monitor</Link><p className="notice warn">This earthquake could not be loaded ({err}). It may have been removed by the reporting network, or the service is unreachable. <a href={`https://earthquake.usgs.gov/earthquakes/eventpage/${id}`} target="_blank" rel="noopener noreferrer">Look for it at USGS</a>.</p></div>;
  if (!e) return <div className="stack"><Link to="/">← Live monitor</Link><div className="panel"><div className="skeleton" style={{ height: 40 }} /><div className="skeleton" /><div className="skeleton" /></div></div>;

  const state = lifecycle(e, now), f: Follow = { kind: "event", id: e.id, label: `M ${e.mag.toFixed(1)} ${e.place}` }, following = isFollowing(f), ts = tsunamiStatus(e, d?.advisories || []);
  const rings = RING_LEVELS.map((r) => ({ km: ringKm(e.mag, Math.max(5, e.depth), r.level), color: r.color }));
  const share = BASE + "earthquake/" + encodeURIComponent(e.id);

  return (<>
    <div className="pagehead"><Link to="/">← Live monitor</Link><ConnBadge /></div>
    <motion.section className="panel" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2 }}>
      <div className="ehead">
        <Mag m={e.mag} big />
        <div>
          <h1>{e.place}</h1>
          <p className="dim">{utc(e.time)} · {ago(e.time, now)}</p>
          <p className="small dim">Your time: {local(e.time)} · At the epicentre: {solarTime(e.time, e.lon)} · {coords(e.lon, e.lat)} · {Math.round(e.depth)} km deep{e.magType ? ` · ${e.magType}` : ""}</p>
          <div className="btns" style={{ marginTop: 10 }}>
            <StateBadge state={state} /><span className={`badge ${e.reviewStatus === "reviewed" ? "ok" : "warn"}`}>{e.reviewStatus === "reviewed" ? "Reviewed" : "Preliminary"}</span><AlertBadge alert={d?.pager?.alert ?? e.alert} />
            <span className={`badge ${ts.level === "official" ? "warn" : ""}`} title={ts.text}>Tsunami: {ts.level === "official" ? "official bulletin" : ts.level === "flagged" ? "under evaluation" : "status unavailable"}</span>
          </div>
        </div>
      </div>
      <div className="body" style={{ borderTop: "1px solid var(--line)", display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <button className={`btn${following ? " on" : ""}`} aria-pressed={following} onClick={() => (following ? unfollow(f) : follow(f))}>{Icon.star}{following ? "Following" : "Follow event"}</button>
        <button className="btn" onClick={async () => setMsg(await shareEvent(e, location.origin + share))}>{Icon.share}Share</button>
        <a className="btn" href={appUrl(`#at=${e.lon.toFixed(3)},${e.lat.toFixed(3)}`)}>{Icon.globe}Explore epicentre in 3D</a>
        <a className="btn" href="#science">Scientific data</a>
        {msg && <span className="small dim" role="status">{msg}</span>}
        <span className="small dim" style={{ marginLeft: "auto" }}>Record last updated {ago(e.updated, now)} · <a href={e.url} target="_blank" rel="noopener noreferrer">{netName(e.source)}</a></span>
      </div>
      {state !== "archived" ? null : <div className="body" style={{ borderTop: "1px solid var(--line)" }}><p className="small dim">Live coverage of this earthquake has ended. The timeline, measurements and links below are kept as a permanent record.</p></div>}
      <div style={{ padding: "0 14px 12px" }}><Explain k="magnitude" /><Explain k="depth" /><Explain k="review" /></div>
    </motion.section>

    <Panel title="What we know so far" right={know && <span className="small dim">Updated {ago(know.updated, now)}</span>}>
      {!know ? <><div className="skeleton" /><div className="skeleton" /><div className="skeleton" /></> : (<>
        <div className="know">{know.statements.map((s, i) => (
          <div className="st" key={i}><span className={`k ${s.kind}`}>{s.kind === "unknown" ? "Not known" : s.kind}</span><div><p>{s.text}</p><Src name={s.source} url={s.url} time={s.time} /></div></div>))}</div>
        {know.conflicts.map((c) => (
          <div className="conflict" key={c.kind}><b>Reports differ.</b> {c.note}<ul>{c.claims.slice(0, 5).map((x) => <li key={x.url}><a href={x.url} target="_blank" rel="noopener noreferrer">{x.publisher}</a>: “{x.text}” · {ago(x.time, now)}</li>)}</ul></div>))}
        <div className="body" style={{ borderTop: "1px solid var(--line)" }}>
          <p className="small dim">Assembled automatically from the official records and attributed headlines listed, without a language model. <b>Confirmed</b> means a reviewed official record, <b>preliminary</b> an automatic or model result that may change, <b>reported</b> a publisher's own claim, and <b>forecast</b> a probability. No casualty or damage figure is stated here unless a named source reports it.</p>
          <Explain k="forecast" /><Explain k="pager" />
        </div></>)}
    </Panel>

    <div className="grid cols-main">
      <Panel title="Live coverage timeline" right={<span className="small dim">{timeline.length} entries</span>}>
        <div className="body" style={{ borderBottom: "1px solid var(--line)" }}><div className="chips" role="group" aria-label="Filter timeline">{FILTERS.map(([k, l]) => <button key={k} className="chip" aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}</button>)}</div></div>
        {!d ? <><div className="skeleton" /><div className="skeleton" /></> : (() => {
          const rows = timeline.filter((t) => inFilter(filter, t.category));
          return rows.length === 0 ? <p className="empty">{filter === "advisory" ? "Advisory status unavailable: no official bulletin is attached to this event. That is not the same as no threat." : "Nothing in this category yet."}</p>
            : <ol className="tl">{rows.map((t) => (
              <li key={t.id} className={t.category}><div className="meta"><span className="cat">{CAT_LABEL[t.category] || t.category}</span><span className="mono">{utc(t.time)}</span><span>{ago(t.time, now)}</span>{t.status && <span>{t.status}</span>}</div>
                <p>{t.title}</p>{t.body && <p className="small dim">{t.body}</p>}<Src name={t.source} url={t.url || undefined} /></li>))}</ol>;
        })()}
      </Panel>

      <div className="stack">
        <GlobeMap events={[e]} selectedId={e.id} focus={{ lon: e.lon, lat: e.lat, dist: e.mag >= 7 ? 1.35 : 1.22 }} rings={rings} extra={after} now={now} height={380} />
        <p className="small dim" style={{ marginTop: -8 }}>Rings mark where shaking is estimated to reach intensity VIII, VII, VI and V for an earthquake of this size and depth (Allen, Wald &amp; Worden 2012). They are a first-order estimate. {d?.shakemap ? <a href={d.shakemap.url} target="_blank" rel="noopener noreferrer">See the USGS ShakeMap for measured shaking.</a> : "No ShakeMap has been published for this event."}</p>
        <Panel title="People exposed to shaking">
          {d?.pager?.exposure?.length ? (<>
            <table style={{ margin: "4px 14px 10px", width: "calc(100% - 28px)" }}><thead><tr><th>Intensity</th><th>Shaking</th><th className="n">Estimated population</th></tr></thead>
              <tbody>{[...d.pager.exposure].reverse().map((r) => <tr key={r.mmi}><td>{roman(r.mmi)}</td><td>{mmiWord(r.mmi)}</td><td className="n">{people(r.population)}</td></tr>)}</tbody></table>
            {d.pager.cities?.length ? <p className="small dim" style={{ padding: "0 14px 10px" }}>Strongest estimated shaking in: {d.pager.cities.slice(0, 6).map((c) => `${c.name} (${roman(c.mmi)})`).join(", ")}.</p> : null}
            <div className="body" style={{ borderTop: "1px solid var(--line)" }}><Src name="USGS PAGER" url={d.pager.url} time={d.pager.time} /><p className="small dim">Model estimates of how many people felt each level of shaking. They are not counts of people affected.</p><Explain k="intensity" /></div></>)
            : <p className="empty">{d ? "No official exposure estimate has been published for this earthquake." : "Loading…"}</p>}
        </Panel>
        <Panel title="News coverage" right={news ? <span className="small dim">{news.length} sources</span> : null}>
          {news == null ? <><div className="skeleton" /><div className="skeleton" /></> : news.length === 0 ? <p className="empty">{newsNote || "No matching coverage found yet."}</p>
            : <ul className="news">{news.slice(0, 10).map((a) => (
              <li key={a.url}><div><a className="h" href={a.url} target="_blank" rel="noopener noreferrer">{a.title}</a>
                <span className="src">{a.publisher} · {ago(a.time, now)}{a.lang && a.lang !== "English" ? ` · in ${a.lang} (original headline shown)` : ""}{a.duplicates ? ` · ${a.duplicates} similar report${a.duplicates > 1 ? "s" : ""} merged` : ""}</span></div>
                {a.image && <img src={a.image} alt="" loading="lazy" referrerPolicy="no-referrer" onError={(ev) => { (ev.target as HTMLImageElement).style.display = "none"; }} />}</li>))}</ul>}
          <div className="body" style={{ borderTop: "1px solid var(--line)" }}><p className="small dim">Found through the GDELT news index, matched by place, timing and wording, ranked by relevance, outlet and recency, with repeats merged. Headlines are the publishers' own and are not verified here.</p></div>
        </Panel>
      </div>
    </div>

    <Science d={d} e={e} after={after} seq={seq} now={now} timeline={timeline} edu={edu} />
  </>);
}

function Science({ d, e, after, seq, now, timeline }: { d: EventDetail | null; e: QuakeEvent; after: QuakeEvent[]; seq: QuakeEvent[] | null; now: number; timeline: TimelineEntry[]; edu: boolean }) {
  const [hist, setHist] = useState<QuakeEvent[] | null>(null), [histErr, setHistErr] = useState(false), [open, setOpen] = useState(false), [faults, setFaults] = useState<{ name: string; type: string; km: number }[] | null>(null), [haz, setHaz] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return; let dead = false;
    loadHistory(e).then((h) => !dead && setHist(h)).catch(() => !dead && setHistErr(true));
    assets().then((a: any) => {                                         // nearest mapped faults, from the same data as the globe
      const kx = 111.19 * Math.cos(e.lat * Math.PI / 180), out: { name: string; type: string; km: number }[] = [];
      a.faults.forEach((l: Int16Array, i: number) => { let best = 1e9; for (let k = 0; k + 1 < l.length; k += 2) { let dx = l[k] / 100 - e.lon; if (dx > 180) dx -= 360; if (dx < -180) dx += 360; const dd = Math.hypot(dx * kx, (l[k + 1] / 100 - e.lat) * 111.19); if (dd < best) best = dd; } if (best < 200) out.push({ name: a.faultMeta.faults[i][0] || "Unnamed fault", type: a.faultMeta.classes[a.faultMeta.faults[i][1]], km: best }); });
      if (!dead) setFaults(out.sort((x, y) => x.km - y.km).slice(0, 6));
    }).catch(() => !dead && setFaults([]));
    (async () => {                                                      // long-term chance from the SeismoSphere forecast model
      const [mod, meta, buf] = await Promise.all([import(/* @vite-ignore */ `${SITE}app/src/hazard.js?v=12`), fetch(`${SITE}app/data/model.json`).then((r) => r.json()), fetch(`${SITE}app/data/forecast.bin`).then((r) => r.arrayBuffer())]);
      const fc = new mod.Forecast(meta, buf), p = (m: number) => mod.prob(fc.pointRate("model", e.lon, e.lat, m, 100), 30), f = (x: number) => (x < 0.005 ? "under 1%" : x > 0.99 ? "over 99%" : Math.round(x * 100) + "%");
      if (!dead) setHaz(`Long-term chance of at least one earthquake within 100 km in the next 30 years: ${f(p(6))} for magnitude 6 or larger and ${f(p(7))} for magnitude 7 or larger.`);
    })().catch(() => !dead && setHaz(""));
    return () => { dead = true; };
  }, [open, e.id]);

  const days = Math.max(1, Math.min(30, Math.ceil((now - e.time) / 864e5))), perDay = Array.from({ length: days }, (_, i) => ({ x: "d" + (i + 1), y: after.filter((a) => Math.floor((a.time - e.time) / 864e5) === i).length }));
  const magBins = [2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7].map((m) => ({ x: m.toFixed(1), y: after.filter((a) => a.mag >= m && a.mag < m + 0.5).length }));
  const depBins = [0, 10, 20, 35, 50, 70, 100, 150, 300].map((z, i, arr) => ({ x: z + (i === arr.length - 1 ? "+" : ""), y: after.filter((a) => a.depth >= z && a.depth < (arr[i + 1] ?? 1e9)).length }));
  const years = hist ? Array.from({ length: new Date(e.time).getUTCFullYear() - 1976 + 1 }, (_, i) => ({ x: String(1976 + i), y: hist.filter((h) => new Date(h.time).getUTCFullYear() === 1976 + i).length })) : [];
  const ageD = (now - e.time) / 864e5;
  const download = (name: string, text: string, type: string) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); };
  const all = [e, ...after];
  const csv = () => download(`seismosphere_${e.id}_sequence.csv`, ["id,time_utc,latitude,longitude,depth_km,magnitude,mag_type,status,source,place", ...all.map((q) => [q.id, new Date(q.time).toISOString(), q.lat, q.lon, q.depth, q.mag, q.magType || "", q.reviewStatus, q.source, JSON.stringify(q.place)].join(","))].join("\n"), "text/csv");
  const geo = () => download(`seismosphere_${e.id}_sequence.geojson`, JSON.stringify({ type: "FeatureCollection", metadata: { mainshock: e.id, generated: new Date().toISOString(), source: "USGS ComCat via SeismoSphere Live" }, features: all.map((q) => ({ type: "Feature", id: q.id, geometry: { type: "Point", coordinates: [q.lon, q.lat, q.depth] }, properties: { mag: q.mag, time: q.time, place: q.place, status: q.reviewStatus, source: q.source } })) }), "application/geo+json");
  const tlCsv = () => download(`seismosphere_${e.id}_timeline.csv`, ["time_utc,category,status,title,source,url", ...timeline.map((t) => [new Date(t.time).toISOString(), t.category, t.status || "", JSON.stringify(t.title), JSON.stringify(t.source), t.url].join(","))].join("\n"), "text/csv");

  return (
    <section className="panel" id="science">
      <details className="sci" onToggle={(ev) => setOpen((ev.target as HTMLDetailsElement).open)}>
        <summary>Scientific analysis and data</summary>
        <div className="stack" style={{ paddingTop: 14 }}>
          <div className="grid cols-2">
            <div><h2>Aftershocks per day</h2>{seq == null ? <div className="skeleton" /> : after.length ? <Bars data={perDay} label="Aftershocks per day since the mainshock" color="#f2b84b" /> : <p className="empty">No aftershocks of magnitude 2.5 or larger are on record yet.</p>}<Explain k="aftershock" /></div>
            <div><h2>Aftershock magnitudes</h2>{after.length ? <Bars data={magBins} label="Number of aftershocks by magnitude" /> : <p className="empty">–</p>}</div>
            <div><h2>Aftershock depths (km)</h2>{after.length ? <Bars data={depBins} label="Number of aftershocks by depth" color="#b9a4ff" /> : <p className="empty">–</p>}</div>
            <div><h2>M ≥ 5 earthquakes within 250 km, by year</h2>{hist == null ? (histErr ? <p className="empty">Historical data could not be loaded.</p> : <div className="skeleton" />) : hist.length ? <Bars data={years} label="Earthquakes of magnitude 5 or larger within 250 km per year since 1976" color="#5fd38d" /> : <p className="empty">No magnitude 5+ earthquake within 250 km since 1976.</p>}
              {hist && hist.length > 0 && <p className="small dim">{hist.length} in {new Date(e.time).getUTCFullYear() - 1976} years. The largest was M {Math.max(...hist.map((h) => h.mag)).toFixed(1)}.</p>}</div>
          </div>
          <div className="grid cols-2">
            <div><h2>Ground motion</h2>
              {d?.shakemap || d?.dyfi ? <dl className="kv" style={{ marginTop: 8 }}>
                {d?.shakemap?.maxmmi != null && <><dt>Peak estimated intensity (ShakeMap)</dt><dd>{roman(d.shakemap.maxmmi)} · {d.shakemap.maxmmi.toFixed(1)}</dd></>}
                {d?.shakemap?.maxpga != null && <><dt>Peak ground acceleration</dt><dd>{d.shakemap.maxpga.toFixed(1)} %g</dd></>}
                {d?.shakemap?.maxpgv != null && <><dt>Peak ground velocity</dt><dd>{d.shakemap.maxpgv.toFixed(1)} cm/s</dd></>}
                {d?.dyfi?.responses != null && <><dt>Felt reports</dt><dd>{d.dyfi.responses.toLocaleString()}</dd></>}
                {d?.dyfi?.maxmmi != null && <><dt>Strongest reported intensity</dt><dd>{roman(d.dyfi.maxmmi)}</dd></>}
              </dl> : <p className="empty">No ground-motion products have been published for this event.</p>}
              {d?.shakemap && <p style={{ marginTop: 6 }}><Src name="USGS ShakeMap" url={d.shakemap.url} time={d.shakemap.time} /></p>}<Explain k="shakemap" />
              {d?.mechanism && <p className="small" style={{ marginTop: 10 }}>Fault motion: {d.mechanism.style}. <Src name="moment tensor" url={d.mechanism.url} /></p>}
              {d?.networks?.length ? <table style={{ marginTop: 10 }}><thead><tr><th>Network solution</th><th className="n">Mag.</th><th className="n">Depth</th></tr></thead><tbody>{d.networks.map((n, i) => <tr key={i}><td>{netName(n.source)}</td><td className="n">{n.mag?.toFixed(1) ?? "–"}</td><td className="n">{n.depth != null ? Math.round(n.depth) + " km" : "–"}</td></tr>)}</tbody></table> : null}
            </div>
            <div><h2>Nearby mapped faults</h2>
              {faults == null ? <div className="skeleton" /> : faults.length ? <table style={{ marginTop: 6 }}><thead><tr><th>Fault</th><th>Type</th><th className="n">Distance</th></tr></thead><tbody>{faults.map((f, i) => <tr key={i}><td>{f.name}</td><td>{f.type}</td><td className="n">{Math.round(f.km)} km</td></tr>)}</tbody></table> : <p className="empty">No mapped active fault within 200 km in the GEM database. Unmapped faults exist almost everywhere.</p>}
              <p className="small dim" style={{ marginTop: 6 }}>GEM Global Active Faults. Proximity does not show which fault ruptured.</p>
              {d?.tectonic && <><h2 style={{ marginTop: 14 }}>Tectonic setting</h2><p className="small" style={{ marginTop: 6 }}>{d.tectonic.text.slice(0, 900)}{d.tectonic.text.length > 900 ? "…" : ""}</p><Src name="USGS tectonic summary" url={d.tectonic.url} /></>}
            </div>
          </div>
          <div><h2>Probabilities, with their uncertainty</h2>
            {d?.oaf?.rows?.length ? (<><table style={{ marginTop: 6 }}><thead><tr><th>Period</th><th className="n">Magnitude</th><th className="n">Chance of one or more</th><th className="n">Likely number (95% range)</th></tr></thead>
              <tbody>{d.oaf.rows.filter((r) => /week|month/i.test(r.label) && r.mag >= 5).map((r, i) => <tr key={i}><td>{r.label}</td><td className="n">M ≥ {r.mag}</td><td className="n">{r.probability < 0.01 ? "<1%" : r.probability > 0.99 ? ">99%" : Math.round(r.probability * 100) + "%"}</td><td className="n">{r.lo}–{r.hi}</td></tr>)}</tbody></table>
              <Src name="USGS operational aftershock forecast" url={d.oaf.url} time={d.oaf.time} /></>)
              : e.mag >= 5 ? (<><table style={{ marginTop: 6 }}><thead><tr><th>Next</th><th className="n">Magnitude</th><th className="n">Chance of one or more</th></tr></thead>
                <tbody>{[[1, "24 hours"], [7, "7 days"], [30, "30 days"]].flatMap(([n, l]) => [5, 6].filter((m) => m <= e.mag).map((m) => { const o = aftershockOutlook(e.mag, m, ageD, ageD + (n as number)); return <tr key={l + "-" + m}><td>{l}</td><td className="n">M ≥ {m}</td><td className="n">{o.probability < 0.01 ? "<1%" : o.probability > 0.99 ? ">99%" : Math.round(o.probability * 100) + "%"}</td></tr>; }))}</tbody></table>
                <p className="small dim">No official forecast is published for this event. These figures use generic parameters (Reasenberg &amp; Jones 1989); real sequences differ by a factor of several.</p></>) : <p className="empty">Aftershock probabilities are given for earthquakes of magnitude 5 and larger.</p>}
            {haz == null ? <div className="skeleton" /> : haz ? <p className="small" style={{ marginTop: 10 }}>{haz} <span className="dim">From the SeismoSphere forecast model. Rates for large magnitudes are extrapolated and uncertain by a factor of two or more. This is a long-term average, not a statement about when an earthquake will happen.</span></p> : null}
            <Explain k="forecast" />
          </div>
          <div><h2>Download</h2><div className="btns" style={{ marginTop: 8 }}><button className="btn" onClick={csv}>Sequence (CSV)</button><button className="btn" onClick={geo}>Sequence (GeoJSON)</button><button className="btn" onClick={tlCsv}>Timeline (CSV)</button>
            <a className="btn" href={`https://earthquake.usgs.gov/fdsnws/event/1/query?eventid=${e.id}&format=quakeml`} target="_blank" rel="noopener noreferrer">QuakeML at USGS</a></div>
            <p className="small dim" style={{ marginTop: 6 }}>Mainshock and {after.length} aftershock{after.length === 1 ? "" : "s"} of magnitude 2.5 or larger. Earthquake data: USGS, public domain.</p></div>
        </div>
      </details>
    </section>
  );
}
