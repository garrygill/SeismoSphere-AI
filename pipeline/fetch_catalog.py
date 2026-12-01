"""Download the global earthquake catalog from the USGS ComCat FDSN event service.

M>=4.5 from 1973 (start of the modern, globally fairly complete NEIC catalog)
plus M>=6.5 for 1900-1972 (historical large events, mostly ISC-GEM).
One CSV per year is cached in pipeline/raw/catalog/.
"""
import datetime, os, sys, time, urllib.request, urllib.parse

OUT = os.path.join(os.path.dirname(__file__), "raw", "catalog")
BASE = "https://earthquake.usgs.gov/fdsnws/event/1/query"


def fetch(start, end, minmag, path):
    q = dict(format="csv", starttime=start, endtime=end, minmagnitude=minmag,
             eventtype="earthquake", orderby="time-asc")
    url = BASE + "?" + urllib.parse.urlencode(q)
    for attempt in range(5):
        try:
            with urllib.request.urlopen(url, timeout=180) as r:
                data = r.read()
            if not data.startswith(b"time,"):
                raise RuntimeError("unexpected response: %r" % data[:80])
            with open(path, "wb") as f:
                f.write(data)
            return data.count(b"\n") - 1
        except Exception as e:  # noqa
            print("  retry", attempt, e, file=sys.stderr)
            time.sleep(3 * (attempt + 1))
    raise SystemExit("failed: " + url)


def main():
    os.makedirs(OUT, exist_ok=True)
    now = datetime.datetime.utcnow()
    jobs = [("1900-01-01", "1973-01-01", 6.5, "hist_1900_1972.csv")]
    for y in range(1973, now.year + 1):
        # split years in half: the service caps a query at 20,000 rows
        jobs.append((f"{y}-01-01", f"{y}-07-01", 4.5, f"{y}a.csv"))
        jobs.append((f"{y}-07-01", f"{y + 1}-01-01", 4.5, f"{y}b.csv"))
    for s, e, m, name in jobs:
        p = os.path.join(OUT, name)
        current = s[:4] == str(now.year)
        if os.path.exists(p) and not current:
            continue
        n = fetch(s, e, m, p)
        print(name, n, flush=True)
        if n >= 20000:
            raise SystemExit("hit row cap in " + name)


if __name__ == "__main__":
    main()
