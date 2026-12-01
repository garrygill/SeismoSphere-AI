import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { type QuakeEvent, type Follow, followMatches, aftershocksOf, isSignificant, lifecycle } from "@intel";
import { loadCatalog, BACKEND } from "./data";
import * as backend from "./backend";

// Where the site lives, so links work whether it is served from / or from a sub-folder.
const at = location.pathname.indexOf("/live/");
export const BASE = at >= 0 ? location.pathname.slice(0, at + 6) : "/live/";
export const SITE = BASE.replace(/live\/$/, "");
export const appUrl = (p = "") => SITE + "app/" + p;

export interface Note { id: string; eventId: string; title: string; body: string; time: number; read: boolean; }
export interface Prefs { browser: boolean; email: boolean; emailAddress: string; quietBelow: number; }
const DEFAULT_PREFS: Prefs = { browser: false, email: false, emailAddress: "", quietBelow: 4.5 };

const load = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const save = (k: string, v: unknown) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };

export type Conn = "connecting" | "live" | "stale" | "offline" | "error";
interface Store {
  events: QuakeEvent[]; loading: boolean; error: string | null; lastOk: number | null; conn: Conn; sources: Record<string, { ok: boolean; error?: string }>;
  refresh: () => void; now: number;
  follows: Follow[]; follow: (f: Follow) => void; unfollow: (f: Follow) => void; isFollowing: (f: Follow) => boolean; clearFollows: () => void;
  notes: Note[]; markRead: (id?: string) => void; clearNotes: () => void;
  prefs: Prefs; setPrefs: (p: Partial<Prefs>) => void; askBrowserPermission: () => Promise<string>;
  edu: boolean; setEdu: (v: boolean) => void;
  user: backend.User | null; signIn: (email: string) => Promise<string>; signOut: () => void;
}
const Ctx = createContext<Store | null>(null);
export const useLive = () => useContext(Ctx)!;
const sameFollow = (a: Follow, b: Follow) => JSON.stringify(a) === JSON.stringify(b);
const POLL = 60000, STALE_AFTER = 3.5 * 60000;

export function LiveProvider({ children }: { children: ReactNode }) {
  const [events, setEvents] = useState<QuakeEvent[]>([]);
  const [loading, setLoading] = useState(true), [error, setError] = useState<string | null>(null), [lastOk, setLastOk] = useState<number | null>(null);
  const [sources, setSources] = useState<Store["sources"]>({}), [online, setOnline] = useState(navigator.onLine), [now, setNow] = useState(Date.now());
  const [follows, setFollows] = useState<Follow[]>(() => load("ssl.follows", [])), [notes, setNotes] = useState<Note[]>(() => load("ssl.notes", []));
  const [prefs, setPrefsState] = useState<Prefs>(() => ({ ...DEFAULT_PREFS, ...load("ssl.prefs", {}) })), [edu, setEduState] = useState<boolean>(() => load("ssl.edu", false));
  const [user, setUser] = useState<backend.User | null>(null);
  const seen = useRef<Map<string, number>>(new Map(Object.entries(load<Record<string, number>>("ssl.seen", {})))), primed = useRef(seen.current.size > 0);
  const followsRef = useRef(follows), prefsRef = useRef(prefs), fails = useRef(0), timer = useRef<number>();
  followsRef.current = follows; prefsRef.current = prefs;

  const notify = useCallback((fresh: QuakeEvent[], all: QuakeEvent[]) => {
    const made: Note[] = [];
    for (const e of fresh) {
      if (e.mag < prefsRef.current.quietBelow) continue;
      const parent = all.find((m) => m.id !== e.id && isSignificant(m) && aftershocksOf(m, [e]).length);
      const hit = followsRef.current.find((f) => followMatches(f, e, parent?.id));
      if (!hit) continue;
      made.push({ id: e.id + ":" + e.time, eventId: e.id, time: Date.now(), read: false, title: `M ${e.mag.toFixed(1)} · ${e.place}`,
        body: `${parent ? "Aftershock of the M " + parent.mag.toFixed(1) + " earthquake. " : ""}Matches “${hit.label}”. ${e.reviewStatus === "reviewed" ? "Reviewed." : "Preliminary, may be revised."}` });
    }
    if (!made.length) return;
    setNotes((old) => { const next = [...made, ...old].slice(0, 100); save("ssl.notes", next); return next; });
    if (prefsRef.current.browser && "Notification" in window && Notification.permission === "granted") {
      for (const n of made.slice(0, 3)) { try { const x = new Notification(n.title, { body: n.body, tag: n.id, icon: SITE + "assets/favicon.png" }); x.onclick = () => { window.focus(); location.href = BASE + "earthquake/" + n.eventId; }; } catch { /* not allowed here */ } }
    }
  }, []);

  const refresh = useCallback(async () => {
    window.clearTimeout(timer.current);
    try {
      const got = BACKEND ? await backend.listEvents() : await loadCatalog();
      const t = Date.now(), fresh: QuakeEvent[] = [];
      for (const e of got.events) { if (!seen.current.has(e.id)) { seen.current.set(e.id, t); if (primed.current && t - e.time < 6 * 36e5) fresh.push(e); } e.firstSeen = seen.current.get(e.id); }
      primed.current = true;
      for (const [id, ts] of seen.current) if (t - ts > 35 * 864e5) seen.current.delete(id);
      save("ssl.seen", Object.fromEntries(seen.current));
      setEvents(got.events); setSources(got.sources); setLastOk(t); setError(null); fails.current = 0;
      if (fresh.length) notify(fresh, got.events);
    } catch (e: any) { fails.current++; setError(e.message || "Could not reach the earthquake services."); }
    finally { setLoading(false); timer.current = window.setTimeout(refresh, fails.current ? Math.min(5 * 60000, 15000 * 2 ** (fails.current - 1)) : POLL); }
  }, [notify]);

  useEffect(() => {
    refresh();
    const tick = window.setInterval(() => setNow(Date.now()), 15000);
    const on = () => { setOnline(true); refresh(); }, off = () => setOnline(false), vis = () => { if (!document.hidden) refresh(); };
    window.addEventListener("online", on); window.addEventListener("offline", off); document.addEventListener("visibilitychange", vis);
    // Push-style updates: the server's realtime channel when there is one, otherwise the EMSC live socket.
    let stop = () => {}, ws: WebSocket | null = null, wsTimer = 0, closed = false, debounce = 0;
    const poke = () => { window.clearTimeout(debounce); debounce = window.setTimeout(refresh, 4000); };
    if (BACKEND) stop = backend.subscribe(poke);
    else {
      const open = () => { if (closed) return; try { ws = new WebSocket("wss://www.seismicportal.eu/standing_order/websocket"); ws.onmessage = poke; ws.onclose = () => { wsTimer = window.setTimeout(open, 30000); }; ws.onerror = () => ws?.close(); } catch { /* sockets blocked */ } };
      open();
    }
    if (BACKEND) backend.currentUser().then(setUser);
    return () => { closed = true; stop(); ws?.close(); window.clearTimeout(wsTimer); window.clearTimeout(debounce); window.clearTimeout(timer.current); window.clearInterval(tick);
      window.removeEventListener("online", on); window.removeEventListener("offline", off); document.removeEventListener("visibilitychange", vis); };
  }, [refresh]);

  // signed-in users keep their follows and preferences on the server so email alerts can use them
  useEffect(() => { if (BACKEND && user) backend.saveFollows(user, follows, prefs).catch(() => {}); }, [user, follows, prefs]);

  const conn: Conn = !online ? "offline" : lastOk == null ? (error ? "error" : "connecting") : now - lastOk > STALE_AFTER ? "stale" : "live";
  const value = useMemo<Store>(() => ({
    events, loading, error, lastOk, conn, sources, refresh, now,
    follows,
    follow: (f) => setFollows((old) => { const next = old.some((x) => sameFollow(x, f)) ? old : [f, ...old]; save("ssl.follows", next); return next; }),
    unfollow: (f) => setFollows((old) => { const next = old.filter((x) => !sameFollow(x, f)); save("ssl.follows", next); return next; }),
    isFollowing: (f) => follows.some((x) => sameFollow(x, f)),
    clearFollows: () => { setFollows([]); save("ssl.follows", []); },
    notes, markRead: (id) => setNotes((old) => { const next = old.map((n) => (!id || n.id === id ? { ...n, read: true } : n)); save("ssl.notes", next); return next; }),
    clearNotes: () => { setNotes([]); save("ssl.notes", []); },
    prefs, setPrefs: (p) => setPrefsState((old) => { const next = { ...old, ...p }; save("ssl.prefs", next); return next; }),
    askBrowserPermission: async () => { if (!("Notification" in window)) return "unsupported"; const r = await Notification.requestPermission(); return r; },
    edu, setEdu: (v) => { setEduState(v); save("ssl.edu", v); },
    user, signIn: (email) => backend.signIn(email, location.origin + BASE + "following"), signOut: () => { backend.signOut(); setUser(null); },
  }), [events, loading, error, lastOk, conn, sources, refresh, now, follows, notes, prefs, edu, user]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Events with their coverage state attached, newest first. */
export function useAnnotated() {
  const { events, now } = useLive();
  return useMemo(() => events.map((e) => ({ e, state: lifecycle(e, now), significant: isSignificant(e) })), [events, now]);
}

// ---- formatting helpers used across the pages -------------------------------------
export function ago(t: number, now = Date.now()): string {
  const s = Math.max(0, (now - t) / 1000);
  if (s < 90) return "just now"; if (s < 3600) return Math.round(s / 60) + " min ago"; if (s < 36 * 3600) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " days ago";
}
export const utc = (t: number) => new Date(t).toISOString().replace("T", " ").slice(0, 16) + " UTC";
export const local = (t: number) => new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
/** Approximate clock time at the epicentre from its longitude (true time zones follow borders, so this can be off by an hour or two). */
export function solarTime(t: number, lon: number): string {
  const off = Math.round(lon / 15), d = new Date(t + off * 36e5);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} (about UTC${off >= 0 ? "+" : "−"}${Math.abs(off)})`;
}
export const coords = (lon: number, lat: number) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? "E" : "W"}`;
export const people = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + " million" : n >= 1e3 ? Math.round(n / 1e3).toLocaleString() + ",000" : String(Math.round(n)));
