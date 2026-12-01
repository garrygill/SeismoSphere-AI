"""Train, validate and export the spatial earthquake-rate forecast (version 2).

Target  : number of shallow (<=70 km), declustered M>=5 earthquakes per 0.5 deg cell
          in the 10 years after a cutoff date t0.
Features: computed only from data before t0:
            - smoothed seismicity at several fixed bandwidths (M>=5 and M>=4.5) and with
              an adaptive (nearest-neighbour) bandwidth
            - activity in the last 5, 10 and 20 years
            - large-event history since 1900, largest known magnitude, deep-event rate,
              typical depth, magnitude mix
          plus time-independent structure:
            - distance to mapped active faults by slip type, fault length and slip-rate density
            - distance to plate boundaries by class, and boundary velocity density by class
Model   : Poisson gradient-boosted trees, several seeds averaged. A log-space blend with an
          adaptive-kernel seismicity map and spatial smoothing are offered to the selection step
          and used only if they help on the validation decade.
Select  : every choice (trees, iterations, blend weight, smoothing, floor) is made by training
          on targets that end by 2006 and scoring 2006-2016.
Test    : pseudo-prospective and used once. Train on targets ending <= 2016, score 2016-2026
          against a tuned smoothed-seismicity reference.
"""
import csv, glob, json, os, struct, sys, time
import numpy as np
from scipy import sparse
from scipy.spatial import cKDTree
from sklearn.ensemble import HistGradientBoostingRegressor
from common import RAW, WORK, WEB, R_EARTH, xyz, chord, arc_km, dump
from prep_static_classes import fclass, first_num

os.makedirs(WORK, exist_ok=True)
T0 = time.time()
def log(*a): print("[%5.0fs]" % (time.time() - T0), *a, flush=True)

YEAR = 31556952.0
T_START = 1973.0
MC = 5.0            # target magnitude threshold
ZMAX = 70.0         # shallow events only
HORIZON = 10.0
TRAIN_T0 = [float(y) for y in range(1984, 2007, 2)]     # targets end by 2016
SELECT_T0 = [t for t in TRAIN_T0 if t + HORIZON <= 2006]  # targets end by 2006
VAL_T0 = 2006.0
TEST_T0 = 2016.0
D = 0.5
NLON, NLAT = int(360 / D), int(180 / D)
SEEDS = [0, 1, 2]
# which optional input groups to use: "full" (default), "base" (neither), "slab" (slab geometry only), "ts" (time-since only)
FEATSET = os.environ.get("FEATSET", "full")
USE_TS = FEATSET in ("full", "ts")

# ---------------------------------------------------------------- catalog
def load_catalog():
    rows, seen = [], set()
    for p in sorted(glob.glob(os.path.join(RAW, "catalog", "*.csv"))):
        with open(p, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if r["id"] in seen or not r["mag"] or not r["latitude"]:
                    continue
                seen.add(r["id"])
                t = (np.datetime64(r["time"].rstrip("Z")) - np.datetime64("1970-01-01T00:00:00")) / np.timedelta64(1, "s")
                dep = float(r["depth"]) if r["depth"] else 10.0
                rows.append((float(t), float(r["longitude"]), float(r["latitude"]), dep, float(r["mag"]), r["place"]))
    rows.sort(key=lambda r: r[0])
    t = np.array([r[0] for r in rows]); yr = 1970 + t / YEAR
    return dict(t=t, yr=yr, lon=np.array([r[1] for r in rows]), lat=np.array([r[2] for r in rows]),
                dep=np.array([r[3] for r in rows]), mag=np.round(np.array([r[4] for r in rows]), 1),
                place=[r[5] for r in rows])


def gardner_knopoff(t_days, X, mag):
    """Window declustering (Gardner & Knopoff 1974 windows). Returns mainshock mask."""
    n = len(mag); dep = np.zeros(n, bool)
    tree = cKDTree(X)
    order = np.lexsort((t_days, -mag))
    L = 10 ** (0.1238 * mag + 0.983)
    T = np.where(mag >= 6.5, 10 ** (0.032 * mag + 2.7389), 10 ** (0.5409 * mag - 0.547))
    for i in order:
        if dep[i]:
            continue
        nb = np.array(tree.query_ball_point(X[i], chord(L[i])))
        if len(nb) < 2:
            continue
        dt = t_days[nb] - t_days[i]
        m = (np.abs(dt) <= T[i]) & ((mag[nb] < mag[i]) | ((mag[nb] == mag[i]) & (dt > 0))) & (nb != i)
        dep[nb[m]] = True
    return ~dep


# ---------------------------------------------------------------- grid
lon_c = -180 + D * (np.arange(NLON) + 0.5)
lat_c = -90 + D * (np.arange(NLAT) + 0.5)
LON, LAT = np.meshgrid(lon_c, lat_c)                 # index = iy * NLON + ix, iy from south
CX = xyz(LON.ravel(), LAT.ravel())
AREA = (R_EARTH ** 2 * np.radians(D) * (np.sin(np.radians(LAT + D / 2)) - np.sin(np.radians(LAT - D / 2)))).ravel()
A_EQ = AREA.max()
NC = len(AREA)
W = AREA / A_EQ
cell_tree = cKDTree(CX)


def cell_index(lon, lat):
    ix = np.clip(((np.asarray(lon) + 180) / D).astype(int), 0, NLON - 1)
    iy = np.clip(((np.asarray(lat) + 90) / D).astype(int), 0, NLAT - 1)
    return iy * NLON + ix


def pair_chunks(X, radius_km, chunk=3000):
    """Yield (event index, cell index, distance km) for all pairs closer than radius."""
    r = float(chord(radius_km))
    for s in range(0, len(X), chunk):
        sub = cKDTree(X[s:s + chunk])
        m = sub.sparse_distance_matrix(cell_tree, r, output_type="ndarray")
        yield m["i"] + s, m["j"], arc_km(m["v"])


def kernel_raw(X, sigmas, seg=None, nseg=1, w=None):
    """Sum of weighted Gaussian kernels (per km^2) at each cell centre, per time segment (not cumulative)."""
    out = np.zeros((len(sigmas), nseg * NC))
    if len(X) == 0:
        return out.reshape(len(sigmas), nseg, NC)
    seg = np.zeros(len(X), np.int64) if seg is None else seg.astype(np.int64)
    w = np.ones(len(X)) if w is None else w
    for ei, ci, d in pair_chunks(X, 3 * max(sigmas)):
        key = seg[ei] * NC + ci
        for k, s in enumerate(sigmas):
            m = d <= 3 * s
            out[k] += np.bincount(key[m], w[ei[m]] * np.exp(-0.5 * (d[m] / s) ** 2) / (2 * np.pi * s * s), nseg * NC)
    return out.reshape(len(sigmas), nseg, NC)


def kernel_cum(X, sigmas, seg, nseg, w=None):
    return kernel_raw(X, sigmas, seg, nseg, w).cumsum(1).astype(np.float32)


def line_points(lines, step_km=4.0):
    """Densify polylines; returns unit vectors and the length (km) each point stands for."""
    pts, wts = [], []
    for l in lines:
        l = np.asarray(l, float)[:, :2]
        P = xyz(l[:, 0], l[:, 1])
        for a, b in zip(P[:-1], P[1:]):
            L = float(arc_km(np.linalg.norm(b - a)))
            n = max(1, int(np.ceil(L / step_km)))
            f = (np.arange(n) + 0.5)[:, None] / n
            q = a * (1 - f) + b * f
            pts.append(q / np.linalg.norm(q, axis=1, keepdims=True)); wts.append(np.full(n, L / n))
    if not pts:
        return np.zeros((0, 3)), np.zeros(0)
    return np.concatenate(pts), np.concatenate(wts)


def dist_to_points(P):
    if len(P) == 0:
        return np.full(NC, 2000.0)
    d, _ = cKDTree(P).query(CX, distance_upper_bound=float(chord(2000)))
    return np.minimum(arc_km(np.minimum(d, 2.0)), 2000.0)


def smoother(sigma):
    """Sparse operator that spreads each cell's rate over its neighbours (conserves the total)."""
    r = float(chord(3 * sigma))
    m = cell_tree.sparse_distance_matrix(cell_tree, r, output_type="ndarray")
    k = np.exp(-0.5 * (arc_km(m["v"]) / sigma) ** 2) * AREA[m["j"]]
    S = sparse.csr_matrix((k, (m["i"], m["j"])), shape=(NC, NC))
    return sparse.diags(1.0 / np.asarray(S.sum(1)).ravel()) @ S      # row i: where source cell i sends its rate


def main():
    cat = load_catalog()
    n = len(cat["t"])
    log("catalog", n, "events", round(cat["yr"].min(), 2), "-", round(cat["yr"].max(), 2))
    X = xyz(cat["lon"], cat["lat"])
    END = float(cat["yr"].max())
    modern = cat["yr"] >= T_START
    main_mask = np.ones(n, bool)
    main_mask[modern] = gardner_knopoff(cat["t"][modern] / 86400, X[modern], cat["mag"][modern])
    shallow = cat["dep"] <= ZMAX
    log("declustered: %d of %d modern events are mainshocks" % (main_mask[modern].sum(), modern.sum()))

    # yearly time segments: cum[k] holds everything before EDGES[k]
    EDGES = [float(y) for y in range(1974, int(END) + 1)] + [END + 1e-6]
    NSEG = len(EDGES)
    seg_all = np.minimum(np.searchsorted(EDGES, cat["yr"], side="right"), NSEG - 1)
    def cidx(t0):
        return NSEG - 1 if abs(t0 - EDGES[-1]) < 1e-3 else int(round(t0)) - 1974

    # ---- structure: faults and plate boundaries ------------------------
    g = json.load(open(os.path.join(RAW, "gem_faults.geojson")))
    by = {k: [] for k in range(6)}
    slip_lines, slip_rates = [], []
    for f in g["features"]:
        if not f["geometry"]:
            continue
        c = f["geometry"]["coordinates"]
        by[fclass(f["properties"].get("slip_type"))].append(c)
        sr = first_num(f["properties"].get("net_slip_rate"))
        if sr is not None and sr > 0:
            slip_lines.append(c); slip_rates.append(min(sr, 150.0))
    S_cols, S_names = [], []
    for k, nm in enumerate(["normal", "reverse", "strikeslip", "subduction", "ridge"]):
        P, _ = line_points(by[k]); S_cols.append(np.log10(dist_to_points(P) + 5)); S_names.append("dist_fault_" + nm)
    Pall, Lall = line_points([c for k in by for c in by[k]])
    d_any = dist_to_points(Pall)
    S_cols.append(np.log10(d_any + 5)); S_names.append("dist_fault_any")
    S_cols.append(np.log10(kernel_raw(Pall, [60.0], w=Lall)[0, 0] + 1e-7)); S_names.append("fault_length_density")
    Ps, Ls = [], []
    for c, sr in zip(slip_lines, slip_rates):
        P, L = line_points([c]); Ps.append(P); Ls.append(L * sr)
    S_cols.append(np.log10(kernel_raw(np.concatenate(Ps), [60.0], w=np.concatenate(Ls))[0, 0] + 1e-7)); S_names.append("fault_slip_density")

    pb = json.load(open(os.path.join(RAW, "pb2002_steps.json")))
    CLS = ["SUB", "OSR", "OTF", "OCB", "CRB", "CTF", "CCB"]
    pbd, vel_all = {}, np.zeros(NC)
    for cls in CLS:
        st = [f for f in pb["features"] if f["properties"]["STEPCLASS"] == cls]
        lines = [[f["geometry"]["coordinates"][0], f["geometry"]["coordinates"][-1]] for f in st]
        ok = [abs(l[0][0] - l[1][0]) < 180 for l in lines]
        lines = [l for l, o in zip(lines, ok) if o]
        P, _ = line_points(lines, 8.0)
        pbd[cls] = dist_to_points(P)
        mid = np.array([[(l[0][0] + l[1][0]) / 2, (l[0][1] + l[1][1]) / 2] for l in lines])
        wv = np.array([f["properties"]["VELOCITYLE"] * f["properties"]["STEPLENGTH"] for f, o in zip(st, ok) if o], float)
        kv = kernel_raw(xyz(mid[:, 0], mid[:, 1]), [75.0], w=wv)[0, 0]
        vel_all += kv
        S_cols.append(np.log10(kv + 1e-6)); S_names.append("plate_velocity_" + cls.lower())
    S_cols.append(np.log10(vel_all + 1e-6)); S_names.append("plate_velocity_all")
    for gname, cl in {"sub": ["SUB"], "oceanic": ["OSR", "OTF"], "convergent": ["CCB", "OCB"], "ctf": ["CTF"], "rift": ["CRB"]}.items():
        S_cols.append(np.log10(np.min([pbd[c] for c in cl], 0) + 5)); S_names.append("dist_plate_" + gname)
    # Subducting-slab geometry (USGS Slab1.0). The megathrust is typically locked where the plate interface
    # lies at roughly 10-50 km depth, so the share of a cell in that depth range is a proxy for the locked zone
    # that geodetic studies map directly (e.g. Periollat & Funning 2026 for Kamchatka).
    from scipy.io import netcdf_file
    dsum = np.zeros(NC); psum = np.zeros(NC); cnt = np.zeros(NC); lock = np.zeros(NC)
    for p in sorted(glob.glob(os.path.join(RAW, "slab", "*_slab1.0_clip.grd"))):
        fz = netcdf_file(p, "r", mmap=False); fd = netcdf_file(p.replace("_clip", "_dipclip"), "r", mmap=False)
        gx, gy = np.meshgrid(((fz.variables["x"][:] + 180) % 360) - 180, fz.variables["y"][:])
        z = -np.asarray(fz.variables["z"][:], float); dip = np.abs(np.asarray(fd.variables["z"][:], float))
        ok = np.isfinite(z) & np.isfinite(dip)
        ci = cell_index(gx[ok], gy[ok])
        dsum += np.bincount(ci, z[ok], NC); psum += np.bincount(ci, dip[ok], NC); cnt += np.bincount(ci, minlength=NC)
        lock += np.bincount(ci, ((z[ok] >= 10) & (z[ok] <= 50)).astype(float), NC)
    nodes_per_cell = (D / 0.02) ** 2
    with np.errstate(all="ignore"):
        slab_depth = np.where(cnt > 0, dsum / cnt, np.nan); slab_dip = np.where(cnt > 0, psum / cnt, np.nan)
    lock_frac = np.minimum(lock / nodes_per_cell, 1.0)
    has = lock_frac > 0
    lock_den = kernel_raw(CX[has], [60.0], w=(lock_frac * AREA)[has])[0, 0]
    S_cols += [slab_depth, slab_dip, lock_frac, np.log10(lock_den + 1e-6)]
    S_names += ["slab_depth", "slab_dip", "slab_locked_frac", "slab_locked_density"]
    log("slab geometry: %d cells over a slab, %d with a 10-50 km interface" % ((cnt > 0).sum(), has.sum()))
    if FEATSET in ("base", "ts"):
        S_cols, S_names = S_cols[:-4], S_names[:-4]
    STRUCT = np.column_stack(S_cols).astype(np.float32)
    log("structural features:", len(S_names))

    # corner magnitude grid (approx. Bird & Kagan 2004, conservative for oceanic classes)
    CORNER = {"SUB": 9.58, "CCB": 8.46, "CTF": 8.01, "OCB": 8.04, "CRB": 7.64, "OTF": 7.5, "OSR": 7.0}
    order = ["SUB", "CCB", "OCB", "CTF", "CRB", "OTF", "OSR"]
    dmat = np.array([pbd[c] for c in order])
    mcorner = np.where(dmat.min(0) <= 250, np.array([CORNER[c] for c in order])[dmat.argmin(0)], 8.0)
    mcorner = np.where(dmat[0] <= 300, 9.58, mcorner)

    # ---- seismicity kernels (yearly cumulative) ------------------------
    SIG5 = [40.0, 80.0, 160.0, 320.0]
    s5 = modern & shallow & main_mask & (cat["mag"] >= MC)
    K5 = kernel_cum(X[s5], SIG5, seg_all[s5], NSEG)
    log("M>=5 kernels (%d events)" % s5.sum())
    SIG45 = [40.0, 80.0, 160.0]
    s45 = modern & shallow & main_mask
    K45 = kernel_cum(X[s45], SIG45, seg_all[s45], NSEG)
    log("M>=4.5 kernels (%d events)" % s45.sum())

    # adaptive bandwidth: distance to the 6th nearest earlier event, 30-300 km
    idx45 = np.where(s45)[0]
    Xa = X[idx45]
    dd, ii = cKDTree(Xa).query(Xa, k=60)
    sig = np.full(len(Xa), 300.0)
    for r in range(len(Xa)):
        earlier = dd[r][ii[r] < r]
        if len(earlier) >= 6:
            sig[r] = arc_km(earlier[5])
    BINS = np.array([30.0, 45.0, 65.0, 95.0, 140.0, 200.0, 300.0])
    sq = BINS[np.abs(np.log(np.clip(sig, 30, 300))[:, None] - np.log(BINS)[None, :]).argmin(1)]
    KA = np.zeros((NSEG, NC), np.float32)
    for b in BINS:
        m = sq == b
        KA += kernel_cum(Xa[m], [b], seg_all[idx45][m], NSEG)[0]
    log("adaptive kernel done; median bandwidth %.0f km" % np.median(sig))

    sall = modern & shallow & (cat["mag"] >= MC)
    KALL = kernel_cum(X[sall], [80.0], seg_all[sall], NSEG)[0]
    s6 = modern & shallow & (cat["mag"] >= 6.0)
    K6 = kernel_cum(X[s6], [100.0], seg_all[s6], NSEG)[0]
    sdeep = modern & ~shallow
    KDEEP = kernel_cum(X[sdeep], [80.0], seg_all[sdeep], NSEG)[0]
    sany = modern
    KANY = kernel_cum(X[sany], [80.0], seg_all[sany], NSEG)[0]
    KDEP = kernel_cum(X[sany], [80.0], seg_all[sany], NSEG, w=np.minimum(cat["dep"][sany], 700.0))[0]
    KM0 = kernel_cum(X[sall], [160.0], seg_all[sall], NSEG)[0]
    KM1 = kernel_cum(X[sall], [160.0], seg_all[sall], NSEG, w=cat["mag"][sall] - MC + 0.05)[0]
    hist = shallow & (cat["mag"] >= 6.5)
    KH = kernel_cum(X[hist], [100.0], seg_all[hist], NSEG)[0]
    mmax = np.zeros((NSEG, NC), np.float32)
    hmag = cat["mag"][hist].astype(np.float32); hseg = seg_all[hist]
    for ei, ci, d in pair_chunks(X[hist], 150.0):
        np.maximum.at(mmax, (hseg[ei], ci), hmag[ei])
    mmax = np.maximum.accumulate(mmax, 0)
    # Years since the last large shallow earthquake nearby (since 1900). With the convergence rate this is the
    # ingredient of a slip-deficit estimate: how long the interface has been accumulating strain.
    LAST = {}
    for nm, mmin, rad in (("m7_100km", 7.0, 100.0), ("m75_200km", 7.5, 200.0), ("m8_300km", 8.0, 300.0)):
        sel = shallow & (cat["mag"] >= mmin)
        last = np.zeros((NSEG, NC), np.float32); yr_ = cat["yr"][sel].astype(np.float32); sg_ = seg_all[sel]
        for ei, ci, d in pair_chunks(X[sel], rad):
            np.maximum.at(last, (sg_[ei], ci), yr_[ei])
        LAST[nm] = np.maximum.accumulate(last, 0)
    TS_CAP = 80.0
    log("all seismicity features done")

    names_t = (["rate_s%d" % s for s in SIG5] + ["rate_m45_s%d" % s for s in SIG45] +
               ["rate_m45_adaptive", "rate_all_s80", "rate_recent5_m45_s80", "rate_recent10_m45_s80", "rate_recent20_m45_s80",
                "rate_m6_s100", "rate_hist_m65_s100", "mmax_150km", "rate_deep_s80", "mean_depth_s80", "mean_mag_excess_s160"]
               + (["tsince_" + k for k in LAST] if USE_TS else []))
    FEATS = names_t + S_names
    EPS = 1e-12

    def features(t0):
        k = cidx(t0); yrs = t0 - T_START
        L = lambda a: np.log10(a + EPS)
        cols = [L(K5[i, k] / yrs) for i in range(len(SIG5))] + [L(K45[i, k] / yrs) for i in range(len(SIG45))]
        cols += [L(KA[k] / yrs), L(KALL[k] / yrs)]
        for w in (5, 10, 20):                       # activity in the last w years (window clipped at 1973)
            ys = (np.floor(t0) + 1 - w) if k == NSEG - 1 else (t0 - w)
            if ys >= 1974:
                cols.append(L((K45[1, k] - K45[1, int(ys) - 1974]) / (t0 - ys)))
            else:
                cols.append(L(K45[1, k] / yrs))
        cols += [L(K6[k] / yrs), L(KH[k] / (t0 - 1900.0)), mmax[k], L(KDEEP[k] / yrs)]
        with np.errstate(all="ignore"):
            cols.append(np.where(KANY[k] > 1e-9, KDEP[k] / KANY[k], np.nan))
            cols.append(np.where(KM0[k] > 1e-9, KM1[k] / KM0[k], np.nan))
        if USE_TS:
            for nm in LAST:
                cols.append(np.minimum(t0 - np.maximum(LAST[nm][k], 1900.0), TS_CAP))
        return np.column_stack(cols + [STRUCT]).astype(np.float32)

    def target(t0, t1, mmin=MC, declustered=True, shallow_only=True):
        s = (cat["yr"] >= t0) & (cat["yr"] < t1) & (cat["mag"] >= mmin)
        if declustered: s &= main_mask
        if shallow_only: s &= shallow
        return np.bincount(cell_index(cat["lon"][s], cat["lat"][s]), minlength=NC).astype(float)

    tend = EDGES[-1]
    F = {t0: features(t0) for t0 in TRAIN_T0 + [TEST_T0, tend]}
    Y = {t0: target(t0, t0 + HORIZON) for t0 in TRAIN_T0 + [TEST_T0]}
    log("feature matrices built: %d features, %d training folds" % (len(FEATS), len(TRAIN_T0)))

    ALL_T0 = TRAIN_T0 + [2008.0, 2010.0, 2012.0, 2014.0, TEST_T0]
    for t in ALL_T0:
        if t not in F:
            F[t] = features(t); Y[t] = target(t, t + HORIZON)

    def fit_rows(t0s, seed, hp):
        Xtr = np.concatenate([F[t] for t in t0s])
        ytr = np.concatenate([Y[t] / HORIZON / W for t in t0s])
        wtr = np.concatenate([W for _ in t0s])
        dead = (Xtr[:, 3] < -10.5) & (ytr == 0)
        keep = ~dead | (np.random.default_rng(seed).random(len(ytr)) < 0.1)
        wtr = np.where(dead, wtr * 10, wtr)[keep]; Xtr = Xtr[keep]; ytr = ytr[keep]
        p = dict(loss="poisson", max_iter=300, learning_rate=0.05, max_leaf_nodes=15, min_samples_leaf=200,
                 l2_regularization=1.0, random_state=seed)
        p.update(hp)
        m = HistGradientBoostingRegressor(**p)
        m.fit(Xtr, ytr, sample_weight=wtr)
        return m

    def fit_final(seed, hp):
        return fit_rows(ALL_T0, seed, hp)

    def export_engine(final_models, rawf_eq, rawf, pfl):
        """Write the trees and the raw inputs they need, for the in-browser engine."""
        import gzip, pickle
        with open(os.path.join(WORK, "final_models.pkl"), "wb") as fh:
            pickle.dump(final_models, fh)
        k = NSEG - 1
        def window_sum(w):
            ys = np.floor(tend) + 1 - w
            return (K45[1, k] - K45[1, int(ys) - 1974], tend - ys) if ys >= 1974 else (K45[1, k], tend - T_START)
        r5, r10, r20 = window_sum(5), window_sum(10), window_sum(20)
        acc = [("k5_40", K5[0, k]), ("k5_80", K5[1, k]), ("k5_160", K5[2, k]), ("k5_320", K5[3, k]),
               ("k45_40", K45[0, k]), ("k45_80", K45[1, k]), ("k45_160", K45[2, k]), ("ka", KA[k]), ("kall", KALL[k]),
               ("r5", r5[0]), ("r10", r10[0]), ("r20", r20[0]), ("k6", K6[k]), ("kh", KH[k]), ("mmax", mmax[k]),
               ("kdeep", KDEEP[k]), ("kany", KANY[k]), ("kdep10", KDEP[k].astype(float) + 10.0 * KANY[k]), ("km0", KM0[k]), ("km1", KM1[k])]
        arrays, grids = [], []
        for name, a in acc:
            a = np.maximum(np.asarray(a, float), 0.0)        # window differences of float32 sums can dip below zero
            if name in ("r5", "r10", "r20"):
                grids.append(dict(name=name, kind="raw")); arrays.append((name, np.asarray(dict(acc)[name], "<f4"))); continue
            if name == "mmax":
                lo, hi, q = 0.0, 10.0, np.round(a / 10.0 * 65535)
                grids.append(dict(name=name, kind="linear", lo=lo, hi=hi))
            else:
                la = np.log10(a + 1e-13); lo, hi = -13.0, float(max(la.max(), -12.0)) + 1e-6
                q = np.round((la - lo) / (hi - lo) * 65535)
                grids.append(dict(name=name, kind="log", lo=lo, hi=hi, eps=1e-13))
            arrays.append((name, q.astype("<u2")))
        tsince = []
        if USE_TS:                                    # year of the last large earthquake near each cell
            for nm, mmin, rad in (("m7_100km", 7.0, 100.0), ("m75_200km", 7.5, 200.0), ("m8_300km", 8.0, 300.0)):
                grids.append(dict(name="last_" + nm, kind="raw")); arrays.append(("last_" + nm, np.asarray(LAST[nm][k], "<f4")))
                tsince.append(dict(name="last_" + nm, mmin=mmin, radius=rad))
        used = {}
        for m in final_models:
            for it in m._predictors:
                nd = it[0].nodes; nd = nd[nd["is_leaf"] == 0]
                for f_, t_ in zip(nd["feature_idx"], nd["num_threshold"]):
                    used.setdefault(int(f_), set()).add(float(t_))
        for j, name in enumerate(S_names):
            # a cell's code is the number of thresholds below its value, so every tree test comes out exactly as in training
            thr_j = np.array(sorted(used.get(len(names_t) + j, [])), "<f8")
            grids.append(dict(name=name, kind="static"))
            col = STRUCT[:, j].astype(float)
            code = np.where(np.isnan(col), 65535, np.searchsorted(thr_j, np.nan_to_num(col), side="left"))   # 65535 marks "no value"
            arrays.append((name, code.astype("<u2")))
            arrays.append(("thr_" + name, thr_j))
        feat, flags, left, right, thr, val, starts, bases, model_trees = [], [], [], [], [], [], [0], [], []
        for m in final_models:
            bases.append(float(np.ravel(m._baseline_prediction)[0])); model_trees.append(len(m._predictors))
            for it in m._predictors:
                nd = it[0].nodes; off = starts[-1]
                feat.append(nd["feature_idx"].astype("u1")); thr.append(nd["num_threshold"].astype("<f8")); val.append(nd["value"].astype("<f8"))
                flags.append((nd["is_leaf"].astype("u1") | (nd["missing_go_to_left"].astype("u1") << 1)))
                left.append((nd["left"].astype("<u4") + off)); right.append((nd["right"].astype("<u4") + off))
                starts.append(off + len(nd))
        arrays += [("tree_feat", np.concatenate(feat)), ("tree_flags", np.concatenate(flags)), ("tree_left", np.concatenate(left).astype("<u4")),
                   ("tree_right", np.concatenate(right).astype("<u4")), ("tree_thr", np.concatenate(thr)), ("tree_val", np.concatenate(val)),
                   ("tree_start", np.array(starts, "<u4"))]
        rng = np.random.default_rng(1)
        live = np.where(rawf_eq > np.quantile(rawf_eq, 0.6))[0]
        tidx = np.sort(rng.choice(live, 3000, replace=False))
        arrays += [("test_idx", tidx.astype("<u4")), ("test_pred", rawf_eq[tidx].astype("<f8")),
                   ("test_dyn", np.ascontiguousarray(F[tend][tidx, :len(names_t)], "<f4").ravel())]
        blob, table = b"", []
        for name, a in arrays:
            pad = (-len(blob)) % 8; blob += b"\0" * pad
            table.append(dict(name=name, dtype=a.dtype.str.lstrip("<|"), offset=len(blob), length=int(a.size)))
            blob += a.tobytes()
        head = json.dumps(dict(version=2, features=FEATS, n_dynamic=len(names_t), grids=grids, arrays=table, bases=bases, model_trees=model_trees,
                               tend=tend, t_start=T_START, eps=EPS, tsince=tsince, ts_cap=TS_CAP, window_years=[r5[1], r10[1], r20[1]], floor=pfl, total_raw=float(rawf.sum()),
                               sigmas=dict(k5=SIG5, k45=SIG45, adaptive_bins=BINS.tolist()), mc=MC, zmax=ZMAX,
                               nlon=NLON, nlat=NLAT, d=D), separators=(",", ":")).encode()
        head += b" " * ((-len(head) - 4) % 8)
        with gzip.open(os.path.join(WEB, "engine.bin.gz"), "wb", compresslevel=9) as f:
            f.write(struct.pack("<I", len(head))); f.write(head); f.write(blob)
        log("engine exported: %d trees, %d nodes, %.1f MB raw, %.1f MB gzipped" % (len(starts) - 1, starts[-1], (len(blob) + len(head)) / 1e6,
            os.path.getsize(os.path.join(WEB, "engine.bin.gz")) / 1e6))

    if os.environ.get("ENGINE_ONLY"):          # re-export the browser engine without repeating selection and test
        old = json.load(open(os.path.join(WEB, "model.json")))
        hp = old["model"]["hyper"]; pfl = old["model"]["post"]["floor"]
        pk = os.path.join(WORK, "final_models.pkl")
        if os.path.exists(pk):
            import pickle
            final_models = pickle.load(open(pk, "rb"))
        else:
            final_models = [fit_final(s, hp) for s in SEEDS]
        rawf_eq = np.mean([m.predict(F[tend]) for m in final_models], 0)
        export_engine(final_models, rawf_eq, rawf_eq * W, pfl)
        return

    # ---- scoring helpers -------------------------------------------------
    UNI = AREA / AREA.sum()
    def pdf(rate, floor=0.0):
        return rate / rate.sum() * (1 - floor) + floor * UNI
    def ll(p, counts):
        return float((counts * np.log(p))[counts > 0].sum())
    def gain(pa, pb_, counts):
        gi = np.log(pa / pb_)[counts > 0]; w = counts[counts > 0]
        N = w.sum(); mean = (gi * w).sum() / N
        var = (w * (gi - mean) ** 2).sum() / max(N - 1, 1)
        return float(mean), float(1.96 * np.sqrt(var / N)), int(N)

    # ---- reference forecasts ---------------------------------------------
    FLOORS = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2]
    best = None
    for i in range(len(SIG5)):
        for j in range(i, len(SIG5)):
            for w in ([1.0] if i == j else [0.9, 0.75, 0.5, 0.25]):
                for fl in FLOORS:
                    s = sum(ll(pdf((w * K5[i, cidx(t)] + (1 - w) * K5[j, cidx(t)]) * AREA, fl), Y[t]) for t in TRAIN_T0)
                    if best is None or s > best[0]:
                        best = (s, i, j, w, fl)
    _, bi, bj, bw, bfl = best
    log("reference: sigma=%g km (w=%.2f) + %g km, floor=%g" % (SIG5[bi], bw, SIG5[bj], bfl))
    def ref_rate(t0):
        k = cidx(t0)
        return (bw * K5[bi, k] + (1 - bw) * K5[bj, k]).astype(float) * AREA / (t0 - T_START)
    def ref_pdf(t0):
        return pdf(ref_rate(t0), bfl)
    afl = max(FLOORS, key=lambda fl: sum(ll(pdf(KA[cidx(t)].astype(float) * AREA, fl), Y[t]) for t in TRAIN_T0))
    def ada_pdf(t0):
        return pdf(KA[cidx(t0)].astype(float) * AREA, afl)
    log("adaptive-kernel reference floor %g; its gain over the fixed reference on 2006-16: %+.3f"
        % (afl, gain(ada_pdf(VAL_T0), ref_pdf(VAL_T0), Y[VAL_T0])[0]))

    # ---- model ---------------------------------------------------------
    def fit(t0s, seed=0, **kw):
        Xtr = np.concatenate([F[t] for t in t0s])
        ytr = np.concatenate([Y[t] / HORIZON / W for t in t0s])
        wtr = np.concatenate([W for _ in t0s])
        # cells with no earthquake within ~1000 km and an empty target carry almost no information:
        # keep one in ten of them, weighted up, to cut training time
        dead = (Xtr[:, 3] < -10.5) & (ytr == 0)
        keep = ~dead | (np.random.default_rng(seed).random(len(ytr)) < 0.1)
        wtr = np.where(dead, wtr * 10, wtr)[keep]; Xtr = Xtr[keep]; ytr = ytr[keep]
        p = dict(loss="poisson", max_iter=300, learning_rate=0.05, max_leaf_nodes=15, min_samples_leaf=200,
                 l2_regularization=1.0, random_state=seed)
        p.update(kw)
        m = HistGradientBoostingRegressor(**p)
        m.fit(Xtr, ytr, sample_weight=wtr)
        return m

    # 1) trees: choose shape and number of iterations on the clean validation fold
    yv = Y[VAL_T0]; refv = ref_pdf(VAL_T0)
    cands = [dict(max_leaf_nodes=15, learning_rate=0.05, max_features=1.0),
             dict(max_leaf_nodes=15, learning_rate=0.05, max_features=0.5),
             dict(max_leaf_nodes=31, learning_rate=0.04, max_features=0.5, min_samples_leaf=400),
             dict(max_leaf_nodes=63, learning_rate=0.03, max_features=0.5, min_samples_leaf=800),
             dict(max_leaf_nodes=7, learning_rate=0.06, max_features=0.7)]
    if os.environ.get("FAST_HP"):
        cands = cands[2:3]
    bestm = None
    for c in cands:
        m = fit(SELECT_T0, max_iter=700, **c)
        scores = []
        for it, pr in enumerate(m.staged_predict(F[VAL_T0]), 1):
            if it % 25 == 0:
                scores.append((ll(pdf(pr * W, 0.005), yv), it))
        s, it = max(scores)
        log("  trees %s -> best at %d iterations, validation gain vs ref %+.3f" % (c, it, (s - ll(refv, yv)) / yv.sum()))
        if bestm is None or s > bestm[0]:
            bestm = (s, dict(c, max_iter=it))
    hp = bestm[1]
    log("chosen trees:", hp)

    def ensemble(t0s, Fm):
        return np.mean([fit(t0s, seed=s, **hp).predict(Fm) for s in SEEDS], 0) * W

    # 2) post-processing: log-space blend with the adaptive kernel map, smoothing, floor
    pv = ensemble(SELECT_T0, F[VAL_T0])
    log("validation, seed-averaged trees alone: %+.3f" % gain(pdf(pv, 0.005), refv, yv)[0])
    SM = {0.0: None, 30.0: smoother(30.0), 50.0: smoother(50.0)}
    def post(pred, base, w, sig, mix, fl):
        r = np.exp(w * np.log(pred / pred.sum() + 1e-300) + (1 - w) * np.log(base))
        r = r / r.sum()
        if sig:
            r = (1 - mix) * r + mix * (SM[sig].T @ r)
        return pdf(r, fl)
    bestp = None
    av = ada_pdf(VAL_T0)
    for w in (1.0, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4):
        for sig, mix in ((0.0, 0.0), (30.0, 0.5), (30.0, 1.0), (50.0, 0.5), (50.0, 1.0)):
            for fl in (0.001, 0.002, 0.005, 0.01, 0.02):
                s = ll(post(pv, av, w, sig, mix, fl), yv)
                if bestp is None or s > bestp[0]:
                    bestp = (s, w, sig, mix, fl)
    _, pw, psig, pmix, pfl = bestp
    val_gain = gain(post(pv, av, pw, psig, pmix, pfl), refv, yv)
    log("chosen post-processing: blend weight %.1f, smoothing %g km (mix %.1f), floor %g" % (pw, psig, pmix, pfl))
    log("VALIDATION 2006-2016: gain vs ref %+.3f +-%.3f (N=%d)" % val_gain)
    if os.environ.get("VALIDATE_ONLY"):
        np.save(os.path.join(WORK, "val_pdf_%s.npy" % FEATSET), post(pv, av, pw, psig, pmix, pfl))
        for mm in (6.0, 7.0):
            yv_m = target(VAL_T0, VAL_T0 + HORIZON, mmin=mm, declustered=False)
            log("  validation M>=%.0f all events: %+.3f +-%.3f (N=%d)" % ((mm,) + gain(post(pv, av, pw, psig, pmix, pfl), refv, yv_m)))
        return

    # ---- pseudo-prospective test 2016-2026 (run once) -------------------
    models = [fit(TRAIN_T0, seed=s, **hp) for s in SEEDS]
    raw = np.mean([m.predict(F[TEST_T0]) for m in models], 0) * W
    p_model = post(raw, ada_pdf(TEST_T0), pw, psig, pmix, pfl)
    pred = p_model * raw.sum()                       # events / yr / cell
    p_ref = ref_pdf(TEST_T0); p_ada = ada_pdf(TEST_T0)
    tests = {}
    def curve(p, counts):
        o = np.argsort(-p / AREA)
        a = np.cumsum(AREA[o]) / AREA.sum(); h = np.cumsum(counts[o]) / counts.sum()
        xs = np.concatenate([[0], np.logspace(-4, 0, 60)])
        return xs.tolist(), np.interp(xs, a, h).round(4).tolist(), float(np.trapezoid(h, a))
    for label, kw in [("M>=5 mainshocks (training target)", dict()),
                      ("M>=5 all events", dict(declustered=False)),
                      ("M>=6 all events", dict(mmin=6.0, declustered=False)),
                      ("M>=7 all events", dict(mmin=7.0, declustered=False))]:
        obs = target(TEST_T0, TEST_T0 + HORIZON, **kw)
        g_ref, ci_ref, N = gain(p_model, p_ref, obs)
        g_ada, ci_ada, _ = gain(p_model, p_ada, obs)
        g_uni, _, _ = gain(p_model, UNI, obs)
        r_uni, _, _ = gain(p_ref, UNI, obs)
        xs, hm, am = curve(p_model, obs); _, hr, ar = curve(p_ref, obs)
        tests[label] = dict(n=N, gain_vs_ref=g_ref, gain_vs_ref_ci=ci_ref, gain_vs_adaptive=g_ada, gain_vs_adaptive_ci=ci_ada,
                            gain_vs_uniform=g_uni, ref_gain_vs_uniform=r_uni, prob_gain_vs_ref=float(np.exp(g_ref)),
                            area=xs, hit_model=hm, hit_ref=hr, auc_model=am, auc_ref=ar)
        log("TEST %-34s N=%5d  vs ref %+.3f +-%.3f  vs adaptive %+.3f +-%.3f  vs uniform %.2f (ref %.2f)"
            % (label, N, g_ref, ci_ref, g_ada, ci_ada, g_uni, r_uni))
    np.save(os.path.join(WORK, "test_pdf_%s.npy" % FEATSET), p_model)
    obs = Y[TEST_T0]
    n_pred = float(pred.sum() * HORIZON); n_obs = float(obs.sum())
    log("number test: predicted %.0f observed %.0f" % (n_pred, n_obs))
    order_ = np.argsort(pred); cs = np.cumsum(pred[order_]) / pred.sum()
    rel = []
    for a, b in zip(np.linspace(0, 1, 11)[:-1], np.linspace(0, 1, 11)[1:]):
        m = order_[(cs > a) & (cs <= b)]
        rel.append([float(pred[m].sum() * HORIZON), float(obs[m].sum()), int(len(m))])
    # permutation importance on the test fold, through the whole pipeline
    rng = np.random.default_rng(0)
    base_ll = ll(p_model, obs)
    imp = {}
    for j, nm in enumerate(FEATS):
        Fp = F[TEST_T0].copy(); Fp[:, j] = rng.permutation(Fp[:, j])
        rp = np.mean([m.predict(Fp) for m in models], 0) * W
        imp[nm] = (base_ll - ll(post(rp, p_ada, pw, psig, pmix, pfl), obs)) / n_obs
    log("importance", [(k, round(v, 3)) for k, v in sorted(imp.items(), key=lambda kv: -kv[1])[:10]])

    # ---- final model: all folds, features to the end of the catalog ----
    ALL_T0 = TRAIN_T0 + [2008.0, 2010.0, 2012.0, 2014.0, TEST_T0]
    for t in ALL_T0:
        if t not in F:
            F[t] = features(t); Y[t] = target(t, t + HORIZON)
    final_models = [fit(ALL_T0, seed=s, **hp) for s in SEEDS]
    rawf_eq = np.mean([m.predict(F[tend]) for m in final_models], 0)      # per equatorial-cell area
    rawf = rawf_eq * W
    fc = post(rawf, ada_pdf(tend), pw, psig, pmix, pfl) * rawf.sum()
    rf = ref_pdf(tend) * ref_rate(tend).sum()
    log("final forecast: %.0f M>=5 mainshocks/yr (reference %.0f; observed 2016-26 %.0f/yr)" % (fc.sum(), rf.sum(), n_obs / HORIZON))

    # ---- b-value grid ---------------------------------------------------
    sb = modern & shallow & (cat["mag"] >= MC)
    bg = np.log10(np.e) / (cat["mag"][sb].mean() - (MC - 0.05))
    cnt = np.zeros(NC); msum = np.zeros(NC)
    mb = cat["mag"][sb]
    for ei, ci, d in pair_chunks(X[sb], 400.0):
        cnt += np.bincount(ci, minlength=NC); msum += np.bincount(ci, mb[ei], NC)
    with np.errstate(all="ignore"):
        bl = np.log10(np.e) / (msum / cnt - (MC - 0.05))
    K = 100.0
    bval = np.where(cnt > 0, (cnt * np.nan_to_num(bl, nan=bg, posinf=bg) + K * bg) / (cnt + K), bg)
    bval = np.clip(bval, 0.7, 1.4)
    log("global b = %.3f; local range %.2f-%.2f" % (bg, bval.min(), bval.max()))

    # ---- export ---------------------------------------------------------
    def q16(a, lo, hi):
        return np.round((np.clip(a, lo, hi) - lo) / (hi - lo) * 65535).astype("<u2")
    LO, HI = -9.0, 1.0   # log10 events / yr / cell
    with open(os.path.join(WEB, "forecast.bin"), "wb") as f:
        f.write(q16(np.log10(fc), LO, HI).tobytes())
        f.write(q16(np.log10(rf), LO, HI).tobytes())
        f.write(q16(bval, 0.5, 1.5).tobytes())
        f.write(q16(mcorner, 6.0, 10.0).tobytes())
        f.write(q16(np.log10(d_any + 1), 0.0, 3.5).tobytes())
    disp = (cat["mag"] >= 5.0)
    idx = np.where(disp)[0]
    with open(os.path.join(WEB, "catalog.bin"), "wb") as f:
        f.write(struct.pack("<I", len(idx)))
        f.write(np.round((cat["t"][idx] - (-2208988800.0)) / 60).astype("<i4").tobytes())   # minutes since 1900-01-01
        f.write(np.round(cat["lon"][idx] * 100).astype("<i2").tobytes())
        f.write(np.round(cat["lat"][idx] * 100).astype("<i2").tobytes())
        f.write(np.round(np.clip(cat["dep"][idx], 0, 800) * 10).astype("<u2").tobytes())
        f.write(np.round(cat["mag"][idx] * 10).astype("u1").tobytes())
        f.write(main_mask[idx].astype("u1").tobytes())
    big = [(int(k), cat["place"][i]) for k, i in enumerate(idx) if cat["mag"][i] >= 6.5]
    dump({"idx": [b[0] for b in big], "place": [b[1] for b in big]}, os.path.join(WEB, "catalog_places.json"))
    yrs_hist = np.arange(1973, int(END) + 1)
    per_year = {str(m): np.histogram(cat["yr"][(cat["mag"] >= m) & modern], bins=np.append(yrs_hist, yrs_hist[-1] + 1))[0].tolist() for m in (5, 6, 7)}
    meta = dict(
        generated=time.strftime("%Y-%m-%d"), version=2, grid=dict(d=D, nlon=NLON, nlat=NLAT, lon0=-180, lat0=-90),
        quant=dict(rate=[LO, HI], b=[0.5, 1.5], mcorner=[6.0, 10.0], fault=[0.0, 3.5]),
        layers=["model", "reference", "b", "mcorner", "fault_dist"],
        catalog=dict(source="USGS ComCat (earthquake.usgs.gov FDSN event service)", start=T_START,
                     end=END, n_total=int(n), n_display=int(len(idx)), n_target=int(s5.sum()), n_smoothing=int(s45.sum()),
                     mainshock_fraction=float(main_mask[modern & (cat["mag"] >= MC)].mean()),
                     per_year=dict(years=yrs_hist.tolist(), counts=per_year)),
        model=dict(kind="Poisson gradient-boosted trees (scikit-learn), %d seeds averaged" % len(SEEDS) + ("" if pw == 1.0 else ", blended with an adaptive-kernel seismicity map"),
                   target="shallow (<=70 km) declustered M>=5 earthquakes per 0.5 deg cell per year",
                   features=FEATS, hyper=hp, seeds=len(SEEDS),
                   post=dict(blend_weight=pw, smoothing_km=psig, smoothing_mix=pmix, floor=pfl),
                   floor=pfl, train_cutoffs=TRAIN_T0, select_cutoffs=SELECT_T0, validation_cutoff=VAL_T0,
                   validation_gain=val_gain[0], validation_gain_ci=val_gain[1],
                   test_cutoff=TEST_T0, horizon=HORIZON, final_cutoff=tend, total_rate=float(fc.sum()), b_global=float(bg)),
        reference=dict(kind="Gaussian smoothed seismicity (two-bandwidth mixture)", sigma_km=[SIG5[bi], SIG5[bj]], weight=bw, floor=bfl,
                       total_rate=float(rf.sum())),
        test=dict(window=[TEST_T0, TEST_T0 + HORIZON], n_pred=n_pred, n_obs=n_obs, sets=tests, reliability=rel,
                  importance=imp),
    )
    dump(meta, os.path.join(WEB, "model.json"))

    export_engine(final_models, rawf_eq, rawf, pfl)
    log("exported")


if __name__ == "__main__":
    main()
