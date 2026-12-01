"""Shared helpers for the pipeline."""
import json, os, struct
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "raw")
WORK = os.path.join(HERE, "work")
WEB = os.path.join(HERE, "..", "docs", "app", "data")
R_EARTH = 6371.0


def xyz(lon, lat):
    lon = np.radians(np.asarray(lon, float)); lat = np.radians(np.asarray(lat, float))
    c = np.cos(lat)
    return np.stack([c * np.cos(lon), c * np.sin(lon), np.sin(lat)], -1)


def chord(km):
    """Chord length on the unit sphere for a great-circle distance in km."""
    return 2 * np.sin(np.asarray(km, float) / R_EARTH / 2)


def arc_km(ch):
    return 2 * R_EARTH * np.arcsin(np.clip(np.asarray(ch, float) / 2, 0, 1))


def pack_lines(lines, path):
    """Binary polyline pack: u32 n, u16 len[n], (pad to 4), i16 (lon,lat)*100 ..."""
    lines = [np.asarray(l, float) for l in lines if len(l) >= 2]
    n = len(lines)
    lens = np.array([len(l) for l in lines], "<u2")
    assert max(len(l) for l in lines) < 65536
    pts = np.round(np.concatenate(lines) * 100).astype("<i2")
    with open(path, "wb") as f:
        f.write(struct.pack("<I", n))
        f.write(lens.tobytes())
        if n % 2:
            f.write(b"\0\0")
        f.write(pts.tobytes())
    return n, len(pts)


def simplify(line, tol_deg):
    """Douglas-Peucker in lon/lat degrees (fine for display)."""
    line = np.asarray(line, float)
    if len(line) < 3:
        return line
    keep = np.zeros(len(line), bool); keep[0] = keep[-1] = True
    stack = [(0, len(line) - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        p = line[a + 1:b]; d = line[b] - line[a]; L = np.hypot(*d)
        if L == 0:
            dist = np.hypot(*(p - line[a]).T)
        else:
            dist = np.abs(d[0] * (p[:, 1] - line[a, 1]) - d[1] * (p[:, 0] - line[a, 0])) / L
        i = int(dist.argmax())
        if dist[i] > tol_deg:
            keep[a + 1 + i] = True
            stack += [(a, a + 1 + i), (a + 1 + i, b)]
    return line[keep]


def dump(obj, path):
    with open(path, "w") as f:
        json.dump(obj, f, separators=(",", ":"))
