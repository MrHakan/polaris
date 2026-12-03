// engine.mjs — POLARIS polar navigation simulator: pure simulation + decision rules (no DOM).
//
//   const sim = createSim(chart, scenario, { seed: 1, iceClass: "PC5" });
//   sim.step(dt_s); sim.runUntil(t_s); sim.reset(); sim.state; sim.world; sim.ice
//
// Every simulated second: environment ramps -> ice dynamics (every 120 s) -> icebergs -> radar scans/ARPA ->
// ship (attainable speed in ice, steering, drift) -> impacts. The Polar ANS rules R1–R15 run every 10 s, or at
// once after any event ("force"). Each output command is logged with its rule number.
//
// ASSUMPTIONS (README "# ASSUMPTION"): synthetic area; ice dynamics, ship h–v curve, radar ranges, stopping
// distance, PWOM stand-off distances and pressure thresholds are OWN illustrative models (tables.mjs).
// POLARIS (MSC.1/Circ.1519 Tables 1.1–1.4) and the Egg Code are implemented exactly.

import {
  ICE_CLASSES, ICE_TYPES, NT, TYPE_INDEX, BERG_SIZES, ICE_CAPABILITY_M, POLAR_CODE_CHECKS,
  rioLevel, elevatedSpeedLimit, sprayIcing, FORM_CODES, VISUAL_DET_NM
} from "./tables.mjs";
import { eggFromConcentrations, polarisRio, polarisRioFromEgg, rioRowFor } from "./eggcode.mjs";
import { buildWorld, makeRng, DEG, clamp, bearingOf, unitOf, hash2, fmtLat, fmtLon, NM_M } from "./world.mjs";
import { createIceField, ICE_STEP_S, PRESSURE_LABELS, equivalentThickness } from "./ice.mjs";
import { createRadar } from "./radar.mjs";
import { aStar, smoothPath, pathLength, pointAlong, projectOnPath } from "./route.mjs";

export { ICE_CLASSES, fmtLat, fmtLon };

export const RULE_PERIOD_S = 10;
export const LOOKAHEAD_MIN = 30;          // look-ahead run (min) along the active route
export const LOOKAHEAD_MIN_NM = 2.5;      // ... but at least this far
export const APPROACH_NM = 1.0;           // slow down before an elevated-risk regime this far ahead
export const ARRIVAL_NM = 0.3;
export const OWN_REGIME_NM = 0.5;         // radius of the "ice regime encountered" around the ship
const REPLAN_COOLDOWN_S = 60;
const HOLD_RETRY_S = 120;
const HOLD_BEFORE_NM = 0.8;               // stop this far before an obstruction when no route exists
export const REACTION_S = 30;             // detection -> engine order
export const STOP_K = 0.0038;             // crash-stop distance nm per kn² in open water (≈ 0.55 nm at 12 kn)
const ESCAPE_NM = 0.6;
const BERG_UNCERT_NM = 0.1;
const HEADING_DISC_DEG = 1.5;
const ICE_CHART_MAX_AGE_H = 12;
export const END_S = 9 * 3600;            // hard stop (15:00 UTC)

// Icebreaker escort (POLARIS 1.6) — OWN model parameters.
export const IB_FOLLOW_NM = 0.4;          // escorted ship keeps this gap behind the icebreaker
const IB_MEET_NM = 0.5;                   // icebreaker "on scene" distance
const IB_ESCORT_MAX_KN = 8;               // escort speed limit
const IB_REPLAN_S = 120;
export const CHANNEL_F0 = 0.45;           // fraction of the ice left in a fresh channel (broken, part pushed aside)
const CHANNEL_CLOSE_PER_H = 0.3;          // channel closing (fraction/h) without pressure, + 1.5/h per pressure level
const CHANNEL_HALFW_NM = 0.08;            // the ship uses channel ice within this distance of the channel line
const ESCORT_RELEASE_S = 300;             // escort released after the unescorted route has been clear this long

const field = (key, label, min, max, step, value, options) => ({
  key, label, min, max, step, default: value, ...(options ? { options } : {})
});

export const TRIGGER_TYPES = [
  {
    type: "wind", label: "Wind shift (ice drift / pressure)",
    fields: [field("to_kn", "Wind speed (kn)", 0, 60, 1, 28), field("dir", "Wind from (°T)", 0, 359, 1, 220)]
  },
  {
    type: "ice_intrusion", label: "Ice chart update: old-ice tongue",
    fields: [
      field("ice", "Ice type", 0, 0, 1, "hmy", ["hmy", "lmy", "sy", "tkfy", "mfy"]),
      field("conc", "Concentration (tenths)", 1, 10, 1, 7),
      field("ahead_nm", "Distance ahead on route (nm)", 0.5, 10, 0.1, 3),
      field("length_nm", "Length across track (nm)", 0.5, 12, 0.1, 5),
      field("width_nm", "Width along track (nm)", 0.2, 5, 0.1, 1.2)
    ]
  },
  {
    type: "calving", label: "Calving / berg break-up",
    fields: [field("source", "Source", 0, 0, 1, "nearest_berg", ["nearest_berg", "glacier"]),
      field("size", "New berg size (glacier)", 0, 0, 1, "large", ["small", "medium", "large", "very_large"]),
      field("growlers", "Growlers / bergy bits", 0, 20, 1, 8)]
  },
  {
    type: "growler", label: "Undetected growler ahead",
    fields: [field("ahead_nm", "Distance ahead (nm)", 0.3, 6, 0.1, 1.5),
      field("offset_nm", "Offset from track (nm, + = stbd)", -1, 1, 0.01, 0),
      field("size", "Size", 0, 0, 1, "growler", ["growler", "bergy_bit"])]
  },
  {
    type: "visibility", label: "Fog / snow",
    fields: [field("to_nm", "Visibility (nm)", 0.05, 20, 0.05, 0.3), field("snow_mmh", "Snowfall (mm/h)", 0, 10, 0.5, 0)]
  },
  { type: "sea_state", label: "Sea state (swell at the ice edge)", fields: [field("to", "Douglas sea state", 0, 9, 1, 5)] },
  {
    type: "antenna_icing", label: "Radar antenna icing (PC 9.3.2.1.3)",
    fields: [field("loss_db", "Icing loss (dB)", 0, 20, 0.5, 8), field("heater", "Anti-icing heater", 0, 0, 1, "failed", ["failed", "ok"])]
  },
  { type: "air_temp", label: "Air temperature", fields: [field("to_c", "Air temperature (°C)", -50, 5, 0.5, -32)] },
  {
    type: "ice_decay", label: "Ice decay confirmed (POLARIS Table 1.4)",
    fields: [field("confirmed", "Confirmed by ice navigator", 0, 0, 1, "yes", ["yes", "no"])]
  },
  {
    type: "icebreaker", label: "Icebreaker support (POLARIS 1.6)",
    fields: [field("available", "Icebreaker available", 0, 0, 1, "no", ["no", "yes"]),
      field("dispatch_min", "Dispatch delay (min)", 0, 240, 1, 15)]
  },
  {
    type: "heading_fault", label: "Heading sensor fault (PC 9.3.2.2/9.3.2.3)",
    fields: [field("source", "Failed source", 0, 0, 1, "gyro", ["gyro", "gnss_compass"]), field("err_deg", "Gyro error (°)", 0, 20, 0.1, 4)]
  }
];

const TRIGGER_DEFAULTS = new Map(TRIGGER_TYPES.map(t => [t.type, Object.fromEntries(t.fields.map(f => [f.key, f.default]))]));

// ---------------------------------------------------------------------------------------------------------
// Clock & scenarios
// ---------------------------------------------------------------------------------------------------------
export function parseStart(s = "06:00") {
  const m = /^(\d{1,2}):?(\d{2})$/.exec(String(s));
  if (!m) throw new RangeError(`Bad start time ${s}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

/** HH:MM:SS (UTC) of `t` seconds after the start time. */
export function fmtClock(t, start = "06:00") {
  const base = typeof start === "number" ? start : parseStart(start);
  const s = Math.round(base + Math.max(0, t)) % 86400;
  const p = v => String(v).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}

export function normalizeTrigger(tr) {
  if (!tr || !TRIGGER_DEFAULTS.has(tr.type)) throw new RangeError(`Unknown trigger type ${tr?.type}`);
  const def = TRIGGER_TYPES.find(t => t.type === tr.type);
  const out = { type: tr.type };
  for (const f of def.fields) {
    let v = tr[f.key] ?? f.default;
    if (f.options) {
      if (!f.options.includes(v)) throw new RangeError(`${tr.type}.${f.key}: ${v} not in ${f.options}`);
    } else {
      v = Number(v);
      if (!Number.isFinite(v)) throw new TypeError(`${tr.type}.${f.key} must be a number`);
      v = clamp(v, f.min, f.max);
    }
    out[f.key] = v;
  }
  return out;
}

export function normalizeScenario(sc = {}) {
  const tsim = Number(sc.tsim_s ?? 0);
  if (!Number.isFinite(tsim) || tsim < 0) throw new RangeError("tsim_s must be ≥ 0");
  return {
    no: sc.no ?? null, tsim_s: tsim, tsim: sc.tsim ?? null, text: sc.text ?? "",
    triggers: (sc.triggers ?? []).map(normalizeTrigger),
    ship: sc.ship ?? null
  };
}

export function loadScenarios(json) {
  const arr = typeof json === "string" ? JSON.parse(json) : json;
  if (!Array.isArray(arr)) throw new TypeError("scenarios must be an array");
  return arr.map(normalizeScenario);
}

// ---------------------------------------------------------------------------------------------------------
// Ship helpers (exported for tests / UI)
// ---------------------------------------------------------------------------------------------------------
/** Attainable speed (kn) in ice of equivalent thickness hEq (m) and pressure index P (OWN h–v curve). */
export function attainableSpeed(hEq, pressure, iceClass, vOw) {
  const hCap = ICE_CAPABILITY_M[iceClass];
  const k = Math.log(vOw / 3) / hCap;
  return vOw * Math.exp(-k * Math.max(0, hEq)) * (1 - 0.22 * clamp(pressure, 0, 3));
}

/** Stopping distance (nm): reaction run + crash stop, shortened in ice. */
export function stoppingDistance(v, ct = 0) {
  return v * REACTION_S / 3600 + STOP_K * (1 - 0.6 * clamp(ct, 0, 10) / 10) * v * v;
}

/** Highest speed (kn) that stops within `rangeNm` − 0.1 nm margin. */
export function safeSpeedFor(rangeNm, ct = 0) {
  const avail = rangeNm - 0.1;
  if (avail <= 0) return 0;
  const k = STOP_K * (1 - 0.6 * clamp(ct, 0, 10) / 10), b = REACTION_S / 3600;
  return (-b + Math.sqrt(b * b + 4 * k * avail)) / (2 * k);
}

/** Uncorrected gyro speed error (deg): tan δ = V cos C / (900 cos φ). */
export function gyroSpeedError(vKn, courseDeg, latDeg) {
  return Math.atan(vKn * Math.cos(courseDeg * DEG) / (900 * Math.cos(latDeg * DEG))) / DEG;
}

const segDist = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / L2, 0, 1) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};
/** Lookout detection range (nm) of an ice target of `size` in visibility `visNm` and sea state `ss`. */
export function visualRange(size, visNm, ss) {
  const small = size === "growler" || size === "bergy_bit";
  return Math.min(visNm, VISUAL_DET_NM[size] * (small ? Math.max(0.2, 1 - ss / 12) : 1));
}
const angDiff = (a, b) => ((a - b + 540) % 360) - 180;
const moveToward = (v, target, step) => v + clamp(target - v, -step, step);
const strHash = s => { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const r2 = v => Math.round(v * 100) / 100;
const pct = f => `${f >= 0 ? "+" : "−"}${Math.abs(Math.round(f * 100))} %`;
const r1 = v => Math.round(v * 10) / 10;

// ---------------------------------------------------------------------------------------------------------
// Simulation
// ---------------------------------------------------------------------------------------------------------
const worldCache = new WeakMap();

export function createSim(chart, scenarioInput = {}, options = {}) {
  let world = worldCache.get(chart);
  if (!world) { world = buildWorld(chart); worldCache.set(chart, world); }
  const scenario = normalizeScenario(scenarioInput);
  const seed = options.seed ?? 1;
  const iceClass = options.iceClass ?? scenario.ship?.ice_class ?? chart.ship.ice_class;
  if (!ICE_CLASSES.includes(iceClass)) throw new RangeError(`Unknown ice class ${iceClass}`);
  const SHIP = { ...chart.ship, ice_class: iceClass };
  const startSec = parseStart(chart.start_utc ?? "06:00");
  const clock = t => fmtClock(t, startSec);
  const ice = createIceField(world, chart);
  const radar = createRadar(seed);
  const plan = chart.route.waypoints.map(w => ({ ...w }));
  const planPath = plan.map(p => ({ x: p.x, y: p.y }));
  const planLen = pathLength(planPath);
  // Cumulative along-track distance of each planned waypoint.
  const wpAlong = [0];
  for (let k = 1; k < planPath.length; k++) wpAlong.push(wpAlong[k - 1] + Math.hypot(planPath[k].x - planPath[k - 1].x, planPath[k].y - planPath[k - 1].y));
  const SD = SHIP.draft_m + SHIP.min_ukc_m;   // safety depth (m): no tide in the model (OWN)
  const beamNm = SHIP.beam_m / NM_M, loaNm = SHIP.loa_m / NM_M;
  const vPlan = chart.route.plan_kn ?? SHIP.v_plan_kn;
  const regimeH = ice.regimes.find(r => r.id === "H")?.idx ?? null;
  const IB = chart.icebreaker ?? null;      // icebreaker on stand-by in the area (chart.json)

  let S;
  const sim = {
    world, ice, chart, scenario, ship: SHIP, clock, iceClass, planPath, plan, safetyDepthM: SD,
    step, runUntil, reset, state: null
  };

  // -------------------------------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------------------------------
  function makeBerg(id, size, x, y, origin, known) {
    const sz = BERG_SIZES[size];
    const h1 = hash2(strHash(id), 3, 41), h2 = hash2(strHash(id), 5, 43);
    const h = sz.h * (0.8 + 0.4 * h1), len = sz.len * (0.8 + 0.4 * h2);
    return {
      id, size, label: sz.label, x, y, h: r1(h), len: Math.round(len), draft: r1(h * sz.draftK),
      standoffNm: sz.standoffNm, known, origin, vx: 0, vy: 0, push: null, grounded: false, hit: false,
      seenVisual: false, shape: strHash(id) % 1000
    };
  }

  function reset() {
    ice.reset();
    radar.reset();
    const e0 = chart.env0;
    const wp0 = planPath[0], wp1 = planPath[1];
    S = {
      t: 0, force: true, rng: makeRng(seed * 101 + 3),
      env: {
        windKn: e0.wind_kn, windDir: e0.wind_dir, currentKn: e0.current_kn, currentDir: e0.current_dir,
        airC: e0.air_c, seaC: e0.sea_c, visNm: e0.vis_nm, seaState: e0.sea_state, snowMmH: e0.snow_mmh,
        daylight24h: e0.daylight_24h, iceChartAgeH0: e0.ice_chart_age_h, iceChartT: 0, decayConfirmed: false
      },
      ramps: [],
      ship: {
        x: wp0.x, y: wp0.y, hdg: bearingOf(wp1.x - wp0.x, wp1.y - wp0.y), stw: vPlan, vOrder: vPlan,
        vx: 0, vy: 0, sog: vPlan, cog: bearingOf(wp1.x - wp0.x, wp1.y - wp0.y), vAtt: SHIP.v_ow_kn, besetN: 0, beset: false, xte: 0, along: 0
      },
      path: planPath.map(p => ({ ...p })), pathSeg: 0, pathAlong: 0, detours: [], replanT: -Infinity,
      lastObsKey: null, hold: null, holdT: null, noPathAhead: null,
      arrived: false, arrivalT: null,
      bergs: chart.bergs.map(b => makeBerg(b.id, b.size, b.x, b.y, "ice chart", true)),
      track: [{ x: wp0.x, y: wp0.y, t: 0 }],
      alarms: new Map(), log: [], fired: false,
      rioGrid: new Float32Array(world.N), rioKey: "", regimes: [], regimesVersion: -1,
      own: null, polaris: null, polarisChart: null, ahead: null, radar: null,
      iceMode: true, band: "X", vSafeHist: [], levelSince: 0, heading: { gyroFault: false, gyroBias: 0, gnssOk: Boolean(SHIP.gnss_compass), selected: "gyro" },
      lossDb: { X: 0, S: 0 }, lossTarget: 0, heaterOk: true,
      impacts: [], traceTsim: null, tracing: null, speedReasons: [], vSafe: null, safe: null,
      episodes: new Set(), lastLevel: null, elevatedTried: false, polarCode: [], icing: null,
      lastEgg: "", triggerActive: false, lookPath: [],
      ib: null, ibAvail: Boolean(IB), ibDispatchMin: IB?.dispatch_min ?? 15, channel: [], chanGrid: new Map(), escort: null, profile: []
    };
    ice.step(1e-6, iceEnv());   // velocity field + derived fields at t = 0 (dt ≈ 0: no motion)
    ice.t = 0; ice.lastStepT = 0;
    onIceUpdate();
    S.own = ownRegime();
    radarUpdate();
    S.force = true;
    rules();
    publish();
    return sim.state;
  }

  const iceEnv = () => ({ windKn: S.env.windKn, windDir: S.env.windDir, currentKn: S.env.currentKn, currentDir: S.env.currentDir, airC: S.env.airC });

  // -------------------------------------------------------------------------------------------------
  // Logging & alarms
  // -------------------------------------------------------------------------------------------------
  function log(rule, level, text) {
    S.log.push({ t: S.t, clock: clock(S.t), rule, level, text });
  }
  function once(key, rule, level, text) {
    if (S.episodes.has(key)) return false;
    S.episodes.add(key);
    log(rule, level, text);
    return true;
  }
  const endEpisode = key => S.episodes.delete(key);
  function setAlarm(code, level, text, rule) {
    const a = S.alarms.get(code);
    if (a && a.level === level && a.text === text) return;
    if (!a || a.level !== level) log(rule, level, `${level}: ${text}`);
    S.alarms.set(code, { ...a, level, code, text, t: a?.t ?? S.t, rule });
  }
  function clearAlarm(code, rule, text) {
    if (!S.alarms.has(code)) return;
    S.alarms.delete(code);
    if (text) log(rule, "INFO", text);
  }
  function trace(rule, input, result, branch) {
    if (S.tracing) S.tracing.push([S.tracing.length + 1, rule, input, result, branch]);
  }

  // -------------------------------------------------------------------------------------------------
  // Triggers & environment
  // -------------------------------------------------------------------------------------------------
  function ramp(key, to, dur) {
    S.ramps = S.ramps.filter(r => r.key !== key);
    S.ramps.push({ key, from: S.env[key], to, t0: S.t, dur: Math.max(1, dur) });
  }

  function fireTriggers() {
    S.fired = true;
    S.triggerActive = scenario.triggers.length > 0;
    for (const tr of scenario.triggers) {
      log("T", "INFO", `TRIGGER ${describeTrigger(tr)}`);
      switch (tr.type) {
        case "wind": ramp("windKn", tr.to_kn, 600); ramp("windDir", tr.dir, 600); break;
        case "visibility": ramp("visNm", tr.to_nm, 60); ramp("snowMmH", tr.snow_mmh, 120); break;   // fog bank rolls in
        case "sea_state": ramp("seaState", tr.to, 120); break;
        case "air_temp": ramp("airC", tr.to_c, 600); break;
        case "ice_decay": S.env.decayConfirmed = tr.confirmed === "yes"; break;
        case "icebreaker":
          S.ibAvail = Boolean(IB) && tr.available === "yes"; S.ibDispatchMin = tr.dispatch_min;
          if (!S.ibAvail && S.ib && S.ib.phase !== "ESCORT") { log(16, "CAUTION", `ICEBREAKER ${S.ib.name} RECALLED — not available`); S.ib = null; }
          break;
        case "antenna_icing": S.lossTarget = tr.loss_db; S.heaterOk = tr.heater === "ok"; break;
        case "heading_fault":
          if (tr.source === "gyro") { S.heading.gyroFault = true; S.heading.gyroBiasTarget = tr.err_deg; }
          else S.heading.gnssOk = false;
          break;
        case "ice_intrusion": applyIntrusion(tr); break;
        case "calving": applyCalving(tr); break;
        case "growler": applyGrowler(tr); break;
        default: break;
      }
    }
    S.force = true;
  }

  function applyIntrusion(tr) {
    // Tongue centred on the active route `ahead_nm` ahead of the ship, long axis across the track.
    const proj = projectOnPath(S.path, S.ship, S.pathSeg);
    const c = pointAlong(S.path, proj.along + tr.ahead_nm);
    const c2 = pointAlong(S.path, proj.along + tr.ahead_nm + 0.1);
    const crs = bearingOf(c2.x - c.x, c2.y - c.y);
    const along = unitOf(crs), across = unitOf(crs + 90);
    const poly = [];
    const n = 36, a = tr.length_nm / 2, b = tr.width_nm / 2;
    for (let k = 0; k < n; k++) {
      const th = 2 * Math.PI * k / n;
      // Superellipse (squarish tongue), slightly irregular edge.
      const ct = Math.cos(th), st = Math.sin(th);
      const ex = Math.sign(ct) * Math.pow(Math.abs(ct), 0.6), ey = Math.sign(st) * Math.pow(Math.abs(st), 0.6);
      const wob = 1 + 0.12 * Math.sin(5 * th + 1.3) + 0.06 * Math.sin(11 * th);
      const u = a * ex * wob, w = b * ey * wob;
      poly.push([c.x + across.x * u + along.x * w, c.y + across.y * u + along.y * w]);
    }
    const nCells = ice.applyIntrusion(poly, tr.ice, tr.conc, "5", 3.5, 1.8, regimeH, Math.min(0.3, tr.width_nm / 4));
    S.env.iceChartT = S.t;
    S.intrusionPoly = poly;
    onIceUpdate();
    log(14, "INFO", `ICE CHART RECEIVED: ${ICE_TYPES[TYPE_INDEX[tr.ice]].label} ${tr.conc}/10 tongue ${tr.length_nm}×${tr.width_nm} nm, ${tr.ahead_nm} nm ahead (${nCells} cells)`);
  }

  function applyCalving(tr) {
    const k = S.bergs.filter(b => b.origin === "calving").length;
    let px, py, dir, parent = null;
    if (tr.source === "nearest_berg") {
      // Break-up of the medium-or-larger berg nearest to the route ahead (within 8 nm along it).
      const proj = projectOnPath(S.path, S.ship, S.pathSeg);
      let bd = Infinity;
      for (const b of S.bergs) {
        if (!["medium", "large", "very_large"].includes(b.size)) continue;
        const p = projectOnPath(S.path, b, S.pathSeg);
        if (!p || p.along < proj.along + 0.5 || p.along > proj.along + 8) continue;
        if (p.dist < bd) { bd = p.dist; parent = b; }
      }
      if (!parent) parent = S.bergs.find(b => b.size !== "growler" && b.size !== "bergy_bit");
      px = parent.x; py = parent.y;
      // Pieces drift towards the route (the side the berg faces the ship's track).
      const p = projectOnPath(S.path, parent, S.pathSeg);
      const L = Math.hypot(p.x - px, p.y - py) || 1;
      dir = { x: (p.x - px) / L, y: (p.y - py) / L };
      log("T", "INFO", `${parent.label} ${parent.id} breaks up: ${tr.growlers} pieces (not reported)`);
    } else {
      const front = world.glacierFronts[0];
      if (!front || !front.cells.length) return;
      let best = front.cells[0], bd = Infinity;
      for (const [x, y] of front.cells) {
        const p = projectOnPath(S.path, { x, y }, S.pathSeg);
        if (p && p.dist < bd) { bd = p.dist; best = [x, y]; }
      }
      const out = { x: best[0] - front.x, y: best[1] - front.y };
      const L = Math.hypot(out.x, out.y) || 1;
      dir = { x: out.x / L, y: out.y / L };
      const big = makeBerg(`C${k + 1}`, tr.size, best[0] + dir.x * 0.15, best[1] + dir.y * 0.15, "calving", false);
      big.push = { x: dir.x * 0.5, y: dir.y * 0.5, t0: S.t };
      S.bergs.push(big);
      px = big.x; py = big.y;
    }
    const rr = parent ? (parent.len / 2) / NM_M + 0.05 : 0.1;
    for (let j = 0; j < tr.growlers; j++) {
      const a = 2 * Math.PI * S.rng(), r = rr + 0.35 * S.rng();
      const size = S.rng() < 0.35 ? "bergy_bit" : "growler";
      const g = makeBerg(`C${k + 1}g${j + 1}`, size, px + Math.cos(a) * r + dir.x * r, py + Math.sin(a) * r + dir.y * r, "calving", false);
      const sp0 = 0.3 + 0.5 * S.rng();
      g.push = { x: dir.x * sp0, y: dir.y * sp0, t0: S.t };
      if (!world.isLand(g.x, g.y)) S.bergs.push(g);
    }
  }

  function applyGrowler(tr) {
    const proj = projectOnPath(S.path, S.ship, S.pathSeg);
    const p = pointAlong(S.path, proj.along + tr.ahead_nm);
    const q = pointAlong(S.path, proj.along + tr.ahead_nm + 0.05);
    const right = unitOf(bearingOf(q.x - p.x, q.y - p.y) + 90);
    const k = S.bergs.filter(b => b.origin === "hidden").length;
    S.bergs.push(makeBerg(`X${k + 1}`, tr.size, p.x + right.x * tr.offset_nm, p.y + right.y * tr.offset_nm, "not reported", false));
  }

  function envStep() {
    for (const r of S.ramps) {
      const f = clamp((S.t - r.t0) / r.dur, 0, 1);
      S.env[r.key] = r.key === "windDir"
        ? (r.from + angDiff(r.to, r.from) * f + 360) % 360
        : r.from + (r.to - r.from) * f;
    }
    S.ramps = S.ramps.filter(r => S.t - r.t0 < r.dur);
    // Antenna ice accretion: towards the trigger loss with the heater failed, ≈0 with the heater working.
    const target = S.heaterOk ? Math.min(0.5, S.lossTarget * 0.05) : S.lossTarget;
    for (const b of ["X", "S"]) {
      const tgt = b === "S" ? target * 0.75 : target;      // larger S-band aperture: less relative loss
      S.lossDb[b] = moveToward(S.lossDb[b], tgt, (S.heaterOk ? 1.0 : 0.6) / 60);
    }
    if (S.heading.gyroFault) S.heading.gyroBias = moveToward(S.heading.gyroBias, S.heading.gyroBiasTarget, 2 / 60);
  }

  // -------------------------------------------------------------------------------------------------
  // Ice derived products (regime Egg Codes, RIO grid)
  // -------------------------------------------------------------------------------------------------
  function polarisOpts() {
    const confirmed = S.env.visNm >= 1 && (S.env.daylight24h || SHIP.searchlights >= 2);
    return { decayed: Boolean(S.env.decayConfirmed), conservative: !confirmed, confirmed };
  }

  function ensureRioGrid() {
    const o = polarisOpts();
    const key = `${ice.version}|${o.decayed}|${o.conservative}`;
    if (key === S.rioKey) return;
    S.rioKey = key;
    const row = rioRowFor(iceClass, o.decayed, o.conservative);
    const N = world.N, raw = new Float32Array(N), tmp = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (world.land[i]) { raw[i] = NaN; continue; }
      let r = 0, tot = 0;
      for (let k = 0; k < NT; k++) { const c = ice.conc[i * NT + k]; r += c * row[k + 1]; tot += c; }
      raw[i] = r + Math.max(0, 10 - tot) * row[0];
    }
    // Regime scale: 5×5 box mean over sea cells (an ice regime is an area, not a cell).
    boxMean(raw, tmp, world.nx, world.ny, 2, true);
    boxMean(tmp, S.rioGrid, world.nx, world.ny, 2, false);
  }

  function onIceUpdate() {
    const o = polarisOpts();
    const stats = ice.regimeStats();
    const bergsIn = (st) => S.bergs.some(b => ice.regime[world.index(b.x, b.y)] === st.idx);
    S.regimes = stats.map(st => {
      const egg = eggFromConcentrations(st.conc, { forms: st.forms, fast: st.fast, bergs: bergsIn(st) });
      const rio = polarisRio(st.conc, iceClass, o);
      // Label point: the regime cell nearest the centroid.
      let lx = st.cx, ly = st.cy, bd = Infinity;
      for (let i = 0; i < world.N; i += 3) {
        if (ice.regime[i] !== st.idx || world.land[i]) continue;
        const x = (i % world.nx + 0.5) * world.cell, y = (Math.floor(i / world.nx) + 0.5) * world.cell;
        const d = (x - st.cx) ** 2 + (y - st.cy) ** 2;
        if (d < bd) { bd = d; lx = x; ly = y; }
      }
      return {
        idx: st.idx, id: st.id, name: st.name, fast: st.fast, areaNm2: r2(st.areaNm2), labelX: lx, labelY: ly,
        egg, rio: rio.rio, level: rio.level, ridged: r1(st.ridged), sail: r1(st.sail), pressureMax: st.pressureMax,
        conc: st.conc.map(r2)
      };
    });
    S.regimesVersion = ice.version;
    S.force = true;
  }

  // -------------------------------------------------------------------------------------------------
  // Icebergs
  // -------------------------------------------------------------------------------------------------
  function bergStep(dt) {
    const wTo = unitOf(S.env.windDir + 180), W = S.env.windKn;
    const cu = S.env.currentKn * Math.sin(S.env.currentDir * DEG), cv = S.env.currentKn * Math.cos(S.env.currentDir * DEG);
    for (const b of S.bergs) {
      const depth = world.depthAt(b.x, b.y);
      b.grounded = world.isLand(b.x, b.y) || b.draft > depth;
      if (b.grounded) { b.vx = 0; b.vy = 0; continue; }
      const sz = BERG_SIZES[b.size];
      let vx = cu + sz.windK * W * wTo.x, vy = cv + sz.windK * W * wTo.y;
      const i = world.index(b.x, b.y);
      const ct = i >= 0 ? ice.ct[i] : 0;
      if (ct > 7 && i >= 0) {                     // pack drags small and medium ice along
        const w = Math.min(1, (ct - 7) / 3) * (b.size === "large" || b.size === "very_large" ? 0.4 : 0.8);
        vx += (ice.u[i] - vx) * w; vy += (ice.v[i] - vy) * w;
      }
      if (b.push) {
        const f = Math.exp(-(S.t - b.push.t0) / 1200);
        vx += b.push.x * f; vy += b.push.y * f;
      }
      const nx = b.x + vx * dt / 3600, ny = b.y + vy * dt / 3600;
      if (world.isLand(nx, ny) || !world.inside(nx, ny)) { b.vx = 0; b.vy = 0; continue; }
      b.x = nx; b.y = ny; b.vx = vx; b.vy = vy;
    }
  }

  // -------------------------------------------------------------------------------------------------
  // Ship
  // -------------------------------------------------------------------------------------------------
  function shipLat() { return world.lat(S.ship.y); }

  function selectedHeadingError() {
    const h = S.heading;
    const sp = S.ship;
    // Normal gyro: speed/latitude corrected (residual 0.2°). Faulted: corrections frozen + bias.
    const gyroErr = (h.gyroFault ? h.gyroBias + gyroSpeedError(sp.stw, sp.hdg, shipLat()) : 0.2) - (h.manualCorr ?? 0);
    h.gyroErr = gyroErr;
    h.gnssErr = h.gnssOk ? 0.1 : NaN;
    return h.selected === "gnss" ? h.gnssErr : gyroErr;
  }

  function shipStep(dt) {
    const sp = S.ship;
    const i = world.index(sp.x, sp.y);
    let at = ice.sample(sp.x, sp.y);
    const chanF = S.channel.length ? channelFactorAt(sp.x, sp.y) : null;
    if (chanF !== null) at = channelIce(at, chanF);            // in the icebreaker's channel
    sp.ice = at;
    sp.vAtt = attainableSpeed(at.hEq, at.pressure, iceClass, SHIP.v_ow_kn);
    // Beset: cannot make way (< 0.5 kn) for 30 s; released when > 1.5 kn attainable.
    if (sp.beset) { if (sp.vAtt > 1.5) sp.beset = false; }
    else if (!S.arrived && sp.vOrder > 0 && sp.vAtt < 0.5) { if (++sp.besetN >= 30) sp.beset = true; }
    else sp.besetN = 0;

    const stopped = S.arrived || sp.beset || S.hold;
    let target = stopped ? 0 : Math.min(sp.vOrder, sp.vAtt);
    if (S.escort && S.ib) {
      // Escort: keep the gap behind the icebreaker (never overtake into unbroken ice).
      const gap = S.escort.gap ?? 0;
      const vFollow = gap < IB_FOLLOW_NM - 0.15 ? 0 : clamp(S.ib.sog + 4 * (gap - IB_FOLLOW_NM), 0, vPlan);
      target = Math.min(target, vFollow);
      sp.vFollow = vFollow;
    } else sp.vFollow = null;
    const down = sp.vAtt < sp.stw - 0.05 ? 6 : SHIP.decel_kn_min;   // ice brakes the ship quickly
    sp.stw = target >= sp.stw ? moveToward(sp.stw, target, SHIP.accel_kn_min / 60 * dt) : moveToward(sp.stw, target, down / 60 * dt);

    const ct = at.ct;
    const herr = selectedHeadingError();
    S.heading.err = herr;
    if (!S.arrived && !sp.beset) {
      const proj = projectOnPath(S.path, sp, S.pathSeg);
      S.pathSeg = proj.seg; S.pathAlong = proj.along; sp.xte = proj.xte;
      const la = pointAlong(S.path, proj.along + Math.max(0.3, sp.stw * 100 / 3600));
      const desCog = bearingOf(la.x - sp.x, la.y - sp.y);
      // Drift (current in open water, ice drift in pack) → crab angle so the ground track holds the course.
      const dvx = S.env.currentKn * Math.sin(S.env.currentDir * DEG) * (1 - ct / 10) + at.u * (ct / 10) * 0.6;
      const dvy = S.env.currentKn * Math.cos(S.env.currentDir * DEG) * (1 - ct / 10) + at.v * (ct / 10) * 0.6;
      const dir = unitOf(desCog);
      const cross = dvx * dir.y - dvy * dir.x;   // drift component to port(-)/stbd(+)
      const crab = sp.stw > 0.5 ? Math.asin(clamp(cross / sp.stw, -0.6, 0.6)) / DEG : 0;
      // The autopilot holds the *indicated* heading; the true heading is off by the sensor error.
      const desHdg = desCog + crab - (Number.isFinite(herr) ? herr : 0);
      const rot = SHIP.rot_deg_min / 60 * (1 - 0.5 * ct / 10) * (sp.stw < 1 ? 0.3 : 1) * dt;
      sp.hdg = (sp.hdg + clamp(angDiff(desHdg, sp.hdg), -rot, rot) + 360) % 360;
    }
    let vx, vy;
    if (sp.beset) { vx = at.u; vy = at.v; }
    else {
      const h = unitOf(sp.hdg);
      vx = sp.stw * h.x + S.env.currentKn * Math.sin(S.env.currentDir * DEG) * (1 - ct / 10) + at.u * (ct / 10) * 0.6;
      vy = sp.stw * h.y + S.env.currentKn * Math.cos(S.env.currentDir * DEG) * (1 - ct / 10) + at.v * (ct / 10) * 0.6;
      if (stopped && !sp.beset) { vx *= 0.3; vy *= 0.3; }
    }
    const nx = sp.x + vx * dt / 3600, ny = sp.y + vy * dt / 3600;
    if (world.isLand(nx, ny) || world.depthAt(nx, ny) < SHIP.draft_m) {
      // Touching bottom: stop the ship, alarm, hold (never expected — routes keep 0.2 nm clearance).
      if (!S.hold) {
        S.hold = "grounding"; S.holdT = S.t;
        setAlarm("GROUNDING", "ALARM", `GROUNDING at depth ${world.depthAt(nx, ny).toFixed(1)} m — STOP, damage control`, 8);
        log(8, "ALARM", "CALL MASTER"); log(8, "ALARM", "INFORM SCC: grounding");
      }
      sp.stw = 0;
    } else { sp.x = nx; sp.y = ny; }
    sp.vx = vx; sp.vy = vy;
    sp.sog = Math.hypot(vx, vy); sp.cog = bearingOf(vx, vy);
    if (S.t % 10 === 0) S.track.push({ x: sp.x, y: sp.y, t: S.t });

    // Arrival.
    if (!S.arrived) {
      const end = S.path[S.path.length - 1];
      if (Math.hypot(end.x - sp.x, end.y - sp.y) <= ARRIVAL_NM) {
        S.arrived = true; S.arrivalT = S.t;
        log(15, "INFO", `ARRIVED ${plan[plan.length - 1].name} ${clock(S.t)} — STOP, handover to berthing/ice pilot`);
        S.force = true;
      }
    }
    void i;
  }

  function impactStep() {
    const sp = S.ship;
    for (const b of S.bergs) {
      if (b.hit) continue;
      const rNm = (b.len / 2) / NM_M + beamNm / 2;
      // Ship modelled as a segment along the heading (LOA).
      const h = unitOf(sp.hdg);
      const ax = sp.x - h.x * loaNm / 2, ay = sp.y - h.y * loaNm / 2, bx = sp.x + h.x * loaNm / 2, by = sp.y + h.y * loaNm / 2;
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const tt = clamp(((b.x - ax) * dx + (b.y - ay) * dy) / L2, 0, 1);
      const d = Math.hypot(b.x - (ax + tt * dx), b.y - (ay + tt * dy));
      if (d > rNm) continue;
      b.hit = true;
      const v = sp.stw;
      const sev = b.size === "growler" || b.size === "bergy_bit"
        ? (v < 3 ? "MINOR" : v < 6 ? "MODERATE" : "SEVERE")
        : "SEVERE";
      S.impacts.push({ t: S.t, id: b.id, size: b.size, speed: r2(v), severity: sev, known: b.known });
      const lvl = sev === "MINOR" ? "CAUTION" : "ALARM";
      setAlarm(`IMPACT_${b.id}`, lvl, `ICE IMPACT ${b.label} ${b.id} at ${v.toFixed(1)} kn — ${sev}${sev !== "MINOR" ? ": hull inspection, sound tanks" : ""}`, 7);
      if (sev !== "MINOR") { log(7, "ALARM", "CALL MASTER"); log(7, "ALARM", "INFORM SCC: ice impact"); }
      // A growler is pushed aside by the bow.
      const side = unitOf(sp.hdg + 90);
      b.x += side.x * 0.02; b.y += side.y * 0.02;
      S.force = true;
    }
  }

  // -------------------------------------------------------------------------------------------------
  // Rules
  // -------------------------------------------------------------------------------------------------
  function ownRegime() {
    const sp = S.ship, c = world.cell, R = OWN_REGIME_NM;
    // POLARIS 1.6.1: under escort the ice regime is the ice in the icebreaker's channel immediately ahead.
    const chanF = S.escort && S.channel.length ? channelFactorAt(sp.x, sp.y) : null;
    if (chanF !== null) {
      const at = S.ship.ice ?? channelIce(ice.sample(sp.x, sp.y), chanF);
      const conc = Array.from(at.conc);
      const forms = {};
      ICE_TYPES.forEach((t, k) => { if (conc[k] > 0) forms[t.key] = k === TYPE_INDEX.new ? "X" : "1"; });
      const egg = eggFromConcentrations(conc, { forms });
      return {
        conc: conc.map(r2), egg, regimeName: "Icebreaker channel", regimeIdx: null, channel: r2(chanF),
        ct: r2(conc.reduce((a, b2) => a + b2, 0)), ctPoint: r2(at.ct), hEq: r2(at.hEq), ridged: 0, sail: 0, pressure: at.pressure,
        pressureLabel: PRESSURE_LABELS[at.pressure], floe: "1", fast: false,
        drift: { u: r2(at.u), v: r2(at.v), kn: r2(Math.hypot(at.u, at.v)), dir: Math.round(bearingOf(at.u, at.v)) }
      };
    }
    const conc = new Float64Array(NT), formW = ICE_TYPES.map(() => ({})), regCount = new Map();
    let n = 0;
    const ix0 = Math.floor((sp.x - R) / c), ix1 = Math.floor((sp.x + R) / c);
    const iy0 = Math.floor((sp.y - R) / c), iy1 = Math.floor((sp.y + R) / c);
    for (let iy = iy0; iy <= iy1; iy++) for (let ix = ix0; ix <= ix1; ix++) {
      if (ix < 0 || iy < 0 || ix >= world.nx || iy >= world.ny) continue;
      const x = (ix + 0.5) * c, y = (iy + 0.5) * c;
      if (Math.hypot(x - sp.x, y - sp.y) > R) continue;
      const i = iy * world.nx + ix;
      if (world.land[i]) continue;
      n++;
      const f = FORM_CODES[ice.floe[i]].code;
      for (let k = 0; k < NT; k++) {
        const v = ice.conc[i * NT + k];
        if (!v) continue;
        conc[k] += v;
        const ff = k === TYPE_INDEX.new ? "X" : ice.fast[i] ? "8" : f === "X" && k <= TYPE_INDEX.gw ? "2" : f;
        formW[k][ff] = (formW[k][ff] ?? 0) + v;
      }
      regCount.set(ice.regime[i], (regCount.get(ice.regime[i]) ?? 0) + 1);
    }
    for (let k = 0; k < NT; k++) conc[k] = n ? conc[k] / n : 0;
    const forms = {};
    ICE_TYPES.forEach((t, k) => {
      let best = null, bw = 0;
      for (const [f, w] of Object.entries(formW[k])) if (w > bw) { bw = w; best = f; }
      if (best) forms[t.key] = best;
    });
    let reg = null, rc = 0;
    for (const [r, cnt] of regCount) if (cnt > rc) { rc = cnt; reg = r; }
    const regName = reg !== null && reg < ice.regimes.length ? ice.regimes[reg].name : "—";
    const at = S.ship.ice ?? ice.sample(sp.x, sp.y);
    const egg = eggFromConcentrations(Array.from(conc), { forms, fast: at.fast });
    return {
      conc: Array.from(conc, r2), egg, regimeName: regName, regimeIdx: reg,
      ct: r2(conc.reduce((a, b) => a + b, 0)), ctPoint: r2(at.ct), hEq: r2(at.hEq), ridged: r1(at.ridged), sail: r1(at.sail), pressure: at.pressure,
      pressureLabel: PRESSURE_LABELS[at.pressure], floe: at.floe, fast: at.fast,
      drift: { u: r2(at.u), v: r2(at.v), kn: r2(Math.hypot(at.u, at.v)), dir: Math.round(bearingOf(at.u, at.v)) }
    };
  }

  function knownBergTargets() {
    // Bergs the ANS knows: from the ice chart / reports, visual lookout (within visibility), or ARPA tracks.
    const out = [];
    for (const b of S.bergs) {
      const tr = radar.tracks.get(b.id);
      const tracked = tr?.tracked && tr.pos;
      if (!b.known && !tracked) continue;
      const x = tracked ? tr.pos.x : b.x, y = tracked ? tr.pos.y : b.y;
      const vx = tracked ? tr.vel.x : b.vx, vy = tracked ? tr.vel.y : b.vy;
      out.push({ id: b.id, size: b.size, label: b.label, x, y, vx, vy, rNm: b.standoffNm + (b.len / 2) / NM_M + BERG_UNCERT_NM, grounded: b.grounded });
    }
    return out;
  }

  function scanAhead(bergsKnown, { escort = Boolean(S.escort) } = {}) {
    const sp = S.ship;
    const rowE = escort ? rioRowFor(iceClass, polarisOpts().decayed, polarisOpts().conservative) : null;
    const proj = projectOnPath(S.path, sp, S.pathSeg);
    const remain = pathLength(S.path) - proj.along;
    const L = Math.min(remain, Math.max(LOOKAHEAD_MIN_NM, Math.min(6, Math.max(sp.sog, 1) * LOOKAHEAD_MIN / 60)));
    let minRio = Infinity, minAt = null, firstElevated = null, firstSpecial = null, obstruction = null;
    const pts = [];
    const v = Math.max(sp.stw, 2);
    for (let d = 0; d <= L + 1e-9; d += 0.1) {
      const p = pointAlong(S.path, proj.along + d);
      pts.push({ x: p.x, y: p.y });
      const i = world.index(p.x, p.y);
      if (i < 0) continue;
      let rio = S.rioGrid[i];
      if (escort) {
        // Channel ice ahead (POLARIS 1.6.1): broken by the icebreaker, concentration × f.
        const f = channelFactorAt(p.x, p.y) ?? CHANNEL_F0;
        let r = 0, tot = 0;
        for (let k = 0; k < NT; k++) { const cc = ice.conc[i * NT + k] * f; r += cc * rowE[k + 1]; tot += cc; }
        rio = r + Math.max(0, 10 - tot) * rowE[0];
      }
      if (rio < minRio) { minRio = rio; minAt = d; }
      const lvl = rioLevel(rio, iceClass);
      if (lvl === "ELEVATED" && firstElevated === null) firstElevated = d;
      if (lvl === "SPECIAL" && firstSpecial === null) firstSpecial = d;
      if (obstruction) continue;
      const esc = d < 0.25;                  // the ship's own position never blocks itself
      let o = null;
      if (world.land[i] || world.depth[i] < SD) o = { type: "SHALLOW", text: `depth ${world.depth[i].toFixed(1)} m < safety depth ${SD.toFixed(1)} m` };
      else if (ice.fast[i]) o = { type: "FAST ICE", text: "fast ice" };
      else if (!esc && lvl === "SPECIAL") o = { type: "POLARIS", text: `RIO ${rio.toFixed(1)} — operation subject to special consideration` };
      else if (!esc && ice.pressure[i] >= (escort ? 3 : 2)) o = { type: "PRESSURE", text: `ice pressure ${PRESSURE_LABELS[ice.pressure[i]].toLowerCase()}` };
      else {
        const tArr = d / v;                  // hours until the ship is there
        for (const b of bergsKnown) {
          const bx = b.x + b.vx * tArr, by = b.y + b.vy * tArr;
          if (Math.hypot(p.x - bx, p.y - by) < b.rNm) {
            o = { type: "ICEBERG", text: `${b.label} ${b.id} stand-off ${(b.rNm - BERG_UNCERT_NM).toFixed(2)} nm`, id: b.id };
            break;
          }
        }
      }
      if (o) obstruction = { ...o, distNm: r2(d), x: p.x, y: p.y, along: proj.along + d };
    }
    if (!escort || !S.lookPathKeep) S.lookPath = pts;
    return {
      lengthNm: r2(L), minRio: Number.isFinite(minRio) ? r1(minRio) : null, minRioAtNm: minAt === null ? null : r2(minAt),
      minLevel: Number.isFinite(minRio) ? rioLevel(minRio, iceClass) : "NORMAL",
      firstElevatedNm: firstElevated === null ? null : r2(firstElevated),
      firstSpecialNm: firstSpecial === null ? null : r2(firstSpecial), obstruction
    };
  }

  // Static hazard mask (land, depth < safety depth) dilated by one cell (0.2 nm navigational clearance).
  let hazardMask = null;
  function staticHazards() {
    if (hazardMask) return hazardMask;
    const { nx, ny, N } = world;
    const raw = new Uint8Array(N);
    for (let i = 0; i < N; i++) raw[i] = world.land[i] || world.depth[i] < SD ? 1 : 0;
    hazardMask = new Uint8Array(N);
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      let b = 0;
      for (let dy = -1; dy <= 1 && !b; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = ix + dx, yy = iy + dy;
        if (xx >= 0 && yy >= 0 && xx < nx && yy < ny && raw[yy * nx + xx]) { b = 1; break; }
      }
      hazardMask[iy * nx + ix] = b;
    }
    return hazardMask;
  }

  function buildGrid(bergsKnown, { blockElevated = false } = {}) {
    const { nx, ny, cell, N } = world;
    const blocked = new Uint8Array(N), cost = new Float32Array(N);
    const lim = elevatedSpeedLimit(iceClass);
    const haz = staticHazards();
    for (let i = 0; i < N; i++) {
      if (haz[i] || ice.fast[i]) { blocked[i] = 1; cost[i] = 99; continue; }
      const lvl = rioLevel(S.rioGrid[i], iceClass);
      if (lvl === "SPECIAL" || ice.pressure[i] >= 2 || (blockElevated && lvl === "ELEVATED")) { blocked[i] = 1; cost[i] = 99; continue; }
      let ve = Math.min(vPlan, attainableSpeed(ice.hEq[i], ice.pressure[i], iceClass, SHIP.v_ow_kn));
      if (lvl === "ELEVATED") ve = Math.min(ve, lim) / 1.3;     // POLARIS 1.4.5: avoid elevated where possible
      cost[i] = 1 / Math.max(0.5, ve);
    }
    stampBergs(blocked, cost, bergsKnown);
    return { nx, ny, cell, blocked, cost };
  }

  // Iceberg stand-off discs swept along the berg's drift until the ship passes it, + 0.1 nm clearance
  // (the look-ahead tests the bare disc, so a fresh detour is not flagged again by small drift/ARPA noise).
  function stampBergs(blocked, cost, bergsKnown) {
    const { nx, ny, cell } = world;
    const sp = S.ship, v = Math.max(sp.stw, 3);
    for (const b of bergsKnown) {
      const tPass = Math.min(1, Math.hypot(b.x - sp.x, b.y - sp.y) / v + 0.15);   // hours
      const ex = b.x + b.vx * tPass, ey = b.y + b.vy * tPass;
      const r = b.rNm + 0.1;
      const ix0 = Math.max(0, Math.floor((Math.min(b.x, ex) - r) / cell)), ix1 = Math.min(nx - 1, Math.floor((Math.max(b.x, ex) + r) / cell));
      const iy0 = Math.max(0, Math.floor((Math.min(b.y, ey) - r) / cell)), iy1 = Math.min(ny - 1, Math.floor((Math.max(b.y, ey) + r) / cell));
      for (let iy = iy0; iy <= iy1; iy++) for (let ix = ix0; ix <= ix1; ix++) {
        const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
        if (segDist(x, y, b.x, b.y, ex, ey) <= r) { blocked[iy * nx + ix] = 1; cost[iy * nx + ix] = 99; }
      }
    }
  }

  // -------------------------------------------------------------------------------------------------
  // Icebreaker escort (POLARIS 1.6)
  // -------------------------------------------------------------------------------------------------
  /** Grid for the icebreaker's own planning: its class capability; only severe pressure, land, shallows,
   *  fast ice and berg stand-off block it. Cells within 0.6 nm of the own ship are never blocked by pressure. */
  function buildIbGrid(bergsKnown) {
    const { nx, ny, cell, N } = world;
    const blocked = new Uint8Array(N), cost = new Float32Array(N);
    const haz = staticHazards(), sp = S.ship;
    for (let i = 0; i < N; i++) {
      if (haz[i] || ice.fast[i]) { blocked[i] = 1; cost[i] = 99; continue; }
      const x = (i % nx + 0.5) * cell, y = (Math.floor(i / nx) + 0.5) * cell;
      if (ice.pressure[i] >= 3 && Math.hypot(x - sp.x, y - sp.y) > 0.6) { blocked[i] = 1; cost[i] = 99; continue; }
      cost[i] = 1 / Math.max(0.5, Math.min(IB.v_ow_kn, attainableSpeed(ice.hEq[i], ice.pressure[i], IB.ice_class, IB.v_ow_kn)));
    }
    stampBergs(blocked, cost, bergsKnown);
    return { nx, ny, cell, blocked, cost };
  }

  function ibPlan(grid, from, to) {
    const r = aStar(grid, from, to, { escape: 0.6, minCostPerNm: 1 / IB.v_ow_kn });
    return r ? smoothPath(grid, r.path, { escape: 0.6, from }) : null;
  }

  function requestIcebreaker(reason, rule) {
    if (S.ib && S.ib.phase !== "RELEASED") return;
    if (!IB || !S.ibAvail) {
      once("noib", rule, "ALARM", "NO ICEBREAKER AVAILABLE — hold position and await improving ice conditions");
      return;
    }
    const from = S.ib ? { x: S.ib.x, y: S.ib.y, hdg: S.ib.hdg } : { ...IB.station, hdg: 0 };
    S.ib = {
      name: IB.name, cls: IB.ice_class, x: from.x, y: from.y, hdg: from.hdg, stw: 0, sog: 0, vAtt: IB.v_ow_kn,
      phase: "DISPATCHED", tReq: S.t, tReady: S.t + S.ibDispatchMin * 60, path: null, pathSeg: 0, replanT: -1e9,
      rio: null, level: "NORMAL", reason, lastChan: null, meetT: null
    };
    log(16, "ALARM", `ICEBREAKER ${IB.name} REQUESTED (${reason}) — under way from her station at ${clock(S.ib.tReady)}`);
    S.force = true;
  }

  // Channel points in 0.2 nm buckets (spatial hash) for fast look-ups.
  const chanKey = (x, y) => Math.floor(x / world.cell) * 4096 + Math.floor(y / world.cell);
  function chanIndexAdd(c) {
    const k = chanKey(c.x, c.y);
    let a = S.chanGrid.get(k);
    if (!a) { a = []; S.chanGrid.set(k, a); }
    a.push(c);
  }
  function chanReindex() { S.chanGrid = new Map(); for (const c of S.channel) chanIndexAdd(c); }

  /** Smallest channel factor f (fraction of ice left) within the channel half-width of a point, or null. */
  function channelFactorAt(x, y) {
    let best = null;
    const h2 = CHANNEL_HALFW_NM * CHANNEL_HALFW_NM;
    const cx = Math.floor(x / world.cell), cy = Math.floor(y / world.cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const a = S.chanGrid.get((cx + dx) * 4096 + cy + dy);
      if (!a) continue;
      for (const c of a) {
        const ex = c.x - x, ey = c.y - y;
        if (ex * ex + ey * ey <= h2 && (best === null || c.f < best)) best = c.f;
      }
    }
    return best;
  }

  /** Ice of a cell sample seen inside the channel: broken (brash), concentration × f, no ridges. */
  function channelIce(at, f) {
    const conc = Array.from(at.conc, c => c * f);
    return { ...at, conc, ct: at.ct * f, hEq: equivalentThickness(conc, 0, 0, "1"), ridged: 0, sail: 0, floe: "1", channel: f };
  }

  /** Channel drift with the ice and closing (every ice step). */
  function channelStep(dtS) {
    const dth = dtS / 3600;
    for (const c of S.channel) {
      const i = world.index(c.x, c.y);
      if (i < 0) { c.f = 1; continue; }
      c.x += ice.u[i] * dth; c.y += ice.v[i] * dth;
      c.f = Math.min(1, c.f + dth * (CHANNEL_CLOSE_PER_H + 1.5 * ice.pressure[i]));
    }
    S.channel = S.channel.filter(c => c.f < 0.97 && S.t - c.t < 4 * 3600);
    chanReindex();
  }

  /** Icebreaker motion: LOS on its path; speed from its h–v curve, escort gap control. */
  function ibStep(dt) {
    const b = S.ib;
    if (!b) return;
    if (b.phase === "DISPATCHED") {
      if (S.t < b.tReady) return;
      b.phase = "TRANSIT"; b.replanT = -1e9;
      log(16, "INFO", `ICEBREAKER ${b.name} UNDER WAY to the ship, ${Math.hypot(b.x - S.ship.x, b.y - S.ship.y).toFixed(1)} nm`);
    }
    const at = ice.sample(b.x, b.y);
    b.vAtt = attainableSpeed(at.hEq, at.pressure, IB.ice_class, IB.v_ow_kn);
    let target = 0;
    if (b.phase === "TRANSIT") target = Math.min(14, b.vAtt);
    else if (b.phase === "ESCORT" && S.escort) {
      const gap = S.escort.gap ?? 1;
      const lead = gap > 0.9 ? 0.15 : gap > 0.6 ? 0.6 : 1;          // wait for the escorted ship
      target = Math.min(IB_ESCORT_MAX_KN, b.vAtt) * lead;
    }
    const up = 1.5 / 60 * dt, dn = (b.vAtt < b.stw ? 6 : 3) / 60 * dt;
    b.stw = target >= b.stw ? moveToward(b.stw, target, up) : moveToward(b.stw, target, dn);
    if (b.path && b.path.length >= 2 && b.stw > 0.05) {
      const proj = projectOnPath(b.path, b, b.pathSeg);
      b.pathSeg = proj.seg;
      const la = pointAlong(b.path, proj.along + 0.25);
      const des = bearingOf(la.x - b.x, la.y - b.y);
      b.hdg = (b.hdg + clamp(angDiff(des, b.hdg), -0.8 * dt, 0.8 * dt) + 360) % 360;
      if (proj.along >= pathLength(b.path) - 0.02 && b.phase !== "ESCORT") b.stw = Math.min(b.stw, 2);
    }
    const h = unitOf(b.hdg);
    const vx = b.stw * h.x + at.u * (at.ct / 10) * 0.4, vy = b.stw * h.y + at.v * (at.ct / 10) * 0.4;
    const nx = b.x + vx * dt / 3600, ny = b.y + vy * dt / 3600;
    if (!world.isLand(nx, ny) && world.depthAt(nx, ny) >= IB.draft_m + 0.5) { b.x = nx; b.y = ny; }
    b.sog = Math.hypot(vx, vy);
    // Broken channel behind her (only where there is ice to break).
    if (at.ct > 0.5 && b.stw > 0.5 && (!b.lastChan || Math.hypot(b.x - b.lastChan.x, b.y - b.lastChan.y) >= 0.03)) {
      b.lastChan = { x: b.x, y: b.y };
      const c = { x: b.x, y: b.y, t: S.t, f: CHANNEL_F0 };
      S.channel.push(c); chanIndexAdd(c);
      if (S.channel.length > 3000) { S.channel.shift(); chanReindex(); }
    }
  }

  /** R16 — icebreaker escort decisions (every rule cycle). */
  function escortRules(bergsKnown) {
    const b = S.ib;
    if (!b) { trace("R16", "icebreaker", "none requested", "—"); return; }
    const sp = S.ship;
    const dist = Math.hypot(b.x - sp.x, b.y - sp.y);
    // POLARIS 1.6.2: the icebreaker evaluates its own RIO.
    const ibRio = polarisRio(Array.from(ice.concAt(b.x, b.y)), IB.ice_class);
    b.rio = ibRio.rio; b.level = ibRio.level;
    if (ibRio.level !== "NORMAL") once("ibrio", 16, "CAUTION", `ICEBREAKER RIO ${ibRio.rio.toFixed(1)} (${IB.ice_class}) below 0 — escorted operation reconsidered (POLARIS 1.6.3)`);
    if (b.phase === "TRANSIT") {
      if (dist <= IB_MEET_NM) {
        // On scene: plan the escort route from the ship to the destination with the icebreaker's capability
        // (retried every 2 min while no route exists).
        if (S.t - (b.planT ?? -1e9) < 120) return;
        b.planT = S.t;
        const grid = buildIbGrid(bergsKnown);
        const goal = S.path[S.path.length - 1];
        const route = ibPlan(grid, sp, goal);
        if (!route) {
          once("escort-deferred", 16, "CAUTION", "ESCORT DEFERRED — no route even for the icebreaker (severe pressure); icebreaker stands by");
          b.path = null; b.stw = 0;
          return;
        }
        startEscort(route, grid);
      } else if (S.t - b.replanT >= IB_REPLAN_S) {
        b.replanT = S.t;
        const route = ibPlan(buildIbGrid(bergsKnown), b, sp);
        if (route) { b.path = route; b.pathSeg = 0; }
      }
      trace("R16", `${b.name} transit, ${dist.toFixed(2)} nm`, `RIO(ib) ${b.rio.toFixed(1)}`, "TRANSIT");
      return;
    }
    if (b.phase === "ESCORT") {
      const e = S.escort;
      const sOn = projectOnPath(e.path, sp, 0), iOn = projectOnPath(e.path, b, 0);
      e.gap = iOn.along - sOn.along;
      // Release: on arrival, or when the unescorted route ahead has been clear for 5 min.
      const clear = !S.aheadPlain?.obstruction && S.ownPlainLevel === "NORMAL";
      e.clearS = clear ? (e.clearS ?? 0) + RULE_PERIOD_S : 0;
      if (S.arrived || e.clearS >= ESCORT_RELEASE_S) {
        b.phase = "RELEASED"; b.path = null;
        log(16, "INFO", S.arrived ? `ESCORT COMPLETED at ${plan[plan.length - 1].name} — icebreaker ${b.name} released`
          : `ICE CONDITIONS PERMIT INDEPENDENT NAVIGATION — escort completed, icebreaker ${b.name} released`);
        S.escort = null;
        S.force = true;
        return;
      }
      trace("R16", `escort: gap ${e.gap.toFixed(2)} nm, icebreaker ${b.stw.toFixed(1)} kn`, `RIO(ib) ${b.rio.toFixed(1)} ${b.level}`, "ESCORT");
      return;
    }
    trace("R16", `${b.name} ${b.phase.toLowerCase()}`, b.phase === "DISPATCHED" ? `under way ${clock(b.tReady)}` : "", b.phase);
  }

  function startEscortReplan(route, grid, obs) {
    const b = S.ib;
    const iOn = projectOnPath(route, b, 0);
    const j = pointAlong(route, Math.max(iOn.along, IB_FOLLOW_NM + 0.05));
    const toJoin = ibPlan(grid, b, j) ?? [{ x: b.x, y: b.y }, { x: j.x, y: j.y }];
    b.path = [...toJoin, ...route.slice(j.seg + 1)];
    b.pathSeg = 0;
    S.escort.path = route;
    S.path = route.map(p => ({ x: p.x, y: p.y }));
    S.pathSeg = 0; S.pathAlong = 0;
    S.detours.push({ t: S.t, reason: "escort route re-planned", path: S.path.map(p => ({ ...p })) });
    log(16, "INFO", `ESCORT ROUTE RE-PLANNED by ${b.name}: ${obs.type} ${obs.distNm} nm ahead (${obs.text})`);
  }

  /** RIO and attainable speed along the active route ahead (voyage profile), every 0.25 nm up to 25 nm. */
  function routeProfile() {
    const out = [];
    if (!S.path || S.path.length < 2) return out;
    const start = S.pathAlong ?? 0;
    const L = Math.min(25, pathLength(S.path) - start);
    const o = polarisOpts();
    const row = S.escort ? rioRowFor(iceClass, o.decayed, o.conservative) : null;
    const tmp = new Array(NT);
    for (let d = 0; d <= L + 1e-9; d += 0.25) {
      const p = pointAlong(S.path, start + d);
      const i = world.index(p.x, p.y);
      if (i < 0 || world.land[i]) continue;
      let rio = S.rioGrid[i], hEq = ice.hEq[i];
      if (row) {
        const f = channelFactorAt(p.x, p.y) ?? CHANNEL_F0;
        let r = 0, tot = 0;
        for (let k = 0; k < NT; k++) { tmp[k] = ice.conc[i * NT + k] * f; r += tmp[k] * row[k + 1]; tot += tmp[k]; }
        rio = r + Math.max(0, 10 - tot) * row[0];
        hEq = equivalentThickness(tmp, 0, 0, "1");
      }
      const v = Math.min(vPlan, attainableSpeed(hEq, ice.pressure[i], iceClass, SHIP.v_ow_kn));
      out.push({ d: r2(d), rio: Number.isFinite(rio) ? r1(rio) : null, level: Number.isFinite(rio) ? rioLevel(rio, iceClass) : "NORMAL", v: r1(v), p: ice.pressure[i] });
    }
    return out;
  }

  function startEscort(route, grid) {
    const b = S.ib, sp = S.ship;
    // The icebreaker joins the escort route 0.4 nm ahead of the ship, then leads along it.
    const join = pointAlong(route, IB_FOLLOW_NM + 0.05);
    const toJoin = ibPlan(grid, b, join) ?? [{ x: b.x, y: b.y }, { x: join.x, y: join.y }];
    const rest = route.slice(join.seg + 1);
    b.path = [...toJoin, ...rest];
    b.pathSeg = 0;
    b.phase = "ESCORT"; b.meetT = S.t;
    S.escort = { path: route, gap: 0, clearS: 0, t0: S.t };
    S.path = route.map(p => ({ x: p.x, y: p.y }));
    S.pathSeg = 0; S.pathAlong = 0;
    S.detours.push({ t: S.t, reason: "icebreaker escort route", path: S.path.map(p => ({ ...p })) });
    // Breaking the ship out: channel around her position.
    for (let k = -2; k <= 2; k++) {
      const c = { x: sp.x + 0.02 * k * Math.sin(sp.hdg * DEG), y: sp.y + 0.02 * k * Math.cos(sp.hdg * DEG), t: S.t, f: CHANNEL_F0 };
      S.channel.push(c); chanIndexAdd(c);
    }
    log(16, "INFO", `ICEBREAKER ${b.name} ON SCENE — ESCORT COMMENCED: follow in the channel at ${IB_FOLLOW_NM} nm, VHF watch (POLARIS 1.6), route ${pathLength(route).toFixed(1)} nm`);
    if (S.hold) { log(16, "INFO", "RESUME PASSAGE UNDER ICEBREAKER ESCORT"); S.hold = null; clearAlarm("HOLD"); }
    S.noPathAhead = null;
    S.force = true;
  }

  function pathHours(grid, path) {
    let h = 0;
    for (let k = 0; k < path.length - 1; k++) {
      const a = path[k], b = path[k + 1], L = Math.hypot(b.x - a.x, b.y - a.y);
      const n = Math.max(1, Math.ceil(L / 0.1));
      for (let j = 0; j < n; j++) {
        const x = a.x + (b.x - a.x) * (j + 0.5) / n, y = a.y + (b.y - a.y) * (j + 0.5) / n;
        const i = world.index(x, y);
        h += (i < 0 ? 1 : Math.min(grid.cost[i], 2)) * L / n;
      }
    }
    return h;
  }

  /** Re-route around an obstruction: A* to the first free planned-route point beyond it, then the plan. */
  function replan(obs, bergsKnown, opts = {}) {
    const grid = buildGrid(bergsKnown, opts);
    const sp = S.ship;
    const obsOnPlan = projectOnPath(planPath, { x: obs.x, y: obs.y }, 0);
    const shipOnPlan = projectOnPath(planPath, sp, 0);
    const candidates = [];
    for (const extra of [1.0, 2.0, 3.5, 5.0]) {
      const d = Math.max(obsOnPlan.along, shipOnPlan.along) + extra;
      if (d < planLen - 0.2) candidates.push(d);
    }
    candidates.push(planLen);
    for (const d of candidates) {
      const g = pointAlong(planPath, d);
      const gi = world.index(g.x, g.y);
      if (gi < 0 || grid.blocked[gi]) continue;
      const r = aStar(grid, sp, g, { escape: ESCAPE_NM, minCostPerNm: 1 / Math.max(vPlan, 1) });
      if (!r) continue;
      const sm = smoothPath(grid, r.path, { escape: ESCAPE_NM, from: { x: sp.x, y: sp.y } });
      const rest = planPath.slice(g.seg + 1).filter(p => projectOnPath(planPath, p, 0).along > d + 1e-6);
      const path = [...sm, ...rest];
      return { path, grid, hours: r.hours, goalAlong: d, detourNm: r2(pathLength(sm)) };
    }
    return null;
  }

  function adoptPath(res, reason, rule) {
    const oldRemain = pathLength(S.path) - S.pathAlong;
    S.path = res.path;
    S.pathSeg = 0; S.pathAlong = 0;
    const newRemain = pathLength(S.path);
    S.detours.push({ t: S.t, reason, path: res.path.map(p => ({ x: p.x, y: p.y })) });
    log(rule, "INFO", `REROUTE: ${reason} — new route ${newRemain.toFixed(2)} nm to ${plan[plan.length - 1].name} (was ${oldRemain.toFixed(2)} nm)`);
    log(rule, "INFO", "SET ROUTE: active route updated, ECDIS route check passed");
  }

  function rules() {
    const sp = S.ship;
    const env = S.env;

    // R1 — Ice regime encountered + automatic Egg Code.
    const own = ownRegime();
    S.own = own;
    trace("R1", `ice within ${OWN_REGIME_NM} nm of ship`, own.egg.text, own.regimeName);
    // Log when the regime, the Ct class or the stages change (not every rounding flicker), at most every 5 min.
    const eggKey = `${own.regimeName}|${own.egg.ctText}|${own.egg.stages.map(st => st.code).join(",")}`;
    if (eggKey !== S.lastEgg && (S.t - (S.lastEggT ?? -1e9) >= 300 || own.regimeName !== S.lastEggRegime)) {
      if (S.lastEgg !== "") log(1, "INFO", `EGG CODE (own regime, ${own.regimeName}): ${own.egg.text}`);
      S.lastEgg = eggKey; S.lastEggT = S.t; S.lastEggRegime = own.regimeName;
    }

    // R2 — POLARIS RIO for the regime encountered.
    const po = polarisOpts();
    const polRaw = polarisRio(own.conc, iceClass, po);
    // Debounce: a new operational level must hold for two consecutive evaluations (a regime, not a cell edge).
    let pol = polRaw;
    // Debounce: a new operational level must hold for three consecutive evaluations (a regime, not a cell edge).
    if (S.lastLevel !== null && polRaw.level !== S.lastLevel) {
      if (S.pendingLevel === polRaw.level) S.pendingN++;
      else { S.pendingLevel = polRaw.level; S.pendingN = 1; }
      if (S.pendingN < 3) {
        pol = { ...polRaw, level: S.lastLevel, speedLimitKn: S.lastLevel === "ELEVATED" ? elevatedSpeedLimit(iceClass) : null, pending: polRaw.level };
        S.force = true;
      } else S.pendingLevel = null;
    } else S.pendingLevel = null;
    const tableKey = `${po.decayed}|${po.conservative}`;
    if (S.lastTableKey !== undefined && tableKey !== S.lastTableKey) {
      log(2, "INFO", po.decayed
        ? `POLARIS: decayed-ice RIVs (Table 1.4) in use — decay confirmed by ice navigator (POLARIS 1.1.3), RIO ${polRaw.rio.toFixed(1)}`
        : po.conservative
          ? `POLARIS: ice types not confirmed (visibility ${env.visNm.toFixed(2)} nm) — conservative columns MFY / heavy MY (POLARIS 1.1.2), RIO ${polRaw.rio.toFixed(1)}`
          : `POLARIS: ice types confirmed by observation — Table ${polRaw.table}, RIO ${polRaw.rio.toFixed(1)}`);
    }
    S.lastTableKey = tableKey;
    const polChart = polarisRioFromEgg(own.egg, iceClass, { decayed: po.decayed });
    S.polaris = { ...pol, confirmed: po.confirmed, escort: own.regimeName === "Icebreaker channel" };
    S.polarisChart = polChart;
    trace("R2", `${iceClass}, Table ${pol.table}${pol.conservative ? ", conservative columns (no confirmed obs.)" : ""}`,
      `RIO ${pol.rio.toFixed(1)} → ${pol.level}`, pol.level === "NORMAL" ? "RIO ≥ 0" : pol.level === "ELEVATED" ? "−10 ≤ RIO < 0" : "special consideration");
    if (pol.level !== S.lastLevel) {
      log(2, pol.level === "NORMAL" ? "INFO" : pol.level === "ELEVATED" ? "CAUTION" : "ALARM",
        `POLARIS RIO ${pol.rio.toFixed(1)} ${iceClass} Table ${pol.table}: ${pol.level === "NORMAL" ? "NORMAL OPERATION" : pol.level === "ELEVATED" ? "ELEVATED OPERATIONAL RISK" : "OPERATION SUBJECT TO SPECIAL CONSIDERATION"}`);
      if (pol.level === "ELEVATED") log(4, "INFO", "ADDITIONAL LOOKOUT / ICE NAVIGATOR ON BRIDGE (POLARIS 1.4.1)");
      if (pol.level === "SPECIAL") { log(4, "ALARM", "CALL MASTER"); log(4, "ALARM", "PWOM SPECIAL-CONSIDERATION PROCEDURE: reduce speed, find exit"); }
      S.lastLevel = pol.level;
      S.levelSince = S.t;
    }
    if (pol.level === "SPECIAL") setAlarm("POLARIS", "ALARM", `POLARIS RIO ${pol.rio.toFixed(1)} — special consideration`, 2);
    else if (pol.level === "ELEVATED") setAlarm("POLARIS", "CAUTION", `POLARIS RIO ${pol.rio.toFixed(1)} — elevated operational risk`, 2);
    else clearAlarm("POLARIS");

    // R3 — Look-ahead along the active route.
    ensureRioGrid();
    const bergsKnown = knownBergTargets();
    const ahead = scanAhead(bergsKnown);
    S.ahead = ahead;
    if (S.escort) {
      // Would the ship manage alone? (escort release test, without the channel)
      S.lookPathKeep = true;
      S.aheadPlain = scanAhead(bergsKnown, { escort: false });
      S.lookPathKeep = false;
      S.ownPlainLevel = rioLevel(polarisRio(Array.from(ice.concAt(S.ship.x, S.ship.y)), iceClass, polarisOpts()).rio, iceClass);
    }
    trace("R3", `look-ahead ${ahead.lengthNm} nm (${LOOKAHEAD_MIN} min run)`,
      `min RIO ${ahead.minRio ?? "—"} (${ahead.minLevel})${ahead.obstruction ? `; obstruction ${ahead.obstruction.type} at ${ahead.obstruction.distNm} nm` : ""}`,
      ahead.obstruction ? "OBSTRUCTED" : "CLEAR");

    // R14 — Ice information age (PC 9.3.1).
    const ageH = env.iceChartAgeH0 + (S.t - env.iceChartT) / 3600 - (env.iceChartT > 0 ? env.iceChartAgeH0 : 0);
    S.iceChartAgeH = r1(ageH);
    if (ageH > ICE_CHART_MAX_AGE_H) setAlarm("ICE_INFO", "CAUTION", `ICE INFORMATION ${ageH.toFixed(1)} h OLD — request update (PC 9.3.1)`, 14);
    else clearAlarm("ICE_INFO");

    // R13 — Temperature, spray icing, Polar Service Temperature.
    const icing = sprayIcing(env.windKn, env.airC, env.seaC);
    const openWaterIcing = own.ct < 3 ? icing : { ppr: 0, cls: { key: "none", label: "None (ice damps spray)", cmh: "0" } };
    S.icing = { ppr: r1(icing.ppr), cls: openWaterIcing.cls.label, key: openWaterIcing.cls.key, cmh: openWaterIcing.cls.cmh };
    trace("R13", `T_air ${env.airC.toFixed(1)} °C, wind ${env.windKn.toFixed(0)} kn, PST ${SHIP.pst_c} °C`, `spray icing ${S.icing.cls}`, env.airC < SHIP.pst_c ? "BELOW PST" : "OK");
    if (env.airC < SHIP.pst_c) setAlarm("PST", "ALARM", `AIR ${env.airC.toFixed(1)} °C BELOW POLAR SERVICE TEMPERATURE ${SHIP.pst_c} °C`, 13);
    else if (env.airC < SHIP.pst_c + 5) setAlarm("PST", "CAUTION", `AIR ${env.airC.toFixed(1)} °C within 5 °C of PST ${SHIP.pst_c} °C`, 13);
    else clearAlarm("PST");
    if (["moderate", "heavy", "extreme"].includes(S.icing.key)) {
      setAlarm("ICING", S.icing.key === "moderate" ? "CAUTION" : "ALARM", `SPRAY ICING ${S.icing.cls.toUpperCase()} (${S.icing.cmh}) — de-icing party, reduce speed/head sea`, 13);
    } else clearAlarm("ICING");

    // R11 — Radar (Polar Code ice radar): ice mode, band, antenna icing.
    const rs = S.radar;
    if (rs) {
      const wantIce = own.ct >= 1 || rs.bands.X.seaClutterNm > 0.5 || bergsKnown.some(b => Math.hypot(b.x - sp.x, b.y - sp.y) < 6);
      if (wantIce !== S.iceMode) {
        S.iceMode = wantIce;
        log(11, "INFO", wantIce ? "RADAR ICE MODE ON (scan-to-scan integration, X+S)" : "RADAR ICE MODE OFF");
      }
      let band = "X", why = "";
      const clutLim = S.band === "S" ? 0.8 : 1.0;     // hysteresis
      if (rs.bands.X.seaClutterNm > clutLim) { band = "S"; why = `sea clutter X ${rs.bands.X.seaClutterNm} nm`; }
      else if (env.snowMmH >= 1) { band = "S"; why = `snow ${env.snowMmH.toFixed(1)} mm/h`; }
      else if (S.lossDb.X > 3) { band = "S"; why = `X-band antenna icing ${S.lossDb.X.toFixed(1)} dB`; }
      if (band !== S.band) { S.band = band; log(11, "INFO", band === "S" ? `SELECT S-BAND PRIMARY (${why})` : "SELECT X-BAND PRIMARY"); }
      trace("R11", `clutter X ${rs.bands.X.seaClutterNm} / S ${rs.bands.S.seaClutterNm} nm, icing ${S.lossDb.X.toFixed(1)} dB`, `primary ${S.band}-band, ice mode ${S.iceMode ? "ON" : "OFF"}, growler assured ${rs.growlerAssuredNm} nm`, S.heaterOk ? "heater OK" : "HEATER FAILED");
      if (!S.heaterOk && S.lossDb.X > 1) setAlarm("ANTENNA", "ALARM", `RADAR ANTENNA ICING ${S.lossDb.X.toFixed(1)} dB — anti-icing failed (PC 9.3.2.1.3)`, 11);
      else if (S.lossDb.X > 3) setAlarm("ANTENNA", "CAUTION", `RADAR ANTENNA ICING ${S.lossDb.X.toFixed(1)} dB`, 11);
      else clearAlarm("ANTENNA", 11, S.alarms.has("ANTENNA") ? "RADAR ANTENNA ICING CLEARED" : null);
      if (!S.heaterOk) once("heater-fail", 11, "ALARM", "ANTENNA HEATER FAILURE — manual de-icing of scanners, CALL MASTER");
    }

    // R12 — Heading sources at high latitude (PC 9.3.2.2 / 9.3.2.3).
    const lat = shipLat();
    const h = S.heading;
    selectedHeadingError();
    const disc = h.gnssOk ? Math.abs(h.gyroErr - h.gnssErr) : 0;
    let want = h.selected;
    if (lat >= 80 && h.gnssOk) want = "gnss";
    if (disc > HEADING_DISC_DEG && h.gnssOk) want = "gnss";
    if (!h.gnssOk) want = "gyro";
    if (want !== h.selected) {
      h.selected = want;
      log(12, "INFO", want === "gnss"
        ? `SELECT GNSS COMPASS as heading source (${disc > HEADING_DISC_DEG ? `gyro/GNSS Δ ${disc.toFixed(1)}°` : "north of 80° N, PC 9.3.2.3"})`
        : "SELECT GYRO COMPASS as heading source (GNSS compass failed)");
    }
    trace("R12", `lat ${lat.toFixed(3)}°, gyro err ${h.gyroErr.toFixed(2)}°, GNSS cmp ${h.gnssOk ? "OK" : "FAILED"}`, `selected ${h.selected === "gnss" ? "GNSS compass" : "gyro"}`, disc > HEADING_DISC_DEG ? "DISCREPANCY" : "OK");
    if (disc > HEADING_DISC_DEG) setAlarm("HEADING", "CAUTION", `HEADING DISCREPANCY gyro/GNSS compass ${disc.toFixed(1)}° (gyro speed error ${gyroSpeedError(sp.stw, sp.hdg, lat).toFixed(1)}° at ${lat.toFixed(2)}° N)`, 12);
    else clearAlarm("HEADING");
    // Without a second non-magnetic source a gyro error shows only as a radar-overlay / chart mismatch; after 5 min
    // of mismatch > 2° the bridge team checks it (sun azimuth / transit) and applies a manual gyro correction.
    if (!h.gnssOk && h.selected === "gyro" && Math.abs(h.gyroErr) > 2) {
      h.mismatchS = (h.mismatchS ?? 0) + RULE_PERIOD_S;
      setAlarm("OVERLAY", "CAUTION", `RADAR OVERLAY / CHART MISMATCH ≈ ${h.gyroErr.toFixed(0)}° — heading error suspected`, 12);
      if (h.mismatchS >= 300) {
        const corr = Math.round(h.gyroErr);
        h.manualCorr = (h.manualCorr ?? 0) + corr;
        log(12, "INFO", `AZIMUTH CHECK: gyro error ${corr > 0 ? "+" : ""}${corr}° — APPLY MANUAL GYRO CORRECTION, steer by corrected gyro`);
        h.mismatchS = 0;
        clearAlarm("OVERLAY");
      }
    } else { h.mismatchS = 0; clearAlarm("OVERLAY"); }
    if (!h.gnssOk && lat >= 80) setAlarm("GNSS_CMP", "ALARM", "GNSS COMPASS FAILED NORTH OF 80° N — PC 9.3.2.3 not met", 12);
    else if (!h.gnssOk) setAlarm("GNSS_CMP", "CAUTION", "GNSS COMPASS FAILED — single non-magnetic heading source (PC 9.3.2.2)", 12);
    else clearAlarm("GNSS_CMP");

    // R6 — Safe speed: stop within the range at which a growler is assuredly detected (radar or lookout).
    const radarNm = rs ? rs.growlerAssuredNm : 0;
    const visualNm = 0.9 * visualRange("growler", env.visNm, env.seaState);
    const warnNm = Math.max(radarNm, visualNm);
    const vSafeRaw = safeSpeedFor(warnNm, own.ct);
    S.vSafeHist.push(Math.max(2, vSafeRaw));
    if (S.vSafeHist.length > 6) S.vSafeHist.shift();
    const vSafe = Math.min(...S.vSafeHist);          // conservative over the last minute (no 0.5 kn flicker)
    S.safe = { vSafe: r2(vSafe), radarNm: r2(radarNm), visualNm: r2(visualNm), warnNm: r2(warnNm), stopNm: r2(stoppingDistance(sp.stw, own.ct)) };
    trace("R6", `growler: radar ${r2(radarNm)} nm, visual ${r2(visualNm)} nm`, `safe speed ${vSafe.toFixed(1)} kn (stop ${S.safe.stopNm} nm at ${sp.stw.toFixed(1)} kn)`, vSafe < vPlan ? "LIMITS SPEED" : "NOT LIMITING");

    // Visual lookout: unreported ice becomes known inside visibility.
    for (const b of S.bergs) {
      if (b.known) continue;
      const dvis = Math.hypot(b.x - sp.x, b.y - sp.y);
      const tr = radar.tracks.get(b.id);
      // The lookout needs ≥ 20 s of continuous sighting inside the visual range.
      b.visS = dvis < visualRange(b.size, env.visNm, env.seaState) ? (b.visS ?? 0) + RULE_PERIOD_S : 0;
      if (tr?.tracked) { b.known = true; log(7, "INFO", `NEW TARGET ACQUIRED (radar ${tr.lastBand}-band): ${b.label} ${b.id} ${dvis.toFixed(2)} nm brg ${Math.round(bearingOf(b.x - sp.x, b.y - sp.y))}° — REPORT TO SCC / ice service`); S.force = true; }
      else if (b.visS >= 20) { b.known = true; b.seenVisual = true; log(7, "CAUTION", `LOOKOUT REPORTS ${b.label} ${b.id} ${dvis.toFixed(2)} nm brg ${Math.round(bearingOf(b.x - sp.x, b.y - sp.y))}° (not on radar)`); S.force = true; }
    }

    // R7 — Glacial ice (POLARIS 1.7): stand-off, CPA of tracked targets.
    let nearestBerg = null;
    for (const b of bergsKnown) {
      const d = Math.hypot(b.x - sp.x, b.y - sp.y) - b.rNm;
      if (!nearestBerg || d < nearestBerg.d) nearestBerg = { ...b, d };
    }
    const glacialNear = bergsKnown.some(b => Math.hypot(b.x - sp.x, b.y - sp.y) < 5);
    if (glacialNear) { if (once("glacial", 7, "CAUTION", "GLACIAL ICE IN AREA — stand-off per PWOM, radar ice mode, lookout (POLARIS 1.7)")) { /* logged */ } }
    else endEpisode("glacial");
    let cpaAlarm = null;
    const prevCpa = S.alarms.get("CPA");
    for (const tr of radar.tracks.values()) {
      if (!tr.tracked) continue;
      const b = S.bergs.find(x => x.id === tr.id);
      if (!b) continue;                                   // vessels (icebreaker) are not glacial ice
      // Hysteresis: an active CPA alarm clears only beyond stand-off + 0.1 nm or TCPA > 35 min.
      const hyst = prevCpa?.id === tr.id ? 0.1 : 0;
      const so = b.standoffNm + (b.len / 2) / NM_M;
      // Path-based check: does the route ahead pass inside the stand-off of the berg's predicted position?
      const pathMin = (() => {
        let m = Infinity;
        const v = Math.max(sp.sog, 2);
        S.lookPath.forEach((p, k) => {
          const th = (k * 0.1) / v;
          m = Math.min(m, Math.hypot(p.x - (tr.pos.x + tr.vel.x * th), p.y - (tr.pos.y + tr.vel.y * th)));
        });
        return m;
      })();
      if (tr.tcpaMin < 30 + hyst * 50 && tr.cpaNm < so + hyst && pathMin < so + hyst && !b.hit) {
        if (!cpaAlarm || tr.tcpaMin < cpaAlarm.tcpa) cpaAlarm = { id: tr.id, cpa: tr.cpaNm, tcpa: tr.tcpaMin, label: b.label, so };
      }
    }
    if (cpaAlarm) {
      setAlarm("CPA", "CAUTION", `${cpaAlarm.label} ${cpaAlarm.id}: CPA ${cpaAlarm.cpa.toFixed(2)} nm < stand-off ${cpaAlarm.so.toFixed(2)} nm, TCPA ${cpaAlarm.tcpa.toFixed(1)} min`, 7);
      S.alarms.get("CPA").id = cpaAlarm.id;
    }
    else clearAlarm("CPA");
    trace("R7", `${bergsKnown.length} known/tracked ice targets`, nearestBerg ? `nearest ${nearestBerg.label} ${nearestBerg.id}: ${Math.max(0, nearestBerg.d).toFixed(2)} nm outside stand-off` : "none", cpaAlarm ? "CPA < STAND-OFF" : "CLEAR");

    // R8 — Route: re-plan around obstructions (POLARIS special, pressure, berg stand-off, shallow, fast ice).
    const obs = ahead.obstruction;
    if (S.escort) {
      // Under escort the icebreaker plans; an obstruction in the channel ahead → re-plan the escort route.
      if (obs && S.t - S.replanT >= REPLAN_COOLDOWN_S) {
        S.replanT = S.t;
        const grid = buildIbGrid(bergsKnown);
        const route = ibPlan(grid, sp, S.path[S.path.length - 1]);
        if (route) { startEscortReplan(route, grid, obs); }
        else once(`escort-stop|${obs.type}`, 16, "ALARM", `ESCORT STOPPED: ${obs.text} — icebreaker and ship hold`);
      }
      trace("R8", "escort route (icebreaker)", obs ? `obstruction ${obs.type} at ${obs.distNm} nm` : "clear", obs ? "ESCORT RE-PLAN" : "FOLLOW");
    } else if (obs && !S.arrived) {
      const key = `${obs.type}|${obs.id ?? ""}`;
      const cool = S.t - S.replanT >= REPLAN_COOLDOWN_S || key !== S.lastObsKey;
      if (cool) {
        S.replanT = S.t; S.lastObsKey = key;
        const res = replan(obs, bergsKnown);
        trace("R8", `obstruction ${obs.type} at ${obs.distNm} nm (${obs.text})`, res ? `A* detour ${res.detourNm} nm` : "no route", res ? "REROUTE" : "NO PATH");
        if (res) {
          adoptPath(res, `${obs.type} ${obs.distNm} nm ahead (${obs.text})`, 8);
          S.noPathAhead = null;
          if (S.hold) { log(8, "INFO", "RESUME PASSAGE"); S.hold = null; clearAlarm("HOLD"); }
          S.ahead = scanAhead(bergsKnown);
        } else {
          S.noPathAhead = obs;
          once(`nopath|${key}`, 8, "ALARM", `NO SAFE ROUTE around ${obs.type} (${obs.text}) — CALL MASTER, INFORM SCC, REQUEST ICEBREAKER ASSISTANCE`);
          requestIcebreaker(`no safe route: ${obs.text}`, 8);
        }
      } else trace("R8", `obstruction ${obs.type} at ${obs.distNm} nm`, "re-plan cooldown", "WAIT");
    } else {
      S.noPathAhead = null;
      trace("R8", "active route", "clear", "KEEP ROUTE");
      // POLARIS 1.4.5: try once per episode to avoid an elevated-risk regime ahead.
      if (ahead.firstElevatedNm !== null) S.elevatedSeenT = S.t;
      if (ahead.firstElevatedNm !== null && ahead.firstElevatedNm > 0.3 && !S.elevatedTried && S.polaris.level === "NORMAL") {
        S.elevatedTried = true;
        const p = pointAlong(S.path, S.pathAlong + ahead.firstElevatedNm);
        const res = replan({ x: p.x, y: p.y, type: "ELEVATED" }, bergsKnown, { blockElevated: true });
        if (res) {
          const grid = buildGrid(bergsKnown);          // compare both routes on the normal (unblocked) cost grid
          const direct = pathHours(grid, [{ x: sp.x, y: sp.y }, ...S.path.slice(S.pathSeg + 1)]);
          const alt = pathHours(grid, res.path);
          if (alt <= 1.25 * direct) adoptPath(res, `avoid elevated-risk ice ${ahead.firstElevatedNm} nm ahead (POLARIS 1.4.5, ${pct(alt / direct - 1)} time)`, 8);
          else log(8, "INFO", `ELEVATED-RISK ICE AHEAD: detour ${pct(alt / direct - 1)} time — proceed at Table 1.2 speed`);
        }
      }
      if (ahead.firstElevatedNm === null && S.t - (S.elevatedSeenT ?? -1e9) > 120) S.elevatedTried = false;
    }
    // Stop short of an obstruction that has no way round.
    if (S.noPathAhead && !S.escort) {
      const a2 = scanAhead(bergsKnown);
      if (a2.obstruction && a2.obstruction.distNm <= HOLD_BEFORE_NM && !S.hold) {
        S.hold = a2.obstruction.text; S.holdT = S.t;
        log(8, "ALARM", `HOLD POSITION ${a2.obstruction.distNm} nm before ${a2.obstruction.type} — STOP ENGINES, await icebreaker / improvement`);
        log(8, "ALARM", "CALL MASTER");
        log(8, "ALARM", "INFORM SCC");
        setAlarm("HOLD", "ALARM", `HOLD: no safe route (${a2.obstruction.text})`, 8);
      }
    }
    if (S.hold && S.t - S.holdT >= HOLD_RETRY_S && (S.t - S.holdT) % HOLD_RETRY_S < RULE_PERIOD_S) {
      S.replanT = -Infinity; S.lastObsKey = null;   // retry on the next cycle
    }

    // R9 — Ice pressure & besetting.
    if (sp.beset) {
      setAlarm("BESET", "ALARM", `BESET IN ICE (attainable ${sp.vAtt.toFixed(1)} kn, pressure ${own.pressureLabel.toLowerCase()})`, 9);
      if (once("beset", 9, "ALARM", "BESET — STOP ENGINES (protect propeller/rudder), CALL MASTER, INFORM SCC, REQUEST ICEBREAKER ASSISTANCE")) requestIcebreaker("ship beset", 9);
    } else {
      if (S.alarms.has("BESET")) { clearAlarm("BESET", 9, "FREED FROM BESETTING — resume passage"); endEpisode("beset"); }
    }
    if (own.pressure >= 2) setAlarm("PRESSURE", "ALARM", `ICE PRESSURE ${own.pressureLabel.toUpperCase()} at ship`, 9);
    else if (own.pressure === 1) setAlarm("PRESSURE", "CAUTION", "ICE PRESSURE SLIGHT at ship", 9);
    else clearAlarm("PRESSURE");
    trace("R9", `pressure ${own.pressureLabel}, attainable ${sp.vAtt.toFixed(1)} kn`, sp.beset ? "BESET" : "free", sp.beset ? "BESET" : "OK");

    // R16 — Icebreaker escort (POLARIS 1.6).
    escortRules(bergsKnown);

    // R5 — Ice resistance: attainable speed (h–v curve).
    if (sp.vAtt < 3 && !S.arrived) {
      if (once("heavyice", 5, "CAUTION", `HEAVY ICE: equivalent ${own.hEq.toFixed(2)} m, attainable ${sp.vAtt.toFixed(1)} kn — full power, ramming mode if needed`)) { /* logged */ }
    } else if (sp.vAtt > 4) endEpisode("heavyice");
    trace("R5", `h_eq ${own.hEq.toFixed(2)} m (Ct ${own.ct.toFixed(1)}, ridged ${own.ridged}/10, sail ${own.sail} m)`, `attainable ${sp.vAtt.toFixed(1)} kn`, sp.vAtt < 3 ? "HEAVY ICE" : "OK");

    // R4 — Speed order.
    const reasons = [];
    let vCap = vPlan;
    const lim = elevatedSpeedLimit(iceClass);
    if (pol.level === "ELEVATED" || (ahead.firstElevatedNm !== null && ahead.firstElevatedNm <= APPROACH_NM)) {
      if (lim < vCap) { vCap = lim; reasons.push(`POLARIS elevated risk, Table 1.2 ${iceClass} ${lim} kn`); }
    }
    if (pol.level === "SPECIAL" || (ahead.firstSpecialNm !== null && ahead.firstSpecialNm <= APPROACH_NM && !ahead.obstruction)) {
      if (3 < vCap) { vCap = 3; reasons.push("POLARIS special consideration: minimum safe speed"); }
    }
    // 1-kn dead band below plan speed: a safe speed hovering at plan speed does not toggle the order.
    if (vSafe < vCap && vSafe < vPlan - 1) { vCap = vSafe; reasons.push(`safe speed: growler detection ${r2(warnNm)} nm`); }
    if (nearestBerg && nearestBerg.d < 0.3 && 4 < vCap) { vCap = 4; reasons.push(`${nearestBerg.label} ${nearestBerg.id} close (stand-off)`); }
    if (S.escort) reasons.push(`escort: follow ${S.ib.name} at ${IB_FOLLOW_NM} nm`);
    if (S.hold || S.arrived) { vCap = 0; reasons.push(S.arrived ? "arrived" : "hold"); }
    let vOrder = Math.max(0, Math.floor(vCap / 0.5 + 1e-9) * 0.5);
    // Hysteresis: reductions at once; an increase only after the higher cap has held ≥ 60 s and is ≥ 1 kn up
    // (or back to plan speed / leaving a hold).
    if (vOrder > sp.vOrder) {
      if (S.upSince === null || S.upSince === undefined) S.upSince = S.t;
      const held = S.t - S.upSince >= 60;
      if (!(held && (vOrder - sp.vOrder >= 1 || vOrder >= vPlan)) && sp.vOrder > 0) vOrder = sp.vOrder;
    } else S.upSince = null;
    if (Math.abs(vOrder - sp.vOrder) > 1e-9) {
      S.upSince = null;
      log(4, "INFO", `SET SPEED ${vOrder.toFixed(1)} kn${reasons.length ? ` (${reasons.join("; ")})` : " (passage plan)"}`);
      sp.vOrder = vOrder;
    }
    S.speedReasons = reasons;
    trace("R4", `plan ${vPlan} kn, POLARIS ${pol.level}${pol.speedLimitKn ? ` limit ${pol.speedLimitKn} kn` : ""}, safe ${vSafe.toFixed(1)} kn`, `order ${vOrder.toFixed(1)} kn`, reasons[0] ?? "PLAN SPEED");

    // R10 — Hull ice loads: speed above the POLARIS limit in elevated risk ice.
    const limNow = pol.level === "ELEVATED" ? lim : 3;
    const grace = (vPlan - limNow) / SHIP.decel_kn_min * 60 + 30;     // time to slow down after entering
    if ((pol.level === "ELEVATED" || pol.level === "SPECIAL") && sp.stw > limNow + 0.5 && S.t - S.levelSince > grace) {
      setAlarm("ICE_LOAD", "ALARM", `SPEED ${sp.stw.toFixed(1)} kn ABOVE POLARIS LIMIT ${pol.level === "ELEVATED" ? lim : 3} kn — hull ice load`, 10);
    } else clearAlarm("ICE_LOAD");

    S.profile = routeProfile();

    // Polar Code chapter 9 / 12 / POLARIS checks.
    S.polarCode = POLAR_CODE_CHECKS.map(c => {
      let status = "OK", detail = "";
      switch (c.id) {
        case "ice_info": status = ageH > ICE_CHART_MAX_AGE_H ? "CAUTION" : "OK"; detail = `ice chart ${ageH.toFixed(1)} h old`; break;
        case "echo": status = SHIP.echo_sounders >= 2 ? "OK" : "FAIL"; detail = `${SHIP.echo_sounders} independent`; break;
        case "antenna": status = S.heaterOk ? "OK" : "FAIL"; detail = `heater ${S.heaterOk ? "on" : "FAILED"}, loss X ${S.lossDb.X.toFixed(1)} dB`; break;
        case "heading": status = h.gnssOk ? "OK" : "FAIL"; detail = `gyro + ${h.gnssOk ? "GNSS compass" : "— (GNSS compass failed)"}`; break;
        case "gnss_cmp": status = lat < 80 ? "N/A" : h.gnssOk && h.selected === "gnss" ? "OK" : "FAIL"; detail = `${fmtLat(lat)}`; break;
        case "lights": status = env.daylight24h ? "N/A" : SHIP.searchlights >= 2 ? "OK" : "FAIL"; detail = env.daylight24h ? "24 h daylight" : `${SHIP.searchlights} searchlights`; break;
        case "pst": status = env.airC < SHIP.pst_c ? "FAIL" : env.airC < SHIP.pst_c + 5 ? "CAUTION" : "OK"; detail = `${env.airC.toFixed(1)} °C vs PST ${SHIP.pst_c} °C`; break;
        case "navigator": status = own.ct >= 1 ? "OK" : "N/A"; detail = own.ct >= 1 ? "in ice: ice navigator on bridge" : "open water"; break;
        case "polaris":
          status = pol.level === "SPECIAL" ? "FAIL" : pol.level === "ELEVATED" ? (sp.stw <= lim + 0.5 ? "CAUTION" : "FAIL") : "OK";
          detail = `RIO ${pol.rio.toFixed(1)} ${pol.level.toLowerCase()}`; break;
        case "glacial":
          status = !nearestBerg ? "N/A" : nearestBerg.d < 0 ? "FAIL" : "OK";
          detail = nearestBerg ? `${nearestBerg.id} ${Math.max(0, nearestBerg.d).toFixed(2)} nm outside stand-off` : "no glacial ice known"; break;
        default: break;
      }
      return { ...c, status, detail };
    });
  }

  // -------------------------------------------------------------------------------------------------
  // Tick / publish
  // -------------------------------------------------------------------------------------------------
  function tick() {
    S.t += 1;
    if (!S.fired && S.t >= scenario.tsim_s && scenario.triggers.length) {
      S.tracing = [];
      fireTriggers();
    } else if (!S.fired && S.t >= scenario.tsim_s) {
      S.fired = true;
      S.tracing = [];
      S.force = true;
    }
    envStep();
    if (S.t - ice.lastStepT >= ICE_STEP_S) {
      ice.step(ICE_STEP_S, iceEnv());
      if (S.channel.length) channelStep(ICE_STEP_S);
      onIceUpdate();
    }
    bergStep(1);
    ibStep(1);
    radarUpdate();
    shipStep(1);
    impactStep();
    if (S.force || S.t % RULE_PERIOD_S === 0) {
      S.force = false;
      rules();
      if (S.tracing && !S.traceTsim) { S.traceTsim = S.tracing; S.tracing = null; }
    }
  }

  function radarUpdate() {
    const ctAt = (x, y) => { const i = world.index(x, y); return i < 0 ? 0 : ice.ct[i]; };
    S.radar = radar.update(S.t, { x: S.ship.x, y: S.ship.y, vx: S.ship.vx, vy: S.ship.vy },
      [...S.bergs.filter(b => !b.hit || b.size === "growler" || b.size === "bergy_bit"),
        ...(S.ib ? [{ id: "IB", size: "vessel", x: S.ib.x, y: S.ib.y }] : [])],
      { seaState: S.env.seaState, snowMmH: S.env.snowMmH, lossDb: S.lossDb, iceMode: S.iceMode, ctOwn: S.own?.ct ?? 0, ctAt,
        brgBiasDeg: Number.isFinite(S.heading.err) ? S.heading.err : 0 });
  }

  function step(dt = 1) {
    const n = Math.max(0, Math.round(dt));
    for (let k = 0; k < n && S.t < END_S; k++) tick();
    publish();
    return sim.state;
  }

  function runUntil(tTarget) {
    const n = Math.max(0, Math.round(tTarget) - S.t);
    return step(n);
  }

  function publish() {
    const sp = S.ship;
    const remain = Math.max(0, pathLength(S.path) - S.pathAlong);
    const eta = S.arrived ? S.arrivalT : S.t + (sp.sog > 0.3 ? remain / sp.sog * 3600 : NaN);
    let status = "TRANSIT";
    if (S.arrived) status = "ARRIVED";
    else if (sp.beset) status = "BESET";
    else if (S.hold) status = "HOLD";
    else if (S.escort) status = "ESCORT";
    else if (S.speedReasons.length && sp.vOrder < vPlan) status = "REDUCED";
    const legIdx = (() => {
      const p = projectOnPath(planPath, sp, 0);
      let k = 0;
      while (k < wpAlong.length - 2 && p.along > wpAlong[k + 1]) k++;
      return k;
    })();
    const rs = S.radar;
    const tracks = [...radar.tracks.values()];
    sim.state = {
      t: S.t, clock: clock(S.t), status, leg: legIdx, legName: `${plan[legIdx].name} → ${plan[legIdx + 1].name}`,
      lat: shipLat(), lon: world.lon(sp.x, sp.y),
      ship: {
        x: sp.x, y: sp.y, hdg: sp.hdg, cog: sp.cog, sog: sp.sog, stw: sp.stw, vOrder: sp.vOrder, vAtt: sp.vAtt,
        vPlan, xte: sp.xte, beset: sp.beset, loaNm, beamNm, iceClass, name: SHIP.name
      },
      route: plan.map(p => ({ ...p })), activePath: S.path.map(p => ({ x: p.x, y: p.y })), pathAlong: S.pathAlong,
      remainNm: remain, eta: Number.isFinite(eta) ? clock(eta) : "—", etaS: eta,
      detours: S.detours.length, lastDetour: S.detours.at(-1) ?? null,
      lookahead: { path: S.lookPath, ...S.ahead },
      track: S.track,
      env: {
        windKn: S.env.windKn, windDir: S.env.windDir, currentKn: S.env.currentKn, currentDir: S.env.currentDir,
        airC: S.env.airC, seaC: S.env.seaC, visNm: S.env.visNm, seaState: S.env.seaState, snowMmH: S.env.snowMmH,
        daylight24h: S.env.daylight24h, decayConfirmed: S.env.decayConfirmed, iceChartAgeH: S.iceChartAgeH
      },
      iceOwn: S.own,
      polaris: S.polaris, polarisChart: S.polarisChart,
      regimes: S.regimes, iceVersion: ice.version, rioKey: S.rioKey, rioGrid: S.rioGrid,
      intrusionPoly: S.intrusionPoly ?? null,
      bergs: S.bergs.map(b => ({
        id: b.id, size: b.size, label: b.label, x: b.x, y: b.y, h: b.h, len: b.len, draft: b.draft, grounded: b.grounded,
        known: b.known, origin: b.origin, vx: b.vx, vy: b.vy, standoffNm: b.standoffNm, hit: b.hit, shape: b.shape
      })),
      radar: rs ? {
        ...rs, primary: S.band, lossDb: { ...S.lossDb }, heaterOk: S.heaterOk, brgBiasDeg: Number.isFinite(S.heading.err) ? S.heading.err : 0,
        targets: tracks.map(tr => ({
          id: tr.id, size: tr.size, tracked: tr.tracked, seen: { ...tr.seen }, pd: { X: r2(tr.pd.X), S: r2(tr.pd.S) },
          pos: tr.pos ?? null, vel: { ...tr.vel }, cpaNm: tr.cpaNm ?? null, tcpaMin: tr.tcpaMin ?? null,
          rangeNm: tr.rangeNm ?? null, brg: tr.brg ?? null, lastHit: Number.isFinite(tr.lastHit) ? tr.lastHit : null
        }))
      } : null,
      heading: { ...S.heading, trueHdg: sp.hdg, gyro: (sp.hdg + (S.heading.gyroErr ?? 0) + 360) % 360,
        gnss: S.heading.gnssOk ? (sp.hdg + 0.1 + 360) % 360 : null, speedErrDeg: gyroSpeedError(sp.stw, sp.hdg, shipLat()) },
      safeSpeed: S.safe, icing: S.icing, polarCode: S.polarCode, impacts: S.impacts.slice(),
      speedReasons: S.speedReasons.slice(), safetyDepthM: SD,
      icebreaker: S.ib ? {
        name: S.ib.name, cls: S.ib.cls, x: S.ib.x, y: S.ib.y, hdg: S.ib.hdg, sog: S.ib.sog, stw: S.ib.stw, phase: S.ib.phase,
        readyClock: clock(S.ib.tReady), distNm: Math.hypot(S.ib.x - sp.x, S.ib.y - sp.y), rio: S.ib.rio, level: S.ib.level,
        gapNm: S.escort?.gap ?? null, path: S.ib.path ? S.ib.path.map(p => ({ x: p.x, y: p.y })) : null, available: S.ibAvail
      } : null,
      icebreakerAvailable: S.ibAvail,
      channel: S.channel.map(c => ({ x: c.x, y: c.y, f: c.f })),
      vessels: S.ib ? [{ id: "IB", size: "vessel", label: S.ib.name, x: S.ib.x, y: S.ib.y, hdg: S.ib.hdg, len: IB.loa_m, beam: IB.beam_m, h: 22 }] : [],
      escort: Boolean(S.escort),
      profile: S.profile,
      alarms: [...S.alarms.values()],
      log: S.log,
      triggerActive: S.triggerActive, fired: S.fired, traceTsim: S.traceTsim,
      arrived: S.arrived, arrivalT: S.arrivalT, arrivalClock: S.arrivalT !== null ? clock(S.arrivalT) : null
    };
    return sim.state;
  }

  reset();
  return sim;
}

export function describeTrigger(tr) {
  const v = Object.entries(tr).filter(([k]) => k !== "type").map(([k, x]) => `${k}=${x}`).join(", ");
  return `${tr.type}${v ? ` (${v})` : ""}`;
}

function boxMean(src, out, nx, ny, r, horizontal) {
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    if (Number.isNaN(src[i])) { out[i] = NaN; continue; }
    let s = 0, n = 0;
    for (let d = -r; d <= r; d++) {
      const xx = horizontal ? ix + d : ix, yy = horizontal ? iy : iy + d;
      if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
      const v = src[yy * nx + xx];
      if (Number.isNaN(v)) continue;
      s += v; n++;
    }
    out[i] = n ? s / n : src[i];
  }
}
