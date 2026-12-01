import { type ReactNode } from "react";
import { Link } from "react-router-dom";
import { type QuakeEvent, type Lifecycle, LIFECYCLE_LABEL, GLOSSARY } from "@intel";
import { useLive, ago, type Conn } from "../lib/store";

export const Mag = ({ m, big }: { m: number; big?: boolean }) => <span className={`mag${big ? " big" : ""}${m >= 6 ? " m6" : m >= 5 ? " m5" : ""}`}>M {m.toFixed(1)}</span>;

const STATE_CLASS: Record<Lifecycle, string> = { new: "live", developing: "live", preliminary: "warn", reviewed: "ok", aftershock_monitoring: "", archived: "" };
export const StateBadge = ({ state }: { state: Lifecycle }) => <span className={`badge ${STATE_CLASS[state]}`}><i />{LIFECYCLE_LABEL[state]}</span>;

/** PAGER is the official impact estimate. Its colour is shown as issued; magnitude never sets a severity colour. */
export function AlertBadge({ alert }: { alert?: string | null }) {
  if (!alert) return null;
  const cls = alert === "red" ? "danger" : alert === "orange" || alert === "yellow" ? "warn" : "ok";
  return <span className={`badge ${cls}`} title="USGS PAGER impact estimate">PAGER {alert}</span>;
}

const CONN: Record<Conn, [string, string]> = { connecting: ["", "Connecting"], live: ["live", "Live"], stale: ["warn", "Data may be stale"], offline: ["danger", "Offline"], error: ["danger", "Feed unavailable"] };
export function ConnBadge() {
  const { conn, lastOk, now, refresh, error } = useLive(), [cls, label] = CONN[conn];
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <span className={`badge ${cls}`} role="status"><i />{label}</span>
      <span className="small dim">{lastOk ? `Updated ${ago(lastOk, now)}` : error || "Loading earthquake data…"}</span>
      {(conn === "stale" || conn === "error" || conn === "offline") && <button className="chip" onClick={refresh}>Retry now</button>}
    </span>
  );
}

export const Src = ({ name, url, time }: { name: string; url?: string; time?: number }) => (
  <span className="src">Source: {url ? <a href={url} target="_blank" rel="noopener noreferrer">{name}</a> : name}{time ? ` · ${ago(time)}` : ""}</span>
);

/** In educational mode, a short plain-language explanation with its reference. */
export function Explain({ k }: { k: keyof typeof GLOSSARY | string }) {
  const { edu } = useLive(), g = GLOSSARY[k];
  if (!edu || !g) return null;
  return <p className="edu"><b>{g.term}.</b> {g.plain} <a href={g.url} target="_blank" rel="noopener noreferrer">{g.source}</a></p>;
}

export function EventRow({ e, state, now, selected, onSelect }: { e: QuakeEvent; state?: Lifecycle; now: number; selected?: boolean; onSelect?: (e: QuakeEvent) => void }) {
  const inner = (<>
    <Mag m={e.mag} />
    <span style={{ minWidth: 0 }}><span className="t">{e.place}</span><span className="s">{ago(e.time, now)} · {Math.round(e.depth)} km deep · {e.reviewStatus === "reviewed" ? "reviewed" : "preliminary"}{e.source === "EMSC" ? " · EMSC" : ""}</span></span>
    <span>{state && (state === "new" || state === "developing") ? <StateBadge state={state} /> : <span className="dim" aria-hidden>›</span>}</span>
  </>);
  return onSelect ? <button className={`evrow${selected ? " sel" : ""}`} onClick={() => onSelect(e)}>{inner}</button> : <Link className="evrow" to={`/earthquake/${encodeURIComponent(e.id)}`}>{inner}</Link>;
}

export function Panel({ title, right, children, className = "" }: { title: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return <section className={`panel ${className}`}><header><h2>{title}</h2>{right}</header>{children}</section>;
}

/** Bar chart with one shared scale; labels name values the bars reach. */
export function Bars({ data, color = "#7cc7dc", height = 120, label }: { data: { x: string; y: number }[]; color?: string; height?: number; label: string }) {
  const W = 340, L = 30, B = 18, T = 6, max = Math.max(1, ...data.map((d) => d.y)), nice = (v: number) => { const p = 10 ** Math.floor(Math.log10(v)); return Math.ceil(v / p) * p; }, top = nice(max);
  const bw = (W - L - 4) / Math.max(1, data.length), every = Math.ceil(data.length / 7);
  return (
    <svg className="chart" viewBox={`0 0 ${W} ${height}`} role="img" aria-label={label}>
      {[0, top / 2, top].map((v) => { const y = height - B - (v / top) * (height - B - T); return <g key={v}><line x1={L} x2={W - 4} y1={y} y2={y} stroke="#223040" strokeWidth=".6" /><text x={L - 4} y={y + 3} textAnchor="end">{v >= 1000 ? v / 1000 + "k" : v}</text></g>; })}
      {data.map((d, i) => { const h = (d.y / top) * (height - B - T); return <g key={i}>{h > 0 && <rect x={L + i * bw + 0.5} y={height - B - h} width={Math.max(0.8, bw - 1)} height={h} fill={color}><title>{d.x}: {d.y}</title></rect>}{i % every === 0 && <text x={L + (i + 0.5) * bw} y={height - 5} textAnchor="middle">{d.x}</text>}</g>; })}
    </svg>
  );
}

export const Icon = {
  bell: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9a6 6 0 0112 0c0 6 2.5 7 2.5 7h-17S6 15 6 9zM10 20a2 2 0 004 0" /></svg>,
  star: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"><path d="M12 3l2.7 5.8 6.3.8-4.6 4.4 1.2 6.3L12 17.3 6.4 20.3l1.2-6.3L3 9.6l6.3-.8z" /></svg>,
  share: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="6" cy="12" r="2.5" /><circle cx="17" cy="6" r="2.5" /><circle cx="17" cy="18" r="2.5" /><path d="M8.2 10.9l6.6-3.7M8.2 13.1l6.6 3.7" /></svg>,
  globe: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3.5 3 14.500 0 18M12 3c-3 3.5-3 14.500 0 18" /></svg>,
  book: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round"><path d="M4 5a2 2 0 012-2h13v16H6a2 2 0 00-2 2zM4 21V5" /></svg>,
};

export async function shareEvent(e: QuakeEvent, url: string): Promise<string> {
  const data = { title: `M ${e.mag.toFixed(1)} earthquake, ${e.place}`, text: `M ${e.mag.toFixed(1)} earthquake, ${e.place}. Live coverage on SeismoSphere.`, url };
  try { if (navigator.share) { await navigator.share(data); return "Shared"; } await navigator.clipboard.writeText(url); return "Link copied"; } catch { return "Copy this link: " + url; }
}
