// radar.mjs — ice-navigation radar model (engine side, no DOM): X-band + S-band detection of ice targets,
// sea / precipitation clutter, antenna ice accretion (Polar Code 9.3.2.1.3), scan-to-scan integration
// ("ice mode") and ARPA tracking of icebergs, bergy bits and growlers. Deterministic (seeded).
//
// Per scan of each band every target inside the instrumented range is tested:
//   R_det   = table range (calm sea, RADAR_DET_NM) × antenna-icing factor 10^(−loss/40) × precipitation factor,
//             limited by the radar horizon 2.21 (√h_ant + √h_target) nm
//   Pd(R)   = 1 / (1 + exp((R − R_det) / (0.07 R_det + 0.05)))
//   in sea clutter (R < R_sc) small ice (growler, bergy bit): Pd × clutterPd(band) × (ice mode ? ICE_MODE_GAIN : 1)
//   embedded in pack ice: Pd × (1 − 0.4 (C/10)²) for small ice (ice returns mask it)
// ARPA: acquired after 3 hits within 12 s; position/velocity = least-squares line through the noisy fixes of the
// last 6 min (both bands); lost after 20 s without a hit.

import { RADAR_BANDS, RADAR_DET_NM, ICE_MODE_GAIN, RADAR_ANTENNA_M, BERG_SIZES } from "./tables.mjs";
import { makeRng, bearingOf } from "./world.mjs";

export const RADAR_MAX_NM = 24;
const SMALL = new Set(["growler", "bergy_bit"]);
const ACQ_HITS = 3, ACQ_WINDOW_S = 12, LOST_S = 20;
const TRACK_WINDOW_S = 360;   // ARPA: least-squares fit of the fixes of the last 6 min (slow ice targets)

const horizonNm = hTarget => 2.21 * (Math.sqrt(RADAR_ANTENNA_M) + Math.sqrt(Math.max(0.1, hTarget)));

/** Sea-clutter radius (nm) for a band; sea state is damped by surrounding ice concentration. */
export function seaClutterNm(band, seaState, ctOwn) {
  const b = RADAR_BANDS[band];
  const ssEff = seaState * Math.pow(Math.max(0, 1 - ctOwn / 10), 1.5);
  return ssEff <= 0.2 ? 0 : b.clutterBase + b.clutterPerSS * ssEff;
}

/** Precipitation (snow) range factor. */
export function precipFactor(band, snowMmH) {
  return Math.max(0.35, 1 - RADAR_BANDS[band].snowAtt * snowMmH);
}

/** Effective detection range (nm) of a target class on a band (no clutter). */
export function detRange(sizeKey, band, env) {
  const base = RADAR_DET_NM[sizeKey][band];
  const icing = Math.pow(10, -(env.lossDb?.[band] ?? 0) / 40);
  const r = base * icing * precipFactor(band, env.snowMmH ?? 0);
  return Math.min(r, horizonNm(BERG_SIZES[sizeKey]?.h ?? 22));   // vessels: 22 m superstructure
}

/** Single-scan detection probability. */
export function pdScan(sizeKey, band, R, env, ctTarget = 0) {
  const Rd = detRange(sizeKey, band, env);
  let pd = 1 / (1 + Math.exp((R - Rd) / (0.07 * Rd + 0.05)));
  if (SMALL.has(sizeKey)) {
    const rc = seaClutterNm(band, env.seaState ?? 0, env.ctOwn ?? 0);
    // Clutter strength grows with sea state: in-clutter Pd falls as (3 / SS)^1.5 above sea state 3.
    const ss = Math.max(3, env.seaState ?? 0);
    if (R < rc) pd *= Math.min(0.9, RADAR_BANDS[band].clutterPd * Math.pow(3 / ss, 1.5) * (env.iceMode ? ICE_MODE_GAIN : 1));
    pd *= 1 - 0.4 * Math.pow(Math.min(ctTarget, 10) / 10, 2);
  }
  return Math.max(0, Math.min(1, pd));
}

/**
 * Assured detection range of a growler: largest R (nm) at which the cumulative probability over 3 scans of the
 * better band is ≥ 0.9, scanning inward from the table range. Inside sea clutter the cumulative Pd may stay
 * below 0.9 — then the assured range ends at the clutter edge (0 when clutter reaches the ship).
 */
export function assuredRange(sizeKey, env, ctTarget = 0) {
  let best = 0;
  for (const band of ["X", "S"]) {
    const maxR = detRange(sizeKey, band, env);
    // Walk outward from the ship; the assured range is the first gap where detection fails, counted from 0.
    let firstOk = null, lastOk = 0;
    for (let R = 0.05; R <= maxR + 0.05; R += 0.05) {
      const p = pdScan(sizeKey, band, R, env, ctTarget);
      const p3 = 1 - Math.pow(1 - p, 3);
      if (p3 >= 0.9) { if (firstOk === null) firstOk = R; lastOk = R; }
      else if (firstOk !== null) break;
    }
    // A detection band that starts beyond the ship (clutter hole) still gives warning out to lastOk, but the
    // ship must stop before the clutter edge: the usable range is (lastOk − firstOk) measured from the edge.
    const usable = firstOk === null ? 0 : firstOk <= 0.1 ? lastOk : Math.max(0, lastOk - firstOk);
    if (usable > best) best = usable;
  }
  return Math.round(best * 100) / 100;
}

export function createRadar(seed = 1) {
  const rng = makeRng(seed * 7919 + 17);
  const gauss = () => {
    let u = 0, v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const tracks = new Map();            // id -> track
  let lastScan = { X: -1, S: -1 };
  // The assured growler range walks both bands outward in 0.05 nm steps, and its inputs change only during a ramp.
  let assured = { key: "", nm: 0 };
  function assuredGrowler(env, ctOwn) {
    const key = `${env.seaState}|${env.snowMmH}|${env.lossDb?.X}|${env.lossDb?.S}|${env.iceMode}|${ctOwn}`;
    if (key !== assured.key) assured = { key, nm: assuredRange("growler", env, ctOwn) };
    return assured.nm;
  }
  const radar = { tracks, update, reset, snapshot, restore, summary: null };

  function reset() {
    rng.state = seed * 7919 + 17;      // the same noise again after every reset
    tracks.clear();
    lastScan = { X: -1, S: -1 };
    radar.summary = null;
  }

  function snapshot() {
    return { rng: rng.state, tracks: structuredClone(tracks), lastScan: { ...lastScan }, summary: radar.summary };
  }
  function restore(s) {
    rng.state = s.rng;
    tracks.clear();
    for (const [id, tr] of structuredClone(s.tracks)) tracks.set(id, tr);
    lastScan = { ...s.lastScan };
    radar.summary = s.summary;
  }

  /**
   * @param t   sim time (s)
   * @param own {x, y, vx, vy} knots east/north
   * @param targets [{id, size, x, y}]
   * @param env {seaState, snowMmH, lossDb:{X,S}, iceMode, ctOwn, ctAt(x,y)}
   */
  function update(t, own, targets, env) {
    for (const band of ["X", "S"]) {
      const scan = Math.floor(t / RADAR_BANDS[band].scanS);
      if (scan === lastScan[band]) continue;
      lastScan[band] = scan;
      for (const tg of targets) {
        const dx = tg.x - own.x, dy = tg.y - own.y, R = Math.hypot(dx, dy);
        let tr = tracks.get(tg.id);
        if (!tr) {
          tr = { id: tg.id, size: tg.size, hits: [], lastHit: -Infinity, tracked: false, acquiredT: null,
            est: null, vel: { x: 0, y: 0 }, lastBand: null, fixes: [], pd: { X: 0, S: 0 }, seen: { X: false, S: false } };
          tracks.set(tg.id, tr);
        }
        tr.size = tg.size;
        if (R > RADAR_MAX_NM) { tr.pd[band] = 0; tr.seen[band] = false; continue; }
        const ct = env.ctAt ? env.ctAt(tg.x, tg.y) : 0;
        const pd = pdScan(tg.size, band, R, env, ct);
        tr.pd[band] = pd;
        const hit = rng() < pd;
        tr.seen[band] = hit;
        if (!hit) continue;
        // Noisy fix: range σ = 0.005 nm + 0.2 % R, bearing σ = beamwidth / 4.
        // Bearings are referenced to the selected heading source: its error rotates every echo (brgBiasDeg).
        const brg = Math.atan2(dx, dy) + ((env.brgBiasDeg ?? 0) + gauss() * (RADAR_BANDS[band].beamDeg / 4)) * Math.PI / 180;
        const rr = R + gauss() * (0.005 + 0.002 * R);
        const mx = own.x + rr * Math.sin(brg), my = own.y + rr * Math.cos(brg);
        tr.hits.push(t);
        tr.lastBand = band;
        tr.fixes.push({ t, x: mx, y: my });
        while (tr.fixes.length && t - tr.fixes[0].t > TRACK_WINDOW_S) tr.fixes.shift();
        fitTrack(tr, t);
        tr.lastHit = t;
      }
    }
    // Track management + CPA/TCPA.
    let growlersTracked = 0;
    for (const tr of tracks.values()) {
      tr.hits = tr.hits.filter(h => t - h <= ACQ_WINDOW_S);
      if (!tr.tracked && tr.hits.length >= ACQ_HITS) { tr.tracked = true; tr.acquiredT = t; }
      if (tr.tracked && t - tr.lastHit > LOST_S) { tr.tracked = false; tr.lostT = t; }
      if (!tr.est) continue;
      const dtH = (t - tr.estT) / 3600;
      const ex = tr.est.x + tr.vel.x * dtH, ey = tr.est.y + tr.vel.y * dtH;
      const rx = ex - own.x, ry = ey - own.y;
      const vx = tr.vel.x - own.vx, vy = tr.vel.y - own.vy;
      const v2 = vx * vx + vy * vy;
      const tc = v2 > 1e-9 ? Math.max(0, -(rx * vx + ry * vy) / v2) : 0;
      tr.pos = { x: ex, y: ey };
      tr.rangeNm = Math.hypot(rx, ry);
      tr.brg = bearingOf(rx, ry);
      tr.tcpaMin = tc * 60;
      tr.cpaNm = Math.hypot(rx + vx * tc, ry + vy * tc);
      if (tr.tracked && SMALL.has(tr.size)) growlersTracked++;
    }
    const ctOwn = env.ctOwn ?? 0;
    radar.summary = {
      bands: Object.fromEntries(["X", "S"].map(b => [b, {
        label: RADAR_BANDS[b].label,
        seaClutterNm: Math.round(seaClutterNm(b, env.seaState ?? 0, ctOwn) * 100) / 100,
        lossDb: Math.round((env.lossDb?.[b] ?? 0) * 10) / 10,
        precipFactor: Math.round(precipFactor(b, env.snowMmH ?? 0) * 100) / 100,
        growlerNm: Math.round(detRange("growler", b, env) * 100) / 100,
        bergyBitNm: Math.round(detRange("bergy_bit", b, env) * 100) / 100
      }])),
      growlerAssuredNm: assuredGrowler(env, ctOwn),
      iceMode: Boolean(env.iceMode),
      tracked: [...tracks.values()].filter(tr => tr.tracked).length,
      growlersTracked
    };
    return radar.summary;
  }

  return radar;
}

/** Least-squares line x(t), y(t) through the fixes; velocity in kn once the window spans ≥ 60 s. */
function fitTrack(tr, t) {
  const f = tr.fixes, n = f.length;
  let st = 0, sx = 0, sy = 0;
  for (const p of f) { st += p.t; sx += p.x; sy += p.y; }
  const mt = st / n, mx = sx / n, my = sy / n;
  let stt = 0, stx = 0, sty = 0;
  for (const p of f) { const d = p.t - mt; stt += d * d; stx += d * (p.x - mx); sty += d * (p.y - my); }
  const span = f[n - 1].t - f[0].t;
  const bx = span >= 60 && stt > 0 ? stx / stt : 0, by = span >= 60 && stt > 0 ? sty / stt : 0;  // nm per s
  tr.vel = { x: bx * 3600, y: by * 3600 };
  const sp = Math.hypot(tr.vel.x, tr.vel.y);
  if (sp > 3) { tr.vel.x *= 3 / sp; tr.vel.y *= 3 / sp; }
  tr.est = { x: mx + bx * (t - mt), y: my + by * (t - mt) };
  tr.estT = t;
}
