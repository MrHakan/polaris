/**
 * POLARIS polar navigation simulator — UI (2D ice chart, panels, playback, custom triggers, 3D/radar tabs).
 * Consumes engine.mjs per SPEC.md. No dependencies.
 */
import { createSim, loadScenarios, TRIGGER_TYPES, ICE_CLASSES, fmtClock, END_S, describeTrigger, fmtLat, fmtLon } from './engine.mjs';
import {
  ICE_TYPES, NT, FORM_CODES, CT_CLASSES, FAST_ICE_COLOR, ctClass, rioLevel
} from './tables.mjs';
import { hash2 } from './world.mjs';

// ============================================================================
// Helpers
// ============================================================================
const $ = id => document.getElementById(id);
const fin = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const fmt = (v, d = 1, u = '') => (fin(v) === null ? '—' : `${v.toFixed(d)}${u}`);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const hex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const deg3 = v => String(Math.round(((v % 360) + 360) % 360)).padStart(3, '0');
const hhmmToS = s => { const [h, m] = s.split(':').map(Number); return (h * 60 + m - 360) * 60; };
const sToHHMM = t => fmtClock(t).slice(0, 5);

const LEVEL_COLOR = { NORMAL: '#2f9e44', ELEVATED: '#f08c00', SPECIAL: '#e03131' };
const SOD_FREE = [150, 200, 255];

// ============================================================================
// DOM / app state
// ============================================================================
const dom = {
  scenario: $('scenario-select'), editBtn: $('btn-edit-custom'), classSel: $('class-select'),
  play: $('btn-play'), playIcon: $('play-icon'), playLabel: $('play-label'), gotoTsim: $('btn-goto-tsim'), reset: $('btn-reset'),
  speedBtns: [...document.querySelectorAll('.btn-speed')],
  slider: $('time-slider'), sliderClock: $('slider-clock'), tsimMarker: $('tsim-marker'), ticks: $('slider-ticks'), desc: $('scenario-desc'),
  editor: $('custom-editor'), customTsim: $('custom-tsim'), addTrig: $('btn-add-trigger'), applyCustom: $('btn-apply-custom'), trigList: $('custom-triggers-list'),
  error: $('error-banner'),
  tabs: { chart: $('tab-chart'), '3d': $('tab-3d'), radar: $('tab-radar') },
  panels: { chart: $('view-chart'), '3d': $('view-3d'), radar: $('view-radar') },
  hudClock: $('hud-clock'),
  canvas: $('map-canvas'), zoomIn: $('btn-zoom-in'), zoomOut: $('btn-zoom-out'), fit: $('btn-fit'), follow: $('chk-follow'),
  iceMode: $('ice-mode'), info: $('map-info'), busy: $('busy'), busyText: $('busy-text'),
  c3d: $('canvas-3d'), msg3d: $('msg-3d'), cradar: $('canvas-radar'), msgRadar: $('msg-radar'),
  bridge: $('bridge'), monEcdis: $('mon-ecdis'), monRadar: $('mon-radar'), miniEcdis: $('mini-ecdis'), miniRadar: $('mini-radar'),
  conning: $('conning'), toBridge: $('btn-to-bridge'),
};

const app = {
  chart: null, scenarios: [], scenario: null, sim: null, state: null, iceClass: null, classOverride: false,
  playing: false, speed: 60, acc: 0, lastFrame: 0, endS: END_S, endKnown: false,
  view: { cx: 16, cy: 13, scale: 30 }, dpr: 1, follow: false, dirtyMap: true, dirtyPanel: true, lastPanel: 0,
  layers: { eggs: true, regimes: true, pressure: true, depth: true, route: true, bergs: true, arpa: true, truth: false, drift: false, grid: true },
  mode: 'chart', tab: 'chart', iceVersionDrawn: -1, modeDrawn: '', rioKeyDrawn: '',
  static: null, iceImg: null, pressImg: null, mouse: null,
  view3d: null, radarView: null, cam: 'chase',
  bridgeRadar: null, bridgeEcdisT: 0, bridgeConT: 0, fromBridge: false,
  prerunToken: 0,
};

function showError(msg) { dom.error.textContent = msg; dom.error.hidden = false; }
function clearError() { dom.error.hidden = true; dom.error.textContent = ''; }
function busy(on, text = 'Computing…') { dom.busy.hidden = !on; dom.busyText.textContent = text; }

// ============================================================================
// Sim lifecycle
// ============================================================================
function scenarioLabel(sc) {
  if (sc.no === 0) return 'Baseline · 0600 · no trigger (passage plan)';
  const cls = sc.ship?.ice_class ? ` [${sc.ship.ice_class}]` : '';
  return `${sc.no} · ${sc.tsim ?? sToHHMM(sc.tsim_s).replace(':', '')} · ${sc.text}${cls}`;
}

function buildSim() {
  const sc = app.scenario;
  const iceClass = app.classOverride ? app.iceClass : (sc.ship?.ice_class ?? app.chart.ship.ice_class);
  app.iceClass = iceClass;
  dom.classSel.value = iceClass;
  app.sim = createSim(app.chart, sc, { seed: 1, iceClass });
  app.state = app.sim.state;
  app.iceVersionDrawn = -1;
  app.dirtyMap = app.dirtyPanel = true;
  app.view3d?.dispose?.(); app.view3d = null;
  app.radarView?.dispose?.(); app.radarView = null;
  app.bridgeRadar?.dispose?.(); app.bridgeRadar = null;
  if (app.tab !== 'chart') ensureTabView(app.tab).then(updateBridge);
}

function loadScenario(sc, { keepClass = false } = {}) {
  setPlaying(false);
  app.scenario = sc;
  if (!keepClass) app.classOverride = false;
  dom.desc.textContent = sc.no === 0
    ? 'Passage plan WP0 → WP Last through the marginal ice zone, open drift, close and very close pack; no trigger.'
    : `${sc.text}${sc.triggers.length ? ` — ${sc.triggers.map(describeTrigger).join('; ')}` : ''}`;
  buildSim();
  updateTsimMarker();
  prerunEnd();
  if (!app.static) buildStatic();
  if (!app.view.init) { fitView(); app.view.init = true; }
  renderPanel(true);
}

/** Pre-run a copy of the scenario (in idle slices) to find its end: arrival + 10 min, or the hard stop. */
function prerunEnd() {
  const token = ++app.prerunToken;
  app.endKnown = false;
  $('slider-events').innerHTML = '';
  setSliderEnd(END_S);
  const sim = createSim(app.chart, app.scenario, { seed: 1, iceClass: app.iceClass });
  const slice = () => {
    if (token !== app.prerunToken) return;
    const t0 = performance.now();
    let s = sim.state;
    while (performance.now() - t0 < 25 && !s.arrived && s.t < END_S) s = sim.step(120);
    if (s.arrived || s.t >= END_S) {
      app.endKnown = true;
      setSliderEnd(s.arrived ? Math.min(END_S, s.arrivalT + 600) : END_S, s.arrived ? s.arrivalT : null);
      setTimelineEvents(s.log);
      return;
    }
    setTimeout(slice, 15);
  };
  setTimeout(slice, 300);
}

function setSliderEnd(endS, arrivalT = null) {
  app.endS = endS;
  dom.slider.max = String(endS);
  const marks = [];
  const every = dom.slider.clientWidth < 420 ? 3 : dom.slider.clientWidth < 700 ? 2 : 1;
  for (let h = 0; h * 3600 <= endS; h += every) marks.push([h * 3600, sToHHMM(h * 3600)]);
  dom.ticks.innerHTML = marks.map(([t, l]) => `<span style="left:${(t / endS * 100).toFixed(2)}%">${l}</span>`).join('') +
    (arrivalT !== null ? `<span style="left:${(arrivalT / endS * 100).toFixed(2)}%;color:#1971c2;font-weight:700">ATA ${sToHHMM(arrivalT)}</span>` : '');
  updateTsimMarker();
  syncSlider();
}

function updateTsimMarker() {
  const sc = app.scenario;
  if (!sc || !sc.triggers.length) { dom.tsimMarker.hidden = true; return; }
  dom.tsimMarker.hidden = false;
  dom.tsimMarker.style.left = `${clamp(sc.tsim_s / app.endS, 0, 1) * 100}%`;
}

function syncSlider() {
  if (!app.state) return;
  dom.slider.value = String(Math.min(app.state.t, app.endS));
  dom.sliderClock.textContent = app.state.clock;
  dom.hudClock.textContent = `${app.state.clock} UTC`;
}

function scrubTo(t) {
  t = clamp(Math.round(t), 0, END_S);
  const cur = app.sim.state.t;
  const work = () => {
    if (t < cur) app.sim.reset();
    app.state = app.sim.runUntil(t);
    sound.known = new Set(app.state.alarms.map(a => `${a.code}|${a.level}`));   // no beeps for alarms skipped over
    app.dirtyMap = app.dirtyPanel = true;
    syncSlider();
    renderPanel(true);
    busy(false);
  };
  if (Math.abs(t - cur) > 1800 || t < cur) { busy(true, `Simulating to ${sToHHMM(t)}…`); setTimeout(work, 20); }
  else work();
}

// ============================================================================
// Playback
// ============================================================================
function setPlaying(on) {
  app.playing = on;
  dom.playIcon.textContent = on ? '❚❚' : '▶';
  dom.playLabel.textContent = on ? 'Pause' : 'Play';
  dom.play.setAttribute('aria-label', on ? 'Pause simulation' : 'Play simulation');
  app.acc = 0;
  app.dirtyMap = true;                     // paused → the chart is redrawn at full resolution
}

function setSpeed(m) {
  app.speed = m;
  dom.speedBtns.forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.speed) === m)));
}

function frame(now) {
  const dt = app.lastFrame ? Math.min(0.25, (now - app.lastFrame) / 1000) : 0;
  app.lastFrame = now;
  if (app.playing && app.sim) {
    app.acc += dt * app.speed;
    const t0 = performance.now();
    while (app.acc >= 1 && performance.now() - t0 < 28) {
      const n = Math.min(Math.floor(app.acc), app.speed >= 300 ? 30 : 10);
      app.state = app.sim.step(n);
      app.acc -= n;
    }
    if (app.acc > app.speed) app.acc = app.speed;          // cannot keep up: drop backlog
    const s = app.state;
    if ((s.arrived && s.t >= s.arrivalT + 60) || s.t >= Math.min(END_S, app.endS)) setPlaying(false);
    app.dirtyMap = true;
    syncSlider();
    if (now - app.lastPanel > 200) { renderPanel(); app.lastPanel = now; }
    soundAlarms(app.state);
    if (app.follow) centerOnShip();
  }
  if (app.tab === 'chart' && app.dirtyMap) { app.dirtyMap = false; renderMap(); }
  else if (app.tab === '3d' && app.view3d && app.state) {
    try { app.view3d.render(app.state); } catch (e) { tabError('3d', e); }
    if (bridgeActive()) renderBridge(now);
  }
  else if (app.tab === 'radar' && app.radarView && app.state) { try { app.radarView.render(app.state, now); } catch (e) { tabError('radar', e); } }
  requestAnimationFrame(frame);
}

// ============================================================================
// Static chart layers (land hillshade, depth tint, contours)
// ============================================================================
function buildStatic() {
  const w = app.sim.world;
  const S = 4;                                      // px per cell
  const W = w.nx * S, H = w.ny * S;
  const land = document.createElement('canvas');
  land.width = W; land.height = H;
  const g = land.getContext('2d');
  const img = g.createImageData(W, H);
  const elevAt = (fx, fy) => {
    const ix = clamp(Math.floor(fx), 0, w.nx - 1), iy = clamp(Math.floor(fy), 0, w.ny - 1);
    return w.elev[iy * w.nx + ix];
  };
  for (let py = 0; py < H; py++) {
    const fy = w.ny - (py + 0.5) / S;               // grid y (north up)
    for (let px = 0; px < W; px++) {
      const fx = (px + 0.5) / S;
      const ix = Math.floor(fx), iy = clamp(Math.floor(fy), 0, w.ny - 1);
      const i = iy * w.nx + ix, o = (py * W + px) * 4;
      if (!w.land[i]) { img.data[o + 3] = 0; continue; }
      // Hillshade: sun from the north-west.
      const dzx = elevAt(fx + 1, fy) - elevAt(fx - 1, fy), dzy = elevAt(fx, fy + 1) - elevAt(fx, fy - 1);
      const shade = clamp(0.78 + (-dzx * 0.7 + dzy * 0.7) / 260, 0.45, 1.15);
      const base = w.land[i] === 2 ? [236, 243, 250] : [196, 176, 140];
      img.data[o] = clamp(base[0] * shade, 0, 255);
      img.data[o + 1] = clamp(base[1] * shade, 0, 255);
      img.data[o + 2] = clamp(base[2] * shade, 0, 255);
      img.data[o + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  // Depth tint (water under the ice layer: shallow = darker blue).
  const depth = document.createElement('canvas');
  depth.width = w.nx; depth.height = w.ny;
  const dg = depth.getContext('2d');
  const di = dg.createImageData(w.nx, w.ny);
  for (let iy = 0; iy < w.ny; iy++) for (let ix = 0; ix < w.nx; ix++) {
    const i = iy * w.nx + ix, o = ((w.ny - 1 - iy) * w.nx + ix) * 4;
    if (w.land[i]) continue;
    const d = w.depth[i];
    const c = d < app.sim.safetyDepthM ? [120, 170, 214] : d < 20 ? [160, 200, 230] : d < 50 ? [190, 218, 238] : [214, 232, 245];
    di.data[o] = c[0]; di.data[o + 1] = c[1]; di.data[o + 2] = c[2]; di.data[o + 3] = 255;
  }
  dg.putImageData(di, 0, 0);
  app.static = { land, depth, contours: buildContours(w, [app.sim.safetyDepthM, 20, 50, 100, 200]) };
}

/**
 * Marching squares over cell-centre values `get(ix, iy)` at level L → segments [x1, y1, x2, y2] (nm).
 * A square with a non-finite corner is skipped.
 */
function marchingSquares(get, nx, ny, cell, L, out) {
  const table = { 1: 'LB', 2: 'BR', 3: 'LR', 4: 'RT', 5: 'LT|BR', 6: 'BT', 7: 'LT', 8: 'TL', 9: 'TB', 10: 'TR|LB', 11: 'TR', 12: 'RL', 13: 'RB', 14: 'BL' };
  for (let iy = 0; iy < ny - 1; iy++) for (let ix = 0; ix < nx - 1; ix++) {
    const a = get(ix, iy), b = get(ix + 1, iy), c = get(ix + 1, iy + 1), d = get(ix, iy + 1);
    if (!(Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d))) continue;
    const code = (a >= L ? 1 : 0) | (b >= L ? 2 : 0) | (c >= L ? 4 : 0) | (d >= L ? 8 : 0);
    if (code === 0 || code === 15) continue;
    const x0 = (ix + 0.5) * cell, y0 = (iy + 0.5) * cell, s = cell;
    const t = (p, q) => (L - p) / ((q - p) || 1e-9);
    const pts = {
      B: [x0 + s * t(a, b), y0], R: [x0 + s, y0 + s * t(b, c)],
      T: [x0 + s * t(d, c), y0 + s], L: [x0, y0 + s * t(a, d)]
    };
    for (const pair of table[code].split('|')) out.push([...pts[pair[0]], ...pts[pair[1]]]);
  }
  return out;
}

/** Depth contours → {level: segments} in nm (land counts as depth 0). */
function buildContours(w, levels) {
  const out = {};
  const val = (ix, iy) => {
    const i = clamp(iy, 0, w.ny - 1) * w.nx + clamp(ix, 0, w.nx - 1);
    return w.land[i] ? 0 : w.depth[i];
  };
  for (const L of levels) out[L] = marchingSquares(val, w.nx, w.ny, w.cell, L, []);
  return out;
}

/**
 * Ice-regime boundaries as smooth vector lines: for each regime, its indicator field smoothed with a 3×3
 * [1 2 1] kernel over sea cells, contoured at 0.5 (cached per ice version).
 */
function regimeBoundaries() {
  const { world: w, ice } = app.sim;
  const v = app.state.iceVersion;
  if (app.regBounds?.v === v && app.regBounds.sim === app.sim) return app.regBounds.segs;
  const { nx, ny, N } = w;
  const present = new Set();
  for (let i = 0; i < N; i++) if (!w.land[i]) present.add(ice.regime[i]);
  const ind = new Float32Array(N), sm = new Float32Array(N), segs = [];
  for (const r of present) {
    for (let i = 0; i < N; i++) ind[i] = w.land[i] ? NaN : ice.regime[i] === r ? 1 : 0;
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (w.land[i]) { sm[i] = NaN; continue; }
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = ix + dx, yy = iy + dy;
        if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
        const j = yy * nx + xx;
        if (w.land[j]) continue;
        const k = (2 - Math.abs(dx)) * (2 - Math.abs(dy));
        s += k * ind[j]; n += k;
      }
      sm[i] = s / n;
    }
    marchingSquares((ix, iy) => sm[iy * nx + ix], nx, ny, w.cell, 0.5, segs);
  }
  app.regBounds = { v, sim: app.sim, segs };
  return segs;
}

// ============================================================================
// Ice layer images
// ============================================================================
function buildIceImage() {
  const { world: w, ice } = app.sim;
  const s = app.state;
  const mode = app.mode;
  // px per cell, interpolated → smooth transitions between regimes (2× while playing for speed, 4× when paused)
  const S = app.playing ? 2 : 4;
  app.iceImgS = S;
  const nx = w.nx, ny = w.ny;
  const W = nx * S, H = ny * S;
  const cv = app.iceImg?.width === W && app.iceImg?.height === H ? app.iceImg : Object.assign(document.createElement('canvas'), { width: W, height: H });
  const g = cv.getContext('2d');
  const img = g.createImageData(W, H);
  const data = img.data;
  const FAST = hex(FAST_ICE_COLOR);
  const ctCols = CT_CLASSES.map(c => hex(c.color));
  const ctCol = ct => ctCols[CT_CLASSES.indexOf(ctClass(ct))];
  // Categorical modes: one category per cell, the pixel takes the category with the largest bilinear weight
  // among its four neighbouring cell centres (smooth, diagonal-free boundaries instead of cell squares).
  let cat = null, catColor = null;
  if (mode === 'chart' || mode === 'sod') {
    cat = new Int16Array(w.N).fill(-1);
    catColor = new Map();
    const regimeColor = new Map((s.regimes ?? []).map(r => [r.idx, r.fast ? FAST : hex(ctClass(r.egg.ct).color)]));
    for (let i = 0; i < w.N; i++) {
      if (w.land[i]) continue;
      if (mode === 'chart') {
        const k = ice.fast[i] ? 999 : ice.regime[i];
        cat[i] = k;
        if (!catColor.has(k)) catColor.set(k, k === 999 ? FAST : (regimeColor.get(k) ?? ctCol(ice.ct[i])));
      } else {
        const k = ice.ct[i] < 0.5 ? 100 : sodIndexOfCell(ice, i);
        cat[i] = k;
        if (!catColor.has(k)) catColor.set(k, k === 100 ? SOD_FREE : hex(ICE_TYPES[k].sod));
      }
    }
  }
  const ws = [0, 0, 0, 0], is = [0, 0, 0, 0];
  for (let py = 0; py < H; py++) {
    const gyc = ny - (py + 0.5) / S - 0.5;                 // cell-centre coordinates
    const iy0 = clamp(Math.floor(gyc), 0, ny - 1), iy1 = Math.min(ny - 1, iy0 + 1), fy = clamp(gyc - iy0, 0, 1);
    const iyN = clamp(Math.floor(ny - (py + 0.5) / S), 0, ny - 1);
    for (let px = 0; px < W; px++) {
      const gxc = (px + 0.5) / S - 0.5;
      const ix0 = clamp(Math.floor(gxc), 0, nx - 1), ix1 = Math.min(nx - 1, ix0 + 1), fx = clamp(gxc - ix0, 0, 1);
      const iN = iyN * nx + clamp(Math.floor((px + 0.5) / S), 0, nx - 1);
      const o = (py * W + px) * 4;
      if (w.land[iN]) { data[o + 3] = 0; continue; }
      let c, a = 235;
      if (mode === 'natural') {
        c = naturalColor(ice, iN, (px + 0.5) / S * w.cell, (ny - (py + 0.5) / S) * w.cell);
        a = 255;
      } else {
        is[0] = iy0 * nx + ix0; is[1] = iy0 * nx + ix1; is[2] = iy1 * nx + ix0; is[3] = iy1 * nx + ix1;
        ws[0] = (1 - fx) * (1 - fy); ws[1] = fx * (1 - fy); ws[2] = (1 - fx) * fy; ws[3] = fx * fy;
        let wsum = 0;
        for (let q = 0; q < 4; q++) { if (w.land[is[q]]) ws[q] = 0; wsum += ws[q]; }
        if (wsum <= 0) { ws[0] = 1; is[0] = iN; wsum = 1; ws[1] = ws[2] = ws[3] = 0; }
        if (cat) {
          let best = cat[is[0]], bw = -1;
          for (let q = 0; q < 4; q++) {
            if (!ws[q]) continue;
            let sum = 0;
            for (let r = 0; r < 4; r++) if (ws[r] && cat[is[r]] === cat[is[q]]) sum += ws[r];
            if (sum > bw) { bw = sum; best = cat[is[q]]; }
          }
          c = catColor.get(best) ?? SOD_FREE;
        } else if (mode === 'ct') {
          let ct = 0, fz = 0;
          for (let q = 0; q < 4; q++) if (ws[q]) { ct += ws[q] * ice.ct[is[q]]; fz += ws[q] * ice.fast[is[q]]; }
          c = fz / wsum > 0.5 ? FAST : ctCol(ct / wsum);
        } else {                                              // POLARIS RIO map
          let r = 0, rw = 0;
          for (let q = 0; q < 4; q++) { const v = s.rioGrid[is[q]]; if (ws[q] && Number.isFinite(v)) { r += ws[q] * v; rw += ws[q]; } }
          r = rw ? r / rw : 0;
          const lvl = rioLevel(r, app.iceClass);
          const base = hex(LEVEL_COLOR[lvl]);
          const f = lvl === 'NORMAL' ? clamp(0.35 + r / 30, 0.35, 1) : clamp(0.55 + Math.abs(r) / 25, 0.55, 1);
          c = [255 - (255 - base[0]) * f, 255 - (255 - base[1]) * f, 255 - (255 - base[2]) * f];
        }
      }
      data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = a;
    }
  }
  g.putImageData(img, 0, 0);
  app.iceImg = cv;
  // Pressure / ridging hatch (4 px per cell), from interpolated pressure and ridging: smooth-edged areas.
  const P = 4, pw = nx * P, ph = ny * P;
  const pc = app.pressImg?.width === pw ? app.pressImg : Object.assign(document.createElement('canvas'), { width: pw, height: ph });
  const pg = pc.getContext('2d');
  const pim = pg.createImageData(pw, ph);
  const bil = (arr, gx, gy) => {
    const x0 = clamp(Math.floor(gx), 0, nx - 1), y0 = clamp(Math.floor(gy), 0, ny - 1);
    const x1 = Math.min(nx - 1, x0 + 1), y1 = Math.min(ny - 1, y0 + 1), fx = clamp(gx - x0, 0, 1), fy = clamp(gy - y0, 0, 1);
    return (1 - fx) * (1 - fy) * arr[y0 * nx + x0] + fx * (1 - fy) * arr[y0 * nx + x1] + (1 - fx) * fy * arr[y1 * nx + x0] + fx * fy * arr[y1 * nx + x1];
  };
  for (let py = 0; py < ph; py++) {
    const gyc = ny - (py + 0.5) / P - 0.5;
    const iyN = clamp(Math.floor(ny - (py + 0.5) / P), 0, ny - 1);
    for (let px = 0; px < pw; px++) {
      const iN = iyN * nx + Math.floor(px / P), o = (py * pw + px) * 4;
      if (w.land[iN] || ice.fast[iN]) continue;
      const gxc = (px + 0.5) / P - 0.5;
      const pv = bil(ice.pressure, gxc, gyc);
      const p = pv >= 2.5 ? 3 : pv >= 1.5 ? 2 : pv >= 0.5 ? 1 : 0;
      const ridgeHeavy = bil(ice.ridged, gxc, gyc) >= 4.5;
      if (p > 0 && (px + py) % (8 - p * 2) < 2) { pim.data[o] = 122; pim.data[o + 1] = 31; pim.data[o + 2] = 162; pim.data[o + 3] = 120 + p * 45; }
      else if (ridgeHeavy && (px - py + 4096) % 9 === 0) { pim.data[o] = 90; pim.data[o + 1] = 60; pim.data[o + 2] = 40; pim.data[o + 3] = 110; }
    }
  }
  pg.putImageData(pim, 0, 0);
  app.pressImg = pc;
  app.iceVersionDrawn = s.iceVersion; app.modeDrawn = mode; app.rioKeyDrawn = s.rioKey;
}

/** Index of the thickest stage present with ≥ 1/10 (else the largest) — the SoD colour category of a cell. */
function sodIndexOfCell(ice, i) {
  let best = -1, bc = 0;
  for (let k = NT - 1; k >= 0; k--) {
    const c = ice.conc[i * NT + k];
    if (c >= 1) return k;
    if (c > bc) { bc = c; best = k; }
  }
  return best < 0 ? 0 : best;
}

const FORM_M = { 0: 3, 1: 2, 2: 12, 3: 60, 4: 250, 5: 900, 6: 3000, 7: 9000, 8: 0, 9: 50, 10: 40 };
function naturalColor(ice, i, x, y) {
  const ct = ice.ct[i];
  if (ice.fast[i]) return [232, 238, 244];
  if (ct < 0.05) return [28, 48, 66];
  const ox = ice.ox[i] > -1e5 ? ice.ox[i] + (x - ((i % app.sim.world.nx) + 0.5) * app.sim.world.cell) : x;
  const oy = ice.oy[i] > -1e5 ? ice.oy[i] + (y - (Math.floor(i / app.sim.world.nx) + 0.5) * app.sim.world.cell) : y;
  const floeNm = Math.max(0.03, (FORM_M[ice.floe[i]] ?? 100) / 1852);
  const newF = ice.conc[i * NT] / Math.max(ct, 0.01);
  let iceFrac = ct / 10;
  let shade;
  if (floeNm < 0.06) {
    // Unresolved small floes: grey-white texture proportional to concentration.
    shade = 0.15 + 0.85 * iceFrac * (0.85 + 0.15 * hash2(Math.floor(ox * 300), Math.floor(oy * 300), 5));
  } else {
    // Jittered-grid Voronoi floes in material space; a floe is present with probability Ct/10.
    const gx = ox / floeNm, gy = oy / floeNm;
    const cx = Math.floor(gx), cy = Math.floor(gy);
    let d1 = 9, d2 = 9, id = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const qx = cx + dx, qy = cy + dy;
      const px = qx + hash2(qx, qy, 11), pyy = qy + hash2(qx, qy, 13);
      const d = Math.hypot(gx - px, gy - pyy);
      if (d < d1) { d2 = d1; d1 = d; id = hash2(qx, qy, 17); } else if (d < d2) d2 = d;
    }
    const present = id < iceFrac * (1 - newF);
    const edge = d2 - d1 < 0.06;
    shade = present ? (edge ? 0.7 : 0.93 + 0.05 * hash2(cx, cy, 19)) : 0.1 + 0.5 * newF;
  }
  const ridge = ice.ridged[i] / 10;
  shade *= 1 - 0.12 * ridge * hash2(Math.floor(ox * 120), Math.floor(oy * 120), 23);
  const s = clamp(shade, 0, 1);
  return [28 + (238 - 28) * s, 48 + (243 - 48) * s, 66 + (248 - 66) * s];
}

// ============================================================================
// Map view transform
// ============================================================================
// Render target: the main chart canvas, or (while drawing it) the bridge-console ECDIS monitor.
const MAIN_RT = { get view() { return app.view; }, get W() { return dom.canvas.clientWidth; }, get H() { return dom.canvas.clientHeight; }, mini: false };
let RT = MAIN_RT;
function canvasSize() { return { W: RT.W, H: RT.H }; }
function toScreen(x, y) {
  const v = RT.view;
  return [RT.W / 2 + (x - v.cx) * v.scale, RT.H / 2 - (y - v.cy) * v.scale];
}
function toWorld(sx, sy) {
  const v = RT.view;
  return [v.cx + (sx - RT.W / 2) / v.scale, v.cy - (sy - RT.H / 2) / v.scale];
}
function fitView() {
  const w = app.sim.world;
  const { W, H } = canvasSize();
  app.view.cx = w.width / 2; app.view.cy = w.height / 2;
  app.view.scale = Math.max(4, Math.min((W - 20) / w.width, (H - 50) / w.height));
  app.dirtyMap = true;
}
function zoomAt(sx, sy, f) {
  const [x, y] = toWorld(sx, sy);
  app.view.scale = clamp(app.view.scale * f, 3, 1500);
  const [x2, y2] = toWorld(sx, sy);
  app.view.cx += x - x2; app.view.cy += y - y2;
  app.dirtyMap = true;
}
function centerOnShip() {
  if (!app.state) return;
  app.view.cx = app.state.ship.x; app.view.cy = app.state.ship.y; app.dirtyMap = true;
}

function resizeCanvas() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  app.dpr = dpr;
  for (const c of [dom.canvas]) {
    const r = c.getBoundingClientRect();
    c.width = Math.max(1, Math.round(r.width * dpr)); c.height = Math.max(1, Math.round(r.height * dpr));
  }
  app.view3d?.resize?.(); app.radarView?.resize?.();
  app.dirtyMap = true;
}

function setupMapInteractions() {
  const c = dom.canvas;
  const pts = new Map();
  let last = null, pinch = null;
  c.addEventListener('pointerdown', e => {
    c.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, [e.offsetX, e.offsetY]);
    if (pts.size === 1) last = [e.offsetX, e.offsetY];
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); }
  });
  c.addEventListener('pointermove', e => {
    app.mouse = [e.offsetX, e.offsetY];
    if (pts.has(e.pointerId)) {
      pts.set(e.pointerId, [e.offsetX, e.offsetY]);
      if (pts.size === 2 && pinch) {
        const [a, b] = [...pts.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinch);
        pinch = d;
      } else if (pts.size === 1 && last) {
        app.view.cx -= (e.offsetX - last[0]) / app.view.scale;
        app.view.cy += (e.offsetY - last[1]) / app.view.scale;
        last = [e.offsetX, e.offsetY];
        if (app.follow) { app.follow = false; dom.follow.checked = false; }
      }
    }
    updateInfo();
    app.dirtyMap = true;
  });
  const up = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; if (!pts.size) last = null; };
  c.addEventListener('pointerup', up); c.addEventListener('pointercancel', up);
  c.addEventListener('pointerleave', () => { app.mouse = null; updateInfo(); });
  c.addEventListener('wheel', e => { e.preventDefault(); zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
  c.addEventListener('keydown', e => {
    const step = 60 / app.view.scale;
    if (e.key === '+' || e.key === '=') zoomAt(c.clientWidth / 2, c.clientHeight / 2, 1.25);
    else if (e.key === '-') zoomAt(c.clientWidth / 2, c.clientHeight / 2, 0.8);
    else if (e.key === 'ArrowLeft') app.view.cx -= step;
    else if (e.key === 'ArrowRight') app.view.cx += step;
    else if (e.key === 'ArrowUp') app.view.cy += step;
    else if (e.key === 'ArrowDown') app.view.cy -= step;
    else return;
    e.preventDefault(); app.dirtyMap = true;
  });
}

function updateInfo() {
  if (!app.mouse || !app.sim) { dom.info.textContent = ''; return; }
  const [x, y] = toWorld(...app.mouse);
  const w = app.sim.world, ice = app.sim.ice;
  const i = w.index(x, y);
  if (i < 0) { dom.info.textContent = ''; return; }
  const lat = w.lat(y), lon = w.lon(x, y);
  if (w.land[i]) { dom.info.textContent = `${fmtLat(lat)} ${fmtLon(lon)} · ${w.land[i] === 2 ? 'glacier' : 'land'} ${Math.round(w.elev[i])} m`; return; }
  const reg = app.state.regimes.find(r => r.idx === ice.regime[i]);
  const parts = ICE_TYPES.map((t, k) => [t.short, ice.conc[i * NT + k]]).filter(([, c]) => c >= 0.05).map(([n, c]) => `${n} ${c.toFixed(1)}`).join(', ');
  const r = app.state.rioGrid[i];
  dom.info.textContent = `${fmtLat(lat)} ${fmtLon(lon)} · depth ${w.depth[i].toFixed(1)} m\n` +
    `Ct ${ice.ct[i].toFixed(1)}/10${ice.fast[i] ? ' (fast ice)' : ''}${parts ? ` — ${parts}` : ''}\n` +
    `h_eq ${ice.hEq[i].toFixed(2)} m · ridged ${ice.ridged[i].toFixed(1)}/10 · floe ${FORM_CODES[ice.floe[i]].label.toLowerCase()} · pressure ${['none', 'slight', 'moderate', 'severe'][ice.pressure[i]]}\n` +
    `RIO (${app.iceClass}) ${fin(r) === null ? '—' : r.toFixed(1)} ${fin(r) === null ? '' : rioLevel(r, app.iceClass)}${reg ? ` · regime ${reg.id} ${reg.name}: ${reg.egg.text}` : ''}`;
}

// ============================================================================
// Map rendering
// ============================================================================
function renderMap() {
  renderMapTo({ canvas: dom.canvas, view: app.view, W: dom.canvas.clientWidth, H: dom.canvas.clientHeight, dpr: app.dpr, mini: false });
}

function renderMapTo(target) {
  const s = app.state;
  if (!s || !app.static) return;
  RT = target;
  try { drawChart(target, s); } finally { RT = MAIN_RT; }
}

function drawChart(target, s) {
  const ctx = target.canvas.getContext('2d');
  const { W, H, dpr, mini } = target;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = mini ? '#9fc0d8' : (getComputedStyle(document.documentElement).getPropertyValue('--map-bg') || '#b9d3e6');
  ctx.fillRect(0, 0, W, H);
  const w = app.sim.world;
  const [x0, y0] = toScreen(0, w.height);
  const sw = w.width * RT.view.scale, sh = w.height * RT.view.scale;

  const stale = s.iceVersion !== app.iceVersionDrawn || (app.mode === 'rio' && s.rioKey !== app.rioKeyDrawn);
  // While playing fast, rebuild the ice image at most every 250 ms (600 ms for the costly natural floe texture).
  const now = performance.now();
  const sharpen = !app.playing && app.iceImgS < 4;           // paused: rebuild at full (4×) resolution
  if (app.mode !== app.modeDrawn || !app.iceImg || sharpen || (stale && (!app.playing || now - (app.lastIceBuild ?? 0) > (app.mode === 'natural' ? 600 : 250)))) {
    buildIceImage();
    app.lastIceBuild = now;
  } else if (stale && !mini) app.dirtyMap = true;

  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(app.static.depth, x0, y0, sw, sh);
  ctx.imageSmoothingEnabled = true;                // the ice image is 4 px per cell, interpolated
  ctx.globalAlpha = app.mode === 'natural' ? 1 : 0.82;
  ctx.drawImage(app.iceImg, x0, y0, sw, sh);
  ctx.globalAlpha = 1;
  if (app.layers.pressure) ctx.drawImage(app.pressImg, x0, y0, sw, sh);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(app.static.land, x0, y0, sw, sh);

  if (app.layers.depth) drawContours(ctx);
  if (app.layers.regimes) drawRegimeBoundaries(ctx);
  if (app.layers.grid && !mini) drawGrid(ctx, W, H);
  if (app.layers.drift && !mini) drawDrift(ctx);
  if (s.intrusionPoly) drawPoly(ctx, s.intrusionPoly, '#7c4a1e', [6, 4], 1.6);
  if (app.layers.route) drawRoute(ctx);
  if (app.layers.bergs) drawBergs(ctx);
  if (app.layers.arpa) drawArpa(ctx);
  drawIcebreaker(ctx, s);
  drawTrackAndShip(ctx);
  if (mini) drawMiniHud(ctx, W, H, s);
  else {
    if (app.layers.eggs) drawEggs(ctx);
    drawHud(ctx, W, H);
  }
}

/** Compact ECDIS read-outs for the bridge-console monitor. */
function drawMiniHud(ctx, W, H, s) {
  const p = s.polaris;
  ctx.fillStyle = 'rgba(8, 18, 30, .78)';
  ctx.fillRect(0, 0, W, 18);
  ctx.fillRect(0, H - 18, W, 18);
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = '#cfe8f5';
  ctx.fillText(`ECDIS  N-UP  ${RT.rangeNm} NM  ${s.clock}`, 6, 12);
  ctx.fillText(`HDG ${deg3(s.ship.hdg)}°  STW ${s.ship.stw.toFixed(1)} kn  ${s.status}`, 6, H - 5);
  const txt = `RIO ${p.rio.toFixed(1)} ${p.level}`;
  const tw = ctx.measureText(txt).width;
  ctx.fillStyle = LEVEL_COLOR[p.level];
  ctx.fillRect(W - tw - 12, H - 17, tw + 10, 16);
  ctx.fillStyle = '#fff';
  ctx.fillText(txt, W - tw - 7, H - 5);
}

function drawContours(ctx) {
  const c = app.static.contours;
  const sd = app.sim.safetyDepthM;
  for (const [L, segs] of Object.entries(c)) {
    const safety = Number(L) === sd;
    if (!safety && RT.view.scale < 14) continue;
    ctx.beginPath();
    for (const [ax, ay, bx, by] of segs) {
      const [sx, sy] = toScreen(ax, ay), [ex, ey] = toScreen(bx, by);
      ctx.moveTo(sx, sy); ctx.lineTo(ex, ey);
    }
    ctx.strokeStyle = safety ? '#0b3d91' : 'rgba(30, 80, 140, 0.45)';
    ctx.lineWidth = safety ? 1.6 : 0.8;
    ctx.stroke();
  }
}

function drawRegimeBoundaries(ctx) {
  const segs = regimeBoundaries();
  ctx.beginPath();
  for (const [ax, ay, bx, by] of segs) {
    const [sx, sy] = toScreen(ax, ay), [ex, ey] = toScreen(bx, by);
    ctx.moveTo(sx, sy); ctx.lineTo(ex, ey);
  }
  ctx.strokeStyle = 'rgba(20, 20, 20, 0.7)';
  ctx.lineWidth = 1.2;
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.stroke();
  ctx.lineCap = 'butt';
}

function drawGrid(ctx, W, H) {
  const w = app.sim.world;
  ctx.save();
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = 'rgba(20,40,70,.85)';
  // Parallels every 5′.
  for (let m = 0; m <= 60; m += 5) {
    const lat = Math.floor(w.lat(0) * 12) / 12 + m / 60;
    const y = w.yOfLat(lat);
    if (y < 0 || y > w.height) continue;
    const [, sy] = toScreen(0, y);
    const is80 = Math.abs(lat - 80) < 1e-6;
    ctx.strokeStyle = is80 ? 'rgba(200, 30, 30, .8)' : 'rgba(30,60,100,.28)';
    ctx.lineWidth = is80 ? 1.5 : 0.7;
    ctx.setLineDash(is80 ? [8, 4] : []);
    const [sx0] = toScreen(0, y), [sx1] = toScreen(w.width, y);
    ctx.beginPath(); ctx.moveTo(sx0, sy); ctx.lineTo(sx1, sy); ctx.stroke();
    ctx.fillText(is80 ? `80°00′N — GNSS compass required (PC 9.3.2.3)` : fmtLat(lat), Math.max(4, sx0 + 4), sy - 3);
  }
  ctx.setLineDash([]);
  // Meridians every 30′ (at the mid latitude).
  const midY = w.height / 2;
  for (let lon = Math.ceil(w.lon(0, midY) * 2) / 2; lon <= w.lon(w.width, midY); lon += 0.5) {
    ctx.beginPath();
    for (let y = 0; y <= w.height; y += 1) {
      const [sx, sy] = toScreen(w.xOfLon(lon, y), y);
      if (y === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    }
    ctx.strokeStyle = 'rgba(30,60,100,.28)'; ctx.lineWidth = 0.7; ctx.stroke();
    const [sx, sy] = toScreen(w.xOfLon(lon, 0.5), 0.5);
    ctx.fillText(fmtLon(lon), sx + 3, sy - 3);
  }
  ctx.restore();
}

function drawDrift(ctx) {
  const { world: w, ice } = app.sim;
  const step = Math.max(1, Math.round(1.6 / w.cell));
  ctx.strokeStyle = 'rgba(15, 50, 90, .8)'; ctx.fillStyle = 'rgba(15, 50, 90, .8)'; ctx.lineWidth = 1;
  for (let iy = step >> 1; iy < w.ny; iy += step) for (let ix = step >> 1; ix < w.nx; ix += step) {
    const i = iy * w.nx + ix;
    if (w.land[i] || ice.fast[i] || ice.ct[i] < 0.5) continue;
    const x = (ix + 0.5) * w.cell, y = (iy + 0.5) * w.cell;
    const L = 2.5;                                  // nm per kn drawn
    arrow(ctx, ...toScreen(x, y), ...toScreen(x + ice.u[i] * L, y + ice.v[i] * L));
  }
}

function arrow(ctx, x1, y1, x2, y2) {
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  const a = Math.atan2(y2 - y1, x2 - x1), h = 5;
  ctx.beginPath(); ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - h * Math.cos(a - 0.4), y2 - h * Math.sin(a - 0.4));
  ctx.lineTo(x2 - h * Math.cos(a + 0.4), y2 - h * Math.sin(a + 0.4));
  ctx.closePath(); ctx.fill();
}

function drawPoly(ctx, pts, color, dash = [], lw = 1.5, closed = true) {
  if (!pts?.length) return;
  ctx.beginPath();
  pts.forEach((p, k) => {
    const [sx, sy] = toScreen(p.x ?? p[0], p.y ?? p[1]);
    if (k === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
  });
  if (closed) ctx.closePath();
  ctx.setLineDash(dash); ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.stroke(); ctx.setLineDash([]);
}

function drawRoute(ctx) {
  const s = app.state;
  // Passage plan.
  drawPoly(ctx, s.route, 'rgba(11, 61, 145, .85)', [7, 5], 1.6, false);
  ctx.font = 'bold 11px system-ui, sans-serif';
  for (const wp of s.route) {
    const [sx, sy] = toScreen(wp.x, wp.y);
    ctx.beginPath(); ctx.arc(sx, sy, 4, 0, 2 * Math.PI); ctx.fillStyle = '#0b3d91'; ctx.fill();
    halo(ctx, wp.name, sx + 6, sy - 6, '#0b3d91');
  }
  // Active route (incl. re-routes).
  drawPoly(ctx, s.activePath, '#e8590c', [], 2.2, false);
  // Look-ahead coloured by the regime-scale RIO along it.
  const la = s.lookahead?.path ?? [];
  const w = app.sim.world;
  for (let k = 0; k < la.length - 1; k++) {
    const i = w.index(la[k].x, la[k].y);
    const lvl = i < 0 ? 'NORMAL' : rioLevel(s.rioGrid[i], app.iceClass);
    const [a, b] = toScreen(la[k].x, la[k].y), [c, d] = toScreen(la[k + 1].x, la[k + 1].y);
    ctx.beginPath(); ctx.moveTo(a, b); ctx.lineTo(c, d);
    ctx.strokeStyle = LEVEL_COLOR[lvl]; ctx.lineWidth = 5; ctx.globalAlpha = 0.75; ctx.stroke(); ctx.globalAlpha = 1;
  }
  const ob = s.lookahead?.obstruction;
  if (ob) {
    const [sx, sy] = toScreen(ob.x, ob.y);
    ctx.strokeStyle = '#c92a2a'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(sx - 7, sy - 7); ctx.lineTo(sx + 7, sy + 7); ctx.moveTo(sx + 7, sy - 7); ctx.lineTo(sx - 7, sy + 7); ctx.stroke();
    ctx.font = 'bold 11px system-ui, sans-serif';
    halo(ctx, `${ob.type} ${ob.distNm} nm`, sx + 10, sy + 4, '#c92a2a');
  }
}

function halo(ctx, text, x, y, color = '#111') {
  ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.strokeText(text, x, y);
  ctx.fillStyle = color; ctx.fillText(text, x, y);
}

function drawBergs(ctx) {
  const s = app.state;
  for (const b of s.bergs) {
    if (!b.known && !app.layers.truth) continue;
    const [sx, sy] = toScreen(b.x, b.y);
    const big = !['growler', 'bergy_bit'].includes(b.size);
    const lenPx = (b.len / 1852) * RT.view.scale;
    const r = big ? Math.max(5, lenPx / 2) : b.size === 'bergy_bit' ? 3.5 : 2.5;
    const col = !b.known ? '#868e96' : b.hit ? '#495057' : '#c2255c';
    if (b.known && !b.hit) {
      const so = (b.standoffNm + b.len / 2 / 1852) * RT.view.scale;
      ctx.beginPath(); ctx.arc(sx, sy, so, 0, 2 * Math.PI);
      ctx.setLineDash([4, 4]); ctx.strokeStyle = 'rgba(194, 37, 92, .7)'; ctx.lineWidth = 1; ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.beginPath();
    if (big || b.size === 'bergy_bit') {
      ctx.moveTo(sx, sy - r * 1.2); ctx.lineTo(sx + r, sy + r * 0.8); ctx.lineTo(sx - r, sy + r * 0.8); ctx.closePath();
    } else ctx.arc(sx, sy, r, 0, 2 * Math.PI);
    ctx.fillStyle = b.known ? '#ffffff' : 'rgba(255,255,255,.5)';
    ctx.fill(); ctx.strokeStyle = col; ctx.lineWidth = 1.6;
    if (!b.known) ctx.setLineDash([2, 2]);
    ctx.stroke(); ctx.setLineDash([]);
    if (b.grounded && big) { ctx.fillStyle = col; ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3); }
    if (RT.view.scale > 18 || big) {
      ctx.font = '10px system-ui, sans-serif';
      halo(ctx, `${b.id}${b.grounded ? ' (gr)' : ''}`, sx + r + 2, sy - 2, col);
    }
  }
}

function drawArpa(ctx) {
  const s = app.state;
  if (!s.radar) return;
  for (const t of s.radar.targets) {
    if (!t.tracked || !t.pos) continue;
    const [sx, sy] = toScreen(t.pos.x, t.pos.y);
    const [ex, ey] = toScreen(t.pos.x + t.vel.x * 0.1, t.pos.y + t.vel.y * 0.1);
    ctx.strokeStyle = '#2b8a3e'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(sx, sy, 7, 0, 2 * Math.PI); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();
  }
}

/** Icebreaker (POLARIS 1.6): broken channel (fades as it closes), her planned track and the vessel. */
function drawIcebreaker(ctx, s) {
  const ch = s.channel ?? [];
  if (ch.length > 1) {
    const w = Math.max(2.5, (26 / 1852) * RT.view.scale);
    ctx.lineCap = 'round';
    for (let k = 1; k < ch.length; k++) {
      const a = ch[k - 1], b = ch[k];
      if (Math.hypot(a.x - b.x, a.y - b.y) > 0.08) continue;
      const [x1, y1] = toScreen(a.x, a.y), [x2, y2] = toScreen(b.x, b.y);
      ctx.strokeStyle = `rgba(20, 60, 90, ${(0.75 * (1 - b.f)).toFixed(3)})`;
      ctx.lineWidth = w + 2; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      ctx.strokeStyle = `rgba(225, 245, 255, ${(0.95 * (1 - b.f) + 0.1).toFixed(3)})`;
      ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    }
    ctx.lineCap = 'butt';
  }
  const ib = s.icebreaker;
  if (!ib) return;
  if (ib.path?.length > 1 && ib.phase !== 'RELEASED') drawPoly(ctx, ib.path, 'rgba(247, 103, 7, .85)', [4, 3], 1.6, false);
  const [sx, sy] = toScreen(ib.x, ib.y);
  const L = Math.max(16, (110 / 1852) * RT.view.scale), B = Math.max(6, (26 / 1852) * RT.view.scale);
  ctx.save();
  ctx.translate(sx, sy); ctx.rotate(ib.hdg * Math.PI / 180);
  ctx.beginPath();
  ctx.moveTo(0, -L / 2); ctx.lineTo(B / 2, -L / 5); ctx.lineTo(B / 2, L / 2); ctx.lineTo(-B / 2, L / 2); ctx.lineTo(-B / 2, -L / 5); ctx.closePath();
  ctx.fillStyle = '#f76707'; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.restore();
  if (!RT.mini || RT.view.scale > 40) {
    ctx.font = 'bold 10px system-ui, sans-serif';
    halo(ctx, `${ib.name.replace(' (fictional)', '')} · ${ib.phase}`, sx + 10, sy - 8, '#a54b00');
  }
}

function drawTrackAndShip(ctx) {
  const s = app.state;
  const tr = s.track;
  if (tr.length > 1) {
    ctx.beginPath();
    const stride = Math.max(1, Math.floor(tr.length / 1500));
    for (let k = 0; k < tr.length; k += stride) {
      const [sx, sy] = toScreen(tr[k].x, tr[k].y);
      if (k === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    }
    const [lx, ly] = toScreen(s.ship.x, s.ship.y); ctx.lineTo(lx, ly);
    ctx.strokeStyle = '#212529'; ctx.lineWidth = 1.4; ctx.stroke();
  }
  const sh = s.ship;
  const [sx, sy] = toScreen(sh.x, sh.y);
  // COG/SOG vector (6 min).
  const cv = { x: Math.sin(sh.cog * Math.PI / 180) * sh.sog * 0.1, y: Math.cos(sh.cog * Math.PI / 180) * sh.sog * 0.1 };
  const [vx, vy] = toScreen(sh.x + cv.x, sh.y + cv.y);
  ctx.strokeStyle = '#212529'; ctx.lineWidth = 1.5; ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(vx, vy); ctx.stroke(); ctx.setLineDash([]);
  // Hull to scale (min 18 px).
  const L = Math.max(18, sh.loaNm * RT.view.scale), B = Math.max(6, sh.beamNm * RT.view.scale);
  ctx.save();
  ctx.translate(sx, sy); ctx.rotate(sh.hdg * Math.PI / 180);
  ctx.beginPath();
  ctx.moveTo(0, -L / 2); ctx.lineTo(B / 2, -L / 4); ctx.lineTo(B / 2, L / 2); ctx.lineTo(-B / 2, L / 2); ctx.lineTo(-B / 2, -L / 4); ctx.closePath();
  ctx.fillStyle = s.status === 'HOLD' || s.status === 'BESET' ? '#e03131' : '#1c7ed6';
  ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.restore();
}

/** WMO Egg symbol at each regime label point (scaled with zoom). */
function drawEggs(ctx) {
  const s = app.state;
  const k = clamp(RT.view.scale / 30, 0.55, 1.2);
  if (RT.view.scale < 9) return;
  for (const r of s.regimes) {
    if (r.areaNm2 < 3) continue;
    const [sx, sy] = toScreen(r.labelX, r.labelY);
    drawEggSymbol(ctx, sx, sy, k, r.egg, r);
  }
}

function eggRows(egg) {
  if (egg.iceFree || egg.openWater) return null;
  const st = egg.stages;
  return {
    ct: egg.fast ? `${egg.ctText}` : egg.ctText,
    cs: st.length > 1 ? st.map(x => x.c).join(' ') : '',
    ss: st.map(x => x.code).join(' '),
    so: egg.so?.code ?? '', sd: egg.sd?.code ?? '',
    fs: st.map(x => x.form).join(' ')
  };
}

function drawEggSymbol(ctx, x, y, k, egg, reg) {
  const rows = eggRows(egg);
  ctx.save();
  ctx.translate(x, y); ctx.scale(k, k);
  if (!rows) {
    ctx.font = 'bold 11px system-ui, sans-serif';
    halo(ctx, egg.text, -28, 4, '#0b3d91');
    ctx.restore();
    return;
  }
  const W = 30, H = 40;
  ctx.beginPath(); ctx.ellipse(0, 0, W, H, 0, 0, 2 * Math.PI);
  ctx.fillStyle = 'rgba(255,255,255,.94)'; ctx.fill();
  ctx.strokeStyle = reg.level === 'SPECIAL' ? '#e03131' : reg.level === 'ELEVATED' ? '#f08c00' : '#111';
  ctx.lineWidth = reg.level === 'NORMAL' ? 1.4 : 2.6; ctx.stroke();
  ctx.strokeStyle = '#111'; ctx.lineWidth = 0.9;
  for (const yy of [-16, 1, 17]) {
    const hw = W * Math.sqrt(Math.max(0, 1 - (yy * yy) / (H * H)));
    ctx.beginPath(); ctx.moveTo(-hw, yy); ctx.lineTo(hw, yy); ctx.stroke();
  }
  ctx.fillStyle = '#111'; ctx.textAlign = 'center';
  ctx.font = 'bold 13px ui-monospace, monospace'; ctx.fillText(rows.ct, 0, -22);
  ctx.font = '11px ui-monospace, monospace'; ctx.fillText(rows.cs || ' ', 0, -4);
  ctx.font = 'bold 11px ui-monospace, monospace'; ctx.fillText(rows.ss, 0, 13);
  ctx.font = '9px ui-monospace, monospace';
  if (rows.so) { ctx.textAlign = 'right'; halo(ctx, rows.so, -W - 1, 13, '#111'); }
  if (rows.sd) { ctx.textAlign = 'left'; halo(ctx, rows.sd, W + 1, 13, '#111'); }
  ctx.font = '11px ui-monospace, monospace'; ctx.fillText(rows.fs, 0, 30);
  ctx.textAlign = 'left';
  ctx.font = 'bold 10px system-ui, sans-serif';
  halo(ctx, `${reg.id} RIO ${reg.rio.toFixed(0)}`, W + 3, -H + 10, LEVEL_COLOR[reg.level]);
  ctx.restore();
}

function drawHud(ctx, W, H) {
  const s = app.state;
  // Scale bar.
  const nmOpts = [0.25, 0.5, 1, 2, 5, 10];
  const nm = nmOpts.find(v => v * RT.view.scale > 70) ?? 10;
  const len = nm * RT.view.scale;
  ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fillRect(W - len - 24, H - 30, len + 16, 22);
  ctx.strokeStyle = '#111'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(W - len - 16, H - 14); ctx.lineTo(W - 16, H - 14); ctx.stroke();
  ctx.font = '10px ui-monospace, monospace'; ctx.fillStyle = '#111'; ctx.fillText(`${nm} nm`, W - len - 16, H - 18);
  // Wind indicator (arrow blowing towards).
  const e = s.env;
  const cx = W - 34, cy = 74;
  ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.beginPath(); ctx.arc(cx, cy, 24, 0, 2 * Math.PI); ctx.fill();
  ctx.strokeStyle = '#0b3d91'; ctx.fillStyle = '#0b3d91'; ctx.lineWidth = 2;
  const a = (e.windDir + 180) * Math.PI / 180;
  arrow(ctx, cx - Math.sin(a) * 16, cy + Math.cos(a) * 16, cx + Math.sin(a) * 16, cy - Math.cos(a) * 16);
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillText(`${deg3(e.windDir)}°/${e.windKn.toFixed(0)} kn`, cx - 30, cy + 36);
  // North arrow.
  ctx.fillStyle = '#111'; ctx.font = 'bold 11px system-ui'; ctx.fillText('N', cx - 4, cy - 28);
}

// ============================================================================
// Panel
// ============================================================================
function renderPanel(force = false) {
  const s = app.state;
  if (!s) return;
  $('val-clock').textContent = s.clock;
  const st = $('val-status');
  st.textContent = s.status; st.className = `status-badge status-${s.status}`;
  $('val-trigger-badge').hidden = !(s.triggerActive && s.fired);
  $('val-leg').textContent = s.legName;
  $('val-pos').textContent = `${fmtLat(s.lat)} ${fmtLon(s.lon)}`;
  $('val-eta').textContent = s.arrived ? `ATA ${s.arrivalClock}` : `${s.remainNm.toFixed(1)} nm · ${s.eta}`;
  $('val-shipname').textContent = `${s.ship.name.replace(' (fictional)', '')} · ${s.ship.iceClass}`;
  const ib = s.icebreaker;
  $('val-ib').textContent = !ib
    ? (s.icebreakerAvailable ? 'on stand-by (not requested)' : 'not available')
    : ib.phase === 'DISPATCHED' ? `${ib.name.replace(' (fictional)', '')} dispatched, under way ${ib.readyClock}`
      : ib.phase === 'TRANSIT' ? `${ib.name.replace(' (fictional)', '')} en route · ${ib.distNm.toFixed(1)} nm · ${ib.stw.toFixed(1)} kn`
        : ib.phase === 'ESCORT' ? `ESCORT · gap ${fmt(ib.gapNm, 2, ' nm')} · ${ib.stw.toFixed(1)} kn · her RIO ${fmt(ib.rio, 0)} (${ib.cls})`
          : `released · ${ib.distNm.toFixed(1)} nm`;

  // POLARIS
  const p = s.polaris;
  $('rio-box').className = `rio-hero rio-${p.level}`;
  $('val-rio').textContent = p.rio.toFixed(1);
  $('val-rio-level').textContent = p.level === 'NORMAL' ? 'Normal operation' : p.level === 'ELEVATED' ? 'Elevated operational risk' : 'Special consideration';
  $('val-rio-sub').textContent = `${p.iceClass}${p.speedLimitKn ? ` · limit ${p.speedLimitKn} kn` : ''}${p.pending ? ` · → ${p.pending}?` : ''}`;
  $('val-pol-table').textContent = `Table ${p.table}${p.conservative ? ' · conservative' : ''}${p.escort ? ' · escort channel (1.6.1)' : ''}`;
  const sum = p.terms.reduce((a, t) => a + t.product, 0);
  $('rio-terms').innerHTML = p.terms.map(t => `<tr><td>${esc(t.label)}</td><td>${t.c.toFixed(1)}</td><td>${t.riv > 0 ? '+' : ''}${t.riv}</td><td>${t.product.toFixed(1)}</td></tr>`).join('') +
    `<tr class="sum"><td>RIO</td><td>${p.terms.reduce((a, t) => a + t.c, 0).toFixed(1)}</td><td></td><td>${sum.toFixed(1)}</td></tr>`;
  const pc = s.polarisChart;
  $('val-rio-chart').textContent = pc ? `${pc.rio.toFixed(0)} · ${pc.level}` : '—';
  const la = s.lookahead;
  $('val-rio-ahead').textContent = la?.minRio === null || la?.minRio === undefined ? '—' : `${la.minRio} · ${la.minLevel}${la.obstruction ? ` · ${la.obstruction.type} ${la.obstruction.distNm} nm` : ''}`;

  drawProfile(s);

  // Egg
  const io = s.iceOwn;
  $('val-regime').textContent = io.regimeName;
  renderEggSvg(io.egg);
  $('egg-line').textContent = io.egg.text;

  // Ship in ice
  $('val-speed').textContent = `${s.ship.stw.toFixed(1)} / ${s.ship.vOrder.toFixed(1)} kn`;
  $('val-vatt').textContent = `${s.ship.vAtt.toFixed(1)} kn`;
  $('val-vsafe').textContent = s.safeSpeed ? `${s.safeSpeed.vSafe.toFixed(1)} kn` : '—';
  $('val-heq').textContent = `${io.hEq.toFixed(2)} m · Ct ${io.ct.toFixed(1)}`;
  $('val-ridge').textContent = `${io.ridged}/10 · ${io.sail} m`;
  const pr = $('val-pressure');
  pr.textContent = io.pressureLabel; pr.style.color = io.pressure >= 2 ? 'var(--alarm-text)' : io.pressure === 1 ? 'var(--caution-text)' : '';
  $('val-drift').textContent = `${deg3(io.drift.dir)}° ${io.drift.kn.toFixed(2)} kn`;
  $('val-heading').textContent = `${s.heading.selected === 'gnss' ? 'GNSS cmp' : 'Gyro'} ${deg3(s.heading.selected === 'gnss' ? (s.heading.gnss ?? s.heading.gyro) : s.heading.gyro)}°`;
  $('val-speed-reason').textContent = s.speedReasons[0] ?? 'Passage plan';

  // Environment & radar
  const e = s.env;
  $('val-wind').textContent = `${deg3(e.windDir)}° ${e.windKn.toFixed(0)} kn`;
  $('val-current').textContent = `${deg3(e.currentDir)}° ${e.currentKn.toFixed(2)} kn`;
  $('val-air').textContent = `${e.airC.toFixed(1)} / ${app.sim.ship.pst_c} °C`;
  $('val-vis').textContent = `${e.visNm.toFixed(2)} nm${e.snowMmH > 0.05 ? ` · snow ${e.snowMmH.toFixed(1)} mm/h` : ''}`;
  $('val-sea').textContent = `${e.seaState.toFixed(0)} (Douglas)`;
  $('val-icing').textContent = s.icing ? `${s.icing.cls} · PPR ${s.icing.ppr}` : '—';
  $('val-chartage').textContent = `${fmt(e.iceChartAgeH, 1, ' h')}`;
  const r = s.radar;
  if (r) {
    $('val-radar-band').textContent = `${r.primary}-band · ice mode ${r.iceMode ? 'ON' : 'off'}`;
    $('val-clutter').textContent = `${r.bands.X.seaClutterNm.toFixed(2)} / ${r.bands.S.seaClutterNm.toFixed(2)} nm`;
    $('val-growler').textContent = `${r.growlerAssuredNm.toFixed(2)} nm`;
    $('val-antenna').textContent = `${r.lossDb.X.toFixed(1)} dB · heater ${r.heaterOk ? 'OK' : 'FAIL'}`;
    $('val-tracks').textContent = String(r.tracked);
  }

  // Polar Code
  $('pc-list').innerHTML = s.polarCode.map(c => `<li class="pc-item"><span class="pc-chip pc-${c.status === 'N/A' ? 'NA' : c.status}">${c.status}</span>` +
    `<span><span class="pc-ref">${esc(c.ref)}</span> ${esc(c.text)}<br><span class="pc-detail">${esc(c.detail)}</span></span></li>`).join('');

  // Alarms
  $('alarm-count').textContent = String(s.alarms.length);
  $('alarms-list').innerHTML = s.alarms.length
    ? s.alarms.slice().sort((a, b) => (a.level === 'ALARM' ? -1 : 1) - (b.level === 'ALARM' ? -1 : 1)).map(a =>
      `<div class="alarm-item lvl-${a.level}"><span class="tag">${a.level}</span><span>${esc(a.text)}</span></div>`).join('')
    : '<p class="empty-msg">No active alarms</p>';

  // Trace
  const tt = $('trace-tsim-tag'), tb = $('trace-badge');
  tt.textContent = app.scenario?.triggers.length ? `(${sToHHMM(app.scenario.tsim_s)})` : '';
  if (s.traceTsim) {
    tb.textContent = `${s.traceTsim.length} rows`;
    if (force || $('trace-container').dataset.n !== String(s.traceTsim.length)) {
      $('trace-container').innerHTML = `<table class="trace-table"><thead><tr><th>#</th><th>Rule</th><th>Input</th><th>Result</th><th>Branch</th></tr></thead><tbody>` +
        s.traceTsim.map(row => `<tr>${row.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('') + '</tbody></table>';
      $('trace-container').dataset.n = String(s.traceTsim.length);
    }
  } else {
    tb.textContent = 'Pending';
    if ($('trace-container').dataset.n !== '0') {
      $('trace-container').innerHTML = '<p class="empty-msg">Run past T<sub>sim</sub> to see the rule cycle.</p>';
      $('trace-container').dataset.n = '0';
    }
  }

  // Log (newest first, last 250)
  const log = s.log;
  $('log-count').textContent = String(log.length);
  const cl = $('command-log');
  if (force || cl.dataset.n !== String(log.length)) {
    cl.innerHTML = log.length ? log.slice(-250).reverse().map(l =>
      `<li class="log-${l.level}"><span class="log-time">${l.clock}</span><span class="log-rule">${l.rule === 'T' ? 'TRG' : `R${l.rule}`}</span><span>${esc(l.text)}</span></li>`).join('')
      : '<li class="empty-msg">No commands yet</li>';
    cl.dataset.n = String(log.length);
  }
}

function renderEggSvg(egg) {
  const svg = $('egg-svg');
  const dec = $('egg-decode');
  const rows = eggRows(egg);
  if (!rows) {
    svg.innerHTML = `<ellipse cx="80" cy="100" rx="64" ry="88" fill="none" stroke="currentColor" stroke-dasharray="5 4" opacity=".5"/>` +
      `<text x="80" y="106" text-anchor="middle" font-size="18" font-weight="700" fill="currentColor">${esc(egg.iceFree ? 'Ice free' : '<1/10')}</text>`;
    dec.innerHTML = `<dt>Ct</dt><dd>${esc(egg.text)}</dd>`;
    return;
  }
  const lineY = [-33, 3, 37].map(v => v + 100);
  const hw = y => 64 * Math.sqrt(Math.max(0, 1 - ((y - 100) ** 2) / (88 ** 2)));
  svg.innerHTML = `<ellipse cx="80" cy="100" rx="64" ry="88" fill="var(--bg-surface)" stroke="currentColor" stroke-width="2"/>` +
    lineY.map(y => `<line x1="${80 - hw(y)}" x2="${80 + hw(y)}" y1="${y}" y2="${y}" stroke="currentColor" stroke-width="1.2"/>`).join('') +
    `<text x="80" y="${lineY[0] - 16}" text-anchor="middle" font-size="26" font-weight="800" font-family="ui-monospace,monospace" fill="currentColor">${esc(rows.ct)}</text>` +
    `<text x="80" y="${lineY[1] - 10}" text-anchor="middle" font-size="20" font-family="ui-monospace,monospace" fill="currentColor">${esc(rows.cs || ' ')}</text>` +
    `<text x="80" y="${lineY[2] - 10}" text-anchor="middle" font-size="${rows.ss.length > 8 ? 15 : 18}" font-weight="700" font-family="ui-monospace,monospace" fill="currentColor">${esc(rows.ss)}</text>` +
    (rows.so ? `<text x="20" y="${lineY[2] - 12}" text-anchor="middle" font-size="12" font-family="ui-monospace,monospace" fill="currentColor">${esc(rows.so)}</text>` : '') +
    (rows.sd ? `<text x="140" y="${lineY[2] - 12}" text-anchor="middle" font-size="12" font-family="ui-monospace,monospace" fill="currentColor">${esc(rows.sd)}</text>` : '') +
    `<text x="80" y="${lineY[2] + 26}" text-anchor="middle" font-size="18" font-family="ui-monospace,monospace" fill="currentColor">${esc(rows.fs)}</text>`;
  svg.style.color = 'var(--text-primary)';
  const st = egg.stages;
  const formLabel = f => FORM_CODES.find(x => x.code === f)?.label ?? f;
  dec.innerHTML = `<dt>Ct ${esc(egg.ctText)}</dt><dd>total concentration (tenths)${egg.fast ? ', fast ice' : ''}</dd>` +
    st.map((x, k) => `<dt>${'abc'[k]}: ${x.c ?? egg.ctText} · ${esc(x.code)} · ${esc(x.form)}</dt><dd>${esc(x.label)}; ${esc(formLabel(x.form).toLowerCase())}</dd>`).join('') +
    (egg.so ? `<dt>So ${esc(egg.so.code)}</dt><dd>trace of ${esc(egg.so.label.toLowerCase())}</dd>` : '') +
    (egg.sd ? `<dt>Sd ${esc(egg.sd.code)}</dt><dd>${esc(egg.sd.label.toLowerCase())} (4th stage)</dd>` : '');
}

// ============================================================================
// Route-ahead profile (voyage planning view)
// ============================================================================
function drawProfile(s) {
  const c = $('profile-canvas');
  const prof = s.profile ?? [];
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = c.clientWidth, H = c.clientHeight;
  if (!W || !H) return;
  if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue('--text-secondary').trim() || '#3f5167';
  const grid = css.getPropertyValue('--border').trim() || '#c7d3de';
  g.clearRect(0, 0, W, H);
  const L = 30, R = 26, T = 8, B = 18;
  const pw = W - L - R, ph = H - T - B;
  const dMax = Math.max(1, prof.length ? prof[prof.length - 1].d : 1);
  const rios = prof.map(p => p.rio).filter(v => v !== null);
  const rMax = Math.max(10, ...rios), rMin = Math.min(-12, ...rios);
  const yR = v => T + ph * (rMax - v) / (rMax - rMin);
  const yV = v => T + ph * (1 - v / 15);
  const xD = d => L + pw * d / dMax;
  // Axes and the RIO = 0 / −10 reference lines.
  g.font = '9px ui-monospace, monospace'; g.fillStyle = ink; g.strokeStyle = grid; g.lineWidth = 1;
  for (const v of [0, -10]) {
    g.setLineDash(v === 0 ? [] : [3, 3]);
    g.beginPath(); g.moveTo(L, yR(v)); g.lineTo(L + pw, yR(v)); g.stroke();
    g.fillText(String(v), 4, yR(v) + 3);
  }
  g.setLineDash([]);
  g.fillText(`${rMax.toFixed(0)}`, 4, T + 8);
  const tag = $('val-profile-tag');
  if (!prof.length) { tag.textContent = '—'; return; }
  // RIO bars.
  const bw = Math.max(1, pw / prof.length);
  for (const p of prof) {
    if (p.rio === null) continue;
    const x = xD(p.d), y0 = yR(0), y1 = yR(p.rio);
    g.fillStyle = LEVEL_COLOR[p.level] + 'cc';
    g.fillRect(x - bw / 2, Math.min(y0, y1), bw, Math.max(1, Math.abs(y1 - y0)));
    if (p.p >= 1) { g.fillStyle = `rgba(122, 31, 162, ${0.25 + p.p * 0.2})`; g.fillRect(x - bw / 2, T + ph - 4, bw, 4); }
  }
  // Attainable speed line (right axis 0–15 kn).
  g.strokeStyle = '#1864ab'; g.lineWidth = 1.6;
  g.beginPath();
  prof.forEach((p, k) => { const x = xD(p.d), y = yV(p.v); if (k === 0) g.moveTo(x, y); else g.lineTo(x, y); });
  g.stroke();
  g.fillStyle = '#1864ab';
  for (const v of [5, 10, 15]) g.fillText(`${v}`, L + pw + 4, yV(v) + 3);
  g.fillText('kn', L + pw + 4, H - 4);
  // Distance axis.
  g.fillStyle = ink;
  const step = dMax > 12 ? 5 : dMax > 5 ? 2 : 1;
  for (let d = 0; d <= dMax + 1e-6; d += step) g.fillText(`${d}`, xD(d) - 3, H - 4);
  const worst = prof.reduce((m, p) => (p.rio !== null && (m === null || p.rio < m.rio) ? p : m), null);
  tag.textContent = worst ? `min RIO ${worst.rio.toFixed(0)} @ ${worst.d.toFixed(1)} nm` : '—';
}

// ============================================================================
// Timeline events (from the pre-run): click to jump
// ============================================================================
const EVENT_RULES = [
  { re: /^ARRIVED/, cls: 'evt-arrive', label: 'Arrived' },
  { re: /^HOLD POSITION/, cls: 'evt-hold', label: 'Hold' },
  { re: /^ICEBREAKER .* (REQUESTED|ON SCENE)|ESCORT (COMMENCED|COMPLETED)|released/, cls: 'evt-ib', label: 'Icebreaker' },
  { re: /^REROUTE/, cls: 'evt-route', label: 'Re-route' },
  { re: /^ALARM:|^NO SAFE ROUTE|^BESET/, cls: 'evt-alarm', label: 'Alarm' },
  { re: /^ALARM: ICE IMPACT|^CAUTION: ICE IMPACT/, cls: 'evt-impact', label: 'Ice impact' }
];
function setTimelineEvents(log) {
  const box = $('slider-events');
  box.innerHTML = '';
  const seen = [];
  const width = Math.max(1, box.clientWidth || dom.slider.clientWidth);
  const rowsX = [];                                   // last marker x per stacking row (px)
  for (const l of log) {
    const rule = EVENT_RULES.find(r => r.re.test(l.text));
    if (!rule) continue;
    if (seen.some(e => e.cls === rule.cls && Math.abs(e.t - l.t) < 240)) continue;   // one marker per 4 min per kind
    seen.push({ t: l.t, cls: rule.cls });
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `slider-evt ${rule.cls}`;
    const frac = clamp(l.t / app.endS, 0, 1), xPx = frac * width;
    let row = rowsX.findIndex(x => xPx - x >= 10);   // markers closer than 10 px stack upwards
    if (row < 0) { row = rowsX.length; rowsX.push(-1e9); }
    rowsX[row] = xPx;
    b.style.left = `${frac * 100}%`;
    b.style.top = `${-row * 9}px`;
    b.title = `${l.clock} R${l.rule}: ${l.text}`;
    b.setAttribute('aria-label', `${rule.label} at ${l.clock}: ${l.text}`);
    b.addEventListener('click', () => { setPlaying(false); scrubTo(l.t + 1); });
    box.appendChild(b);
    if (box.children.length >= 60) break;
  }
}

// ============================================================================
// Voyage report export
// ============================================================================
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const csvCell = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
function exportCsv() {
  const s = app.state;
  const rows = [['time_utc', 'rule', 'level', 'command'], ...s.log.map(l => [l.clock, l.rule === 'T' ? 'TRG' : `R${l.rule}`, l.level, l.text])];
  download(`polaris_log_${fileTag()}.csv`, rows.map(r => r.map(csvCell).join(',')).join('\n') + '\n', 'text/csv');
}
function fileTag() {
  const sc = app.scenario;
  return `${sc?.no === 'custom' ? 'custom' : `row${sc?.no ?? 0}`}_${app.iceClass.replace(/\s+/g, '')}_${app.state.clock.replace(/:/g, '')}`;
}
function exportReport() {
  const s = app.state, sc = app.scenario, p = s.polaris;
  const md = [];
  const esc2 = v => String(v ?? '').replace(/\|/g, '\\|');
  md.push(`# POLARIS voyage report`, '');
  md.push(`Synthetic training simulator, not for navigation. Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`, '');
  md.push(`| Item | Value |`, `|---|---|`);
  md.push(`| Scenario | ${esc2(sc.no === 0 ? 'Baseline (no trigger)' : `${sc.no} · ${sc.text}`)} |`);
  md.push(`| Triggers | ${esc2(sc.triggers.map(describeTrigger).join('; ') || '—')} (T_sim ${sToHHMM(sc.tsim_s)}) |`);
  md.push(`| Ship | ${esc2(s.ship.name)} · ice class ${s.ship.iceClass} |`);
  md.push(`| Report time | ${s.clock} UTC · ${fmtLat(s.lat)} ${fmtLon(s.lon)} · ${s.legName} |`);
  md.push(`| Status | ${s.status}${s.arrived ? ` · ATA ${s.arrivalClock}` : ` · ${s.remainNm.toFixed(1)} nm to go, ETA ${s.eta}`} |`);
  md.push(`| Re-routes | ${s.detours} |`);
  md.push(`| Ice impacts | ${s.impacts.map(i => `${i.id} ${i.severity} ${i.speed} kn`).join(', ') || 'none'} |`);
  if (s.icebreaker) md.push(`| Icebreaker | ${esc2(s.icebreaker.name)} (${s.icebreaker.cls}) · ${s.icebreaker.phase} |`);
  md.push('', `## POLARIS at ${s.clock}`, '');
  md.push(`RIO **${p.rio.toFixed(1)}** — ${p.level} (${p.iceClass}, Table ${p.table}${p.conservative ? ', conservative columns' : ''}${p.escort ? ', icebreaker channel' : ''}).`, '');
  md.push(`Egg Code (${s.iceOwn.regimeName}): \`${s.iceOwn.egg.text}\``, '');
  md.push(`| Ice type | C | RIV | C·RIV |`, `|---|---:|---:|---:|`);
  for (const t of p.terms) md.push(`| ${t.label} | ${t.c.toFixed(1)} | ${t.riv} | ${t.product.toFixed(1)} |`);
  md.push('', '## Polar Code checks', '', '| Ref | Check | Status | Detail |', '|---|---|---|---|');
  for (const c of s.polarCode) md.push(`| ${c.ref} | ${esc2(c.text)} | ${c.status} | ${esc2(c.detail)} |`);
  if (s.traceTsim?.length) {
    md.push('', `## Decision trace at T_sim (${sToHHMM(sc.tsim_s)})`, '', '| # | Rule | Input | Result | Branch |', '|---|---|---|---|---|');
    for (const r of s.traceTsim) md.push(`| ${r.map(esc2).join(' | ')} |`);
  }
  md.push('', '## ANS command log', '', '| UTC | Rule | Level | Command |', '|---|---|---|---|');
  for (const l of s.log) md.push(`| ${l.clock} | ${l.rule === 'T' ? 'TRG' : `R${l.rule}`} | ${l.level} | ${esc2(l.text)} |`);
  download(`polaris_report_${fileTag()}.md`, md.join('\n') + '\n', 'text/markdown');
}

// ============================================================================
// Audible alarms (Web Audio, only while playing)
// ============================================================================
const sound = { on: false, ctx: null, known: new Set() };
function beep(freq, n) {
  const ac = sound.ctx;
  if (!ac) return;
  for (let k = 0; k < n; k++) {
    const t0 = ac.currentTime + k * 0.22;
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'square'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.08, t0 + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.15);
    o.connect(g).connect(ac.destination); o.start(t0); o.stop(t0 + 0.16);
  }
}
function soundAlarms(s) {
  const now = new Set(s.alarms.map(a => `${a.code}|${a.level}`));
  if (sound.on && app.playing) {
    for (const a of s.alarms) {
      const k = `${a.code}|${a.level}`;
      if (sound.known.has(k)) continue;
      if (a.level === 'ALARM') { beep(880, 3); break; }
      if (a.level === 'CAUTION') { beep(660, 1); break; }
    }
  }
  sound.known = now;
}
function toggleSound() {
  sound.on = !sound.on;
  if (sound.on && !sound.ctx) {
    try { sound.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch { sound.on = false; }
  }
  sound.ctx?.resume?.();
  const b = $('btn-sound');
  b.setAttribute('aria-pressed', String(sound.on));
  b.textContent = sound.on ? '🔔 Alarms' : '🔕 Alarms';
  if (sound.on) beep(660, 1);
}

// ============================================================================
// Tabs: 3D and radar (lazy modules)
// ============================================================================
function tabError(tab, e) {
  console.error(e);
  const m = tab === '3d' ? dom.msg3d : dom.msgRadar;
  m.textContent = `${tab === '3d' ? '3D view' : 'Radar'} unavailable: ${e?.message ?? e}`;
  m.hidden = false;
  if (tab === '3d') app.view3d = null; else app.radarView = null;
}

async function ensureTabView(tab) {
  if (!app.sim) return;
  try {
    if (tab === '3d' && !app.view3d) {
      const mod = await import('./view3d.mjs');
      resizeTabCanvas(dom.c3d);
      app.view3d = mod.createView3D(dom.c3d, { world: app.sim.world, ice: app.sim.ice, chart: app.chart });
      app.view3d.setCamera?.(app.cam);
      dom.msg3d.hidden = true;
    } else if (tab === 'radar' && !app.radarView) {
      const mod = await import('./radarview.mjs');
      resizeTabCanvas(dom.cradar);
      app.radarView = mod.createRadarView(dom.cradar, { world: app.sim.world, ice: app.sim.ice, chart: app.chart });
      applyRadarSettings();
      dom.msgRadar.hidden = true;
    }
  } catch (e) { tabError(tab, e); }
}

function resizeTabCanvas(c) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const r = c.getBoundingClientRect();
  c.width = Math.max(1, Math.round(r.width * dpr)); c.height = Math.max(1, Math.round(r.height * dpr));
}

function selectTab(tab) {
  app.tab = tab;
  for (const [k, b] of Object.entries(dom.tabs)) b.setAttribute('aria-selected', String(k === tab));
  for (const [k, p] of Object.entries(dom.panels)) p.hidden = k !== tab;
  if (tab === '3d') { /* bridge console shown once the 3D view exists */ } else dom.bridge.hidden = true;
  dom.toBridge.hidden = !(app.fromBridge && tab !== '3d');
  requestAnimationFrame(() => {
    if (tab === 'chart') { resizeCanvas(); app.dirtyMap = true; }
    else ensureTabView(tab).then(() => { (tab === '3d' ? app.view3d : app.radarView)?.resize?.(); updateBridge(); });
  });
}

const radarCfg = { range: 6, band: 'auto', orient: 'north', ice: 'auto', gain: 0.7, sea: 0.3, rain: 0.2 };
const RANGES = [0.75, 1.5, 3, 6, 12, 24];
function applyRadarSettingsTo(rv) {
  if (!rv) return;
  rv.setRange(radarCfg.range); rv.setBand(radarCfg.band); rv.setOrientation(radarCfg.orient);
  rv.setGain(radarCfg.gain); rv.setSea(radarCfg.sea); rv.setRain(radarCfg.rain);
  rv.setIceMode(radarCfg.ice === 'auto' ? null : radarCfg.ice === 'on');
}
function applyRadarSettings() {
  applyRadarSettingsTo(app.radarView);
  applyRadarSettingsTo(app.bridgeRadar);           // the bridge monitor shows the same radar
  $('rad-range').textContent = `${radarCfg.range} nm`;
}
function setupRadarControls() {
  $('rad-range-down').addEventListener('click', () => { radarCfg.range = RANGES[Math.max(0, RANGES.indexOf(radarCfg.range) - 1)]; applyRadarSettings(); });
  $('rad-range-up').addEventListener('click', () => { radarCfg.range = RANGES[Math.min(RANGES.length - 1, RANGES.indexOf(radarCfg.range) + 1)]; applyRadarSettings(); });
  const group = (attr, key) => document.querySelectorAll(`[data-${attr}]`).forEach(b => b.addEventListener('click', () => {
    radarCfg[key] = b.dataset[attr];
    document.querySelectorAll(`[data-${attr}]`).forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    applyRadarSettings();
  }));
  group('band', 'band'); group('orient', 'orient'); group('icemode', 'ice');
  for (const k of ['gain', 'sea', 'rain']) $(`rad-${k}`).addEventListener('input', e => { radarCfg[k] = Number(e.target.value); applyRadarSettings(); });
  document.querySelectorAll('[data-cam]').forEach(b => b.addEventListener('click', () => setCam(b.dataset.cam)));
}

// ============================================================================
// Bridge console (3D bridge camera): live ECDIS + radar monitors, click to focus
// ============================================================================
const BRIDGE_ECDIS_RANGE_NM = 3;      // half-height of the monitor chart
const BRIDGE_SHIFT = 0.34;            // lift the 3D picture so the horizon sits above the console

const bridgeActive = () => app.tab === '3d' && app.cam === 'bridge' && !!app.view3d;

function fitCanvas(c) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const r = c.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
  return false;
}

async function updateBridge() {
  const on = bridgeActive();
  dom.bridge.hidden = !on;
  app.view3d?.setViewShift?.(on ? BRIDGE_SHIFT : 0);
  dom.toBridge.hidden = !(app.fromBridge && app.tab !== '3d');
  if (!on) return;
  fitCanvas(dom.miniEcdis);
  fitCanvas(dom.miniRadar);
  if (!app.bridgeRadar) {
    try {
      const mod = await import('./radarview.mjs');
      if (!bridgeActive() || app.bridgeRadar) return;
      app.bridgeRadar = mod.createRadarView(dom.miniRadar, { world: app.sim.world, ice: app.sim.ice, chart: app.chart });
      applyRadarSettingsTo(app.bridgeRadar);
    } catch (e) { console.error(e); }
  }
  app.bridgeRadar?.resize?.();
  app.bridgeEcdisT = 0;
}

function renderBridge(now) {
  const s = app.state;
  if (app.bridgeRadar) { try { app.bridgeRadar.render(s, now); } catch (e) { console.error(e); app.bridgeRadar = null; } }
  if (now - app.bridgeEcdisT > 250) {
    app.bridgeEcdisT = now;
    if (fitCanvas(dom.miniEcdis)) app.bridgeRadar?.resize?.();
    const c = dom.miniEcdis, W = c.clientWidth, H = c.clientHeight;
    if (W > 4 && H > 4) {
      renderMapTo({
        canvas: c, W, H, dpr: Math.min(2, window.devicePixelRatio || 1), mini: true, rangeNm: BRIDGE_ECDIS_RANGE_NM,
        view: { cx: s.ship.x, cy: s.ship.y, scale: H / (2 * BRIDGE_ECDIS_RANGE_NM) }
      });
    }
  }
  if (now - app.bridgeConT > 200) {
    app.bridgeConT = now;
    const p = s.polaris, sh = s.ship;
    dom.conning.textContent =
      `${s.clock} UTC\n` +
      `HDG ${deg3(sh.hdg)}°  ${s.heading.selected === 'gnss' ? 'GNSS' : 'GYRO'}\n` +
      `COG ${deg3(sh.cog)}°  SOG ${sh.sog.toFixed(1)}\n` +
      `STW ${sh.stw.toFixed(1)} → ${sh.vOrder.toFixed(1)} kn\n` +
      `RIO ${p.rio.toFixed(1)} ${p.level}\n` +
      `ICE ${s.iceOwn.egg.ctText}/10  h ${s.iceOwn.hEq.toFixed(2)} m\n` +
      `VIS ${s.env.visNm.toFixed(1)} nm  ${s.status}`;
    dom.conning.style.color = p.level === 'NORMAL' ? '#8fe3a8' : p.level === 'ELEVATED' ? '#ffcf7a' : '#ff9a9a';
  }
}

function setCam(mode) {
  app.cam = mode;
  document.querySelectorAll('[data-cam]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.cam === mode)));
  app.view3d?.setCamera?.(mode);
  updateBridge();
}

function setupBridge() {
  dom.monEcdis.addEventListener('click', () => {
    app.fromBridge = true;
    app.follow = true; dom.follow.checked = true;
    selectTab('chart');
    requestAnimationFrame(() => {
      app.view.scale = clamp(dom.canvas.clientHeight / (2 * BRIDGE_ECDIS_RANGE_NM), 30, 400);
      centerOnShip();
      dom.canvas.focus({ preventScroll: true });
    });
  });
  dom.monRadar.addEventListener('click', () => {
    app.fromBridge = true;
    selectTab('radar');
  });
  dom.toBridge.addEventListener('click', () => {
    setCam('bridge');
    selectTab('3d');
  });
}

// ============================================================================
// Custom trigger editor
// ============================================================================
function addTriggerRow(init = null) {
  const row = document.createElement('div');
  row.className = 'trigger-row';
  const sel = document.createElement('select');
  sel.setAttribute('aria-label', 'Trigger type');
  TRIGGER_TYPES.forEach(t => sel.add(new Option(t.label, t.type)));
  if (init) sel.value = init.type;
  const fields = document.createElement('div');
  fields.style.display = 'contents';
  const rm = document.createElement('button');
  rm.type = 'button'; rm.className = 'btn btn-secondary btn-sm'; rm.textContent = 'Remove';
  rm.addEventListener('click', () => row.remove());
  const build = () => {
    const def = TRIGGER_TYPES.find(t => t.type === sel.value);
    fields.innerHTML = '';
    for (const f of def.fields) {
      const lab = document.createElement('label');
      lab.textContent = f.label;
      let inp;
      if (f.options) { inp = document.createElement('select'); f.options.forEach(o => inp.add(new Option(o, o))); }
      else { inp = document.createElement('input'); inp.type = 'number'; inp.min = f.min; inp.max = f.max; inp.step = f.step; }
      inp.value = init && init.type === def.type && init[f.key] !== undefined ? init[f.key] : f.default;
      inp.dataset.key = f.key;
      lab.appendChild(inp);
      fields.appendChild(lab);
    }
  };
  sel.addEventListener('change', () => { init = null; build(); });
  build();
  row.append(sel, fields, rm);
  dom.trigList.appendChild(row);
}

function buildCustomScenario() {
  const triggers = [...dom.trigList.querySelectorAll('.trigger-row')].map(r => {
    const type = r.querySelector('select').value;
    const tr = { type };
    r.querySelectorAll('[data-key]').forEach(inp => { tr[inp.dataset.key] = inp.tagName === 'SELECT' ? inp.value : Number(inp.value); });
    return tr;
  });
  const tsim = clamp(hhmmToS(dom.customTsim.value || '07:30'), 0, END_S - 60);
  return { no: 'custom', tsim_s: tsim, tsim: dom.customTsim.value.replace(':', ''), triggers, text: 'Custom scenario', ship: null };
}

// ============================================================================
// Controls
// ============================================================================
function setupControls() {
  dom.play.addEventListener('click', () => { sound.ctx?.resume?.(); setPlaying(!app.playing); });
  $('btn-sound').addEventListener('click', toggleSound);
  $('btn-export-md').addEventListener('click', exportReport);
  $('btn-export-csv').addEventListener('click', exportCsv);
  dom.speedBtns.forEach(b => b.addEventListener('click', () => setSpeed(Number(b.dataset.speed))));
  dom.reset.addEventListener('click', () => { setPlaying(false); scrubTo(0); });
  dom.gotoTsim.addEventListener('click', () => {
    setPlaying(false);
    scrubTo((app.scenario?.tsim_s ?? 0) + 1);
    $('trace-details').open = true;
  });
  dom.slider.addEventListener('input', () => { dom.sliderClock.textContent = fmtClock(Number(dom.slider.value)); });
  dom.slider.addEventListener('change', () => { setPlaying(false); scrubTo(Number(dom.slider.value)); });
  dom.scenario.addEventListener('change', () => {
    if (dom.scenario.value === 'custom') { openEditor(true); return; }
    const sc = app.scenarios.find(s => String(s.no) === dom.scenario.value);
    if (sc) loadScenario(sc);
  });
  dom.editBtn.addEventListener('click', () => openEditor(dom.editor.hidden));
  dom.addTrig.addEventListener('click', () => addTriggerRow());
  dom.applyCustom.addEventListener('click', () => {
    try {
      clearError();
      const sc = buildCustomScenario();
      let opt = [...dom.scenario.options].find(o => o.value === 'custom');
      opt.textContent = `Custom · ${sc.tsim} · ${sc.triggers.map(t => t.type).join(' + ') || 'no trigger'}`;
      dom.scenario.value = 'custom';
      loadScenario(sc, { keepClass: true });
    } catch (e) { showError(`Custom scenario: ${e.message}`); }
  });
  dom.classSel.addEventListener('change', () => {
    app.classOverride = true;
    app.iceClass = dom.classSel.value;
    const t = app.state?.t ?? 0;
    buildSim(); prerunEnd();
    if (t > 0) scrubTo(t); else renderPanel(true);
  });
  dom.zoomIn.addEventListener('click', () => zoomAt(dom.canvas.clientWidth / 2, dom.canvas.clientHeight / 2, 1.4));
  dom.zoomOut.addEventListener('click', () => zoomAt(dom.canvas.clientWidth / 2, dom.canvas.clientHeight / 2, 1 / 1.4));
  dom.fit.addEventListener('click', () => { app.follow = false; dom.follow.checked = false; fitView(); });
  dom.follow.addEventListener('change', () => { app.follow = dom.follow.checked; if (app.follow) { if (app.view.scale < 40) app.view.scale = 60; centerOnShip(); } });
  dom.iceMode.addEventListener('change', () => { app.mode = dom.iceMode.value; app.dirtyMap = true; });
  document.querySelectorAll('[data-layer]').forEach(cb => cb.addEventListener('change', () => { app.layers[cb.dataset.layer] = cb.checked; app.dirtyMap = true; }));
  for (const [k, b] of Object.entries(dom.tabs)) b.addEventListener('click', () => selectTab(k));
  const onResize = () => {
    if (app.tab === 'chart') resizeCanvas();
    else { resizeTabCanvas(app.tab === '3d' ? dom.c3d : dom.cradar); (app.tab === '3d' ? app.view3d : app.radarView)?.resize?.(); }
    if (bridgeActive()) { fitCanvas(dom.miniEcdis); fitCanvas(dom.miniRadar); app.bridgeRadar?.resize?.(); app.bridgeEcdisT = 0; }
  };
  window.addEventListener('resize', onResize);
  if ('ResizeObserver' in window) {
    const ro = new ResizeObserver(() => onResize());
    Object.values(dom.panels).forEach(p => ro.observe(p));
  }
  document.addEventListener('keydown', e => {
    if (e.target.closest('input, select, textarea, button')) return;
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!app.playing); }
  });
}

function openEditor(open) {
  dom.editor.hidden = !open;
  dom.editBtn.setAttribute('aria-expanded', String(open));
  if (open && !dom.trigList.children.length) {
    const sc = app.scenario;
    if (sc?.triggers?.length) { sc.triggers.forEach(t => addTriggerRow(t)); dom.customTsim.value = sToHHMM(sc.tsim_s); }
    else addTriggerRow();
  }
}

// ============================================================================
// Init
// ============================================================================
async function init() {
  try {
    const [chartRes, scRes] = await Promise.all([fetch('./chart.json'), fetch('./scenarios.json')]);
    if (!chartRes.ok || !scRes.ok) throw new Error('could not load chart.json / scenarios.json');
    app.chart = await chartRes.json();
    const rows = loadScenarios(await scRes.text());
    app.scenarios = [{ no: 0, tsim_s: 0, tsim: '0600', triggers: [], text: 'Baseline (no trigger)', ship: null }, ...rows];
    dom.scenario.innerHTML = '';
    for (const sc of app.scenarios) dom.scenario.add(new Option(scenarioLabel(sc), String(sc.no)));
    dom.scenario.add(new Option('Custom…', 'custom'));
    ICE_CLASSES.forEach(c => dom.classSel.add(new Option(c, c)));
    setupControls();
    setupMapInteractions();
    setupRadarControls();
    setupBridge();
    setSpeed(60);
    resizeCanvas();
    const params = new URLSearchParams(location.search);
    const want = params.get('sc');
    const sc = app.scenarios.find(s => String(s.no) === want) ?? app.scenarios[0];
    dom.scenario.value = String(sc.no);
    loadScenario(sc);
    if (params.get('t')) scrubTo(Number(params.get('t')));
    if (params.get('cam')) setCam(params.get('cam'));
    if (params.get('tab')) selectTab(params.get('tab'));
    if (params.get('mode')) { app.mode = params.get('mode'); dom.iceMode.value = app.mode; }
    requestAnimationFrame(frame);
  } catch (e) {
    console.error(e);
    showError(`Failed to start: ${e.message}`);
  }
}

init();
