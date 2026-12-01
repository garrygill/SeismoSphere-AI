import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth, PURPOSES, type Purpose } from "../lib/auth";
import { useLive, appUrl } from "../lib/store";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const pwProblem = (p: string) => (p.length < 8 ? "Use at least 8 characters." : !/[a-zA-Z]/.test(p) || !/\d/.test(p) ? "Include at least one letter and one number." : "");

function Frame({ title, lede, children }: { title: string; lede?: string; children: ReactNode }) {
  const { available } = useAuth();
  return (
    <div className="authwrap">
      <div className="pagehead"><h1>{title}</h1></div>
      {lede && <p className="dim" style={{ marginTop: -8 }}>{lede}</p>}
      {!available && <p className="notice warn" role="status"><b>Accounts are not switched on for this site yet.</b> The account server has not been connected, so these forms cannot be submitted. Earthquake monitoring, the forecast and all public data work without an account.</p>}
      {children}
    </div>
  );
}
const Msg = ({ m }: { m: { ok: boolean; message: string } | null }) => (m ? <p className={`notice ${m.ok ? "" : "warn"}`} role={m.ok ? "status" : "alert"}>{m.message}</p> : null);
function Field({ label, error, ...p }: { label: string; error?: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return <label className="fld"><span>{label}</span><input className="field" aria-invalid={!!error} {...p} />{error && <em role="alert">{error}</em>}</label>;
}
const GoogleButton = ({ onClick, disabled, label }: { onClick: () => void; disabled: boolean; label: string }) => (
  <button type="button" className="btn" style={{ width: "100%" }} onClick={onClick} disabled={disabled}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285F4" d="M22.5 12.2c0-.7-.1-1.4-.2-2H12v3.9h5.9a5 5 0 01-2.200 3.300v2.700h3.600c2.100-1.900 3.300-4.800 3.300-7.900z" /><path fill="#34A853" d="M12 23c3 0 5.500-1 7.300-2.700l-3.600-2.700c-1 .7-2.300 1.100-3.700 1.100-2.900 0-5.300-1.900-6.200-4.500H2.100v2.800A11 11 0 0012 23z" /><path fill="#FBBC05" d="M5.800 14.200a6.600 6.600 0 010-4.200V7.200H2.100a11 11 0 000 9.800z" /><path fill="#EA4335" d="M12 5.400c1.600 0 3.100.6 4.200 1.600l3.200-3.200A11 11 0 002.100 7.200L5.800 10c.9-2.600 3.300-4.600 6.200-4.600z" /></svg>{label}
  </button>);

export function SignInPage() {
  const { signIn, signInWithGoogle, resendVerification, account, available } = useAuth(), nav = useNavigate(), [qs] = useSearchParams(), next = qs.get("next") || "/";
  const [email, setEmail] = useState(""), [pw, setPw] = useState(""), [busy, setBusy] = useState(false), [m, setM] = useState<{ ok: boolean; message: string } | null>(null), [tried, setTried] = useState(false);
  useEffect(() => { if (account) nav(next, { replace: true }); }, [account]);
  const bad = { email: !EMAIL.test(email) ? "Enter a valid email address." : "", pw: !pw ? "Enter your password." : "" };
  async function submit(e: FormEvent) { e.preventDefault(); setTried(true); if (bad.email || bad.pw) return; setBusy(true); setM(null); const r = await signIn(email.trim(), pw); setBusy(false); setM(r.ok ? null : r); }
  return (
    <Frame title="Sign in" lede={qs.get("next") ? "Sign in to open that page. Everything public stays available without an account." : "Welcome back."}>
      <form className="panel authform" onSubmit={submit} noValidate>
        <Field label="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={tried ? bad.email : ""} />
        <Field label="Password" type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} error={tried ? bad.pw : ""} />
        <Msg m={m} />
        {m && /verify/i.test(m.message) && <button type="button" className="chip" onClick={async () => setM(await resendVerification(email.trim()))}>Send the verification email again</button>}
        <button className="btn primary" disabled={busy || !available}>{busy ? "Signing in…" : "Sign in"}</button>
        <div className="or"><span>or</span></div>
        <GoogleButton label="Continue with Google" disabled={busy || !available} onClick={async () => setM(await signInWithGoogle(next.replace(/^\//, "") || "welcome"))} />
        <p className="small dim"><Link to="/forgot-password">Forgot your password?</Link> · No account? <Link to="/sign-up">Create one free</Link></p>
      </form>
    </Frame>
  );
}

export function SignUpPage() {
  const { signUp, signInWithGoogle, account, available } = useAuth(), nav = useNavigate();
  const [name, setName] = useState(""), [email, setEmail] = useState(""), [pw, setPw] = useState(""), [pw2, setPw2] = useState(""), [purpose, setPurpose] = useState<Purpose | "">(""), [busy, setBusy] = useState(false), [tried, setTried] = useState(false);
  const [m, setM] = useState<{ ok: boolean; message: string } | null>(null);
  useEffect(() => { if (account) nav("/welcome", { replace: true }); }, [account]);
  const bad = { email: !EMAIL.test(email) ? "Enter a valid email address." : "", pw: pwProblem(pw), pw2: pw !== pw2 ? "The two passwords do not match." : "", purpose: !purpose ? "Choose the option closest to you. You can change it later." : "" };
  async function submit(e: FormEvent) { e.preventDefault(); setTried(true); if (Object.values(bad).some(Boolean)) return; setBusy(true); setM(null); const r = await signUp(email.trim(), pw, name.trim(), purpose as Purpose); setBusy(false); setM(r); }
  return (
    <Frame title="Create a free account" lede="An account saves your regions, map views and alert settings. It is not needed to see earthquakes, the forecast or the data.">
      <form className="panel authform" onSubmit={submit} noValidate>
        <Field label="Name (optional)" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
        <Field label="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={tried ? bad.email : ""} />
        <Field label="Password" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} error={tried ? bad.pw : ""} />
        <Field label="Repeat password" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} error={tried ? bad.pw2 : ""} />
        <fieldset className="fld"><legend>What will you mainly use SeismoSphere for?</legend>
          {PURPOSES.map((p) => <label key={p.id} className="radio"><input type="radio" name="purpose" value={p.id} checked={purpose === p.id} onChange={() => setPurpose(p.id)} /><span><b>{p.label}</b><br /><span className="small dim">{p.blurb}</span></span></label>)}
          {tried && bad.purpose && <em role="alert">{bad.purpose}</em>}
          <p className="small dim">This only changes what you are shown first. Every account can use every feature and see all scientific information.</p>
        </fieldset>
        <Msg m={m} />
        <button className="btn primary" disabled={busy || !available || (m?.ok ?? false)}>{busy ? "Creating account…" : "Create account"}</button>
        <div className="or"><span>or</span></div>
        <GoogleButton label="Sign up with Google" disabled={busy || !available} onClick={async () => setM(await signInWithGoogle("welcome"))} />
        <p className="small dim">Already have an account? <Link to="/sign-in">Sign in</Link></p>
      </form>
    </Frame>
  );
}

export function ForgotPage() {
  const { requestReset, available } = useAuth(), [email, setEmail] = useState(""), [busy, setBusy] = useState(false), [m, setM] = useState<{ ok: boolean; message: string } | null>(null), [tried, setTried] = useState(false);
  const bad = !EMAIL.test(email) ? "Enter a valid email address." : "";
  return (
    <Frame title="Reset your password" lede="Enter the email you signed up with and we will send a link to choose a new password.">
      <form className="panel authform" noValidate onSubmit={async (e) => { e.preventDefault(); setTried(true); if (bad) return; setBusy(true); setM(await requestReset(email.trim())); setBusy(false); }}>
        <Field label="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={tried ? bad : ""} />
        <Msg m={m} />
        <button className="btn primary" disabled={busy || !available}>{busy ? "Sending…" : "Send reset link"}</button>
        <p className="small dim"><Link to="/sign-in">Back to sign in</Link></p>
      </form>
    </Frame>
  );
}

export function ResetPage() {
  const { setPassword, account, loading, available } = useAuth(), nav = useNavigate(), [pw, setPw] = useState(""), [pw2, setPw2] = useState(""), [busy, setBusy] = useState(false), [m, setM] = useState<{ ok: boolean; message: string } | null>(null), [tried, setTried] = useState(false);
  const bad = { pw: pwProblem(pw), pw2: pw !== pw2 ? "The two passwords do not match." : "" };
  return (
    <Frame title="Choose a new password">
      {available && !loading && !account ? <p className="notice warn">This reset link has expired or was already used. <Link to="/forgot-password">Ask for a new one</Link>.</p> : (
        <form className="panel authform" noValidate onSubmit={async (e) => { e.preventDefault(); setTried(true); if (bad.pw || bad.pw2) return; setBusy(true); const r = await setPassword(pw); setBusy(false); setM(r); if (r.ok) window.setTimeout(() => nav("/account"), 1200); }}>
          <Field label="New password" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} error={tried ? bad.pw : ""} />
          <Field label="Repeat new password" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} error={tried ? bad.pw2 : ""} />
          <Msg m={m} />
          <button className="btn primary" disabled={busy || !available}>{busy ? "Saving…" : "Save new password"}</button>
        </form>)}
    </Frame>
  );
}

// Where each kind of user probably wants to start. These are suggestions; nothing is locked.
const STARTS: Record<Purpose, { t: string; d: string; href?: string; to?: string }[]> = {
  scientist: [{ t: "Read how the forecast was built and tested", d: "Inputs, held-out test results and limits.", href: appUrl("#model") }, { t: "Open the research workspace", d: "Save regions, compare them and export data.", to: "/workspace" }, { t: "Browse the historical catalogue", d: "92,000 earthquakes with filters and a time player.", href: appUrl("#catalog") }, { t: "See a significant event's scientific data", d: "Aftershock statistics, network solutions, downloads.", to: "/" }],
  student: [{ t: "Look inside the Earth", d: "A cutaway of the layers with earthquakes at depth.", href: appUrl("#interior") }, { t: "Watch a century of earthquakes", d: "Press play in the catalogue and see the plate boundaries appear.", href: appUrl("#catalog") }, { t: "Try a shaking scenario", d: "Place an earthquake under any city.", href: appUrl("#scenario") }, { t: "Follow today's earthquakes", d: "With plain-language explanations switched on.", to: "/" }],
  emergency: [{ t: "Monitor significant earthquakes", d: "Official advisories, shaking and exposure estimates as published.", to: "/" }, { t: "Follow your area", d: "Get notified about earthquakes near a place or in a region.", to: "/following" }, { t: "Sketch a scenario", d: "Estimated shaking rings and cities affected for a chosen earthquake.", href: appUrl("#scenario") }, { t: "Save the regions you cover", d: "Keep them in your workspace for quick access.", to: "/workspace" }],
  government: [{ t: "See where people and hazard overlap", d: "The forecast weighted by population nearby.", href: appUrl("#forecast") }, { t: "Save and compare regions", d: "Activity statistics and exports for the areas you are responsible for.", to: "/workspace" }, { t: "Monitor significant earthquakes", d: "With the official bulletins attached.", to: "/" }, { t: "Understand the model's limits", d: "What the forecast can and cannot tell you.", href: appUrl("#model") }],
  public: [{ t: "Check where you live", d: "Search for your city on the globe.", href: appUrl() }, { t: "Follow your area", d: "Get notified about earthquakes near you.", to: "/following" }, { t: "See what happened today", d: "Recent earthquakes worldwide.", to: "/" }, { t: "Learn the basics", d: "Magnitude, intensity and why nobody can predict earthquakes.", href: appUrl("#model") }],
};

export function WelcomePage() {
  const { account, saveProfile } = useAuth(), { setEdu } = useLive(), [msg, setMsg] = useState("");
  const purpose = account?.purpose || null;
  useEffect(() => { if (purpose === "student") setEdu(true); }, [purpose]);
  return (
    <div className="authwrap wide">
      <div className="pagehead"><h1>Welcome{account?.name ? `, ${account.name}` : ""}</h1></div>
      {account && !account.verified && <p className="notice warn">Please verify your email using the link we sent to {account.email}.</p>}
      {!purpose ? (
        <section className="panel"><header><h2>One question before you start</h2></header><div className="body stack" style={{ gap: 8 }}>
          <p className="dim">What will you mainly use SeismoSphere for? This only changes what you are shown first.</p>
          {PURPOSES.map((p) => <button key={p.id} className="btn" style={{ justifyContent: "flex-start" }} onClick={async () => setMsg((await saveProfile(account?.name || "", p.id)).message)}>{p.label}</button>)}
          {msg && <span className="small dim">{msg}</span>}</div></section>
      ) : (<>
        <p className="dim" style={{ marginTop: -8 }}>Suggested starting points for a {PURPOSES.find((p) => p.id === purpose)!.label.toLowerCase()}. {purpose === "student" ? "Plain-language explanations are now switched on (the book icon at the top turns them off)." : ""} Everything else on the site is open to you as well.</p>
        <div className="grid cols-2">{STARTS[purpose].map((s) => (
          <section className="panel" key={s.t}><div className="body"><h3>{s.to ? <Link to={s.to}>{s.t}</Link> : <a href={s.href}>{s.t}</a>}</h3><p className="dim small" style={{ marginTop: 4 }}>{s.d}</p></div></section>))}</div>
        <p className="small dim">Not the right fit? Change it any time in <Link to="/account">your account</Link>.</p></>)}
    </div>
  );
}
