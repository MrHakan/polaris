// ship.mjs — own-ship motion: attainable speed in ice, besetting, track keeping, compass error, arrival.

import { bearingOf, clamp, DEG, unitOf } from "./world.mjs";
import { pointAlong, projectOnPath } from "./route.mjs";
import { angDiff, moveToward } from "./util.mjs";
import { attainableSpeed, gyroSpeedError } from "./performance.mjs";
import { log, setAlarm } from "./journal.mjs";
import { channelFactorAt, channelIce } from "./escort.mjs";
import { ARRIVAL_NM, IB_FOLLOW_NM } from "./constants.mjs";

export function shipLat(ctx) { const { S, world } = ctx; return world.lat(S.ship.y); }

export function selectedHeadingError(ctx) {
  const { S } = ctx;
  const h = S.heading;
  const sp = S.ship;
  // Normal gyro: speed/latitude corrected (residual 0.2°). Faulted: corrections frozen + bias.
  const gyroErr = (h.gyroFault ? h.gyroBias + gyroSpeedError(sp.stw, sp.hdg, shipLat(ctx)) : 0.2) - (h.manualCorr ?? 0);
  h.gyroErr = gyroErr;
  h.gnssErr = h.gnssOk ? 0.1 : NaN;
  return h.selected === "gnss" ? h.gnssErr : gyroErr;
}

export function shipStep(ctx, dt) {
  const { S, world, ice, SHIP, iceClass, plan, vPlan, clock } = ctx;
  const sp = S.ship;
  const i = world.index(sp.x, sp.y);
  let at = ice.sample(sp.x, sp.y);
  const chanF = S.channel.length ? channelFactorAt(ctx, sp.x, sp.y) : null;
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
  const herr = selectedHeadingError(ctx);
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
      setAlarm(ctx, "GROUNDING", "ALARM", `GROUNDING at depth ${world.depthAt(nx, ny).toFixed(1)} m — STOP, damage control`, 8);
      log(ctx, 8, "ALARM", "CALL MASTER"); log(ctx, 8, "ALARM", "INFORM SCC: grounding");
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
      log(ctx, 15, "INFO", `ARRIVED ${plan[plan.length - 1].name} ${clock(S.t)} — STOP, handover to berthing/ice pilot`);
      S.force = true;
    }
  }
  void i;
}
