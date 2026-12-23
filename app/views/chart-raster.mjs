// chart-raster.mjs — the painted layers of the ice chart: sea floor tint, ice, pressure hatch and land, as small
// canvases in grid space (north up) that the chart scales to the screen, plus the vector lines that go with them
// (coast, depth contours, regime edges). All read-only on the simulation.

import { CT_CLASSES, ctClass, FAST_ICE_COLOR, FORM_CODES, FORM_FLOE_M, ICE_TYPES, NT, rioLevel } from "../../sim/tables.mjs";
import { fbm, hash2 } from "../../sim/world.mjs";
import { clamp } from "../dom.mjs";
import { coastline, contour, landField, smooth } from "./contour.mjs";

const rgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const pack = (c, a = 255) => ((a << 24) | (c[2] << 16) | (c[1] << 8) | c[0]) >>> 0;      // little-endian RGBA

/** How each brightness level treats the standard colours: washed towards `wash` by `k`, hues unchanged. */
export const LIGHT = {
  day: { wash: [252, 251, 245], k: 0.4, land: [226, 208, 163], snow: [250, 250, 246], ice: [236, 244, 248], shade: 1, desk: "#b3c3b8", paper: "#fbfaf4", ink: "#12231d", soft: "#12231d59", water: "#1d4f7c", ship: "#12231d", mag: "#b0126b", berg: "#0f3d5c" },
  dusk: { wash: [20, 32, 27], k: 0.46, land: [112, 103, 80], snow: [150, 154, 148], ice: [148, 163, 170], shade: 0.9, desk: "#17221d", paper: "#1a2721", ink: "#e6efe9", soft: "#e6efe94d", water: "#8fb9dc", ship: "#f2f7f3", mag: "#ff7cbd", berg: "#e6f3fb" },
  night: { wash: [5, 9, 7], k: 0.76, land: [38, 36, 28], snow: [54, 58, 55], ice: [52, 60, 63], shade: 0.8, desk: "#070c0a", paper: "#080d0b", ink: "#93a69b", soft: "#93a69b40", water: "#45647c", ship: "#a9bcb1", mag: "#c75a93", berg: "#8fa9b8" }
};
export const washed = (hex, light) => { const L = LIGHT[light]; return mix(rgb(hex), L.wash, L.k); };
const cssRgb = c => `rgb(${c.map(Math.round).join(" ")})`;

const OPEN_WATER = CT_CLASSES[1].color, RIO_BASE = { NORMAL: "#2f9e63", ELEVATED: "#f0a030", SPECIAL: "#e0483c" };

/** Colour key of an ice colouring: [css colour, label]. */
export function colourKey(mode, light) {
  const c = hex => cssRgb(washed(hex, light));
  switch (mode) {
    case "sod": return [[c(OPEN_WATER), "Open water"], ...["new", "gw", "tfy1", "tfy2", "mfy", "tkfy", "sy", "hmy"].map(k => ICE_TYPES.find(t => t.key === k)).map(t => [c(t.sod), t.label.replace(/ice, (\d).*/, "ice $1").replace(" ice", "")])];
    case "rio": return [[c(RIO_BASE.NORMAL), "Normal, RIO 0 and up"], [c(RIO_BASE.ELEVATED), "Elevated risk"], [c(RIO_BASE.SPECIAL), "Special consideration"]];
    case "natural": return [];
    default: return [[c(OPEN_WATER), "Open water"], [c(CT_CLASSES[2].color), "1–3 tenths"], [c(CT_CLASSES[3].color), "4–6"], [c(CT_CLASSES[4].color), "7–8"], [c(CT_CLASSES[5].color), "9–10"], [c(FAST_ICE_COLOR), "Fast ice"]];
  }
}

function canvasOf(w, h) { return Object.assign(document.createElement("canvas"), { width: w, height: h }); }

export function createRaster(sim) {
  const { world: w, ice } = sim, { nx, ny, N, cell } = w;

  // ---- static geography ----
  const landMask = landField(w), coast = coastline(w);
  const glacierMask = smooth(smooth(Float32Array.from(w.land, v => (v === 2 ? 1 : 0)), nx, ny), nx, ny);
  const depthField = Float32Array.from(w.depth, (d, i) => (w.land[i] ? 0 : d));
  const contours = [sim.safetyDepthM, 20, 50, 100, 200].map(level => ({ level, safety: level === sim.safetyDepthM, segs: contour(depthField, nx, ny, cell, level) }));
  let landImg = null, landLight = null;

  function land(light) {
    if (landLight === light) return landImg;
    const S = 6, W = nx * S, H = ny * S, L = LIGHT[light];
    const cv = landImg ?? canvasOf(W, H), g = cv.getContext("2d"), img = g.createImageData(W, H), px = new Uint32Array(img.data.buffer);
    const height = new Float32Array(W * H);
    const bil = (f, gx, gy) => {
      const ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy, i = iy * nx + ix;
      return (f[i] * (1 - fx) + f[i + 1] * fx) * (1 - fy) + (f[i + nx] * (1 - fx) + f[i + nx + 1] * fx) * fy;
    };
    const grid = (x, y) => [clamp((x + 0.5) / S - 0.5, 0, nx - 1.001), clamp(ny - (y + 0.5) / S - 0.5, 0, ny - 1.001)];
    const cover = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const [gx, gy] = grid(x, y), o = y * W + x;
      cover[o] = clamp((bil(landMask, gx, gy) - 0.5) * S * 0.9 + 0.5, 0, 1);
      if (cover[o]) height[o] = bil(w.elev, gx, gy) * (0.72 + 0.56 * fbm(gx * 0.55, gy * 0.55, 77, 4)) + 26 * fbm(gx * 1.9, gy * 1.9, 78, 3);
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const o = y * W + x;
      if (!cover[o]) continue;
      const hx = height[y * W + Math.min(W - 1, x + 1)] - height[y * W + Math.max(0, x - 1)], hy = height[Math.min(H - 1, y + 1) * W + x] - height[Math.max(0, y - 1) * W + x];
      const lit = clamp(1 + (hx + hy) / 95 * -0.5, 0.62, 1.14) * L.shade;     // light from the north-west
      const [gx, gy] = grid(x, y);
      const rock = mix(L.land, L.snow, clamp((height[o] - 190) / 150, 0, 0.85));
      const base = mix(rock, L.ice, clamp((bil(glacierMask, gx, gy) + 0.25 * (fbm(gx * 1.3, gy * 1.3, 79, 3) - 0.5) - 0.45) * 5, 0, 1));
      px[o] = pack(base.map(c => clamp(c * lit, 0, 255)), Math.round(cover[o] * 255));
    }
    g.putImageData(img, 0, 0);
    landImg = cv; landLight = light;
    return cv;
  }

  // ---- sea floor tint ----
  let seaImg = null, seaLight = null;
  function sea(light) {
    if (seaLight === light) return seaImg;
    const cv = seaImg ?? canvasOf(nx, ny), g = cv.getContext("2d"), img = g.createImageData(nx, ny), px = new Uint32Array(img.data.buffer);
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const d = w.depth[iy * nx + ix];
      px[(ny - 1 - iy) * nx + ix] = pack(washed(d < sim.safetyDepthM ? "#5a9bd0" : d < 20 ? "#86bbe2" : d < 50 ? "#aed3ee" : "#cfe4f5", light).map(Math.round));
    }
    g.putImageData(img, 0, 0);
    seaImg = cv; seaLight = light;
    return cv;
  }

  // ---- ice ----
  const FREE = 250, FAST = 251;
  const cat = new Uint8Array(N), catColor = new Uint32Array(256);
  let iceImg = null, iceKey = "", iceAt = 0;

  /** The ice layer for a colouring mode; `hurry` allows a coarser or slightly older picture while playing. */
  function iceLayer(state, mode, light, hurry) {
    const S = hurry ? 2 : 4;
    const key = `${state.iceVersion}|${mode}|${light}|${mode === "rio" ? state.rioKey : ""}`;
    const now = performance.now();
    if (iceImg?.S >= S && iceKey === key) return iceImg.cv;
    if (hurry && iceImg && iceKey.split("|").slice(1, 3).join() === `${mode},${light}` && now - iceAt < (mode === "natural" ? 600 : 250)) return iceImg.cv;
    iceKey = key; iceAt = now;
    const W = nx * S, H = ny * S;
    const cv = iceImg?.S === S ? iceImg.cv : canvasOf(W, H), g = cv.getContext("2d"), img = g.createImageData(W, H), px = new Uint32Array(img.data.buffer);
    iceImg = { cv, S };
    const tint = hex => washed(hex, light), A = 236;
    const classColor = CT_CLASSES.map(c => pack(tint(c.color).map(Math.round), A)), fastColor = pack(tint(FAST_ICE_COLOR).map(Math.round), A);
    const ctColor = ct => { for (let k = 0; k < CT_CLASSES.length; k++) if (ct < CT_CLASSES[k].max) return classColor[Math.max(1, k)]; return classColor.at(-1); };

    const byClass = mode === "chart" || mode === "sod";
    if (byClass) {
      catColor[FREE] = classColor[1]; catColor[FAST] = fastColor;
      if (mode === "chart") {
        for (const r of state.regimes) catColor[r.idx] = pack(tint(ctClass(Math.max(0.06, r.egg.ct)).color).map(Math.round), A);
        for (let i = 0; i < N; i++) cat[i] = ice.fast[i] ? FAST : ice.regime[i];
      } else {
        ICE_TYPES.forEach((t, k) => { catColor[k] = pack(tint(t.sod).map(Math.round), A); });
        for (let i = 0; i < N; i++) cat[i] = ice.ct[i] < 0.5 ? FREE : oldestStage(i);
      }
    }
    const L = LIGHT[light], levels = Object.fromEntries(Object.entries(RIO_BASE).map(([k, v]) => [k, rgb(v)]));
    const is = [0, 0, 0, 0], ws = [0, 0, 0, 0];
    for (let py = 0; py < H; py++) {
      const gy = clamp(ny - (py + 0.5) / S - 0.5, 0, ny - 1.001), iy = Math.floor(gy), fy = gy - iy;
      for (let qx = 0; qx < W; qx++) {
        const gx = clamp((qx + 0.5) / S - 0.5, 0, nx - 1.001), ix = Math.floor(gx), fx = gx - ix, i0 = iy * nx + ix;
        is[0] = i0; is[1] = i0 + 1; is[2] = i0 + nx; is[3] = i0 + nx + 1;
        ws[0] = (1 - fx) * (1 - fy); ws[1] = fx * (1 - fy); ws[2] = (1 - fx) * fy; ws[3] = fx * fy;
        let sum = 0, best = -1;
        for (let q = 0; q < 4; q++) { if (w.land[is[q]]) ws[q] = 0; sum += ws[q]; if (ws[q] > 0 && (best < 0 || ws[q] > ws[best])) best = q; }
        if (best < 0) continue;                                    // land all round: the land layer covers it
        let c;
        if (byClass) {
          // The category with the largest weight among the four cells: smooth edges instead of cell squares.
          let bw = 0, bc = cat[is[best]];
          for (let q = 0; q < 4; q++) {
            if (!ws[q]) continue;
            let s = 0;
            for (let r = 0; r < 4; r++) if (ws[r] && cat[is[r]] === cat[is[q]]) s += ws[r];
            if (s > bw) { bw = s; bc = cat[is[q]]; }
          }
          c = catColor[bc];
        } else if (mode === "ct") {
          let ct = 0, fast = 0;
          for (let q = 0; q < 4; q++) if (ws[q]) { ct += ws[q] * ice.ct[is[q]]; fast += ws[q] * ice.fast[is[q]]; }
          c = fast > sum / 2 ? fastColor : ctColor(ct / sum);
        } else if (mode === "rio") {
          let r = 0;
          for (let q = 0; q < 4; q++) if (ws[q]) r += ws[q] * state.rioGrid[is[q]];
          r /= sum;
          const lvl = rioLevel(r, state.ship.iceClass);
          c = pack(mix(L.wash, levels[lvl], (1 - L.k) * (lvl === "NORMAL" ? clamp(0.3 + r / 34, 0.3, 1) : clamp(0.6 + Math.abs(r) / 30, 0.6, 1))).map(Math.round), A);
        } else {
          c = pack(mix(floes(is[best], (qx + 0.5) / S * cell, (ny - (py + 0.5) / S) * cell), L.wash, light === "day" ? 0 : L.k).map(Math.round));
        }
        px[py * W + qx] = c;
      }
    }
    g.putImageData(img, 0, 0);
    return cv;
  }

  /** Thickest stage present with ≥ 1/10, else the largest: the stage colour of a cell. */
  function oldestStage(i) {
    let best = 0, bc = 0;
    for (let k = NT - 1; k >= 0; k--) { const c = ice.conc[i * NT + k]; if (c >= 1) return k; if (c > bc) { bc = c; best = k; } }
    return best;
  }

  /** Floes seen from above: jittered Voronoi cells in material coordinates, so the pattern drifts with the ice. */
  function floes(i, x, y) {
    const ct = ice.ct[i], WATER = [28, 48, 66], ICE = [238, 243, 248];
    if (ice.fast[i]) return [232, 238, 244];
    if (ct < 0.05) return WATER;
    const has = ice.ox[i] > -1e5, ox = has ? ice.ox[i] + x - ((i % nx) + 0.5) * cell : x, oy = has ? ice.oy[i] + y - (Math.floor(i / nx) + 0.5) * cell : y;
    const size = Math.max(0.03, (FORM_FLOE_M[FORM_CODES[ice.floe[i]].code] || 40) / 1852), newF = ice.conc[i * NT] / Math.max(ct, 0.01);
    let s;
    if (size < 0.06) s = 0.15 + 0.85 * ct / 10 * (0.85 + 0.15 * hash2(Math.floor(ox * 300), Math.floor(oy * 300), 5));
    else {
      const gx = ox / size, gy = oy / size, cx = Math.floor(gx), cy = Math.floor(gy);
      let d1 = 9, d2 = 9, id = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const qx = cx + dx, qy = cy + dy, d = Math.hypot(gx - qx - hash2(qx, qy, 11), gy - qy - hash2(qx, qy, 13));
        if (d < d1) { d2 = d1; d1 = d; id = hash2(qx, qy, 17); } else if (d < d2) d2 = d;
      }
      s = id < ct / 10 * (1 - newF) ? (d2 - d1 < 0.06 ? 0.7 : 0.94) : 0.1 + 0.5 * newF;
    }
    return mix(WATER, ICE, clamp(s * (1 - 0.012 * ice.ridged[i] * hash2(Math.floor(ox * 120), Math.floor(oy * 120), 23)), 0, 1));
  }

  // ---- pressure and ridging hatch ----
  let hatchImg = null, hatchKey = "";
  function hatch(state, light) {
    const key = `${state.iceVersion}|${light}`;
    if (hatchKey === key) return hatchImg;
    hatchKey = key;
    const S = 4, W = nx * S, H = ny * S, cv = hatchImg ??= canvasOf(W, H), g = cv.getContext("2d"), img = g.createImageData(W, H), px = new Uint32Array(img.data.buffer);
    const ink = rgb(LIGHT[light].ink);
    const heavy = pack(ink, 200), light1 = pack(ink, 120), ridge = pack(ink, 62);
    for (let py = 0; py < H; py++) for (let qx = 0; qx < W; qx++) {
      const gx = clamp((qx + 0.5) / S - 0.5, 0, nx - 1.001), gy = clamp(ny - (py + 0.5) / S - 0.5, 0, ny - 1.001);
      const ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy, i = iy * nx + ix;
      if (ice.solid[i]) continue;
      const bil = f => (f[i] * (1 - fx) + f[i + 1] * fx) * (1 - fy) + (f[i + nx] * (1 - fx) + f[i + nx + 1] * fx) * fy;
      const p = Math.round(bil(ice.pressure));
      if (p > 0 && (qx + py) % (9 - p * 2) < 1.5) px[py * W + qx] = p > 1 ? heavy : light1;
      else if (p === 0 && (qx - py + 4096) % 10 === 0 && bil(ice.ridged) >= 4.5) px[py * W + qx] = ridge;
    }
    g.putImageData(img, 0, 0);
    return cv;
  }

  // ---- regime edges ----
  let edges = { v: -1, segs: [] };
  function regimeEdges(state) {
    if (edges.v === state.iceVersion) return edges.segs;
    const isLand = i => w.land[i] > 0, present = new Set();
    for (let i = 0; i < N; i++) if (!w.land[i]) present.add(ice.regime[i]);
    const segs = [], ind = new Float32Array(N);
    for (const r of present) {
      for (let i = 0; i < N; i++) ind[i] = ice.regime[i] === r ? 1 : 0;
      contour(smooth(ind, nx, ny, isLand), nx, ny, cell, 0.5, segs);
    }
    edges = { v: state.iceVersion, segs };
    return segs;
  }

  return { land, sea, iceLayer, hatch, regimeEdges, coast, contours };
}
