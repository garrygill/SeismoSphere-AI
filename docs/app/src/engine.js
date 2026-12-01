// The forecast model itself, running in the browser.
// Loads the trained trees and the raw inputs they were fed, and recomputes the forecast
// around any earthquake that is added (a live event or a what-if).
import { RE, D2R } from "./hazard.js?v=10";

async function gunzipIfNeeded(buf) {
  const b = new Uint8Array(buf);
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;                 // the server already decompressed it
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

const TYPES = { u1: Uint8Array, u2: Uint16Array, u4: Uint32Array, f4: Float32Array, f8: Float64Array };

export async function loadEngine(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("engine file " + res.status);
  const total = +res.headers.get("content-length") || 0, reader = res.body.getReader(), chunks = [];
  let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; if (onProgress) onProgress(got, total); }
  const raw = new Uint8Array(got); let o = 0; for (const c of chunks) { raw.set(c, o); o += c.length; }
  return new Engine(await gunzipIfNeeded(raw.buffer));
}

export class Engine {
  constructor(buf) {
    const n = new DataView(buf).getUint32(0, true);
    const h = this.h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
    const base = 4 + n, arr = {};
    for (const a of h.arrays) { const T = TYPES[a.dtype]; arr[a.name] = new T(buf.slice(base + a.offset, base + a.offset + a.length * T.BYTES_PER_ELEMENT)); }
    this.arr = arr; this.nc = h.nlon * h.nlat; this.nf = h.features.length;
    this.trees = arr.tree_start.length - 1; this.nodes = arr.tree_feat.length;
    this.dyn = h.grids.filter((g) => g.kind !== "static"); this.stat = h.grids.filter((g) => g.kind === "static");
    // Fixed inputs are stored as "how many of the trees' thresholds lie below this value", which is all a tree can see,
    // so they are exact. Each code is turned back into a value that falls on the right side of every threshold.
    this.statCols = this.stat.map((g) => {
      const q = arr[g.name], thr = arr["thr_" + g.name], m = thr.length, out = new Float64Array(this.nc);
      for (let i = 0; i < this.nc; i++) out[i] = q[i] === 65535 ? NaN : m === 0 ? 0 : q[i] < m ? thr[q[i]] : thr[m - 1] + 1;
      return out;
    });
    this.reset();
  }

  /** Restore the inputs to the state the published forecast was made from. */
  reset() {
    const acc = this.acc = {};
    for (const g of this.dyn) {
      const q = this.arr[g.name], out = new Float32Array(this.nc), s = (g.hi - g.lo) / 65535;
      if (g.kind === "raw") out.set(q);
      else if (g.kind === "linear") for (let i = 0; i < this.nc; i++) out[i] = g.lo + q[i] * s;
      else for (let i = 0; i < this.nc; i++) out[i] = Math.max(0, 10 ** (g.lo + q[i] * s) - g.eps);
      acc[g.name] = out;
    }
    this.base = new Float32Array(this.nc).fill(NaN);      // model output before any change (computed lazily)
    this.cur = new Float32Array(this.nc).fill(NaN);
    this.changed = new Set(); this.added = 0;
  }

  /** Input vector of one cell, in the order the model was trained on. */
  features(c, x) {
    // mirrors the training code, which works in 32-bit floats; a non-positive argument is "missing", as it was in training
    const a = this.acc, h = this.h, yrs = h.tend - h.t_start, f = Math.fround, E = f(h.eps);
    const L = (v) => { const u = f(f(v) + E); return u > 0 ? f(Math.log10(u)) : NaN; };
    x[0] = L(a.k5_40[c] / yrs); x[1] = L(a.k5_80[c] / yrs); x[2] = L(a.k5_160[c] / yrs); x[3] = L(a.k5_320[c] / yrs);
    x[4] = L(a.k45_40[c] / yrs); x[5] = L(a.k45_80[c] / yrs); x[6] = L(a.k45_160[c] / yrs);
    x[7] = L(a.ka[c] / yrs); x[8] = L(a.kall[c] / yrs);
    x[9] = L(a.r5[c] / h.window_years[0]); x[10] = L(a.r10[c] / h.window_years[1]); x[11] = L(a.r20[c] / h.window_years[2]);
    x[12] = L(a.k6[c] / yrs); x[13] = L(a.kh[c] / (h.tend - 1900)); x[14] = a.mmax[c]; x[15] = L(a.kdeep[c] / yrs);
    x[16] = a.kany[c] > 1e-9 ? f(a.kdep10[c] / a.kany[c] - 10) : NaN;   // depth sums are stored shifted by +10 km
    x[17] = a.km0[c] > 1e-9 ? f(a.km1[c] / a.km0[c]) : NaN;
    let j0 = 18;
    for (const t of h.tsince || []) x[j0++] = Math.min(f(f(h.tend) - Math.max(a[t.name][c], 1900)), h.ts_cap);   // years since the last large earthquake nearby
    for (let j = 0; j < this.statCols.length; j++) x[j0 + j] = this.statCols[j][c];
    return x;
  }

  /** Mean of the seed models' predictions: expected M>=5 mainshocks per year per equatorial-cell area. */
  predict(x) {
    const { tree_feat: F, tree_flags: G, tree_left: Lf, tree_right: Rt, tree_thr: T, tree_val: V, tree_start: S } = this.arr;
    let t = 0, out = 0;
    for (let m = 0; m < this.h.model_trees.length; m++) {
      let s = this.h.bases[m];
      for (const end = t + this.h.model_trees[m]; t < end; t++) {
        let n = S[t];
        while (!(G[n] & 1)) { const v = x[F[n]]; n = v !== v ? (G[n] & 2 ? Lf[n] : Rt[n]) : v <= T[n] ? Lf[n] : Rt[n]; }
        s += V[n];
      }
      out += Math.exp(s);
    }
    return out / this.h.model_trees.length;
  }

  /** Compare with predictions made by the training code for 3,000 sample cells. */
  selfTest() {
    const x = new Float64Array(this.nf), idx = this.arr.test_idx, ref = this.arr.test_pred, dyn = this.arr.test_dyn, nd = this.h.n_dynamic;
    const exact = [], stored = [];
    for (let k = 0; k < idx.length; k++) {
      stored.push(Math.abs(this.predict(this.features(idx[k], x)) / ref[k] - 1));   // inputs as stored for live updates (16-bit)
      for (let j = 0; j < nd; j++) x[j] = dyn[k * nd + j];                           // the exact inputs the training code used
      exact.push(Math.abs(this.predict(x) / ref[k] - 1));
    }
    const st = (e) => { e.sort((p, q) => p - q); return { median: e[e.length >> 1], p99: e[Math.floor(e.length * 0.99)], max: e[e.length - 1] }; };
    return { n: idx.length, exact: st(exact), stored: st(stored) };
  }

  _near(lon, lat, km, fn) {
    const { nlon, nlat, d } = this.h, dlat = km / 111.19, p1 = lat * D2R, s1 = Math.sin(p1), c1 = Math.cos(p1), lim = Math.cos(km / RE);
    const y0 = Math.max(0, Math.floor((lat - dlat + 90) / d)), y1 = Math.min(nlat - 1, Math.floor((lat + dlat + 90) / d));
    for (let iy = y0; iy <= y1; iy++) {
      const la = (-90 + (iy + 0.5) * d) * D2R, s2 = Math.sin(la), c2 = Math.cos(la);
      const cm = (lim - s1 * s2) / (c1 * c2);
      const span = cm <= -1 ? nlon / 2 : cm >= 1 ? 0 : Math.min(nlon / 2, Math.ceil(Math.acos(cm) / D2R / d) + 1);
      const all = span >= nlon / 2, ix0 = all ? 0 : Math.floor((lon + 180) / d) - span, cnt = all ? nlon : 2 * span + 1;
      for (let k = 0; k < cnt; k++) {
        const ix = ((ix0 + k) % nlon + nlon) % nlon, lo = -180 + (ix + 0.5) * d;
        const cosd = s1 * s2 + c1 * c2 * Math.cos((lo - lon) * D2R);
        if (cosd >= lim) fn(iy * nlon + ix, Math.acos(Math.min(1, cosd)) * RE);
      }
    }
  }
  _kernel(name, lon, lat, sigma, w) {
    const g = this.acc[name], k = w / (2 * Math.PI * sigma * sigma);
    this._near(lon, lat, 3 * sigma, (c, dkm) => { g[c] += k * Math.exp(-0.5 * (dkm / sigma) ** 2); });
  }

  /**
   * Add earthquakes to the inputs and recompute the model where they matter.
   * events: [{lon, lat, depth, mag, main (independent mainshock?), sigma (adaptive bandwidth, km)}]
   * Returns the cells whose forecast changed and the factor by which each changed.
   */
  apply(events) {
    const h = this.h, x = new Float64Array(this.nf), touched = new Set();
    for (const e of events) {
      if (e.mag < 4.5) continue;
      const shallow = e.depth <= h.zmax, reach = shallow && e.main && e.mag >= h.mc ? 960 : 480;
      // remember the untouched model output for every cell this event can influence
      this._near(e.lon, e.lat, reach, (c) => { if (this.base[c] !== this.base[c]) this.base[c] = this.predict(this.features(c, x)); touched.add(c); });
      this._kernel("kany", e.lon, e.lat, 80, 1); this._kernel("kdep10", e.lon, e.lat, 80, Math.min(e.depth, 700) + 10);
      if (!shallow) { this._kernel("kdeep", e.lon, e.lat, 80, 1); this.added++; continue; }
      if (e.mag >= h.mc) { this._kernel("kall", e.lon, e.lat, 80, 1); this._kernel("km0", e.lon, e.lat, 160, 1); this._kernel("km1", e.lon, e.lat, 160, e.mag - h.mc + 0.05); }
      if (e.mag >= 6) this._kernel("k6", e.lon, e.lat, 100, 1);
      for (const t of h.tsince || []) if (e.mag >= t.mmin) { const g = this.acc[t.name], yr = Math.min(h.tend, e.year || h.tend); this._near(e.lon, e.lat, t.radius, (c) => { if (yr > g[c]) g[c] = yr; }); }
      if (e.mag >= 6.5) { this._kernel("kh", e.lon, e.lat, 100, 1); const mm = this.acc.mmax; this._near(e.lon, e.lat, 150, (c) => { if (e.mag > mm[c]) mm[c] = e.mag; }); }
      if (e.main) {
        this._kernel("k45_40", e.lon, e.lat, 40, 1); this._kernel("k45_80", e.lon, e.lat, 80, 1); this._kernel("k45_160", e.lon, e.lat, 160, 1);
        for (const r of ["r5", "r10", "r20"]) this._kernel(r, e.lon, e.lat, 80, 1);
        const bins = h.sigmas.adaptive_bins, s = Math.max(30, Math.min(300, e.sigma || 60));
        this._kernel("ka", e.lon, e.lat, bins.reduce((p, q) => Math.abs(Math.log(q / s)) < Math.abs(Math.log(p / s)) ? q : p), 1);
        if (e.mag >= h.mc) for (const sg of h.sigmas.k5) this._kernel("k5_" + sg, e.lon, e.lat, sg, 1);
      }
      this.added++;
    }
    const cells = new Int32Array(touched.size), ratio = new Float32Array(touched.size); let k = 0;
    for (const c of touched) {
      this.cur[c] = this.predict(this.features(c, x));
      cells[k] = c; ratio[k++] = this.cur[c] / this.base[c]; this.changed.add(c);
    }
    return { cells, ratio };
  }
}
