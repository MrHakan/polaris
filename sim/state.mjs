// state.mjs — the published state: a plain snapshot of everything the views and reports may read (docs/SPEC.md §3).

import { pathLength, projectOnPath } from "./route.mjs";
import { gyroSpeedError } from "./performance.mjs";
import { r2 } from "./util.mjs";
import { shipLat } from "./ship.mjs";

export function buildState(ctx) {
  const { S, world, ice, radar, SHIP, IB, SD, iceClass, plan, planPath, wpAlong, vPlan, clock, beamNm, loaNm } = ctx;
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
  return {
    t: S.t, clock: clock(S.t), status, leg: legIdx, legName: `${plan[legIdx].name} → ${plan[legIdx + 1].name}`,
    lat: shipLat(ctx), lon: world.lon(sp.x, sp.y),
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
      gnss: S.heading.gnssOk ? (sp.hdg + 0.1 + 360) % 360 : null, speedErrDeg: gyroSpeedError(sp.stw, sp.hdg, shipLat(ctx)) },
    safeSpeed: S.safe, icing: S.icing, polarCode: S.polarCode, impacts: S.impacts.slice(),
    speedReasons: S.speedReasons.slice(), speedLimits: S.speedLimits, nearestBerg: S.nearestBerg, holdReason: S.hold, safetyDepthM: SD,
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
}
