// planner.mjs — looking ahead along the route and finding a way round: obstruction scan, cost grids, A* detours,
// and the RIO / speed profile of the route ahead.

import { elevatedSpeedLimit, NT, rioLevel } from "./tables.mjs";
import { rioRowFor } from "./eggcode.mjs";
import { equivalentThickness, PRESSURE_LABELS } from "./ice.mjs";
import { aStar, pathLength, pointAlong, projectOnPath, smoothPath } from "./route.mjs";
import { r1, r2, segDist } from "./util.mjs";
import { attainableSpeed } from "./performance.mjs";
import { log } from "./journal.mjs";
import { polarisOpts } from "./regimes.mjs";
import { channelFactorAt } from "./escort.mjs";
import { BERG_UNCERT_NM, CHANNEL_F0, ESCAPE_NM, LOOKAHEAD_MIN, LOOKAHEAD_MIN_NM } from "./constants.mjs";

export function scanAhead(ctx, bergsKnown, { escort = Boolean(ctx.S.escort) } = {}) {
  const { S, world, ice, iceClass, SD } = ctx;
  const sp = S.ship;
  const rowE = escort ? rioRowFor(iceClass, polarisOpts(ctx).decayed, polarisOpts(ctx).conservative) : null;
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
      const f = channelFactorAt(ctx, p.x, p.y) ?? CHANNEL_F0;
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

/** Static hazard mask (land, depth < safety depth) dilated by one cell (0.2 nm navigational clearance). */
export function staticHazards(ctx) {
  const { world, SD } = ctx;
  if (ctx.hazardMask) return ctx.hazardMask;
  const { nx, ny, N } = world;
  const raw = new Uint8Array(N);
  for (let i = 0; i < N; i++) raw[i] = world.land[i] || world.depth[i] < SD ? 1 : 0;
  const mask = new Uint8Array(N);
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    let b = 0;
    for (let dy = -1; dy <= 1 && !b; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = ix + dx, yy = iy + dy;
      if (xx >= 0 && yy >= 0 && xx < nx && yy < ny && raw[yy * nx + xx]) { b = 1; break; }
    }
    mask[iy * nx + ix] = b;
  }
  ctx.hazardMask = mask;
  return mask;
}

export function buildGrid(ctx, bergsKnown, { blockElevated = false } = {}) {
  const { S, world, ice, SHIP, iceClass, vPlan } = ctx;
  const { nx, ny, cell, N } = world;
  const blocked = new Uint8Array(N), cost = new Float32Array(N);
  const lim = elevatedSpeedLimit(iceClass);
  const haz = staticHazards(ctx);
  for (let i = 0; i < N; i++) {
    if (haz[i] || ice.fast[i]) { blocked[i] = 1; cost[i] = 99; continue; }
    const lvl = rioLevel(S.rioGrid[i], iceClass);
    if (lvl === "SPECIAL" || ice.pressure[i] >= 2 || (blockElevated && lvl === "ELEVATED")) { blocked[i] = 1; cost[i] = 99; continue; }
    let ve = Math.min(vPlan, attainableSpeed(ice.hEq[i], ice.pressure[i], iceClass, SHIP.v_ow_kn));
    if (lvl === "ELEVATED") ve = Math.min(ve, lim) / 1.3;     // POLARIS 1.4.5: avoid elevated where possible
    cost[i] = 1 / Math.max(0.5, ve);
  }
  stampBergs(ctx, blocked, cost, bergsKnown);
  return { nx, ny, cell, blocked, cost };
}

// Iceberg stand-off discs swept along the berg's drift until the ship passes it, + 0.1 nm clearance
// (the look-ahead tests the bare disc, so a fresh detour is not flagged again by small drift/ARPA noise).
export function stampBergs(ctx, blocked, cost, bergsKnown) {
  const { S, world } = ctx;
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

/** RIO and attainable speed along the active route ahead (voyage profile), every 0.25 nm up to 25 nm. */
export function routeProfile(ctx) {
  const { S, world, ice, SHIP, iceClass, vPlan } = ctx;
  const out = [];
  if (!S.path || S.path.length < 2) return out;
  const start = S.pathAlong ?? 0;
  const L = Math.min(25, pathLength(S.path) - start);
  const o = polarisOpts(ctx);
  const row = S.escort ? rioRowFor(iceClass, o.decayed, o.conservative) : null;
  const tmp = new Array(NT);
  for (let d = 0; d <= L + 1e-9; d += 0.25) {
    const p = pointAlong(S.path, start + d);
    const i = world.index(p.x, p.y);
    if (i < 0 || world.land[i]) continue;
    let rio = S.rioGrid[i], hEq = ice.hEq[i];
    if (row) {
      const f = channelFactorAt(ctx, p.x, p.y) ?? CHANNEL_F0;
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

export function pathHours(ctx, grid, path) {
  const { world } = ctx;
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
export function replan(ctx, obs, bergsKnown, opts = {}) {
  const { S, world, planPath, planLen, vPlan } = ctx;
  const grid = buildGrid(ctx, bergsKnown, opts);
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

export function adoptPath(ctx, res, reason, rule) {
  const { S, plan } = ctx;
  const oldRemain = pathLength(S.path) - S.pathAlong;
  S.path = res.path;
  S.pathSeg = 0; S.pathAlong = 0;
  const newRemain = pathLength(S.path);
  S.detours.push({ t: S.t, reason, path: res.path.map(p => ({ x: p.x, y: p.y })) });
  log(ctx, rule, "INFO", `REROUTE: ${reason} — new route ${newRemain.toFixed(2)} nm to ${plan[plan.length - 1].name} (was ${oldRemain.toFixed(2)} nm)`);
  log(ctx, rule, "INFO", "SET ROUTE: active route updated, ECDIS route check passed");
}
