// glacial.mjs — solid ice: icebergs and pressure ridges.

import { hash2 } from "../../../sim/world.mjs";
import { MeshBuilder } from "./mesh.mjs";
import { noise3 } from "./noise.mjs";

const ICO = (() => {
  const t = (1 + Math.sqrt(5)) / 2;
  let v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
    .map(p => { const l = Math.hypot(...p); return p.map(c => c / l); });
  let f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  const levels = [];
  levels.push({ v: v.map(p => p.slice()), f: f.map(x => x.slice()) });
  for (let lvl = 0; lvl < 3; lvl++) {
    const cache = new Map(), nv = v.map(p => p.slice()), nf = [];
    const mid = (a, b) => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (cache.has(key)) return cache.get(key);
      const p = [(nv[a][0] + nv[b][0]) / 2, (nv[a][1] + nv[b][1]) / 2, (nv[a][2] + nv[b][2]) / 2];
      const l = Math.hypot(...p);
      nv.push(p.map(c => c / l));
      cache.set(key, nv.length - 1);
      return nv.length - 1;
    };
    for (const [a, b, c] of f) { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
    v = nv; f = nf;
    levels.push({ v: v.map(p => p.slice()), f: f.map(x => x.slice()) });
  }
  return levels;
})();

/** Iceberg above and below the water, tabular or pinnacled, from its size and shape seed. */
export function buildBerg(b) {
  const big = b.size === "large" || b.size === "very_large" || b.size === "medium";
  const lvl = big ? 3 : b.size === "small" ? 2 : 1;
  const ico = ICO[lvl];
  const seed = (b.shape | 0) + 17;
  const tabular = b.size === "very_large" || (b.size === "large" && seed % 3 === 0);
  const halfL = Math.max(1.2, b.len / 2), halfW = halfL * (0.62 + 0.3 * hash2(seed, 1, 3));
  const hTop = Math.max(0.5, b.h), draft = Math.max(1.5, b.draft);
  const pos = ico.v.map(d => {
    let [x, y, z] = d;
    if (tabular) {                                   // superellipsoid → flat top, steep sides
      const e = 0.25;
      const sgn = q => Math.sign(q) * Math.pow(Math.abs(q), e);
      x = sgn(x); z = sgn(z); y = y > 0 ? Math.pow(y, 0.18) : -Math.pow(-y, 0.35);
    }
    const n1 = noise3(d[0] * 1.6 + seed, d[1] * 1.6, d[2] * 1.6, seed), n2 = noise3(d[0] * 4.2, d[1] * 4.2 + seed, d[2] * 4.2, seed + 1);
    const r = 0.72 + 0.42 * n1 + 0.16 * n2;
    let px = x * halfL * r, pz = z * halfW * r, py;
    if (y >= 0) {
      const peak = tabular ? 1 : (0.55 + 0.6 * noise3(d[0] * 2 + 5, 1, d[2] * 2, seed + 2));
      py = Math.pow(y, tabular ? 1 : 0.9) * hTop * peak * (tabular ? 1 : 1.25) * (0.9 + 0.2 * n2);
    } else {
      py = y * draft * (0.85 + 0.3 * n1);
      px *= 1.25; pz *= 1.25;                        // wider below the waterline
    }
    return [px, py, pz];
  });
  // smooth normals
  const nrm = pos.map(() => [0, 0, 0]);
  for (const [a, bb, c] of ico.f) {
    const p = pos[a], q = pos[bb], r = pos[c];
    const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
    const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    for (const k of [a, bb, c]) { nrm[k][0] += n[0]; nrm[k][1] += n[1]; nrm[k][2] += n[2]; }
  }
  const mb = new MeshBuilder();
  // flat-ish shading for a faceted look: emit per face with face normal blended with vertex normal
  for (const [a, bb, c] of ico.f) {
    const p = pos[a], q = pos[bb], r = pos[c];
    const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
    let fn = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const fl = Math.hypot(...fn) || 1; fn = fn.map(c2 => c2 / fl);
    const cy = (p[1] + q[1] + r[1]) / 3;
    const streak = hash2(Math.round(p[0] * 0.5), Math.round(p[2] * 0.5), seed);
    mb.ensure(3);
    const ids = [a, bb, c].map(k => {
      const vn = nrm[k], vl = Math.hypot(...vn) || 1;
      const n = [0.55 * fn[0] + 0.45 * vn[0] / vl, 0.55 * fn[1] + 0.45 * vn[1] / vl, 0.55 * fn[2] + 0.45 * vn[2] / vl];
      const up = n[1] / (Math.hypot(...n) || 1);
      let col;
      if (cy > 0) {
        const blue = Math.max(0, 0.5 - up) * (0.5 + 0.5 * streak);
        col = [0.93 - 0.30 * blue, 0.96 - 0.14 * blue, 1.0 - 0.02 * blue];
      } else col = [0.55, 0.85, 0.92];
      return mb.v(pos[k][0], pos[k][1], pos[k][2], n[0], n[1], n[2], ...col);
    });
    mb.tri(...ids);
  }
  return mb;
}

/** One rubble ridge: a faceted sail with blocks along its crest, appended to `mb`. */
export function buildRidge(mb, mx, my, dx, dy, L, sail, seed, base) {
  // mx, my: centre relative to the build centre (map metres, north positive); base: floe top height (m).
  const nSec = Math.max(4, Math.round(L / 5));
  const px = -dy, py = dx;
  const rnd = k => hash2(seed & 0xffff, k, (seed >>> 16) & 0xffff);
  let prev = null;
  for (let k = 0; k <= nSec; k++) {
    const t = k / nSec - 0.5;
    const taper = Math.sin(Math.PI * (t + 0.5));
    const hc = Math.max(0.15, sail * (0.55 + 0.45 * rnd(k)) * Math.pow(taper, 0.6));
    const lat = (rnd(k + 500) - 0.5) * 3;
    const cxp = mx + dx * L * t + px * lat, cyp = my + dy * L * t + py * lat;
    const w = 3.0 * hc + 2;
    const sec = {
      l: [cxp + px * w, cyp + py * w, base], c: [cxp, cyp, base + hc], r: [cxp - px * w, cyp - py * w, base]
    };
    if (prev) {
      for (const [a0, a1, b0, b1] of [[prev.l, prev.c, sec.l, sec.c], [prev.c, prev.r, sec.c, sec.r]]) {
        const u = [b0[0] - a0[0], b0[2] - a0[2], -(b0[1] - a0[1])], v = [a1[0] - a0[0], a1[2] - a0[2], -(a1[1] - a0[1])];
        let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const l = Math.hypot(...n) || 1; n = n.map(c => c / l);
        if (n[1] < 0) n = n.map(c => -c);
        const b = 0.84 + 0.14 * rnd(k * 3 + (a0 === prev.l ? 1 : 2));
        const col = [0.90 * b, 0.94 * b, 0.98 * b];
        mb.ensure(4);
        const q = [a0, b0, b1, a1].map(p => mb.v(p[0], p[2], -p[1], ...n, ...col));
        mb.quad(...q);
      }
    }
    // rubble blocks along the crest
    if (k % 2 === 1) {
      const s = 0.4 + 1.2 * rnd(k + 900) * Math.min(1, sail / 1.5);
      const bx = sec.c[0] + (rnd(k + 1300) - 0.5) * w * 0.8, by = sec.c[1] + (rnd(k + 1700) - 0.5) * w * 0.8;
      const bz = base + hc * (0.4 + 0.5 * rnd(k + 2100));
      const a = rnd(k + 2500) * Math.PI;
      const ca = Math.cos(a), sa = Math.sin(a);
      const corner = (ux, uy, uz) => [bx + (ux * ca - uy * sa) * s, by + (ux * sa + uy * ca) * s, bz + uz * s * 0.7];
      const b = 0.86 + 0.14 * rnd(k + 3000);
      const col = [0.88 * b, 0.93 * b, 0.98 * b];
      const fcs = [[[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1], [0, 1, 0]],
        [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1], [sa, 0.2, -ca]],
        [[1, 1, -1], [-1, 1, -1], [-1, 1, 1], [1, 1, 1], [-sa, 0.2, ca]],
        [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1], [ca, 0.2, sa]],
        [[-1, 1, -1], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-ca, 0.2, -sa]]];
      for (const f of fcs) {
        mb.ensure(4);
        const q = f.slice(0, 4).map(c => corner(...c)).map(p => mb.v(p[0], p[2], -p[1], f[4][0], f[4][1], -f[4][2], ...col));
        mb.quad(...q);
      }
    }
    prev = sec;
  }
}
