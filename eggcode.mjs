// eggcode.mjs — automatic Egg Code (WMO) and POLARIS RIO from partial concentrations. Pure functions.
//
// Input everywhere: `conc`, an array of NT partial concentrations in tenths (index = ICE_TYPES order,
// thin -> thick), area means over the ice regime. Output: an Egg Code object and a POLARIS evaluation.
//
// Egg Code rules implemented [WMO-259]:
//  Ct  total concentration: "<1" open water, "1".."9", "9+" (> 9/10, < 10/10), "10" (compact); ice free < 0.05.
//  Ca Cb Cc  partial concentrations of the thickest, 2nd and 3rd stage; omitted when only one stage is present.
//            Rounded to whole tenths with the largest-remainder method so that Ca+Cb+Cc(+Sd) = Ct
//            ("9+" counts as 10, conservative for POLARIS: no open water left in the regime).
//  Sa Sb Sc  stage-of-development codes, thickest first.
//  So        a thicker stage present only as a trace (< 1/2 tenth), shown left of Sa.
//  Sd        a fourth (thinner) stage; no concentration is shown for it.
//  Fa Fb Fc  predominant form (floe size) of Sa, Sb, Sc.
// Ice types sharing one Egg stage code are merged (MFY < 1 m and MFY -> "1.", light/heavy MY -> "9.").

import {
  ICE_TYPES, NT, EGG_STAGE_CODES, EGG_TO_POLARIS, TYPE_INDEX, CONSERVATIVE_TYPE,
  rivRow, rioLevel, elevatedSpeedLimit, isPolarClass
} from "./tables.mjs";

const TRACE = 0.5;        // tenths: below this a stage is a trace (So) or ignored
const ICE_FREE = 0.05;    // tenths

const stageLabel = code => EGG_STAGE_CODES.find(s => s.code === code)?.label ?? code;

/** Concentration text for a total concentration in tenths. */
export function ctText(ct) {
  if (!(ct >= ICE_FREE)) return "0";
  if (ct < 0.5) return "<1";
  const r = Math.round(ct);
  if (r >= 10) return ct >= 9.95 ? "10" : "9+";
  return String(Math.max(1, r));
}

/** Integer tenths the partials must add up to ("9+" -> 10, "<1" -> 0). */
function ctTarget(text) {
  if (text === "9+" || text === "10") return 10;
  if (text === "<1" || text === "0") return 0;
  return Number(text);
}

/** Largest-remainder rounding of non-negative values to integers summing to `total`. */
export function roundToTotal(values, total) {
  const floors = values.map(Math.floor);
  let rest = total - floors.reduce((a, b) => a + b, 0);
  const order = values.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  const out = floors.slice();
  if (rest >= 0) {
    for (let k = 0; k < order.length && rest > 0; k++, rest--) out[order[k][1]]++;
  } else {
    // More than the total after flooring (cannot happen for sums <= total, kept for safety).
    for (let k = order.length - 1; k >= 0 && rest < 0; k--) {
      const i = order[k][1];
      if (out[i] > 0) { out[i]--; rest++; }
    }
  }
  return out;
}

/**
 * Egg Code from partial concentrations.
 * @param {number[]} conc  NT partial concentrations (tenths)
 * @param {object} [opts]  { forms: {typeKey: formCode}, fast: bool, bergs: bool }
 */
export function eggFromConcentrations(conc, opts = {}) {
  if (!Array.isArray(conc) && !ArrayBuffer.isView(conc)) throw new TypeError("conc must be an array");
  const forms = opts.forms ?? {};
  const ct = Math.min(10, Math.max(0, Array.from(conc).reduce((a, b) => a + (b > 0 ? b : 0), 0)));
  const text = ctText(ct);
  const egg = {
    ct, ctText: text, iceFree: text === "0", openWater: text === "<1", fast: Boolean(opts.fast),
    bergs: Boolean(opts.bergs), stages: [], so: null, sd: null, text: ""
  };
  if (egg.iceFree || egg.openWater) {
    egg.text = egg.iceFree ? (egg.bergs ? "Bergy water" : "Ice free") : (egg.bergs ? "Bergy water <1" : "Open water <1");
    return egg;
  }

  // Merge types by Egg stage code, thickest first.
  const groups = [];
  for (let i = NT - 1; i >= 0; i--) {
    const c = conc[i] > 0 ? conc[i] : 0;
    if (c <= 0) continue;
    const t = ICE_TYPES[i];
    let g = groups.find(x => x.code === t.egg);
    if (!g) { g = { code: t.egg, label: stageLabel(t.egg), cRaw: 0, typeKeys: [], formW: {} }; groups.push(g); }
    g.cRaw += c;
    g.typeKeys.push(t.key);
    const f = forms[t.key];
    if (f !== undefined && f !== null) g.formW[f] = (g.formW[f] ?? 0) + c;
  }
  // `groups` is already thickest -> thinnest (types iterated thick -> thin, codes are monotonic in thickness).
  let main = groups.filter(g => g.cRaw >= TRACE);
  if (main.length === 0) {
    // Only traces of several stages but Ct >= 1/2: report the largest one as the single stage.
    main = [groups.slice().sort((a, b) => b.cRaw - a.cRaw)[0]];
  }
  const thickestMain = groups.indexOf(main[0]);
  const thickerTraces = groups.slice(0, thickestMain).filter(g => g.cRaw >= ICE_FREE);
  if (thickerTraces.length) egg.so = { code: thickerTraces[0].code, label: thickerTraces[0].label };

  const listed = main.slice(0, 3);
  if (main.length > 3) egg.sd = { code: main[3].code, label: main[3].label };
  const target = ctTarget(text);
  const withSd = main.length > 3 ? [...listed, main[3]] : listed;
  const rounded = roundToTotal(withSd.map(g => g.cRaw * target / withSd.reduce((a, g2) => a + g2.cRaw, 0)), target);
  egg.stages = listed.map((g, k) => ({
    code: g.code, label: g.label, cRaw: g.cRaw,
    c: listed.length > 1 ? rounded[k] : null,
    form: dominantForm(g.formW),
    typeKeys: g.typeKeys
  }));
  egg.sdC = main.length > 3 ? rounded[3] : 0;
  egg.text = eggText(egg);
  return egg;
}

/** Form code with the largest weight; "X" if none. */
export function dominantForm(weights) {
  let best = "X", bw = -1;
  for (const [f, w] of Object.entries(weights ?? {})) {
    if (w > bw || (w === bw && f > best)) { best = f; bw = w; }
  }
  return best;
}

/** Compact one-line Egg text: "Ct | Ca Cb Cc | So Sa Sb Sc Sd | Fa Fb Fc". */
export function eggText(egg) {
  if (egg.iceFree || egg.openWater) return egg.text;
  const parts = [egg.fast ? `${egg.ctText} (fast)` : egg.ctText];
  const cs = egg.stages.map(s => s.c).filter(c => c !== null);
  parts.push(cs.length ? cs.join(" ") : "—");
  const ss = [egg.so ? `(${egg.so.code})` : null, ...egg.stages.map(s => s.code), egg.sd ? `[${egg.sd.code}]` : null]
    .filter(Boolean);
  parts.push(ss.join(" "));
  parts.push(egg.stages.map(s => s.form).join(" "));
  return parts.join(" | ");
}

// ---------------------------------------------------------------------------------------------------------
// POLARIS
// ---------------------------------------------------------------------------------------------------------

/**
 * RIO from partial concentrations (observed ice types).
 * @param {number[]} conc NT partial concentrations, tenths
 * @param {string} iceClass
 * @param {object} [o] { decayed: use Table 1.4, conservative: no confirmed observation -> MFY<1m as MFY, LMY as HMY }
 */
export function polarisRio(conc, iceClass, o = {}) {
  const row = rivRow(iceClass, Boolean(o.decayed));
  const merged = new Array(NT).fill(0);
  for (let i = 0; i < NT; i++) {
    const c = conc[i] > 0 ? conc[i] : 0;
    if (!c) continue;
    const key = ICE_TYPES[i].key;
    const j = o.conservative && CONSERVATIVE_TYPE[key] ? TYPE_INDEX[CONSERVATIVE_TYPE[key]] : i;
    merged[j] += c;
  }
  const total = merged.reduce((a, b) => a + b, 0);
  const scale = total > 10 ? 10 / total : 1;
  const iceSum = total * scale;
  const terms = [];
  const ow = Math.max(0, 10 - iceSum);
  if (ow > 0) terms.push({ key: "if", label: "Ice free / open water", c: ow, riv: row[0], product: ow * row[0] });
  for (let i = NT - 1; i >= 0; i--) {
    if (!merged[i]) continue;
    const c = merged[i] * scale;
    const t = ICE_TYPES[i];
    terms.push({ key: t.key, label: t.label, c, riv: row[t.col], product: c * row[t.col] });
  }
  return finishRio(terms, iceClass, o);
}

/** RIO computed from an Egg Code alone (ice chart): integer partials, conservative columns. */
export function polarisRioFromEgg(egg, iceClass, o = {}) {
  const row = rivRow(iceClass, Boolean(o.decayed));
  const terms = [];
  if (egg.iceFree || egg.openWater) {
    terms.push({ key: "if", label: "Ice free / open water", c: 10, riv: row[0], product: 10 * row[0] });
    return finishRio(terms, iceClass, o);
  }
  const target = ctTarget(egg.ctText);
  const listed = egg.stages.map(s => ({ code: s.code, c: s.c ?? target }));
  if (egg.sd) listed.push({ code: egg.sd.code, c: egg.sdC ?? 0 });
  const ow = Math.max(0, 10 - target);
  if (ow > 0) terms.push({ key: "if", label: "Ice free / open water", c: ow, riv: row[0], product: ow * row[0] });
  for (const s of listed) {
    if (!s.c) continue;
    const key = EGG_TO_POLARIS[s.code];
    const t = ICE_TYPES[TYPE_INDEX[key]];
    terms.push({ key, label: `${t.label} (Egg ${s.code})`, c: s.c, riv: row[t.col], product: s.c * row[t.col] });
  }
  return finishRio(terms, iceClass, o);
}

function finishRio(terms, iceClass, o) {
  const rio = Math.round(terms.reduce((a, t) => a + t.product, 0) * 100) / 100;
  const level = rioLevel(rio, iceClass);
  return {
    rio, level, iceClass, table: o.decayed ? "1.4" : "1.3", conservative: Boolean(o.conservative),
    speedLimitKn: level === "ELEVATED" ? elevatedSpeedLimit(iceClass) : null,
    polarClass: isPolarClass(iceClass), terms
  };
}

/** Per-cell RIO fast path: rioCell = Σ c_k RIV_k + (10 − Σc) RIV_if. `rowMerged` from rioRowFor(). */
export function rioRowFor(iceClass, decayed, conservative) {
  const row = rivRow(iceClass, decayed);
  const out = new Float32Array(NT + 1);
  out[0] = row[0];
  for (let i = 0; i < NT; i++) {
    const key = ICE_TYPES[i].key;
    const j = conservative && CONSERVATIVE_TYPE[key] ? TYPE_INDEX[CONSERVATIVE_TYPE[key]] : i;
    out[i + 1] = row[ICE_TYPES[j].col];
  }
  return out;
}
