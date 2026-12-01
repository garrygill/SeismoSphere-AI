import { Globe } from "./globe.js?v=8";
import { Forecast, prob, dist, bearing, compass, mmi, mmiRadius, MMI, mmiClass, ruptureLength, aftershocks, ramp, RAMPS, cssRamp, D2R } from "./hazard.js?v=8";
import { lineChart, barChart, esc } from "./charts.js?v=8";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const T_START = 1973;

// ---- formatting ---------------------------------------------------------------
const pct = (p) => p < 0.0005 ? "<0.1%" : p > 0.995 ? ">99%" : p < 0.0995 ? (p * 100).toFixed(1) + "%" : Math.round(p * 100) + "%";
const fpop = (n) => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
const fyears = (y) => !isFinite(y) || y > 1e6 ? ">1 million yr" : y >= 1000 ? Math.round(y / 100) * 100 + " yr" : y >= 10 ? Math.round(y) + " yr" : y.toFixed(1) + " yr";
const fll = (lon, lat) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? "E" : "W"}`;
const fkm = (k) => k < 10 ? k.toFixed(1) + " km" : Math.round(k) + " km";
const fdate = (min) => new Date(Date.UTC(1900, 0, 1) + min * 60000).toISOString().slice(0, 10);
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);

// ---- loading ------------------------------------------------------------------
const get = (p, kind) => fetch("data/" + p).then((r) => { if (!r.ok) throw new Error(p + " " + r.status); return r[kind](); });
function parseLines(buf) {
  const n = new DataView(buf).getUint32(0, true), lens = new Uint16Array(buf, 4, n);
  const pts = new Int16Array(buf, 4 + 2 * n + (n % 2 ? 2 : 0)), out = [];
  for (let i = 0, o = 0; i < n; i++) { out.push(pts.subarray(o, o + lens[i] * 2)); o += lens[i] * 2; }
  return out;
}
function parseCatalog(buf) {
  const n = new DataView(buf).getUint32(0, true); let o = 4;
  const take = (T, bytes) => { const a = new T(buf.slice(o, o + n * bytes)); o += n * bytes; return a; };
  const tmin = take(Int32Array, 4), lo = take(Int16Array, 2), la = take(Int16Array, 2), de = take(Uint16Array, 2), mg = take(Uint8Array, 1), mn = take(Uint8Array, 1);
  const c = { n, tmin, lon: new Float32Array(n), lat: new Float32Array(n), dep: new Float32Array(n), mag: new Float32Array(n), main: new Float32Array(n), year: new Float32Array(n) };
  for (let i = 0; i < n; i++) { c.lon[i] = lo[i] / 100; c.lat[i] = la[i] / 100; c.dep[i] = de[i] / 10; c.mag[i] = mg[i] / 10; c.main[i] = mn[i]; c.year[i] = 1900 + tmin[i] / 525949.2; }
  return c;
}

const S = {
  tab: "forecast", mag: 6, radius: 100, years: 30, layer: "model", opacity: 0.85,
  cat: { minMag: 5.5, y0: 1973, y1: 2027, maxDep: 700, mainOnly: false, color: "depth" },
  scen: { mag: 7, depth: 15, lon: null, lat: null, label: "", ageDays: 0 },
  point: null, field: null, playing: null, live: [], showLive: true, showVolc: false, sheet: "half",
};
let globe, fc, cat, places, population, volcanoes, cities, faults, faultMeta, plates, plateMeta, model;

const FAULT_COLORS = ["#6fb7ff", "#ff7b6b", "#ffd166", "#ff5cc8", "#7be0a1", "#b6c2cf"].map(rgb);
const PLATE_COLORS = { SUB: "#ff5cc8", OSR: "#7be0a1", OTF: "#ffd166", OCB: "#ff9d5c", CRB: "#6fb7ff", CTF: "#ffd166", CCB: "#ff7b6b" };

init().catch((e) => { $("#loadmsg").textContent = "Could not load the data: " + e.message; console.error(e); });

async function init() {
  globe = new Globe($("#globe"), $("#labels"));
  const [land, borders, fbin, fmeta, pbin, pmeta, cbin, pl, ci, meta, fbuf, popbuf, vj] = await Promise.all([
    get("land.bin", "arrayBuffer"), get("borders.bin", "arrayBuffer"), get("faults.bin", "arrayBuffer"), get("faults_meta.json", "json"),
    get("plates.bin", "arrayBuffer"), get("plates_meta.json", "json"), get("catalog.bin", "arrayBuffer"), get("catalog_places.json", "json"),
    get("cities.json", "json"), get("model.json", "json"), get("forecast.bin", "arrayBuffer"), get("population.bin", "arrayBuffer"), get("volcanoes.json", "json"),
  ]);
  model = meta; fc = new Forecast(meta, fbuf); cat = parseCatalog(cbin);
  population = Float32Array.from(new Uint16Array(popbuf), (v) => 10 ** (v / 65535 * 8) - 1);
  places = new Map(pl.idx.map((k, j) => [k, pl.place[j]]));
  cities = ci.name.map((name, i) => ({ name, cc: ci.cc[i], lon: ci.lon[i], lat: ci.lat[i], pop: ci.pop[i] }));
  volcanoes = vj.name.map((name, i) => ({ name, country: vj.country[i], lon: vj.lon[i], lat: vj.lat[i], elev: vj.elev[i], type: vj.type[i], last: vj.last[i], rank: vj.rank[i] }));
  faults = parseLines(fbin); faultMeta = fmeta; plates = parseLines(pbin); plateMeta = pmeta;

  globe.setLand(parseLines(land));
  globe.setLines("borders", parseLines(borders), [0.34, 0.42, 0.5], 1.0016, 0.55);
  globe.setLines("faults", faults, (i) => FAULT_COLORS[fmeta.faults[i][1]], 1.0024, 0.95);
  globe.setLines("plates", plates, (i) => rgb(PLATE_COLORS[pmeta.order[pmeta.cls[i]]]), 1.003, 0.9).visible = false;
  globe.setQuakes(cat);
  globe.setLabels(cities);
  globe.hazard.visible = true;
  colorQuakes(); applyCatalog(); updateForecast(); initInterior();
  buildModelTab(); buildBigList(); bindUI(); bindSheet();
  globe.on("click", ([lon, lat], e) => {
    const ev = liveAt(e);
    if (ev) openLive(ev); else if (S.tab === "scenario") setScenario(lon, lat); else inspect(lon, lat);
  });
  globe.on("hover", hover);
  $("#loading").hidden = true;
  loadLive();
  window.seismosphere = window.feura = { S, globe, fc, inspect, setScenario, setTab };   // handy in the console
}

// ---- narrow-screen sheet ---------------------------------------------------------
const isNarrow = () => window.innerWidth <= 1080;
const HEAD = 58;
function sheetHeights() {
  const h = window.innerHeight, top = $("header").offsetHeight + 6;
  return { peek: HEAD, half: Math.round(Math.max(HEAD + 120, Math.min(h * 0.46, h - top - 140))), full: h - top };
}
function setSheet(size) {
  S.sheet = size; document.body.dataset.size = size;
  document.documentElement.style.setProperty("--sheet", sheetHeights()[size] + "px");
  $("#sheettoggle").setAttribute("aria-expanded", size !== "peek");
  if (size === "full") setLayersOpen(false);
  layout();
}
function setLayersOpen(on) { document.body.classList.toggle("layers-open", on); $("#layerbtn").setAttribute("aria-expanded", on); }
function layout() {
  if (!isNarrow()) { globe.setOffset(0, 0); return; }
  const hs = sheetHeights(), cover = S.sheet === "peek" ? hs.peek : hs.half;      // keep the globe centred in the visible area
  globe.setOffset(0, -(cover - $("header").offsetHeight) / 2);
}
function showSheet(which) {
  document.body.dataset.sheet = which;
  $$("#sheethead button[data-sheet]").forEach((b) => b.setAttribute("aria-selected", b.dataset.sheet === which));
  if (S.sheet === "peek") setSheet("half"); else layout();
  const sc = $(which === "left" ? "#left .scroll:not([hidden])" : "#report"); if (sc && which === "right") sc.scrollTop = 0;
}
function bindSheet() {
  const head = $("#sheethead"), root = document.documentElement;
  let drag = null;
  const tap = (el) => {
    const tabBtn = el && el.closest("button[data-sheet]");
    if (tabBtn) { if (document.body.dataset.sheet === tabBtn.dataset.sheet && S.sheet !== "peek") return; showSheet(tabBtn.dataset.sheet); }
    else setSheet(S.sheet === "peek" ? "half" : "peek");
  };
  head.addEventListener("pointerdown", (e) => {
    drag = { y: e.clientY, h: sheetHeights()[S.sheet], moved: 0, el: e.target, id: e.pointerId };
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = drag.y - e.clientY; drag.moved = Math.max(drag.moved, Math.abs(dy));
    if (drag.moved < 6) return;
    document.body.classList.add("dragging");
    const hs = sheetHeights(); drag.cur = Math.max(hs.peek, Math.min(hs.full, drag.h + dy));
    root.style.setProperty("--sheet", drag.cur + "px");
    document.body.dataset.size = drag.cur <= hs.peek + 24 ? "peek" : "half";
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null; document.body.classList.remove("dragging");
    if (d.moved < 6 || d.cur == null) { if (e.type === "pointerup") tap(d.el); else setSheet(S.sheet); return; }
    const hs = sheetHeights(), up = d.cur > d.h;
    // snap to the nearest stop, biased in the direction of the drag
    const order = ["peek", "half", "full"], near = order.reduce((a, b) => Math.abs(hs[a] - d.cur) < Math.abs(hs[b] - d.cur) ? a : b);
    let pick = near;
    if (near === S.sheet && Math.abs(d.cur - d.h) > 40) pick = order[Math.max(0, Math.min(2, order.indexOf(S.sheet) + (up ? 1 : -1)))];
    setSheet(pick);
  };
  head.addEventListener("pointerup", end); head.addEventListener("pointercancel", end);
  // keyboard activation (pointer taps are handled above)
  head.addEventListener("click", (e) => { if (e.detail === 0) tap(e.target); });
  $("#layerbtn").addEventListener("click", () => setLayersOpen(!document.body.classList.contains("layers-open")));
  $("#searchbtn").addEventListener("click", () => {
    const on = !document.body.classList.contains("search-open");
    document.body.classList.toggle("search-open", on); $("#searchbtn").setAttribute("aria-expanded", on);
    if (on) $("#q").focus();
  });
  $("#globe").addEventListener("pointerdown", () => { setLayersOpen(false); document.body.classList.remove("search-open"); });
  window.addEventListener("resize", () => setSheet(S.sheet));
  setSheet(S.sheet);
}

// ---- forecast layer -----------------------------------------------------------
// Probability colour scale: logit-spaced so that 50%, 90% and 99% are told apart, not all saturated.
const logit = (p) => Math.log(p / (1 - p));
const LG0 = logit(0.001), LG1 = logit(0.99);
const probT = (p) => (logit(Math.min(0.99, Math.max(1e-7, p))) - LG0) / (LG1 - LG0);
const RECENT_YEARS = 15;
const LAYER_HELP = {
  model: "Long-term chance from the ML model. The colour scale is stretched at the top so the most likely stretches of a boundary stand apart from the rest.",
  risk: "Chance multiplied by the number of people living within the chosen distance. Bright areas are where many people are likely to have such an earthquake nearby. Remote boundaries fade out.",
  change: "The last 15 years compared with each place's own average since 1973. Orange is busier than usual, blue is quieter. Quiet does not mean safe, and it does not mean overdue.",
  reference: "The standard method: past earthquakes smoothed on a map, with no fault information.",
  ratio: "Where the ML model moves the forecast up or down relative to smoothed seismicity alone.",
  b: "How fast earthquake numbers fall with size. Low values mean a larger share of big events.",
};
let lens = null;      // per-cell grids that do not depend on the question
function buildLens() {
  const end = model.catalog.end, t0 = end - RECENT_YEARS, a = new Float32Array(fc.n), b = new Float32Array(fc.n);
  for (let i = 0; i < cat.n; i++) {
    if (!cat.main[i] || cat.dep[i] > 70 || cat.year[i] < T_START) continue;
    (cat.year[i] < t0 ? a : b)[fc.cell(cat.lon[i], cat.lat[i])]++;
  }
  lens = { past: a, recent: b, yearsPast: t0 - T_START, t0 };
}

function updateForecast() {
  const { nlon, nlat, n } = fc, rgba = new Uint8Array(n * 4);
  if (!lens) buildLens();
  const put = (i, c, vis) => { rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = c[3] * 255 * vis; };
  const even = (labels) => labels.map((l, k) => [k / (labels.length - 1), l]);
  const f = fc.rateField(S.layer === "reference" ? "reference" : "model", S.mag, S.radius);
  const q = `M ≥ ${S.mag.toFixed(1)} within ${S.radius} km in the next ${S.years} year${S.years > 1 ? "s" : ""}`;
  S.field = f;
  // context grids for the current distance: people nearby, and recent against past mainshock counts
  S.popR = fc.discSum(population, S.radius).sum;
  S.pastR = fc.discSum(lens.past, S.radius).sum; S.recentR = fc.discSum(lens.recent, S.radius).sum;
  let legend;
  S.tipValue = (i) => pct(prob(f[i], S.years));
  if (S.layer === "model" || S.layer === "reference") {
    const r = ramp(RAMPS.prob);
    for (let i = 0; i < n; i++) put(i, r(probT(prob(f[i], S.years))), 1);
    legend = { title: `Chance of at least one ${q}` + (S.layer === "reference" ? " · reference model" : ""),
      css: cssRamp(RAMPS.prob), ticks: [0.001, 0.01, 0.1, 0.5, 0.9, 0.99].map((p) => [probT(p), p < 0.01 ? "0.1%" : Math.round(p * 100) + "%"]) };
  } else if (S.layer === "risk") {
    const r = ramp(RAMPS.risk), lo = 3, hi = 7.5;
    for (let i = 0; i < n; i++) put(i, r((Math.log10(Math.max(1, S.popR[i] * prob(f[i], S.years))) - lo) / (hi - lo)), 1);
    S.tipValue = (i) => fpop(Math.round(S.popR[i] * prob(f[i], S.years))) + " people";
    legend = { title: `People expected to have at least one ${q} (town and city residents)`,
      css: cssRamp(RAMPS.risk), ticks: [[3, "1k"], [4, "10k"], [5, "100k"], [6, "1M"], [7, "10M"]].map(([v, l]) => [(v - lo) / (hi - lo), l]) };
  } else if (S.layer === "change") {
    const r = ramp(RAMPS.ratio), k = RECENT_YEARS / lens.yearsPast;
    for (let i = 0; i < n; i++) {
      const e = S.pastR[i] * k, b = S.recentR[i], z = Math.abs(b - e) / Math.sqrt(e + 1);
      const vis = S.pastR[i] + b < 5 ? 0 : Math.max(0, Math.min(1, (z - 0.8) / 1.7));
      put(i, [...r(0.5 + Math.log2((b + 1) / (e + 1)) / 4).slice(0, 3), 0.95], vis);
    }
    S.tipValue = (i) => `${S.recentR[i]} recent vs ${(S.pastR[i] * k).toFixed(1)} expected`;
    legend = { title: `M ≥ 5 mainshocks within ${S.radius} km, last ${RECENT_YEARS} years compared with the ${T_START}–${Math.floor(lens.t0)} average`,
      css: cssRamp(RAMPS.ratio), ticks: even(["4× quieter", "2×", "as usual", "2×", "4× busier"]) };
  } else if (S.layer === "ratio") {
    const a = fc.rate.model, b = fc.rate.reference, r = ramp(RAMPS.ratio);
    for (let i = 0; i < n; i++) put(i, r(0.5 + Math.log2(a[i] / b[i]) / 6), Math.min(1, Math.max(a[i], b[i]) / 2e-4));
    S.tipValue = (i) => "ML " + (a[i] / b[i]).toFixed(2) + "× reference";
    legend = { title: "ML forecast rate relative to smoothed seismicity alone (M ≥ 5 rate per cell)", css: cssRamp(RAMPS.ratio), ticks: even(["÷8", "÷3", "equal", "×3", "×8"]) };
  } else {
    const r = ramp(RAMPS.b), a = fc.rate.model;
    for (let i = 0; i < n; i++) put(i, r((fc.b[i] - 0.7) / 0.7), Math.min(1, a[i] / 3e-4));
    S.tipValue = (i) => "b = " + fc.b[i].toFixed(2);
    legend = { title: "b-value: low means a larger share of big earthquakes", css: cssRamp(RAMPS.b), ticks: even(["0.7", "0.9", "1.05", "1.2", "1.4"]) };
  }
  globe.setHazard(rgba, nlon, nlat);
  $("#legend").innerHTML = `<div class="t">${esc(legend.title)}</div><div class="ramp" style="background:${legend.css}"></div><div class="ticks">${legend.ticks.map(([p, t], k, all) =>
    `<span style="left:${(p * 100).toFixed(1)}%" class="${k === 0 ? "first" : k === all.length - 1 && p > 0.95 ? "last" : ""}">${t}</span>`).join("")}</div>`;
  $("#f-help").textContent = LAYER_HELP[S.layer];
  rankCities();
  if (S.point && S.tab !== "scenario") inspect(S.point[0], S.point[1], true);
}

function rankCities() {
  const rows = [], risk = S.layer === "risk";
  for (const c of cities) {
    if (c.pop < 1e6) break;
    const i = fc.cell(c.lon, c.lat), p = prob(S.field[i], S.years);
    rows.push([risk ? p * S.popR[i] : p, c, p, i]);
  }
  rows.sort((a, b) => b[0] - a[0] || b[1].pop - a[1].pop);
  const top = [];                                   // one entry per metropolitan area
  for (const r of rows) {
    if (top.length >= 12) break;
    if (!top.some((t) => dist(t[1].lon, t[1].lat, r[1].lon, r[1].lat) < 120)) top.push(r);
  }
  $("#f-cities-h").textContent = risk ? "Large cities, ranked by people at risk" : "Large cities, ranked for this question";
  $("#f-cities thead").innerHTML = risk ? `<tr><th>City</th><th class="n">Prob.</th><th class="n">People</th></tr>` : `<tr><th>City</th><th class="n">Pop.</th><th class="n">Prob.</th></tr>`;
  $("#f-cities tbody").innerHTML = top.map(([v, c, p]) =>
    `<tr class="pick" data-lon="${c.lon}" data-lat="${c.lat}"><td>${esc(c.name)} <span class="note">${c.cc}</span></td><td class="n">${risk ? pct(p) : fpop(c.pop)}</td><td class="n">${risk ? fpop(Math.round(v)) : pct(p)}</td></tr>`).join("");
  $("#f-cities-n").textContent = risk ? `People counts are residents of towns and cities within ${S.radius} km, multiplied by the chance. Click a row to fly there.` : "Cities above 1 million people. Click a row to fly there.";
}

// ---- catalog ------------------------------------------------------------------
function colorQuakes() {
  const n = cat.n, out = new Float32Array(n * 3), mode = S.cat.color;
  const depth = [[35, "#ff6b4a"], [70, "#ffb347"], [150, "#f4e04d"], [300, "#5fd38d"], [500, "#4aa8ff"], [1e9, "#b085ff"]].map(([d, c]) => [d, rgb(c)]);
  const rm = ramp([[0, "#58c4dd", 1], [0.4, "#f4e04d", 1], [0.75, "#ff5a3c", 1], [1, "#ffffff", 1]]);
  const ra = ramp([[0, "#5d6fa8", 1], [0.55, "#58c4dd", 1], [0.85, "#f4e04d", 1], [1, "#ff6b4a", 1]]);
  for (let i = 0; i < n; i++) {
    let c;
    if (mode === "depth") c = depth.find((d) => cat.dep[i] < d[0])[1];
    else { const v = mode === "mag" ? rm((cat.mag[i] - 5) / 4) : ra((cat.year[i] - 1900) / 127); c = [v[0] / 255, v[1] / 255, v[2] / 255]; }
    out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2];
  }
  globe.setQuakeColors(out);
  const keys = mode === "depth" ? [["0–35 km", "#ff6b4a"], ["35–70", "#ffb347"], ["70–150", "#f4e04d"], ["150–300", "#5fd38d"], ["300–500", "#4aa8ff"], ["deeper", "#b085ff"]]
    : mode === "mag" ? [["M5", "#58c4dd"], ["M6.5", "#f4e04d"], ["M8", "#ff5a3c"], ["M9", "#ffffff"]] : [["1900", "#5d6fa8"], ["1970", "#58c4dd"], ["2008", "#f4e04d"], ["today", "#ff6b4a"]];
  S.catKey = `<div class="key">${keys.map(([l, c]) => `<span style="--c:${c}">${l}</span>`).join("")}</div>`;
}

function applyCatalog(light) {
  const c = S.cat;
  globe.setQuakeFilter({ uMinMag: c.minMag - 0.01, uY0: c.y0, uY1: c.y1, uMaxDep: c.maxDep + 0.01, uMainOnly: c.mainOnly ? 1 : 0, uFlash: S.playing ? 1 : 0 });
  if (light) return;
  const yA = Math.floor(c.y0), yB = Math.min(2026, Math.ceil(c.y1) - 1), ys = new Array(Math.max(1, yB - yA + 1)).fill(0), top = [];
  let count = 0;
  for (let i = 0; i < cat.n; i++) {
    if (cat.mag[i] < c.minMag - 0.01 || cat.year[i] < c.y0 || cat.year[i] > c.y1 || cat.dep[i] > c.maxDep || (c.mainOnly && !cat.main[i])) continue;
    count++; const k = Math.floor(cat.year[i]) - yA; if (k >= 0 && k < ys.length) ys[k]++;
    if (top.length < 10 || cat.mag[i] > top[top.length - 1][0]) { top.push([cat.mag[i], i]); top.sort((a, b) => b[0] - a[0]); if (top.length > 10) top.pop(); }
  }
  $("#c-count").innerHTML = `<b>${count.toLocaleString()}</b> earthquakes match, out of ${cat.n.toLocaleString()} in the catalog (USGS ComCat, M ≥ 5 since 1973 and M ≥ 6.5 since 1900).` + S.catKey;
  const xs = ys.map((_, i) => yA + i), step = xs.length > 70 ? 25 : xs.length > 30 ? 10 : 5;
  $("#c-hist").innerHTML = barChart({ xs, ys, color: "#58c4dd", xticks: xs.filter((y) => y % step === 0).map((y) => [y, String(y)]), title: "Earthquakes per year" });
  $("#c-top tbody").innerHTML = top.map(([m, i]) => quakeRow(i)).join("") || `<tr><td class="note">Nothing matches this filter.</td></tr>`;
}
const quakeRow = (i) => `<tr class="pick" data-lon="${cat.lon[i]}" data-lat="${cat.lat[i]}" data-q="${i}"><td class="m">M${cat.mag[i].toFixed(1)}</td><td>${esc(places.get(i) || fll(cat.lon[i], cat.lat[i]))}<br><span class="note">${fdate(cat.tmin[i])} · ${Math.round(cat.dep[i])} km deep</span></td></tr>`;

function buildBigList() {
  const idx = [...places.keys()].sort((a, b) => cat.mag[b] - cat.mag[a]).slice(0, 12);
  $("#s-big tbody").innerHTML = idx.map(quakeRow).join("");
}

function togglePlay() {
  const btn = $("#c-play");
  if (S.playing) { cancelAnimationFrame(S.playing); S.playing = null; btn.textContent = "▶ Play through time"; applyCatalog(); return; }
  const end = model.catalog.end; let y = S.cat.y0 + 0.5, last = performance.now();
  btn.textContent = "■ Stop";
  const step = (t) => {
    y += (t - last) / 1000 * (end - S.cat.y0) / 30; last = t;
    S.cat.y1 = Math.min(y, 2027);
    $("#c-y1").value = Math.ceil(S.cat.y1); $("#c-y1-o").textContent = Math.min(2026, Math.floor(S.cat.y1));
    applyCatalog(true);
    if (y >= end) { S.playing = null; S.cat.y1 = 2027; btn.textContent = "▶ Play through time"; applyCatalog(); return; }
    S.playing = requestAnimationFrame(step);
  };
  S.playing = requestAnimationFrame(step);
}

// ---- location report -------------------------------------------------------------
function nearestCity(lon, lat, maxKm = 400) {
  let best = null, bd = maxKm, score = Infinity;
  for (const c of cities) {
    if (Math.abs(c.lat - lat) > 4) continue;
    const d = dist(lon, lat, c.lon, c.lat);
    if (d > maxKm) continue;
    const s = d / Math.log10(c.pop);          // prefer bigger places when distances are similar
    if (s < score) { score = s; best = c; bd = d; }
  }
  return best && { city: best, km: bd };
}
function placeLabel(lon, lat) {
  const n = nearestCity(lon, lat);
  if (!n) return "Remote area or open ocean";
  if (n.km < 8) return `${n.city.name}, ${n.city.cc}`;
  return `${Math.round(n.km)} km ${compass(bearing(n.city.lon, n.city.lat, lon, lat))} of ${n.city.name}, ${n.city.cc}`;
}

function nearLines(lines, lon, lat, maxKm) {
  const kx = 111.19 * Math.cos(lat * D2R), ky = 111.19, out = [];
  lines.forEach((l, li) => {
    let best = Infinity;
    for (let i = 0; i + 3 < l.length; i += 2) {
      let ax = l[i] / 100 - lon, bx = l[i + 2] / 100 - lon;
      if (ax > 180) ax -= 360; else if (ax < -180) ax += 360;
      if (bx > 180) bx -= 360; else if (bx < -180) bx += 360;
      ax *= kx; bx *= kx; const ay = (l[i + 1] / 100 - lat) * ky, by = (l[i + 3] / 100 - lat) * ky;
      if (Math.min(Math.abs(ax), Math.abs(bx)) > maxKm * 2 && ax * bx > 0) continue;
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy, t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) best = d;
    }
    if (best <= maxKm) out.push([best, li]);
  });
  return out.sort((a, b) => a[0] - b[0]);
}

function inspect(lon, lat, keepView) {
  S.point = [lon, lat];
  globe.setMarkers("pick", [{ lon, lat, size: 22, color: [1, 1, 1], pulse: false }]);
  const { mag: m, radius: R, years: T } = S;
  const rate = fc.pointRate("model", lon, lat, m, R), rateRef = fc.pointRate("reference", lon, lat, m, R);
  const p = prob(rate, T), i = fc.cell(lon, lat);

  // hazard curve
  const ms = []; for (let x = 5; x <= 9.001; x += 0.25) ms.push(x);
  const curve = (layer) => ms.map((x) => [x, prob(fc.pointRate(layer, lon, lat, x, R), T)]);
  const cm = curve("model"), cr = curve("reference");

  // local catalogue
  const near = [], yearsObs = model.catalog.end - T_START;
  let nAll = 0, nMain = 0;
  for (let k = 0; k < cat.n; k++) {
    if (Math.abs(cat.lat[k] - lat) > R / 111 + 0.1) continue;
    if (dist(lon, lat, cat.lon[k], cat.lat[k]) > R) continue;
    near.push(k);
    if (cat.year[k] >= T_START && cat.dep[k] <= 70) { nAll++; if (cat.main[k]) nMain++; }
  }
  const mfd = (mainOnly) => {
    const pts = [];
    for (let x = 5; x <= 9; x += 0.5) {
      let c = 0; for (const k of near) if (cat.year[k] >= T_START && cat.dep[k] <= 70 && cat.mag[k] >= x - 0.01 && (!mainOnly || cat.main[k])) c++;
      if (c) pts.push([x, c / yearsObs]);
    }
    return pts;
  };
  const fline = ms.map((x) => [x, fc.pointRate("model", lon, lat, x, R)]);
  const biggest = [...near].sort((a, b) => cat.mag[b] - cat.mag[a]).slice(0, 5);

  const nf = nearLines(faults, lon, lat, 300).slice(0, 4);
  const np = nearLines(plates, lon, lat, 1500)[0];
  const nv = volcanoes.map((v) => [Math.abs(v.lat - lat) > 3 ? 1e9 : dist(lon, lat, v.lon, v.lat), v]).filter((x) => x[0] <= 300).sort((a, b) => a[0] - b[0]).slice(0, 4);
  const ptick = [[0.001, "0.1%"], [0.01, "1%"], [0.1, "10%"], [1, "100%"]];
  const rmin = 1e-5, rtick = [[1e-5, "0.00001"], [1e-3, "0.001"], [0.1, "0.1"], [10, "10/yr"]];

  S.report = { location: { lon, lat, label: placeLabel(lon, lat) }, question: { magnitude: m, radius_km: R, years: T },
    probability: p, annual_rate: rate, return_period_years: 1 / rate, reference_probability: prob(rateRef, T),
    residents_within_radius: Math.round(S.popR[i]), recent_mainshocks: { years: RECENT_YEARS, observed: S.recentR[i], expected_from_past_average: S.pastR[i] * RECENT_YEARS / lens.yearsPast },
    local_b_value: fc.b[i], corner_magnitude: fc.mc[i], hazard_curve: cm.map(([x, y], k) => ({ magnitude: x, probability: y, reference: cr[k][1] })),
    catalog: { shallow_m5_since_1973: nAll, of_which_mainshocks: nMain, largest: biggest.map((k) => ({ magnitude: cat.mag[k], date: fdate(cat.tmin[k]), depth_km: cat.dep[k], lon: cat.lon[k], lat: cat.lat[k], place: places.get(k) || null })) },
    faults: nf.map(([d, li]) => ({ name: faultMeta.faults[li][0] || null, slip_type: faultMeta.faults[li][2], net_slip_rate_mm_yr: faultMeta.faults[li][3], distance_km: d, source: faultMeta.faults[li][4] })),
    volcanoes: nv.map(([d, v]) => ({ name: v.name, type: v.type, last_eruption: v.last, distance_km: d })),
    model: { generated: model.generated, kind: model.model.kind } };

  $("#report").innerHTML = `
    <section><h2>Location</h2><h3>${esc(S.report.location.label)}</h3><p class="note">${fll(lon, lat)}</p></section>
    <section><h2>Forecast</h2>
      <div class="big">${pct(p)}<small>chance in ${T} yr</small></div>
      <p class="note">of at least one shallow <b>M ≥ ${m.toFixed(1)}</b> earthquake within <b>${R} km</b>. Smoothed seismicity alone gives ${pct(prob(rateRef, T))}.</p>
      <dl class="kv"><dt>Average time between such events</dt><dd>${fyears(1 / rate)}</dd>
        <dt>Town and city residents within ${R} km</dt><dd>${fpop(Math.round(S.popR[i]))}</dd>
        <dt>M ≥ 5 mainshocks, last ${RECENT_YEARS} yr</dt><dd>${S.recentR[i]} (${(S.pastR[i] * RECENT_YEARS / lens.yearsPast).toFixed(1)} expected)</dd>
        <dt>Local b-value</dt><dd>${fc.b[i].toFixed(2)}</dd><dt>Corner magnitude used</dt><dd>${fc.mc[i].toFixed(1)}</dd></dl>
    </section>
    <section><h2>Chance by magnitude · next ${T} yr, within ${R} km</h2>
      ${lineChart({ title: "Probability by magnitude", x: { min: 5, max: 9, ticks: [5, 6, 7, 8, 9].map((v) => [v, "M" + v]) }, y: { min: 1e-3, max: 1, log: true, ticks: ptick }, vline: m,
        series: [{ pts: cr, color: "#8496a8", dash: "4 3", width: 1.5 }, { pts: cm, color: "#58c4dd" }] })}
      <div class="key"><span style="--c:#58c4dd">ML forecast</span><span style="--c:#8496a8">Smoothed seismicity only</span></div>
    </section>
    <section><h2>What the catalog recorded within ${R} km</h2>
      <p class="note"><b>${nAll}</b> shallow M ≥ 5 earthquakes since 1973, of which <b>${nMain}</b> count as independent mainshocks.</p>
      ${nAll ? lineChart({ title: "Magnitude-frequency", x: { min: 5, max: 9, ticks: [5, 6, 7, 8, 9].map((v) => [v, "M" + v]), label: "magnitude at or above" }, y: { min: rmin, max: 10, log: true, ticks: rtick },
        series: [{ pts: fline, color: "#58c4dd" }, { pts: mfd(false), color: "#f2b84b", dots: true, hollow: true }, { pts: mfd(true), color: "#f2b84b", dots: true }] })
        + `<div class="key"><span style="--c:#58c4dd">Forecast rate</span><span style="--c:#f2b84b">Observed: mainshocks (filled), all events (open)</span></div>` : ""}
      ${biggest.length ? `<table><tbody>${biggest.map(quakeRow).join("")}</tbody></table>` : `<p class="note">No M ≥ 5 earthquake on record this close. The forecast here rests on wider regional activity and on fault and plate-boundary distance.</p>`}
    </section>
    <section><h2>Mapped active faults nearby</h2>
      ${nf.length ? `<table><thead><tr><th>Fault</th><th>Type</th><th class="n">Slip</th><th class="n">Dist.</th></tr></thead><tbody>${nf.map(([d, li]) => { const f = faultMeta.faults[li];
        return `<tr><td>${esc(f[0] || "Unnamed")}</td><td>${esc(faultMeta.classes[f[1]])}</td><td class="n">${f[3] == null ? "–" : f[3] + " mm/yr"}</td><td class="n">${fkm(d)}</td></tr>`; }).join("")}</tbody></table>`
        : `<p class="note">No mapped fault within 300 km in the GEM Global Active Faults database. Unmapped and blind faults exist almost everywhere.</p>`}
      ${np ? `<p class="note">Nearest plate boundary: <b>${esc(plateMeta.classes[plateMeta.order[plateMeta.cls[np[1]]]])}</b>, ${fkm(np[0])} away.</p>` : `<p class="note">More than 1,500 km from any plate boundary.</p>`}
    </section>
    <section><h2>Volcanoes nearby</h2>
      ${nv.length ? `<table><thead><tr><th>Volcano</th><th>Last eruption</th><th class="n">Dist.</th></tr></thead><tbody>${nv.map(([d, v]) => `<tr><td>${esc(v.name)}<br><span class="note">${esc(v.type)}</span></td><td>${esc(v.last)}</td><td class="n">${fkm(d)}</td></tr>`).join("")}</tbody></table>` : `<p class="note">No known Holocene volcano within 300 km.</p>`}
    </section>
    <section><div class="btns"><button class="btn primary" id="r-scen">Run a shaking scenario here</button><button class="btn" id="r-json">Download report (JSON)</button></div>
      <p class="callout">A long-term statistical forecast. It cannot say when or exactly where an earthquake will happen and does not replace official national hazard maps or building codes.</p></section>`;
  showSheet("right");
  if (!keepView) globe.flyTo(lon, lat);
}

// ---- scenario -------------------------------------------------------------------
function setScenario(lon, lat, o = {}) {
  Object.assign(S.scen, { lon, lat, label: o.label || "", ageDays: o.ageDays || 0, time: o.time || null });
  if (o.mag) { S.scen.mag = Math.max(5, Math.min(9.2, o.mag)); $("#s-mag").value = S.scen.mag; $("#s-mag-o").textContent = S.scen.mag.toFixed(1); }
  if (o.depth) { S.scen.depth = Math.max(5, Math.min(150, Math.round(o.depth / 5) * 5)); $("#s-dep").value = S.scen.depth; $("#s-dep-o").textContent = S.scen.depth + " km"; }
  renderScenario(); globe.flyTo(lon, lat, Math.min(globe.view.dist, 1.9));
}

function renderScenario() {
  const s = S.scen; if (s.lon == null) return;
  const { lon, lat, mag: M, depth: h } = s;
  const bands = MMI.map((b) => ({ ...b, km: mmiRadius(M, h, b.level - 0.5), cities: 0, pop: 0 })).filter((b) => b.km > 0);
  globe.setRings(bands.map((b) => ({ lon, lat, km: b.km, color: b.color })));
  globe.setMarkers("pick", [{ lon, lat, size: 18, color: [1, 1, 1], pulse: false }]);
  const rmax = bands.length ? bands[bands.length - 1].km : 0, hit = [];
  for (const c of cities) {
    if (Math.abs(c.lat - lat) > rmax / 111 + 0.1) continue;
    const d = dist(lon, lat, c.lon, c.lat); if (d > rmax) continue;
    const I = mmi(M, d, h), b = bands.find((x) => I >= x.level - 0.5); if (!b) continue;
    b.cities++; b.pop += c.pop; hit.push({ c, d, I });
  }
  hit.sort((a, b) => Math.round(b.I) - Math.round(a.I) || b.c.pop - a.c.pop);
  const I0 = mmi(M, 0, h), c0 = mmiClass(I0), t0 = s.ageDays;
  const win = [[1, "24 h"], [7, "7 days"], [30, "30 days"]];
  const ams = [...new Set([5, 6, Math.round((M - 1) * 10) / 10, M].filter((x) => x >= 5 && x <= M))].sort((a, b) => a - b);
  const back = fc.pointRate("model", lon, lat, Math.min(M, 8.5), 100);
  const strong = bands.filter((b) => b.level >= 7).reduce((a, b) => a + b.pop, 0);
  $("#report").innerHTML = `
    <section><h2>Scenario${s.time ? " · real event" : ""}</h2>
      <h3>M ${M.toFixed(1)}, ${h} km deep</h3>
      <p class="note">${esc(s.label || placeLabel(lon, lat))}<br>${fll(lon, lat)}${s.time ? " · " + esc(s.time) : ""}</p>
      <div class="big">${c0 ? c0.roman.replace("+", "") : "III"}<small>estimated peak intensity (${c0 ? c0.label.toLowerCase() : "weak"})</small></div>
      <dl class="kv"><dt>City population in very strong shaking (VII+)</dt><dd>${strong ? fpop(strong) : "none listed"}</dd>
        <dt>Typical rupture length for this size</dt><dd>${fkm(ruptureLength(M))}</dd>
        <dt>Yearly background chance of M ≥ ${Math.min(M, 8.5).toFixed(1)} within 100 km</dt><dd>${pct(prob(back, 1))}</dd></dl>
    </section>
    <section><h2>Estimated shaking by distance</h2>
      <table><thead><tr><th>Intensity</th><th>Effect</th><th class="n">Out to</th><th class="n">Cities</th><th class="n">Pop.</th></tr></thead><tbody>
      ${bands.map((b) => `<tr><td><span class="chip" style="background:${b.color}">${b.roman}</span></td><td>${b.label}<br><span class="note">${b.damage}</span></td><td class="n">${fkm(b.km)}</td><td class="n">${b.cities}</td><td class="n">${b.pop ? fpop(b.pop) : "–"}</td></tr>`).join("") || `<tr><td class="note">Too deep or too small to be widely felt.</td></tr>`}
      </tbody></table>
      <p class="note">Population counts only cities and towns above 20,000 people (GeoNames), so rural exposure is missing.</p>
    </section>
    <section><h2>Most affected cities</h2>
      ${hit.length ? `<table><tbody>${hit.slice(0, 14).map(({ c, d, I }) => { const b = mmiClass(I); return `<tr class="pick" data-lon="${c.lon}" data-lat="${c.lat}" data-fly="1"><td><span class="chip" style="background:${b.color}">${b.roman.replace("+", "")}</span></td><td>${esc(c.name)} <span class="note">${c.cc}</span></td><td class="n">${fpop(c.pop)}</td><td class="n">${fkm(d)}</td></tr>`; }).join("")}</tbody></table>` : `<p class="note">No city above 20,000 people inside the felt area.</p>`}
    </section>
    <section><h2>Aftershock outlook${t0 > 0.02 ? ` · starting now, ${t0 < 1 ? Math.round(t0 * 24) + " h" : t0.toFixed(1) + " days"} after the mainshock` : ""}</h2>
      <table><thead><tr><th>At least one</th>${win.map((w) => `<th class="n">${w[1]}</th>`).join("")}</tr></thead><tbody>
      ${ams.map((m) => `<tr><td>M ≥ ${m.toFixed(1)}${m === M ? " (as large or larger)" : ""}</td>${win.map((w) => `<td class="n">${pct(aftershocks(M, m, t0, t0 + w[0]).p)}</td>`).join("")}</tr>`).join("")}
      </tbody></table>
      <p class="note">Generic aftershock decay (Reasenberg &amp; Jones 1989). Real sequences vary by a factor of several.</p>
    </section>
    <section><div class="btns"><button class="btn" id="r-fore">Long-term forecast here</button></div>
      <p class="callout">A first-order estimate from a point source on average ground (Allen, Wald &amp; Worden 2012). Real shaking depends on rupture extent, direction and local soils and can differ by one intensity unit or more. For a real event use USGS ShakeMap and PAGER.</p></section>`;
  showSheet("right");
}

// ---- interior ---------------------------------------------------------------------
const SHELLS = [
  { key: "lith", name: "Crust and rigid plate", range: "0–100 km", state: "solid, brittle near the top", d0: 0, d1: 100, inner: "#8d989c", outer: "#5f6a70" },
  { key: "asth", name: "Asthenosphere", range: "100–410 km", state: "solid but soft; a little melt in places", d0: 100, d1: 410, inner: "#c2452a", outer: "#ee7a34" },
  { key: "tz", name: "Transition zone", range: "410–660 km", state: "solid; deepest earthquakes stop here", d0: 410, d1: 660, inner: "#8e2f26", outer: "#b23c2b" },
  { key: "lm", name: "Lower mantle", range: "660–2,891 km", state: "solid, flows very slowly", d0: 660, d1: 2891, inner: "#571b1a", outer: "#8a2c24" },
  { key: "oc", name: "Outer core", range: "2,891–5,150 km", state: "liquid iron, the only molten layer", d0: 2891, d1: 5150, inner: "#ffd98a", outer: "#f08a24" },
  { key: "ic", name: "Inner core", range: "5,150–6,371 km", state: "solid iron", d0: 5150, d1: 6371, inner: "#fffbe8", outer: "#ffe9a8" },
];
// Approximate surface positions of well-known hotspots.
const HOTSPOTS = [["Hawaii", -155.3, 19.4], ["Iceland", -17.5, 64.4], ["Yellowstone", -110.5, 44.4], ["Galápagos", -91.5, -0.4], ["Réunion", 55.7, -21.2], ["Afar", 42, 12],
  ["Canary Islands", -17.3, 28.3], ["Azores", -28, 38.5], ["Cape Verde", -24.3, 15], ["Tristan da Cunha", -12.3, -37.1], ["St Helena", -10, -17], ["Ascension", -14.4, -7.9],
  ["Kerguelen", 69.5, -49.6], ["Heard Island", 73.5, -53.1], ["Samoa", -169.1, -14.3], ["Society Islands", -148.1, -17.9], ["Marquesas", -138.5, -10.5], ["Pitcairn", -129.3, -25.4],
  ["Macdonald", -140.3, -29], ["Easter Island", -109.3, -27.1], ["Juan Fernández", -80.8, -33.6], ["Louisville", -138.1, -50.9], ["Cobb", -130, 46], ["Bowie", -135.6, 53],
  ["Eifel", 6.9, 50.2], ["Hoggar", 6, 23.3], ["Tibesti", 17.5, 20.8], ["Cameroon", 9.2, 4.2], ["Comoros", 43.4, -11.8], ["Marion Island", 37.8, -46.9], ["Crozet", 51.9, -46.4],
  ["Bouvet", 3.4, -54.4], ["Erebus", 167.2, -77.5], ["Balleny", 164.7, -67.4], ["Jan Mayen", -8.2, 71.1], ["Trindade", -29.3, -20.5], ["Fernando de Noronha", -32.4, -3.9],
  ["Madeira", -17, 32.7], ["Caroline", 163, 5.3], ["East Australia", 146, -40.8]];

function initInterior() {
  globe.setShells(SHELLS.map((s) => ({ key: s.key, d0: s.d0, d1: s.d1, inner: rgb(s.inner), outer: rgb(s.outer) })));
  globe.setDeepQuakes(cat);
  globe.setInteriorStrokes("magma", volcanoes.map((v) => ({ lon: v.lon, lat: v.lat, d0: 0, d1: 110 })), 0xffe27a, true);
  const plume = [];
  for (const [, lon, lat] of HOTSPOTS) for (const [dx, dy] of [[0, 0], [0.5, 0], [-0.5, 0], [0, 0.5], [0, -0.5]]) plume.push({ lon: lon + dx, lat: lat + dy, d0: 0, d1: 2891 });
  globe.setInteriorStrokes("plume", plume, 0xff6ad5);
  $("#i-shells").innerHTML = SHELLS.map((s) => `<label class="shell"><input type="checkbox" data-int="${s.key}" checked><i style="background:linear-gradient(${s.outer},${s.inner})"></i><span>${s.name} <span class="note">${s.range}</span></span><small>${s.state}</small></label>`).join("");
  $("#tab-interior").addEventListener("change", (e) => {
    const k = e.target.dataset.int; if (!k) return;
    if (k === "exag") globe.setExaggeration(e.target.checked ? 3 : 1); else globe.setInteriorVisible(k, e.target.checked);
  });
  // open the slice so that one cut face is seen almost head-on from where the viewer stands
  const facing = () => ((globe.view.lon + globe.cut.width / 2 - 8 + 540) % 360) - 180;
  const upd = (o) => { globe.setCut(o); const c = globe.cut; $("#i-lon").value = Math.round(c.lon); $("#i-lon-o").textContent = Math.abs(Math.round(c.lon)) + "°" + (c.lon < 0 ? "W" : "E"); $("#i-wid-o").textContent = c.width + "°"; interiorCount(); };
  $("#i-lon").addEventListener("input", (e) => upd({ lon: +e.target.value }));
  $("#i-wid").addEventListener("input", (e) => upd({ width: +e.target.value }));
  $("#i-face").addEventListener("click", () => upd({ lon: facing() }));
  S.setCut = upd; S.facing = facing;
}
function interiorCount() {
  let q = 0, deep = 0, v = 0, h = 0;
  for (let i = 0; i < cat.n; i++) if (globe._faceFor(cat.lon[i]) != null) { q++; if (cat.dep[i] > 300) deep++; }
  for (const x of volcanoes) if (globe._faceFor(x.lon) != null) v++;
  for (const x of HOTSPOTS) if (globe.inCut(x[1])) h++;
  $("#i-count").innerHTML = `Drawn on the two cut faces: <b>${q.toLocaleString()}</b> earthquakes (${deep.toLocaleString()} deeper than 300 km) and <b>${v}</b> volcanoes that lie within ${globe.band}° of a face. Hotspots inside the slice: <b>${h}</b>.`;
}
function drawVolcanoes() {
  const col = [[0.72, 0.52, 0.36], [1, 0.72, 0.3], [1, 0.6, 0.2], [1, 0.42, 0.16]];
  globe.setMarkers("volcano", S.showVolc ? volcanoes.map((v) => ({ lon: v.lon, lat: v.lat, size: 7 + v.rank * 1.5, color: col[v.rank], pulse: false })) : []);
}
function volcanoAt(e) {
  if (!S.showVolc || !e) return null;
  const r = $("#globe").getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  let best = null, bd = 8;
  for (const v of volcanoes) {
    if (globe.inCut(v.lon)) continue;
    const p = globe.project(v.lon, v.lat); if (!p) continue;
    const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = v; }
  }
  return best;
}

// ---- live feed --------------------------------------------------------------------
const liveSize = (ev) => 10 + (ev.mag - 4.5) * 9;
const liveAge = (ev) => ev.age < 1 ? Math.round(ev.age * 24) + " h ago" : ev.age.toFixed(1) + " days ago";
function drawLive() {
  globe.setMarkers("live", S.showLive ? S.live.map((e) => ({ lon: e.lon, lat: e.lat, size: liveSize(e), color: [1, 0.42, 0.33], pulse: true })) : []);
}
/** The live earthquake under the pointer, if any (largest wins when orbs overlap). */
function liveAt(e) {
  if (!S.showLive || !e || !S.live.length) return null;
  const r = $("#globe").getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  let best = null;
  for (const ev of S.live) {
    const p = globe.project(ev.lon, ev.lat);
    if (!p) continue;
    const d = Math.hypot(p[0] - x, p[1] - y);
    if (d <= Math.max(11, liveSize(ev) * 0.65) && (!best || ev.mag > best.mag)) best = ev;
  }
  return best;
}
function openLive(ev) {
  setTab("scenario");
  setScenario(ev.lon, ev.lat, { mag: ev.mag, depth: ev.depth, label: ev.place, ageDays: ev.age, time: new Date(ev.t).toISOString().slice(0, 16).replace("T", " ") + " UTC" });
}
async function loadLive() {
  const st = $("#status"), tb = $("#s-live tbody");
  try {
    const r = await fetch("https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson", { cache: "no-store" });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json(), now = Date.now();
    S.live = j.features.filter((f) => f.geometry).map((f) => ({ lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], depth: f.geometry.coordinates[2], mag: f.properties.mag, place: f.properties.place || "", t: f.properties.time, age: (now - f.properties.time) / 864e5 }))
      .sort((a, b) => b.t - a.t);
    drawLive();
    st.classList.add("on"); st.querySelector("span").textContent = `Live: ${S.live.length} earthquakes M ≥ 4.5 in the past 7 days (USGS)`;
    const big = [...S.live].sort((a, b) => b.mag - a.mag).slice(0, 10);
    tb.innerHTML = big.map((e) => `<tr class="pick" data-live="${S.live.indexOf(e)}"><td class="m">M${e.mag.toFixed(1)}</td><td>${esc(e.place)}<br><span class="note">${liveAge(e)} · ${Math.round(e.depth)} km deep</span></td></tr>`).join("")
      || `<tr><td class="note">No M ≥ 4.5 earthquake in the past week.</td></tr>`;
  } catch (e) {
    st.querySelector("span").textContent = "Live feed unavailable. Showing the stored catalog only.";
    tb.innerHTML = `<tr><td class="note">The USGS live feed could not be reached from this network. Pick a historical event below or click the globe.</td></tr>`;
  }
}

// ---- model tab --------------------------------------------------------------------
const FEATURE_NAMES = { rate_m45_s40: "Past M≥4.5 rate, 40 km", rate_m45_s80: "Past M≥4.5 rate, 80 km", rate_m45_s160: "Past M≥4.5 rate, 160 km",
  rate_m45_adaptive: "Past rate, adaptive smoothing", rate_recent5_m45_s80: "Last 5 years' activity", rate_recent20_m45_s80: "Last 20 years' activity",
  rate_m6_s100: "Past M≥6 rate", rate_deep_s80: "Deep earthquake rate", mean_depth_s80: "Typical depth nearby", mean_mag_excess_s160: "Magnitude mix nearby",
  fault_length_density: "Mapped fault density", fault_slip_density: "Fault slip-rate density", plate_velocity_all: "Plate motion, all boundaries",
  plate_velocity_sub: "Plate motion: subduction", plate_velocity_osr: "Plate motion: spreading ridge", plate_velocity_otf: "Plate motion: oceanic transform",
  plate_velocity_ocb: "Plate motion: oceanic convergent", plate_velocity_crb: "Plate motion: continental rift", plate_velocity_ctf: "Plate motion: continental transform",
  plate_velocity_ccb: "Plate motion: continental convergent",
  rate_s40: "Past M≥5 rate, 40 km smoothing", rate_s80: "Past rate, 80 km", rate_s160: "Past rate, 160 km", rate_s320: "Past rate, 320 km",
  rate_all_s80: "Rate incl. aftershocks", rate_recent10_m45_s80: "Last 10 years' activity", rate_hist_m65_s100: "M≥6.5 since 1900", mmax_150km: "Largest known nearby",
  dist_fault_normal: "Dist. to normal fault", dist_fault_reverse: "Dist. to reverse fault", dist_fault_strikeslip: "Dist. to strike-slip fault", dist_fault_subduction: "Dist. to subduction fault",
  dist_fault_ridge: "Dist. to ridge", dist_fault_any: "Dist. to any mapped fault", dist_plate_sub: "Dist. to subduction zone", dist_plate_oceanic: "Dist. to oceanic boundary",
  dist_plate_convergent: "Dist. to convergent boundary", dist_plate_ctf: "Dist. to continental transform", dist_plate_rift: "Dist. to continental rift" };

function buildModelTab() {
  const t = model.test, sets = Object.entries(t.sets), m = model.model, c = model.catalog;
  const main = sets[0][1];
  const imp = Object.entries(t.importance).sort((a, b) => b[1] - a[1]).slice(0, 9), imax = imp[0][1];
  const relMax = Math.max(...t.reliability.map((r) => Math.max(r[0], r[1])));
  const el = $("#tab-model");
  el.innerHTML = `
    <section><h2>What the model is</h2>
      <p>A machine-learned map of how often earthquakes start in each half-degree cell of the Earth. It learns from <b>${c.n_total.toLocaleString()}</b> catalogued earthquakes (${Math.round(c.start)}–${Math.floor(c.end)}) and from mapped active faults, their slip rates, and the position and speed of plate boundaries.</p>
      <p class="note">Gradient-boosted trees with a Poisson objective, averaged over ${m.seeds || 1} runs, predict the yearly number of shallow (≤ 70 km), independent M ≥ 5 earthquakes per cell from ${m.features.length} inputs. They are trained on ${m.train_cutoffs.length} past ten-year periods, and every design choice was made on the 2006–2016 decade before the test below was run once. Inputs for a forecast use only data from before the forecast starts. Larger magnitudes follow a tapered Gutenberg–Richter law with a local b-value.</p>
    </section>
    <section><h2>Tested on earthquakes it had never seen</h2>
      <p class="note">Trained on data to ${t.window[0]}, then scored against the ${Math.round(t.n_obs).toLocaleString()} mainshocks of ${t.window[0]}–${t.window[1]}. It predicted <b>${Math.round(t.n_pred).toLocaleString()}</b>. The reference is a well-tuned smoothed-seismicity map that knows nothing about faults.</p>
      <table><thead><tr><th>Test set</th><th class="n">Events</th><th class="n">Gain vs ref.</th></tr></thead><tbody>
      ${sets.map(([k, v]) => `<tr><td>${esc(k.replace(">=", " ≥ "))}</td><td class="n">${v.n.toLocaleString()}</td><td class="n">${v.gain_vs_ref >= 0 ? "+" : ""}${v.gain_vs_ref.toFixed(3)} ± ${v.gain_vs_ref_ci.toFixed(3)}</td></tr>`).join("")}
      </tbody></table>
      <p class="note">Gain is information gain per earthquake in natural-log units, with a 95% interval. <b>+${main.gain_vs_ref.toFixed(2)}</b> means each test earthquake was ${Math.round((main.prob_gain_vs_ref - 1) * 100)}% more likely under the ML map than under the reference. Against a uniform map the gain is ${main.gain_vs_uniform.toFixed(2)} (about ${Math.round(Math.exp(main.gain_vs_uniform))}×). ${sets[3][1].gain_vs_ref - sets[3][1].gain_vs_ref_ci > 0 ? "" : `The edge for M ≥ 7 is not statistically clear: only ${sets[3][1].n} such events occurred.`}</p>
    </section>
    <section><h2>How concentrated is the forecast?</h2>
      ${lineChart({ title: "Share of test earthquakes captured against share of Earth's surface flagged", x: { min: 1e-4, max: 1, log: true, ticks: [[1e-4, "0.01%"], [1e-3, "0.1%"], [1e-2, "1%"], [0.1, "10%"], [1, "100%"]], label: "share of Earth's surface, highest forecast first" },
        y: { min: 0, max: 1, ticks: [[0, "0"], [0.25, "25%"], [0.5, "50%"], [0.75, "75%"], [1, "100%"]] },
        series: [{ pts: main.area.map((a, k) => [a, main.hit_ref[k]]).slice(1), color: "#8496a8", dash: "4 3", width: 1.5 }, { pts: main.area.map((a, k) => [a, main.hit_model[k]]).slice(1), color: "#58c4dd" }] })}
      <div class="key"><span style="--c:#58c4dd">ML forecast</span><span style="--c:#8496a8">Reference</span></div>
      <p class="note">Share of 2016–2026 mainshocks that fell inside the highest-ranked cells. The top 1% of the surface caught ${Math.round(interp(main.area, main.hit_model, 0.01) * 100)}% of them.</p>
    </section>
    <section><h2>Is it calibrated?</h2>
      ${lineChart({ title: "Predicted against observed earthquake counts", x: { min: 0, max: 10, ticks: [[1, "low"], [5.5, "forecast-rate group"], [10, "high"]] }, y: { min: 0, max: Math.ceil(relMax / 200) * 200, ticks: [0, 0.5, 1].map((f) => [f * Math.ceil(relMax / 200) * 200, String(Math.round(f * Math.ceil(relMax / 200) * 200))]) },
        series: [{ pts: t.reliability.map((r, k) => [k + 1, r[0]]), color: "#58c4dd" }, { pts: t.reliability.map((r, k) => [k + 1, r[1]]), color: "#f2b84b", dots: true }] })}
      <div class="key"><span style="--c:#58c4dd">Predicted count</span><span style="--c:#f2b84b">Observed count</span></div>
      <p class="note">Cells sorted by forecast rate and split into ten groups holding equal predicted counts. Bars close to the line mean the predicted counts can be taken at face value. The quietest group saw somewhat fewer events than predicted.</p>
    </section>
    <section><h2>What the model relies on</h2>
      ${imp.map(([k, v]) => `<div class="bar"><span>${esc(FEATURE_NAMES[k] || k)}</span><div><i style="width:${Math.max(1, v / imax * 100)}%"></i></div><span>${v.toFixed(3)}</span></div>`).join("")}
      <p class="note">Loss of information gain per test earthquake when one input is shuffled. Past seismicity dominates, and smaller earthquakes (M ≥ 4.5) turn out to be the most useful input. Fault distance adds a small, real improvement.</p>
    </section>
    <section><h2>Limits you should know</h2>
      <p class="callout">It forecasts long-term average rates. It does not predict individual earthquakes, and no method can.</p>
      <p class="callout">${Math.round(c.end - c.start)} years of records is short. Faults that rupture every few centuries can look quiet, and the map will be too low there.</p>
      <p class="callout">Rates for M ≥ 7 are extrapolated from smaller earthquakes. Treat them as uncertain by a factor of two or more.</p>
      <p class="callout">Aftershocks are removed before training, so a region with a recent large event has a higher short-term chance than shown. Use the Scenario tab for that.</p>
      <p class="callout">Shaking, damage and tsunami are separate questions. This is a research and teaching tool and is not a substitute for official hazard models.</p>
    </section>
    <section><h2>Reading the map</h2>
      <dl class="kv" style="grid-template-columns:1fr"><dt><b>Magnitude</b>: energy released. Each whole step is about 32 times more energy.</dt>
      <dt><b>b-value</b>: how fast earthquake numbers fall with size. b = 1 means ten times fewer for each magnitude step.</dt>
      <dt><b>Mainshock</b>: an earthquake left after aftershock clusters are removed (Gardner–Knopoff windows). ${Math.round(c.mainshock_fraction * 100)}% of M ≥ 5 events here.</dt>
      <dt><b>Intensity (MMI)</b>: how strong the shaking is at one place, from I (not felt) to X (extreme).</dt></dl>
    </section>
    <section><h2>Data and credits</h2>
      <p class="note">Earthquakes: <a href="https://earthquake.usgs.gov/earthquakes/search/" target="_blank" rel="noopener">USGS ComCat</a>, retrieved ${model.generated}. Faults: <a href="https://github.com/GEMScienceTools/gem-global-active-faults" target="_blank" rel="noopener">GEM Global Active Faults</a> (Styron &amp; Pagani 2020, CC BY-SA 4.0). Plate boundaries: Bird (2003) PB2002. Basemap: Natural Earth. Cities: GeoNames (CC BY 4.0). Intensity: Allen, Wald &amp; Worden (2012). Corner magnitudes after Bird &amp; Kagan (2004).</p>
      <p class="note">Model: ${esc(m.kind)}; ${m.hyper.max_iter} trees, ${m.features.length} inputs, ${model.grid.d}° grid. Reference: Gaussian kernels of ${model.reference.sigma_km.join(" and ")} km.</p>
    </section>`;
}
function interp(xs, ys, x) { let k = 1; while (k < xs.length - 1 && xs[k] < x) k++; const f = (x - xs[k - 1]) / (xs[k] - xs[k - 1]); return ys[k - 1] + (ys[k] - ys[k - 1]) * f; }

// ---- UI ---------------------------------------------------------------------------
function hover(ll, e) {
  const tip = $("#tip");
  const ev = ll && liveAt(e), vo = ll && !ev && e.pointerType !== "touch" && volcanoAt(e);
  $("#globe").style.cursor = ev ? "pointer" : "";
  if (vo) {
    tip.innerHTML = `<b>${esc(vo.name)}</b> · ${esc(vo.type)}, ${esc(vo.country)}<br>last eruption: ${esc(vo.last)}${vo.elev != null ? " · " + vo.elev.toLocaleString() + " m" : ""}`;
    tip.hidden = false;
    tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, e.clientX + 14)) + "px"; tip.style.top = e.clientY + 14 + "px";
    return;
  }
  if (!ll || !e || e.pointerType === "touch") { tip.hidden = true; return; }
  if (ev) {
    tip.innerHTML = `<b>M${ev.mag.toFixed(1)}</b> · ${esc(ev.place)}<br>${liveAge(ev)} · ${Math.round(ev.depth)} km deep · click for shaking estimate`;
    tip.hidden = false;
    tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, e.clientX + 14)) + "px"; tip.style.top = e.clientY + 14 + "px";
    return;
  }
  let s = fll(ll[0], ll[1]);
  if (globe.hazard.visible && S.tipValue) s += " · " + S.tipValue(fc.cell(ll[0], ll[1]));
  tip.textContent = s; tip.hidden = false;
  tip.style.left = Math.min(window.innerWidth - 190, e.clientX + 14) + "px"; tip.style.top = e.clientY + 14 + "px";
}

function setTab(t) {
  S.tab = t;
  $$("nav button").forEach((b) => b.setAttribute("aria-selected", b.dataset.tab === t));
  for (const k of ["forecast", "catalog", "scenario", "interior", "model"]) $("#tab-" + k).hidden = k !== t;
  const inside = t === "interior";
  const want = { hazard: t !== "catalog" && !inside, quakes: t === "catalog", volcanoes: inside || (S.showVolc && !S.volcAuto) };
  if (inside && !S.showVolc) S.volcAuto = true; else if (!inside && S.volcAuto) S.volcAuto = false;
  S.showVolc = want.volcanoes; drawVolcanoes();
  if (inside) { S.setCut({ on: true, lon: S.facing() }); globe.flyTo(globe.view.lon, Math.max(-20, Math.min(20, globe.view.lat)), Math.max(globe.view.dist, isNarrow() ? 5.6 : 3.1)); } else if (globe.cut.on) S.setCut({ on: false });
  delete want.volcanoes; $("#layers input[data-layer=volcanoes]").checked = S.showVolc;
  for (const k in want) { const cb = $(`#layers input[data-layer=${k}]`); cb.checked = want[k]; globe.setVisible(k, want[k]); }
  $("#legend").hidden = !want.hazard;
  if (t !== "scenario") globe.setRings([]);
  else if (S.scen.lon != null) renderScenario();
  showSheet("left");
}
function download(name, text, type) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportGrid(kind) {
  const { nlon, d } = fc, f = fc.rateField("model", S.mag, S.radius), tag = `M${S.mag.toFixed(1)}_${S.radius}km_${S.years}yr`;
  if (kind === "csv") {
    const rows = ["lon,lat,probability,rate_per_year,m5_rate_cell_ml,m5_rate_cell_reference,b_value"];
    for (let i = 0; i < fc.n; i++) {
      const p = prob(f[i], S.years); if (p < 1e-4) continue;
      rows.push([(-180 + (i % nlon + 0.5) * d).toFixed(2), (-90 + (Math.floor(i / nlon) + 0.5) * d).toFixed(2), p.toExponential(3), f[i].toExponential(3), fc.rate.model[i].toExponential(3), fc.rate.reference[i].toExponential(3), fc.b[i].toFixed(2)].join(","));
    }
    download(`seismosphere_forecast_${tag}.csv`, rows.join("\n"), "text/csv");
  } else {
    const feats = [];
    for (let i = 0; i < fc.n; i++) {
      const p = prob(f[i], S.years); if (p < 0.01) continue;
      const x = -180 + (i % nlon) * d, y = -90 + Math.floor(i / nlon) * d;
      feats.push({ type: "Feature", properties: { probability: +p.toPrecision(3), rate_per_year: +f[i].toPrecision(3) }, geometry: { type: "Polygon", coordinates: [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]] } });
    }
    download(`seismosphere_hazard_cells_${tag}.geojson`, JSON.stringify({ type: "FeatureCollection", properties: { question: `P(at least one M>=${S.mag} within ${S.radius} km in ${S.years} yr) >= 1%`, generated: model.generated }, features: feats }), "application/geo+json");
  }
}

function bindUI() {
  document.addEventListener("click", (e) => {
    const row = e.target.closest("tr.pick");
    if (row) {
      if (row.dataset.live != null) { openLive(S.live[+row.dataset.live]); return; }
      const lon = +row.dataset.lon, lat = +row.dataset.lat, q = row.dataset.q;
      if (S.tab === "scenario" && q != null) setScenario(lon, lat, { mag: cat.mag[q], depth: cat.dep[q], label: places.get(+q) || "", time: fdate(cat.tmin[q]) });
      else if (row.dataset.fly) globe.flyTo(lon, lat);
      else inspect(lon, lat);
      return;
    }
    if (e.target.id === "r-scen") { setTab("scenario"); setScenario(S.point[0], S.point[1]); }
    else if (e.target.id === "r-fore") { setTab("forecast"); inspect(S.scen.lon, S.scen.lat); }
    else if (e.target.id === "r-json") download("seismosphere_location_report.json", JSON.stringify(S.report, null, 2), "application/json");
  });
  $$("nav button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  $$("#layers input").forEach((cb) => cb.addEventListener("change", () => { if (cb.dataset.layer === "live") { S.showLive = cb.checked; drawLive(); return; } if (cb.dataset.layer === "volcanoes") { S.showVolc = cb.checked; S.volcAuto = false; drawVolcanoes(); return; } globe.setVisible(cb.dataset.layer, cb.checked); if (cb.dataset.layer === "hazard") $("#legend").hidden = !cb.checked; }));

  let timer; const later = (fn) => { clearTimeout(timer); timer = setTimeout(fn, 90); };
  $("#f-mag").addEventListener("input", (e) => { S.mag = +e.target.value; $("#f-mag-o").textContent = S.mag.toFixed(1); later(updateForecast); });
  const seg = (id, key) => $(id).addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; S[key] = +b.dataset.v; $$(id + " button").forEach((x) => x.setAttribute("aria-pressed", x === b)); updateForecast(); });
  seg("#f-rad", "radius"); seg("#f-hor", "years");
  $("#f-layer").addEventListener("change", (e) => { S.layer = e.target.value; updateForecast(); });
  $("#f-op").addEventListener("input", (e) => { S.opacity = +e.target.value; $("#f-op-o").textContent = Math.round(S.opacity * 100) + "%"; globe.setHazardOpacity(S.opacity); });
  $("#x-csv").addEventListener("click", () => exportGrid("csv")); $("#x-geo").addEventListener("click", () => exportGrid("geo"));

  const c = S.cat;
  $("#c-mag").addEventListener("input", (e) => { c.minMag = +e.target.value; $("#c-mag-o").textContent = c.minMag.toFixed(1); applyCatalog(true); later(applyCatalog); });
  $("#c-y0").addEventListener("input", (e) => { c.y0 = Math.min(+e.target.value, c.y1 - 1); e.target.value = c.y0; $("#c-y0-o").textContent = c.y0; applyCatalog(true); later(applyCatalog); });
  $("#c-y1").addEventListener("input", (e) => { c.y1 = Math.max(+e.target.value, c.y0 + 1); e.target.value = c.y1; $("#c-y1-o").textContent = Math.min(2026, c.y1 - 1); applyCatalog(true); later(applyCatalog); });
  $("#c-dep").addEventListener("input", (e) => { c.maxDep = +e.target.value; $("#c-dep-o").textContent = c.maxDep + " km"; applyCatalog(true); later(applyCatalog); });
  $("#c-col").addEventListener("change", (e) => { c.color = e.target.value; colorQuakes(); applyCatalog(); });
  $("#c-main").addEventListener("change", (e) => { c.mainOnly = e.target.checked; applyCatalog(); });
  $("#c-play").addEventListener("click", togglePlay);

  $("#s-mag").addEventListener("input", (e) => { S.scen.mag = +e.target.value; $("#s-mag-o").textContent = S.scen.mag.toFixed(1); S.scen.time = null; S.scen.ageDays = 0; renderScenario(); });
  $("#s-dep").addEventListener("input", (e) => { S.scen.depth = +e.target.value; $("#s-dep-o").textContent = S.scen.depth + " km"; renderScenario(); });

  // city search
  const q = $("#q"), list = $("#qlist"); let found = [];
  const show = () => {
    const s = q.value.trim().toLowerCase();
    if (s.length < 2) { list.hidden = true; return; }
    found = []; const rest = [];
    for (const ct of cities) { const n = ct.name.toLowerCase(); if (n.startsWith(s)) { found.push(ct); if (found.length >= 8) break; } else if (rest.length < 8 && n.includes(s)) rest.push(ct); }
    found = found.concat(rest).slice(0, 8);
    list.innerHTML = found.map((ct, i) => `<li data-i="${i}"${i ? "" : ' class="on"'}><span>${esc(ct.name)}, ${ct.cc}</span><i>${fpop(ct.pop)}</i></li>`).join("") || `<li class="note">No city found</li>`;
    list.hidden = false;
  };
  const go = (ct) => { if (!ct) return; q.value = ct.name; list.hidden = true; q.blur(); document.body.classList.remove("search-open"); S.tab === "scenario" ? setScenario(ct.lon, ct.lat) : inspect(ct.lon, ct.lat); };
  q.addEventListener("input", show);
  q.addEventListener("keydown", (e) => { if (e.key === "Enter") go(found[0]); else if (e.key === "Escape") list.hidden = true; });
  list.addEventListener("pointerdown", (e) => { const li = e.target.closest("li[data-i]"); if (li) { e.preventDefault(); go(found[+li.dataset.i]); } });
  q.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));
}
