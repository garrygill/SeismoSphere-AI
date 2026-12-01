import { useState, type ReactNode } from "react";
import { Link, NavLink, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "motion/react";
import { useLive, SITE, appUrl, ago } from "../lib/store";
import { useAuth } from "../lib/auth";
import { Icon } from "./ui";

export function Shell({ children }: { children: ReactNode }) {
  const { notes, markRead, clearNotes, edu, setEdu, now } = useLive(), { account, loading: authLoading } = useAuth(), [open, setOpen] = useState(false), nav = useNavigate();
  const unread = notes.filter((n) => !n.read).length;
  return (
    <div className="ssl">
      <header className="ssl-top">
        <a className="ssl-brand" href={SITE}><img src={`${SITE}assets/logo.png`} width="30" height="30" alt="" /><span>SeismoSphere <em>AI</em></span></a>
        <nav className="ssl-nav" aria-label="Sections">
          <a href={appUrl("#forecast")}>Forecast</a><a href={appUrl("#catalog")}>Catalog</a><a href={appUrl("#scenario")}>Scenario</a><a href={appUrl("#interior")}>Interior</a>
          <NavLink to="/" end className={({ isActive }) => (isActive ? "on keep" : "keep")}>Live</NavLink>
          <NavLink to="/following" className={({ isActive }) => (isActive ? "on" : "")}>Following</NavLink>
          <NavLink to="/workspace" className={({ isActive }) => (isActive ? "on" : "")}>Workspace</NavLink>
          <a href={appUrl("#model")}>Model</a>
        </nav>
        <div className="ssl-tools">
          <button className={`iconbtn${edu ? " on" : ""}`} style={edu ? { borderColor: "var(--link)", color: "var(--link)" } : undefined} aria-pressed={edu} title="Educational mode: explain technical terms" onClick={() => setEdu(!edu)}>{Icon.book}</button>
          <a className="iconbtn" href={appUrl()} title="Open the 3D globe">{Icon.globe}</a>
          <div style={{ position: "relative" }}>
            <button className="iconbtn" aria-label={`Notifications, ${unread} unread`} aria-expanded={open} onClick={() => { setOpen(!open); }}>{Icon.bell}{unread > 0 && <span className="dot">{unread}</span>}</button>
            <AnimatePresence>
              {open && (
                <motion.div className="panel menu" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.16 }}>
                  <header><h2>Notifications</h2><span className="btns">{notes.length > 0 && <button className="chip" onClick={() => markRead()}>Mark all read</button>}{notes.length > 0 && <button className="chip" onClick={clearNotes}>Clear</button>}</span></header>
                  {notes.length === 0 ? <p className="empty">Nothing yet. Follow an earthquake, a place or a magnitude and new matches appear here. <Link to="/following" onClick={() => setOpen(false)}>Set up follows</Link></p> : (
                    <ul className="evlist">{notes.slice(0, 30).map((n) => (
                      <li key={n.id}><button className="evrow" style={{ gridTemplateColumns: "minmax(0,1fr)" }} onClick={() => { markRead(n.id); setOpen(false); nav(`/earthquake/${encodeURIComponent(n.eventId)}`); }}>
                        <span><span className="t" style={{ fontWeight: n.read ? 400 : 600 }}>{n.title}</span><span className="s" style={{ whiteSpace: "normal" }}>{n.body} · {ago(n.time, now)}</span></span></button></li>))}</ul>)}
                </motion.div>)}
            </AnimatePresence>
          </div>
          {authLoading ? null : account
            ? <Link className="btn" to="/account" title={account.email}>{account.name ? account.name.split(" ")[0] : "Account"}</Link>
            : <><Link className="btn acct-in" to="/sign-in">Sign in</Link><Link className="btn primary" to="/sign-up">Get started</Link></>}
        </div>
      </header>
      <main className="ssl-main">{children}</main>
    </div>
  );
}
