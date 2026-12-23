// egg.mjs — the WMO Egg symbol: its rows as text, and the SVG for the instrument panel.

import { FORM_CODES } from "../sim/tables.mjs";
import { esc } from "./dom.mjs";

/** Rows of the oval: total, partial concentrations, stages (with So / Sd outside), forms. Null for open water. */
export function eggRows(egg) {
  if (egg.iceFree || egg.openWater) return null;
  const st = egg.stages;
  return {
    ct: egg.ctText, cs: st.length > 1 ? st.map(x => String(x.c)) : [], ss: st.map(x => x.code), fs: st.map(x => x.form),
    so: egg.so?.code ?? "", sd: egg.sd?.code ?? ""
  };
}

export const formLabel = code => FORM_CODES.find(f => f.code === code)?.label.toLowerCase() ?? code;

const LINES = [66, 101, 136], RX = 56, RY = 82, CX = 70, CY = 100;
const half = y => RX * Math.sqrt(Math.max(0, 1 - ((y - CY) / RY) ** 2));

export function eggSvg(egg) {
  const rows = eggRows(egg);
  const text = (x, y, size, s, extra = "") => `<text x="${x}" y="${y}" font-size="${size}" text-anchor="middle" fill="currentColor" ${extra}>${esc(s)}</text>`;
  if (!rows) {
    return `<svg viewBox="0 14 140 172" role="img" aria-label="Egg Code: ${esc(egg.text)}"><ellipse cx="${CX}" cy="${CY}" rx="${RX}" ry="${RY}" stroke-width="2" stroke-dasharray="5 5"/>${text(CX, CY + 6, 17, egg.iceFree ? "Ice free" : "< 1/10", 'font-weight="700"')}</svg>`;
  }
  const n = rows.ss.length, dx = n === 3 ? 30 : 34;
  const cols = rows.ss.map((_, k) => CX + (k - (n - 1) / 2) * dx);
  const label = `Egg Code: total ${rows.ct} tenths; ` + egg.stages.map(st => `${st.c ?? rows.ct} ${st.label}, ${formLabel(st.form)}`).join("; ");
  return `<svg viewBox="0 14 140 172" role="img" aria-label="${esc(label)}">` +
    `<ellipse cx="${CX}" cy="${CY}" rx="${RX}" ry="${RY}" stroke-width="2"/>` +
    LINES.map(y => `<path d="M${(CX - half(y)).toFixed(1)} ${y}H${(CX + half(y)).toFixed(1)}" stroke="currentColor" stroke-width="1.1"/>`).join("") +
    text(CX, 54, 25, rows.ct, 'font-weight="700"') +
    egg.stages.map((st, k) => `<g data-stage="${k}"><title>${esc(`${st.c ?? rows.ct}/10 ${st.label.toLowerCase()}, ${formLabel(st.form)}`)}</title>` +
      (rows.cs[k] !== undefined ? text(cols[k], 90, 17, rows.cs[k]) : "") + text(cols[k], 125, 17, rows.ss[k], 'font-weight="700"') + text(cols[k], 160, 16, rows.fs[k]) + "</g>").join("") +
    (rows.so ? text(4, 125, 12, rows.so) : "") + (rows.sd ? text(136, 125, 12, rows.sd) : "") + "</svg>";
}
