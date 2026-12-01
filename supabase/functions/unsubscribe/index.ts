// One-click unsubscribe from email alerts. The link in every alert email carries the recipient's own token.
import { db } from "../_shared/server.ts";

Deno.serve(async (req) => {
  const token = new URL(req.url).searchParams.get("token") || "";
  if (!/^[0-9a-f-]{36}$/i.test(token)) return new Response("That unsubscribe link is not valid.", { status: 400 });
  const r = await db().from("notification_prefs").update({ email: false }).eq("unsubscribe_token", token).select("user_id");
  const ok = !r.error && (r.data || []).length > 0;
  return new Response(ok ? "You are unsubscribed from SeismoSphere email alerts. You can switch them back on from the Following page." : "That unsubscribe link was not recognised.", { status: ok ? 200 : 404, headers: { "content-type": "text/plain; charset=utf-8" } });
});
