// Helpers shared by the SeismoSphere Live server functions (Supabase Edge Functions, Deno).
// Secrets are read from the function environment and never reach the browser.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { lifecycle, isSignificant, regionOf, type QuakeEvent } from "./intel.ts";

export const db = (): SupabaseClient => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const UA = "SeismoSphereLive/1.0 (earthquake monitoring; contact via project repository)";

/** Callers must present the scheduler's shared secret, or be a signed-in administrator. */
export async function authorised(req: Request, sb: SupabaseClient): Promise<boolean> {
  const secret = Deno.env.get("CRON_SECRET");
  if (secret && req.headers.get("x-cron-secret") === secret) return true;
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const { data } = await sb.auth.getUser(token);
  if (!data.user) return false;
  const p = await sb.from("profiles").select("is_admin").eq("user_id", data.user.id).maybeSingle();
  return !!p.data?.is_admin;
}

// Polite fetching: a timeout, an identifying user agent, and a minimum gap between calls to the same host.
const lastCall = new Map<string, number>();
export async function getText(url: string, minGapMs = 0, timeoutMs = 20000): Promise<string> {
  const host = new URL(url).host, wait = (lastCall.get(host) || 0) + minGapMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall.set(host, Date.now());
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { "user-agent": UA, accept: "application/json, application/xml, text/xml, */*" } });
    if (!r.ok) throw new Error(`${host} answered ${r.status}`);
    return await r.text();
  } finally { clearTimeout(t); }
}
export const getJson = async (url: string, minGapMs = 0) => JSON.parse(await getText(url, minGapMs));

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, x-client-info, apikey, content-type, x-cron-secret" };
/** Run one ingestion job: check the caller, record the run for the status page, and report the outcome. */
export function job(source: string, fn: (sb: SupabaseClient) => Promise<number>) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
    const sb = db();
    if (!(await authorised(req, sb))) return new Response(JSON.stringify({ error: "not authorised" }), { status: 401, headers: { ...cors, "content-type": "application/json" } });
    const run = await sb.from("ingest_runs").insert({ source }).select("id").single();
    try {
      const rows = await fn(sb);
      await sb.from("ingest_runs").update({ finished_at: new Date().toISOString(), ok: true, rows }).eq("id", run.data?.id);
      return new Response(JSON.stringify({ ok: true, rows }), { headers: { ...cors, "content-type": "application/json" } });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      await sb.from("ingest_runs").update({ finished_at: new Date().toISOString(), ok: false, error }).eq("id", run.data?.id);
      return new Response(JSON.stringify({ ok: false, error }), { status: 502, headers: { ...cors, "content-type": "application/json" } });
    }
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
export function eventRow(e: QuakeEvent, now: number, keep?: { admin_pinned?: boolean; archived_at?: string | null }) {
  let state = lifecycle(e, now);
  if (keep?.admin_pinned && state === "archived") state = "aftershock_monitoring";
  if (keep?.archived_at) state = "archived";
  return {
    id: e.id, source: e.source, mag: e.mag, mag_type: e.magType ?? null, place: e.place, lon: e.lon, lat: e.lat, depth_km: e.depth, origin_time: iso(e.time), updated_at: iso(e.updated || e.time),
    review_status: e.reviewStatus, tsunami_flag: !!e.tsunamiFlag, alert: e.alert ?? null, mmi: e.mmi ?? null, cdi: e.cdi ?? null, felt: e.felt ?? null, sig: e.sig ?? null, url: e.url ?? null,
    region_id: regionOf(e.lon, e.lat).id, significant: isSignificant(e), lifecycle: state,
  };
}
export const rowEvent = (r: any): QuakeEvent => ({
  id: r.id, source: r.source, mag: r.mag, magType: r.mag_type, place: r.place, lon: r.lon, lat: r.lat, depth: r.depth_km, time: Date.parse(r.origin_time), updated: Date.parse(r.updated_at),
  reviewStatus: r.review_status, tsunamiFlag: r.tsunami_flag, alert: r.alert, mmi: r.mmi, cdi: r.cdi, felt: r.felt, sig: r.sig, url: r.url, parentId: r.parent_id, alsoReportedBy: r.also_reported || [],
});
export { iso };
