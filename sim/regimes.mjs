// regimes.mjs — products derived from the ice field: per-regime Egg Codes, the RIO grid and the regime
// the ship is in (POLARIS "ice regime encountered").

import { FORM_CODES, ICE_TYPES, NT, TYPE_INDEX } from "./tables.mjs";
import { eggFromConcentrations, polarisRio, rioRowFor } from "./eggcode.mjs";
import { bearingOf } from "./world.mjs";
import { PRESSURE_LABELS } from "./ice.mjs";
import { boxMean, r1, r2 } from "./util.mjs";
import { OWN_REGIME_NM } from "./constants.mjs";
import { channelFactorAt, channelIce } from "./escort.mjs";

export function polarisOpts(ctx) {
  const { S, SHIP } = ctx;
  const confirmed = S.env.visNm >= 1 && (S.env.daylight24h || SHIP.searchlights >= 2);
  return { decayed: Boolean(S.env.decayConfirmed), conservative: !confirmed, confirmed };
}

export function ensureRioGrid(ctx) {
  const { S, world, ice, iceClass } = ctx;
  const o = polarisOpts(ctx);
  const key = `${ice.version}|${o.decayed}|${o.conservative}`;
  if (key === S.rioKey) return;
  S.rioKey = key;
  const row = rioRowFor(iceClass, o.decayed, o.conservative);
  const N = world.N, raw = new Float32Array(N), tmp = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if (world.land[i]) { raw[i] = NaN; continue; }
    let r = 0, tot = 0;
    for (let k = 0; k < NT; k++) { const c = ice.conc[i * NT + k]; r += c * row[k + 1]; tot += c; }
    raw[i] = r + Math.max(0, 10 - tot) * row[0];
  }
  // Regime scale: 5×5 box mean over sea cells (an ice regime is an area, not a cell).
  boxMean(raw, tmp, world.nx, world.ny, 2, true);
  boxMean(tmp, S.rioGrid, world.nx, world.ny, 2, false);
}

export function onIceUpdate(ctx) {
  const { S, world, ice, iceClass } = ctx;
  const o = polarisOpts(ctx);
  const stats = ice.regimeStats();
  const bergsIn = (st) => S.bergs.some(b => ice.regime[world.index(b.x, b.y)] === st.idx);
  S.regimes = stats.map(st => {
    const egg = eggFromConcentrations(st.conc, { forms: st.forms, fast: st.fast, bergs: bergsIn(st) });
    const rio = polarisRio(st.conc, iceClass, o);
    // Label point: the regime cell nearest the centroid.
    let lx = st.cx, ly = st.cy, bd = Infinity;
    for (let i = 0; i < world.N; i += 3) {
      if (ice.regime[i] !== st.idx || world.land[i]) continue;
      const x = (i % world.nx + 0.5) * world.cell, y = (Math.floor(i / world.nx) + 0.5) * world.cell;
      const d = (x - st.cx) ** 2 + (y - st.cy) ** 2;
      if (d < bd) { bd = d; lx = x; ly = y; }
    }
    return {
      idx: st.idx, id: st.id, name: st.name, fast: st.fast, areaNm2: r2(st.areaNm2), labelX: lx, labelY: ly,
      egg, rio: rio.rio, level: rio.level, ridged: r1(st.ridged), sail: r1(st.sail), pressureMax: st.pressureMax,
      conc: st.conc.map(r2)
    };
  });
  S.regimesVersion = ice.version;
  S.force = true;
}

export function ownRegime(ctx) {
  const { S, world, ice } = ctx;
  const sp = S.ship, c = world.cell, R = OWN_REGIME_NM;
  // POLARIS 1.6.1: under escort the ice regime is the ice in the icebreaker's channel immediately ahead.
  const chanF = S.escort && S.channel.length ? channelFactorAt(ctx, sp.x, sp.y) : null;
  if (chanF !== null) {
    const at = S.ship.ice ?? channelIce(ice.sample(sp.x, sp.y), chanF);
    const conc = Array.from(at.conc);
    const forms = {};
    ICE_TYPES.forEach((t, k) => { if (conc[k] > 0) forms[t.key] = k === TYPE_INDEX.new ? "X" : "1"; });
    const egg = eggFromConcentrations(conc, { forms });
    return {
      conc: conc.map(r2), egg, regimeName: "Icebreaker channel", regimeIdx: null, channel: r2(chanF),
      ct: r2(conc.reduce((a, b2) => a + b2, 0)), ctPoint: r2(at.ct), hEq: r2(at.hEq), ridged: 0, sail: 0, pressure: at.pressure,
      pressureLabel: PRESSURE_LABELS[at.pressure], floe: "1", fast: false,
      drift: { u: r2(at.u), v: r2(at.v), kn: r2(Math.hypot(at.u, at.v)), dir: Math.round(bearingOf(at.u, at.v)) }
    };
  }
  const conc = new Float64Array(NT), formW = ICE_TYPES.map(() => ({})), regCount = new Map();
  let n = 0;
  const ix0 = Math.floor((sp.x - R) / c), ix1 = Math.floor((sp.x + R) / c);
  const iy0 = Math.floor((sp.y - R) / c), iy1 = Math.floor((sp.y + R) / c);
  for (let iy = iy0; iy <= iy1; iy++) for (let ix = ix0; ix <= ix1; ix++) {
    if (ix < 0 || iy < 0 || ix >= world.nx || iy >= world.ny) continue;
    const x = (ix + 0.5) * c, y = (iy + 0.5) * c;
    if (Math.hypot(x - sp.x, y - sp.y) > R) continue;
    const i = iy * world.nx + ix;
    if (world.land[i]) continue;
    n++;
    const f = FORM_CODES[ice.floe[i]].code;
    for (let k = 0; k < NT; k++) {
      const v = ice.conc[i * NT + k];
      if (!v) continue;
      conc[k] += v;
      const ff = k === TYPE_INDEX.new ? "X" : ice.fast[i] ? "8" : f === "X" && k <= TYPE_INDEX.gw ? "2" : f;
      formW[k][ff] = (formW[k][ff] ?? 0) + v;
    }
    regCount.set(ice.regime[i], (regCount.get(ice.regime[i]) ?? 0) + 1);
  }
  for (let k = 0; k < NT; k++) conc[k] = n ? conc[k] / n : 0;
  const forms = {};
  ICE_TYPES.forEach((t, k) => {
    let best = null, bw = 0;
    for (const [f, w] of Object.entries(formW[k])) if (w > bw) { bw = w; best = f; }
    if (best) forms[t.key] = best;
  });
  let reg = null, rc = 0;
  for (const [r, cnt] of regCount) if (cnt > rc) { rc = cnt; reg = r; }
  const regName = reg !== null && reg < ice.regimes.length ? ice.regimes[reg].name : "—";
  const at = S.ship.ice ?? ice.sample(sp.x, sp.y);
  const egg = eggFromConcentrations(Array.from(conc), { forms, fast: at.fast });
  return {
    conc: Array.from(conc, r2), egg, regimeName: regName, regimeIdx: reg,
    ct: r2(conc.reduce((a, b) => a + b, 0)), ctPoint: r2(at.ct), hEq: r2(at.hEq), ridged: r1(at.ridged), sail: r1(at.sail), pressure: at.pressure,
    pressureLabel: PRESSURE_LABELS[at.pressure], floe: at.floe, fast: at.fast,
    drift: { u: r2(at.u), v: r2(at.v), kn: r2(Math.hypot(at.u, at.v)), dir: Math.round(bearingOf(at.u, at.v)) }
  };
}
