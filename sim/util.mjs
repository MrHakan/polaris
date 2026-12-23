// util.mjs — small numeric helpers shared by the engine modules.

import { clamp } from "./world.mjs";

/** Signed smallest difference a − b between two bearings, degrees in [−180, 180). */
export const angDiff = (a, b) => ((a - b + 540) % 360) - 180;
export const moveToward = (v, target, step) => v + clamp(target - v, -step, step);
export const strHash = s => { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
export const r1 = v => Math.round(v * 10) / 10;
export const r2 = v => Math.round(v * 100) / 100;
export const pct = f => `${f >= 0 ? "+" : "−"}${Math.abs(Math.round(f * 100))} %`;

export const segDist = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / L2, 0, 1) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};

/** Box mean over 2r+1 cells along one axis; NaN cells (land) are skipped and stay NaN. */
export function boxMean(src, out, nx, ny, r, horizontal) {
  for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
    const i = iy * nx + ix;
    if (Number.isNaN(src[i])) { out[i] = NaN; continue; }
    let s = 0, n = 0;
    for (let d = -r; d <= r; d++) {
      const xx = horizontal ? ix + d : ix, yy = horizontal ? iy : iy + d;
      if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
      const v = src[yy * nx + xx];
      if (Number.isNaN(v)) continue;
      s += v; n++;
    }
    out[i] = n ? s / n : src[i];
  }
}
