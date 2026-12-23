// ice.mjs — sea-ice field: regimes, drift, deformation (convergence -> ridging/pressure, divergence -> leads),
// new-ice growth in open water. Pure (no DOM). Deterministic.
//
// Model (all OWN, illustrative — see README "# ASSUMPTION"):
//  * Material description. Each cell carries the origin (ox, oy) of the ice now at its centre. Initial ice
//    properties (partial concentrations per POLARIS type, floe form, ridging, regime) are sampled at the origin,
//    so regime boundaries and floe textures drift without numerical blurring.
//  * Drift = free drift (wind factor 2 % reduced in compact ice, 28° to the right of the wind, northern
//    hemisphere) + surface current. Near land / fast ice the component towards the solid boundary is removed
//    and the rest damped, so onshore drift converges (pressure, ridging) and offshore drift opens a flaw lead.
//  * Deformation: div u (1/h) from the drift field. A material area factor J (stored as ln J) follows the
//    continuity equation d(lnJ)/dt = −div u. Concentration = C0(origin) · J. When it would exceed 10/10,
//    new ice rafts first, then the excess area becomes ridges (equivalent thickness `ridgeAdd`).
//  * Freezing: open water skims over with new ice at a rate ∝ (−1.8 °C − T_air).
//  * Pressure index 0..3 from the current convergence rate in compact ice (≥ 9.5/10).

import { ICE_TYPES, NT, TYPE_INDEX, FORM_CODES } from "./tables.mjs";
import { fbm, clamp, DEG, pointInPolygon, segmentDistance, LAND_SEA } from "./world.mjs";

export const ICE_STEP_S = 120;            // ice dynamics time step
export const REGIME_BLEND_NM = 1.2;       // width of the transition band between ice regimes (OWN)
const REGIME_EDGE_NOISE_NM = 0.35;        // irregularity of regime edges
const REGIME_FAST_NOISE_NM = 0.12;        // fast-ice edge: sharp but irregular
const WIND_FACTOR = 0.02;                 // free drift / wind speed
const TURN_DEG = 28;                      // drift to the right of the wind (NH)
const FREEZE_K = 0.035;                   // 1/h/°C new-ice skim rate of sheltered open water (leads)
const RIDGE_TENTHS_PER_M = 6;             // ridged tenths per metre of added equivalent thickness
const NO_ORIGIN = -1e6;
// Convergence rate (1/h) thresholds for ice pressure slight / moderate / severe in compact ice (OWN).
export const PRESSURE_CONV = Object.freeze([0.03, 0.07, 0.15]);

const FORM_CODE_OF = FORM_CODES.map(f => f.code);
const TYPE_H = Float64Array.from(ICE_TYPES, t => t.h);
export const FORM_INDEX = Object.freeze(Object.fromEntries(FORM_CODES.map((f, i) => [f.code, i])));
export const PRESSURE_LABELS = ["None", "Slight", "Moderate", "Severe"];

/** Broken-ice factor per form code (OWN): floes are pushed aside, not all broken; level/fast ice = 1. */
export const FORM_RESIST = Object.freeze({ "0": 0.3, "1": 0.3, "2": 0.35, "3": 0.4, "4": 0.45, "5": 0.5, "6": 0.65, "7": 0.8, "8": 1.0, "9": 0.5, "X": 0.6 });

/**
 * Equivalent level-ice thickness (m) a ship meets in a cell (OWN): concentration-weighted mean thickness ×
 * (Ct/10)³ × broken-ice factor of the floe form, + ridge term 0.2 · ridged fraction · (sail + keel ≈ 3.85 sail).
 */
export function equivalentThickness(conc, ridgedTenths, sailM, formCode = "X", off = 0) {
  let ct = 0, hs = 0;
  for (let k = 0; k < NT; k++) { const c = conc[off + k]; ct += c; hs += c * TYPE_H[k]; }
  if (ct <= 0) return 0;
  const hMean = hs / ct;
  const c = Math.min(ct, 10) / 10;
  const ridge = 0.2 * (ridgedTenths / 10) * 3.85 * sailM;
  return c * c * c * hMean * (FORM_RESIST[formCode] ?? 0.5) + c * ridge;
}

const initialCache = new WeakMap();

/**
 * Everything about the ice that follows from the chart alone: initial material fields, fast ice, the solid
 * boundary with its normals, and the mesoscale wind pattern. Built once per chart and shared by every run.
 */
function initialIce(world, chart) {
  if (!initialCache.has(chart)) initialCache.set(chart, buildInitialIce(world, chart));
  return initialCache.get(chart);
}

function buildInitialIce(world, chart) {
  const { nx, ny, cell, N, land } = world;
  const regimes = (chart.regimes ?? []).map((r, i) => ({ ...r, idx: i }));

  // Distance to a named island's coast (for "near" regimes), chamfer per island on demand.
  const islandDist = new Map();
  function distToIsland(name) {
    if (islandDist.has(name)) return islandDist.get(name);
    const isl = world.islands.find(s => s.name === name);
    const d = new Float32Array(N).fill(1e9);
    if (isl) {
      // Land cells belonging to this island = land cells nearer this island's centre than any other.
      for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
        const i = iy * nx + ix;
        if (!land[i]) continue;
        const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
        let best = null, bd = Infinity;
        for (const s of world.islands) {
          const dd = Math.hypot((x - s.cx) / ((s.elong ?? 1) * s.r), (y - s.cy) / s.r);
          if (dd < bd) { bd = dd; best = s; }
        }
        if (best === isl) d[i] = 0;
      }
      chamfer(d, nx, ny, cell);
    }
    islandDist.set(name, d);
    return d;
  }

  // ---------------------------------------------------------------------------------------------------
  // Initial (material) fields on the grid
  // ---------------------------------------------------------------------------------------------------
  const c0 = new Float32Array(N * NT);
  const floe0 = new Uint8Array(N).fill(FORM_INDEX.X);
  const regime0 = new Uint8Array(N).fill(255);
  const ridge0 = new Float32Array(N);
  const sail0 = new Float32Array(N);
  const fast = new Uint8Array(N);

  // Signed distance (nm, + inside) of a point to a regime's area: polygon, or a distance band off an island.
  function regimeSigned(r, x, y, i) {
    if (r.poly) {
      if (r.poly.length < 3) return null;
      let d = Infinity;
      for (let k = 0, j = r.poly.length - 1; k < r.poly.length; j = k++) {
        d = Math.min(d, segmentDistance(x, y, r.poly[j][0], r.poly[j][1], r.poly[k][0], r.poly[k][1]));
      }
      return pointInPolygon(x, y, r.poly) ? d : -d;
    }
    if (r.near) {
      const d = distToIsland(r.near.island)[i];
      const lo = r.near.min_nm ?? 0, hi = r.near.max_nm;
      return lo > 0 ? Math.min(d - lo, hi - d) : hi - d;
    }
    return null;
  }

  // Regimes are layered in chart order (a later regime covers earlier ones). Real ice-regime boundaries are
  // neither straight nor sharp: each layer fades out across a transition band of REGIME_BLEND_NM beyond its
  // (noise-displaced) edge, so concentrations, stages, ridging and floe sizes change gradually. Fast ice keeps
  // a sharp (but irregular) edge.
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    if (land[i] !== LAND_SEA) continue;
    const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
    const conc = new Float64Array(NT);
    let ridged = 0, sail = 0, form = "X", regIdx = 255, isFast = false, any = false;
    for (const r of regimes) {
      const sd = regimeSigned(r, x, y, i);
      if (sd === null) continue;
      const amp = r.fast ? REGIME_FAST_NOISE_NM : REGIME_EDGE_NOISE_NM;
      const s2 = sd + amp * 2 * (fbm(x / 1.6 + r.idx * 7.31, y / 1.6 - r.idx * 3.17, 4401 + r.idx * 13, 3) - 0.5);
      // Full cover inside, fading out over the band *outside* the edge: an upper regime overlaps the one below
      // instead of both fading at a shared edge (which would let the open-water background show through).
      const a = r.fast ? (s2 > 0 ? 1 : 0) : smoothstep(-(r.blend_nm ?? REGIME_BLEND_NM), 0, s2);
      if (a <= 0) continue;
      any = true;
      const spec = r.conc ?? {};
      for (let k = 0; k < NT; k++) conc[k] *= 1 - a;
      for (const [key, v] of Object.entries(spec)) {
        const k = TYPE_INDEX[key];
        if (k === undefined) throw new RangeError(`Unknown ice type ${key} in regime ${r.id}`);
        conc[k] += v * a;
      }
      ridged = ridged * (1 - a) + (r.ridged ?? 0) * a;
      sail = sail * (1 - a) + (r.sail_m ?? 0) * a;
      if (a >= 0.5) { form = r.form ?? "X"; regIdx = r.idx; isFast = Boolean(r.fast); }
    }
    if (!any) continue;
    regime0[i] = regIdx;
    if (isFast) fast[i] = 1;
    let ctSpec = 0;
    for (let k = 0; k < NT; k++) ctSpec += conc[k];
    // Spatial modulation of the total concentration (floe-field patchiness), weaker in compact ice.
    const n1 = fbm(x * 0.9, y * 0.9, 911, 4) - 0.5;
    const amp = isFast ? 0 : 0.28 - 0.22 * smoothstep(8.5, 9.8, ctSpec);
    const m = clamp(1 + amp * 2 * n1, 0, 10 / Math.max(ctSpec, 1e-6));
    for (let k = 0; k < NT; k++) c0[i * NT + k] = conc[k] * m;
    floe0[i] = FORM_INDEX[form] ?? FORM_INDEX.X;
    const rn = fbm(x * 1.7, y * 1.7, 1201, 3);
    ridge0[i] = Math.max(0, ridged * (0.5 + rn));
    sail0[i] = sail * (0.8 + 0.4 * rn);
  }

  // Solid = land or fast ice: no drift, no material source.
  const solid = new Uint8Array(N);
  for (let i = 0; i < N; i++) solid[i] = land[i] || fast[i] ? 1 : 0;
  const distSolid = new Float32Array(N).fill(1e9);
  for (let i = 0; i < N; i++) if (solid[i]) distSolid[i] = 0;
  chamfer(distSolid, nx, ny, cell);
  // Outward normal of the solid boundary (gradient of distSolid).
  const nxs = new Float32Array(N), nys = new Float32Array(N);
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    const gx = (distSolid[iy * nx + Math.min(nx - 1, ix + 1)] - distSolid[iy * nx + Math.max(0, ix - 1)]);
    const gy = (distSolid[Math.min(ny - 1, iy + 1) * nx + ix] - distSolid[Math.max(0, iy - 1) * nx + ix]);
    const g = Math.hypot(gx, gy);
    if (g > 0) { nxs[i] = gx / g; nys[i] = gy / g; }
  }

  // Static mesoscale wind variation fields (direction ±6°, speed ±8 % over ~10 nm), computed once.
  const windDirN = new Float32Array(N), windSpdN = new Float32Array(N);
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell, i = iy * nx + ix;
    windDirN[i] = (fbm(x / 11, y / 11, 2101, 2) - 0.5) * 12 * DEG;
    windSpdN[i] = 1 + (fbm(x / 10, y / 10, 2203, 2) - 0.5) * 0.16;
  }

  return { regimes, fast, solid, distSolid, nxs, nys, windDirN, windSpdN, pristine: { c0, floe0, regime0, ridge0, sail0 } };
}

/**
 * @param world  from buildWorld
 * @param chart  chart.json (regimes, …)
 */
export function createIceField(world, chart) {
  const { nx, ny, cell, N, land } = world;
  const { regimes, fast, solid, distSolid, nxs, nys, windDirN, windSpdN, pristine } = initialIce(world, chart);
  // Material fields of this run (an ice-chart update rewrites them).
  const c0 = pristine.c0.slice(), floe0 = pristine.floe0.slice(), regime0 = pristine.regime0.slice();
  const ridge0 = pristine.ridge0.slice(), sail0 = pristine.sail0.slice();

  // ---------------------------------------------------------------------------------------------------
  // Dynamic state
  // ---------------------------------------------------------------------------------------------------
  const ox = new Float32Array(N), oy = new Float32Array(N);
  const lnJ = new Float32Array(N), newIce = new Float32Array(N), ridgeAdd = new Float32Array(N);
  const regime = new Uint8Array(N);
  const u = new Float32Array(N), v = new Float32Array(N), div = new Float32Array(N);
  // Derived
  const conc = new Float32Array(N * NT), ct = new Float32Array(N), hEq = new Float32Array(N);
  const ridged = new Float32Array(N), sail = new Float32Array(N), pressure = new Uint8Array(N), floe = new Uint8Array(N);
  // Scratch
  const tox = new Float32Array(N), toy = new Float32Array(N), tlnJ = new Float32Array(N), tnew = new Float32Array(N),
    tridge = new Float32Array(N), treg = new Uint8Array(N);

  const field = {
    nx, ny, cell, N, world, regimes, fast, solid, distSolid,
    c0, floe0, regime0, ridge0, sail0,
    ox, oy, lnJ, newIce, ridgeAdd, regime, u, v, div,
    conc, ct, hEq, ridged, sail, pressure, floe,
    version: 0, t: 0, lastStepT: -Infinity,
    reset, step, sample, concAt, regimeStats, applyIntrusion, snapshot, restore
  };

  function reset() {
    c0.set(pristine.c0); floe0.set(pristine.floe0); regime0.set(pristine.regime0);
    ridge0.set(pristine.ridge0); sail0.set(pristine.sail0);
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      ox[i] = (ix + 0.5) * cell; oy[i] = (iy + 0.5) * cell;
    }
    lnJ.fill(0); newIce.fill(0); ridgeAdd.fill(0); u.fill(0); v.fill(0); div.fill(0);
    regime.set(regime0);
    field.t = 0; field.lastStepT = -Infinity;
    material = { id: 0 };
    matValid = false;
    derive();
    field.version = 1;
  }

  // The material fields change only when an ice-chart update rewrites them, so snapshots share one copy per edit.
  let material = { id: 0 };
  function materialCopy() {
    if (!material.c0) material = { id: material.id, c0: c0.slice(), floe0: floe0.slice(), regime0: regime0.slice(), ridge0: ridge0.slice(), sail0: sail0.slice() };
    return material;
  }

  function snapshot() {
    return {
      t: field.t, lastStepT: field.lastStepT, version: field.version, material: materialCopy(),
      ox: ox.slice(), oy: oy.slice(), lnJ: lnJ.slice(), newIce: newIce.slice(), ridgeAdd: ridgeAdd.slice(),
      regime: regime.slice(), u: u.slice(), v: v.slice(), div: div.slice()
    };
  }

  function restore(s) {
    if (s.material.id !== material.id) {
      const m = s.material;
      c0.set(m.c0); floe0.set(m.floe0); regime0.set(m.regime0); ridge0.set(m.ridge0); sail0.set(m.sail0);
      material = m;
    }
    ox.set(s.ox); oy.set(s.oy); lnJ.set(s.lnJ); newIce.set(s.newIce); ridgeAdd.set(s.ridgeAdd);
    regime.set(s.regime); u.set(s.u); v.set(s.v); div.set(s.div);
    field.t = s.t; field.lastStepT = s.lastStepT; field.version = s.version;
    matValid = false;
    derive();
  }

  function blurSeaFluid(src, out) {
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (solid[i]) { out[i] = 0; continue; }
      let sum = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = iy + dy;
        if (yy < 0 || yy >= ny) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = ix + dx;
          if (xx < 0 || xx >= nx) continue;
          const j = yy * nx + xx;
          if (solid[j]) continue;
          sum += src[j]; n++;
        }
      }
      out[i] = sum / n;
    }
  }

  // Bilinear sample of the initial (material) grid at material coordinates; out = NT partial concentrations.
  function materialAt(mx, my, out) {
    out.fill(0);
    if (!(mx > NO_ORIGIN / 2)) return 0;
    const gx = clamp(mx / cell - 0.5, 0, nx - 1.001), gy = clamp(my / cell - 0.5, 0, ny - 1.001);
    const ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy;
    const j0 = iy * nx + ix;
    let tot = 0;
    for (let q = 0; q < 4; q++) {
      const j = q === 0 ? j0 : q === 1 ? j0 + 1 : q === 2 ? j0 + nx : j0 + nx + 1;
      if (land[j]) continue; // no ice from land; fast-ice material is valid (fast ice is static anyway)
      const w = q === 0 ? (1 - fx) * (1 - fy) : q === 1 ? fx * (1 - fy) : q === 2 ? (1 - fx) * fy : fx * fy;
      if (w === 0) continue;
      const o = j * NT;
      for (let k = 0; k < NT; k++) out[k] += w * c0[o + k];
    }
    for (let k = 0; k < NT; k++) tot += out[k];
    return tot;
  }

  const nearestIdx = (mx, my) => {
    const ix = clamp(Math.floor(mx / cell), 0, nx - 1), iy = clamp(Math.floor(my / cell), 0, ny - 1);
    return iy * nx + ix;
  };

  // ---------------------------------------------------------------------------------------------------
  // Drift field
  // ---------------------------------------------------------------------------------------------------
  const cBlur = new Float32Array(N), tu = new Float32Array(N), tv = new Float32Array(N), tb = new Float32Array(N);
  // Free-drift direction (wind + mesoscale variation + turning angle) per cell, cached per wind direction.
  const driftSin = new Float64Array(N), driftCos = new Float64Array(N);
  let driftFor = NaN;
  function driftDirections(windDir) {
    if (windDir === driftFor) return;
    const wTo = (windDir + 180) * DEG;
    for (let i = 0; i < N; i++) {
      const dir = wTo + windDirN[i] + TURN_DEG * DEG;           // clockwise turn = to the right
      driftSin[i] = Math.sin(dir); driftCos[i] = Math.cos(dir);
    }
    driftFor = windDir;
  }

  // Separable box blur of a field over sea cells (radius r cells), result in `out`.
  function blurSea(src, out, r) {
    for (let iy = 0; iy < ny; iy++) {
      const row = iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        let s = 0, n = 0;
        for (let xx = Math.max(0, ix - r); xx <= Math.min(nx - 1, ix + r); xx++) {
          if (land[row + xx]) continue;
          s += src[row + xx]; n++;
        }
        tb[row + ix] = n ? s / n : 0;
        tu[row + ix] = n;                      // sea-cell count per row window (weights for pass 2)
      }
    }
    for (let ix = 0; ix < nx; ix++) {
      for (let iy = 0; iy < ny; iy++) {
        const i = iy * nx + ix;
        if (land[i]) { out[i] = 0; continue; }
        let s = 0, n = 0;
        for (let yy = Math.max(0, iy - r); yy <= Math.min(ny - 1, iy + r); yy++) {
          const j = yy * nx + ix, w = tu[j];
          s += tb[j] * w; n += w;
        }
        out[i] = n ? s / n : 0;
      }
    }
  }

  function velocityField(env) {
    const W = env.windKn;
    driftDirections(env.windDir);
    const cu = env.currentKn * Math.sin(env.currentDir * DEG), cv = env.currentKn * Math.cos(env.currentDir * DEG);
    blurSea(ct, cBlur, 3);
    for (let i = 0; i < N; i++) {
      if (solid[i]) { u[i] = 0; v[i] = 0; continue; }
      const ns = windSpdN[i];
      // Compact pack drifts slower (internal stress), from the regionally smoothed concentration.
      const c = Math.min(cBlur[i], 10) / 10;
      const alpha = WIND_FACTOR * (1 - 0.35 * c * c * c * c);
      u[i] = W * ns * alpha * driftSin[i] + cu;
      v[i] = W * ns * alpha * driftCos[i] + cv;
    }
    // Coherent pack: two smoothing passes (internal stress transmits motion), then the solid-boundary condition.
    for (let pass = 0; pass < 2; pass++) {
      blurSeaFluid(u, tu); blurSeaFluid(v, tv);
      u.set(tu); v.set(tv);
    }
    for (let i = 0; i < N; i++) {
      if (solid[i]) continue;
      const ds = distSolid[i];
      if (ds >= 1.6) continue;
      let uu = u[i], vv = v[i];
      const s = smoothstep(0.1, 1.6, ds);
      // Component towards the solid boundary (−normal) removed progressively; tangential damped.
      const un = uu * nxs[i] + vv * nys[i];
      if (un < 0) { uu -= (1 - s) * un * nxs[i]; vv -= (1 - s) * un * nys[i]; }
      const damp = 0.35 + 0.65 * s;
      u[i] = uu * damp; v[i] = vv * damp;
    }
    // Divergence (1/h): kn / nm.
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (solid[i]) { div[i] = 0; continue; }
      const iL = solid[i - 1] || ix === 0 ? i : i - 1, iR = ix === nx - 1 || solid[i + 1] ? i : i + 1;
      const iD = iy === 0 || solid[i - nx] ? i : i - nx, iU = iy === ny - 1 || solid[i + nx] ? i : i + nx;
      // One-sided towards a solid boundary uses the boundary velocity 0 (it is a wall).
      const uL = ix > 0 && solid[i - 1] ? 0 : u[iL], uR = ix < nx - 1 && solid[i + 1] ? 0 : u[iR];
      const vD = iy > 0 && solid[i - nx] ? 0 : v[iD], vU = iy < ny - 1 && solid[i + nx] ? 0 : v[iU];
      const dxs = (ix > 0 && ix < nx - 1 ? 2 : 1) * cell, dys = (iy > 0 && iy < ny - 1 ? 2 : 1) * cell;
      div[i] = (uR - uL) / dxs + (vU - vD) / dys;
    }
  }

  // ---------------------------------------------------------------------------------------------------
  // Step
  // ---------------------------------------------------------------------------------------------------
  const tmpC = new Float32Array(NT);
  const expJ = new Float64Array(N);
  // Initial-ice sample at each cell's origin: partial concentrations and their sum. Valid until the origins move
  // or the material is rewritten; step() fills it and derive() reads it again.
  const mat = new Float32Array(N * NT), matCt = new Float64Array(N);
  let matValid = false;
  function sampleMaterial(i) {
    const tot = matCt[i] = materialAt(ox[i], oy[i], tmpC), o = i * NT;
    for (let k = 0; k < NT; k++) mat[o + k] = tmpC[k];
    return tot;
  }

  function step(dtS, env) {
    field.t += dtS;
    velocityField(env);
    const dth = dtS / 3600;
    for (let i = 0; i < N; i++) if (!solid[i]) expJ[i] = Math.exp(lnJ[i]);
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (solid[i]) { tox[i] = ox[i]; toy[i] = oy[i]; tlnJ[i] = lnJ[i]; tnew[i] = newIce[i]; tridge[i] = ridgeAdd[i]; treg[i] = regime[i]; continue; }
      const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
      const xd = x - u[i] * dth, yd = y - v[i] * dth;
      const gx = clamp(xd / cell - 0.5, 0, nx - 1.001), gy = clamp(yd / cell - 0.5, 0, ny - 1.001);
      const jx = Math.floor(gx), jy = Math.floor(gy), fx = gx - jx, fy = gy - jy;
      const j0 = jy * nx + jx;
      let wv = 0, sx = 0, sy = 0, m = 0, sn = 0, sr = 0, bestW = -1, reg = regime[i];
      for (let q = 0; q < 4; q++) {
        const j = q === 0 ? j0 : q === 1 ? j0 + 1 : q === 2 ? j0 + nx : j0 + nx + 1;
        const w = q === 0 ? (1 - fx) * (1 - fy) : q === 1 ? fx * (1 - fy) : q === 2 ? (1 - fx) * fy : fx * fy;
        if (solid[j]) continue;                 // land / fast ice: no source (open water appears)
        sn += w * newIce[j];
        sr += w * ridgeAdd[j];
        if (w > bestW) { bestW = w; reg = regime[j]; }
        if (!(ox[j] > NO_ORIGIN / 2)) continue; // open water with no ice material
        wv += w; sx += w * ox[j]; sy += w * oy[j]; m += w * expJ[j];
      }
      if (wv > 1e-6) {
        tox[i] = sx / wv; toy[i] = sy / wv; tlnJ[i] = Math.log(Math.max(m, 1e-6));
      } else {
        tox[i] = NO_ORIGIN; toy[i] = NO_ORIGIN; tlnJ[i] = 0;
      }
      tnew[i] = sn; tridge[i] = sr; treg[i] = reg;
    }
    ox.set(tox); oy.set(toy); lnJ.set(tlnJ); newIce.set(tnew); ridgeAdd.set(tridge); regime.set(treg);

    // Continuity, ridging, freezing.
    const freeze = env.airC < -1.8 ? 1 - Math.exp(-FREEZE_K * (-1.8 - env.airC) * dth) : 0;
    for (let i = 0; i < N; i++) {
      if (solid[i]) continue;
      const d = div[i] * dth;
      lnJ[i] = clamp(lnJ[i] - d, -6, 3);
      newIce[i] *= Math.exp(-d);
      const ct0 = sampleMaterial(i);
      let base = ct0 * Math.exp(lnJ[i]);
      let total = base + newIce[i];
      if (total > 10) {
        let excess = total - 10;
        const r = Math.min(newIce[i], excess);
        newIce[i] -= r; excess -= r;
        ridgeAdd[i] += r / 10 * ICE_TYPES[0].h * 2;  // rafted new ice (double layer)
        if (excess > 1e-6 && ct0 > 0) {
          let hs = 0;
          for (let k = 0; k < NT; k++) hs += tmpC[k] * ICE_TYPES[k].h;
          ridgeAdd[i] += excess / 10 * (hs / ct0);
          base = 10 - newIce[i];
          lnJ[i] = Math.log(base / ct0);
        }
        total = base + newIce[i];
      }
      // Sheltered open water (leads in the pack) skims over; open sea with waves does not (shelter = (C̄/10)²).
      if (freeze > 0 && total < 10) {
        const sh = Math.min(cBlur[i], 10) / 10;
        newIce[i] += (10 - total) * freeze * sh * sh;
      }
    }
    matValid = true;
    derive();
    field.lastStepT = field.t;
    field.version++;
  }

  function derive() {
    for (let i = 0; i < N; i++) {
      const o = i * NT;
      if (land[i]) {
        for (let k = 0; k < NT; k++) conc[o + k] = 0;
        ct[i] = 0; hEq[i] = 0; ridged[i] = 0; sail[i] = 0; pressure[i] = 0; floe[i] = FORM_INDEX.X;
        continue;
      }
      let tot;
      if (fast[i]) {
        tot = 0;
        for (let k = 0; k < NT; k++) { conc[o + k] = c0[o + k]; tot += c0[o + k]; }
        floe[i] = FORM_INDEX["8"];
        ridged[i] = ridge0[i]; sail[i] = sail0[i];
      } else {
        const ct0 = matValid ? matCt[i] : sampleMaterial(i);
        const J = Math.exp(lnJ[i]);
        tot = 0;
        for (let k = 0; k < NT; k++) { const c = mat[o + k] * J; conc[o + k] = c; tot += c; }
        conc[o + TYPE_INDEX.new] += newIce[i];
        tot += newIce[i];
        if (tot > 10) {                          // numerical overshoot guard
          const s = 10 / tot;
          for (let k = 0; k < NT; k++) conc[o + k] *= s;
          tot = 10;
        }
        const j = ox[i] > NO_ORIGIN / 2 ? nearestIdx(ox[i], oy[i]) : -1;
        const old = tot - newIce[i];
        floe[i] = j < 0 || old < newIce[i] ? (newIce[i] > 0.5 ? FORM_INDEX["1"] : FORM_INDEX.X) : floe0[j];
        const r0 = j < 0 ? 0 : ridge0[j] * Math.min(1, J);
        ridged[i] = Math.min(10, r0 + RIDGE_TENTHS_PER_M * ridgeAdd[i]);
        sail[i] = Math.max(j < 0 ? 0 : sail0[j], ridgeAdd[i] > 0.02 ? 0.6 + 2.2 * Math.sqrt(ridgeAdd[i]) : 0);
        if (ct0 <= 0) floe[i] = newIce[i] > 0.5 ? FORM_INDEX["1"] : FORM_INDEX.X;
      }
      ct[i] = tot;
      const conv = -div[i];
      pressure[i] = tot < 9.5 || conv < PRESSURE_CONV[0] ? 0 : conv < PRESSURE_CONV[1] ? 1 : conv < PRESSURE_CONV[2] ? 2 : 3;
      hEq[i] = equivalentThickness(conc, ridged[i], sail[i], FORM_CODE_OF[floe[i]], o);
    }
  }

  // ---------------------------------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------------------------------
  /** Partial concentrations at a point (bilinear of cell values). */
  function concAt(x, y, out = new Float32Array(NT)) {
    out.fill(0);
    const gx = clamp(x / cell - 0.5, 0, nx - 1.001), gy = clamp(y / cell - 0.5, 0, ny - 1.001);
    const ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy;
    const ws = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
    const is = [iy * nx + ix, iy * nx + ix + 1, (iy + 1) * nx + ix, (iy + 1) * nx + ix + 1];
    let wsum = 0;
    for (let q = 0; q < 4; q++) {
      if (land[is[q]]) continue;
      wsum += ws[q];
      for (let k = 0; k < NT; k++) out[k] += ws[q] * conc[is[q] * NT + k];
    }
    if (wsum > 0 && wsum < 1) for (let k = 0; k < NT; k++) out[k] /= wsum;
    return out;
  }

  function bil(arr, x, y) {
    const gx = clamp(x / cell - 0.5, 0, nx - 1.001), gy = clamp(y / cell - 0.5, 0, ny - 1.001);
    const ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy;
    const i = iy * nx + ix;
    return (1 - fx) * (1 - fy) * arr[i] + fx * (1 - fy) * arr[i + 1] + (1 - fx) * fy * arr[i + nx] + fx * fy * arr[i + nx + 1];
  }

  /** Ice at a point: {ct, hEq, ridged, sail, pressure, floe(code), regime(idx), fast, u, v, conc}. */
  function sample(x, y) {
    const i = world.index(clamp(x, 0, world.width - 1e-6), clamp(y, 0, world.height - 1e-6));
    return {
      ct: bil(ct, x, y), hEq: bil(hEq, x, y), ridged: bil(ridged, x, y), sail: bil(sail, x, y),
      pressure: pressure[i], floe: FORM_CODES[floe[i]].code, regime: regime[i], fast: Boolean(fast[i]),
      u: bil(u, x, y), v: bil(v, x, y), div: div[i], conc: concAt(x, y)
    };
  }

  /** Area-weighted statistics per regime (for the automatic Egg Codes). */
  function regimeStats() {
    const R = regimes.length, NF = FORM_CODES.length;
    const n = new Uint32Array(R), pressureMax = new Uint8Array(R), pressureN = new Uint32Array(R);
    const sx = new Float64Array(R), sy = new Float64Array(R), sRidged = new Float64Array(R), sSail = new Float64Array(R);
    const sConc = new Float64Array(R * NT), formW = new Float64Array(R * NT * NF);
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix, r = regime[i];
      if (land[i] || r >= R) continue;
      n[r]++;
      sx[r] += (ix + 0.5) * cell; sy[r] += (iy + 0.5) * cell;
      const f0 = fast[i] ? FORM_INDEX["8"] : floe[i];
      for (let k = 0; k < NT; k++) {
        const c = conc[i * NT + k];
        if (!c) continue;
        sConc[r * NT + k] += c;
        // New ice is never given a floe size; grey ice in leads forms cakes.
        const f = k === TYPE_INDEX.new ? FORM_INDEX.X : f0 === FORM_INDEX.X && k <= TYPE_INDEX.gw ? FORM_INDEX["2"] : f0;
        formW[(r * NT + k) * NF + f] += c;
      }
      sRidged[r] += ridged[i]; sSail[r] += sail[i];
      if (pressure[i] > 0) { pressureN[r]++; if (pressure[i] > pressureMax[r]) pressureMax[r] = pressure[i]; }
    }
    return regimes.filter(r => n[r.idx] > 0).map(({ idx, id, name, fast: isFast }) => {
      const cells = n[idx], forms = {};
      ICE_TYPES.forEach((t, k) => {
        let best = -1, bw = 0;
        for (let f = 0; f < NF; f++) { const w = formW[(idx * NT + k) * NF + f]; if (w > bw) { bw = w; best = f; } }
        if (best >= 0) forms[t.key] = FORM_CODES[best].code;
      });
      return {
        idx, id, name, fast: Boolean(isFast), cells, areaNm2: cells * cell * cell, cx: sx[idx] / cells, cy: sy[idx] / cells,
        conc: Array.from(sConc.subarray(idx * NT, (idx + 1) * NT), c => c / cells), forms,
        ridged: sRidged[idx] / cells, sail: sSail[idx] / cells, pressureMax: pressureMax[idx], pressureFrac: pressureN[idx] / cells
      };
    });
  }

  /**
   * Ice chart update: a tongue of `typeKey` ice at `conc` tenths drifts in. `poly` in current coordinates.
   * The material at the origin of each covered cell is replaced (so it then drifts with the pack).
   */
  function applyIntrusion(poly, typeKey, concT, form = "5", ridgedT = 3, sailM = 1.6, regimeIdx = null, fadeNm = 0.3) {
    const k = TYPE_INDEX[typeKey];
    if (k === undefined) throw new RangeError(`Unknown ice type ${typeKey}`);
    let n = 0;
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (solid[i]) continue;
      const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
      if (!pointInPolygon(x, y, poly)) continue;
      // The tongue fades in over `fadeNm` from its edge (no hard step), with patchy floes inside.
      let dEdge = Infinity;
      for (let k = 0, j = poly.length - 1; k < poly.length; j = k++) dEdge = Math.min(dEdge, segmentDistance(x, y, poly[j][0], poly[j][1], poly[k][0], poly[k][1]));
      const fade = smoothstep(0, fadeNm, dEdge);
      const edge = (0.85 + 0.15 * fbm(x * 2, y * 2, 3301, 2)) * fade;   // core ≈ the charted concentration
      let j;
      if (ox[i] > NO_ORIGIN / 2) j = nearestIdx(ox[i], oy[i]);
      else { j = i; ox[i] = x; oy[i] = y; lnJ[i] = 0; }
      const o = j * NT;
      let old = 0;
      for (let q = 0; q < NT; q++) old += c0[o + q];
      const add = Math.min(concT * edge, 10);
      const keep = Math.max(0, Math.min(old, 10 - add));
      const s = old > 0 ? keep / old : 0;
      for (let q = 0; q < NT; q++) c0[o + q] *= s;
      c0[o + k] += add;
      ridge0[j] = Math.max(ridge0[j], ridgedT * fade);
      sail0[j] = Math.max(sail0[j], sailM * fade);
      if (fade >= 0.5) {                      // the tongue's own regime and floe form where it dominates
        floe0[j] = FORM_INDEX[form];
        if (regimeIdx !== null) { regime0[j] = regimeIdx; regime[i] = regimeIdx; }
      }
      if (lnJ[i] < 0) lnJ[i] = 0;
      n++;
    }
    material = { id: material.id + 1 };
    matValid = false;
    derive();
    field.version++;
    return n;
  }

  reset();
  return field;
}

function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** In-place 8-connected chamfer distance transform (values 0 = source, large = unknown). */
export function chamfer(d, nx, ny, cell) {
  const a = cell, b = cell * Math.SQRT2;
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    let v = d[i];
    if (ix > 0) v = Math.min(v, d[i - 1] + a);
    if (iy > 0) {
      v = Math.min(v, d[i - nx] + a);
      if (ix > 0) v = Math.min(v, d[i - nx - 1] + b);
      if (ix < nx - 1) v = Math.min(v, d[i - nx + 1] + b);
    }
    d[i] = v;
  }
  for (let iy = ny - 1; iy >= 0; iy--) for (let ix = nx - 1; ix >= 0; ix--) {
    const i = iy * nx + ix;
    let v = d[i];
    if (ix < nx - 1) v = Math.min(v, d[i + 1] + a);
    if (iy < ny - 1) {
      v = Math.min(v, d[i + nx] + a);
      if (ix < nx - 1) v = Math.min(v, d[i + nx + 1] + b);
      if (ix > 0) v = Math.min(v, d[i + nx - 1] + b);
    }
    d[i] = v;
  }
  for (let i = 0; i < d.length; i++) if (d[i] > 1e8) d[i] = 50;
}
