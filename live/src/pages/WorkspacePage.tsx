import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { REGIONS, inBox, type QuakeEvent } from "@intel";
import { useAuth } from "../lib/auth";
import { supabase } from "../lib/backend";
import { useLive } from "../lib/store";
import { Panel } from "../components/ui";

interface Box { west: number; south: number; east: number; north: number; }
interface Item { id: string; kind: "region" | "view"; name: string; data: any; created_at: string; }
const boxQuery = (name: string, b: Box) => `/?box=${b.west},${b.south},${b.east},${b.north}&name=${encodeURIComponent(name)}`;
const viewQuery = (v: any) => `/?mag=${v.mag}&hours=${v.hours}&depth=${v.depth}`;

/** Personal research workspace: saved regions and map views, side-by-side statistics and exports. Needs an account. */
export default function WorkspacePage() {
  const { account } = useAuth(), { events, now, lastOk } = useLive();
  const [items, setItems] = useState<Item[] | null>(null), [err, setErr] = useState(""), [name, setName] = useState(""), [preset, setPreset] = useState(REGIONS[0].id), [custom, setCustom] = useState(false);
  const [box, setBox] = useState({ west: "", south: "", east: "", north: "" }), [view, setView] = useState({ name: "", mag: "4.5", hours: "168", depth: "all" }), [msg, setMsg] = useState("");
  const reload = () => supabase().from("saved_items").select("*").order("created_at", { ascending: false }).then((r) => { if (r.error) setErr(r.error.message); else setItems(r.data as Item[]); });
  useEffect(() => { reload(); }, [account?.id]);
  const regions = (items || []).filter((i) => i.kind === "region"), views = (items || []).filter((i) => i.kind === "view");

  async function addRegion() {
    setMsg("");
    let b: Box;
    if (custom) { const v = [box.west, box.south, box.east, box.north].map(Number); if (Object.values(box).some((x) => x === "") || v.some(isNaN) || v[1] >= v[3] || Math.abs(v[1]) > 90 || Math.abs(v[3]) > 90 || Math.abs(v[0]) > 180 || Math.abs(v[2]) > 180) return setMsg("Enter west and east longitude (−180 to 180) and south and north latitude (−90 to 90), with south below north."); b = { west: v[0], south: v[1], east: v[2], north: v[3] }; }
    else { const r = REGIONS.find((x) => x.id === preset)!; b = { west: r.west, south: r.south, east: r.east, north: r.north }; }
    const label = name.trim() || (custom ? "Custom area" : REGIONS.find((x) => x.id === preset)!.name);
    const r = await supabase().from("saved_items").insert({ user_id: account!.id, kind: "region", name: label.slice(0, 80), data: b });
    if (r.error) return setMsg(r.error.message); setName(""); reload();
  }
  async function addView() {
    const r = await supabase().from("saved_items").insert({ user_id: account!.id, kind: "view", name: (view.name.trim() || `M ${view.mag}+, last ${+view.hours / 24} days`).slice(0, 80), data: { mag: view.mag, hours: view.hours, depth: view.depth } });
    if (r.error) return setMsg(r.error.message); setView({ ...view, name: "" }); reload();
  }
  const remove = async (id: string) => { await supabase().from("saved_items").delete().eq("id", id); reload(); };

  const stats = useMemo(() => regions.map((r) => {
    const inside = events.filter((e) => inBox(e.lon, e.lat, r.data as Box)), within = (h: number, m: number) => inside.filter((e) => now - e.time <= h * 36e5 && e.mag >= m);
    const month = within(720, 4.5), top = [...month].sort((a, b) => b.mag - a.mag)[0];
    return { r, inside, d: within(24, 2.5).length, w: within(168, 2.5).length, m45: month.length, top, depth: month.length ? month.reduce((s, e) => s + e.depth, 0) / month.length : null };
  }), [regions, events, now]);
  const download = (file: string, text: string, type: string) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = file; document.body.appendChild(a); a.click(); a.remove(); };
  const csv = (label: string, list: QuakeEvent[]) => download(`seismosphere_${label.replace(/\W+/g, "_")}.csv`, ["id,time_utc,latitude,longitude,depth_km,magnitude,status,source,place", ...list.map((q) => [q.id, new Date(q.time).toISOString(), q.lat, q.lon, q.depth, q.mag, q.reviewStatus, q.source, JSON.stringify(q.place)].join(","))].join("\n"), "text/csv");
  const geo = (label: string, list: QuakeEvent[]) => download(`seismosphere_${label.replace(/\W+/g, "_")}.geojson`, JSON.stringify({ type: "FeatureCollection", metadata: { region: label, generated: new Date().toISOString(), source: "USGS and EMSC via SeismoSphere Live" }, features: list.map((q) => ({ type: "Feature", id: q.id, geometry: { type: "Point", coordinates: [q.lon, q.lat, q.depth] }, properties: { mag: q.mag, time: q.time, place: q.place, status: q.reviewStatus, source: q.source } })) }), "application/geo+json");

  return (<>
    <div className="pagehead"><h1>Research workspace</h1><span className="small dim">Saved to your account</span></div>
    {err && <p className="notice warn">Your saved items could not be loaded ({err}).</p>}
    <Panel title="Compare your saved regions" right={<span className="small dim">{lastOk ? `catalogue as of ${new Date(lastOk).toISOString().slice(11, 16)} UTC` : ""}</span>}>
      {items == null ? <div className="skeleton" /> : regions.length === 0 ? <p className="empty">Save a region below to see its activity here, side by side with others.</p> : (
        <div style={{ overflowX: "auto" }}><table style={{ margin: "6px 14px 12px", width: "calc(100% - 28px)", minWidth: 640 }}>
          <thead><tr><th>Region</th><th className="n">24 h</th><th className="n">7 days</th><th className="n">M 4.5+, 30 days</th><th className="n">Largest, 30 days</th><th className="n">Mean depth</th><th></th></tr></thead>
          <tbody>{stats.map(({ r, inside, d, w, m45, top, depth }) => (
            <tr key={r.id}><td><Link to={boxQuery(r.name, r.data)}>{r.name}</Link></td><td className="n">{d}</td><td className="n">{w}</td><td className="n">{m45}</td>
              <td className="n">{top ? <Link to={`/earthquake/${top.id}`}>M {top.mag.toFixed(1)}</Link> : "–"}</td><td className="n">{depth == null ? "–" : Math.round(depth) + " km"}</td>
              <td className="n"><button className="chip" onClick={() => csv(r.name, inside)}>CSV</button> <button className="chip" onClick={() => geo(r.name, inside)}>GeoJSON</button> <button className="chip" onClick={() => remove(r.id)}>Remove</button></td></tr>))}</tbody></table></div>)}
      <div className="body" style={{ borderTop: "1px solid var(--line)" }}><p className="small dim">Counts are earthquakes of magnitude 2.5 or larger reported by USGS and EMSC in the last 30 days, the period the live catalogue covers. Smaller-magnitude coverage differs between regions, so compare the M 4.5+ column across regions, not the totals.</p></div>
    </Panel>
    <div className="grid cols-2">
      <Panel title="Save a region">
        <div className="body stack" style={{ gap: 10 }}>
          <div className="chips"><button className="chip" aria-pressed={!custom} onClick={() => setCustom(false)}>A named region</button><button className="chip" aria-pressed={custom} onClick={() => setCustom(true)}>My own boundaries</button></div>
          {!custom ? <select className="field" aria-label="Region" value={preset} onChange={(e) => setPreset(e.target.value)}>{REGIONS.slice(0, -1).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
            : <div className="grid cols-2" style={{ gap: 8 }}>{(["west", "east", "south", "north"] as const).map((k) => <input key={k} className="field" inputMode="decimal" placeholder={`${k} ${k === "west" || k === "east" ? "longitude" : "latitude"}`} aria-label={k} value={box[k]} onChange={(e) => setBox({ ...box, [k]: e.target.value })} />)}</div>}
          <input className="field" placeholder="Name (optional)" aria-label="Region name" value={name} onChange={(e) => setName(e.target.value)} />
          <div className="btns"><button className="btn primary" onClick={addRegion}>Save region</button>{msg && <span className="small" style={{ color: "var(--warn)" }} role="alert">{msg}</span>}</div>
        </div>
      </Panel>
      <Panel title="Saved map views">
        {views.length > 0 && <ul className="evlist">{views.map((v) => <li key={v.id} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto", gap: 10, alignItems: "center", padding: "9px 14px" }}><Link to={viewQuery(v.data)}>{v.name}</Link><button className="chip" onClick={() => remove(v.id)}>Remove</button></li>)}</ul>}
        <div className="body stack" style={{ gap: 10, borderTop: views.length ? "1px solid var(--line)" : undefined }}>
          <div className="filters"><select aria-label="Magnitude" value={view.mag} onChange={(e) => setView({ ...view, mag: e.target.value })}>{["2.5", "4.5", "5", "6"].map((m) => <option key={m} value={m}>M {m}+</option>)}</select>
            <select aria-label="Time" value={view.hours} onChange={(e) => setView({ ...view, hours: e.target.value })}><option value="24">Last 24 hours</option><option value="168">Last 7 days</option><option value="720">Last 30 days</option></select>
            <select aria-label="Depth" value={view.depth} onChange={(e) => setView({ ...view, depth: e.target.value })}><option value="all">All depths</option><option value="shallow">Shallow</option><option value="mid">Intermediate</option><option value="deep">Deep</option></select></div>
          <input className="field" placeholder="Name (optional)" aria-label="View name" value={view.name} onChange={(e) => setView({ ...view, name: e.target.value })} />
          <div className="btns"><button className="btn" onClick={addView}>Save this view</button></div>
          <p className="small dim">A saved view reopens the live monitor with these filters.</p>
        </div>
      </Panel>
    </div>
  </>);
}
