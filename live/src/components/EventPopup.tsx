import { useEffect, useMemo, useState } from "react";
import { motion } from "motion/react";
import { whatWeKnow, lifecycle, LIFECYCLE_LABEL, tsunamiStatus, aftershocksOf, roman, mmiWord, monitoringDays, type QuakeEvent, type Article, type Follow } from "@intel";
import { loadDetail, loadNews, loadSequence, netName, type EventDetail } from "../lib/data";

// Small helpers duplicated from the store so the popup can run inside the globe app without the Live shell.
const ago = (t: number) => { const s = Math.max(0, (Date.now() - t) / 1000); return s < 90 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 129600 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " days ago"; };
const utc = (t: number) => new Date(t).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const readFollows = (): Follow[] => { try { return JSON.parse(localStorage.getItem("ssl.follows") || "[]"); } catch { return []; } };
const people = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + " million" : Math.round(n / 1e3).toLocaleString() + ",000");

export interface PopupHooks { liveUrl: string; onExplore?: (lon: number, lat: number) => void; onClose: () => void; }
type Size = "mini" | "normal" | "full";

export function EventPopup({ seed, hooks, initialSize = "normal" }: { seed: QuakeEvent; hooks: PopupHooks; initialSize?: Size }) {
  const [d, setD] = useState<EventDetail | null>(null), [err, setErr] = useState(""), [news, setNews] = useState<Article[] | null>(null), [seq, setSeq] = useState<QuakeEvent[]>([]);
  const [size, setSize] = useState<Size>(initialSize), [following, setFollowing] = useState(() => readFollows().some((f) => f.kind === "event" && f.id === seed.id)), [msg, setMsg] = useState("");
  useEffect(() => {
    let dead = false; setD(null); setErr(""); setNews(null); setSeq([]); setMsg(""); setSize(initialSize);
    setFollowing(readFollows().some((f) => f.kind === "event" && f.id === seed.id));
    loadDetail(seed.id).then((x) => { if (dead) return; setD(x);
      loadSequence(x.event).then((s) => !dead && setSeq(s)).catch(() => {});
      if (x.event.mag >= 5.5) loadNews(x.event).then((r) => !dead && setNews(r.articles)).catch(() => !dead && setNews([])); else setNews([]);
    }).catch((e) => !dead && setErr(e.message || "Details unavailable"));
    return () => { dead = true; };
  }, [seed.id]);

  const e = d?.event || seed, now = Date.now(), state = lifecycle(e, now), after = useMemo(() => aftershocksOf(e, seq), [e, seq]);
  const know = useMemo(() => (d ? whatWeKnow(d.event, { now: Date.now(), advisories: d.advisories, articles: news || [], aftershocks: after, pager: d.pager, shakemap: d.shakemap, dyfi: d.dyfi, oaf: d.oaf }) : null), [d, news, after]);
  const ts = tsunamiStatus(e, d?.advisories || []), exposed = d?.pager?.exposure?.filter((r) => r.mmi >= 6).reduce((a, r) => a + r.population, 0) || 0;
  const monitoring = (now - e.time) / 864e5 < monitoringDays(e.mag);
  const toggleFollow = () => { const f: Follow = { kind: "event", id: e.id, label: `M ${e.mag.toFixed(1)} ${e.place}` }, cur = readFollows(), has = cur.some((x) => x.kind === "event" && x.id === e.id);
    try { localStorage.setItem("ssl.follows", JSON.stringify(has ? cur.filter((x) => !(x.kind === "event" && x.id === e.id)) : [f, ...cur])); setFollowing(!has); setMsg(has ? "Unfollowed" : "Following. Updates appear under the bell in Live."); } catch { setMsg("Could not save in this browser."); } };
  const share = async () => { const url = new URL(hooks.liveUrl, location.href).href, data = { title: `M ${e.mag.toFixed(1)} earthquake, ${e.place}`, url };
    try { if (navigator.share) await navigator.share(data); else { await navigator.clipboard.writeText(url); setMsg("Link copied"); } } catch { setMsg(url); } };

  if (size === "mini") return (
    <motion.div className="ssl sslpop mini" role="dialog" aria-label="Earthquake summary, minimised" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} onClick={() => setSize("normal")}>
      <div className="phead" style={{ borderBottom: 0, alignItems: "center" }}><span className="mag">M {e.mag.toFixed(1)}</span><span style={{ minWidth: 0 }}><b style={{ display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{e.place}</b><span className="small dim">{ago(e.time)} · tap to expand</span></span>
        <span className="x"><button aria-label="Close" onClick={(ev) => { ev.stopPropagation(); hooks.onClose(); }}>×</button></span></div>
    </motion.div>);

  return (
    <motion.div className={`ssl sslpop${size === "full" ? " full" : ""}`} role="dialog" aria-label={`Earthquake: magnitude ${e.mag.toFixed(1)}, ${e.place}`} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2 }}>
      <div className="phead">
        <span className="mag big" style={{ fontSize: 26, padding: "4px 10px" }}>M {e.mag.toFixed(1)}</span>
        <div style={{ minWidth: 0 }}><h3>{e.place}</h3><p className="small dim">{utc(e.time)} · {ago(e.time)}</p></div>
        <span className="x"><button aria-label="Minimise" title="Minimise" onClick={() => setSize("mini")}>–</button><button aria-label={size === "full" ? "Smaller" : "Expand"} title={size === "full" ? "Smaller" : "Expand"} onClick={() => setSize(size === "full" ? "normal" : "full")}>{size === "full" ? "▾" : "▴"}</button><button aria-label="Close" title="Close" onClick={hooks.onClose}>×</button></span>
      </div>
      <div className="pbody">
        <div className="btns"><span className={`badge ${state === "new" || state === "developing" ? "live" : ""}`}><i />{LIFECYCLE_LABEL[state]}</span><span className={`badge ${e.reviewStatus === "reviewed" ? "ok" : "warn"}`}>{e.reviewStatus === "reviewed" ? "Reviewed" : "Preliminary"}</span>{(d?.pager?.alert || e.alert) && <span className="badge">PAGER {d?.pager?.alert || e.alert}</span>}</div>
        <dl className="kv">
          <dt>Epicentre</dt><dd>{Math.abs(e.lat).toFixed(2)}°{e.lat >= 0 ? "N" : "S"}, {Math.abs(e.lon).toFixed(2)}°{e.lon >= 0 ? "E" : "W"}</dd>
          <dt>Focal depth</dt><dd>{Math.round(e.depth)} km</dd>
          <dt>Your time</dt><dd>{new Date(e.time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</dd>
          {d?.shakemap?.maxmmi != null && <><dt>Peak intensity (estimated)</dt><dd>{roman(d.shakemap.maxmmi)} · {mmiWord(d.shakemap.maxmmi)}</dd></>}
          {d?.mechanism && <><dt>Fault motion</dt><dd style={{ fontFamily: "inherit" }}>{d.mechanism.style.split(" (")[0]}</dd></>}
          {exposed > 0 && <><dt>People in strong shaking (VI+), estimated</dt><dd>{people(exposed)}</dd></>}
        </dl>
        {err && <p className="notice warn">Details could not be loaded ({err}). The basic record above is from the live feed.</p>}
        {!d && !err && <><div className="skeleton" style={{ margin: 0 }} /><div className="skeleton" style={{ margin: 0 }} /></>}
        {d?.pager?.cities?.length ? <p className="small dim">Strongest estimated shaking: {d.pager.cities.slice(0, 4).map((c) => `${c.name} (${roman(c.mmi)})`).join(", ")}. <a href={d.pager.url} target="_blank" rel="noopener noreferrer">USGS PAGER</a></p> : null}
        <div><h2>Tsunami</h2><p className={ts.level === "official" ? "" : "dim"} style={{ marginTop: 4 }}>{ts.level === "unavailable" ? "Advisory status unavailable. That is not the same as no threat." : ts.text}{" "}{ts.url && <a href={ts.url} target="_blank" rel="noopener noreferrer">{ts.level === "official" ? ts.source : "tsunami.gov"}</a>}{ts.time ? <span className="dim"> · {ago(ts.time)}</span> : null}</p></div>
        <div><h2>Aftershocks</h2><p className="dim" style={{ marginTop: 4 }}>{after.length ? `${after.length} recorded so far, the largest magnitude ${Math.max(...after.map((a) => a.mag)).toFixed(1)}.` : "None of magnitude 2.5 or larger recorded so far."} {monitoring ? "Monitoring continues." : "Monitoring for this event has ended."}</p></div>
        {know && <div><h2>Latest developments</h2><ul className="plain" style={{ marginTop: 6 }}>{know.statements.filter((s) => s.kind !== "unknown" && !/tsunami bulletin|aftershock/i.test(s.text)).slice(0, size === "full" ? 8 : 3).map((s, i) => (
          <li key={i}><span style={{ font: "600 10.5px var(--cond)", letterSpacing: ".08em", textTransform: "uppercase", color: s.kind === "confirmed" ? "var(--ok)" : s.kind === "preliminary" ? "var(--warn)" : s.kind === "forecast" ? "#b9a4ff" : "var(--link)" }}>{s.kind}</span> {s.text} <span className="src">{s.url ? <a href={s.url} target="_blank" rel="noopener noreferrer">{s.source}</a> : s.source}</span></li>))}</ul></div>}
        <div><h2>News</h2>{news == null ? <div className="skeleton" style={{ margin: "8px 0 0" }} /> : news.length === 0 ? <p className="dim" style={{ marginTop: 4 }}>{e.mag >= 5.5 ? "No matching coverage found yet." : "News is searched for earthquakes of magnitude 5.5 and larger."}</p>
          : <ul className="plain" style={{ marginTop: 6 }}>{news.slice(0, size === "full" ? 6 : 3).map((a) => <li key={a.url}><a href={a.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--fg)" }}>{a.title}</a><br /><span className="src">{a.publisher} · {ago(a.time)}</span></li>)}</ul>}</div>
        <p className="src">Data: {netName(e.source)}{d?.networks?.length ? ` and ${d.networks.length} network solution${d.networks.length > 1 ? "s" : ""}` : ""} · record updated {ago(e.updated || e.time)}</p>
      </div>
      <div className="pfoot">
        <a className="btn primary" href={hooks.liveUrl}>View live coverage</a>
        <div className="btns">
          {hooks.onExplore && <button className="btn" onClick={() => hooks.onExplore!(e.lon, e.lat)}>Explore epicentre</button>}
          <button className={`btn${following ? " on" : ""}`} aria-pressed={following} onClick={toggleFollow}>{following ? "Following" : "Follow event"}</button>
          <button className="btn" onClick={share}>Share</button>
          <a className="btn" href={hooks.liveUrl + "#science"}>Scientific data</a>
        </div>
        {msg && <span className="small dim" role="status" style={{ wordBreak: "break-all" }}>{msg}</span>}
      </div>
    </motion.div>);
}
