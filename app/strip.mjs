// strip.mjs — the voyage strip: the whole recorded passage on one time axis, and the way to move through it.
//
// Lanes share the time axis and nothing else: RIO as an area from its zero line, speed (through the water, and as
// ordered), and the ice the ship is in as a ribbon in WMO concentration colours. Left of the playhead is what has
// happened; right of it, paler, is what will.

import { ctClass, FAST_ICE_COLOR } from "../sim/tables.mjs";
import { $, clamp, css, esc, fitCanvas, num, setHTML } from "./dom.mjs";
import { triggerText, voyageEvents } from "./order.mjs";
import { washed } from "./views/chart-raster.mjs";

const GUTTER = 50, RIGHT = 14, PROVISIONAL_S = 5.5 * 3600;
const LEVEL_VAR = { NORMAL: "--bar-ok", ELEVATED: "--bar-warn", SPECIAL: "--bar-bad" };
const LEVEL_WORD = { NORMAL: "normal", ELEVATED: "elevated risk", SPECIAL: "special consideration" };
const STATUS_WORD = { TRANSIT: "under way", REDUCED: "reduced speed", ESCORT: "under escort", HOLD: "holding", BESET: "beset", ARRIVED: "arrived" };
const ICON = {
  alarm: "M7 1 13.5 13H.5z", impact: "M7 0 9 5l5-1-3 4 3 5-5-2-2 4-2-4-5 2 3-5L0 4l5 1z", hold: "M1.5 1.5h11v11h-11z",
  route: "M2 13V7l6-3.5V0l6 5.5L8 11V7.5L6 9v4z", escort: "M7 0 11 5v9H3V5z", arrive: "M2 0h2v1h9l-2.5 3.5L13 8H4v6H2z", trigger: "M8.5 0 2 8h4l-1 6 7-8.5H8z"
};
const RANK = ["impact", "arrive", "hold", "escort", "route", "alarm"];

export function createStrip(model) {
  const canvas = $("strip"), tip = $("strip-tip"), box = $("strip-events");
  let hover = null, drag = false, wanted = null, dirty = true, clusters = [];

  const endS = () => model.voyage.endS ?? Math.max(PROVISIONAL_S, model.voyage.t);
  const width = () => canvas.clientWidth - GUTTER - RIGHT;
  const xOf = t => GUTTER + t / endS() * width();
  const tOf = x => clamp((x - GUTTER) / width(), 0, 1) * endS();
  const sampleAt = t => model.voyage.samples[Math.round(t / 60)];

  model.on("load", () => { layoutEvents(); dirty = true; });
  model.on("voyage", () => { if (model.voyage.done) layoutEvents(); dirty = true; });
  model.on("state", () => { dirty = true; });

  // ---- drawing ---------------------------------------------------------------------------------------------
  function draw() {
    if (!dirty) return;
    const size = fitCanvas(canvas);
    if (!size) return;
    dirty = false;
    const { w, h, dpr } = size, g = canvas.getContext("2d"), small = h < 110;
    const L = small ? { rio: [22, 50], kn: [55, 69], ice: [72, 76], axis: h - 1 } : { rio: [26, 70], kn: [77, 105], ice: [109, 114], axis: h - 2 };
    const C = Object.fromEntries(["paper", "ink", "ink-2", "ink-3", "line", "line-soft", "mag", "console", "bar-ok", "bar-warn", "bar-bad"].map(k => [k, css(`--${k}`)]));
    const { samples } = model.voyage, now = xOf(model.state.t), x1 = w - RIGHT;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = C.paper;
    g.fillRect(GUTTER, L.rio[0] - 3, x1 - GUTTER, L.ice[1] - L.rio[0] + 6);

    // Time axis: one tick per hour, half hours as short ticks.
    g.font = `11px ${css("--font")}`; g.textAlign = "center"; g.textBaseline = "alphabetic";
    const start = model.sim.clock(0).split(":").map(Number), hour = Math.ceil(w / 90) >= endS() / 3600 ? 1 : 2;
    for (let t = 0; t <= endS() + 1; t += 1800) {
      const x = Math.round(xOf(t)) + 0.5, full = t % (3600 * hour) === 0;
      g.strokeStyle = C["line-soft"]; g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, full ? L.rio[0] - 3 : L.ice[1] - 3); g.lineTo(x, L.ice[1] + 3); g.stroke();
      if (full && x > GUTTER - 4 && x < x1 - 8) { g.fillStyle = C["ink-3"]; g.fillText(`${String(start[0] + t / 3600).padStart(2, "0")}:00`, x, L.axis); }
    }

    const lo = clamp(Math.min(-10, ...samples.map(s => s.rio)) - 2, -45, -12), yR = v => L.rio[0] + (30 - clamp(v, lo, 30)) / (30 - lo) * (L.rio[1] - L.rio[0]);
    const yV = v => L.kn[1] - clamp(v, 0, 15) / 15 * (L.kn[1] - L.kn[0]);
    const light = document.documentElement.dataset.light, tint = new Map();
    const iceColor = s => {
      const hex = s.fast ? FAST_ICE_COLOR : ctClass(Math.max(0.06, s.ct)).color;
      if (!tint.has(hex)) tint.set(hex, `rgb(${washed(hex, light).map(Math.round).join(" ")})`);
      return tint.get(hex);
    };
    const lanes = () => {
      // RIO: an area from zero, coloured by the POLARIS level.
      const y0 = yR(0);
      for (let k = 0; k < samples.length; k++) {
        const s = samples[k], a = xOf(s.t), b = xOf(s.t + 60) + 0.4, y = yR(s.rio);
        g.fillStyle = C[LEVEL_VAR[s.level].slice(2)];
        g.fillRect(a, Math.min(y, y0), b - a, Math.max(1.5, Math.abs(y - y0)));
        g.fillStyle = iceColor(s);
        g.fillRect(a, L.ice[0], b - a, L.ice[1] - L.ice[0]);
        if (s.pressure > 0) { g.fillStyle = C.ink; g.fillRect(a, L.ice[1] + 1, b - a, 0.6 + 0.7 * s.pressure); }
      }
      g.lineJoin = "round"; g.lineCap = "round";
      for (const [key, color, lw] of [["vOrder", C.mag, 1.5], ["stw", C.ink, 2]]) {
        g.strokeStyle = color; g.lineWidth = lw; g.beginPath();
        samples.forEach((s, k) => {
          const x = xOf(s.t), y = yV(s[key]);
          if (!k) g.moveTo(x, y); else if (key === "vOrder") { g.lineTo(x, yV(samples[k - 1][key])); g.lineTo(x, y); } else g.lineTo(x, y);
        });
        g.stroke();
      }
    };
    const clip = (a, b, alpha) => { if (b <= a) return; g.save(); g.beginPath(); g.rect(a, 0, b - a, h); g.clip(); g.globalAlpha = alpha; lanes(); g.restore(); };
    clip(GUTTER, now, 1);
    clip(Math.max(now, GUTTER), x1, 0.42);

    // Zero lines and lane names.
    g.strokeStyle = C["ink-3"]; g.lineWidth = 1;
    for (const y of [Math.round(yR(0)) + 0.5, Math.round(yV(0)) + 0.5]) { g.beginPath(); g.moveTo(GUTTER, y); g.lineTo(x1, y); g.stroke(); }
    g.textAlign = "right"; g.fillStyle = C["ink-2"]; g.textBaseline = "middle";
    g.fillText("RIO", GUTTER - 7, yR(0));
    g.fillText("Speed", GUTTER - 7, (L.kn[0] + L.kn[1]) / 2);
    if (!small) g.fillText("Ice", GUTTER - 7, L.ice[1] - 2);

    // Trigger, hover line, playhead.
    if (model.scenario.triggers.length) {
      const x = xOf(model.scenario.tsim_s);
      g.strokeStyle = C["ink-2"]; g.setLineDash([3, 3]); g.beginPath(); g.moveTo(x, 18); g.lineTo(x, L.ice[1] + 3); g.stroke(); g.setLineDash([]);
    }
    if (hover !== null && !drag) { g.strokeStyle = C["ink-3"]; g.beginPath(); g.moveTo(hover, L.rio[0] - 3); g.lineTo(hover, L.ice[1] + 3); g.stroke(); }
    if (model.waiting !== null) { const x = xOf(model.waiting); g.strokeStyle = C.mag; g.globalAlpha = 0.5; g.beginPath(); g.moveTo(x, L.rio[0] - 3); g.lineTo(x, L.ice[1] + 3); g.stroke(); g.globalAlpha = 1; }
    g.fillStyle = C.mag;
    g.fillRect(now - 1.25, L.rio[0] - 6, 2.5, L.ice[1] - L.rio[0] + 11);
    g.beginPath(); g.moveTo(now - 6.5, L.rio[0] - 12); g.lineTo(now + 6.5, L.rio[0] - 12); g.lineTo(now, L.rio[0] - 2); g.closePath();
    g.strokeStyle = C.console; g.lineWidth = 2; g.stroke(); g.fill();

    canvas.setAttribute("aria-valuemax", String(endS()));
    canvas.setAttribute("aria-valuenow", String(model.state.t));
    canvas.setAttribute("aria-valuetext", `${model.state.clock} UTC, ${STATUS_WORD[model.state.status]}`);
  }

  // ---- events ----------------------------------------------------------------------------------------------
  function layoutEvents() {
    const sc = model.scenario;
    const events = model.voyage.done ? voyageEvents(model.voyage.log).map(e => ({ ...e, rank: RANK.indexOf(e.kind) })) : [];
    if (sc.triggers.length) events.push({ t: sc.tsim_s, clock: model.sim.clock(sc.tsim_s), kind: "trigger", label: "Trigger", text: sc.triggers.map(triggerText).join("; "), rank: -1 });
    clusters = [];
    for (const e of events.sort((a, b) => a.t - b.t)) {
      // Marks closer than their width step aside once; more in the same place share one mark.
      const at = xOf(e.t), c = clusters.at(-1), x = c ? Math.max(at, c.x + 14) : at;
      if (c && x - at > 15) { c.items.push(e); if (e.rank < c.lead.rank) c.lead = e; } else clusters.push({ x, lead: e, items: [e] });
    }
    setHTML(box, clusters.map((c, k) => `<button type="button" class="evt" data-k="${k}" data-kind="${c.lead.kind}" style="left:${(c.x / canvas.clientWidth * 100).toFixed(2)}%" aria-label="${esc(c.items.map(e => `${e.clock} ${e.label}`).join(", "))}"><svg viewBox="0 0 14 14" aria-hidden="true"><path d="${ICON[c.lead.kind]}"/></svg></button>`).join(""));
  }
  box.addEventListener("click", e => {
    const c = clusters[e.target.closest(".evt")?.dataset.k];
    if (c) { model.setPlaying(false); model.seek(c.lead.t + 1); }
  });
  const showCluster = e => {
    const c = clusters[e.target.closest(".evt")?.dataset.k];
    if (c) showTip(c.x, c.items.slice(0, 4).map(i => `<b>${i.clock.slice(0, 5)} ${esc(i.label)}</b><span>${esc(i.text.length > 150 ? `${i.text.slice(0, 148)}…` : i.text)}</span>`).join(""));
  };
  box.addEventListener("pointerover", showCluster);
  box.addEventListener("focusin", showCluster);
  box.addEventListener("pointerout", hideTip);
  box.addEventListener("focusout", hideTip);

  // ---- tooltip ---------------------------------------------------------------------------------------------
  function showTip(x, html) {
    setHTML(tip, html); tip.hidden = false;
    tip.style.left = `${clamp(x - tip.offsetWidth / 2, 0, canvas.clientWidth - tip.offsetWidth)}px`;
  }
  function hideTip() { tip.hidden = true; }
  function sampleTip(x) {
    const t = tOf(x), s = sampleAt(t);
    if (!s) return showTip(x, `<b>${model.sim.clock(t).slice(0, 5)}</b><span>Not sailed yet</span>`);
    showTip(x, `<b>${model.sim.clock(t).slice(0, 5)} UTC, ${STATUS_WORD[s.status]}</b><span>RIO ${num(s.rio)}, ${LEVEL_WORD[s.level]}<br>${s.stw.toFixed(1)} kn through the water, ordered ${s.vOrder.toFixed(1)}<br>Ice ${s.ct.toFixed(0)}/10${s.pressure ? `, pressure ${["", "slight", "moderate", "severe"][s.pressure]}` : ""}</span>`);
  }

  // ---- pointer and keyboard ---------------------------------------------------------------------------------
  canvas.addEventListener("pointerdown", e => {
    if (e.button) return;
    canvas.setPointerCapture(e.pointerId);
    drag = true; model.setPlaying(false);
    wanted = tOf(e.offsetX); hideTip();
  });
  canvas.addEventListener("pointermove", e => {
    if (drag) wanted = tOf(e.offsetX);
    else if (e.offsetX >= GUTTER) { hover = e.offsetX; sampleTip(hover); }
    dirty = true;
  });
  const end = () => { drag = false; };
  canvas.addEventListener("pointerup", end); canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => { hover = null; hideTip(); dirty = true; });
  canvas.addEventListener("keydown", e => {
    const step = { ArrowLeft: -60, ArrowRight: 60, PageDown: -1800, PageUp: 1800 }[e.key];
    const t = e.key === "Home" ? 0 : e.key === "End" ? endS() : step ? model.state.t + step * (e.shiftKey ? 10 : 1) : null;
    if (t === null) return;
    e.preventDefault(); model.setPlaying(false); model.seek(t);
  });
  new ResizeObserver(() => { dirty = true; if (model.voyage) layoutEvents(); }).observe(canvas);

  return {
    /** Per animation frame: at most one seek while dragging, and a redraw when something changed. */
    frame() {
      if (wanted !== null) { const t = wanted; wanted = null; if (Math.abs(t - model.state.t) >= 1) model.seek(t); }
      draw();
    },
    invalidate() { dirty = true; }
  };
}
