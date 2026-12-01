// Find news coverage for the earthquakes in active coverage, using the GDELT index.
// Articles are matched by place, timing and wording, de-duplicated, and stored with their publisher and link.
import { job, getText, rowEvent, iso } from "../_shared/server.ts";
import { selectArticles, placeTokens, whatWeKnow, type Article, type Advisory } from "../_shared/intel.ts";

Deno.serve(job("News (GDELT)", async (sb) => {
  const now = Date.now();
  const act = await sb.from("events").select("*").eq("significant", true).in("lifecycle", ["new", "developing", "aftershock_monitoring"]).order("news_checked_at", { ascending: true, nullsFirst: true }).limit(3);
  let n = 0;
  for (const r of act.data || []) {
    const e = rowEvent(r), toks = placeTokens(e.place).slice(0, 2);
    await sb.from("events").update({ news_checked_at: iso(now) }).eq("id", e.id);
    if (!toks.length) continue;
    const days = Math.min(30, Math.max(1, Math.ceil((now - e.time) / 864e5) + 1));
    const q = encodeURIComponent(`(earthquake OR quake OR tsunami) ${toks.map((t) => `"${t}"`).join(" ")}`);
    let j: any = {};
    try { j = JSON.parse(await getText(`https://api.gdeltproject.org/api/v2/doc/doc?query=${q}&mode=artlist&format=json&maxrecords=75&timespan=${days}d&sort=datedesc`, 6000)); } catch (_) { continue; }   // GDELT asks for at most one request every five seconds
    const raw: Article[] = (j.articles || []).map((a: any) => ({ url: a.url, title: a.title, publisher: a.domain, lang: a.language, country: a.sourcecountry, image: a.socialimage || null,
      time: Date.parse(String(a.seendate).replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z")) })).filter((a: Article) => a.title && !isNaN(a.time));
    const picked = selectArticles(raw, e, now, 25);
    if (!picked.length) continue;
    await sb.from("articles").upsert(picked.map((a) => ({ event_id: e.id, url: a.url, title: a.title, publisher: a.publisher, published_at: iso(a.time), lang: a.lang ?? null, country: a.country ?? null, image: a.image ?? null, score: a.score ?? 0, duplicates: a.duplicates ?? 0 })), { onConflict: "event_id,url" });
    await sb.from("timeline_entries").upsert(picked.slice(0, 8).map((a) => ({ id: `${e.id}:news:${a.url}`, event_id: e.id, category: "news", title: a.title, source: a.publisher, url: a.url, published_at: iso(a.time), status: "reported" })), { onConflict: "id", ignoreDuplicates: true });
    // refresh the summary so newly reported claims and any disagreement between them appear
    const [adv, shocks] = await Promise.all([sb.from("advisories").select("*").eq("event_id", e.id), sb.from("events").select("*").eq("parent_id", e.id).limit(2000)]);
    const advisories: Advisory[] = (adv.data || []).map((a: any) => ({ source: a.source, title: a.title, url: a.url, time: Date.parse(a.issued_at) }));
    const d = r.detail || {};
    await sb.from("events").update({ summary: whatWeKnow(e, { now, advisories, articles: picked, aftershocks: (shocks.data || []).map(rowEvent), pager: d.pager, shakemap: d.shakemap, dyfi: d.dyfi, oaf: d.oaf }) }).eq("id", e.id);
    n += picked.length;
  }
  return n;
}));
