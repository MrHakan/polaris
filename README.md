# POLARIS — polar navigation simulator (Polar ANS, ice chart, ice radar, 3D)

Browser simulator and headless batch runner for navigation in ice, built like the `mass-ans-sim` project:
pure ES modules, no build step, no dependencies, deterministic. A fictional PC5 ship sails a synthetic Arctic passage
(79°45′ N → 80°07′ N, 34 nm, crossing 80° N) through the marginal ice zone, open drift, close and very close pack,
past icebergs, to the fast-ice edge. An autonomous / decision-support **Polar ANS** runs rules R1–R15 every 10 s.

What it does:
- **Automatic Egg Codes** (WMO) for every ice regime and for the ice the ship is in. It computes Ct, Ca/Cb/Cc, So, Sa/Sb/Sc, Sd and Fa/Fb/Fc from the ice field, and they update as the ice drifts, deforms and refreezes.
- **POLARIS** (IMO MSC.1/Circ.1519). The RIO is Σ C·RIV, using Table 1.3, or Table 1.4 once decay is confirmed. Without a confirmed observation the conservative columns are used (MFY, heavy MY). The level comes from Table 1.1 and the speed limits from Table 1.2. The RIO is also computed from the Egg Code alone, for comparison.
- **Ice dynamics and deformation.**
  - Free drift: about 2 % of the wind speed, 28° to the right of it, plus the current.
  - Coasts and fast ice act as walls, so onshore wind gives convergence. That brings ridging, pressure (slight / moderate / severe) and besetting.
  - Divergence opens leads (flaw lead at the fast-ice edge, polynyas in the lee of islands).
  - New ice forms in sheltered leads.
- **Icebergs.** WMO / IIP sizes from growler to very large. They drift with current and wind, ground on banks, are dragged by the pack, break up, and calve from the Kvitbreen glacier.
  - Each size has a PWOM stand-off disc (POLARIS 1.7).
  - Ice not on the ice chart is invisible to the ANS until the radar ARPA tracks it or the lookout sees it.
- **Polar Code ice radar.**
  - X-band and S-band, sea clutter damped by ice, snow attenuation, scan-to-scan "ice mode".
  - Antenna ice accretion with or without the heater (PC 9.3.2.1.3).
  - ARPA, with CPA/TCPA fitted over 6 min.
  - The assured growler detection range feeds the safe-speed rule.
  - Heading errors rotate the radar picture against the chart.
  - The **Ice radar** tab is a PPI with a real-time sweep, land shadowing, pack texture, leads and berg shadows.
- **Heading at high latitude.**
  - The uncorrected gyro speed error tan δ = V cos C / (900 cos φ) is modelled.
  - North of 80° N the ANS switches to the GNSS compass (PC 9.3.2.3) and checks the two sources against each other (PC 9.3.2.2).
  - A radar-overlay mismatch leads to a manual gyro correction.
- **Route planning in ice.**
  - Look-ahead over a 30-min run.
  - A* detour (cost = time at the attainable speed) around POLARIS special-consideration ice, ice pressure, berg stand-off and shallows.
  - Elevated-risk ice is avoided where the detour costs ≤ 25 % more time (POLARIS 1.4.5). Otherwise the ship crosses it at the Table 1.2 speed.
  - When no route exists, the ship HOLDs, the Master and SCC are informed, and icebreaker assistance is requested.
- **Icebreaker escort (POLARIS 1.6).** When the ANS finds no safe route or the ship is beset, it requests the icebreaker (fictional PC2 *IB Nordstjerna*, on stand-by in the area).
  - She sails out, plans her own route with her class capability and joins the escort route ahead of the ship. She leads at the escort speed; the ship follows 0.4 nm behind in her channel and never overtakes into unbroken ice.
  - The channel holds broken ice (45 % of the original, brash), drifts with the pack and closes with time and pressure.
  - The escorted RIO is computed from the channel ice (POLARIS 1.6.1). The icebreaker evaluates her own RIO (1.6.2); a negative value is flagged (1.6.3).
  - She is released at the destination or when the unescorted route has been clear for 5 min. Severe pressure stops even the icebreaker ("escort deferred").
  - The `icebreaker` trigger makes her unavailable or changes the dispatch delay.
- **Voyage profile**: RIO bars and attainable speed along the active route ahead (up to 25 nm), with pressure marks — the POLARIS voyage-planning view.
- **Timeline events**: after the background pre-run, markers above the time slider show alarms, re-routes, holds, icebreaker events and arrival; click one to jump there.
- **Report export**: *Report .md* (summary, POLARIS terms, Polar Code checks, T_sim trace, full log) and *Log .csv*.
- **Audible alarms** (🔔 toggle): three beeps for a new ALARM, one for a new CAUTION, while playing.
- **3D view** (hand-written WebGL). Floes drift with the ice, with ridges, leads and fast ice. Icebergs show their underwater part. Terrain and glacier, fog, snow, and chase / bridge / orbit / top cameras.
- **Bridge console** (3D → Bridge camera). You look out through the wheelhouse windows over a console with a live **ECDIS** (ice chart, own ship centred, ±3 nm), a conning display and the live **ice radar**.
  - Click (or Enter on) the ECDIS monitor to open the ice chart locked on the own ship.
  - Click the radar monitor to open the radar with the same settings.
  - **← Bridge** in the view bar returns to the bridge.

## Run

```bash
cd polaris
python3 -m http.server 8765 --bind 127.0.0.1      # open http://127.0.0.1:8765/
node --test test_engine.mjs                       # engine tests (~45 s)
node run_all.mjs                                  # all scenario rows -> out/all_scenarios.{md,csv} (~90 s)
node run_all.mjs 8 14                             # selected rows only
```

URL parameters: `?sc=8&t=9000&tab=chart|3d|radar&cam=chase|bridge|orbit|top&mode=chart|ct|sod|rio|natural`
(e.g. `?tab=3d&cam=bridge` opens on the bridge).

## Files

| File | Role |
|---|---|
| `tables.mjs` | All tables with sources. POLARIS RIV Tables 1.3/1.4, RIO criteria, speed limits. Egg Code stage and form codes, WMO colours. Iceberg sizes and PWOM stand-off. Radar ranges, ice capability, spray icing, Polar Code checks |
| `eggcode.mjs` | Automatic Egg Code, POLARIS RIO (observed / conservative / from the Egg) |
| `world.mjs` | Synthetic geography from `chart.json`: islands, glacier, terrain, bathymetry, banks |
| `ice.mjs` | Ice field: regimes, drift, deformation, ridging, leads, pressure, new ice |
| `radar.mjs` | Radar detection, clutter, icing, ARPA (engine side) |
| `route.mjs` | A* ice routing and polyline helpers |
| `engine.mjs` | `createSim(chart, scenario, {seed, iceClass})`: environment, triggers, icebergs, ship, rules R1–R15 |
| `ui.mjs`, `index.html`, `style.css` | 2D ice chart, panels, playback, custom triggers. The ice chart offers WMO regime colours, concentration, stage of development, POLARIS RIO map and natural floes |
| `view3d.mjs` | 3D view (WebGL1, no library) |
| `radarview.mjs` | Ice radar PPI (canvas) |
| `chart.json` | Area, ship, islands, banks, glacier front, route, ice regimes, icebergs, initial weather |
| `scenarios.json` | Scenario table (T_sim + triggers, optional ship ice class) |
| `run_all.mjs`, `test_engine.mjs` | Batch report and tests |
| `SPEC.md` | Engine ↔ UI contract: API, state, rules |

## Triggers (scenario table and custom editor)

`wind` (ice drift, pressure, leads) · `ice_intrusion` (ice chart update: old-ice tongue ahead) ·
`calving` (glacier calving or berg break-up) · `growler` (unreported growler ahead) · `visibility` (fog/snow) ·
`sea_state` (swell at the ice edge) · `antenna_icing` (heater failed/ok) · `air_temp` (icing, PST, freezing) ·
`ice_decay` (Table 1.4) · `heading_fault` (gyro / GNSS compass) · `icebreaker` (support available or not, dispatch delay). A scenario can also change the ship's ice class
(`"ship": {"ice_class": "IA"}`). The UI's ice-class selector overrides it for any row.

## Model (check these — `# ASSUMPTION`)

- **Area**: synthetic, not a real chart. Depth grows with distance from land. There are three authored banks and no tide. Safety depth = draft 8.5 m + 1.5 m UKC.
- **Regime transitions**: regimes are layered in chart order and each fades out over a 1.2 nm band beyond its edge (`REGIME_BLEND_NM`, per regime `blend_nm`). The edges are displaced by noise (±0.35 nm) so they are irregular, not straight polygon sides.
  - Concentration, stages, ridging and floe size therefore change gradually, and so do the Egg Code, RIO and attainable speed.
  - The flaw lead keeps a sharper 0.4 nm edge, and fast ice a sharp but irregular one.
  - An old-ice tongue from an ice-chart update fades in over ≤ 0.3 nm.
  - The chart draws the ice layers interpolated at 4 px per cell (2 px while playing) with smooth vector regime boundaries (smoothed indicator fields, marching squares).
- **Ice**: material (Lagrangian-origin) description on a 0.2 nm grid.
  - Concentration = C₀(origin) · J, with d(ln J)/dt = −div u.
  - Above 10/10, new ice rafts first and the rest becomes ridges. Ridged tenths = initial + 6 × added equivalent thickness (m).
  - Pressure from the convergence rate in ≥ 9.5/10 ice: 0.03 / 0.07 / 0.15 h⁻¹ for slight / moderate / severe.
  - New-ice skim rate 0.035 h⁻¹ °C⁻¹ × shelter (C̄/10)².
- **Ship (fictional MV Polar Tern, PC5)**: attainable speed v = 15·exp(−k·h_eq), with k chosen so that v(h_cap) = 3 kn (h_cap per ice class in `tables.mjs`). The equivalent thickness h_eq uses:
  - the concentration-weighted thickness × (Ct/10)³,
  - a broken-ice factor per floe size,
  - a ridge term,
  - pressure, which reduces speed by 22 % per level.

  Beset when the attainable speed stays below 0.5 kn for 30 s.
- **Safe speed**: the ship must stop (30 s reaction + crash stop 0.0038 nm/kn², shorter in ice) inside the growler warning range. That range = max(radar assured range, 0.9 × lookout range). The lookout sees a growler at 1 nm, less in swell, never beyond visibility.
- **Radar**: calm-sea detection ranges per target size and band. Sea clutter = base + k·sea state, damped by ice. In-clutter detection probability for growlers and bergy bits is 0.12 (X) / 0.25 (S), × 2.2 in ice mode. Icing loss → range × 10^(−dB/40).
- **PWOM stand-off**: growler 0.25, bergy bit 0.3, small 0.5, medium 0.8, large 1.0, very large 1.5 nm, + half the berg length + 0.1 nm uncertainty.
- **Icebreaker escort**: PC2, 16 kn open water, 15 min dispatch, escort ≤ 8 kn, gap 0.4 nm. A fresh channel holds 45 % of the ice as brash and closes at 0.3 h⁻¹ + 1.5 h⁻¹ per pressure level. Only severe pressure blocks her.
- **POLARIS level debounce**: a new level must hold for 3 rule cycles (30 s). An ice regime is an area, not a cell edge.

Exact (not assumed): POLARIS Tables 1.1–1.4 (MSC.1/Circ.1519), Egg Code stage/form codes, IIP iceberg size
classes, Overland spray-icing classes, gyro speed-error formula, Polar Code chapter 9 requirements.

**Synthetic training simulator — not for navigation.**
