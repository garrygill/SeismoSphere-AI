// Minimal SVG charts. Everything is positioned with one scale per axis.
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function scale(ax, a, b) {
  const f = ax.log ? Math.log10 : (v) => v, lo = f(ax.min), hi = f(ax.max);
  return (v) => a + (f(ax.log ? Math.max(v, ax.min) : v) - lo) / (hi - lo) * (b - a);
}

/** opts: {x:{min,max,log,ticks:[[v,label]],label}, y:{...}, series:[{pts:[[x,y]],color,dash,dots,hollow,width}], w, h} */
export function lineChart(o) {
  const W = o.w || 330, H = o.h || 180, L = 44, R = 10, T = 8, B = 34;
  const sx = scale(o.x, L, W - R), sy = scale(o.y, H - B, T);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.title || "chart")}">`;
  for (const [v, lab] of o.y.ticks) {
    const y = sy(v).toFixed(1);
    s += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y}" y2="${y}"/><text x="${L - 6}" y="${y}" dy="3" text-anchor="end">${esc(lab)}</text>`;
  }
  for (const [v, lab] of o.x.ticks) {
    const x = sx(v).toFixed(1);
    s += `<line class="grid" x1="${x}" x2="${x}" y1="${T}" y2="${H - B}"/><text x="${x}" y="${H - B + 13}" text-anchor="middle">${esc(lab)}</text>`;
  }
  s += `<path class="ax" d="M${L} ${T}V${H - B}H${W - R}"/>`;
  if (o.x.label) s += `<text x="${(L + W - R) / 2}" y="${H - 4}" text-anchor="middle">${esc(o.x.label)}</text>`;
  if (o.y.label) s += `<text transform="translate(10 ${(T + H - B) / 2}) rotate(-90)" text-anchor="middle">${esc(o.y.label)}</text>`;
  if (o.vline != null) { const x = sx(o.vline).toFixed(1); s += `<line x1="${x}" x2="${x}" y1="${T}" y2="${H - B}" stroke="#8496a8" stroke-dasharray="2 3" stroke-width="1"/>`; }
  for (const se of o.series) {
    const pts = se.pts.filter((p) => isFinite(p[1]) && (!o.y.log || p[1] > 0) && p[1] >= o.y.min * (o.y.log ? 0.999 : 1) - 1e-12);
    if (!pts.length) continue;
    if (se.dots) {
      for (const p of pts) s += `<circle cx="${sx(p[0]).toFixed(1)}" cy="${sy(p[1]).toFixed(1)}" r="2.6" fill="${se.hollow ? "none" : se.color}" stroke="${se.color}" stroke-width="1.2"/>`;
    } else {
      s += `<path d="M${pts.map((p) => sx(p[0]).toFixed(1) + " " + sy(Math.min(p[1], o.y.max)).toFixed(1)).join("L")}" fill="none" stroke="${se.color}" stroke-width="${se.width || 2}" ${se.dash ? `stroke-dasharray="${se.dash}"` : ""} stroke-linejoin="round"/>`;
    }
  }
  return s + "</svg>";
}

/** Bars over a numeric x axis. opts: {xs, ys, color, xticks:[[v,label]], ymax} */
export function barChart(o) {
  const W = 330, H = 130, L = 36, R = 6, T = 6, B = 20, n = o.xs.length;
  const ymax = o.ymax || Math.max(1, ...o.ys), bw = (W - L - R) / n;
  const nice = (v) => { const p = 10 ** Math.floor(Math.log10(v)); return Math.ceil(v / p) * p; };
  const top = nice(ymax);
  let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.title || "bar chart")}">`;
  for (const v of [0, top / 2, top]) {
    const y = (H - B - v / top * (H - B - T)).toFixed(1);
    s += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y}" y2="${y}"/><text x="${L - 5}" y="${y}" dy="3" text-anchor="end">${v >= 1000 ? (v / 1000) + "k" : v}</text>`;
  }
  o.ys.forEach((y, i) => {
    const h = y / top * (H - B - T);
    if (h > 0) s += `<rect x="${(L + i * bw + 0.3).toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${Math.max(0.6, bw - 0.6).toFixed(1)}" height="${h.toFixed(1)}" fill="${o.color}"/>`;
  });
  for (const [v, lab] of o.xticks) {
    const i = o.xs.indexOf(v); if (i < 0) continue;
    s += `<text x="${(L + (i + 0.5) * bw).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(lab)}</text>`;
  }
  return s + `<path class="ax" d="M${L} ${H - B}H${W - R}"/></svg>`;
}
export { esc };
