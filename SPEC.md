# POLARIS polar navigation simulator — shared contract (engine ↔ UI ↔ 3D ↔ radar)

Plain ES modules, no build step, no dependencies, no network. Runs from `python3 -m http.server` in the repo root
and the engine also runs headless in Node ≥ 20 (`node run_all.mjs`, `node --test`). Deterministic (seeded PRNG only).

| File | Role |
|---|---|
| `tables.mjs` | Every lookup table with its source: POLARIS RIV Tables 1.3/1.4, RIO criteria 1.1, speed limits 1.2, Egg Code stage/form codes, WMO colours, iceberg sizes, radar ranges, ice capability, spray icing, Polar Code checks |
| `eggcode.mjs` | Automatic Egg Code from partial concentrations; POLARIS RIO (observed / conservative / from the Egg alone) |
| `world.mjs` | Synthetic geography from `chart.json`: land / glacier mask, terrain, bathymetry, distance to land, lat/lon |
| `ice.mjs` | Ice field: regimes, drift, deformation (ridging, leads, pressure), new-ice growth |
| `radar.mjs` | X/S-band detection model, clutter, antenna icing, ARPA tracking (engine side, no DOM) |
| `route.mjs` | A* ice routing + line-of-sight smoothing, polyline helpers |
| `engine.mjs` | `createSim` — environment, triggers, icebergs, ship, Polar ANS rules R1–R15, state |
| `ui.mjs`, `index.html`, `style.css` | 2D ice chart (ECDIS-like), panels, scenario picker, custom trigger editor, playback |
| `view3d.mjs` | 3D view (WebGL1, hand-written, no library) |
| `radarview.mjs` | Ice-navigation radar PPI (canvas 2D) |
| `scenarios.json` | Scenario table (T_sim + triggers) |
| `run_all.mjs` | Headless batch → `out/all_scenarios.{md,csv}` |
| `test_engine.mjs` | `node --test` |

## 1. Coordinates and units
Engine space is **nautical miles**: `x` east, `y` north, origin = SW corner of the area (`chart.json → width_nm × height_nm`).
Grid cell = `chart.cell_nm` (0.2 nm), cell `i = iy * nx + ix`, centre `((ix + .5) cell, (iy + .5) cell)`.
Speeds in knots, bearings true degrees (0 = north, clockwise), time `t` = seconds after `chart.start_utc` (06:00 UTC).
Latitude `world.lat(y)`, longitude `world.lon(x, y)` (local plane at 79.75° N; 80° N is at y = 15 nm).

## 2. Engine API
```js
import { createSim, loadScenarios, TRIGGER_TYPES, ICE_CLASSES, fmtClock } from './engine.mjs';
const sim = createSim(chart, scenario /* {no?, tsim_s, triggers:[...], ship?:{ice_class}} */, { seed: 1, iceClass: 'PC5' });
sim.step(dt_s); sim.runUntil(t_s); sim.reset();   // 1 s internal ticks; returns sim.state
sim.world   // static: nx, ny, cell, N, width, height, land (Uint8 0 sea / 1 rock / 2 glacier), elev (m), depth (m),
            // distLand (nm), glacierFronts, islands, lat(y), lon(x,y), index(x,y), isLand, depthAt, inside
sim.ice     // live ice field (mutated in place; `ice.version` increments on every change):
            // conc (Float32 N*NT, tenths per POLARIS type), ct, hEq (m), ridged (tenths), sail (m),
            // pressure (Uint8 0..3), floe (Uint8 index into FORM_CODES), regime (Uint8 index into ice.regimes),
            // fast (Uint8), ox/oy (material origin of the ice at each cell, nm; < -1e5 = no material),
            // u/v (drift kn), div/shear (1/h), regimes [{id,name,...}], sample(x,y), concAt(x,y)
sim.planPath, sim.plan, sim.ship (ship particulars), sim.clock(t), sim.safetyDepthM
```
`TRIGGER_TYPES = [{type, label, fields:[{key,label,min,max,step,default,options?}]}]` — the UI builds the editor from it.

## 3. State (`sim.state`, rebuilt after every step)
```
t, clock "HH:MM:SS", status "TRANSIT"|"REDUCED"|"ESCORT"|"HOLD"|"BESET"|"ARRIVED", leg, legName, lat, lon,
ship {x,y,hdg,cog,sog,stw,vOrder,vAtt,vPlan,xte,beset,loaNm,beamNm,iceClass,name},
route [{name,x,y}] (passage plan), activePath [{x,y}] (current route incl. re-routes), pathAlong, remainNm, eta, etaS,
detours, lastDetour {t, reason, path}, lookahead {path:[{x,y}], lengthNm, minRio, minLevel, firstElevatedNm,
  firstSpecialNm, obstruction {type,text,distNm,x,y}|null},
track [{x,y,t}] (every 10 s),
env {windKn, windDir (from), currentKn, currentDir (to), airC, seaC, visNm, seaState, snowMmH, daylight24h,
  decayConfirmed, iceChartAgeH},
iceOwn {conc[NT], egg, regimeName, ct, hEq, ridged, sail, pressure, pressureLabel, floe, fast, drift{u,v,kn,dir}},
polaris {rio, level "NORMAL"|"ELEVATED"|"SPECIAL", iceClass, table "1.3"|"1.4", conservative, confirmed,
  speedLimitKn, terms:[{key,label,c,riv,product}]}, polarisChart (same, computed from the Egg Code alone),
regimes [{idx,id,name,fast,areaNm2,labelX,labelY,egg,rio,level,ridged,sail,pressureMax,conc}],
iceVersion, rioGrid (Float32 N: regime-scale RIO for the own ice class, NaN on land), intrusionPoly,
bergs [{id,size,label,x,y,h,len,draft,grounded,known,origin,vx,vy,standoffNm,hit,shape}]   // ground truth
radar {bands:{X,S:{seaClutterNm,lossDb,precipFactor,growlerNm,bergyBitNm}}, growlerAssuredNm, iceMode, primary,
  lossDb{X,S}, heaterOk, brgBiasDeg, tracked, targets:[{id,size,tracked,seen{X,S},pd{X,S},pos,vel,cpaNm,tcpaMin,rangeNm,brg}]},
heading {selected "gyro"|"gnss", gyroErr, gnssOk, trueHdg, gyro, gnss, speedErrDeg},
safeSpeed {vSafe, radarNm, visualNm, warnNm, stopNm}, icing {ppr, cls, key, cmh},
polarCode [{id, ref, text, status "OK"|"CAUTION"|"FAIL"|"N/A", detail}], impacts [{t,id,size,speed,severity,known}],
speedReasons [], alarms [{level,code,text,t,rule}], log [{t,clock,rule,level,text}],
icebreaker {name,cls,x,y,hdg,sog,stw,phase "DISPATCHED"|"TRANSIT"|"ESCORT"|"RELEASED",readyClock,distNm,rio,level,gapNm,path}|null,
icebreakerAvailable, channel [{x,y,f}] (f = fraction of the ice left in the channel), vessels [{id,size:"vessel",x,y,hdg,len,beam,h}],
escort (bool), profile [{d (nm ahead), rio, level, v (attainable kn), p (pressure)}],
triggerActive, fired, traceTsim [[step, rule, input, result, branch]] | null, arrived, arrivalT, arrivalClock
```
Egg object: `{ct, ctText "9+", iceFree, openWater, fast, stages:[{code "1.", label, c, cRaw, form, typeKeys}], so, sd, sdC, text}`.

## 4. Rules (Polar ANS) — every 10 s, or at once after an event
| Rule | What |
|---|---|
| R1 | Ice regime encountered (cells within 0.5 nm) → automatic Egg Code |
| R2 | POLARIS RIO = Σ C·RIV (+ open water × RIV_ice-free), Table 1.3 (1.4 only when decay is confirmed); without a confirmed observation (visibility < 1 nm) the conservative columns (MFY, heavy MY) are used; level per Table 1.1 |
| R3 | Look-ahead: 30-min run (≥ 2.5 nm) along the active route — min RIO, first elevated/special regime, obstruction (shallow ≤ safety depth, fast ice, RIO special, ice pressure ≥ moderate, iceberg stand-off disc at the predicted berg position) |
| R4 | Speed order = min(plan, Table 1.2 limit in / 1 nm before elevated ice, 3 kn special, safe speed R6, 4 kn inside 0.3 nm of a berg stand-off) |
| R5 | Attainable speed (h–v curve of the ice class) from the equivalent thickness; heavy-ice caution < 3 kn |
| R6 | Safe speed: stop (30 s reaction + crash stop, shorter in ice) inside the growler warning range = max(radar assured range, 0.9 × visibility) |
| R7 | Glacial ice (POLARIS 1.7): stand-off per size, ARPA CPA/TCPA, lookout reports unreported ice inside visibility |
| R8 | Obstruction ahead → A* detour to the first free point of the passage plan beyond it; once per episode try to avoid elevated-risk ice (POLARIS 1.4.5) if ≤ +25 % time; no route → HOLD 0.8 nm before it, Master, SCC, icebreaker |
| R9 | Ice pressure at the ship; beset (< 0.5 kn attainable for 30 s) |
| R10 | Speed above the POLARIS limit in elevated/special ice → hull ice-load alarm |
| R11 | Radar: ice mode (scan averaging), X/S primary band (clutter, snow, icing), antenna icing PC 9.3.2.1.3 |
| R12 | Heading sources: GNSS compass north of 80° N (PC 9.3.2.3), gyro/GNSS discrepancy > 1.5°, failure alarms (PC 9.3.2.2) |
| R13 | Spray icing (Overland PPR, open water only), Polar Service Temperature |
| R14 | Ice information age (PC 9.3.1), ice chart updates |
| R15 | Arrival within 0.3 nm of WP Last |
| R16 | Icebreaker escort (POLARIS 1.6): request on no-route / beset, transit, on-scene escort route (icebreaker capability), gap control 0.4 nm, channel ice for the escorted RIO (1.6.1), icebreaker RIO (1.6.2/1.6.3), release |

## 5. Views
`view3d.mjs`: `createView3D(canvas, {world, ice, chart})` → `{render(state), resize(), setCamera(mode), setViewShift(ndc), dispose()}`
(`setViewShift` = vertical lens shift; the UI lifts the picture by 0.34 NDC while the bridge console covers the lower third).
Bridge console (UI): in the 3D tab with the bridge camera, a second radar view and the chart renderer draw into the console
monitors (`#mini-radar`, `#mini-ecdis`); clicking a monitor selects the chart (following the ship) or radar tab.
`radarview.mjs`: `createRadarView(canvas, {world, ice, chart})` → `{render(state, nowMs), resize(), setRange(nm),
setBand('auto'|'X'|'S'), setOrientation('north'|'head'), setGain(0..1), setSea(0..1), setRain(0..1), setIceMode(bool|null), dispose()}`.
Both read `sim.world` / `sim.ice` / `sim.state` only (never mutate) and draw only while visible.
