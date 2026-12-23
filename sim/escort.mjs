// escort.mjs — icebreaker support (POLARIS 1.6): request, transit, escort, and the channel she breaks.

import { polarisRio } from "./eggcode.mjs";
import { equivalentThickness } from "./ice.mjs";
import { bearingOf, clamp, DEG, unitOf } from "./world.mjs";
import { aStar, pathLength, pointAlong, projectOnPath, smoothPath } from "./route.mjs";
import { angDiff, moveToward } from "./util.mjs";
import { attainableSpeed } from "./performance.mjs";
import { clearAlarm, log, once, trace } from "./journal.mjs";
import { stampBergs, staticHazards } from "./planner.mjs";
import {
  CHANNEL_CLOSE_PER_H, CHANNEL_F0, CHANNEL_HALFW_NM, ESCORT_RELEASE_S, IB_ESCORT_MAX_KN, IB_FOLLOW_NM, IB_MEET_NM,
  IB_REPLAN_S, RULE_PERIOD_S
} from "./constants.mjs";

/** Grid for the icebreaker's own planning: its class capability; only severe pressure, land, shallows,
 *  fast ice and berg stand-off block it. Cells within 0.6 nm of the own ship are never blocked by pressure. */
export function buildIbGrid(ctx, bergsKnown) {
  const { S, world, ice, IB } = ctx;
  const { nx, ny, cell, N } = world;
  const blocked = new Uint8Array(N), cost = new Float32Array(N);
  const haz = staticHazards(ctx), sp = S.ship;
  for (let i = 0; i < N; i++) {
    if (haz[i] || ice.fast[i]) { blocked[i] = 1; cost[i] = 99; continue; }
    const x = (i % nx + 0.5) * cell, y = (Math.floor(i / nx) + 0.5) * cell;
    if (ice.pressure[i] >= 3 && Math.hypot(x - sp.x, y - sp.y) > 0.6) { blocked[i] = 1; cost[i] = 99; continue; }
    cost[i] = 1 / Math.max(0.5, Math.min(IB.v_ow_kn, attainableSpeed(ice.hEq[i], ice.pressure[i], IB.ice_class, IB.v_ow_kn)));
  }
  stampBergs(ctx, blocked, cost, bergsKnown);
  return { nx, ny, cell, blocked, cost };
}

export function ibPlan(ctx, grid, from, to) {
  const { IB } = ctx;
  const r = aStar(grid, from, to, { escape: 0.6, minCostPerNm: 1 / IB.v_ow_kn });
  return r ? smoothPath(grid, r.path, { escape: 0.6, from }) : null;
}

export function requestIcebreaker(ctx, reason, rule) {
  const { S, IB, clock } = ctx;
  if (S.ib && S.ib.phase !== "RELEASED") return;
  if (!IB || !S.ibAvail) {
    once(ctx, "noib", rule, "ALARM", "NO ICEBREAKER AVAILABLE — hold position and await improving ice conditions");
    return;
  }
  const from = S.ib ? { x: S.ib.x, y: S.ib.y, hdg: S.ib.hdg } : { ...IB.station, hdg: 0 };
  S.ib = {
    name: IB.name, cls: IB.ice_class, x: from.x, y: from.y, hdg: from.hdg, stw: 0, sog: 0, vAtt: IB.v_ow_kn,
    phase: "DISPATCHED", tReq: S.t, tReady: S.t + S.ibDispatchMin * 60, path: null, pathSeg: 0, replanT: -1e9,
    rio: null, level: "NORMAL", reason, lastChan: null, meetT: null
  };
  log(ctx, 16, "ALARM", `ICEBREAKER ${IB.name} REQUESTED (${reason}) — under way from her station at ${clock(S.ib.tReady)}`);
  S.force = true;
}

// Channel points in 0.2 nm buckets (spatial hash) for fast look-ups.
const chanKey = (cell, x, y) => Math.floor(x / cell) * 4096 + Math.floor(y / cell);
function chanIndexAdd(ctx, c) {
  const { S, world } = ctx;
  const k = chanKey(world.cell, c.x, c.y);
  let a = S.chanGrid.get(k);
  if (!a) { a = []; S.chanGrid.set(k, a); }
  a.push(c);
}
function chanReindex(ctx) {
  ctx.S.chanGrid = new Map();
  for (const c of ctx.S.channel) chanIndexAdd(ctx, c);
}

/** Smallest channel factor f (fraction of ice left) within the channel half-width of a point, or null. */
export function channelFactorAt(ctx, x, y) {
  const { S, world } = ctx;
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
export function channelIce(at, f) {
  const conc = Array.from(at.conc, c => c * f);
  return { ...at, conc, ct: at.ct * f, hEq: equivalentThickness(conc, 0, 0, "1"), ridged: 0, sail: 0, floe: "1", channel: f };
}

/** Channel drift with the ice and closing (every ice step). */
export function channelStep(ctx, dtS) {
  const { S, world, ice } = ctx;
  const dth = dtS / 3600;
  for (const c of S.channel) {
    const i = world.index(c.x, c.y);
    if (i < 0) { c.f = 1; continue; }
    c.x += ice.u[i] * dth; c.y += ice.v[i] * dth;
    c.f = Math.min(1, c.f + dth * (CHANNEL_CLOSE_PER_H + 1.5 * ice.pressure[i]));
  }
  S.channel = S.channel.filter(c => c.f < 0.97 && S.t - c.t < 4 * 3600);
  chanReindex(ctx);
}

/** Icebreaker motion: LOS on its path; speed from its h–v curve, escort gap control. */
export function ibStep(ctx, dt) {
  const { S, world, ice, IB } = ctx;
  const b = S.ib;
  if (!b) return;
  if (b.phase === "DISPATCHED") {
    if (S.t < b.tReady) return;
    b.phase = "TRANSIT"; b.replanT = -1e9;
    log(ctx, 16, "INFO", `ICEBREAKER ${b.name} UNDER WAY to the ship, ${Math.hypot(b.x - S.ship.x, b.y - S.ship.y).toFixed(1)} nm`);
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
    S.channel.push(c); chanIndexAdd(ctx, c);
    if (S.channel.length > 3000) { S.channel.shift(); chanReindex(ctx); }
  }
}

/** R16 — icebreaker escort decisions (every rule cycle). */
export function escortRules(ctx, { bergs: bergsKnown }) {
  const { S, ice, IB, plan, clock } = ctx;
  const b = S.ib;
  if (!b) { trace(ctx, "R16", "icebreaker", "none requested", "—"); return; }
  const sp = S.ship;
  const dist = Math.hypot(b.x - sp.x, b.y - sp.y);
  // POLARIS 1.6.2: the icebreaker evaluates its own RIO.
  const ibRio = polarisRio(Array.from(ice.concAt(b.x, b.y)), IB.ice_class);
  b.rio = ibRio.rio; b.level = ibRio.level;
  if (ibRio.level !== "NORMAL") once(ctx, "ibrio", 16, "CAUTION", `ICEBREAKER RIO ${ibRio.rio.toFixed(1)} (${IB.ice_class}) below 0 — escorted operation reconsidered (POLARIS 1.6.3)`);
  if (b.phase === "TRANSIT") {
    if (dist <= IB_MEET_NM) {
      // On scene: plan the escort route from the ship to the destination with the icebreaker's capability
      // (retried every 2 min while no route exists).
      if (S.t - (b.planT ?? -1e9) < 120) return;
      b.planT = S.t;
      const grid = buildIbGrid(ctx, bergsKnown);
      const goal = S.path[S.path.length - 1];
      const route = ibPlan(ctx, grid, sp, goal);
      if (!route) {
        once(ctx, "escort-deferred", 16, "CAUTION", "ESCORT DEFERRED — no route even for the icebreaker (severe pressure); icebreaker stands by");
        b.path = null; b.stw = 0;
        return;
      }
      startEscort(ctx, route, grid);
    } else if (S.t - b.replanT >= IB_REPLAN_S) {
      b.replanT = S.t;
      const route = ibPlan(ctx, buildIbGrid(ctx, bergsKnown), b, sp);
      if (route) { b.path = route; b.pathSeg = 0; }
    }
    trace(ctx, "R16", `${b.name} transit, ${dist.toFixed(2)} nm`, `RIO(ib) ${b.rio.toFixed(1)}`, "TRANSIT");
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
      log(ctx, 16, "INFO", S.arrived ? `ESCORT COMPLETED at ${plan[plan.length - 1].name} — icebreaker ${b.name} released`
        : `ICE CONDITIONS PERMIT INDEPENDENT NAVIGATION — escort completed, icebreaker ${b.name} released`);
      S.escort = null;
      S.force = true;
      return;
    }
    trace(ctx, "R16", `escort: gap ${e.gap.toFixed(2)} nm, icebreaker ${b.stw.toFixed(1)} kn`, `RIO(ib) ${b.rio.toFixed(1)} ${b.level}`, "ESCORT");
    return;
  }
  trace(ctx, "R16", `${b.name} ${b.phase.toLowerCase()}`, b.phase === "DISPATCHED" ? `under way ${clock(b.tReady)}` : "", b.phase);
}

export function startEscortReplan(ctx, route, grid, obs) {
  const { S } = ctx;
  const b = S.ib;
  const iOn = projectOnPath(route, b, 0);
  const j = pointAlong(route, Math.max(iOn.along, IB_FOLLOW_NM + 0.05));
  const toJoin = ibPlan(ctx, grid, b, j) ?? [{ x: b.x, y: b.y }, { x: j.x, y: j.y }];
  b.path = [...toJoin, ...route.slice(j.seg + 1)];
  b.pathSeg = 0;
  S.escort.path = route;
  S.path = route.map(p => ({ x: p.x, y: p.y }));
  S.pathSeg = 0; S.pathAlong = 0;
  S.detours.push({ t: S.t, reason: "escort route re-planned", path: S.path.map(p => ({ ...p })) });
  log(ctx, 16, "INFO", `ESCORT ROUTE RE-PLANNED by ${b.name}: ${obs.type} ${obs.distNm} nm ahead (${obs.text})`);
}

function startEscort(ctx, route, grid) {
  const { S } = ctx;
  const b = S.ib, sp = S.ship;
  // The icebreaker joins the escort route 0.4 nm ahead of the ship, then leads along it.
  const join = pointAlong(route, IB_FOLLOW_NM + 0.05);
  const toJoin = ibPlan(ctx, grid, b, join) ?? [{ x: b.x, y: b.y }, { x: join.x, y: join.y }];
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
    S.channel.push(c); chanIndexAdd(ctx, c);
  }
  log(ctx, 16, "INFO", `ICEBREAKER ${b.name} ON SCENE — ESCORT COMMENCED: follow in the channel at ${IB_FOLLOW_NM} nm, VHF watch (POLARIS 1.6), route ${pathLength(route).toFixed(1)} nm`);
  if (S.hold) { log(ctx, 16, "INFO", "RESUME PASSAGE UNDER ICEBREAKER ESCORT"); S.hold = null; clearAlarm(ctx, "HOLD"); }
  S.noPathAhead = null;
  S.force = true;
}
