"""Regenerate the app icons from the logo artwork.

Usage (needs Pillow, which feura itself does not depend on):

    python -m pip install pillow
    python scripts/make_icons.py [path/to/logo.jpg]

The artwork is expected to be the mark on a flat background. The script finds
the mark, centres it in a square of the same background colour and writes
rounded-corner tiles:

    feura/web/icon.png      256 px  (side rail and welcome screen)
    feura/web/favicon.png    64 px  (browser tab)
    docs/logo.png           512 px  (README)
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
MARK_SHARE = 0.60      # how much of the tile's width the mark occupies
CORNER_RADIUS = 0.22   # corner radius as a share of the tile's side


def square_tile(source: Path) -> Image.Image:
    image = Image.open(source).convert("RGB")
    pixels = np.asarray(image).astype(int)
    background = np.median(pixels[:40, :40].reshape(-1, 3), axis=0)
    ys, xs = np.where(np.abs(pixels - background).sum(axis=2) > 60)
    if not len(xs):
        raise SystemExit("could not find the mark: the image looks like a flat colour")
    side = round(max(xs.max() - xs.min(), ys.max() - ys.min()) / MARK_SHARE)
    cx, cy = (xs.min() + xs.max()) / 2, (ys.min() + ys.max()) / 2
    tile = Image.new("RGB", (side, side), tuple(int(v) for v in background))
    left, top = round(cx - side / 2), round(cy - side / 2)
    tile.paste(image, (-left, -top))   # areas outside the artwork keep the background colour
    return tile


def rounded(tile: Image.Image, size: int) -> Image.Image:
    out = tile.resize((size, size), Image.LANCZOS).convert("RGBA")
    scale = 4                          # draw the mask oversized for smooth corners
    mask = Image.new("L", (size * scale, size * scale), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size * scale - 1, size * scale - 1),
                                           radius=int(size * scale * CORNER_RADIUS), fill=255)
    out.putalpha(mask.resize((size, size), Image.LANCZOS))
    return out


def main() -> None:
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "docs" / "logo-original.jpg"
    tile = square_tile(source)
    for path, size in ((ROOT / "feura" / "web" / "icon.png", 256),
                       (ROOT / "feura" / "web" / "favicon.png", 64),
                       (ROOT / "docs" / "logo.png", 512)):
        rounded(tile, size).save(path, optimize=True)
        print(f"wrote {path.relative_to(ROOT)} ({size}px)")


if __name__ == "__main__":
    main()
