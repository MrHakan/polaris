// radarview.mjs — ice-navigation radar PPI (canvas 2D, no libraries). Reads sim.world / sim.ice / sim.state only.
//
//   const rv = createRadarView(canvas, { world, ice, chart });
//   rv.render(state, performance.now());   // from requestAnimationFrame while visible
//   rv.setRange(6); rv.setBand('auto'|'X'|'S'); rv.setOrientation('north'|'head');
//   rv.setGain(0..1); rv.setSea(0..1); rv.setRain(0..1); rv.setIceMode(true|false|null); rv.resize(); rv.dispose();
//
// Video model (OWN, illustrative): the PPI holds a polar echo buffer (720 bearing bins × 320 range bins) in the
// radar's own bearing frame. The sweep rotates in wall-clock time (X-band 24 rpm, S-band 20 rpm); each bearing bin
// the sweep crosses is recomputed from the world and the engine state:
//   land with radar shadow behind high ground (elevation angle from the 28 m antenna), sea ice (rough/ridged ice
//   strong, level and new ice weak, leads dark, floe-edge texture in material coordinates so it drifts with the
//   ice), sea clutter (engine clutter radius, damped by ice, SEA control), snow clutter (X ≫ S, RAIN control),
//   icebergs painted only when the engine detected them on that band in its last scan (big bergs shadow the
//   sector behind them), antenna icing loss (R⁻⁴ → range × 10^(−dB/40), slight beam blur) and the heading
//   reference error: echoes are sampled at true bearing β − bias, so with a faulty gyro the whole picture is
//   rotated against the ENC coastline overlay. Ice mode = scan-to-scan averaging (smoother, longer persistence).

import { RADAR_BANDS, FORM_CODES, FORM_FLOE_M, NT, RADAR_ANTENNA_M } from "./tables.mjs";
import { valueNoise } from "./world.mjs";

const RANGES = [0.75, 1.5, 3, 6, 12, 24];
const RING_STEP = { 0.75: 0.25, 1.5: 0.25, 3: 0.5, 6: 1, 12: 2, 24: 4 };
const NB = 1080;                // 1/3° bearing bins
const NR = 320;                 // range bins
const BIN_DEG = 360 / NB;
const DEG = Math.PI / 180;
const NM_M = 1852;
const MAX_IMG = 680;            // offscreen PPI image cap (px)
const H_ICE = 1;                // m, effective height of ice returns (shadow / horizon)

const FORM_CODE_OF = FORM_CODES.map(f => f.code);
// Floe-texture frequency (cycles per nm) per form index: floe boundaries every ~floe diameter.
const FLOE_FREQ = FORM_CODE_OF.map(c => {
  const m = FORM_FLOE_M[c];
  if (!m) return 1.2;                       // fast ice: few long cracks
  return Math.min(60, Math.max(1.5, NM_M / Math.max(m, 25)));
});

const COL = {
  bg: "#02060f",
  ppiBg: [3, 10, 24],
  ring: "rgba(90, 190, 170, 0.55)",
  ringText: "rgba(140, 220, 200, 0.9)",
  scale: "rgba(110, 200, 180, 0.8)",
  text: "#9fe3cf",
  textDim: "#5f9f90",
  warn: "#ffb020",
  alarm: "#ff4040",
  heading: "rgba(230, 245, 240, 0.85)",
  coast: "rgba(255, 70, 200, 0.85)",
  route: "rgba(90, 200, 255, 0.6)",
  arpa: "#7dffd2",
  own: "#e8fff8"
};

// Echo palette: deep navy -> amber -> yellow -> pale yellow (classic modern radar video).
function buildPalette() {
  const stops = [
    [0.0, [3, 10, 24]], [0.06, [10, 22, 40]], [0.22, [96, 46, 4]], [0.45, [205, 112, 0]],
    [0.72, [255, 192, 24]], [1.0, [255, 246, 190]]
  ];
  const pal = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let k = 0;
    while (k < stops.length - 2 && v > stops[k + 1][0]) k++;
    const [v0, c0] = stops[k], [v1, c1] = stops[k + 1];
    const f = Math.min(1, Math.max(0, (v - v0) / (v1 - v0)));
    const r = Math.round(c0[0] + (c1[0] - c0[0]) * f), g = Math.round(c0[1] + (c1[1] - c0[1]) * f), b = Math.round(c0[2] + (c1[2] - c0[2]) * f);
    pal[i] = (255 << 24) | (b << 16) | (g << 8) | r;   // little-endian RGBA
  }
  return pal;
}
const PALETTE = buildPalette();

// Fast integer hash -> [0, 1).
function rnd(a, b, c) {
  let h = (a * 374761393 + b * 668265263 + c * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const wrap360 = a => ((a % 360) + 360) % 360;
const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "—");
const pad3 = v => (Number.isFinite(v) ? String(Math.round(wrap360(v)) % 360).padStart(3, "0") : "———");

export function createRadarView(canvas, { world, ice, chart } = {}) {
  if (!canvas) throw new TypeError("createRadarView: canvas required");
  const ctx = canvas.getContext("2d");
  const off = document.createElement("canvas");
  const offCtx = off.getContext("2d");

  // Controls
  let rangeNm = 6, bandMode = "auto", orientation = "north", gain = 0.6, sea = 0.3, rain = 0, iceModeOverride = null;

  // Polar echo buffer and per-bin paint times (radar bearing frame).
  const echo = new Float32Array(NB * NR);
  const paintT = new Float64Array(NB).fill(-1e12);
  const fade = new Float32Array(NB);
  let sweepDeg = 0, lastNow = null, scanCount = 0, needFull = true, lastBand = null;

  // Canvas geometry
  let dpr = 1, W = 0, H = 0, cx = 0, cy = 0, radius = 0, imgSize = 0;
  let img = null, img32 = null, pixIdx = null, pixBin = null, pixR = null, nPix = 0;

  // Range tables
  const rNm = new Float32Array(NR), rM = new Float32Array(NR);
  const pfIce = new Float32Array(NR), pfLand = new Float32Array(NR), clutA = new Float32Array(NR), snowA = new Float32Array(NR);

  // ENC coastline overlay: land/sea cell edges (world nm), computed once.
  const coast = buildCoast(world);

  function buildCoast(w) {
    if (!w) return new Float32Array(0);
    const segs = [];
    const { nx, ny, cell, land } = w;
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      if (!land[iy * nx + ix]) continue;
      const x0 = ix * cell, y0 = iy * cell, x1 = x0 + cell, y1 = y0 + cell;
      if (ix > 0 && !land[iy * nx + ix - 1]) segs.push(x0, y0, x0, y1);
      if (ix < nx - 1 && !land[iy * nx + ix + 1]) segs.push(x1, y0, x1, y1);
      if (iy > 0 && !land[(iy - 1) * nx + ix]) segs.push(x0, y0, x1, y0);
      if (iy < ny - 1 && !land[(iy + 1) * nx + ix]) segs.push(x0, y1, x1, y1);
    }
    return Float32Array.from(segs);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Geometry
  // ---------------------------------------------------------------------------------------------------------
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const cssW = canvas.clientWidth || canvas.width || 300, cssH = canvas.clientHeight || canvas.height || 300;
    W = Math.max(1, Math.round(cssW * dpr));
    H = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== W) canvas.width = W;
    if (canvas.height !== H) canvas.height = H;
    const margin = Math.round((Math.min(cssW, cssH) < 420 ? 16 : 24) * dpr);
    radius = Math.max(10, Math.floor(Math.min(W, H) / 2 - margin));
    cx = Math.round(W / 2); cy = Math.round(H / 2);
    imgSize = Math.min(MAX_IMG, radius * 2);
    off.width = imgSize; off.height = imgSize;
    img = offCtx.createImageData(imgSize, imgSize);
    img32 = new Uint32Array(img.data.buffer);
    // Pixel -> (display bearing bin, range bin) lookup for every pixel inside the circle.
    const half = imgSize / 2, r2max = half * half;
    const idx = [], bins = [], rs = [];
    for (let py = 0; py < imgSize; py++) {
      for (let px = 0; px < imgSize; px++) {
        const dx = px + 0.5 - half, dy = py + 0.5 - half;
        const d2 = dx * dx + dy * dy;
        if (d2 >= r2max) continue;
        const ang = wrap360(Math.atan2(dx, -dy) / DEG);
        idx.push(py * imgSize + px);
        bins.push(Math.floor(ang / BIN_DEG) % NB);
        rs.push(Math.min(NR - 1, Math.floor(Math.sqrt(d2) / half * NR)));
      }
    }
    pixIdx = Uint32Array.from(idx); pixBin = Uint32Array.from(bins, b => b * NR); pixR = Uint16Array.from(rs); nPix = idx.length;
  }

  function setRange(nm) {
    let best = RANGES[0];
    for (const r of RANGES) if (Math.abs(Math.log(r / nm)) < Math.abs(Math.log(best / nm))) best = r;
    if (best !== rangeNm) { rangeNm = best; needFull = true; }
    return rangeNm;
  }
  function setBand(b) { if (["auto", "X", "S"].includes(b)) { bandMode = b; } return bandMode; }
  function setOrientation(o) { if (o === "north" || o === "head") orientation = o; return orientation; }
  function setGain(v) { gain = clamp(Number(v) || 0, 0, 1); return gain; }   // applies to new video as the sweep passes
  function setSea(v) { sea = clamp(Number(v) || 0, 0, 1); return sea; }
  function setRain(v) { rain = clamp(Number(v) || 0, 0, 1); return rain; }
  function setIceMode(v) { iceModeOverride = v === null || v === undefined ? null : Boolean(v); return iceModeOverride; }

  // ---------------------------------------------------------------------------------------------------------
  // Echo generation
  // ---------------------------------------------------------------------------------------------------------
  function frameParams(state, band) {
    const r = state.radar;
    const env = state.env ?? {};
    const lossDb = r?.lossDb?.[band] ?? 0;
    const lossF = Math.pow(10, -lossDb / 40);
    const precip = Math.max(0.35, 1 - RADAR_BANDS[band].snowAtt * (env.snowMmH ?? 0));
    const rc = r?.bands?.[band]?.seaClutterNm ?? 0;
    const ss = env.seaState ?? 0;
    const horizonIce = 2.21 * (Math.sqrt(RADAR_ANTENNA_M) + Math.sqrt(H_ICE));
    const rIceRef = (band === "X" ? 5 : 4.6) * lossF * precip;
    const rLandRef = 18 * lossF * precip;
    const a0 = rc > 0 ? (band === "X" ? 0.3 : 0.2) + 0.09 * ss : 0;
    const k = rc > 0 ? Math.log(Math.max(a0, 0.14) / 0.09) / rc : 0;
    const snow = (env.snowMmH ?? 0) * (band === "X" ? 0.07 : 0.014) * (1 - 0.8 * rain);
    for (let i = 0; i < NR; i++) {
      const R = (i + 0.5) / NR * rangeNm;
      rNm[i] = R; rM[i] = R * NM_M;
      pfIce[i] = R > horizonIce ? 0 : Math.min(1, (rIceRef / R) ** 2);
      pfLand[i] = Math.min(1, (rLandRef / R) ** 1.5);
      clutA[i] = a0 > 0 ? a0 * Math.exp(-k * R) * (1 - 0.88 * sea * Math.exp(-R / (rc + 0.2))) : 0;
      snowA[i] = snow > 0 ? snow * Math.exp(-R / 7) : 0;
    }
    return {
      band, lossDb, blur: lossDb > 2 ? Math.min(0.55, 0.12 * (lossDb - 2) + 0.15) : 0,
      beamMix: band === "S" ? 0.45 : 0.15,                       // wider S-band beam: smoother azimuth
      texture: band === "S" ? 0.6 : 1,
      gainMul: 0.45 + 1.6 * gain, ftc: 1 - 0.2 * rain,
      bias: r?.brgBiasDeg ?? 0, noise: 0.025 + 0.03 * gain
    };
  }

  // Bergs in polar form for this frame (radar bearing frame), only those detected on `band` in the last scan.
  function bergPolar(state, band, bias) {
    const out = [];
    const sp = state.ship;
    const targets = state.radar?.targets ?? [];
    const byId = new Map(targets.map(t => [t.id, t]));
    for (const b of [...(state.bergs ?? []), ...(state.vessels ?? [])]) {
      const t = byId.get(b.id);
      if (!t || !t.seen?.[band]) continue;
      const dx = b.x - sp.x, dy = b.y - sp.y, R = Math.hypot(dx, dy);
      if (R > rangeNm || R < 1e-4) continue;
      const lenNm = b.len / NM_M;
      const geomHalf = Math.atan2(b.len / 2, R * NM_M) / DEG;
      const beamHalf = RADAR_BANDS[band].beamDeg / 2;
      const strong = b.size === "growler" ? 0.75 : b.size === "bergy_bit" ? 0.9 : 1.2;
      out.push({
        brg: wrap360(Math.atan2(dx, dy) / DEG + bias), R, lenNm, half: Math.max(geomHalf, beamHalf), geomHalf,
        strong, shadow: b.h >= 5, rIn: Math.max(0, R - Math.max(lenNm / 2, 1.2 * rangeNm / NR)), rOut: R + Math.max(lenNm / 2, 1.2 * rangeNm / NR)
      });
    }
    return out;
  }

  const tmpRow = new Float32Array(NR);

  function bilinear(arr, x, y) {
    const { nx, ny, cell } = world;
    const gx = clamp(x / cell - 0.5, 0, nx - 1.001), gy = clamp(y / cell - 0.5, 0, ny - 1.001);
    const ix = Math.floor(gx), iy = Math.floor(gy), fx = gx - ix, fy = gy - iy, i = iy * nx + ix;
    return (1 - fx) * (1 - fy) * arr[i] + fx * (1 - fy) * arr[i + 1] + (1 - fx) * fy * arr[i + nx] + fx * fy * arr[i + nx + 1];
  }

  function computeBin(b, state, P, bergs, iceMode) {
    const sp = state.ship;
    const beta = (b + 0.5) * BIN_DEG;                      // radar bearing
    const theta = (beta - P.bias) * DEG;                   // true bearing sampled
    const sn = Math.sin(theta), cs = Math.cos(theta);
    const { nx, ny, cell, land, elev } = world;
    const hAnt = RADAR_ANTENNA_M;
    let maxTan = -Infinity;
    // Bergs on this bearing.
    let shadowFrom = Infinity;
    const hits = [];
    for (const g of bergs) {
      let d = Math.abs(beta - g.brg);
      if (d > 180) d = 360 - d;
      if (d <= g.half) {
        hits.push(g);
        if (g.shadow && d <= Math.max(g.geomHalf, BIN_DEG * 0.6)) shadowFrom = Math.min(shadowFrom, g.rOut);
      }
    }
    const scan = scanCount;
    for (let r = 0; r < NR; r++) {
      const R = rNm[r];
      const x = sp.x + R * sn, y = sp.y + R * cs;
      const ix = Math.floor(x / cell), iy = Math.floor(y / cell);
      let sig = 0;
      const u = rnd(b, r, scan);
      const inside = ix >= 0 && iy >= 0 && ix < nx && iy < ny;
      const i = inside ? iy * nx + ix : -1;
      const shadowed = R > shadowFrom;
      // Land sampled with a small jitter (±0.05 nm) so the 0.2 nm grid does not show as steps.
      let li = i;
      if (inside) {
        const lx = x + (valueNoise(x * 9, y * 9, 41) - 0.5) * 0.1, ly = y + (valueNoise(x * 9, y * 9, 43) - 0.5) * 0.1;
        const jx = Math.floor(lx / cell), jy = Math.floor(ly / cell);
        if (jx >= 0 && jy >= 0 && jx < nx && jy < ny) li = jy * nx + jx;
      }
      if (inside && land[li]) {
        const h = elev[li];
        const tan = (h - hAnt) / rM[r];
        if (tan > maxTan) {
          // Rising terrain faces the radar: bright; glacier ice cap smoother -> weaker; speckled.
          const facing = maxTan === -Infinity ? 1 : Math.min(1, 0.45 + (tan - maxTan) * 4000);
          maxTan = tan;
          const slope = land[li] === 2 ? 0.7 : 1;
          sig = (0.45 + 0.75 * u) * facing * pfLand[r] * slope;
        } else sig = 0.04 * u * pfLand[r];   // shadowed land: barely anything
      } else {
        const visible = (H_ICE - hAnt) / rM[r] > maxTan && !shadowed;
        if (visible && inside && ice) {
          // Sub-cell jitter (±0.07 nm) breaks the 0.2 nm grid steps of the ice field edges.
          const jx = x + (valueNoise(x * 7, y * 7, 31) - 0.5) * 0.14, jy = y + (valueNoise(x * 7, y * 7, 37) - 0.5) * 0.14;
          const ct = bilinear(ice.ct, jx, jy);
          if (ct > 0.3) {
            const c = Math.min(ct, 10) / 10;
            const o = i * NT;
            const cti = Math.max(ice.ct[i], 0.01);
            const newF = Math.min(1, ice.conc[o] / cti);
            const thinF = Math.min(1, (ice.conc[o] + ice.conc[o + 1] + ice.conc[o + 2]) / cti);
            const rough = Math.min(1, ice.ridged[i] / 10 * (0.4 + ice.sail[i] / 1.5));
            // Material coordinates of this sample: the cell's origin + offset inside the cell.
            let mx = ice.ox[i], my = ice.oy[i];
            if (!(mx > -1e5)) { mx = x; my = y; }
            else { mx += x - (ix + 0.5) * cell; my += y - (iy + 0.5) * cell; }
            const f = FLOE_FREQ[ice.floe[i]];
            const n1 = valueNoise(mx * f, my * f, 911);
            const edge = Math.max(0, 1 - Math.abs(n1 - 0.5) * 14);
            const n2 = valueNoise(mx * f * 2.7, my * f * 2.7, 913);
            const crack = Math.max(0, 1 - Math.abs(n2 - 0.5) * 12) * 0.5;
            // Ridge lines: elongated noise contours at ~0.3 nm spacing, weighted by ridging.
            const n3 = valueNoise(mx * 3.3 + my * 1.1, my * 3.3 - mx * 0.7, 917);
            const ridgeLine = Math.max(0, 1 - Math.abs(n3 - 0.5) * 7) * rough;
            const spk = -Math.log(1 - u * 0.999);           // Rayleigh-like speckle
            let s = c * (0.05 + 0.1 * (1 - thinF)) * spk
              + 0.22 * rough * c * spk
              + 0.55 * ridgeLine * c * (0.5 + u)
              + P.texture * (0.28 * edge + 0.12 * crack) * c * (1 - newF) * (0.5 + u)
              + 0.1 * ice.pressure[i] * spk;
            sig += s * pfIce[r];
          }
          // Sea clutter, suppressed by the local ice concentration.
          if (clutA[r] > 0) {
            const damp = Math.pow(Math.max(0, 1 - Math.min(ct, 10) / 10), 1.5);
            sig += clutA[r] * damp * -Math.log(1 - u * 0.999) * 0.8;
          }
        } else if (visible && clutA[r] > 0) {
          sig += clutA[r] * -Math.log(1 - u * 0.999) * 0.8;
        }
      }
      // Icebergs (detected on this band in the engine's last scan).
      for (const g of hits) {
        if (R >= g.rIn && R <= g.rOut) sig = Math.max(sig, g.strong * (0.85 + 0.3 * u));
      }
      // Precipitation (not shadowed: it is in the beam above the ground) + receiver noise.
      if (snowA[r] > 0) sig += snowA[r] * -Math.log(1 - rnd(r, b, scan + 7) * 0.999);
      sig += P.noise * rnd(b + 3, r, scan) * rnd(b, r + 5, scan);
      // Video processing: gain, FTC, threshold, compression.
      let v = sig * P.gainMul * P.ftc - 0.1;
      v = v <= 0 ? 0 : Math.pow(Math.min(1, v / 0.9), 0.75);
      tmpRow[r] = v;
    }
    // Antenna icing: range smear; ice mode: scan-to-scan averaging; beam: azimuth smoothing with previous bin.
    if (P.blur > 0) {
      let prev = tmpRow[0];
      for (let r = 1; r < NR - 1; r++) {
        const cur = tmpRow[r];
        tmpRow[r] = cur * (1 - P.blur) + (prev + tmpRow[r + 1]) * 0.5 * P.blur;
        prev = cur;
      }
    }
    const o = b * NR, po = ((b + NB - 1) % NB) * NR;
    const az = Math.min(0.75, P.beamMix + P.blur * 0.5);
    const keep = iceMode ? 0.55 : 0;
    for (let r = 0; r < NR; r++) {
      let v = tmpRow[r] * (1 - az) + echo[po + r] * az;
      if (keep) v = echo[o + r] * keep + v * (1 - keep);
      echo[o + r] = v;
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // Drawing helpers
  // ---------------------------------------------------------------------------------------------------------
  // Screen position of a world point (nm), in the radar display frame.
  function toScreen(state, x, y, rot) {
    const dx = x - state.ship.x, dy = y - state.ship.y;
    const R = Math.hypot(dx, dy);
    const a = (Math.atan2(dx, dy) / DEG - rot) * DEG;
    const k = radius / rangeNm;
    return { x: cx + Math.sin(a) * R * k, y: cy - Math.cos(a) * R * k, R };
  }

  function font(px, weight = "") {
    return `${weight} ${Math.round(px * dpr)}px ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace`.trim();
  }

  function drawRings(rot) {
    const step = RING_STEP[rangeNm];
    const small = radius / dpr < 190;
    ctx.save();
    ctx.lineWidth = 1 * dpr;
    ctx.strokeStyle = COL.ring;
    ctx.setLineDash([2 * dpr, 4 * dpr]);
    ctx.font = font(small ? 9 : 10);
    ctx.fillStyle = COL.ringText;
    ctx.textAlign = "left"; ctx.textBaseline = "bottom";
    const la = 12 * DEG;
    for (let r = step, k = 1; r < rangeNm + 1e-6; r += step, k++) {
      const pr = r / rangeNm * radius;
      ctx.beginPath(); ctx.arc(cx, cy, pr, 0, Math.PI * 2); ctx.stroke();
      if (r < rangeNm - 1e-6 && (!small || k % 2 === 0)) ctx.fillText(String(+r.toFixed(2)), cx + Math.sin(la) * pr + 2 * dpr, cy - Math.cos(la) * pr - 1 * dpr);
    }
    ctx.setLineDash([]);
    // Bearing scale.
    ctx.strokeStyle = COL.scale;
    ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.stroke();
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.font = font(small ? 9 : 10);
    for (let d = 0; d < 360; d += 5) {
      const a = (d - rot) * DEG;
      const s = Math.sin(a), c = -Math.cos(a);
      const len = (d % 30 === 0 ? 9 : d % 10 === 0 ? 6 : 3) * dpr;
      if (small && d % 10 !== 0) continue;
      ctx.beginPath();
      ctx.moveTo(cx + s * radius, cy + c * radius);
      ctx.lineTo(cx + s * (radius - len), cy + c * (radius - len));
      ctx.stroke();
      if (d % 30 === 0) {
        const lr = radius + (small ? 8 : 12) * dpr;
        ctx.fillText(String(d).padStart(3, "0"), cx + s * lr, cy + c * lr);
      }
    }
    // North marker.
    const an = (0 - rot) * DEG;
    const nx = cx + Math.sin(an) * (radius - 14 * dpr), ny = cy - Math.cos(an) * (radius - 14 * dpr);
    ctx.fillStyle = COL.warn;
    ctx.font = font(small ? 9 : 11, "bold");
    ctx.fillText("N", nx, ny);
    ctx.restore();
  }

  function drawSweep(rot) {
    const a0 = (sweepDeg - rot) * DEG;
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.clip();
    // Trailing glow wedge.
    for (let k = 0; k < 10; k++) {
      const a1 = a0 - k * 2.2 * DEG, a2 = a0 - (k + 1) * 2.2 * DEG;
      ctx.fillStyle = `rgba(120, 255, 210, ${0.07 * (1 - k / 10)})`;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, radius, a2 - Math.PI / 2, a1 - Math.PI / 2);
      ctx.closePath();
      ctx.fill();
    }
    ctx.strokeStyle = "rgba(170, 255, 225, 0.55)";
    ctx.lineWidth = 1.2 * dpr;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.sin(a0) * radius, cy - Math.cos(a0) * radius); ctx.stroke();
    ctx.restore();
  }

  function drawOverlays(state, rot) {
    const k = radius / rangeNm;
    const sp = state.ship;
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.clip();
    // ENC coastline (true geometry): a heading-reference error shows as echoes rotated against this line.
    ctx.strokeStyle = COL.coast;
    ctx.lineWidth = Math.max(1, 0.9 * dpr);
    ctx.beginPath();
    const lim = rangeNm * 1.05;
    for (let s = 0; s < coast.length; s += 4) {
      const x1 = coast[s], y1 = coast[s + 1];
      if (Math.abs(x1 - sp.x) > lim || Math.abs(y1 - sp.y) > lim) continue;
      const p = toScreen(state, x1, y1, rot), q = toScreen(state, coast[s + 2], coast[s + 3], rot);
      ctx.moveTo(p.x, p.y); ctx.lineTo(q.x, q.y);
    }
    ctx.stroke();
    // Active route (ECDIS overlay).
    const path = state.activePath ?? [];
    if (path.length > 1) {
      ctx.strokeStyle = COL.route;
      ctx.setLineDash([6 * dpr, 5 * dpr]);
      ctx.lineWidth = 1 * dpr;
      ctx.beginPath();
      path.forEach((p, j) => { const s = toScreen(state, p.x, p.y, rot); if (j) ctx.lineTo(s.x, s.y); else ctx.moveTo(s.x, s.y); });
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // Own track trail.
    const tr = state.track ?? [];
    if (tr.length > 1) {
      ctx.strokeStyle = "rgba(200, 255, 240, 0.28)";
      ctx.lineWidth = 1 * dpr;
      ctx.setLineDash([1.5 * dpr, 3 * dpr]);
      ctx.beginPath();
      const from = Math.max(0, tr.length - 180);
      for (let j = from; j < tr.length; j++) {
        const s = toScreen(state, tr[j].x, tr[j].y, rot);
        if (j === from) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
    // Heading line (indicated heading of the selected source) and course-over-ground vector (6 min).
    const hdgInd = indicatedHeading(state);
    const ah = (hdgInd - rot) * DEG;
    ctx.strokeStyle = COL.heading;
    ctx.lineWidth = 1.2 * dpr;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.sin(ah) * radius, cy - Math.cos(ah) * radius); ctx.stroke();
    const cog = state.t > 0 && Number.isFinite(sp.cog) ? sp.cog : sp.hdg;   // engine cog is 0 before the first tick
    const ac = (cog + (state.radar?.brgBiasDeg ?? 0) - rot) * DEG;
    const vl = (sp.sog ?? 0) * 0.1 * k;
    ctx.strokeStyle = COL.own; ctx.lineWidth = 2 * dpr;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.sin(ac) * vl, cy - Math.cos(ac) * vl); ctx.stroke();
    // Own ship outline (to scale when large enough).
    const L = (sp.loaNm ?? 0.081) * k, B = (sp.beamNm ?? 0.013) * k;
    ctx.save();
    ctx.translate(cx, cy); ctx.rotate(ah);
    ctx.strokeStyle = COL.own; ctx.lineWidth = 1.2 * dpr;
    if (L > 10 * dpr) {
      ctx.beginPath();
      ctx.moveTo(0, -L / 2); ctx.lineTo(B / 2, -L / 4); ctx.lineTo(B / 2, L / 2); ctx.lineTo(-B / 2, L / 2); ctx.lineTo(-B / 2, -L / 4);
      ctx.closePath(); ctx.stroke();
    } else {
      ctx.beginPath(); ctx.arc(0, 0, 3.5 * dpr, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
    ctx.restore();
  }

  function indicatedHeading(state) {
    const h = state.heading;
    if (h) {
      if (h.selected === "gnss" && Number.isFinite(h.gnss)) return h.gnss;
      if (Number.isFinite(h.gyro)) return h.gyro;
      if (Number.isFinite(h.trueHdg)) return h.trueHdg;
    }
    return state.ship?.hdg ?? 0;
  }

  function dangerousTracks(state) {
    const out = [];
    const bergs = new Map((state.bergs ?? []).map(b => [b.id, b]));
    for (const t of state.radar?.targets ?? []) {
      if (!t.tracked || !t.pos) continue;
      const b = bergs.get(t.id);
      const so = b ? b.standoffNm + b.len / 2 / NM_M : 0.25;
      const danger = Boolean(b) && Number.isFinite(t.cpaNm) && Number.isFinite(t.tcpaMin) && t.cpaNm < so && t.tcpaMin < 30;
      out.push({ t, b, so, danger });
    }
    return out;
  }

  function drawArpa(state, rot, nowMs) {
    const flash = Math.floor(nowMs / 400) % 2 === 0;
    const small = radius / dpr < 190;
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.clip();
    ctx.font = font(small ? 9 : 10);
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    for (const { t, danger } of dangerousTracks(state)) {
      const s = toScreen(state, t.pos.x, t.pos.y, rot);
      if (s.R > rangeNm * 1.02) continue;
      const col = danger ? COL.alarm : COL.arpa;
      // True vector, 6 min.
      const vx = (t.vel?.x ?? 0) * 0.1, vy = (t.vel?.y ?? 0) * 0.1;
      const e = toScreen(state, t.pos.x + vx, t.pos.y + vy, rot);
      ctx.strokeStyle = col; ctx.lineWidth = 1.2 * dpr;
      ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(e.x, e.y); ctx.stroke();
      const rr = (small ? 5 : 6.5) * dpr;
      if (!danger || flash) {
        ctx.beginPath(); ctx.arc(s.x, s.y, rr, 0, Math.PI * 2); ctx.stroke();
        if (danger) {
          // Dangerous target: triangle around the symbol (IEC 62388 style), flashing.
          ctx.beginPath();
          ctx.moveTo(s.x, s.y - rr * 2); ctx.lineTo(s.x + rr * 1.75, s.y + rr * 1.1); ctx.lineTo(s.x - rr * 1.75, s.y + rr * 1.1); ctx.closePath();
          ctx.stroke();
        }
      }
      ctx.fillStyle = col;
      if (!small || danger) ctx.fillText(t.id, s.x + rr + 3 * dpr, s.y - rr);
    }
    ctx.restore();
  }

  function textBox(lines, corner) {
    if (!lines.length) return;
    const small = Math.min(W, H) / dpr < 420;
    const fs = small ? 9.5 : 11;
    ctx.save();
    ctx.font = font(fs);
    const lh = Math.round(fs * 1.35 * dpr);
    const pad = 5 * dpr;
    let wmax = 0;
    for (const l of lines) wmax = Math.max(wmax, ctx.measureText(l.text).width);
    const bw = wmax + pad * 2, bh = lh * lines.length + pad * 2 - (lh - fs * dpr);
    const x = corner.includes("r") ? W - bw - 4 * dpr : 4 * dpr;
    const y = corner.includes("b") ? H - bh - 4 * dpr : 4 * dpr;
    ctx.fillStyle = "rgba(2, 8, 18, 0.72)";
    ctx.fillRect(x, y, bw, bh);
    ctx.textBaseline = "top"; ctx.textAlign = "left";
    lines.forEach((l, j) => { ctx.fillStyle = l.color ?? COL.text; ctx.fillText(l.text, x + pad, y + pad + j * lh); });
    ctx.restore();
  }

  function drawReadouts(state, band, iceMode, nowMs) {
    const r = state.radar ?? {};
    const sp = state.ship ?? {};
    const small = Math.min(W, H) / dpr < 420;
    const hs = state.heading ?? {};
    const src = hs.selected === "gnss" ? "GNSS CMP" : "GYRO";
    const loss = r.lossDb?.[band] ?? 0;
    const heaterFail = r.heaterOk === false;
    const icingColor = heaterFail ? COL.alarm : loss > 3 ? COL.warn : COL.textDim;
    const flash = Math.floor(nowMs / 400) % 2 === 0;
    const dang = dangerousTracks(state);
    let worst = null;
    for (const d of dang) {
      if (!Number.isFinite(d.t.cpaNm)) continue;
      const score = (d.danger ? 0 : 1000) + d.t.tcpaMin + d.t.cpaNm * 10;
      if (!worst || score < worst.score) worst = { ...d, score };
    }
    const worstColor = worst?.danger ? (flash ? COL.alarm : "#ff9090") : COL.text;
    const growColor = (r.growlerAssuredNm ?? 0) < 0.5 ? COL.warn : COL.text;
    if (small) {
      // Compact: two short lines per corner so the PPI stays visible on a phone.
      textBox([
        { text: `${band}${bandMode === "auto" ? "-AUTO" : ""} ${rangeNm}NM/${RING_STEP[rangeNm]}` },
        { text: `${orientation === "north" ? "N-UP" : "H-UP"} ICE ${iceMode ? "ON" : "OFF"}`, color: iceMode ? COL.text : COL.textDim }
      ], "tl");
      textBox([
        { text: `HDG ${pad3(indicatedHeading(state))} ${hs.selected === "gnss" ? "GNSS" : "GYRO"}` },
        { text: `SOG ${fmt(sp.sog)} ${pad3(state.t > 0 ? sp.cog : sp.hdg)}°` }
      ], "tr");
      const bl = [{ text: `GRWLR ${fmt(r.growlerAssuredNm, 2)}nm`, color: growColor }];
      if (heaterFail || loss > 0.5) bl.unshift({ text: `ICING ${fmt(loss)}dB${heaterFail ? " HTR FAIL" : ""}`, color: icingColor });
      else bl.unshift({ text: `CLUT ${fmt(r.bands?.[band]?.seaClutterNm, 2)}nm` });
      textBox(bl, "bl");
      const br = [{ text: `ARPA ${dang.length}` }];
      if (worst) br.push({ text: `${worst.t.id} ${fmt(worst.t.cpaNm, 2)}/${fmt(worst.t.tcpaMin, 0)}m`, color: worstColor });
      textBox(br, "br");
      return;
    }
    const bandLabel = band === "X" ? "X-BAND 9.4 GHz" : "S-BAND 3.0 GHz";
    textBox([
      { text: `${bandLabel}${bandMode === "auto" ? " AUTO" : ""}` },
      { text: `RNG ${rangeNm} NM  RINGS ${RING_STEP[rangeNm]}` },
      { text: `${orientation === "north" ? "NORTH UP" : "HEAD UP"}  TM` },
      { text: `ICE MODE ${iceMode ? "ON (SCAN AVG)" : "OFF"}`, color: iceMode ? COL.text : COL.textDim }
    ], "tl");
    textBox([
      { text: `HDG ${pad3(indicatedHeading(state))}° ${src}` },
      { text: `SOG ${fmt(sp.sog)} kn COG ${pad3(state.t > 0 ? sp.cog : sp.hdg)}°` },
      { text: `GAIN ${Math.round(gain * 100)} SEA ${Math.round(sea * 100)} RAIN ${Math.round(rain * 100)}`, color: COL.textDim },
      { text: state.clock ? `${state.clock} UTC` : "", color: COL.textDim }
    ], "tr");
    textBox([
      { text: heaterFail ? `ANT ICING ${fmt(loss)} dB HEATER FAIL (PC 9.3.2.1.3)` : `ANT HEATER OK  ${fmt(loss)} dB`, color: icingColor },
      { text: `SEA CLUTTER ${fmt(r.bands?.[band]?.seaClutterNm, 2)} nm` },
      { text: `GROWLER ASSURED ${fmt(r.growlerAssuredNm, 2)} nm`, color: growColor }
    ], "bl");
    const br = [{ text: `ARPA ${dang.length} TRK` }];
    if (worst) {
      br.push({ text: `${worst.t.id} CPA ${fmt(worst.t.cpaNm, 2)} TCPA ${fmt(worst.t.tcpaMin, 1)}m`, color: worstColor });
      if (worst.danger) br.push({ text: `STAND-OFF ${fmt(worst.so, 2)} nm`, color: COL.alarm });
    }
    textBox(br, "br");
  }

  // ---------------------------------------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------------------------------------
  function render(state, nowMs = performance.now()) {
    if (!state || !state.ship) return;
    const cssW = canvas.clientWidth, cssH = canvas.clientHeight;
    if ((cssW && Math.round(cssW * Math.min(2, window.devicePixelRatio || 1)) !== W) ||
        (cssH && Math.round(cssH * Math.min(2, window.devicePixelRatio || 1)) !== H) || !img) resize();
    if (!img) return;

    const band = bandMode === "auto" ? (state.radar?.primary === "S" ? "S" : "X") : bandMode;
    if (band !== lastBand) { needFull = true; lastBand = band; }
    const period = RADAR_BANDS[band].scanS * 1000;
    const iceMode = iceModeOverride === null ? Boolean(state.radar?.iceMode) : iceModeOverride;
    const P = frameParams(state, band);
    const bergs = bergPolar(state, band, P.bias);

    // Sweep advance (wall clock).
    const prevSweep = sweepDeg;
    let delta = lastNow === null ? 0 : (nowMs - lastNow) / period * 360;
    lastNow = nowMs;
    if (needFull || delta >= 360 || delta < 0) {
      // Full repaint: every bin as if the sweep had just passed it in order (staggered ages).
      sweepDeg = wrap360(sweepDeg + Math.max(0, delta));
      const cur = Math.floor(sweepDeg / BIN_DEG);
      for (let j = 1; j <= NB; j++) {
        const b = (cur + j) % NB;
        computeBin(b, state, P, bergs, false);
        paintT[b] = nowMs - (NB - j) / NB * period;
      }
      needFull = false;
    } else if (delta > 0) {
      sweepDeg = wrap360(prevSweep + delta);
      const b0 = Math.floor(prevSweep / BIN_DEG), b1 = Math.floor(sweepDeg / BIN_DEG);
      let n = (b1 - b0 + NB) % NB;
      if (sweepDeg < prevSweep) scanCount++;
      for (let j = 1; j <= n; j++) {
        const b = (b0 + j) % NB;
        computeBin(b, state, P, bergs, iceMode);
        paintT[b] = nowMs;
      }
    }

    // Persistence: fade since the bin was painted (longer with scan averaging).
    const tau = (iceMode ? 1.6 : 0.6) * period;
    for (let b = 0; b < NB; b++) {
      const age = Math.max(0, nowMs - paintT[b]);
      fade[b] = 0.08 + 0.92 * Math.exp(-age / tau);
    }

    // Orientation: display angle = radar bearing − rotation.
    const rot = orientation === "head" ? indicatedHeading(state) : 0;
    const offBins = Math.round(wrap360(rot) / BIN_DEG) % NB;
    const offNR = offBins * NR, totNR = NB * NR;

    // Compose the PPI image.
    const bgPix = PALETTE[0];
    for (let p = 0; p < nPix; p++) {
      let bo = pixBin[p] + offNR;
      if (bo >= totNR) bo -= totNR;
      const v = echo[bo + pixR[p]] * fade[(bo / NR) | 0];
      img32[pixIdx[p]] = v <= 0.004 ? bgPix : PALETTE[v >= 1 ? 255 : (v * 255) | 0];
    }
    offCtx.putImageData(img, 0, 0);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = COL.bg;
    ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(off, cx - radius, cy - radius, radius * 2, radius * 2);
    drawSweep(rot);
    drawOverlays(state, rot);
    drawRings(rot);
    drawArpa(state, rot, nowMs);
    drawReadouts(state, band, iceMode, nowMs);
  }

  function dispose() {
    img = null; img32 = null; pixIdx = null; pixBin = null; pixR = null;
  }

  resize();
  return { render, resize, setRange, setBand, setOrientation, setGain, setSea, setRain, setIceMode, dispose,
    get range() { return rangeNm; }, get band() { return bandMode; }, get orientation() { return orientation; } };
}

export const RADAR_RANGES = RANGES;
