// The earthquake popup for the 3D globe app. Built as its own file (docs/live/popup.js) so the
// globe app can load it on demand:  window.SeismoLive.open(event, { onExplore })
import { createRoot, type Root } from "react-dom/client";
import css from "./styles.css?inline";
import { EventPopup } from "./components/EventPopup";
import type { QuakeEvent } from "@intel";

let root: Root | null = null, host: HTMLDivElement | null = null;
function ensure() {
  if (host) return;
  const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);
  host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
}
const api = {
  /** ev: { id, lon, lat, depth, mag, place, t } as held by the globe app's live feed. */
  open(ev: { id: string; lon: number; lat: number; depth: number; mag: number; place: string; t: number }, opts: { liveBase: string; size?: "mini" | "normal"; onExplore?: (lon: number, lat: number) => void; onClose?: () => void }) {
    ensure();
    const seed: QuakeEvent = { id: ev.id, source: "us", mag: ev.mag, place: ev.place, lon: ev.lon, lat: ev.lat, depth: ev.depth, time: ev.t, updated: ev.t, reviewStatus: "automatic" };
    root!.render(<EventPopup seed={seed} initialSize={opts.size || "normal"} hooks={{ liveUrl: `${opts.liveBase}?r=${encodeURIComponent("/earthquake/" + ev.id)}`, onExplore: opts.onExplore, onClose: () => { api.close(); opts.onClose?.(); } }} />);
  },
  close() { root?.render(<></>); },
};
(window as any).SeismoLive = api;
export default api;
