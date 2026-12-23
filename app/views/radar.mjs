// radar.mjs — the radar tab: controls around the PPI. The bridge monitor shows the same settings.

import { $, pressOne } from "../dom.mjs";
import { createRadarView, RADAR_RANGES } from "./ppi.mjs";

export function createRadar(model) {
  const set = { range: 6, band: "auto", orient: "north", icemode: "auto", gain: 0.7, sea: 0.3, rain: 0.2 };
  const screens = new Map();                       // canvas → PPI, rebuilt for every run

  const apply = ppi => {
    ppi.setRange(set.range); ppi.setBand(set.band); ppi.setOrientation(set.orient);
    ppi.setGain(set.gain); ppi.setSea(set.sea); ppi.setRain(set.rain);
    ppi.setIceMode(set.icemode === "auto" ? null : set.icemode === "on");
  };
  const changed = () => { for (const ppi of screens.values()) apply(ppi); $("range-out").textContent = `${set.range} nm`; };
  const range = d => { set.range = RADAR_RANGES[Math.max(0, Math.min(RADAR_RANGES.length - 1, RADAR_RANGES.indexOf(set.range) + d))]; changed(); };

  $("range-down").addEventListener("click", () => range(-1));
  $("range-up").addEventListener("click", () => range(1));
  $("radar-canvas").addEventListener("wheel", e => { e.preventDefault(); if (Math.abs(e.deltaY) > 20) range(e.deltaY > 0 ? 1 : -1); }, { passive: false });
  for (const attr of ["band", "orient", "icemode"]) {
    for (const b of document.querySelectorAll(`button[data-${attr}]`)) b.addEventListener("click", () => { set[attr] = b.dataset[attr]; pressOne(attr, set[attr]); changed(); });
  }
  for (const k of ["gain", "sea", "rain"]) $(`rad-${k}`).addEventListener("input", e => { set[k] = Number(e.target.value); changed(); });
  model.on("load", () => { for (const p of screens.values()) p.dispose(); screens.clear(); });

  return {
    render(canvas, now) {
      if (canvas.clientWidth < 4) return;
      let ppi = screens.get(canvas);
      if (!ppi) { ppi = createRadarView(canvas, model.sim); apply(ppi); screens.set(canvas, ppi); }
      ppi.render(model.state, now);
    },
    range
  };
}
