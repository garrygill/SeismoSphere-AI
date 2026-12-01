import { useEffect, useState } from "react";
import { useLive, ago } from "../lib/store";
import { useAuth } from "../lib/auth";
import { BACKEND } from "../lib/data";
import { admin } from "../lib/backend";
import { Panel } from "../components/ui";

const FUNCTIONS = ["ingest-usgs", "ingest-emsc", "ingest-tsunami", "ingest-news"];

/** Controls for site administrators: ingestion health, manual corrections and official entries. */
export default function AdminPage() {
  const { events, now } = useLive(), { account: user } = useAuth();
  const [runs, setRuns] = useState<any[]>([]), [msg, setMsg] = useState(""), [id, setId] = useState(""), [entry, setEntry] = useState({ category: "government", title: "", source: "", url: "", body: "" });
  useEffect(() => { if (BACKEND && user?.admin) admin.runs().then(setRuns); }, [user]);
  if (!BACKEND) return <><div className="pagehead"><h1>Administration</h1></div><p className="notice">Administration needs the SeismoSphere server (Supabase). This site is running in direct mode, reading the public feeds from the browser, so there is nothing to administer yet. See LIVE_SETUP.md in the repository.</p></>;
  if (!user?.admin) return <><div className="pagehead"><h1>Administration</h1></div><p className="notice">Sign in with an administrator account to use these controls.</p></>;
  const act = async (p: Promise<string>) => { setMsg(await p); admin.runs().then(setRuns); };
  return (<>
    <div className="pagehead"><h1>Administration</h1>{msg && <span className="small dim" role="status">{msg}</span>}</div>
    <div className="grid cols-2">
      <Panel title="Ingestion" right={<span className="btns">{FUNCTIONS.map((f) => <button key={f} className="chip" onClick={() => act(admin.runNow(f))}>Run {f.replace("ingest-", "")}</button>)}</span>}>
        <table style={{ margin: "6px 14px 12px", width: "calc(100% - 28px)" }}><thead><tr><th>Source</th><th>Started</th><th>Result</th><th className="n">Rows</th></tr></thead>
          <tbody>{runs.map((r) => <tr key={r.id}><td>{r.source}</td><td>{ago(Date.parse(r.started_at), now)}</td><td style={{ color: r.ok ? "var(--ok)" : "var(--danger)" }}>{r.ok ? "ok" : r.error || "failed"}</td><td className="n">{r.rows ?? "–"}</td></tr>)}</tbody></table>
      </Panel>
      <Panel title="Event controls">
        <div className="body stack" style={{ gap: 10 }}>
          <select className="field" aria-label="Event" value={id} onChange={(e) => setId(e.target.value)}><option value="">Choose an event…</option>{events.slice(0, 200).map((e) => <option key={e.id} value={e.id}>M {e.mag.toFixed(1)} · {e.place}</option>)}</select>
          <div className="btns">
            <button className="btn" disabled={!id} onClick={() => act(admin.setEvent(id, { admin_pinned: true }))}>Keep in coverage</button>
            <button className="btn" disabled={!id} onClick={() => act(admin.setEvent(id, { admin_pinned: false, archived_at: new Date().toISOString() }))}>End coverage (archive)</button>
            <button className="btn" disabled={!id} onClick={() => act(admin.setEvent(id, { admin_hidden: true }))}>Hide event</button>
          </div>
          <h2>Add an official entry to the timeline</h2>
          <select className="field" value={entry.category} onChange={(e) => setEntry({ ...entry, category: e.target.value })}>{["government", "response", "infrastructure", "advisory", "science"].map((c) => <option key={c}>{c}</option>)}</select>
          <input className="field" placeholder="What was announced (use the authority's own words)" value={entry.title} onChange={(e) => setEntry({ ...entry, title: e.target.value })} />
          <input className="field" placeholder="Issuing authority" value={entry.source} onChange={(e) => setEntry({ ...entry, source: e.target.value })} />
          <input className="field" placeholder="Link to the original announcement" value={entry.url} onChange={(e) => setEntry({ ...entry, url: e.target.value })} />
          <button className="btn primary" disabled={!id || !entry.title || !entry.source || !/^https?:\/\//.test(entry.url)} onClick={() => act(admin.addEntry({ event_id: id, ...entry }))}>Add entry</button>
          <p className="small dim">Every entry needs a named source and a link. Entries are shown as written and attributed to that source.</p>
        </div>
      </Panel>
    </div>
  </>);
}
