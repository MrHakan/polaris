// engine.mjs — the simulation: one-second ticks over the environment, ice, icebergs, icebreaker, radar and ship,
// with the Polar ANS rules (rules.mjs) every 10 s or at once after an event. No DOM, no wall clock, seeded.
//
//   const sim = createSim(chart, scenario, { seed: 1, iceClass: "PC5" });
//   sim.step(dt_s); sim.runUntil(t_s); sim.reset(); sim.state; sim.world; sim.ice
//   const key = sim.snapshot(); … sim.restore(key);        // resume exactly where the snapshot was taken

import { ICE_CLASSES } from "./tables.mjs";
import { bearingOf, buildWorld, makeRng, NM_M } from "./world.mjs";
import { createIceField, ICE_STEP_S } from "./ice.mjs";
import { createRadar } from "./radar.mjs";
import { pathLength } from "./route.mjs";
import { fmtClock, parseStart } from "./clock.mjs";
import { normalizeScenario } from "./scenario.mjs";
import { END_S, RULE_PERIOD_S } from "./constants.mjs";
import { bergStep, impactStep, makeBerg } from "./bergs.mjs";
import { channelStep, ibStep } from "./escort.mjs";
import { envStep, fireTriggers } from "./events.mjs";
import { onIceUpdate, ownRegime } from "./regimes.mjs";
import { runRules } from "./rules.mjs";
import { shipStep } from "./ship.mjs";
import { buildState } from "./state.mjs";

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
  const ice = createIceField(world, chart);
  const plan = chart.route.waypoints.map(w => ({ ...w }));
  const planPath = plan.map(p => ({ x: p.x, y: p.y }));
  const wpAlong = [0];                        // cumulative along-track distance of each planned waypoint
  for (let k = 1; k < planPath.length; k++) wpAlong.push(wpAlong[k - 1] + Math.hypot(planPath[k].x - planPath[k - 1].x, planPath[k].y - planPath[k - 1].y));

  // Everything the modules share. `S` is the mutable state of the run and the only part that a snapshot holds
  // besides the ice field and the radar tracks.
  const ctx = {
    chart, scenario, world, ice, radar: createRadar(seed),
    SHIP, IB: chart.icebreaker ?? null, iceClass,
    plan, planPath, wpAlong, planLen: pathLength(planPath), vPlan: chart.route.plan_kn ?? SHIP.v_plan_kn,
    SD: SHIP.draft_m + SHIP.min_ukc_m,        // safety depth (m); no tide in the model
    beamNm: SHIP.beam_m / NM_M, loaNm: SHIP.loa_m / NM_M,
    regimeH: ice.regimes.find(r => r.id === "H")?.idx ?? null,
    clock: t => fmtClock(t, startSec),
    hazardMask: null, S: null
  };
  const sim = {
    world, ice, chart, scenario, ship: SHIP, clock: ctx.clock, iceClass, planPath, plan, safetyDepthM: ctx.SD,
    step, runUntil, reset, snapshot, restore, state: null
  };

  const publish = () => { sim.state = buildState(ctx); return sim.state; };

  function initialState() {
    const e0 = chart.env0, wp0 = planPath[0], wp1 = planPath[1];
    const crs = bearingOf(wp1.x - wp0.x, wp1.y - wp0.y);
    return {
      t: 0, force: true, rng: makeRng(seed * 101 + 3),
      env: {
        windKn: e0.wind_kn, windDir: e0.wind_dir, currentKn: e0.current_kn, currentDir: e0.current_dir,
        airC: e0.air_c, seaC: e0.sea_c, visNm: e0.vis_nm, seaState: e0.sea_state, snowMmH: e0.snow_mmh,
        daylight24h: e0.daylight_24h, iceChartAgeH0: e0.ice_chart_age_h, iceChartT: 0, decayConfirmed: false
      },
      ramps: [],
      ship: {
        x: wp0.x, y: wp0.y, hdg: crs, stw: ctx.vPlan, vOrder: ctx.vPlan, vx: 0, vy: 0, sog: ctx.vPlan, cog: crs,
        vAtt: SHIP.v_ow_kn, besetN: 0, beset: false, xte: 0, along: 0
      },
      path: planPath.map(p => ({ ...p })), pathSeg: 0, pathAlong: 0, detours: [], replanT: -Infinity,
      lastObsKey: null, hold: null, holdT: null, noPathAhead: null,
      arrived: false, arrivalT: null,
      bergs: chart.bergs.map(b => makeBerg(b.id, b.size, b.x, b.y, "ice chart", true)),
      track: [{ x: wp0.x, y: wp0.y, t: 0 }],
      alarms: new Map(), log: [], fired: false,
      rioGrid: new Float32Array(world.N), rioKey: "", regimes: [], regimesVersion: -1,
      own: null, polaris: null, polarisChart: null, ahead: null, radar: null,
      iceMode: true, band: "X", vSafeHist: [], levelSince: 0,
      heading: { gyroFault: false, gyroBias: 0, gnssOk: Boolean(SHIP.gnss_compass), selected: "gyro" },
      lossDb: { X: 0, S: 0 }, lossTarget: 0, heaterOk: true,
      impacts: [], traceTsim: null, tracing: null, speedReasons: [], safe: null,
      episodes: new Set(), lastLevel: null, elevatedTried: false, polarCode: [], icing: null,
      lastEgg: "", triggerActive: false, lookPath: [],
      ib: null, ibAvail: Boolean(ctx.IB), ibDispatchMin: ctx.IB?.dispatch_min ?? 15, channel: [], chanGrid: new Map(),
      escort: null, profile: []
    };
  }

  function reset() {
    ice.reset();
    ctx.radar.reset();
    ctx.S = initialState();
    ice.step(1e-6, iceEnv());   // velocity field + derived fields at t = 0 (dt ≈ 0: no motion)
    ice.t = 0; ice.lastStepT = 0;
    onIceUpdate(ctx);
    ctx.S.own = ownRegime(ctx);
    radarUpdate();
    ctx.S.force = true;
    runRules(ctx);
    return publish();
  }

  const iceEnv = () => {
    const { windKn, windDir, currentKn, currentDir, airC } = ctx.S.env;
    return { windKn, windDir, currentKn, currentDir, airC };
  };

  function radarUpdate() {
    const { S } = ctx;
    const ctAt = (x, y) => { const i = world.index(x, y); return i < 0 ? 0 : ice.ct[i]; };
    S.radar = ctx.radar.update(S.t, { x: S.ship.x, y: S.ship.y, vx: S.ship.vx, vy: S.ship.vy },
      [...S.bergs.filter(b => !b.hit || b.size === "growler" || b.size === "bergy_bit"),
        ...(S.ib ? [{ id: "IB", size: "vessel", x: S.ib.x, y: S.ib.y }] : [])],
      { seaState: S.env.seaState, snowMmH: S.env.snowMmH, lossDb: S.lossDb, iceMode: S.iceMode, ctOwn: S.own?.ct ?? 0, ctAt,
        brgBiasDeg: Number.isFinite(S.heading.err) ? S.heading.err : 0 });
  }

  function tick() {
    const { S } = ctx;
    S.t += 1;
    if (!S.fired && S.t >= scenario.tsim_s) {
      S.tracing = [];                         // record the rule trace of this cycle
      if (scenario.triggers.length) fireTriggers(ctx);
      else { S.fired = true; S.force = true; }
    }
    envStep(ctx);
    if (S.t - ice.lastStepT >= ICE_STEP_S) {
      ice.step(ICE_STEP_S, iceEnv());
      if (S.channel.length) channelStep(ctx, ICE_STEP_S);
      onIceUpdate(ctx);
    }
    bergStep(ctx, 1);
    ibStep(ctx, 1);
    radarUpdate();
    shipStep(ctx, 1);
    impactStep(ctx);
    if (S.force || S.t % RULE_PERIOD_S === 0) {
      S.force = false;
      runRules(ctx);
      if (S.tracing && !S.traceTsim) { S.traceTsim = S.tracing; S.tracing = null; }
    }
  }

  function step(dt = 1) {
    const n = Math.max(0, Math.round(dt));
    for (let k = 0; k < n && ctx.S.t < END_S; k++) tick();
    return publish();
  }

  function runUntil(tTarget) {
    return step(Math.max(0, Math.round(tTarget) - ctx.S.t));
  }

  /** Self-contained copy of the run at the current time; structured-cloneable, so it can cross a worker boundary. */
  function snapshot() {
    const { rng, ...S } = ctx.S;
    return { t: S.t, S: structuredClone(S), rng: rng.state, ice: ice.snapshot(), radar: ctx.radar.snapshot() };
  }

  /** Continue from a snapshot of the same chart, scenario, seed and ice class. The snapshot stays reusable. */
  function restore(key) {
    ice.restore(key.ice);
    ctx.radar.restore(key.radar);
    ctx.S = structuredClone(key.S);
    ctx.S.rng = makeRng(1);
    ctx.S.rng.state = key.rng;
    return publish();
  }

  reset();
  return sim;
}
