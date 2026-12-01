// Forecast maths: geodesy helpers, the gridded rate forecast, a shaking-intensity
// prediction equation and a generic aftershock model.

export const RE = 6371;
export const D2R = Math.PI / 180;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function dist(lon1, lat1, lon2, lat2) {
  const a = Math.sin((lat2 - lat1) * D2R / 2) ** 2 +
    Math.cos(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.sin((lon2 - lon1) * D2R / 2) ** 2;
  return 2 * RE * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function destination(lon, lat, bearingDeg, km) {
  const d = km / RE, b = bearingDeg * D2R, p1 = lat * D2R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = lon * D2R + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [((l2 / D2R + 540) % 360) - 180, p2 / D2R];
}

export function bearing(lon1, lat1, lon2, lat2) {
  const y = Math.sin((lon2 - lon1) * D2R) * Math.cos(lat2 * D2R);
  const x = Math.cos(lat1 * D2R) * Math.sin(lat2 * D2R) - Math.sin(lat1 * D2R) * Math.cos(lat2 * D2R) * Math.cos((lon2 - lon1) * D2R);
  return (Math.atan2(y, x) / D2R + 360) % 360;
}

export const compass = (deg) => ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(deg / 45) % 8];
export const capArea = (km) => 2 * Math.PI * RE * RE * (1 - Math.cos(km / RE));

/** The exported forecast grid. Rates are shallow, declustered M>=5 events per cell per year. */
export class Forecast {
  constructor(meta, buf) {
    const g = meta.grid;
    this.meta = meta; this.d = g.d; this.nlon = g.nlon; this.nlat = g.nlat; this.n = g.nlon * g.nlat;
    const u = new Uint16Array(buf);
    const layer = (k, [lo, hi], f) => {
      const o = new Float32Array(this.n), s = u.subarray(k * this.n, (k + 1) * this.n);
      for (let i = 0; i < this.n; i++) { const v = lo + s[i] / 65535 * (hi - lo); o[i] = f ? f(v) : v; }
      return o;
    };
    this.rate = { model: layer(0, meta.quant.rate, (v) => 10 ** v), reference: layer(1, meta.quant.rate, (v) => 10 ** v) };
    this.b = layer(2, meta.quant.b);
    this.mc = layer(3, meta.quant.mcorner);
    this.rowArea = new Float32Array(this.nlat);
    for (let iy = 0; iy < this.nlat; iy++) {
      const la = -90 + iy * this.d;
      this.rowArea[iy] = RE * RE * this.d * D2R * (Math.sin((la + this.d) * D2R) - Math.sin(la * D2R));
    }
  }

  cell(lon, lat) {
    const ix = clamp(Math.floor((lon + 180) / this.d), 0, this.nlon - 1);
    const iy = clamp(Math.floor((lat + 90) / this.d), 0, this.nlat - 1);
    return iy * this.nlon + ix;
  }

  /** Call fn(cell, distanceKm) for every cell whose centre lies within km of a point. */
  spread(lon, lat, km, fn) {
    const { nlon, nlat, d } = this, dlat = km / 111.19, p1 = lat * D2R, s1 = Math.sin(p1), c1 = Math.cos(p1), lim = Math.cos(km / RE);
    const y0 = Math.max(0, Math.floor((lat - dlat + 90) / d)), y1 = Math.min(nlat - 1, Math.floor((lat + dlat + 90) / d));
    for (let iy = y0; iy <= y1; iy++) {
      const la = (-90 + (iy + 0.5) * d) * D2R, s2 = Math.sin(la), c2 = Math.cos(la), cm = (lim - s1 * s2) / (c1 * c2);
      const span = cm <= -1 ? nlon / 2 : cm >= 1 ? 0 : Math.min(nlon / 2, Math.ceil(Math.acos(cm) / D2R / d) + 1);
      const all = span >= nlon / 2, ix0 = all ? 0 : Math.floor((lon + 180) / d) - span, cnt = all ? nlon : 2 * span + 1;
      for (let k = 0; k < cnt; k++) {
        const ix = ((ix0 + k) % nlon + nlon) % nlon, cosd = s1 * s2 + c1 * c2 * Math.cos((-180 + (ix + 0.5) * d - lon) * D2R);
        if (cosd >= lim) fn(iy * nlon + ix, Math.acos(Math.min(1, cosd)) * RE);
      }
    }
  }

  /** Factor that turns the M>=5 rate of cell i into the M>=m rate: tapered Gutenberg-Richter. */
  scale(i, m) {
    const mc = this.mc[i];
    return 10 ** (-this.b[i] * (m - 5)) * Math.exp(10 ** (1.5 * (5 - mc)) - 10 ** (1.5 * (m - mc)));
  }

  /** Rate density of M>=m events (per km2 per year) for every cell. */
  density(layer, m) {
    const r = this.rate[layer], o = new Float32Array(this.n);
    for (let iy = 0, i = 0; iy < this.nlat; iy++) {
      const a = this.rowArea[iy];
      for (let ix = 0; ix < this.nlon; ix++, i++) o[i] = r[i] * this.scale(i, m) / a;
    }
    return o;
  }

  /** Sum of per-cell values over all cells whose centre lies within radius km of each cell centre.
   *  Returns the sums and the summed cell area (km2) of each disc. */
  discSum(vals, radius) {
    const { nlon, nlat, d } = this, sum = new Float32Array(this.n), area = new Float32Array(this.n);
    const pre = new Float64Array(nlat * (nlon + 1));       // prefix sums along each row
    for (let iy = 0; iy < nlat; iy++) {
      let s = 0; const o = iy * (nlon + 1);
      for (let ix = 0; ix < nlon; ix++) { s += vals[iy * nlon + ix]; pre[o + ix + 1] = s; }
    }
    const cosR = Math.cos(radius / RE), span = Math.ceil(radius / RE / D2R / d);
    for (let iy = 0; iy < nlat; iy++) {
      const p0 = (-90 + (iy + 0.5) * d) * D2R, s0 = Math.sin(p0), c0 = Math.cos(p0);
      const rows = [];
      for (let jy = Math.max(0, iy - span); jy <= Math.min(nlat - 1, iy + span); jy++) {
        const p1 = (-90 + (jy + 0.5) * d) * D2R;
        const c = (cosR - s0 * Math.sin(p1)) / (c0 * Math.cos(p1));
        if (c >= 1 && jy !== iy) continue;
        const k = c <= -1 ? nlon : Math.min(nlon, Math.floor(Math.acos(Math.min(1, c)) / D2R / d));
        rows.push(jy, k);
      }
      for (let ix = 0; ix < nlon; ix++) {
        let sm = 0, ar = 0;
        for (let r = 0; r < rows.length; r += 2) {
          const jy = rows[r], k = rows[r + 1], o = jy * (nlon + 1);
          if (2 * k + 1 >= nlon) { sm += pre[o + nlon]; ar += this.rowArea[jy] * nlon; continue; }
          const a = ix - k, b = ix + k + 1;
          if (a < 0) sm += pre[o + nlon] - pre[o + a + nlon] + pre[o + b];
          else if (b > nlon) sm += pre[o + nlon] - pre[o + a] + pre[o + b - nlon];
          else sm += pre[o + b] - pre[o + a];
          ar += this.rowArea[jy] * (2 * k + 1);
        }
        sum[iy * nlon + ix] = sm; area[iy * nlon + ix] = ar;
      }
    }
    return { sum, area };
  }

  /** Expected number per year of M>=m events within radius km of every cell centre. */
  rateField(layer, m, radius) {
    const r = this.rate[layer], vals = new Float32Array(this.n);
    for (let i = 0; i < this.n; i++) vals[i] = r[i] * this.scale(i, m);
    const { sum, area } = this.discSum(vals, radius), cap = capArea(radius);
    for (let i = 0; i < this.n; i++) sum[i] = sum[i] / area[i] * Math.min(cap, area[i]);
    return sum;
  }

  /** Expected number per year of M>=m events within radius km of one point (area-sampled). */
  pointRate(layer, lon, lat, m, radius) {
    const N = 240, r = this.rate[layer];
    let s = 0;
    for (let k = 0; k < N; k++) {
      // sunflower sampling: equal-area points inside the cap
      const rr = Math.acos(1 - (k + 0.5) / N * (1 - Math.cos(radius / RE))) * RE;
      const [lo, la] = destination(lon, lat, k * 137.50776, rr);
      const i = this.cell(lo, la);
      s += r[i] * this.scale(i, m) / this.rowArea[Math.floor(i / this.nlon)];
    }
    return s / N * capArea(radius);
  }
}

export const prob = (rate, years) => 1 - Math.exp(-rate * years);

// ---- shaking intensity ------------------------------------------------------
// Allen, Wald & Worden (2012) global intensity prediction equation for active crust,
// hypocentral-distance form. Standard deviation is roughly 0.8 intensity units.
export function mmi(M, epiKm, depthKm) {
  const rh = Math.hypot(epiKm, depthKm), rm = -0.209 + 2.042 * Math.exp(M - 5);
  let I = 2.085 + 1.428 * M - 1.402 * Math.log(Math.sqrt(rh * rh + rm * rm));
  if (rh > 50) I += 0.078 * Math.log(rh / 50);
  return clamp(I, 1, 10);
}

/** Epicentral distance (km) at which the predicted intensity drops to `level`; 0 if never reached. */
export function mmiRadius(M, depthKm, level) {
  if (mmi(M, 0, depthKm) < level) return 0;
  let lo = 0, hi = 4000;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (mmi(M, mid, depthKm) >= level) lo = mid; else hi = mid; }
  return lo;
}

export const MMI = [
  { level: 9, roman: "IX+", label: "Violent", damage: "Heavy damage", color: "#c8102e" },
  { level: 8, roman: "VIII", label: "Severe", damage: "Moderate to heavy damage", color: "#ef3b2c" },
  { level: 7, roman: "VII", label: "Very strong", damage: "Moderate damage", color: "#fc8d3c" },
  { level: 6, roman: "VI", label: "Strong", damage: "Light damage", color: "#fecc5c" },
  { level: 5, roman: "V", label: "Moderate", damage: "Very light damage", color: "#c7e96b" },
  { level: 4, roman: "IV", label: "Light", damage: "Felt widely, no damage", color: "#7fd8c8" },
];
export const mmiClass = (I) => MMI.find((c) => I >= c.level - 0.5) || null;

/** Wells & Coppersmith (1994) subsurface rupture length, all slip types, km. */
export const ruptureLength = (M) => 10 ** (-2.44 + 0.59 * M);

// ---- aftershocks ------------------------------------------------------------
// Reasenberg & Jones (1989) generic parameters (a=-1.67, b=0.91, c=0.05 d, p=1.08).
export function aftershocks(Mmain, m, t1Days, t2Days) {
  const a = -1.67, b = 0.91, c = 0.05, p = 1.08;
  const I = ((t2Days + c) ** (1 - p) - (t1Days + c) ** (1 - p)) / (1 - p);
  const n = 10 ** (a + b * (Mmain - m)) * I;
  return { n, p: 1 - Math.exp(-n) };
}

// ---- colour ramps -----------------------------------------------------------
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
export function ramp(stops) {
  const s = stops.map(([t, c, a]) => [t, hex(c), a]);
  return (t) => {
    t = clamp(t, 0, 1);
    let k = 1; while (k < s.length - 1 && t > s[k][0]) k++;
    const [t0, c0, a0] = s[k - 1], [t1, c1, a1] = s[k], f = (t - t0) / (t1 - t0 || 1);
    return [c0[0] + (c1[0] - c0[0]) * f, c0[1] + (c1[1] - c0[1]) * f, c0[2] + (c1[2] - c0[2]) * f, a0 + (a1 - a0) * f];
  };
}
export const RAMPS = {
  prob: [[0, "#27457c", 0], [0.12, "#2c5c9c", 0.45], [0.36, "#2fa39b", 0.8], [0.58, "#e8d44d", 0.9], [0.76, "#f08a2e", 0.95], [0.9, "#e0362c", 1], [1, "#ff8ad4", 1]],
  risk: [[0, "#3b2a6b", 0], [0.15, "#5b3aa0", 0.5], [0.4, "#b23a9a", 0.82], [0.62, "#ef5a6b", 0.92], [0.82, "#ffb24a", 1], [1, "#fff3b0", 1]],
  ratio: [[0, "#4f8fe6", 1], [0.35, "#4f8fe6", 0.55], [0.5, "#888888", 0], [0.65, "#f08a2e", 0.55], [1, "#f04a2e", 1]],
  b: [[0, "#e0362c", 0.9], [0.5, "#e8d44d", 0.55], [1, "#2c8fd8", 0.9]],
};
export const cssRamp = (stops) => "linear-gradient(90deg," + stops.map(([t, c, a]) => {
  const [r, g, b] = hex(c); return `rgba(${r},${g},${b},${Math.max(a, 0.12)}) ${t * 100}%`;
}).join(",") + ")";
