import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { REGIONS, type Follow } from "@intel";
import { useLive, ago } from "../lib/store";
import { BACKEND } from "../lib/data";
import { assets } from "../components/GlobeMap";
import { Panel } from "../components/ui";

const MAGS = [4.5, 5, 5.5, 6, 6.5, 7];
const describe = (f: Follow) => f.kind === "event" ? "This earthquake and its aftershocks" : f.kind === "place" ? `M ${f.minMag}+ within ${f.radiusKm} km` : f.kind === "country" ? `M ${f.minMag}+ where the location mentions “${f.match}”`
  : f.kind === "region" ? `M ${f.minMag}+ in this region` : f.kind === "bbox" ? `M ${f.minMag}+ inside ${f.south}° to ${f.north}° latitude, ${f.west}° to ${f.east}° longitude` : `Any earthquake of M ${f.minMag}+ worldwide`;

export default function FollowingPage() {
  const { follows, follow, unfollow, clearFollows, prefs, setPrefs, askBrowserPermission, notes, clearNotes, now, user, signIn, signOut } = useLive();
  const [kind, setKind] = useState("place"), [minMag, setMinMag] = useState(5.5), [city, setCity] = useState(""), [radius, setRadius] = useState(300), [country, setCountry] = useState(""), [region, setRegion] = useState(REGIONS[0].id);
  const [box, setBox] = useState({ west: "", south: "", east: "", north: "" }), [msg, setMsg] = useState(""), [email, setEmail] = useState(""), [cities, setCities] = useState<{ name: string; lon: number; lat: number; pop: number; cc?: string }[]>([]);
  const perm = "Notification" in window ? Notification.permission : "unsupported";
  useEffect(() => { assets().then((a) => setCities(a.cities)).catch(() => {}); }, []);
  const matches = city.trim().length >= 2 ? cities.filter((c) => c.name.toLowerCase().startsWith(city.trim().toLowerCase())).slice(0, 6) : [];

  function add() {
    setMsg("");
    if (kind === "place") { const c = matches[0]; if (!c) return setMsg("Type a city name and pick one from the list."); follow({ kind: "place", label: `Near ${c.name}`, lon: c.lon, lat: c.lat, radiusKm: radius, minMag }); setCity(""); }
    else if (kind === "country") { if (country.trim().length < 3) return setMsg("Enter a country or state name as it appears in earthquake locations, for example Japan or Alaska."); follow({ kind: "country", label: country.trim(), match: country.trim(), minMag }); setCountry(""); }
    else if (kind === "region") follow({ kind: "region", label: REGIONS.find((r) => r.id === region)!.name, regionId: region, minMag });
    else if (kind === "bbox") { const v = [box.west, box.south, box.east, box.north].map(Number); if (v.some((x) => isNaN(x)) || Object.values(box).some((x) => x === "") || v[1] >= v[3] || Math.abs(v[1]) > 90 || Math.abs(v[3]) > 90 || Math.abs(v[0]) > 180 || Math.abs(v[2]) > 180) return setMsg("Enter four numbers: west and east longitude (−180 to 180), south and north latitude (−90 to 90), with south below north."); follow({ kind: "bbox", label: "Custom area", west: v[0], south: v[1], east: v[2], north: v[3], minMag }); }
    else follow({ kind: "magnitude", label: `Worldwide M ${minMag}+`, minMag });
  }

  return (<>
    <div className="pagehead"><h1>Following and alerts</h1></div>
    <p className="dim" style={{ marginTop: -8, maxWidth: "70ch" }}>Choose what you want to hear about. Matches appear under the bell while this site is open{BACKEND ? ", and by email if you sign in and switch that on" : ""}. These are notices that an earthquake was recorded. They are not warnings and arrive after the shaking.</p>
    <div className="grid cols-2">
      <div className="stack">
        <Panel title={`You follow ${follows.length} thing${follows.length === 1 ? "" : "s"}`} right={follows.length > 0 ? <button className="chip" onClick={clearFollows}>Unfollow everything</button> : null}>
          {follows.length === 0 ? <p className="empty">Nothing yet. Add a place, region or magnitude on the right, or press “Follow event” on any earthquake page.</p>
            : <ul className="evlist">{follows.map((f, i) => (
              <li key={i} style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) auto", gap: 10, alignItems: "center", padding: "9px 14px" }}>
                <span>{f.kind === "event" ? <Link to={`/earthquake/${f.id}`}>{f.label}</Link> : <b>{f.label}</b>}<br /><span className="small dim">{describe(f)}</span></span>
                <button className="chip" onClick={() => unfollow(f)}>Unfollow</button></li>))}</ul>}
        </Panel>
        <Panel title="Recent notifications" right={notes.length > 0 ? <button className="chip" onClick={clearNotes}>Clear</button> : null}>
          {notes.length === 0 ? <p className="empty">No notifications yet.</p> : <ul className="evlist">{notes.slice(0, 20).map((n) => <li key={n.id}><Link className="evrow" style={{ gridTemplateColumns: "minmax(0,1fr)" }} to={`/earthquake/${n.eventId}`}><span><span className="t">{n.title}</span><span className="s" style={{ whiteSpace: "normal" }}>{n.body} · {ago(n.time, now)}</span></span></Link></li>)}</ul>}
        </Panel>
      </div>
      <div className="stack">
        <Panel title="Follow something new">
          <div className="body stack" style={{ gap: 10 }}>
            <div className="chips" role="group" aria-label="What to follow">{[["place", "A city"], ["country", "A country"], ["region", "A region"], ["bbox", "A custom area"], ["magnitude", "Any large earthquake"]].map(([k, l]) => <button key={k} className="chip" aria-pressed={kind === k} onClick={() => { setKind(k); setMsg(""); }}>{l}</button>)}</div>
            {kind === "place" && <><input className="field" placeholder="City name" aria-label="City" value={city} onChange={(e) => setCity(e.target.value)} />
              {matches.length > 0 && <div className="chips">{matches.map((c) => <button key={c.name + c.lon} className="chip" onClick={() => { follow({ kind: "place", label: `Near ${c.name}`, lon: c.lon, lat: c.lat, radiusKm: radius, minMag }); setCity(""); }}>{c.name}</button>)}</div>}
              <label className="small dim">Within <select className="field" value={radius} onChange={(e) => setRadius(+e.target.value)}>{[100, 300, 500, 1000].map((r) => <option key={r} value={r}>{r} km</option>)}</select></label></>}
            {kind === "country" && <input className="field" placeholder="Country or state, e.g. Japan" aria-label="Country" value={country} onChange={(e) => setCountry(e.target.value)} />}
            {kind === "region" && <select className="field" aria-label="Region" value={region} onChange={(e) => setRegion(e.target.value)}>{REGIONS.slice(0, -1).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>}
            {kind === "bbox" && <div className="grid cols-2" style={{ gap: 8 }}>{(["west", "east", "south", "north"] as const).map((k) => <input key={k} className="field" inputMode="decimal" placeholder={`${k} ${k === "west" || k === "east" ? "longitude" : "latitude"}`} aria-label={k} value={box[k]} onChange={(e) => setBox({ ...box, [k]: e.target.value })} />)}</div>}
            <label className="small dim">Magnitude at least <select className="field" value={minMag} onChange={(e) => setMinMag(+e.target.value)}>{MAGS.map((m) => <option key={m} value={m}>{m.toFixed(1)}</option>)}</select></label>
            <div className="btns"><button className="btn primary" onClick={add}>Follow</button>{msg && <span className="small" style={{ color: "var(--warn)" }} role="alert">{msg}</span>}</div>
          </div>
        </Panel>
        <Panel title="How you are notified">
          <div className="body stack" style={{ gap: 12 }}>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked disabled /> In this site (the bell)</label>
            <div><label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={prefs.browser && perm === "granted"} disabled={perm === "unsupported" || perm === "denied"}
              onChange={async (e) => { if (e.target.checked) { const r = await askBrowserPermission(); setPrefs({ browser: r === "granted" }); } else setPrefs({ browser: false }); }} /> Browser notifications</label>
              <p className="small dim">{perm === "unsupported" ? "This browser does not support notifications." : perm === "denied" ? "Notifications are blocked for this site in your browser settings." : "Shown by your browser while SeismoSphere is open in a tab."}</p></div>
            <div><label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={prefs.email} disabled={!BACKEND || !user} onChange={(e) => setPrefs({ email: e.target.checked })} /> Email alerts</label>
              {!BACKEND ? <p className="small dim">Email alerts need the SeismoSphere server, which is not connected to this site yet. Your follows are kept in this browser.</p>
                : user ? <p className="small dim">Signed in as {user.email}. Every email has a one-click unsubscribe link. <button className="chip" onClick={signOut}>Sign out</button></p>
                : <div className="btns" style={{ marginTop: 6 }}><input className="field" type="email" placeholder="you@example.com" aria-label="Email address" value={email} onChange={(e) => setEmail(e.target.value)} /><button className="btn" onClick={async () => setMsg(await signIn(email))}>Email me a sign-in link</button></div>}</div>
            <label className="small dim">Stay quiet below magnitude <select className="field" value={prefs.quietBelow} onChange={(e) => setPrefs({ quietBelow: +e.target.value })}>{[2.5, 4, 4.5, 5, 5.5, 6].map((m) => <option key={m} value={m}>{m.toFixed(1)}</option>)}</select></label>
          </div>
        </Panel>
      </div>
    </div>
  </>);
}
