// events.mjs — what happens to the voyage: triggers fired at T_sim and environment ramps.

import { ICE_TYPES, TYPE_INDEX } from "./tables.mjs";
import { bearingOf, clamp, NM_M, unitOf } from "./world.mjs";
import { pointAlong, projectOnPath } from "./route.mjs";
import { angDiff, moveToward } from "./util.mjs";
import { describeTrigger } from "./scenario.mjs";
import { log } from "./journal.mjs";
import { makeBerg } from "./bergs.mjs";
import { onIceUpdate } from "./regimes.mjs";

function ramp(ctx, key, to, dur) {
  const { S } = ctx;
  S.ramps = S.ramps.filter(r => r.key !== key);
  S.ramps.push({ key, from: S.env[key], to, t0: S.t, dur: Math.max(1, dur) });
}

export function fireTriggers(ctx) {
  const { S, scenario, IB } = ctx;
  S.fired = true;
  S.triggerActive = scenario.triggers.length > 0;
  for (const tr of scenario.triggers) {
    log(ctx, "T", "INFO", `TRIGGER ${describeTrigger(tr)}`);
    switch (tr.type) {
      case "wind": ramp(ctx, "windKn", tr.to_kn, 600); ramp(ctx, "windDir", tr.dir, 600); break;
      case "visibility": ramp(ctx, "visNm", tr.to_nm, 60); ramp(ctx, "snowMmH", tr.snow_mmh, 120); break;   // fog bank rolls in
      case "sea_state": ramp(ctx, "seaState", tr.to, 120); break;
      case "air_temp": ramp(ctx, "airC", tr.to_c, 600); break;
      case "ice_decay": S.env.decayConfirmed = tr.confirmed === "yes"; break;
      case "icebreaker":
        S.ibAvail = Boolean(IB) && tr.available === "yes"; S.ibDispatchMin = tr.dispatch_min;
        if (!S.ibAvail && S.ib && S.ib.phase !== "ESCORT") { log(ctx, 16, "CAUTION", `ICEBREAKER ${S.ib.name} RECALLED — not available`); S.ib = null; }
        break;
      case "antenna_icing": S.lossTarget = tr.loss_db; S.heaterOk = tr.heater === "ok"; break;
      case "heading_fault":
        if (tr.source === "gyro") { S.heading.gyroFault = true; S.heading.gyroBiasTarget = tr.err_deg; }
        else S.heading.gnssOk = false;
        break;
      case "ice_intrusion": applyIntrusion(ctx, tr); break;
      case "calving": applyCalving(ctx, tr); break;
      case "growler": applyGrowler(ctx, tr); break;
      default: break;
    }
  }
  S.force = true;
}

function applyIntrusion(ctx, tr) {
  const { S, ice, regimeH } = ctx;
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
  onIceUpdate(ctx);
  log(ctx, 14, "INFO", `ICE CHART RECEIVED: ${ICE_TYPES[TYPE_INDEX[tr.ice]].label} ${tr.conc}/10 tongue ${tr.length_nm}×${tr.width_nm} nm, ${tr.ahead_nm} nm ahead (${nCells} cells)`);
}

function applyCalving(ctx, tr) {
  const { S, world } = ctx;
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
    log(ctx, "T", "INFO", `${parent.label} ${parent.id} breaks up: ${tr.growlers} pieces (not reported)`);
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

function applyGrowler(ctx, tr) {
  const { S } = ctx;
  const proj = projectOnPath(S.path, S.ship, S.pathSeg);
  const p = pointAlong(S.path, proj.along + tr.ahead_nm);
  const q = pointAlong(S.path, proj.along + tr.ahead_nm + 0.05);
  const right = unitOf(bearingOf(q.x - p.x, q.y - p.y) + 90);
  const k = S.bergs.filter(b => b.origin === "hidden").length;
  S.bergs.push(makeBerg(`X${k + 1}`, tr.size, p.x + right.x * tr.offset_nm, p.y + right.y * tr.offset_nm, "not reported", false));
}

export function envStep(ctx) {
  const { S } = ctx;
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
