<p><img src="docs/assets/logo.png" alt="" width="72"></p>

# SeismoSphere AI

An interactive 3D globe for exploring earthquake hazard: a machine-learned spatial
forecast, the historical catalog, mapped active faults, and a shaking-scenario tool.
Built for emergency planners, scientists and students.

**Live app:** https://garrygill.github.io/SeismoSphere-AI/

## Accounts

Public pages (globe, live monitor, forecast, exports) need no account. Optional accounts
(email and password with verification, Google sign-in, password recovery, profile, and a
research workspace for saved regions and views) live in the Live app and use Supabase Auth.
They stay switched off, with a notice on the account pages, until a Supabase project is
connected: see [LIVE_SETUP.md](LIVE_SETUP.md).

## What it does

| Tab | Use |
| --- | --- |
| **Forecast** | Probability of at least one M ≥ *m* earthquake within 50–300 km over 1–50 years, anywhere on Earth. Click the globe for a location report: hazard curve, local catalog, magnitude-frequency plot, nearest faults. Ranks large cities and exports CSV / GeoJSON. Extra map lenses: people at risk (chance × population nearby) and recent change (last 15 years against each place's own average since 1973). |
| **Catalog** | 92,000 earthquakes (M ≥ 5 since 1973, M ≥ 6.5 since 1900). Filter by magnitude, year and depth, hide aftershocks, play through time. |
| **Scenario** | Place a hypothetical earthquake, or pick one from the live USGS feed. Shows estimated shaking intensity rings, affected cities and population, and an aftershock outlook. |
| **Interior** | A pole-to-pole slice through the globe with selectable inner layers, earthquakes drawn at depth on the cut faces, 1,571 volcanoes with schematic magma source zones, and hotspot plumes. |
| **Live** | Real-time monitoring and coverage (`docs/live/`, source in `live/`): filterable feed from USGS and EMSC, a page per significant earthquake with a sourced timeline, "what we know so far", official tsunami bulletins, population exposure, aftershocks, news matching and scientific data; follows and notifications; a popup on the 3D globe. See [LIVE_SETUP.md](LIVE_SETUP.md). |
| **Model** | How the forecast is built, how it scored on held-out data, and its limits. |

## The model

- **Target:** yearly number of shallow (≤ 70 km), declustered M ≥ 5 earthquakes in each 0.5° cell.
- **Inputs (46):** smoothed past seismicity at several bandwidths for M ≥ 5 and M ≥ 4.5 plus an
  adaptive-bandwidth map, activity in the last 5/10/20 years, M ≥ 6 and M ≥ 6.5 history, largest
  known nearby event, deep-event rate, typical depth and magnitude mix; distance to mapped active
  faults by slip type, fault length and slip-rate density; distance to plate boundaries by class
  and plate-motion speed by class; the depth and dip of the subducting plate and the share of each
  cell over its 10–50 km "locked zone" (USGS Slab1.0); and the years since the last M ≥ 7, 7.5 and 8
  earthquake nearby.
- **Learner:** Poisson gradient-boosted trees (scikit-learn `HistGradientBoostingRegressor`),
  three seeds averaged, trained on 12 past ten-year periods.
- **Selection:** tree shape, iteration count and post-processing were chosen by training on
  targets ending by 2006 and scoring 2006–2016 (validation gain +0.134). The test decade was
  used once, afterwards.
- **Larger magnitudes:** tapered Gutenberg–Richter with a local b-value and a corner magnitude by tectonic setting.

### Running in the browser

- **Short-term outlook.** The "Right now" map layer adds a generic aftershock model (Reasenberg &
  Jones 1989) around the past three years of M ≥ 5.5 earthquakes and the live USGS feed, for the
  next 1–90 days. The feed is re-read every five minutes.
- **Live model.** `docs/app/data/engine.bin.gz` (8 MB, loaded on request) holds the 1,050 trained
  trees and the inputs they need. `docs/app/src/engine.js` evaluates them in JavaScript, adds new
  or hypothetical earthquakes to the inputs and recomputes the forecast within 1,000 km. Given the
  same inputs it reproduces the training code's output exactly on 3,000 test cells; stored inputs
  are rounded to 16 bits, so updates are applied as relative changes to the published map.
- **Questions.** `docs/app/src/ask.js` turns a typed question into one calculator call with a
  rule-based parser. An optional open-source language model (Qwen2.5 1.5B via WebLLM, about 1 GB,
  WebGPU only) can choose the calculator and resolve a place name. It never supplies numbers:
  those are read from the question or taken from fixed defaults, and every figure shown comes
  from the forecast code. The language-model path has only been tested with a stand-in model.

### Pseudo-prospective test

Trained only on data before 2016, scored on 2016–2026, against a tuned smoothed-seismicity
reference that has no fault information. Gain is information gain per earthquake (natural log, 95% interval).

| Test set | Events | Gain vs reference |
| --- | ---: | ---: |
| M ≥ 5 mainshocks (training target) | 5,778 | +0.127 ± 0.014 |
| M ≥ 5 all events | 14,582 | +0.108 ± 0.007 |
| M ≥ 6 all events | 1,018 | +0.077 ± 0.027 |
| M ≥ 7 all events | 99 | +0.052 ± 0.064 |

Predicted 5,849 mainshocks for the decade; 5,778 occurred.

Model history on the same test decade (M ≥ 5 mainshocks / M ≥ 6 / M ≥ 7):

| Version | Inputs | M ≥ 5 | M ≥ 6 | M ≥ 7 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 19 | +0.083 | +0.045 | +0.029 |
| 2 | 39 | +0.123 | +0.079 | +0.055 |
| 3 (subduction inputs) | 46 | +0.127 | +0.077 | +0.052 |

Version 3 adds the subduction inputs, prompted by Periollat & Funning (2026), who show that
geodetically locked patches of the Kamchatka megathrust matched the 2025 M8.8 rupture. Their GNSS
locking model cannot be reproduced globally from open data, so slab geometry and time since the
last great earthquake stand in for it. On the tuning decade these raised the gain by +0.004 for
M ≥ 5, +0.012 for M ≥ 6 and +0.050 for M ≥ 7.5 (44 events). The test decade confirms the M ≥ 5
gain (+0.004) but shows no change beyond noise for M ≥ 6 and M ≥ 7. The same test decade has now
scored three model versions, so its figures are slightly optimistic. The improvement over smoothed
seismicity is real but modest, and not statistically clear for M ≥ 7.

**This is a long-term statistical forecast for research and teaching. It does not predict
individual earthquakes and does not replace official hazard models, ShakeMap or PAGER.**

## Support

The project is free. If it helped you, you can leave a tip at https://ko-fi.com/gurigill.

## Run it

The site is static with no build step: the landing page is `docs/index.html` and the app is in `docs/app/`.

```sh
cd docs && python3 -m http.server 8000   # landing page at http://localhost:8000, app at /app/
```

### Publish with GitHub Pages

Repository **Settings → Pages → Build and deployment → Deploy from a branch**, pick the branch
and the `/docs` folder, then Save. The site appears at `https://garrygill.github.io/SeismoSphere-AI/`.
Pages on a private repository needs a paid GitHub plan; otherwise make the repository public first.

## Rebuild the data and model

```sh
pip install -r pipeline/requirements.txt
python3 pipeline/fetch_catalog.py     # USGS ComCat, about 300k events
# place gem_active_faults_harmonized.geojson and PB2002_steps.json in pipeline/raw/, and the
# Slab1.0 *_clip.grd and *_dipclip.grd grids in pipeline/raw/slab/ (see sources)
python3 pipeline/prep_static.py       # basemap, faults, plate boundaries, cities
python3 pipeline/build_model.py       # features, training, test, export (about 20 minutes)
```

`prep_static.py` also expects the `world-atlas` npm package and a city list dumped from
`all-the-cities` under `pipeline/raw/npm/`.

## Sources

- Earthquakes: [USGS ComCat](https://earthquake.usgs.gov/earthquakes/search/) (public domain)
- Faults: [GEM Global Active Faults](https://github.com/GEMScienceTools/gem-global-active-faults), Styron & Pagani 2020 (CC BY-SA 4.0)
- Subducting slabs: USGS Slab1.0 (Hayes, Wald & Johnson 2012), from earthquake.usgs.gov
- Plate boundaries: Bird 2003, PB2002, via [fraxen/tectonicplates](https://github.com/fraxen/tectonicplates)
- Basemap: Natural Earth via world-atlas. Cities: GeoNames (CC BY 4.0)
- Intensity: Allen, Wald & Worden 2012. Aftershocks: Reasenberg & Jones 1989. Declustering: Gardner & Knopoff 1974. Corner magnitudes after Bird & Kagan 2004
- Volcanoes: Smithsonian Global Volcanism Program list (older edition, via plotly/datasets). Hotspot positions are approximate
- Rendering: three.js (MIT). Optional language model: WebLLM (Apache-2.0) with Qwen2.5-1.5B-Instruct (Apache-2.0), fetched from jsDelivr and Hugging Face only when the user asks for it
