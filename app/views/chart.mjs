// chart.mjs — the ice chart. Drawn like a sheet: neatline graduated in minutes that stays in view, names of sea
// features in italics and of land upright, Egg Codes on leader lines clear of the route, the route in chart magenta.

import { FORM_CODES, ICE_TYPES, NT, rioLevel } from "../../sim/tables.mjs";
import { fmtLat, fmtLon } from "../../sim/index.mjs";
import { pointAlong } from "../../sim/route.mjs";
import { $, clamp, css, fitCanvas, num, setHTML } from "../dom.mjs";
import { eggRows } from "../egg.mjs";
import { colourKey, createRaster, LIGHT } from "./chart-raster.mjs";

const MARGIN = 26, BAND = 5, SMALL_BERG = new Set(["growler", "bergy_bit"]);
const LEVEL = { NORMAL: "--bar-ok", ELEVATED: "--bar-warn", SPECIAL: "--bar-bad" };
const RAD = Math.PI / 180;

export function createChart(model) {
  const canvas = $("chart-canvas"), readout = $("readout");
  const view = { cx: 16, cy: 13, scale: 0 };              // centre (nm) and px per nm
  const layers = Object.fromEntries([...document.querySelectorAll("[data-layer]")].map(cb => [cb.dataset.layer, cb.checked]));
  let mode = "chart", follow = false, mouse = null, dirty = true, raster = null, rasterFor = null, eggSpots = new Map();
  const light = () => document.documentElement.dataset.light;

  // ---------------------------------------------------------------------------------------------------------
  // View
  // ---------------------------------------------------------------------------------------------------------
  const touch = () => { dirty = true; };
  function fit() {
    const { world: w } = model.sim, W = canvas.clientWidth, H = canvas.clientHeight;
    Object.assign(view, { cx: w.width / 2, cy: w.height / 2, scale: Math.max(4, Math.min((W - 2 * MARGIN) / w.width, (H - 2 * MARGIN) / w.height)) });
    setFollow(false); touch();
  }
  function zoomAt(sx, sy, f) {
    const W = canvas.clientWidth, H = canvas.clientHeight, dx = (sx - W / 2), dy = (H / 2 - sy), old = view.scale;
    view.scale = clamp(old * f, 8, 1500);
    if (!follow) { view.cx += dx / old - dx / view.scale; view.cy += dy / old - dy / view.scale; }
    touch();
  }
  function setFollow(on, minScale = 60) {
    follow = on;
    $("follow").setAttribute("aria-pressed", String(on));
    if (on) { view.scale = Math.max(view.scale, minScale); centre(); }
  }
  function centre() { view.cx = model.state.ship.x; view.cy = model.state.ship.y; touch(); }

  const pts = new Map();
  let pinch = 0;
  canvas.addEventListener("pointerdown", e => { canvas.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.offsetX, e.offsetY]); pinch = 0; });
  canvas.addEventListener("pointermove", e => {
    mouse = [e.offsetX, e.offsetY];
    const p = pts.get(e.pointerId);
    if (p) {
      if (pts.size === 1) {
        view.cx -= (e.offsetX - p[0]) / view.scale; view.cy += (e.offsetY - p[1]) / view.scale;
        if (follow && Math.hypot(e.offsetX - p[0], e.offsetY - p[1]) > 1) setFollow(false);
      }
      pts.set(e.pointerId, [e.offsetX, e.offsetY]);
      if (pts.size === 2) {
        const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinch);
        pinch = d;
      }
      touch();
    }
    describe();
  });
  const up = e => { pts.delete(e.pointerId); pinch = 0; if (e.pointerType === "touch") { mouse = null; } };
  canvas.addEventListener("pointerup", up); canvas.addEventListener("pointercancel", up);
  canvas.addEventListener("pointerleave", () => { mouse = null; describe(); });
  canvas.addEventListener("wheel", e => { e.preventDefault(); zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
  canvas.addEventListener("keydown", e => {
    const step = 60 / view.scale, mid = [canvas.clientWidth / 2, canvas.clientHeight / 2];
    const act = {
      "+": () => zoomAt(...mid, 1.25), "=": () => zoomAt(...mid, 1.25), "-": () => zoomAt(...mid, 0.8), 0: fit,
      ArrowLeft: () => { view.cx -= step; }, ArrowRight: () => { view.cx += step; }, ArrowUp: () => { view.cy += step; }, ArrowDown: () => { view.cy -= step; }
    }[e.key];
    if (!act) return;
    e.preventDefault(); if (e.key.startsWith("Arrow")) setFollow(false);
    act(); touch();
  });
  const mid = f => zoomAt(canvas.clientWidth / 2, canvas.clientHeight / 2, f);
  $("zoom-in").addEventListener("click", () => mid(1.4)); $("zoom-out").addEventListener("click", () => mid(1 / 1.4));
  $("zoom-fit").addEventListener("click", fit); $("follow").addEventListener("click", () => setFollow(!follow));
  $("layers").addEventListener("change", e => { layers[e.target.dataset.layer] = e.target.checked; touch(); });
  document.addEventListener("pointerdown", e => { const m = document.querySelector(".menu[open]"); if (m && !m.contains(e.target)) m.open = false; });

  function setMode(m) {
    mode = [...$("ice-mode").options].some(o => o.value === m) ? m : "chart";
    $("ice-mode").value = mode;
    refreshKey(); touch();
  }
  function refreshKey() {
    const items = colourKey(mode, light());
    $("key").hidden = !items.length; $("key").classList.toggle("long", items.length > 6);
    setHTML($("key"), items.map(([c, l]) => `<li><i style="background:${c}"></i>${l}</li>`).join(""));
  }

  // ---------------------------------------------------------------------------------------------------------
  // Read-out under the pointer
  // ---------------------------------------------------------------------------------------------------------
  function describe() {
    const { world: w, ice } = model.sim, s = model.state;
    const x = mouse && view.cx + (mouse[0] - canvas.clientWidth / 2) / view.scale, y = mouse && view.cy - (mouse[1] - canvas.clientHeight / 2) / view.scale;
    const i = mouse && !pts.size ? w.index(x, y) : -1;
    readout.hidden = i < 0;
    if (i < 0) return;
    const pos = `${fmtLat(w.lat(y))}  ${fmtLon(w.lon(x, y))}`;
    if (w.land[i]) { readout.textContent = `${pos}\n${w.land[i] === 2 ? "Glacier" : "Land"}, ${Math.round(w.elev[i])} m`; return; }
    const types = ICE_TYPES.map((t, k) => [ice.conc[i * NT + k], t.label.toLowerCase()]).filter(([c]) => c >= 0.5).sort((a, b) => b[0] - a[0]).slice(0, 3).map(([c, l]) => `${c.toFixed(0)} ${l}`);
    const rio = s.rioGrid[i], reg = s.regimes.find(r => r.idx === ice.regime[i]);
    readout.textContent = `${pos}   ${w.depth[i].toFixed(0)} m deep\n` +
      (ice.ct[i] < 0.5 ? "Open water" : `${reg?.name ?? "Ice"}: ${ice.ct[i].toFixed(0)} tenths${types.length ? ` (${types.join(", ")})` : ""}\n${FORM_CODES[ice.floe[i]].label}, ridges ${ice.ridged[i].toFixed(0)}/10${ice.pressure[i] ? `, ${["", "slight", "moderate", "severe"][ice.pressure[i]]} pressure` : ""}`) +
      `\nRIO ${num(rio)} for ${s.ship.iceClass}`;
  }

  // ---------------------------------------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------------------------------------
  /** Draws the chart into any canvas; `mini` is the monitor on the bridge. */
  function paint(cv, v, { w: W, h: H, dpr }, mini) {
    const s = model.state, { world } = model.sim, name = light(), P = LIGHT[name], g = cv.getContext("2d");
    if (rasterFor !== model.sim) { raster = createRaster(model.sim); rasterFor = model.sim; eggSpots = new Map(); }
    const X = x => W / 2 + (x - v.cx) * v.scale, Y = y => H / 2 - (y - v.cy) * v.scale;
    const D = { g, s, P, X, Y, W, H, v, mini, font: css("--font"), names: [], color: Object.fromEntries(Object.entries(LEVEL).map(([k, n]) => [k, css(n)])) };
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = P.desk; g.fillRect(0, 0, W, H);

    // The sheet: chart area ∩ window inside the margin.
    const m = mini ? 0 : MARGIN;
    const R = { x0: Math.max(m, X(0)), x1: Math.min(W - m, X(world.width)), y0: Math.max(m, Y(world.height)), y1: Math.min(H - m, Y(0)) };
    D.R = R;
    if (R.x1 - R.x0 < 4 || R.y1 - R.y0 < 4) return;
    g.save();
    g.beginPath(); g.rect(R.x0, R.y0, R.x1 - R.x0, R.y1 - R.y0); g.clip();
    const at = [X(0), Y(world.height), world.width * v.scale, world.height * v.scale];
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
    g.drawImage(raster.sea(name), ...at);
    g.drawImage(raster.iceLayer(s, mode, name, model.playing), ...at);
    if (layers.pressure) g.drawImage(raster.hatch(s, name), ...at);
    if (layers.regimes) segments(D, raster.regimeEdges(s), P.ink, 1, 0.75);
    if (layers.depth) for (const c of raster.contours) if (c.safety || v.scale > 24) segments(D, c.segs, P.water, c.safety ? 1.8 : 0.7, c.safety ? 1 : 0.5);
    g.drawImage(raster.land(name), ...at);
    segments(D, raster.coast, P.ink, 1.1, 0.9);
    if (!mini) graticule(D);
    if (layers.drift && !mini) driftArrows(D);
    if (!mini) placeNames(D);
    if (s.intrusionPoly) { path(D, s.intrusionPoly.map(([x, y]) => ({ x, y })), true); stroke(D, P.ink, 1.4, [7, 4]); }
    if (layers.route) route(D);
    if (layers.bergs) bergs(D);
    if (layers.arpa) tracks(D);
    icebreaker(D);
    ownShip(D);
    if (layers.eggs && !mini) eggs(D);
    g.restore();
    if (mini) { miniText(D); return; }
    neatline(D);
    corner(D);
  }

  const stroke = ({ g }, color, w, dash = []) => { g.strokeStyle = color; g.lineWidth = w; g.setLineDash(dash); g.stroke(); g.setLineDash([]); };
  function path({ g, X, Y }, points, close = false) {
    g.beginPath();
    points.forEach((p, k) => { if (k) g.lineTo(X(p.x), Y(p.y)); else g.moveTo(X(p.x), Y(p.y)); });
    if (close) g.closePath();
    g.lineJoin = "round"; g.lineCap = "round";
  }
  function segments(D, segs, color, w, alpha) {
    const { g, X, Y, R } = D;
    g.globalAlpha = alpha; g.beginPath();
    for (const [ax, ay, bx, by] of segs) {
      const x = X(ax), y = Y(ay);
      if (x < R.x0 - 60 || x > R.x1 + 60 || y < R.y0 - 60 || y > R.y1 + 60) continue;
      g.moveTo(x, y); g.lineTo(X(bx), Y(by));
    }
    g.lineCap = "round"; stroke(D, color, w); g.globalAlpha = 1;
  }
  function label(D, text, x, y, { size = 11, bold = false, italic = false, serif = false, align = "left", color = D.P.ink } = {}) {
    const { g, P } = D;
    g.font = `${italic ? "italic " : ""}${bold ? "700 " : ""}${size}px ${serif ? 'Georgia, "Times New Roman", serif' : D.font}`;
    g.textAlign = align; g.textBaseline = "middle"; g.lineJoin = "round";
    g.strokeStyle = P.paper; g.lineWidth = 3.2; g.globalAlpha = 0.86; g.strokeText(text, x, y); g.globalAlpha = 1;
    g.fillStyle = color; g.fillText(text, x, y);
  }

  const niceMinutes = (px, options) => options.find(m => m * px >= 58) ?? options.at(-1);

  function graticule(D) {
    const { world: w } = model.sim, { g, X, Y, R, P, v } = D;
    const { latStep, lonStep } = steps(D);
    g.globalAlpha = 0.24;
    g.beginPath();
    for (let m = 0; m <= w.height; m += latStep) { g.moveTo(R.x0, Y(m)); g.lineTo(R.x1, Y(m)); }
    for (let k = Math.ceil(w.lon(0, 0) * 60 / lonStep) * lonStep; k / 60 <= w.lon(w.width, w.height); k += lonStep) {
      g.moveTo(X(w.xOfLon(k / 60, 0)), Y(0)); g.lineTo(X(w.xOfLon(k / 60, w.height)), Y(w.height));
    }
    stroke(D, P.ink, 0.8); g.globalAlpha = 1;
    const y80 = w.yOfLat(80);
    if (y80 > 0 && y80 < w.height) {
      g.beginPath(); g.moveTo(R.x0, Y(y80)); g.lineTo(R.x1, Y(y80)); stroke(D, P.ink, 1.3, [10, 5]);
      if (v.scale > 17) label(D, "80° N: GNSS compass from here on", R.x1 - 10, Y(y80) + 11, { italic: true, serif: true, size: 12, align: "right" });
    }
  }
  function steps({ v }) {
    const nmPerLon = Math.cos(80 * RAD);
    return { latStep: niceMinutes(v.scale, [0.1, 0.2, 0.5, 1, 2, 5, 10]), lonStep: niceMinutes(v.scale * nmPerLon, [0.5, 1, 2, 5, 10, 30, 60]) };
  }

  /** Graduated border: alternating minutes of latitude and longitude, labels outside; it follows the window. */
  function neatline(D) {
    const { world: w } = model.sim, { g, X, Y, R, P } = D, { latStep, lonStep } = steps(D);
    const minute = v => (v % 1 ? v.toFixed(1) : String(Math.round(v)).padStart(2, "0"));
    g.fillStyle = P.paper; g.strokeStyle = P.ink; g.lineWidth = 1;
    const x0 = R.x0 - BAND, x1 = R.x1 + BAND, y0 = R.y0 - BAND, y1 = R.y1 + BAND;
    for (const r of [[x0, y0, x1 - x0, BAND], [x0, R.y1, x1 - x0, BAND], [x0, y0, BAND, y1 - y0], [R.x1, y0, BAND, y1 - y0]]) g.fillRect(...r);
    g.fillStyle = P.ink; g.font = `10.5px ${D.font}`; g.textBaseline = "middle"; g.textAlign = "center";
    const grad = (a, b, pos, axis) => {
      const lo = Math.min(pos(a), pos(b)), hi = Math.max(pos(a), pos(b)), [min, max] = axis === "y" ? [R.y0, R.y1] : [R.x0, R.x1];
      return [Math.max(min, lo), Math.min(max, hi)];
    };
    const lat0 = w.origin.lat * 60;
    for (let m = 0, k = 0; m < w.height; m += latStep / 5, k++) {
      if (k % 2 === 0) { const [a, b] = grad(m, Math.min(w.height, m + latStep / 5), Y, "y"); if (b > a) { g.fillRect(x0, a, BAND, b - a); g.fillRect(R.x1, a, BAND, b - a); } }
      if (k % 5 === 0 && Y(m) > R.y0 + 14 && Y(m) < R.y1 - 14) {
        const v = lat0 + m;
        for (const x of [x0 - 8, x1 + 8]) { g.save(); g.translate(x, Y(m)); g.rotate(-Math.PI / 2); g.fillText(`${Math.floor(v / 60 + 1e-6)}°${minute((v + 1e-6) % 60)}′`, 0, 0); g.restore(); }
      }
    }
    for (const [lat, by, ty] of [[w.height, y0, y0 - 9], [0, R.y1, y1 + 10]]) {
      const pos = lon => X(w.xOfLon(lon / 60, lat));
      for (let v = Math.ceil(w.lon(0, lat) * 60 / lonStep) * lonStep - lonStep, k = 0; v / 60 < w.lon(w.width, lat); v += lonStep / 5, k++) {
        if (k % 2 === 0) { const [a, b] = grad(v, v + lonStep / 5, pos, "x"); if (b > a) g.fillRect(a, by, b - a, BAND); }
        if (k % 5 === 0 && pos(v) > R.x0 + 22 && pos(v) < R.x1 - 22) g.fillText(`${Math.floor(v / 60 + 1e-6)}°${minute((v + 1e-6) % 60)}′E`, pos(v), ty);
      }
    }
    g.strokeRect(R.x0 - 0.5, R.y0 - 0.5, R.x1 - R.x0 + 1, R.y1 - R.y0 + 1);
    g.strokeRect(x0 - 0.5, y0 - 0.5, x1 - x0 + 1, y1 - y0 + 1);
  }

  /** Wind, scale bar and the disclaimer: on the desk beside the sheet when there is room, else in its corner. */
  function corner(D) {
    const { g, s, R, P, v } = D, e = s.env;
    if (R.x1 - R.x0 < 320) return;
    const nm = [10, 5, 2, 1, 0.5, 0.2, 0.1].find(n => n * v.scale <= 90) ?? 0.05, len = nm * v.scale;
    const w = 114, h = 96, desk = cornerOnDesk(D), x = desk ? R.x1 + MARGIN : R.x1 - w - 8, y = desk ? R.y1 - h + BAND : R.y1 - h - 8;
    if (!desk) {
      g.globalAlpha = 0.93; g.fillStyle = P.paper; g.fillRect(x, y, w, h); g.globalAlpha = 1;
      g.strokeStyle = P.soft; g.lineWidth = 1; g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    }
    const cx = x + 26, cy = y + 29, a = (e.windDir + 180) * RAD, dx = Math.sin(a), dy = -Math.cos(a);
    g.beginPath(); g.moveTo(cx - dx * 17, cy - dy * 17); g.lineTo(cx + dx * 10, cy + dy * 10); stroke(D, P.ink, 2);
    g.beginPath(); g.moveTo(cx + dx * 18, cy + dy * 18); g.lineTo(cx + dx * 6 - dy * 6, cy + dy * 6 + dx * 6); g.lineTo(cx + dx * 6 + dy * 6, cy + dy * 6 - dx * 6); g.closePath(); g.fillStyle = P.ink; g.fill();
    g.textAlign = "left"; g.textBaseline = "middle"; g.font = `11px ${D.font}`;
    g.fillText("Wind", x + 52, cy - 8); g.font = `700 12px ${D.font}`; g.fillText(`${e.windKn.toFixed(0)} kn`, x + 52, cy + 8);
    g.font = `11px ${D.font}`; g.fillText(`${nm} nm`, x + 12, y + 62);
    g.fillRect(x + 12, y + 71, len, 2); for (const t of [0, 0.5, 1]) g.fillRect(x + 12 + len * t - 0.5, y + 67, 1, 6);
    g.font = `9.5px ${D.font}`; g.globalAlpha = 0.8; g.fillText("Not for navigation", x + 12, y + 85); g.globalAlpha = 1;
  }

  const cornerOnDesk = ({ R, W }) => W - R.x1 - MARGIN >= 110;

  function placeNames(D) {
    const { chart, sim } = model, { v, X, Y } = D;
    if (v.scale < 14) return;
    for (const isl of chart.islands) {
      const y = Math.min(isl.cy, sim.world.height - 1.1);
      const big = isl.r > 2;
      let sy = Y(big ? y : y + isl.r + 0.35);
      if (!cornerOnDesk(D) && X(isl.cx) > D.R.x1 - 170 && sy > D.R.y1 - 120 && sy < D.R.y1 + 8) sy = D.R.y1 - 124;      // clear of the wind and scale box
      if (big || v.scale > 26) label(D, isl.name, X(isl.cx), sy, { serif: true, size: big ? 16 : 12, align: "center" });
    }
    for (const b of chart.banks) if (v.scale > 26) label(D, `${b.name}, ${b.depth} m`, X(b.cx), Y(b.cy), { serif: true, italic: true, size: 12, align: "center", color: D.P.water });
  }

  function driftArrows(D) {
    const { world: w, ice } = model.sim, { X, Y, g, P } = D, step = Math.max(2, Math.round(1.6 / w.cell));
    g.beginPath();
    for (let iy = step >> 1; iy < w.ny; iy += step) for (let ix = step >> 1; ix < w.nx; ix += step) {
      const i = iy * w.nx + ix;
      if (ice.solid[i] || ice.ct[i] < 0.5) continue;
      const x = X((ix + 0.5) * w.cell), y = Y((iy + 0.5) * w.cell), dx = ice.u[i] * 2.5 * D.v.scale, dy = -ice.v[i] * 2.5 * D.v.scale, a = Math.atan2(dy, dx);
      g.moveTo(x, y); g.lineTo(x + dx, y + dy);
      for (const q of [-0.5, 0.5]) { g.moveTo(x + dx, y + dy); g.lineTo(x + dx - 5 * Math.cos(a + q), y + dy - 5 * Math.sin(a + q)); }
    }
    stroke(D, P.ink, 1.1);
  }

  function route(D) {
    const { g, s, X, Y, P, R, color, mini } = D, { world: w } = model.sim;
    path(D, s.route); stroke(D, P.ink, 1.1, [2, 5]);
    const rest = s.arrived ? [] : [pointAlong(s.activePath, s.pathAlong), ...s.activePath.slice(pointAlong(s.activePath, s.pathAlong).seg + 1)];
    if (rest.length > 1) { path(D, rest); stroke(D, P.paper, 6); }
    // Look-ahead: the next half hour, coloured by the risk of the ice along it.
    const la = s.arrived ? [] : s.lookahead.path;
    for (let k = 0; k < la.length - 1; k++) {
      const i = w.index(la[k].x, la[k].y);
      path(D, [la[k], la[k + 1]]); stroke(D, color[s.escort ? s.lookahead.minLevel : i < 0 ? "NORMAL" : rioLevel(s.rioGrid[i], s.ship.iceClass)], 8);
    }
    if (rest.length > 1) { path(D, rest); stroke(D, P.mag, 2.6); }
    s.route.forEach((wp, k) => {
      const x = X(wp.x), y = Y(wp.y);
      g.beginPath(); g.arc(x, y, 4.5, 0, 7); g.fillStyle = P.paper; g.fill(); stroke(D, P.mag, 2);
      if (mini) return;
      // The name goes to the side of the track away from the turn, and stays inside the sheet.
      const a = s.route[Math.max(0, k - 1)], b = s.route[Math.min(s.route.length - 1, k + 1)], l = Math.hypot(b.x - a.x, b.y - a.y);
      const out = x - 58 < R.x0 ? -1 : 1, nx = -(b.y - a.y) / l * out, ny = -(b.x - a.x) / l * out, right = x + 70 > R.x1 || nx < -0.3;
      const lx = x + nx * 13, ly = Math.max(R.y0 + 12, y + ny * 13);
      label(D, wp.name, lx, ly, { bold: true, align: right ? "right" : "left" });
      for (const q of [8, 26]) D.names.push([lx + (right ? -q : q), ly, 5]);
    });
    const ob = s.lookahead.obstruction;
    if (ob && !s.arrived) {
      const x = X(ob.x), y = Y(ob.y);
      g.beginPath(); for (const q of [1, -1]) { g.moveTo(x - 7, y - 7 * q); g.lineTo(x + 7, y + 7 * q); }
      g.lineCap = "round"; stroke(D, P.paper, 7); stroke(D, color.SPECIAL, 3.4);
      if (!mini) { label(D, `Blocked ${ob.distNm.toFixed(1)} nm ahead`, x + 13, y + 1, { bold: true, color: color.SPECIAL }); for (const q of [20, 60, 100, 135]) D.names.push([x + q, y, 5]); }
    }
  }

  function bergs(D) {
    const { g, s, X, Y, P, v, R, mini } = D;
    for (const b of s.bergs) {
      if (!b.known && !layers.truth) continue;
      const x = X(b.x), y = Y(b.y);
      if (x < R.x0 - 90 || x > R.x1 + 90 || y < R.y0 - 90 || y > R.y1 + 90) continue;
      const small = SMALL_BERG.has(b.size), r = small ? (b.size === "growler" ? 3.4 : 4.4) : Math.max(6.5, b.len / 1852 * v.scale / 2);
      if (b.known && !b.hit) { g.globalAlpha = 0.55; g.beginPath(); g.arc(x, y, (b.standoffNm + b.len / 3704) * v.scale, 0, 7); stroke(D, P.berg, 1); g.globalAlpha = 1; }
      g.beginPath();
      if (b.size === "growler") g.arc(x, y, r, 0, 7); else { g.moveTo(x, y - r * 1.15); g.lineTo(x + r, y + r * 0.75); g.lineTo(x - r, y + r * 0.75); g.closePath(); }
      g.lineJoin = "round"; stroke(D, P.paper, 4);
      g.fillStyle = b.known ? P.paper : "transparent"; g.fill(); stroke(D, P.berg, b.hit ? 1 : 1.9, b.known ? [] : [2, 2]);
      if (!mini && (v.scale > 44 || (!small && v.scale > 20))) label(D, b.grounded ? `${b.id} aground` : b.id, x + r + 4, y - 1, { size: 10.5, color: P.berg });
    }
  }

  function tracks(D) {
    const { g, s, X, Y, P, v } = D;
    if (v.scale < 22) return;
    for (const t of s.radar.targets) {
      if (!t.tracked || !t.pos) continue;
      const x = X(t.pos.x), y = Y(t.pos.y);
      g.beginPath(); g.arc(x, y, 9, 0, 7); g.moveTo(x, y); g.lineTo(X(t.pos.x + t.vel.x * 0.1), Y(t.pos.y + t.vel.y * 0.1)); stroke(D, P.ink, 1.2);
    }
  }

  function hull({ g, X, Y, v, P }, o, lenNm, beamNm, minL, fill) {
    const L = Math.max(minL, lenNm * v.scale), B = Math.max(minL * 0.36, beamNm * v.scale);
    g.save(); g.translate(X(o.x), Y(o.y)); g.rotate(o.hdg * RAD);
    g.beginPath(); g.moveTo(0, -L / 2); g.quadraticCurveTo(B / 2, -L * 0.32, B / 2, -L * 0.12); g.lineTo(B / 2, L / 2); g.lineTo(-B / 2, L / 2); g.lineTo(-B / 2, -L * 0.12); g.quadraticCurveTo(-B / 2, -L * 0.32, 0, -L / 2);
    g.lineJoin = "round"; g.strokeStyle = P.paper; g.lineWidth = 4; g.stroke(); g.fillStyle = fill; g.fill();
    g.restore();
  }

  function icebreaker(D) {
    const { g, s, X, Y, P, v, mini } = D, ib = s.icebreaker, ch = s.channel;
    const w = Math.max(2.4, 26 / 1852 * v.scale);
    for (let k = 1; k < ch.length; k++) {
      const a = ch[k - 1], b = ch[k];
      if (Math.hypot(a.x - b.x, a.y - b.y) > 0.08) continue;
      g.globalAlpha = 1 - b.f; path(D, [a, b]); stroke(D, P.water, w + 1.5); stroke(D, P.paper, w * 0.6);
    }
    g.globalAlpha = 1;
    if (!ib) return;
    if (ib.path?.length > 1 && ib.phase !== "RELEASED") { path(D, ib.path); stroke(D, P.ink, 1.3, [6, 4]); }
    hull(D, ib, 110 / 1852, 26 / 1852, 17, "#d95b12");
    const doing = { DISPATCHED: "getting under way", TRANSIT: "on her way", ESCORT: "breaking the channel", RELEASED: "released" }[ib.phase];
    if (mini) return;
    const name = ib.name.replace(/^IB | \(fictional\)/g, ""), room = D.R.x1 - X(ib.x) > 230;
    label(D, room ? `${name}, ${doing}` : name, X(ib.x) + 13, Y(ib.y) + 14, { size: 10.5, bold: true });
    for (const q of [25, 60, 100]) D.names.push([X(ib.x) + q, Y(ib.y) + 14, 3]);
  }

  function ownShip(D) {
    const { g, s, X, Y, P } = D, sh = s.ship, n = s.track.length, stride = Math.max(1, Math.floor(n / 1200));
    path(D, [...s.track.filter((_, k) => k % stride === 0), sh]); stroke(D, P.paper, 4); stroke(D, P.ink, 1.8);
    if (sh.sog > 0.2) { g.beginPath(); g.moveTo(X(sh.x), Y(sh.y)); g.lineTo(X(sh.x + Math.sin(sh.cog * RAD) * sh.sog * 0.1), Y(sh.y + Math.cos(sh.cog * RAD) * sh.sog * 0.1)); stroke(D, P.ink, 1.6, [4, 3]); }
    hull(D, sh, sh.loaNm, sh.beamNm, 21, P.ship);
  }

  // ---- Egg Codes on leader lines ----------------------------------------------------------------------------
  const EW = 25, EH = 34;
  /** Anchor each regime at the middle of its visible part, then put its egg where it hides least. */
  function eggs(D) {
    const { g, s, X, Y, P, R, v, color } = D, { world: w, ice } = model.sim;
    const seen = new Map(), nx = 30, ny = 22;
    const world = (x, y) => [v.cx + (x - D.W / 2) / v.scale, v.cy - (y - D.H / 2) / v.scale];
    for (let j = 0; j < ny; j++) for (let k = 0; k < nx; k++) {
      const x = R.x0 + (k + 0.5) / nx * (R.x1 - R.x0), y = R.y0 + (j + 0.5) / ny * (R.y1 - R.y0), i = w.index(...world(x, y));
      if (i < 0 || w.land[i]) continue;
      if (!seen.has(ice.regime[i])) seen.set(ice.regime[i], []);
      seen.get(ice.regime[i]).push([x, y]);
    }
    const avoid = [...D.names];
    const line = (pts, step = 14) => { for (let k = 1; k < pts.length; k++) { const ax = X(pts[k - 1].x), ay = Y(pts[k - 1].y), bx = X(pts[k].x), by = Y(pts[k].y), n = Math.ceil(Math.hypot(bx - ax, by - ay) / step); if (n < 400) for (let q = 0; q <= n; q++) avoid.push([ax + (bx - ax) * q / n, ay + (by - ay) * q / n, 3]); } };
    if (layers.route) { line(s.activePath); line(s.route); }
    line([s.track[0], ...s.track.filter((_, k) => k % 20 === 0), s.ship]);
    if (s.icebreaker) avoid.push([X(s.icebreaker.x), Y(s.icebreaker.y), 6]);
    if (layers.bergs) for (const b of s.bergs) if (b.known) avoid.push([X(b.x), Y(b.y), 1.2]);
    const boxes = [...(cornerOnDesk(D) ? [] : [[R.x1 - 130, R.y1 - 110, R.x1, R.y1]]), [R.x1 - 210, Y(w.yOfLat(80)) + 2, R.x1, Y(w.yOfLat(80)) + 20]];

    const placed = [], spots = new Map(), tight = R.x1 - R.x0 < 480;      // a small sheet: only the regimes that fill it
    for (const r of s.regimes.slice().sort((a, b) => a.areaNm2 - b.areaNm2)) {
      const cells = seen.get(r.idx), rows = eggRows(r.egg);
      if (!cells || !rows || cells.length < (tight ? 60 : 3) || (v.scale < 13 && s.iceOwn.regimeIdx !== r.idx)) continue;
      const mx = cells.reduce((a, c) => a + c[0], 0) / cells.length, my = cells.reduce((a, c) => a + c[1], 0) / cells.length;
      const near = (x, y) => cells.reduce((m, c) => (Math.hypot(c[0] - x, c[1] - y) < Math.hypot(m[0] - x, m[1] - y) ? c : m));
      const last = eggSpots.get(r.idx);
      let best = null;
      const consider = (x, y, bonus = 0) => {
        if (x < R.x0 + EW + 6 || x > R.x1 - EW - 6 || y < R.y0 + EH + 6 || y > R.y1 - EH - 26) return;
        let cost = Math.hypot(x - mx, y - my) * 0.02 - bonus;
        for (const [ax, ay, k] of avoid) { const d = ((ax - x) / (EW + 7)) ** 2 + ((ay - y) / (EH + 9)) ** 2; if (d < 1) cost += k; }
        for (const p of placed) if (Math.abs(p.x - x) < EW * 2 + 12 && Math.abs(p.y - y) < EH * 2 + 22) cost += 60;
        for (const [a, b, c, d] of boxes) if (x > a - EW && x < c + EW && y > b - EH - 20 && y < d + EH) cost += 40;
        const a = near(x, y); cost += Math.max(0, Math.hypot(a[0] - x, a[1] - y) - 16) * 0.2;
        if (!best || cost < best.cost) best = { x, y, cost, a };
      };
      for (let k = 0; k < cells.length; k += Math.max(1, Math.floor(cells.length / 60))) consider(...cells[k]);
      for (let q = 0; q < 16; q++) for (const d of [60, 100, 150]) consider(mx + Math.cos(q * 0.3927) * d, my + Math.sin(q * 0.3927) * d);
      if (last) consider(X(last.x), Y(last.y), 4);             // stay put unless another place is clearly better
      if (!best || best.cost > (tight ? 14 : 45)) continue;
      placed.push(best); const [wx, wy] = world(best.x, best.y); spots.set(r.idx, { x: wx, y: wy });
      const own = s.iceOwn.regimeIdx === r.idx;
      if (Math.hypot(best.a[0] - best.x, best.a[1] - best.y) > EH) {
        g.beginPath(); g.moveTo(best.x, best.y); g.lineTo(best.a[0], best.a[1]); stroke(D, P.paper, 3.5); stroke(D, P.ink, 1.1);
        g.beginPath(); g.arc(best.a[0], best.a[1], 3, 0, 7); g.fillStyle = P.ink; g.fill();
      }
      eggSymbol(D, best.x, best.y, rows, r, own, color[r.level]);
    }
    eggSpots = spots;
  }

  function eggSymbol(D, x, y, rows, r, own, levelColor) {
    const { g, P } = D;
    g.beginPath(); g.ellipse(x, y, EW, EH, 0, 0, 7); g.fillStyle = P.paper; g.fill(); stroke(D, P.ink, own ? 2.6 : 1.2);
    g.beginPath();
    for (const q of [-14, 1, 15]) { const h = EW * Math.sqrt(1 - (q / EH) ** 2); g.moveTo(x - h, y + q); g.lineTo(x + h, y + q); }
    stroke(D, P.ink, 0.8);
    g.fillStyle = P.ink; g.textAlign = "center"; g.textBaseline = "middle";
    const cols = (list, dy, size, bold) => { g.font = `${bold ? "700 " : ""}${size}px ${D.font}`; const n = list.length, dx = n === 3 ? 14 : 16; list.forEach((t, k) => g.fillText(t, x + (k - (n - 1) / 2) * dx, y + dy)); };
    cols([rows.ct], -22, 13, true); cols(rows.cs, -6, 10.5); cols(rows.ss, 8.5, 10.5, true); cols(rows.fs, 22, 9.5);
    // RIO of the regime for this ship, with the shape and colour of its level.
    const t = `RIO ${num(r.rio, r.rio < 0 && r.rio > -1 ? 1 : 0)}`; g.font = `700 10.5px ${D.font}`;
    const w = g.measureText(t).width + 21, ty = y + EH + 11;
    g.fillStyle = P.paper; g.beginPath(); g.roundRect(x - w / 2, ty - 8, w, 16, 3); g.fill(); stroke(D, P.ink, 0.8);
    g.fillStyle = levelColor; g.beginPath(); g.arc(x - w / 2 + 9, ty, 4, 0, 7); g.fill();
    g.fillStyle = P.ink; g.textAlign = "left"; g.fillText(t, x - w / 2 + 16, ty + 0.5);
  }

  function miniText({ g, s, W, H, P, font, v }) {
    g.fillStyle = P.paper; g.globalAlpha = 0.92; g.fillRect(0, 0, W, 17); g.fillRect(0, H - 17, W, 17); g.globalAlpha = 1;
    g.fillStyle = P.ink; g.font = `10.5px ${font}`; g.textBaseline = "middle"; g.textAlign = "left";
    g.fillText(`Ice chart, north up, ${(H / v.scale / 2).toFixed(0)} nm`, 7, 9); g.fillText(fmtLat(s.lat), 7, H - 8);
    g.textAlign = "right"; g.fillText(`RIO ${num(s.polaris.rio)}`, W - 7, 9); g.fillText(fmtLon(s.lon), W - 7, H - 8);
  }

  // ---------------------------------------------------------------------------------------------------------
  model.on("load", touch);
  model.on("state", () => { if (follow) centre(); touch(); describe(); });
  model.on("play", touch);
  new ResizeObserver(touch).observe(canvas);
  $("ice-mode").addEventListener("change", e => { setMode(e.target.value); canvas.dispatchEvent(new CustomEvent("modechange", { bubbles: true })); });
  refreshKey();

  return {
    frame() {
      if (!dirty) return;
      const size = fitCanvas(canvas);
      if (!size) return;
      if (!view.scale) { fit(); if (size.w < 560) { view.scale = size.w / 15; setFollow(true, 0); } }      // a phone starts at the ship
      dirty = false;
      paint(canvas, view, size, false);
    },
    /** Draw the area around the ship on a bridge monitor, `rangeNm` from the centre to the top. */
    mini(cv, rangeNm) {
      const size = fitCanvas(cv);
      if (size) paint(cv, { cx: model.state.ship.x, cy: model.state.ship.y, scale: size.h / (2 * rangeNm) }, size, true);
    },
    follow(rangeNm) { view.scale = clamp(canvas.clientHeight / (2 * rangeNm), 30, 400); setFollow(true, 0); canvas.focus({ preventScroll: true }); },
    setMode, get mode() { return mode; },
    refresh() { refreshKey(); touch(); }
  };
}
