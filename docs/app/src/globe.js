// The 3D globe: basemap texture, forecast raster, fault and boundary lines,
// earthquake points, markers, and a small orbit controller.
import * as THREE from "../vendor/three.module.min.js";
import { D2R, destination } from "./hazard.js?v=6";

export function ll2v(lon, lat, r = 1, out = new THREE.Vector3()) {
  const phi = (lon + 180) * D2R, c = Math.cos(lat * D2R);
  return out.set(-Math.cos(phi) * c * r, Math.sin(lat * D2R) * r, Math.sin(phi) * c * r);
}
function v2ll(v) {
  const lat = Math.asin(Math.max(-1, Math.min(1, v.y / v.length()))) / D2R;
  let lon = Math.atan2(v.z, -v.x) / D2R - 180;
  if (lon < -180) lon += 360;
  return [lon, lat];
}

const QUAKE_VS = `
attribute float aMag; attribute float aYear; attribute float aDep; attribute float aMain; attribute vec3 aCol;
uniform float uMinMag, uY0, uY1, uMaxDep, uMainOnly, uScale, uFlash;
varying vec3 vCol; varying float vA;
void main() {
  float vis = step(uMinMag, aMag) * step(uY0, aYear) * step(aYear, uY1) * step(aDep, uMaxDep) * max(aMain, 1.0 - uMainOnly);
  float fresh = uFlash * smoothstep(uY1 - 1.5, uY1, aYear);
  vCol = mix(aCol, vec3(1.0), fresh * 0.6);
  vA = mix(0.62, 1.0, fresh);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = vis > 0.5 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
  gl_PointSize = (2.0 + pow(max(aMag - 4.6, 0.0), 1.9) * 1.25) * uScale * (1.0 + fresh);
}`;
const QUAKE_FS = `
varying vec3 vCol; varying float vA;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  if (d > 1.0) discard;
  float edge = smoothstep(1.0, 0.72, d);
  gl_FragColor = vec4(vCol * mix(0.55, 1.0, smoothstep(1.0, 0.55, d)), vA * edge);
}`;
const MARK_VS = `
attribute float aSize; attribute float aPulse; attribute vec3 aCol;
uniform float uTime, uPR;
varying vec3 vCol; varying float vPulse;
void main() {
  vCol = aCol; vPulse = aPulse;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = aSize * uPR * (1.0 + aPulse * 0.9);
}`;
const MARK_FS = `
uniform float uTime; varying vec3 vCol; varying float vPulse;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  if (d > 1.0) discard;
  float core = vPulse > 0.5 ? smoothstep(0.34, 0.26, d) : 0.0;
  float ph = fract(uTime * 0.6);
  float r = vPulse > 0.5 ? mix(0.3, 0.95, ph) : 0.8;
  float ring = smoothstep(0.16, 0.0, abs(d - r)) * (vPulse > 0.5 ? 1.0 - ph : 1.0);
  float dot_ = vPulse > 0.5 ? 0.0 : smoothstep(0.3, 0.2, d);
  float a = max(max(core, ring), dot_);
  if (a < 0.02) discard;
  gl_FragColor = vec4(vCol, a);
}`;

export class Globe {
  constructor(canvas, labelBox) {
    this.canvas = canvas; this.labelBox = labelBox;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
    this.pr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.setPixelRatio(this.pr);
    this.renderer.setClearColor(0x070b10, 1);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.01, 50);
    this.view = { lon: 100, lat: 18, dist: window.innerWidth < 700 ? 5.6 : 3.3 };
    this.target = null;
    this.vel = { lon: 0, lat: 0 };
    this.offsetX = 0;                       // horizontal view offset in px (to clear side panels)
    this.layers = {};
    this.labels = []; this.labelEls = [];
    this.showLabels = true;
    this.handlers = { click: null, hover: null };

    const globeMat = new THREE.MeshBasicMaterial({ color: 0x0c151f });
    this.sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 128, 64), globeMat);
    this.scene.add(this.sphere);
    // atmosphere rim
    const atm = new THREE.Mesh(new THREE.SphereGeometry(1.12, 96, 48), new THREE.ShaderMaterial({
      side: THREE.BackSide, transparent: true, depthWrite: false,
      vertexShader: "varying vec3 vN; void main(){ vN = normalize(normalMatrix * normal); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: "varying vec3 vN; void main(){ float i = pow(max(0.0, 0.72 + vN.z), 5.0); gl_FragColor = vec4(0.30, 0.62, 0.86, 1.0) * i * 0.55; }",
    }));
    this.scene.add(atm);

    this.hazTex = null;
    this.hazard = new THREE.Mesh(new THREE.SphereGeometry(1.0012, 128, 64),
      new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, opacity: 0.85 }));
    this.hazard.visible = false; this.hazard.renderOrder = 1;
    this.scene.add(this.hazard); this.layers.hazard = this.hazard;

    this.ringGroup = new THREE.Group(); this.ringGroup.renderOrder = 5; this.scene.add(this.ringGroup);
    this._initMarkers();
    this._bind();
    this._resize();
    new ResizeObserver(() => this._resize()).observe(canvas);
    this.clock = performance.now();
    const loop = (t) => { this._frame(t); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  }

  on(ev, fn) { this.handlers[ev] = fn; }
  setVisible(name, on) { if (name === "labels") { this.showLabels = on; this._labelsDirty = true; } else if (this.layers[name]) this.layers[name].visible = on; }

  // ---- basemap ----------------------------------------------------------
  setLand(rings) {
    const max = this.renderer.capabilities.maxTextureSize;
    const W = Math.min(4096, max), H = W / 2;
    const c = document.createElement("canvas"); c.width = W; c.height = H;
    const g = c.getContext("2d");
    g.fillStyle = "#0b131c"; g.fillRect(0, 0, W, H);
    g.strokeStyle = "rgba(120,150,180,0.10)"; g.lineWidth = 1; g.beginPath();
    for (let lo = -180; lo <= 180; lo += 30) { const x = (lo + 180) / 360 * W; g.moveTo(x, 0); g.lineTo(x, H); }
    for (let la = -60; la <= 60; la += 30) { const y = (90 - la) / 180 * H; g.moveTo(0, y); g.lineTo(W, y); }
    g.stroke();
    g.fillStyle = "#1c2733"; g.beginPath();
    for (const r of rings) {
      for (let i = 0; i < r.length; i += 2) {
        const x = (r[i] / 100 + 180) / 360 * W, y = (90 - r[i + 1] / 100) / 180 * H;
        if (i) g.lineTo(x, y); else g.moveTo(x, y);
      }
      g.closePath();
    }
    g.fill("evenodd");
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = this.renderer.capabilities.getMaxAnisotropy();
    this.sphere.material = new THREE.MeshBasicMaterial({ map: tex });
  }

  /** lines: array of Int16Array (lon*100, lat*100 pairs); colors: per-line [r,g,b] or one colour. */
  setLines(name, lines, color, radius = 1.002, opacity = 1) {
    let n = 0; for (const l of lines) n += l.length / 2 - 1;
    const pos = new Float32Array(n * 6), col = new Float32Array(n * 6), v = new THREE.Vector3();
    let k = 0;
    lines.forEach((l, li) => {
      const c = typeof color === "function" ? color(li) : color;
      for (let i = 0; i + 3 < l.length; i += 2) {
        if (Math.abs(l[i] - l[i + 2]) > 18000) continue;       // do not draw across the antimeridian
        for (let j = 0; j < 2; j++) {
          ll2v(l[i + j * 2] / 100, l[i + j * 2 + 1] / 100, radius, v);
          pos[k] = v.x; pos[k + 1] = v.y; pos[k + 2] = v.z;
          col[k] = c[0]; col[k + 1] = c[1]; col[k + 2] = c[2]; k += 3;
        }
      }
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos.subarray(0, k), 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col.subarray(0, k), 3));
    const obj = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: opacity < 1, opacity, depthWrite: false }));
    obj.renderOrder = 2;
    if (this.layers[name]) this.scene.remove(this.layers[name]);
    this.layers[name] = obj; this.scene.add(obj);
    return obj;
  }

  // ---- forecast raster ----------------------------------------------------
  setHazard(rgba, w, h) {
    if (!this.hazTex) {
      this.hazTex = new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat);
      this.hazTex.colorSpace = THREE.SRGBColorSpace;
      this.hazTex.magFilter = this.hazTex.minFilter = THREE.LinearFilter;
      this.hazTex.wrapS = THREE.RepeatWrapping;
      this.hazard.material.map = this.hazTex; this.hazard.material.needsUpdate = true;
    } else this.hazTex.image.data.set(rgba);
    this.hazTex.needsUpdate = true;
  }
  setHazardOpacity(o) { this.hazard.material.opacity = o; }

  // ---- earthquakes --------------------------------------------------------
  setQuakes(cat) {
    const n = cat.n, pos = new Float32Array(n * 3), v = new THREE.Vector3();
    for (let i = 0; i < n; i++) { ll2v(cat.lon[i], cat.lat[i], 1.004, v); pos[i * 3] = v.x; pos[i * 3 + 1] = v.y; pos[i * 3 + 2] = v.z; }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("aMag", new THREE.BufferAttribute(cat.mag, 1));
    geo.setAttribute("aYear", new THREE.BufferAttribute(cat.year, 1));
    geo.setAttribute("aDep", new THREE.BufferAttribute(cat.dep, 1));
    geo.setAttribute("aMain", new THREE.BufferAttribute(cat.main, 1));
    geo.setAttribute("aCol", new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1.1);
    this.quakeU = { uMinMag: { value: 5.5 }, uY0: { value: 1900 }, uY1: { value: 2100 }, uMaxDep: { value: 800 }, uMainOnly: { value: 0 }, uScale: { value: 1 }, uFlash: { value: 0 } };
    const pts = new THREE.Points(geo, new THREE.ShaderMaterial({ uniforms: this.quakeU, vertexShader: QUAKE_VS, fragmentShader: QUAKE_FS, transparent: true, depthWrite: false }));
    pts.renderOrder = 3; pts.visible = false;
    this.layers.quakes = pts; this.scene.add(pts);
  }
  setQuakeColors(rgb) { const a = this.layers.quakes.geometry.attributes.aCol; a.array.set(rgb); a.needsUpdate = true; }
  setQuakeFilter(f) { for (const k in f) this.quakeU[k].value = f[k]; }

  // ---- markers, rings, labels --------------------------------------------
  _initMarkers() {
    this.markU = { uTime: { value: 0 }, uPR: { value: this.pr } };
    this.markers = new THREE.Points(new THREE.BufferGeometry(), new THREE.ShaderMaterial({ uniforms: this.markU, vertexShader: MARK_VS, fragmentShader: MARK_FS, transparent: true, depthWrite: false }));
    this.markers.renderOrder = 6; this.markers.frustumCulled = false;
    this.scene.add(this.markers);
    this.markSets = {};
  }
  /** Named marker set: [{lon, lat, size, color:[r,g,b], pulse}] */
  setMarkers(name, list) {
    this.markSets[name] = list;
    const all = Object.values(this.markSets).flat(), n = all.length;
    const pos = new Float32Array(n * 3), col = new Float32Array(n * 3), size = new Float32Array(n), pulse = new Float32Array(n), v = new THREE.Vector3();
    all.forEach((m, i) => {
      ll2v(m.lon, m.lat, 1.006, v); pos.set([v.x, v.y, v.z], i * 3); col.set(m.color, i * 3); size[i] = m.size; pulse[i] = m.pulse ? 1 : 0;
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("aCol", new THREE.BufferAttribute(col, 3));
    g.setAttribute("aSize", new THREE.BufferAttribute(size, 1));
    g.setAttribute("aPulse", new THREE.BufferAttribute(pulse, 1));
    this.markers.geometry.dispose(); this.markers.geometry = g;
  }
  /** Circles on the surface: [{lon, lat, km, color}] */
  setRings(list) {
    for (const c of [...this.ringGroup.children]) { c.geometry.dispose(); this.ringGroup.remove(c); }
    const v = new THREE.Vector3();
    for (const r of list) {
      const pts = [];
      for (let a = 0; a <= 360; a += 3) { const [lo, la] = destination(r.lon, r.lat, a, r.km); pts.push(ll2v(lo, la, 1.005, v).clone()); }
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: r.color, depthWrite: false }));
      line.renderOrder = 5; this.ringGroup.add(line);
    }
  }
  /** cities sorted by population, largest first */
  setLabels(cities) { this.labels = cities; this._labelsDirty = true; }

  // ---- camera -------------------------------------------------------------
  flyTo(lon, lat, dist) { this.target = { lon, lat, dist: dist ?? Math.min(this.view.dist, 2.1) }; this.vel.lon = this.vel.lat = 0; }
  setOffset(dx, dy = 0) { this.offsetX = dx; this.offsetY = dy; this._resize(); }

  _resize() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    this.w = w; this.h = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.setViewOffset(w, h, -this.offsetX, -(this.offsetY || 0), w, h);
    this.camera.updateProjectionMatrix();
    this._labelsDirty = true;
  }

  _applyView() {
    const v = this.view;
    v.lat = Math.max(-89, Math.min(89, v.lat));
    v.dist = Math.max(1.06, Math.min(7.5, v.dist));
    ll2v(v.lon, v.lat, v.dist, this.camera.position);
    this.camera.up.set(0, 1, 0);
    this.camera.lookAt(0, 0, 0);
    this.camera.updateMatrixWorld();
    this._labelsDirty = true;
  }

  _frame(t) {
    const dt = Math.min(0.05, (t - this.clock) / 1000); this.clock = t;
    const v = this.view;
    if (this.target) {
      const k = 1 - Math.exp(-dt * 5);
      let dl = ((this.target.lon - v.lon + 540) % 360) - 180;
      v.lon += dl * k; v.lat += (this.target.lat - v.lat) * k; v.dist += (this.target.dist - v.dist) * k;
      if (Math.abs(dl) < 0.02 && Math.abs(this.target.lat - v.lat) < 0.02 && Math.abs(this.target.dist - v.dist) < 0.002) this.target = null;
    } else if (!this.drag && (Math.abs(this.vel.lon) > 0.01 || Math.abs(this.vel.lat) > 0.01)) {
      v.lon += this.vel.lon * dt; v.lat += this.vel.lat * dt;
      const f = Math.exp(-dt * 3.2); this.vel.lon *= f; this.vel.lat *= f;
    }
    this._applyView();
    if (this.quakeU) this.quakeU.uScale.value = this.pr * Math.pow(2.3 / (v.dist - 0.55), 0.75);
    this.markU.uTime.value = t / 1000;
    this.renderer.render(this.scene, this.camera);
    if (this._labelsDirty) { this._drawLabels(); this._labelsDirty = false; }
  }

  project(lon, lat) {
    const p = ll2v(lon, lat, 1), cam = this.camera.position;
    const facing = p.dot(cam) / cam.length();            // cos of angle between point and camera direction
    if (facing < 1 / cam.length() + 0.02) return null;    // behind the horizon
    p.project(this.camera);
    return [(p.x + 1) / 2 * this.w, (1 - p.y) / 2 * this.h];
  }

  _drawLabels() {
    const box = this.labelBox, max = 34;
    if (!this.showLabels || !this.labels.length) { for (const e of this.labelEls) e.hidden = true; return; }
    const d = this.view.dist, minPop = d > 3 ? 8e6 : d > 2.2 ? 4e6 : d > 1.6 ? 1.5e6 : d > 1.3 ? 5e5 : d > 1.15 ? 1.5e5 : 4e4;
    const placed = []; let k = 0;
    for (const c of this.labels) {
      if (c.pop < minPop || k >= max) break;
      const p = this.project(c.lon, c.lat);
      if (!p || p[0] < 0 || p[1] < 60 || p[0] > this.w || p[1] > this.h) continue;
      if (placed.some((q) => Math.abs(q[0] - p[0]) < 90 && Math.abs(q[1] - p[1]) < 16)) continue;
      placed.push(p);
      let el = this.labelEls[k];
      if (!el) { el = document.createElement("span"); box.appendChild(el); this.labelEls[k] = el; }
      if (el._name !== c.name) { el.textContent = c.name; el._name = c.name; }
      el.style.left = p[0] + "px"; el.style.top = p[1] + "px"; el.hidden = false; k++;
    }
    for (; k < this.labelEls.length; k++) this.labelEls[k].hidden = true;
  }

  /** Screen position -> [lon, lat] on the globe, or null. */
  pick(x, y) {
    const ndc = new THREE.Vector3(x / this.w * 2 - 1, 1 - y / this.h * 2, 0.5).unproject(this.camera);
    const o = this.camera.position, dir = ndc.sub(o).normalize();
    const b = o.dot(dir), c = o.lengthSq() - 1, disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    return v2ll(o.clone().addScaledVector(dir, t));
  }

  _bind() {
    const c = this.canvas, pts = new Map();
    let moved = 0, last = null, pinch = 0;
    const degPerPx = () => 2 * Math.tan(this.camera.fov * D2R / 2) * (this.view.dist - 1) / this.h / D2R;
    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId); pts.set(e.pointerId, e); moved = 0; last = e; this.drag = true; this.target = null;
      this.vel.lon = this.vel.lat = 0; c.classList.add("dragging");
      if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); }
    });
    c.addEventListener("pointermove", (e) => {
      const r = c.getBoundingClientRect();
      if (!pts.has(e.pointerId)) { if (this.handlers.hover) this.handlers.hover(this.pick(e.clientX - r.left, e.clientY - r.top), e); return; }
      pts.set(e.pointerId, e);
      if (pts.size === 2) {
        const [a, b] = [...pts.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
        if (pinch) this.view.dist = 1 + (this.view.dist - 1) * pinch / d;
        pinch = d; moved = 99; return;
      }
      const dx = e.clientX - last.clientX, dy = e.clientY - last.clientY, k = degPerPx();
      moved += Math.abs(dx) + Math.abs(dy);
      const sc = 1 / Math.max(0.25, Math.cos(this.view.lat * D2R));
      this.view.lon -= dx * k * sc; this.view.lat += dy * k;
      const dt = Math.max(1, e.timeStamp - last.timeStamp) / 1000;
      this.vel.lon = -dx * k * sc / dt * 0.5; this.vel.lat = dy * k / dt * 0.5;
      last = e;
    });
    const up = (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId); pinch = 0;
      if (pts.size) { last = [...pts.values()][0]; return; }
      this.drag = false; c.classList.remove("dragging");
      if (e.timeStamp - last.timeStamp > 80) this.vel.lon = this.vel.lat = 0;
      if (moved < 6 && e.type === "pointerup" && this.handlers.click) {
        const r = c.getBoundingClientRect(), ll = this.pick(e.clientX - r.left, e.clientY - r.top);
        if (ll) this.handlers.click(ll, e);
      }
    };
    c.addEventListener("pointerup", up); c.addEventListener("pointercancel", up);
    c.addEventListener("pointerleave", () => this.handlers.hover && this.handlers.hover(null));
    c.addEventListener("wheel", (e) => {
      e.preventDefault(); this.target = null;
      this.view.dist = 1 + (this.view.dist - 1) * Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0012));
    }, { passive: false });
    c.tabIndex = 0;
    c.addEventListener("keydown", (e) => {
      const s = degPerPx() * 60;
      if (e.key === "ArrowLeft") this.view.lon -= s; else if (e.key === "ArrowRight") this.view.lon += s;
      else if (e.key === "ArrowUp") this.view.lat += s; else if (e.key === "ArrowDown") this.view.lat -= s;
      else if (e.key === "+" || e.key === "=") this.view.dist = 1 + (this.view.dist - 1) * 0.8;
      else if (e.key === "-") this.view.dist = 1 + (this.view.dist - 1) * 1.25;
      else return;
      e.preventDefault(); this.target = null;
    });
  }
}
