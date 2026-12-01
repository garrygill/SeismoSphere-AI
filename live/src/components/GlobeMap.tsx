import { useEffect, useRef, useState } from "react";
import type { QuakeEvent } from "@intel";
import { SITE } from "../lib/store";

// The regional map is the existing SeismoSphere globe engine (docs/app/src/globe.js), loaded at run time
// so there is one renderer for the whole site.
const V = "?v=12";
let enginePromise: Promise<any> | null = null, assetsPromise: Promise<Assets> | null = null;
interface Assets { land: Int16Array[]; borders: Int16Array[]; faults: Int16Array[]; plates: Int16Array[]; faultClass: number[]; cities: { name: string; lon: number; lat: number; pop: number }[] }
const engine = () => (enginePromise ||= import(/* @vite-ignore */ `${SITE}app/src/globe.js${V}`));
function parseLines(buf: ArrayBuffer): Int16Array[] {
  const n = new DataView(buf).getUint32(0, true), lens = new Uint16Array(buf, 4, n), pts = new Int16Array(buf, 4 + 2 * n + (n % 2 ? 2 : 0)), out: Int16Array[] = [];
  for (let i = 0, o = 0; i < n; i++) { out.push(pts.subarray(o, o + lens[i] * 2)); o += lens[i] * 2; }
  return out;
}
export const assets = () => (assetsPromise ||= (async () => {
  const get = (f: string, kind: "arrayBuffer" | "json") => fetch(`${SITE}app/data/${f}`).then((r) => { if (!r.ok) throw new Error(f); return r[kind](); });
  const [land, borders, faults, plates, fm, ci] = await Promise.all([get("land.bin", "arrayBuffer"), get("borders.bin", "arrayBuffer"), get("faults.bin", "arrayBuffer"), get("plates.bin", "arrayBuffer"), get("faults_meta.json", "json"), get("cities.json", "json")]);
  return { land: parseLines(land), borders: parseLines(borders), faults: parseLines(faults), plates: parseLines(plates), faultClass: fm.faults.map((f: any) => f[1]),
    cities: ci.name.map((name: string, i: number) => ({ name, lon: ci.lon[i], lat: ci.lat[i], pop: ci.pop[i] })), faultMeta: fm } as Assets & { faultMeta: any };
})());

export interface Ring { km: number; color: string; }
interface Props {
  events: QuakeEvent[]; selectedId?: string | null; onSelect?: (e: QuakeEvent) => void;
  focus?: { lon: number; lat: number; dist?: number } | null; rings?: Ring[]; extra?: QuakeEvent[];
  faults?: boolean; plates?: boolean; now: number; height?: number;
}
const BRAND = [1, 0.35, 0.12], MUTED = [0.55, 0.63, 0.72], WHITE = [1, 1, 1], AFTER = [0.95, 0.72, 0.3];

export function GlobeMap({ events, selectedId, onSelect, focus, rings, extra, faults = true, plates = true, now, height }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null), labels = useRef<HTMLDivElement>(null), globe = useRef<any>(null);
  const [ready, setReady] = useState(false), [failed, setFailed] = useState<string | null>(null);
  const evRef = useRef(events), selRef = useRef(onSelect); evRef.current = events; selRef.current = onSelect;

  useEffect(() => {
    let dead = false;
    Promise.all([engine(), assets()]).then(([mod, a]) => {
      if (dead || !canvas.current) return;
      const g = new mod.Globe(canvas.current, labels.current);
      g.setLand(a.land);
      g.setLines("borders", a.borders, [0.34, 0.42, 0.5], 1.0016, 0.55);
      const FC = [[0.44, 0.72, 1], [1, 0.48, 0.42], [1, 0.82, 0.4], [1, 0.36, 0.78], [0.48, 0.88, 0.63], [0.71, 0.76, 0.81]];
      g.setLines("faults", a.faults, (i: number) => FC[a.faultClass[i]] || FC[5], 1.0024, 0.4);
      g.setLines("plates", a.plates, [0.86, 0.5, 0.9], 1.003, 0.45);
      g.setLabels(a.cities);
      g.on("click", (_ll: number[], ev: PointerEvent) => {
        const r = canvas.current!.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top; let best: QuakeEvent | null = null, bd = 16;
        for (const e of evRef.current) { const p = g.project(e.lon, e.lat); if (!p) continue; const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = e; } }
        if (best && selRef.current) selRef.current(best);
      });
      globe.current = g; setReady(true);
    }).catch((e) => setFailed(e.message || "map"));
    return () => { dead = true; globe.current?.dispose(); globe.current = null; };
  }, []);

  useEffect(() => {
    const g = globe.current; if (!g || !ready) return;
    g.setVisible("faults", faults); g.setVisible("plates", plates);
    const list = [...events].sort((a, b) => a.mag - b.mag).map((e) => {
      const ageH = (now - e.time) / 36e5, sel = e.id === selectedId;
      return { lon: e.lon, lat: e.lat, size: (sel ? 13 : 8) + Math.max(0, e.mag - 2.5) * 5, color: sel ? WHITE : ageH < 24 ? BRAND : MUTED, pulse: ageH < 1 || sel };
    });
    g.setMarkers("events", list);
    g.setMarkers("extra", (extra || []).map((e) => ({ lon: e.lon, lat: e.lat, size: 6 + Math.max(0, e.mag - 2.5) * 3.4, color: AFTER, pulse: false })));
    g.setRings(focus && rings ? rings.filter((r) => r.km > 0).map((r) => ({ lon: focus.lon, lat: focus.lat, km: r.km, color: r.color })) : []);
  }, [ready, events, extra, selectedId, rings, focus, faults, plates, now]);

  useEffect(() => { const g = globe.current; if (g && ready && focus) g.flyTo(focus.lon, focus.lat, focus.dist ?? 1.5); }, [ready, focus?.lon, focus?.lat, focus?.dist]);

  return (
    <div className="map" style={height ? { height } : undefined}>
      <canvas ref={canvas} aria-label="Map of earthquakes. Drag to rotate, scroll or pinch to zoom, select a marker for details." />
      <div className="globe-labels" ref={labels} />
      {!ready && !failed && <div className="empty" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>Loading map…</div>}
      {failed && <div className="empty" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}>The map could not be loaded. The lists on this page still work.</div>}
      <div className="key">
        <span><i className="d" style={{ background: "#ff5a1f" }} />Last 24 hours</span><span><i className="d" style={{ background: "#8ca0b8" }} />Older</span>
        {extra && extra.length > 0 && <span><i className="d" style={{ background: "#f2b84b" }} />Aftershocks</span>}
        {faults && <span><i style={{ background: "#ffd166" }} />Active faults</span>}{plates && <span><i style={{ background: "#db80e6" }} />Plate boundaries</span>}
        {rings && rings.length > 0 && <span><i style={{ background: "#fc8d3c" }} />Estimated shaking</span>}
      </div>
    </div>
  );
}
