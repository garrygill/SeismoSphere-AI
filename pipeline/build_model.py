"""Train, validate and export the spatial earthquake-rate forecast.

Target  : number of shallow (<=70 km), declustered M>=5 earthquakes per 0.5 deg cell
          in the 10 years after a cutoff date t0.
Features: everything is computed only from data before t0 (multi-scale smoothed
          seismicity, recent activity, historical large events, max magnitude) plus
          time-independent structure (distance to mapped active faults and to plate
          boundaries by type).
Model   : gradient-boosted trees with a Poisson objective (scikit-learn).
Select  : hyper-parameters chosen by training on targets ending <= 2006 and scoring 2006-2016.
Test    : pseudo-prospective. Train on targets ending <= 2016, test on 2016-2026,
          compare with an optimised smoothed-seismicity reference forecast.
"""
import csv, glob, json, os, struct, sys, time
import numpy as np
from scipy.spatial import cKDTree
from sklearn.ensemble import HistGradientBoostingRegressor
from common import RAW, WORK, WEB, R_EARTH, xyz, chord, arc_km, dump

os.makedirs(WORK, exist_ok=True)
T0 = time.time()
def log(*a): print("[%5.0fs]" % (time.time() - T0), *a, flush=True)

YEAR = 31556952.0
T_START = 1973.0
MC = 5.0            # target magnitude threshold
ZMAX = 70.0         # shallow events only
HORIZON = 10.0
TRAIN_T0 = [1986.0, 1991.0, 1996.0, 2001.0, 2006.0]
SELECT_T0 = [1986.0, 1991.0, 1996.0]   # targets end by 2006: clean for validating on 2006-2016
TEST_T0 = 2016.0
D = 0.5
NLON, NLAT = int(360 / D), int(180 / D)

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


def kernel_sums(X, sigmas, seg=None, nseg=1):
    """Sum of Gaussian kernels (per km^2) at each cell centre, per time segment."""
    out = np.zeros((len(sigmas), nseg, NC))
    if seg is None:
        seg = np.zeros(len(X), int)
    for ei, ci, d in pair_chunks(X, 3 * max(sigmas)):
        key = seg[ei] * NC + ci
        for k, s in enumerate(sigmas):
            m = d <= 3 * s
            w = np.exp(-0.5 * (d[m] / s) ** 2) / (2 * np.pi * s * s)
            out[k] += np.bincount(key[m], w, nseg * NC).reshape(nseg, NC)
    return out


def dist_to_lines(lines, step_km=4.0):
    """Distance (km) from each cell centre to the nearest point of a set of polylines."""
    pts = []
    for l in lines:
        l = np.asarray(l, float)[:, :2]
        P = xyz(l[:, 0], l[:, 1])
        for a, b in zip(P[:-1], P[1:]):
            n = max(1, int(np.ceil(arc_km(np.linalg.norm(b - a)) / step_km)))
            f = np.linspace(0, 1, n + 1)[:, None]
            q = a * (1 - f) + b * f
            pts.append(q / np.linalg.norm(q, axis=1, keepdims=True))
    if not pts:
        return np.full(NC, 2000.0), None
    pts = np.concatenate(pts)
    d, idx = cKDTree(pts).query(CX, distance_upper_bound=float(chord(2000)))
    return np.minimum(arc_km(np.minimum(d, 2.0)), 2000.0), idx


def main():
    cat = load_catalog()
    n = len(cat["t"])
    log("catalog", n, "events", cat["yr"].min(), "-", cat["yr"].max())
    X = xyz(cat["lon"], cat["lat"])
    END = float(cat["yr"].max())
    modern = cat["yr"] >= T_START
    main_mask = np.ones(n, bool)
    main_mask[modern] = gardner_knopoff(cat["t"][modern] / 86400, X[modern], cat["mag"][modern])
    log("declustered: %d of %d modern events are mainshocks" % (main_mask[modern].sum(), modern.sum()))
    shallow = cat["dep"] <= ZMAX

    # ---- structural features -----------------------------------------
    g = json.load(open(os.path.join(RAW, "gem_faults.geojson")))
    sys.path.insert(0, os.path.dirname(__file__))
    from prep_static_classes import fclass, first_num
    by = {k: [] for k in range(6)}
    allf, slips = [], []
    for f in g["features"]:
        if not f["geometry"]:
            continue
        c = f["geometry"]["coordinates"]
        by[fclass(f["properties"].get("slip_type"))].append(c)
    feats, names = [], []
    for k, nm in enumerate(["normal", "reverse", "strikeslip", "subduction", "ridge"]):
        d, _ = dist_to_lines(by[k]); feats.append(d); names.append("dist_fault_" + nm)
    d_any, _ = dist_to_lines([c for k in by for c in by[k]])
    feats.append(d_any); names.append("dist_fault_any")
    pb = json.load(open(os.path.join(RAW, "pb2002_steps.json")))
    groups = {"sub": ["SUB"], "oceanic": ["OSR", "OTF"], "convergent": ["CCB", "OCB"], "ctf": ["CTF"], "rift": ["CRB"]}
    pbd = {}
    for cls in ["SUB", "OSR", "OTF", "OCB", "CRB", "CTF", "CCB"]:
        lines = [[f["geometry"]["coordinates"][0], f["geometry"]["coordinates"][-1]] for f in pb["features"]
                 if f["properties"]["STEPCLASS"] == cls]
        lines = [l for l in lines if abs(l[0][0] - l[1][0]) < 180]
        pbd[cls], _ = dist_to_lines(lines, 8.0)
    for gname, cl in groups.items():
        feats.append(np.min([pbd[c] for c in cl], 0)); names.append("dist_plate_" + gname)
    STRUCT = np.log10(np.array(feats).T + 5.0)
    struct_names = names
    log("structural features done")

    # corner magnitude grid (approx. Bird & Kagan 2004, conservative for oceanic classes)
    CORNER = {"SUB": 9.58, "CCB": 8.46, "CTF": 8.01, "OCB": 8.04, "CRB": 7.64, "OTF": 7.5, "OSR": 7.0}
    order = ["SUB", "CCB", "OCB", "CTF", "CRB", "OTF", "OSR"]
    dmat = np.array([pbd[c] for c in order])
    nearest = dmat.argmin(0)
    mcorner = np.where(dmat.min(0) <= 250, np.array([CORNER[c] for c in order])[nearest], 8.0)
    mcorner = np.where(dmat[0] <= 300, 9.58, mcorner)       # anywhere near a subduction zone

    # ---- time-dependent features --------------------------------------
    cuts = sorted(set(TRAIN_T0 + [TEST_T0, END + 1e-6]))
    SIG = [40.0, 80.0, 160.0, 320.0]
    sel = modern & shallow & main_mask & (cat["mag"] >= MC)
    seg = np.searchsorted(cuts, cat["yr"][sel], side="right")
    assert seg.max() < len(cuts)
    ks = kernel_sums(X[sel], SIG, seg, len(cuts)).cumsum(1)       # [sigma, cut, cell]
    log("multi-scale kernels done (%d events)" % sel.sum())
    sel_all = modern & shallow & (cat["mag"] >= MC)
    seg_all = np.searchsorted(cuts, cat["yr"][sel_all], side="right")
    ks_all = kernel_sums(X[sel_all], [80.0], seg_all, len(cuts)).cumsum(1)[0]
    log("clustered kernel done")
    hist = shallow & (cat["mag"] >= 6.5)
    seg_h = np.searchsorted(cuts, cat["yr"][hist], side="right")
    ks_h = kernel_sums(X[hist], [100.0], seg_h, len(cuts)).cumsum(1)[0]
    # max magnitude within 150 km, cumulative in time
    mmax = np.zeros((len(cuts), NC))
    hi = np.where(hist)[0]
    for ei, ci, d in pair_chunks(X[hist], 150.0):
        np.maximum.at(mmax, (seg_h[ei], ci), cat["mag"][hi][ei])
    mmax = np.maximum.accumulate(mmax, 0)
    log("historical features done")

    def recent(t0):
        s = modern & shallow & main_mask & (cat["yr"] >= t0 - 10) & (cat["yr"] < t0)
        return kernel_sums(X[s], [80.0])[0, 0] / 10.0

    names_t = ["rate_s%d" % s for s in SIG] + ["rate_all_s80", "rate_recent10_m45_s80", "rate_hist_m65_s100", "mmax_150km"]
    FEATS = names_t + struct_names

    def features(t0):
        k = cuts.index(t0)
        yrs = t0 - T_START
        cols = [np.log10(ks[i, k] / yrs + 1e-12) for i in range(len(SIG))]
        cols.append(np.log10(ks_all[k] / yrs + 1e-12))
        cols.append(np.log10(recent(t0) + 1e-12))
        cols.append(np.log10(ks_h[k] / (t0 - 1900.0) + 1e-12))
        cols.append(mmax[k])
        return np.column_stack(cols + [STRUCT])

    def target(t0, t1, mmin=MC, declustered=True, shallow_only=True):
        s = (cat["yr"] >= t0) & (cat["yr"] < t1) & (cat["mag"] >= mmin)
        if declustered: s &= main_mask
        if shallow_only: s &= shallow
        return np.bincount(cell_index(cat["lon"][s], cat["lat"][s]), minlength=NC).astype(float)

    F = {t0: features(t0) for t0 in cuts}
    Y = {t0: target(t0, t0 + HORIZON) for t0 in TRAIN_T0 + [TEST_T0]}
    log("feature matrices built:", FEATS)

    # ---- model ---------------------------------------------------------
    W = AREA / A_EQ
    mono = [1] * 7 + [0] * (len(FEATS) - 7)

    def fit(t0s, **kw):
        Xtr = np.concatenate([F[t] for t in t0s])
        ytr = np.concatenate([Y[t] / HORIZON / W for t in t0s])     # events / yr per equatorial-cell area
        wtr = np.concatenate([W for _ in t0s])
        p = dict(loss="poisson", max_iter=400, learning_rate=0.05, max_leaf_nodes=31, min_samples_leaf=200,
                 l2_regularization=1.0, monotonic_cst=mono, random_state=0)
        p.update(kw)
        m = HistGradientBoostingRegressor(**p)
        m.fit(Xtr, ytr, sample_weight=wtr)
        return m

    def predict(m, Fm):
        return m.predict(Fm) * W                                    # events / yr / cell

    def spatial_ll(rate, counts, floor=0.0):
        r = rate / rate.sum() * (1 - floor) + floor * AREA / AREA.sum()
        return float((counts * np.log(r))[counts > 0].sum())

    def per_event_gain(ra, rb, counts, fa, fb):
        pa = ra / ra.sum() * (1 - fa) + fa * AREA / AREA.sum()
        pb_ = rb / rb.sum() * (1 - fb) + fb * AREA / AREA.sum()
        g = np.log(pa / pb_)[counts > 0]; w = counts[counts > 0]
        N = w.sum(); mean = (g * w).sum() / N
        var = (w * (g - mean) ** 2).sum() / max(N - 1, 1)
        return float(mean), float(1.96 * np.sqrt(var / N)), int(N)

    # reference: smoothed seismicity, bandwidth + floor chosen on the training folds
    FLOORS = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2]
    # a two-bandwidth mixture: narrow kernel for the active belts, wide one for the tails
    best = None
    for i in range(len(SIG)):
        for j in range(i, len(SIG)):
            for w in ([1.0] if i == j else [0.9, 0.75, 0.5, 0.25]):
                for fl in FLOORS:
                    ll = sum(spatial_ll((w * ks[i, cuts.index(t)] + (1 - w) * ks[j, cuts.index(t)]) * AREA, Y[t], fl)
                             for t in TRAIN_T0)
                    if best is None or ll > best[0]:
                        best = (ll, i, j, w, fl)
    _, bi, bj, bw, bfl = best
    log("reference: sigma=%g km (w=%.2f) + %g km, floor=%g" % (SIG[bi], bw, SIG[bj], bfl))
    def ref_rate(t0):
        k = cuts.index(t0)
        return (bw * ks[bi, k] + (1 - bw) * ks[bj, k]) * AREA / (t0 - T_START)

    # hyper-parameters / floor chosen on the last training fold
    val = TRAIN_T0[-1]
    cands = [dict(max_iter=it, max_leaf_nodes=ln, monotonic_cst=mc)
             for it, ln in ((100, 15), (200, 15), (200, 31), (400, 31), (400, 63), (800, 63)) for mc in (mono, None)]
    bestm = None
    for c in cands:
        m = fit(SELECT_T0, **c)
        pr = predict(m, F[val])
        for fl in FLOORS:
            ll = spatial_ll(pr, Y[val], fl)
            if bestm is None or ll > bestm[0]:
                bestm = (ll, c, fl)
        log("  cand", {k: (v if k != "monotonic_cst" else v is not None) for k, v in c.items()},
            "val gain vs ref %.3f" % ((max(spatial_ll(pr, Y[val], fl) for fl in FLOORS) - spatial_ll(ref_rate(val), Y[val], bfl)) / Y[val].sum()))
    _, hp, mfl = bestm
    log("chosen", {k: (v if k != "monotonic_cst" else v is not None) for k, v in hp.items()}, "floor", mfl)

    # ---- pseudo-prospective test 2016-2026 ----------------------------
    model = fit(TRAIN_T0, **hp)
    pred = predict(model, F[TEST_T0])
    ref = ref_rate(TEST_T0)
    uni = AREA.copy()
    tests = {}
    def curve(rate, counts):
        o = np.argsort(-rate / AREA)
        a = np.cumsum(AREA[o]) / AREA.sum(); h = np.cumsum(counts[o]) / counts.sum()
        xs = np.concatenate([[0], np.logspace(-4, 0, 60)])
        return xs.tolist(), np.interp(xs, a, h).round(4).tolist(), float(np.trapezoid(h, a))
    for label, kw in [("M>=5 mainshocks (training target)", dict()),
                      ("M>=5 all events", dict(declustered=False)),
                      ("M>=6 all events", dict(mmin=6.0, declustered=False)),
                      ("M>=7 all events", dict(mmin=7.0, declustered=False))]:
        obs = target(TEST_T0, TEST_T0 + HORIZON, **kw)
        g_ref, ci_ref, N = per_event_gain(pred, ref, obs, mfl, bfl)
        g_uni, ci_uni, _ = per_event_gain(pred, uni, obs, mfl, 0.0)
        r_uni, _, _ = per_event_gain(ref, uni, obs, bfl, 0.0)
        xs, hm, am = curve(pred, obs); _, hr, ar = curve(ref, obs)
        tests[label] = dict(n=N, gain_vs_ref=g_ref, gain_vs_ref_ci=ci_ref, gain_vs_uniform=g_uni,
                            ref_gain_vs_uniform=r_uni, prob_gain_vs_ref=float(np.exp(g_ref)),
                            area=xs, hit_model=hm, hit_ref=hr, auc_model=am, auc_ref=ar)
        log("TEST %-36s N=%5d  IGPE vs ref %+.3f +-%.3f  vs uniform %.2f (ref %.2f)  AUC %.4f / %.4f"
            % (label, N, g_ref, ci_ref, g_uni, r_uni, am, ar))
    obs = Y[TEST_T0]
    n_pred = float(pred.sum() * HORIZON); n_obs = float(obs.sum())
    log("number test: predicted %.0f observed %.0f" % (n_pred, n_obs))
    # reliability: bin cells by predicted count
    order_ = np.argsort(pred); cs = np.cumsum(pred[order_]) / pred.sum()
    rel = []
    for a, b in zip(np.linspace(0, 1, 11)[:-1], np.linspace(0, 1, 11)[1:]):
        m = order_[(cs > a) & (cs <= b)]
        rel.append([float(pred[m].sum() * HORIZON), float(obs[m].sum()), int(len(m))])
    # permutation importance on the test fold (drop in information gain per event)
    rng = np.random.default_rng(0)
    base_ll = spatial_ll(pred, obs, mfl)
    imp = {}
    for j, nm in enumerate(FEATS):
        Fp = F[TEST_T0].copy(); Fp[:, j] = rng.permutation(Fp[:, j])
        imp[nm] = (base_ll - spatial_ll(predict(model, Fp), obs, mfl)) / n_obs
    log("importance", sorted(imp.items(), key=lambda kv: -kv[1])[:8])

    # ---- final model: all folds, features to the end of the catalog ----
    final = fit(TRAIN_T0 + [TEST_T0], **hp)
    tend = cuts[-1]
    fc = predict(final, F[tend])
    fc = fc * (1 - mfl) + mfl * fc.sum() * AREA / AREA.sum()
    rf = ref_rate(tend)
    rf = rf * (1 - bfl) + bfl * rf.sum() * AREA / AREA.sum()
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
    # catalogue for display: M>=5 since 1973 plus M>=6.5 since 1900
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
        generated=time.strftime("%Y-%m-%d"), grid=dict(d=D, nlon=NLON, nlat=NLAT, lon0=-180, lat0=-90),
        quant=dict(rate=[LO, HI], b=[0.5, 1.5], mcorner=[6.0, 10.0], fault=[0.0, 3.5]),
        layers=["model", "reference", "b", "mcorner", "fault_dist"],
        catalog=dict(source="USGS ComCat (earthquake.usgs.gov FDSN event service)", start=T_START,
                     end=END, n_total=int(n), n_display=int(len(idx)), n_target=int(sel.sum()),
                     mainshock_fraction=float(main_mask[modern & (cat["mag"] >= MC)].mean()),
                     per_year=dict(years=yrs_hist.tolist(), counts=per_year)),
        model=dict(kind="Poisson gradient-boosted trees (scikit-learn HistGradientBoostingRegressor)",
                   target="shallow (<=70 km) declustered M>=5 earthquakes per 0.5 deg cell per year",
                   features=FEATS, hyper={k: (v if k != "monotonic_cst" else v is not None) for k, v in hp.items()},
                   floor=mfl, train_cutoffs=TRAIN_T0, select_cutoffs=SELECT_T0, test_cutoff=TEST_T0, horizon=HORIZON,
                   final_cutoff=tend, total_rate=float(fc.sum()), b_global=float(bg)),
        reference=dict(kind="Gaussian smoothed seismicity (two-bandwidth mixture)", sigma_km=[SIG[bi], SIG[bj]], weight=bw, floor=bfl, total_rate=float(rf.sum())),
        test=dict(window=[TEST_T0, TEST_T0 + HORIZON], n_pred=n_pred, n_obs=n_obs, sets=tests, reliability=rel,
                  importance=imp),
    )
    dump(meta, os.path.join(WEB, "model.json"))
    log("exported")


if __name__ == "__main__":
    main()
