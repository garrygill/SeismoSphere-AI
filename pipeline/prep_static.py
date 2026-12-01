"""Convert basemap, fault, plate-boundary and city sources into compact web assets."""
import json, os, re
import numpy as np
from common import RAW, WEB, pack_lines, simplify, dump

os.makedirs(WEB, exist_ok=True)
ATLAS = os.path.join(RAW, "npm", "x_world-atlas-2.0.2", "package")


def topo_arcs(t):
    s, tr = t["transform"]["scale"], t["transform"]["translate"]
    out = []
    for a in t["arcs"]:
        p = np.cumsum(np.array(a, float), 0)
        out.append(p * s + tr)
    return out


def ring(arcs, idx):
    pts = []
    for i in idx:
        a = arcs[i] if i >= 0 else arcs[~i][::-1]
        pts.extend(a if not pts else a[1:])
    return np.array(pts)


# ---- basemap -------------------------------------------------------------
land = json.load(open(os.path.join(ATLAS, "land-50m.json")))
arcs = topo_arcs(land)
rings = []
for g in land["objects"]["land"]["geometries"]:
    polys = g["arcs"] if g["type"] == "MultiPolygon" else [g["arcs"]]
    for poly in polys:
        for r in poly:
            rings.append(ring(arcs, r))
print("land rings", pack_lines(rings, os.path.join(WEB, "land.bin")))

ctry = json.load(open(os.path.join(ATLAS, "countries-50m.json")))
lines = [a for a in topo_arcs(ctry)]
print("border/coast arcs", pack_lines(lines, os.path.join(WEB, "borders.bin")))

# ---- GEM active faults ---------------------------------------------------
from prep_static_classes import fclass, first_num, NAMES

g = json.load(open(os.path.join(RAW, "gem_faults.geojson")))
flines, fmeta = [], []
for f in g["features"]:
    geom = f["geometry"]
    if not geom:
        continue
    parts = [geom["coordinates"]] if geom["type"] == "LineString" else geom["coordinates"]
    p = f["properties"]
    for part in parts:
        l = simplify(np.array(part, float)[:, :2], 0.004)
        if len(l) < 2:
            continue
        flines.append(l)
        sr = first_num(p.get("net_slip_rate"))
        fmeta.append([p.get("name") or "", fclass(p.get("slip_type")), p.get("slip_type") or "",
                      None if sr is None else round(sr, 2), p.get("catalog_name") or ""])
print("faults", pack_lines(flines, os.path.join(WEB, "faults.bin")))
dump({"classes": NAMES, "faults": fmeta}, os.path.join(WEB, "faults_meta.json"))

# ---- PB2002 plate boundaries --------------------------------------------
pb = json.load(open(os.path.join(RAW, "pb2002_steps.json")))
PBC = ["SUB", "OSR", "OTF", "OCB", "CRB", "CTF", "CCB"]
plines, pcls = [], []
cur, curc = None, None
for f in pb["features"]:
    c = f["geometry"]["coordinates"]; k = PBC.index(f["properties"]["STEPCLASS"])
    a, b = c[0], c[-1]
    if cur is not None and curc == k and np.allclose(cur[-1], a, atol=1e-3) and abs(a[0] - b[0]) < 180:
        cur.append(b)
    else:
        if cur is not None:
            plines.append(cur); pcls.append(curc)
        cur, curc = ([a, b] if abs(a[0] - b[0]) < 180 else [a, a]), k
if cur:
    plines.append(cur); pcls.append(curc)
keep = [i for i, l in enumerate(plines) if len(l) >= 2]
print("plate boundary lines", pack_lines([plines[i] for i in keep], os.path.join(WEB, "plates.bin")))
dump({"classes": {"SUB": "Subduction zone", "OSR": "Oceanic spreading ridge", "OTF": "Oceanic transform fault",
                  "OCB": "Oceanic convergent boundary", "CRB": "Continental rift", "CTF": "Continental transform fault",
                  "CCB": "Continental convergent boundary"},
      "order": PBC, "cls": [pcls[i] for i in keep]}, os.path.join(WEB, "plates_meta.json"))

# ---- cities --------------------------------------------------------------
c = json.load(open(os.path.join(RAW, "npm", "cities.json")))
c.sort(key=lambda r: -r[4])
dump({"name": [r[0] for r in c], "cc": [r[1] for r in c],
      "lon": [round(r[2], 3) for r in c], "lat": [round(r[3], 3) for r in c],
      "pop": [r[4] for r in c]}, os.path.join(WEB, "cities.json"))
print("cities", len(c))

# ---- population grid (all GeoNames places >= 1,000 people) -----------------
D = 0.5
NLON, NLAT = int(360 / D), int(180 / D)
allc = np.array(json.load(open(os.path.join(RAW, "npm", "cities_all.json"))), float)
ix = np.clip(((allc[:, 0] + 180) / D).astype(int), 0, NLON - 1)
iy = np.clip(((allc[:, 1] + 90) / D).astype(int), 0, NLAT - 1)
pop = np.bincount(iy * NLON + ix, allc[:, 2], NLON * NLAT)
# log-quantised to 16 bits: value = 10 ** (q / 65535 * 8) - 1
q = np.round(np.log10(pop + 1) / 8 * 65535).astype("<u2")
open(os.path.join(WEB, "population.bin"), "wb").write(q.tobytes())
print("population grid: %.2f billion people in %d places" % (pop.sum() / 1e9, len(allc)))

# ---- volcanoes (Smithsonian Global Volcanism Program list, via plotly/datasets) ---
import csv
ERA = {"D1": "1964 or later", "D2": "1900–1963", "D3": "1800–1899", "D4": "1700–1799", "D5": "1500–1699",
       "D6": "AD 1–1499", "D7": "before AD 1 (Holocene)", "U": "undated, probably Holocene", "Q": "Quaternary"}
vp = os.path.join(RAW, "volc", "volcano_db.csv")
if os.path.exists(vp):
    rows = [r for r in csv.DictReader(open(vp, encoding="latin-1")) if r["Latitude"] and r["Longitude"]]
    recent = {"D1": 3, "D2": 2, "D3": 2, "D4": 1, "D5": 1}
    dump({"name": [r["Volcano Name"] for r in rows], "country": [r["Country"] for r in rows],
          "lon": [round(float(r["Longitude"]), 3) for r in rows], "lat": [round(float(r["Latitude"]), 3) for r in rows],
          "elev": [int(float(r["Elev"])) if r["Elev"] else None for r in rows], "type": [r["Type"] for r in rows],
          "last": [ERA.get(r["Last Known"].strip(), "unknown") for r in rows],
          "rank": [recent.get(r["Last Known"].strip(), 0) for r in rows]}, os.path.join(WEB, "volcanoes.json"))
    print("volcanoes", len(rows))
