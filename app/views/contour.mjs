// contour.mjs — smooth vector lines from grid data, shared by the chart and the radar's coastline overlay.

const EDGES = { 1: "LB", 2: "BR", 3: "LR", 4: "RT", 5: "LT|BR", 6: "BT", 7: "LT", 8: "TL", 9: "TB", 10: "TR|LB", 11: "TR", 12: "RL", 13: "RB", 14: "BL" };

/** Marching squares over cell-centre values: appends [x1, y1, x2, y2] (nm) to `out`; squares with NaN are skipped. */
export function contour(f, nx, ny, cell, level, out = []) {
  const at = (p, q) => (level - p) / ((q - p) || 1e-9);
  for (let iy = 0; iy < ny - 1; iy++) for (let ix = 0; ix < nx - 1; ix++) {
    const i = iy * nx + ix, a = f[i], b = f[i + 1], c = f[i + nx + 1], d = f[i + nx];
    const code = (a >= level ? 1 : 0) | (b >= level ? 2 : 0) | (c >= level ? 4 : 0) | (d >= level ? 8 : 0);
    if (code === 0 || code === 15 || Number.isNaN(a + b + c + d)) continue;
    const x = (ix + 0.5) * cell, y = (iy + 0.5) * cell;
    const P = { B: [x + cell * at(a, b), y], R: [x + cell, y + cell * at(b, c)], T: [x + cell * at(d, c), y + cell], L: [x, y + cell * at(a, d)] };
    for (const [p, q] of EDGES[code].split("|")) out.push([...P[p], ...P[q]]);
  }
  return out;
}

/** 3×3 [1 2 1] smoothing; cells where `skip(i)` holds take no part and become NaN. */
export function smooth(src, nx, ny, skip = () => false) {
  const out = new Float32Array(src.length);
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    if (skip(i)) { out[i] = NaN; continue; }
    let s = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = ix + dx, yy = iy + dy, j = yy * nx + xx;
      if (xx < 0 || yy < 0 || xx >= nx || yy >= ny || skip(j)) continue;
      const k = (2 - Math.abs(dx)) * (2 - Math.abs(dy));
      s += k * src[j]; n += k;
    }
    out[i] = s / n;
  }
  return out;
}

/** Share of land around each cell, 0…1: its 0.5 contour is the coastline. */
export const landField = w => smooth(Float32Array.from(w.land, v => (v ? 1 : 0)), w.nx, w.ny);
export const coastline = w => contour(landField(w), w.nx, w.ny, w.cell, 0.5);
