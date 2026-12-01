import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth, PURPOSES, type Purpose } from "../lib/auth";
import { Panel } from "../components/ui";

export default function AccountPage() {
  const { account, saveProfile, setPassword, signOut, deleteAccount, resendVerification } = useAuth(), nav = useNavigate();
  const [name, setName] = useState(account?.name || ""), [purpose, setPurpose] = useState<Purpose | null>(account?.purpose || null), [pw, setPw] = useState(""), [pw2, setPw2] = useState("");
  const [m, setM] = useState(""), [pm, setPm] = useState(""), [confirm, setConfirm] = useState(false), [busy, setBusy] = useState(false);
  useEffect(() => { setName(account?.name || ""); setPurpose(account?.purpose || null); }, [account?.id]);
  if (!account) return null;
  const pwBad = pw.length < 8 ? "Use at least 8 characters." : !/[a-zA-Z]/.test(pw) || !/\d/.test(pw) ? "Include a letter and a number." : pw !== pw2 ? "The two passwords do not match." : "";
  return (<>
    <div className="pagehead"><h1>Your account</h1><span className="small dim">{account.email}</span></div>
    {!account.verified && <p className="notice warn">Your email is not verified yet. <button className="chip" onClick={async () => setM((await resendVerification(account.email)).message)}>Send the link again</button></p>}
    <div className="grid cols-2">
      <div className="stack">
        <Panel title="Profile">
          <div className="body stack" style={{ gap: 10 }}>
            <label className="fld"><span>Name</span><input className="field" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" /></label>
            <fieldset className="fld"><legend>Main use</legend>{PURPOSES.map((p) => <label key={p.id} className="radio"><input type="radio" name="purpose" checked={purpose === p.id} onChange={() => setPurpose(p.id)} /><span>{p.label}</span></label>)}
              <p className="small dim">Changes what is suggested first. It never limits what you can see.</p></fieldset>
            <div className="btns"><button className="btn primary" disabled={busy} onClick={async () => { setBusy(true); setM((await saveProfile(name.trim(), purpose)).message); setBusy(false); }}>Save profile</button>{m && <span className="small dim" role="status">{m}</span>}</div>
          </div>
        </Panel>
        <Panel title="Your things">
          <ul className="evlist"><li><Link className="evrow" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }} to="/workspace"><span><span className="t">Research workspace</span><span className="s">Saved regions and map views, comparisons, exports</span></span><span className="dim">›</span></Link></li>
            <li><Link className="evrow" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }} to="/following"><span><span className="t">Following and alerts</span><span className="s">Events, places and thresholds you are notified about</span></span><span className="dim">›</span></Link></li>
            <li><Link className="evrow" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }} to="/welcome"><span><span className="t">Suggested starting points</span><span className="s">Based on your main use</span></span><span className="dim">›</span></Link></li>
            {account.admin && <li><Link className="evrow" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }} to="/admin"><span><span className="t">Administration</span><span className="s">Ingestion status and event controls</span></span><span className="dim">›</span></Link></li>}</ul>
        </Panel>
      </div>
      <div className="stack">
        <Panel title="Password">
          <div className="body stack" style={{ gap: 10 }}>
            {account.provider !== "email" && <p className="small dim">You signed in with {account.provider[0].toUpperCase() + account.provider.slice(1)}. Setting a password here lets you also sign in with your email.</p>}
            <label className="fld"><span>New password</span><input className="field" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
            <label className="fld"><span>Repeat new password</span><input className="field" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
            <div className="btns"><button className="btn" disabled={busy || !pw} onClick={async () => { if (pwBad) return setPm(pwBad); setBusy(true); const r = await setPassword(pw); setBusy(false); setPm(r.message); if (r.ok) { setPw(""); setPw2(""); } }}>Change password</button>{pm && <span className="small dim" role="status">{pm}</span>}</div>
          </div>
        </Panel>
        <Panel title="Session">
          <div className="body stack" style={{ gap: 10 }}>
            <p className="small dim">You stay signed in on this device until you sign out.</p>
            <div className="btns"><button className="btn" onClick={async () => { await signOut(); nav("/"); }}>Sign out</button></div>
            <h2 style={{ marginTop: 8 }}>Delete account</h2>
            <p className="small dim">Removes your profile, saved items, follows and alert settings from the server. This cannot be undone.</p>
            {!confirm ? <div className="btns"><button className="btn" onClick={() => setConfirm(true)}>Delete my account…</button></div>
              : <div className="btns"><button className="btn" style={{ borderColor: "var(--danger)", color: "var(--danger)" }} onClick={async () => { const r = await deleteAccount(); if (r.ok) nav("/"); else setM(r.message); }}>Yes, delete everything</button><button className="btn" onClick={() => setConfirm(false)}>Cancel</button></div>}
          </div>
        </Panel>
      </div>
    </div>
  </>);
}
