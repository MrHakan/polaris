// world.mjs — static geography built deterministically from chart.json: land / glacier mask, terrain height,
// bathymetry, distance to land. Pure (no DOM). Coordinates: x east, y north, nautical miles, origin = SW corner.
//
// ASSUMPTION: the area ("Polaris Sound") is a synthetic training area, not a real chart. Islands are noisy
// ellipses, depth grows with distance from land, banks are authored shoals. Do not use for navigation.

export const NM_M = 1852;

// ---------------------------------------------------------------------------------------------------------
// Deterministic noise
// ---------------------------------------------------------------------------------------------------------
export function hash2(ix, iy, seed = 0) {
  let h = (ix | 0) * 374761393 + (iy | 0) * 668265263 + (seed | 0) * 2246822519;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

const smooth = t => t * t * (3 - 2 * t);

export function valueNoise(x, y, seed = 0) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = smooth(x - ix), fy = smooth(y - iy);
  const a = hash2(ix, iy, seed), b = hash2(ix + 1, iy, seed);
  const c = hash2(ix, iy + 1, seed), d = hash2(ix + 1, iy + 1, seed);
  return a + (b - a) * fx + (c - a) * fy + (a - b - c + d) * fx * fy;
}

/** Fractal noise in [0, 1). */
export function fbm(x, y, seed = 0, octaves = 4) {
  let sum = 0, amp = 0.5, norm = 0, f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise(x * f, y * f, seed + o * 101);
    norm += amp;
    amp *= 0.5;
    f *= 2.03;
  }
  return sum / norm;
}

/** Seeded generator in [0, 1). `rng.state` can be read and written, so a run can be snapshotted and resumed. */
export function makeRng(seed) {
  let s = (seed >>> 0) || 1;
  const rng = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Object.defineProperty(rng, "state", { get: () => s, set: v => { s = v >>> 0; } });
}

// ---------------------------------------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------------------------------------
export const DEG = Math.PI / 180;
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const lerp = (a, b, t) => a + (b - a) * t;

/** True bearing (deg, 0 = north, clockwise) of the vector (dx east, dy north). */
export const bearingOf = (dx, dy) => (Math.atan2(dx, dy) / DEG + 360) % 360;
/** Unit vector (east, north) of a true bearing. */
export const unitOf = deg => ({ x: Math.sin(deg * DEG), y: Math.cos(deg * DEG) });

export function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const L2 = dx * dx + dy * dy;
  const t = L2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / L2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// ---------------------------------------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------------------------------------
export const LAND_SEA = 0, LAND_ROCK = 1, LAND_GLACIER = 2;

function islandShape(isl) {
  const rot = (isl.rot ?? 0) * DEG, elong = isl.elong ?? 1, seed = isl.seed ?? 1;
  const rough = isl.rough ?? 0.3, r0 = isl.r;
  return (x, y) => {
    const dx = x - isl.cx, dy = y - isl.cy;
    const qx = (dx * Math.cos(rot) + dy * Math.sin(rot)) / elong;
    const qy = -dx * Math.sin(rot) + dy * Math.cos(rot);
    const th = Math.atan2(qy, qx);
    const rr = r0 * (1 + rough * (fbm(Math.cos(th) * 1.7 + 10, Math.sin(th) * 1.7 + 10, seed, 4) - 0.5) * 2);
    const detail = 0.22 * r0 * (fbm(x * 1.3, y * 1.3, seed + 7, 4) - 0.5);
    const q = Math.hypot(qx, qy) + detail;
    return { inside: q < rr, depthIn: (rr - q) / rr, th };
  };
}

/**
 * Build the static world.
 * @returns {{nx, ny, cell, width, height, land:Uint8Array, elev:Float32Array, depth:Float32Array,
 *            distLand:Float32Array, islands, banks, glacierFronts, origin, lat(y), lon(x,y), ...}}
 */
export function buildWorld(chart) {
  const cell = chart.cell_nm;
  const nx = Math.round(chart.width_nm / cell), ny = Math.round(chart.height_nm / cell);
  const N = nx * ny;
  const land = new Uint8Array(N), elev = new Float32Array(N), depth = new Float32Array(N);
  const shapes = (chart.islands ?? []).map(islandShape);

  for (let iy = 0; iy < ny; iy++) {
    for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix, x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
      for (let k = 0; k < shapes.length; k++) {
        const s = shapes[k](x, y);
        if (!s.inside) continue;
        const isl = chart.islands[k];
        const h = (isl.h_m ?? 300) * Math.pow(clamp(s.depthIn, 0, 1), 0.55) * (0.65 + 0.35 * fbm(x * 0.9, y * 0.9, 77, 3));
        if (h + 2 > elev[i]) elev[i] = h + 2;
        let type = LAND_ROCK;
        if (isl.glacier) {
          const dir = isl.glacier.dir * DEG;
          // Bearing from island centre to the point, compared with the glacier sector.
          const b = Math.atan2(x - isl.cx, y - isl.cy);
          let diff = Math.abs(((b - dir) / DEG + 540) % 360 - 180);
          if (diff < (isl.glacier.spread ?? 40) || s.depthIn > 0.35) type = LAND_GLACIER;
        } else if (s.depthIn > 0.55 && (isl.ice_cap ?? false)) type = LAND_GLACIER;
        land[i] = Math.max(land[i], type);
      }
    }
  }

  // Distance to land (nm), 8-connected chamfer transform, two passes.
  const distLand = new Float32Array(N).fill(1e9);
  for (let i = 0; i < N; i++) if (land[i]) distLand[i] = 0;
  const a = cell, b = cell * Math.SQRT2;
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    let d = distLand[i];
    if (ix > 0) d = Math.min(d, distLand[i - 1] + a);
    if (iy > 0) {
      d = Math.min(d, distLand[i - nx] + a);
      if (ix > 0) d = Math.min(d, distLand[i - nx - 1] + b);
      if (ix < nx - 1) d = Math.min(d, distLand[i - nx + 1] + b);
    }
    distLand[i] = d;
  }
  for (let iy = ny - 1; iy >= 0; iy--) for (let ix = nx - 1; ix >= 0; ix--) {
    const i = iy * nx + ix;
    let d = distLand[i];
    if (ix < nx - 1) d = Math.min(d, distLand[i + 1] + a);
    if (iy < ny - 1) {
      d = Math.min(d, distLand[i + nx] + a);
      if (ix < nx - 1) d = Math.min(d, distLand[i + nx + 1] + b);
      if (ix > 0) d = Math.min(d, distLand[i + nx - 1] + b);
    }
    distLand[i] = d;
  }
  // Cells far from any island in a world without land: cap.
  for (let i = 0; i < N; i++) if (distLand[i] > 1e8) distLand[i] = 50;

  // Bathymetry (m below chart datum).
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    if (land[i]) { depth[i] = 0; continue; }
    const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
    const dl = distLand[i];
    let d = 4 + 260 * (1 - Math.exp(-dl / 2.6)) + 36 * (fbm(x * 0.45, y * 0.45, 303, 4) - 0.5);
    if (dl < 0.45) d = Math.min(d, 2 + dl * 40 + 10 * fbm(x * 2, y * 2, 404, 2));
    for (const bank of chart.banks ?? []) {
      const r = Math.hypot(x - bank.cx, y - bank.cy) / bank.r;
      if (r < 1.6) {
        const w = smooth(clamp(r / 1.6, 0, 1));
        d = Math.min(d, bank.depth + (d - bank.depth) * w + 2.5 * (fbm(x * 3, y * 3, 505, 2) - 0.5));
      }
    }
    depth[i] = Math.max(1, Math.round(d * 10) / 10);
  }

  // Glacier fronts: sea cells touching glacier land, grouped per authored front (nearest).
  const fronts = (chart.glacier_fronts ?? []).map(f => ({ ...f, cells: [] }));
  if (fronts.length) {
    for (let iy = 1; iy < ny - 1; iy++) for (let ix = 1; ix < nx - 1; ix++) {
      const i = iy * nx + ix;
      if (land[i]) continue;
      if (land[i - 1] === 2 || land[i + 1] === 2 || land[i - nx] === 2 || land[i + nx] === 2) {
        const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
        let best = null, bd = Infinity;
        for (const f of fronts) {
          const d = Math.hypot(x - f.x, y - f.y);
          if (d < bd) { bd = d; best = f; }
        }
        if (best && bd < (best.reach_nm ?? 3)) best.cells.push([x, y]);
      }
    }
  }

  const lat0 = chart.origin?.lat ?? 79.75, lon0 = chart.origin?.lon ?? 16;
  const world = {
    nx, ny, cell, N, width: nx * cell, height: ny * cell,
    land, elev, depth, distLand, glacierFronts: fronts,
    islands: chart.islands ?? [], banks: chart.banks ?? [],
    origin: { lat: lat0, lon: lon0 },
    lat: y => lat0 + y / 60,
    lon: (x, y) => lon0 + x / (60 * Math.cos((lat0 + y / 60) * DEG)),
    yOfLat: lat => (lat - lat0) * 60,
    xOfLon: (lon, y) => (lon - lon0) * 60 * Math.cos((lat0 + y / 60) * DEG),
    index(x, y) {
      const ix = Math.floor(x / cell), iy = Math.floor(y / cell);
      if (ix < 0 || iy < 0 || ix >= nx || iy >= ny) return -1;
      return iy * nx + ix;
    },
    isLand(x, y) { const i = this.index(x, y); return i < 0 ? false : land[i] > 0; },
    depthAt(x, y) { const i = this.index(x, y); return i < 0 ? 300 : depth[i]; },
    distLandAt(x, y) { const i = this.index(x, y); return i < 0 ? 50 : distLand[i]; },
    inside(x, y) { return x >= 0 && y >= 0 && x < nx * cell && y < ny * cell; }
  };
  return world;
}

/** Format latitude / longitude as degrees and decimal minutes. */
export function fmtLat(lat) {
  const h = lat >= 0 ? "N" : "S", a = Math.abs(lat), d = Math.floor(a), m = (a - d) * 60;
  return `${String(d).padStart(2, "0")}°${m.toFixed(2).padStart(5, "0")}′${h}`;
}
export function fmtLon(lon) {
  const h = lon >= 0 ? "E" : "W", a = Math.abs(lon), d = Math.floor(a), m = (a - d) * 60;
  return `${String(d).padStart(3, "0")}°${m.toFixed(2).padStart(5, "0")}′${h}`;
}
