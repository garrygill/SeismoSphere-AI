import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { BACKEND } from "./data";
import { supabase, type User } from "./backend";

// Accounts use Supabase Auth. Without a connected project (direct mode) the account pages explain
// that sign-in is not switched on; every public feature keeps working without an account.
export type Purpose = "scientist" | "student" | "emergency" | "government" | "public";
export const PURPOSES: { id: Purpose; label: string; blurb: string }[] = [
  { id: "scientist", label: "Scientist or researcher", blurb: "Catalogues, model details and data exports first." },
  { id: "student", label: "Student or educator", blurb: "Plain-language explanations switched on." },
  { id: "emergency", label: "Emergency response professional", blurb: "Live events, shaking and exposure first." },
  { id: "government", label: "Government or public institution", blurb: "Regional hazard and population exposure first." },
  { id: "public", label: "General public", blurb: "Your area and the earthquakes near it first." },
];
export interface Account extends User { name: string; purpose: Purpose | null; verified: boolean; provider: string; }
type Result = { ok: boolean; message: string };

interface Auth {
  available: boolean; loading: boolean; account: Account | null; recovering: boolean;
  signUp: (email: string, password: string, name: string, purpose: Purpose) => Promise<Result>;
  signIn: (email: string, password: string) => Promise<Result>;
  signInWithGoogle: (next?: string) => Promise<Result>;
  signOut: () => Promise<void>;
  requestReset: (email: string) => Promise<Result>;
  setPassword: (password: string) => Promise<Result>;
  saveProfile: (name: string, purpose: Purpose | null) => Promise<Result>;
  resendVerification: (email: string) => Promise<Result>;
  deleteAccount: () => Promise<Result>;
}
const Ctx = createContext<Auth | null>(null);
export const useAuth = () => useContext(Ctx)!;
const OFF: Result = { ok: false, message: "Accounts are not switched on for this site yet." };
const at = location.pathname.indexOf("/live/"), ROOT = location.origin + (at >= 0 ? location.pathname.slice(0, at + 6) : "/live/");

/** Friendlier wording for the errors people actually hit. */
function explain(msg: string): string {
  if (/invalid login credentials/i.test(msg)) return "That email and password do not match an account.";
  if (/email not confirmed/i.test(msg)) return "Please verify your email first. Use the link we sent you, or ask for a new one below.";
  if (/already registered|already been registered/i.test(msg)) return "An account with that email already exists. Try signing in.";
  if (/rate limit|too many/i.test(msg)) return "Too many attempts. Please wait a minute and try again.";
  if (/provider is not enabled/i.test(msg)) return "Google sign-in is not set up for this site yet.";
  if (/password/i.test(msg) && /(least|weak|short)/i.test(msg)) return "That password is too weak. Use at least 8 characters.";
  if (/failed to fetch|network/i.test(msg)) return "The account service could not be reached. Check your connection and try again.";
  return msg;
}
const done = (error: { message: string } | null, message: string): Result => (error ? { ok: false, message: explain(error.message) } : { ok: true, message });

export function AuthProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(null), [loading, setLoading] = useState(BACKEND), [recovering, setRecovering] = useState(false);

  const load = useCallback(async (u: any | null) => {
    if (!u) { setAccount(null); return; }
    const p = await supabase().from("profiles").select("display_name, purpose, is_admin").eq("user_id", u.id).maybeSingle();
    setAccount({ id: u.id, email: u.email || "", admin: !!p.data?.is_admin, name: p.data?.display_name || u.user_metadata?.display_name || u.user_metadata?.full_name || "",
      purpose: (p.data?.purpose as Purpose) || (u.user_metadata?.purpose as Purpose) || null, verified: !!u.email_confirmed_at, provider: u.app_metadata?.provider || "email" });
  }, []);

  useEffect(() => {
    if (!BACKEND) return;
    supabase().auth.getSession().then(({ data }) => load(data.session?.user ?? null)).finally(() => setLoading(false));
    const { data } = supabase().auth.onAuthStateChange((event, session) => { if (event === "PASSWORD_RECOVERY") setRecovering(true); load(session?.user ?? null); });
    return () => data.subscription.unsubscribe();
  }, [load]);

  const value = useMemo<Auth>(() => ({
    available: BACKEND, loading, account, recovering,
    signUp: async (email, password, name, purpose) => {
      if (!BACKEND) return OFF;
      const { data, error } = await supabase().auth.signUp({ email, password, options: { data: { display_name: name, purpose }, emailRedirectTo: ROOT + "welcome" } });
      if (error) return done(error, "");
      return { ok: true, message: data.session ? "Account created." : "Account created. Check your inbox and follow the link to verify your email, then sign in." };
    },
    signIn: async (email, password) => (BACKEND ? done((await supabase().auth.signInWithPassword({ email, password })).error, "Signed in.") : OFF),
    signInWithGoogle: async (next) => (BACKEND ? done((await supabase().auth.signInWithOAuth({ provider: "google", options: { redirectTo: ROOT + (next || "welcome") } })).error, "Redirecting to Google…") : OFF),
    signOut: async () => { if (BACKEND) await supabase().auth.signOut(); setAccount(null); },
    requestReset: async (email) => (BACKEND ? done((await supabase().auth.resetPasswordForEmail(email, { redirectTo: ROOT + "reset-password" })).error, "If an account exists for that address, a reset link is on its way.") : OFF),
    setPassword: async (password) => { if (!BACKEND) return OFF; const r = done((await supabase().auth.updateUser({ password })).error, "Password updated."); if (r.ok) setRecovering(false); return r; },
    saveProfile: async (name, purpose) => {
      if (!BACKEND || !account) return OFF;
      const { error } = await supabase().from("profiles").update({ display_name: name || null, purpose }).eq("user_id", account.id);
      if (!error) setAccount({ ...account, name, purpose });
      return done(error, "Saved.");
    },
    resendVerification: async (email) => (BACKEND ? done((await supabase().auth.resend({ type: "signup", email, options: { emailRedirectTo: ROOT + "welcome" } })).error, "Verification email sent.") : OFF),
    deleteAccount: async () => { if (!BACKEND) return OFF; const { error } = await supabase().rpc("delete_my_account"); if (!error) { await supabase().auth.signOut(); setAccount(null); } return done(error, "Your account and saved items were deleted."); },
  }), [loading, account, recovering]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Wrap a page that needs an account. Public pages never use this. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { account, loading, available } = useAuth(), loc = useLocation();
  if (loading) return <div className="panel"><div className="skeleton" /><div className="skeleton" /></div>;
  if (!account) return <Navigate to={`/sign-in?next=${encodeURIComponent(loc.pathname)}${available ? "" : "&off=1"}`} replace />;
  return <>{children}</>;
}
