// Landing page: the hero globe, the live activity overview and the coverage example.
// Everything shown comes from the public USGS feeds at load time; nothing is hard-coded.
const $ = (s) => document.querySelector(s);
const FEED = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/";
const el = (tag, text, attrs) => { const e = document.createElement(tag); if (text != null) e.textContent = text; for (const k in attrs || {}) e.setAttribute(k, attrs[k]); return e; };
const utc = (t) => new Date(t).toISOString().replace("T", " ").slice(0, 16);
const ago = (t) => { const s = (Date.now() - t) / 1000; return s < 90 ? "just now" : s < 3600 ? Math.round(s / 60) + " min ago" : s < 36 * 3600 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " days ago"; };
const coverUrl = (id) => "live/?r=" + encodeURIComponent("/earthquake/" + id);
const quake = (f) => ({ id: f.id, mag: f.properties.mag, place: f.properties.place || "Location not yet named", time: f.properties.time, updated: f.properties.updated, status: f.properties.status, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], depth: f.geometry.coordinates[2], alert: f.properties.alert, felt: f.properties.felt, tsunami: f.properties.tsunami, mmi: f.properties.mmi, net: f.properties.net });

let globe = null, recent = [], layers = { live: true };
const read = $("#read");
function say(title, body) { read.replaceChildren(el("b", title), ...(Array.isArray(body) ? body : [document.createTextNode(body)])); }

// ---- hero globe -------------------------------------------------------------------
function parseLines(buf) {
  const n = new DataView(buf).getUint32(0, true), lens = new Uint16Array(buf, 4, n);
  const pts = new Int16Array(buf, 4 + 2 * n + (n % 2 ? 2 : 0)), out = [];
  for (let i = 0, o = 0; i < n; i++) { out.push(pts.subarray(o, o + lens[i] * 2)); o += lens[i] * 2; }
  return out;
}
function drawMarkers() {
  if (!globe) return;
  const day = Date.now() - 864e5;
  globe.setMarkers("live", layers.live ? recent.map((q) => ({ lon: q.lon, lat: q.lat, size: 7 + Math.max(0, q.mag - 4.5) * 7, color: [1, 0.42, 0.33], pulse: q.time > day })) : []);
}
function show(q) {
  const a = el("a", "View live coverage", { href: coverUrl(q.id) });
  say("Observed · " + (q.status === "reviewed" ? "reviewed" : "automatic, may be revised"), [el("div", `M ${q.mag.toFixed(1)} · ${q.place}`), el("div", `${utc(q.time)} UTC · ${Math.round(q.depth)} km deep · `), a]);
  globe.setMarkers("pick", [{ lon: q.lon, lat: q.lat, size: 24, color: [1, 1, 1], pulse: false }]);
}
async function startGlobe() {
  const stage = $("#stage"), canvas = $("#globe");
  try {
    const { Globe } = await import("../app/src/globe.js?v=12");
    globe = new Globe(canvas, $("#labels"));
    globe.showLabels = false; globe.view.lon = -150; globe.view.lat = 22; globe.view.dist = stage.clientWidth < 700 ? 3.3 : 2.75;
    const bin = (p) => fetch("app/data/" + p).then((r) => { if (!r.ok) throw new Error(p); return r.arrayBuffer(); });
    const [land, borders, faults, plates] = await Promise.all([bin("land.bin"), bin("borders.bin"), bin("faults.bin"), bin("plates.bin")]);
    globe.setLand(parseLines(land));
    globe.setLines("borders", parseLines(borders), [0.34, 0.42, 0.5], 1.0016, 0.55);
    globe.setLines("faults", parseLines(faults), [1, 0.82, 0.4], 1.0024, 0.8);
    globe.setLines("plates", parseLines(plates), [1, 0.36, 0.78], 1.003, 0.9).visible = false;
    // the page should scroll normally over the globe; zoom with pinch or ctrl+scroll
    stage.addEventListener("wheel", (e) => { if (!e.ctrlKey) e.stopPropagation(); }, { capture: true });
    let spin = !matchMedia("(prefers-reduced-motion: reduce)").matches, last = performance.now();
    const stop = () => { spin = false; }; canvas.addEventListener("pointerdown", stop); canvas.addEventListener("keydown", stop);
    const turn = (t) => { if (!spin) return; globe.view.lon += (t - last) * 0.0035; last = t; requestAnimationFrame(turn); }; requestAnimationFrame(turn);
    globe.on("click", (ll) => {
      let best = null, bd = 1e9;
      for (const q of layers.live ? recent : []) { const d = Math.hypot((q.lon - ll.lon + 540) % 360 - 180, q.lat - ll.lat) ; if (d < bd) { bd = d; best = q; } }
      if (best && bd < 3 * (globe.view.dist - 1)) show(best); else { globe.setMarkers("pick", []); say("Nothing selected", "Click an orange marker to see that earthquake."); }
    });
    document.querySelectorAll(".stage .chips button").forEach((b) => b.addEventListener("click", () => {
      const on = b.getAttribute("aria-pressed") !== "true"; b.setAttribute("aria-pressed", on);
      if (b.dataset.layer === "live") { layers.live = on; drawMarkers(); } else globe.setVisible(b.dataset.layer, on);
    }));
    drawMarkers();
    if (!recent.length) say("Globe ready", "Waiting for the earthquake feed…");
  } catch (e) {
    canvas.remove(); document.querySelector(".stage .chips").remove(); read.remove();
    const f = el("div", null, { class: "fallback" }); f.append(el("p", "The 3D globe could not start in this browser (it needs WebGL). The live monitor and the data tables below work without it.")); stage.append(f);
  }
}

// ---- live overview ----------------------------------------------------------------
async function loadFeed() {
  const stamp = $("#stamp");
  try {
    const j = await fetch(FEED + "2.5_week.geojson", { cache: "no-store" }).then((r) => { if (!r.ok) throw new Error("USGS answered " + r.status); return r.json(); });
    const all = j.features.filter((f) => f.properties.type === "earthquake" && f.properties.mag != null).map(quake), now = Date.now();
    recent = all.filter((q) => q.mag >= 4.5).sort((a, b) => b.time - a.time);
    const top = recent.reduce((m, q) => (!m || q.mag > m.mag ? q : m), null);
    $("#s24").textContent = all.filter((q) => now - q.time < 864e5).length.toLocaleString("en-US");
    $("#s7").textContent = recent.length.toLocaleString("en-US");
    $("#smax").textContent = top ? "M " + top.mag.toFixed(1) : "none";
    if (top) $("#smaxl").replaceChildren(document.createTextNode("largest in the last 7 days: "), el("a", top.place, { href: coverUrl(top.id) }));
    $("#srev").textContent = recent.length ? Math.round(100 * recent.filter((q) => q.status === "reviewed").length / recent.length) + "%" : "–";
    const rows = recent.slice(0, 6).map((q) => {
      const tr = el("tr"), td = el("td"); td.append(el("a", q.place, { href: coverUrl(q.id) }));
      tr.append(td, el("td", q.mag.toFixed(1), { class: "n" }), el("td", Math.round(q.depth) + " km", { class: "n" }), el("td", utc(q.time), { class: "n" }), el("td", q.status === "reviewed" ? "reviewed" : "automatic", { class: "n" }));
      return tr;
    });
    $("#latest").replaceChildren(...(rows.length ? rows : [el("tr")]));
    if (!rows.length) $("#latest").firstChild.append(el("td", "The feed lists no M 4.5+ earthquakes in the last 7 days.", { colspan: 5 }));
    stamp.textContent = `Source: USGS Earthquake Hazards Program real-time feed, generated ${utc(j.metadata.generated)} UTC. This page checked it ${utc(now).slice(11)} UTC and checks again every 5 minutes.`;
    $("#stagecap").textContent = `${recent.length} observed earthquakes of magnitude 4.5 or larger from the past 7 days (USGS feed, generated ${utc(j.metadata.generated)} UTC). Pulsing markers are from the last 24 hours. Drag to rotate, click a marker for details.`;
    drawMarkers();
    if (globe && read.isConnected && !read.querySelector("a")) say("Recent earthquakes", "Click an orange marker to see that earthquake.");
  } catch (e) {
    stamp.textContent = "The USGS feed could not be reached just now (" + e.message + "). No figures are shown rather than old ones. It will be tried again in a minute.";
    if (!recent.length) { $("#latest").replaceChildren(el("tr")); $("#latest").firstChild.append(el("td", "Live data unavailable.", { colspan: 5 })); if (read.isConnected) say("Live data unavailable", "The earthquake feed did not answer. The globe still shows faults and plate boundaries."); }
    setTimeout(loadFeed, 60000); return;
  }
  setTimeout(loadFeed, 5 * 60000);
}

// ---- coverage example ---------------------------------------------------------------
async function loadCover() {
  const box = $("#cover");
  try {
    const j = await fetch(FEED + "significant_month.geojson", { cache: "no-store" }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });
    const q = j.features.filter((f) => f.properties.type === "earthquake").map(quake).sort((a, b) => b.time - a.time)[0];
    if (!q) { box.replaceChildren(el("header")); box.firstChild.append(el("h3", "No significant earthquakes in the USGS list for the past 30 days."), el("p", "The live monitor still lists every recorded event.")); return; }
    const head = el("header"); head.append(el("h3", `M ${q.mag.toFixed(1)} · ${q.place}`), el("p", `${utc(q.time)} UTC · ${ago(q.time)} · record last updated ${utc(q.updated)} UTC`));
    const row = (kind, cls, parts) => { const d = el("div"), dt = el("dt"), dd = el("dd"); dt.append(el("span", kind, { class: "kind " + cls })); dd.append(...parts); d.append(dt, dd); return d; };
    const b = (t) => el("b", t), t = (s) => document.createTextNode(s), dl = el("dl");
    dl.append(row("Observed", "obs", [b(`Magnitude ${q.mag.toFixed(1)}, ${Math.round(q.depth)} km deep`), t(`, at ${Math.abs(q.lat).toFixed(2)}°${q.lat >= 0 ? "N" : "S"} ${Math.abs(q.lon).toFixed(2)}°${q.lon >= 0 ? "E" : "W"}. ${q.status === "reviewed" ? "Reviewed by a seismologist." : "Automatic solution, not yet reviewed; values may change."} Source: USGS (network ${q.net}).`)]));
    dl.append(row("Observed", "obs", q.felt ? [b(`${q.felt.toLocaleString("en-US")} felt reports`), t(" submitted to USGS “Did You Feel It?”. Reports come from people with internet access and are not a count of people affected.")] : [t("No felt reports have been submitted to USGS for this event.")]));
    dl.append(row("Estimated", "est", q.alert ? [b("USGS PAGER alert level: " + q.alert), t(" (on its green, yellow, orange, red scale). This is a USGS model estimate of impact, not a count, and it is revised as data arrives.")] : [t("USGS has not published a PAGER impact estimate for this event. Impact estimate unavailable.")]));
    dl.append(row("Official", "obs", q.tsunami ? [b("Tsunami information exists for this event."), t(" Read the bulletin from the issuing centre on the coverage page or at tsunami.gov. SeismoSphere does not issue or interpret warnings.")] : [b("Advisory status unavailable."), t(" The feed carries no tsunami message for this event, which is not a statement that there is no threat. Check tsunami.gov or your national centre.")]));
    dl.append(row("Forecast", "fc", [t("The coverage page gives the probability of aftershocks above several magnitudes for the next day, week and month. These are probabilities from past sequences, not predictions of a specific aftershock.")]));
    const foot = el("footer"); foot.append(el("a", "Open live coverage", { class: "btn small", href: coverUrl(q.id) }), el("span", `Read from the USGS significant-earthquakes feed at ${utc(Date.now()).slice(11)} UTC.`));
    box.replaceChildren(head, dl, foot);
  } catch (e) {
    box.replaceChildren(el("header")); box.firstChild.append(el("h3", "Live example unavailable"), el("p", "The USGS feed could not be reached, so no event is shown. Open the live monitor to try again."));
  }
}

startGlobe(); loadFeed(); loadCover();
