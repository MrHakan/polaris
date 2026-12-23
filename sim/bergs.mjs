// bergs.mjs — icebergs, bergy bits and growlers: creation, drift, grounding, impact with the ship, and the
// targets the ANS is allowed to know about.

import { BERG_SIZES } from "./tables.mjs";
import { clamp, DEG, hash2, NM_M, unitOf } from "./world.mjs";
import { r1, r2, strHash } from "./util.mjs";
import { log, setAlarm } from "./journal.mjs";
import { BERG_UNCERT_NM } from "./constants.mjs";

export function makeBerg(id, size, x, y, origin, known) {
  const sz = BERG_SIZES[size];
  const h1 = hash2(strHash(id), 3, 41), h2 = hash2(strHash(id), 5, 43);
  const h = sz.h * (0.8 + 0.4 * h1), len = sz.len * (0.8 + 0.4 * h2);
  return {
    id, size, label: sz.label, x, y, h: r1(h), len: Math.round(len), draft: r1(h * sz.draftK),
    standoffNm: sz.standoffNm, known, origin, vx: 0, vy: 0, push: null, grounded: false, hit: false,
    seenVisual: false, shape: strHash(id) % 1000
  };
}

export function bergStep(ctx, dt) {
  const { S, world, ice } = ctx;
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

export function impactStep(ctx) {
  const { S, beamNm, loaNm } = ctx;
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
    setAlarm(ctx, `IMPACT_${b.id}`, lvl, `ICE IMPACT ${b.label} ${b.id} at ${v.toFixed(1)} kn — ${sev}${sev !== "MINOR" ? ": hull inspection, sound tanks" : ""}`, 7);
    if (sev !== "MINOR") { log(ctx, 7, "ALARM", "CALL MASTER"); log(ctx, 7, "ALARM", "INFORM SCC: ice impact"); }
    // A growler is pushed aside by the bow.
    const side = unitOf(sp.hdg + 90);
    b.x += side.x * 0.02; b.y += side.y * 0.02;
    S.force = true;
  }
}

export function knownBergTargets(ctx) {
  const { S, radar } = ctx;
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
