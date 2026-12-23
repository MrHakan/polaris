# Polaris: contracts

How the simulation, the interface and the views fit together. Plain ES modules, no build step, no dependencies, no network
requests. The simulation runs in Node ≥ 20, in the page and in a worker, and is deterministic: a seeded generator is its
only source of chance, and the wall clock is never read.

`sim/` never imports from `app/`. Views read `sim.world`, `sim.ice` and `sim.state` and never write to them.

| Module | Role |
|---|---|
| `sim/index.mjs` | Public API |
| `sim/engine.mjs` | `createSim`: ticks, reset, snapshot and restore. Builds the context `ctx` that the modules below share; `ctx.S` is the mutable state of the run |
| `sim/rules.mjs`, `polarcode.mjs` | The rule cycle R1–R16 and the Polar Code checks |
| `sim/regimes.mjs`, `eggcode.mjs`, `tables.mjs` | Egg Codes and RIO per regime, for the ship and per cell; every published table with its source |
| `sim/ice.mjs` | Ice field: drift, deformation, ridging, leads, pressure, new ice |
| `sim/ship.mjs`, `performance.mjs`, `bergs.mjs`, `radar.mjs`, `escort.mjs`, `events.mjs` | Own ship, ship capability, glacial ice, sensors, icebreaker and channel, triggers |
| `sim/planner.mjs`, `route.mjs` | Look-ahead, cost grids and detours; A* and polyline helpers |
| `sim/state.mjs` | The published state (§3) |
| `sim/voyage.mjs` | Records a whole passage: samples and keyframes |
| `sim/world.mjs`, `clock.mjs`, `scenario.mjs`, `constants.mjs`, `journal.mjs`, `util.mjs` | Geography and noise, UTC clock, triggers and scenario rows, tuning parameters, log and alarms, helpers |

## 1. Coordinates and units
Engine space is **nautical miles**: `x` east, `y` north, origin = SW corner of the area (`chart.json → width_nm × height_nm`).
Grid cell = `chart.cell_nm` (0.2 nm), cell `i = iy * nx + ix`, centre `((ix + .5) cell, (iy + .5) cell)`.
Speeds in knots, bearings true degrees (0 = north, clockwise), time `t` = seconds after `chart.start_utc` (06:00 UTC).
Latitude `world.lat(y)`, longitude `world.lon(x, y)` (local plane at 79.75° N; 80° N is at y = 15 nm).

## 2. Engine API
```js
import { createSim, loadScenarios, TRIGGER_TYPES, ICE_CLASSES, fmtClock } from './sim/index.mjs';
const sim = createSim(chart, scenario /* {no?, tsim_s, triggers:[...], ship?:{ice_class}} */, { seed: 1, iceClass: 'PC5' });
sim.step(dt_s); sim.runUntil(t_s); sim.reset();   // 1 s internal ticks; returns sim.state
const key = sim.snapshot(); sim.restore(key);     // resume exactly there; structured-cloneable, reusable
sim.world   // static: nx, ny, cell, N, width, height, land (Uint8 0 sea / 1 rock / 2 glacier), elev (m), depth (m),
            // distLand (nm), glacierFronts, islands, lat(y), lon(x,y), index(x,y), isLand, depthAt, inside
sim.ice     // live ice field (mutated in place; `ice.version` counts the changes since the start, so equal versions of a run mean equal ice):
            // conc (Float32 N*NT, tenths per POLARIS type), ct, hEq (m), ridged (tenths), sail (m),
            // pressure (Uint8 0..3), floe (Uint8 index into FORM_CODES), regime (Uint8 index into ice.regimes),
            // fast (Uint8), ox/oy (material origin of the ice at each cell, nm; < -1e5 = no material),
            // u/v (drift kn), div (1/h), regimes [{id,name,...}], sample(x,y), concAt(x,y)
sim.planPath, sim.plan, sim.ship (ship particulars), sim.clock(t), sim.safetyDepthM
```
`sim/voyage.mjs`: `recordVoyage(chart, scenario, options)` yields `{t, done, sample, keyframe?, log?, arrivalT?, endS?}` once per
simulated minute, with a keyframe (a snapshot) every 5 min, until 10 min after arrival or the 9 h stop.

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
speedReasons [], speedLimits {plan, polaris|null, special|null, safe, berg|null, binding: null|"polaris"|"special"|"safe"|"berg"|"hold"|"arrived"} (kn),
nearestBerg {id, label, outsideNm}|null, holdReason string|null, alarms [{level,code,text,t,rule}], log [{t,clock,rule,level,text}],
icebreaker {name,cls,x,y,hdg,sog,stw,phase "DISPATCHED"|"TRANSIT"|"ESCORT"|"RELEASED",readyClock,distNm,rio,level,gapNm,path}|null,
icebreakerAvailable, channel [{x,y,f}] (f = fraction of the ice left in the channel), vessels [{id,size:"vessel",x,y,hdg,len,beam,h}],
escort (bool), profile [{d (nm ahead), rio, level, v (attainable kn), p (pressure)}],
triggerActive, fired, traceTsim [[step, rule, input, result, branch]] | null, arrived, arrivalT, arrivalClock
```
Egg object: `{ct, ctText "9+", iceFree, openWater, fast, stages:[{code "1.", label, c, cRaw, form, typeKeys}], so, sd, sdC, text}`.

## 4. Rules (Polar ANS), every 10 s or at once after an event
One function per rule in `sim/rules.mjs` (R16 in `sim/escort.mjs`). They run in the order of `SEQUENCE`: R1 R2 R3 R14 R13 R11 R12 R6
R7 R8 R9 R16 R5 R4 R10. Each may read what earlier rules left on the cycle object `c`.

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

## 5. Interface
**Model** (`app/model.mjs`). `createModel(chart, rows)` owns the scenario, the live `sim`/`state`, the recorded `voyage`
`{samples, keyframes, t, done, endS, arrivalT, log}` and playback. `load(scenario, {iceClass, at})`, `seek(t)`,
`setPlaying(on)`, `setSpeed(x)`, `advance(now)` once per frame. Events: `load`, `state {jump}`, `voyage`, `play`, `wait`.
`seek` restores the last keyframe before `t` and steps the rest. If `t` has not been recorded yet, it waits for the recorder
(`model.waiting`) instead of blocking the page.

**Recorder** (`app/recorder.mjs`, `recorder.worker.mjs`). Runs `recordVoyage` in a module worker and transfers keyframe
buffers; without workers it takes 22 ms slices on the main thread. The ice material (about 1 MB) is posted once per version.

**Words** (`app/order.mjs`). `readOrder(state)` → `{badge, tone, headline, why, next}`; `triggerText(trigger)`;
`voyageEvents(log)`. Pure functions, tested in `test/words.test.mjs`.

**Palettes.** `data-light="day|dusk|night"` on `<html>` switches the tokens in `app/css/tokens.css`. The chart canvas takes its
colours from `LIGHT` in `app/views/chart-raster.mjs`, which washes the standard WMO colours without changing their hue.
Magenta always means where this ship is going: route, ordered speed, playhead, and the controls that move her.

## 6. Views
- `views/chart.mjs`: `createChart(model)` → `{frame(), mini(canvas, rangeNm), follow(rangeNm), setMode(mode), refresh()}`. Raster layers in
  `chart-raster.mjs`, vector lines in `contour.mjs`.
- `views/radar.mjs`: controls and settings shared by the radar tab and the bridge monitor; the PPI itself is
  `ppi.mjs`: `createRadarView(canvas, {world, ice})` → `{render(state, nowMs), setRange, setBand, setOrientation, setGain, setSea, setRain, setIceMode, dispose}`.
- `views/outside.mjs`: cameras and the bridge console. The scene is `scene/scene3d.mjs`: `createView3D(canvas, {world, ice, chart})` →
  `{render(state), resize(), setCamera("chase"|"bridge"|"orbit"|"top"), setViewShift(ndc), dispose()}`. `setViewShift` lifts the
  picture while the console covers the lower third.

## 7. Links
`?sc=<row>` or `?custom=<json>`, `class=<ice class>`, `t=<seconds after 06:00>`, `tab=chart|radar|3d`, `cam=chase|bridge|orbit|top`,
`mode=chart|ct|sod|rio|natural`.
