"""Fault slip-type classes shared by the pipeline."""
import re

CAT = {  # slip type -> display class
    "Normal": 0, "Reverse": 1, "Anticline": 1, "Syncline": 1, "Blind Thrust": 1,
    "Subduction_Thrust": 3, "Spreading_Ridge": 4,
}
NAMES = ["Normal", "Reverse / thrust", "Strike-slip", "Subduction interface", "Spreading ridge", "Oblique / unclassified"]


def fclass(s):
    if not s:
        return 5
    if s in CAT:
        return CAT[s]
    if s in ("Dextral", "Sinistral", "Strike-Slip", "Dextral_Transform", "Sinistral_Transform"):
        return 2
    return 5


def first_num(v):
    if v is None:
        return None
    m = re.match(r"\(?\s*(-?[\d.]+)", str(v))
    return float(m.group(1)) if m else None


