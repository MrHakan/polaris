// rules.mjs — the Polar ANS rule cycle. One function per rule; `runRules` runs them in order every 10 s, or at
// once after an event. Each rule reads the state S, may issue commands (log), raise or clear alarms, and leaves
// what later rules need on the cycle object `c`.
//
//   c.own           ice regime encountered            (R1)
//   c.pol, c.po     POLARIS evaluation and options    (R2)
//   c.ahead         look-ahead scan                   (R3)
//   c.bergs         glacial ice the ANS knows about   (R3)
//   c.ageH          age of the ice information, h     (R14)
//   c.vSafe, c.warnNm  safe speed and warning range   (R6)
//   c.nearestBerg   nearest known berg (d = nm outside its stand-off)  (R7)

import { elevatedSpeedLimit, rioLevel, sprayIcing } from "./tables.mjs";
import { polarisRio, polarisRioFromEgg } from "./eggcode.mjs";
import { bearingOf, NM_M } from "./world.mjs";
import { pointAlong } from "./route.mjs";
import { pct, r1, r2 } from "./util.mjs";
import { gyroSpeedError, safeSpeedFor, stoppingDistance, visualRange } from "./performance.mjs";
import { clearAlarm, endEpisode, log, once, setAlarm, trace } from "./journal.mjs";
import { ensureRioGrid, ownRegime, polarisOpts } from "./regimes.mjs";
import { knownBergTargets } from "./bergs.mjs";
import { selectedHeadingError, shipLat } from "./ship.mjs";
import { adoptPath, buildGrid, pathHours, replan, routeProfile, scanAhead } from "./planner.mjs";
import { buildIbGrid, escortRules, ibPlan, requestIcebreaker, startEscortReplan } from "./escort.mjs";
import { evaluatePolarCode } from "./polarcode.mjs";
import {
  APPROACH_NM, HEADING_DISC_DEG, HOLD_BEFORE_NM, HOLD_RETRY_S, IB_FOLLOW_NM, ICE_CHART_MAX_AGE_H, LOOKAHEAD_MIN,
  OWN_REGIME_NM, REPLAN_COOLDOWN_S, RULE_PERIOD_S
} from "./constants.mjs";

/** Execution order. R16 (escort) runs inside the sequence because it can change the route the later rules use. */
const SEQUENCE = [
  r1Regime, r2Polaris, r3LookAhead, r14IceInformation, r13Temperature, r11Radar, r12Heading, r6SafeSpeed,
  r7GlacialIce, r8Route, r9Pressure, escortRules, r5IceResistance, r4SpeedOrder, r10HullLoads
];

export function runRules(ctx) {
  const c = {};
  for (const rule of SEQUENCE) rule(ctx, c);
  ctx.S.profile = routeProfile(ctx);
  ctx.S.polarCode = evaluatePolarCode(ctx, c);
}

/** R1 — ice regime encountered and its automatic Egg Code. */
function r1Regime(ctx, c) {
  const { S } = ctx;
  const own = ownRegime(ctx);
  S.own = c.own = own;
  trace(ctx, "R1", `ice within ${OWN_REGIME_NM} nm of ship`, own.egg.text, own.regimeName);
  // Logged when the regime, the Ct class or the stages change (not every rounding flicker), at most every 5 min.
  const eggKey = `${own.regimeName}|${own.egg.ctText}|${own.egg.stages.map(st => st.code).join(",")}`;
  if (eggKey !== S.lastEgg && (S.t - (S.lastEggT ?? -1e9) >= 300 || own.regimeName !== S.lastEggRegime)) {
    if (S.lastEgg !== "") log(ctx, 1, "INFO", `EGG CODE (own regime, ${own.regimeName}): ${own.egg.text}`);
    S.lastEgg = eggKey; S.lastEggT = S.t; S.lastEggRegime = own.regimeName;
  }
}

/** R2 — POLARIS RIO of the regime encountered; a new level must hold for three cycles (a regime, not a cell edge). */
function r2Polaris(ctx, c) {
  const { S, iceClass } = ctx;
  const { env } = S;
  const po = c.po = polarisOpts(ctx);
  const raw = polarisRio(c.own.conc, iceClass, po);
  let pol = raw;
  if (S.lastLevel !== null && raw.level !== S.lastLevel) {
    if (S.pendingLevel === raw.level) S.pendingN++;
    else { S.pendingLevel = raw.level; S.pendingN = 1; }
    if (S.pendingN < 3) {
      pol = { ...raw, level: S.lastLevel, speedLimitKn: S.lastLevel === "ELEVATED" ? elevatedSpeedLimit(iceClass) : null, pending: raw.level };
      S.force = true;
    } else S.pendingLevel = null;
  } else S.pendingLevel = null;
  c.pol = pol;

  const tableKey = `${po.decayed}|${po.conservative}`;
  if (S.lastTableKey !== undefined && tableKey !== S.lastTableKey) {
    log(ctx, 2, "INFO", po.decayed
      ? `POLARIS: decayed-ice RIVs (Table 1.4) in use — decay confirmed by ice navigator (POLARIS 1.1.3), RIO ${raw.rio.toFixed(1)}`
      : po.conservative
        ? `POLARIS: ice types not confirmed (visibility ${env.visNm.toFixed(2)} nm) — conservative columns MFY / heavy MY (POLARIS 1.1.2), RIO ${raw.rio.toFixed(1)}`
        : `POLARIS: ice types confirmed by observation — Table ${raw.table}, RIO ${raw.rio.toFixed(1)}`);
  }
  S.lastTableKey = tableKey;
  S.polaris = { ...pol, confirmed: po.confirmed, escort: c.own.regimeName === "Icebreaker channel" };
  S.polarisChart = polarisRioFromEgg(c.own.egg, iceClass, { decayed: po.decayed });
  trace(ctx, "R2", `${iceClass}, Table ${pol.table}${pol.conservative ? ", conservative columns (no confirmed obs.)" : ""}`,
    `RIO ${pol.rio.toFixed(1)} → ${pol.level}`, pol.level === "NORMAL" ? "RIO ≥ 0" : pol.level === "ELEVATED" ? "−10 ≤ RIO < 0" : "special consideration");

  if (pol.level !== S.lastLevel) {
    log(ctx, 2, pol.level === "NORMAL" ? "INFO" : pol.level === "ELEVATED" ? "CAUTION" : "ALARM",
      `POLARIS RIO ${pol.rio.toFixed(1)} ${iceClass} Table ${pol.table}: ${pol.level === "NORMAL" ? "NORMAL OPERATION" : pol.level === "ELEVATED" ? "ELEVATED OPERATIONAL RISK" : "OPERATION SUBJECT TO SPECIAL CONSIDERATION"}`);
    if (pol.level === "ELEVATED") log(ctx, 4, "INFO", "ADDITIONAL LOOKOUT / ICE NAVIGATOR ON BRIDGE (POLARIS 1.4.1)");
    if (pol.level === "SPECIAL") {
      log(ctx, 4, "ALARM", "CALL MASTER");
      log(ctx, 4, "ALARM", "PWOM SPECIAL-CONSIDERATION PROCEDURE: reduce speed, find exit");
    }
    S.lastLevel = pol.level;
    S.levelSince = S.t;
  }
  if (pol.level === "SPECIAL") setAlarm(ctx, "POLARIS", "ALARM", `POLARIS RIO ${pol.rio.toFixed(1)} — special consideration`, 2);
  else if (pol.level === "ELEVATED") setAlarm(ctx, "POLARIS", "CAUTION", `POLARIS RIO ${pol.rio.toFixed(1)} — elevated operational risk`, 2);
  else clearAlarm(ctx, "POLARIS");
}

/** R3 — look-ahead along the active route (30-min run). */
function r3LookAhead(ctx, c) {
  const { S, ice, iceClass } = ctx;
  ensureRioGrid(ctx);
  c.bergs = knownBergTargets(ctx);
  const ahead = S.ahead = c.ahead = scanAhead(ctx, c.bergs);
  if (S.escort) {
    // Would the ship manage alone? (escort release test, without the channel)
    S.lookPathKeep = true;
    S.aheadPlain = scanAhead(ctx, c.bergs, { escort: false });
    S.lookPathKeep = false;
    S.ownPlainLevel = rioLevel(polarisRio(Array.from(ice.concAt(S.ship.x, S.ship.y)), iceClass, polarisOpts(ctx)).rio, iceClass);
  }
  trace(ctx, "R3", `look-ahead ${ahead.lengthNm} nm (${LOOKAHEAD_MIN} min run)`,
    `min RIO ${ahead.minRio ?? "—"} (${ahead.minLevel})${ahead.obstruction ? `; obstruction ${ahead.obstruction.type} at ${ahead.obstruction.distNm} nm` : ""}`,
    ahead.obstruction ? "OBSTRUCTED" : "CLEAR");
}

/** R14 — age of the ice information (PC 9.3.1). */
function r14IceInformation(ctx, c) {
  const { S } = ctx;
  const { env } = S;
  const ageH = c.ageH = env.iceChartAgeH0 + (S.t - env.iceChartT) / 3600 - (env.iceChartT > 0 ? env.iceChartAgeH0 : 0);
  S.iceChartAgeH = r1(ageH);
  if (ageH > ICE_CHART_MAX_AGE_H) setAlarm(ctx, "ICE_INFO", "CAUTION", `ICE INFORMATION ${ageH.toFixed(1)} h OLD — request update (PC 9.3.1)`, 14);
  else clearAlarm(ctx, "ICE_INFO");
}

/** R13 — air temperature against the Polar Service Temperature, and spray icing. */
function r13Temperature(ctx, c) {
  const { S, SHIP } = ctx;
  const { env } = S;
  const icing = sprayIcing(env.windKn, env.airC, env.seaC);
  const shown = c.own.ct < 3 ? icing : { ppr: 0, cls: { key: "none", label: "None (ice damps spray)", cmh: "0" } };
  S.icing = { ppr: r1(icing.ppr), cls: shown.cls.label, key: shown.cls.key, cmh: shown.cls.cmh };
  trace(ctx, "R13", `T_air ${env.airC.toFixed(1)} °C, wind ${env.windKn.toFixed(0)} kn, PST ${SHIP.pst_c} °C`, `spray icing ${S.icing.cls}`, env.airC < SHIP.pst_c ? "BELOW PST" : "OK");
  if (env.airC < SHIP.pst_c) setAlarm(ctx, "PST", "ALARM", `AIR ${env.airC.toFixed(1)} °C BELOW POLAR SERVICE TEMPERATURE ${SHIP.pst_c} °C`, 13);
  else if (env.airC < SHIP.pst_c + 5) setAlarm(ctx, "PST", "CAUTION", `AIR ${env.airC.toFixed(1)} °C within 5 °C of PST ${SHIP.pst_c} °C`, 13);
  else clearAlarm(ctx, "PST");
  if (["moderate", "heavy", "extreme"].includes(S.icing.key)) {
    setAlarm(ctx, "ICING", S.icing.key === "moderate" ? "CAUTION" : "ALARM", `SPRAY ICING ${S.icing.cls.toUpperCase()} (${S.icing.cmh}) — de-icing party, reduce speed/head sea`, 13);
  } else clearAlarm(ctx, "ICING");
}

/** R11 — Polar Code ice radar: ice mode, primary band, antenna icing. */
function r11Radar(ctx, c) {
  const { S } = ctx;
  const { env, ship: sp, radar: rs } = S;
  if (!rs) return;
  const wantIce = c.own.ct >= 1 || rs.bands.X.seaClutterNm > 0.5 || c.bergs.some(b => Math.hypot(b.x - sp.x, b.y - sp.y) < 6);
  if (wantIce !== S.iceMode) {
    S.iceMode = wantIce;
    log(ctx, 11, "INFO", wantIce ? "RADAR ICE MODE ON (scan-to-scan integration, X+S)" : "RADAR ICE MODE OFF");
  }
  let band = "X", why = "";
  const clutLim = S.band === "S" ? 0.8 : 1.0;     // hysteresis
  if (rs.bands.X.seaClutterNm > clutLim) { band = "S"; why = `sea clutter X ${rs.bands.X.seaClutterNm} nm`; }
  else if (env.snowMmH >= 1) { band = "S"; why = `snow ${env.snowMmH.toFixed(1)} mm/h`; }
  else if (S.lossDb.X > 3) { band = "S"; why = `X-band antenna icing ${S.lossDb.X.toFixed(1)} dB`; }
  if (band !== S.band) {
    S.band = band;
    log(ctx, 11, "INFO", band === "S" ? `SELECT S-BAND PRIMARY (${why})` : "SELECT X-BAND PRIMARY");
  }
  trace(ctx, "R11", `clutter X ${rs.bands.X.seaClutterNm} / S ${rs.bands.S.seaClutterNm} nm, icing ${S.lossDb.X.toFixed(1)} dB`,
    `primary ${S.band}-band, ice mode ${S.iceMode ? "ON" : "OFF"}, growler assured ${rs.growlerAssuredNm} nm`, S.heaterOk ? "heater OK" : "HEATER FAILED");
  if (!S.heaterOk && S.lossDb.X > 1) setAlarm(ctx, "ANTENNA", "ALARM", `RADAR ANTENNA ICING ${S.lossDb.X.toFixed(1)} dB — anti-icing failed (PC 9.3.2.1.3)`, 11);
  else if (S.lossDb.X > 3) setAlarm(ctx, "ANTENNA", "CAUTION", `RADAR ANTENNA ICING ${S.lossDb.X.toFixed(1)} dB`, 11);
  else clearAlarm(ctx, "ANTENNA", 11, "RADAR ANTENNA ICING CLEARED");
  if (!S.heaterOk) once(ctx, "heater-fail", 11, "ALARM", "ANTENNA HEATER FAILURE — manual de-icing of scanners, CALL MASTER");
}

/** R12 — heading sources at high latitude (PC 9.3.2.2 / 9.3.2.3). */
function r12Heading(ctx) {
  const { S } = ctx;
  const { ship: sp, heading: h } = S;
  const lat = shipLat(ctx);
  selectedHeadingError(ctx);
  const disc = h.gnssOk ? Math.abs(h.gyroErr - h.gnssErr) : 0;
  let want = h.selected;
  if (lat >= 80 && h.gnssOk) want = "gnss";
  if (disc > HEADING_DISC_DEG && h.gnssOk) want = "gnss";
  if (!h.gnssOk) want = "gyro";
  if (want !== h.selected) {
    h.selected = want;
    log(ctx, 12, "INFO", want === "gnss"
      ? `SELECT GNSS COMPASS as heading source (${disc > HEADING_DISC_DEG ? `gyro/GNSS Δ ${disc.toFixed(1)}°` : "north of 80° N, PC 9.3.2.3"})`
      : "SELECT GYRO COMPASS as heading source (GNSS compass failed)");
  }
  trace(ctx, "R12", `lat ${lat.toFixed(3)}°, gyro err ${h.gyroErr.toFixed(2)}°, GNSS cmp ${h.gnssOk ? "OK" : "FAILED"}`, `selected ${h.selected === "gnss" ? "GNSS compass" : "gyro"}`, disc > HEADING_DISC_DEG ? "DISCREPANCY" : "OK");
  if (disc > HEADING_DISC_DEG) setAlarm(ctx, "HEADING", "CAUTION", `HEADING DISCREPANCY gyro/GNSS compass ${disc.toFixed(1)}° (gyro speed error ${gyroSpeedError(sp.stw, sp.hdg, lat).toFixed(1)}° at ${lat.toFixed(2)}° N)`, 12);
  else clearAlarm(ctx, "HEADING");

  // Without a second non-magnetic source a gyro error shows only as a radar-overlay / chart mismatch; after 5 min
  // of mismatch > 2° the bridge team checks it (sun azimuth / transit) and applies a manual gyro correction.
  if (!h.gnssOk && h.selected === "gyro" && Math.abs(h.gyroErr) > 2) {
    h.mismatchS = (h.mismatchS ?? 0) + RULE_PERIOD_S;
    setAlarm(ctx, "OVERLAY", "CAUTION", `RADAR OVERLAY / CHART MISMATCH ≈ ${h.gyroErr.toFixed(0)}° — heading error suspected`, 12);
    if (h.mismatchS >= 300) {
      const corr = Math.round(h.gyroErr);
      h.manualCorr = (h.manualCorr ?? 0) + corr;
      log(ctx, 12, "INFO", `AZIMUTH CHECK: gyro error ${corr > 0 ? "+" : ""}${corr}° — APPLY MANUAL GYRO CORRECTION, steer by corrected gyro`);
      h.mismatchS = 0;
      clearAlarm(ctx, "OVERLAY");
    }
  } else { h.mismatchS = 0; clearAlarm(ctx, "OVERLAY"); }
  if (!h.gnssOk && lat >= 80) setAlarm(ctx, "GNSS_CMP", "ALARM", "GNSS COMPASS FAILED NORTH OF 80° N — PC 9.3.2.3 not met", 12);
  else if (!h.gnssOk) setAlarm(ctx, "GNSS_CMP", "CAUTION", "GNSS COMPASS FAILED — single non-magnetic heading source (PC 9.3.2.2)", 12);
  else clearAlarm(ctx, "GNSS_CMP");
}

/** R6 — safe speed: stop within the range at which a growler is assuredly detected, by radar or by the lookout. */
function r6SafeSpeed(ctx, c) {
  const { S, vPlan } = ctx;
  const { env, ship: sp, radar: rs } = S;
  const ct = c.own.ct;
  const radarNm = rs ? rs.growlerAssuredNm : 0;
  const visualNm = 0.9 * visualRange("growler", env.visNm, env.seaState);
  const warnNm = c.warnNm = Math.max(radarNm, visualNm);
  S.vSafeHist.push(Math.max(2, safeSpeedFor(warnNm, ct)));
  if (S.vSafeHist.length > 6) S.vSafeHist.shift();
  const vSafe = c.vSafe = Math.min(...S.vSafeHist);          // lowest of the last minute (no 0.5 kn flicker)
  S.safe = { vSafe: r2(vSafe), radarNm: r2(radarNm), visualNm: r2(visualNm), warnNm: r2(warnNm), stopNm: r2(stoppingDistance(sp.stw, ct)) };
  trace(ctx, "R6", `growler: radar ${r2(radarNm)} nm, visual ${r2(visualNm)} nm`, `safe speed ${vSafe.toFixed(1)} kn (stop ${S.safe.stopNm} nm at ${sp.stw.toFixed(1)} kn)`, vSafe < vPlan ? "LIMITS SPEED" : "NOT LIMITING");
}

/** R7 — glacial ice (POLARIS 1.7): new targets from radar and lookout, stand-off, CPA of tracked targets. */
function r7GlacialIce(ctx, c) {
  const { S, radar } = ctx;
  const { env, ship: sp } = S;
  // Unreported ice becomes known when the ARPA tracks it, or after 20 s of continuous sighting by the lookout.
  for (const b of S.bergs) {
    if (b.known) continue;
    const dvis = Math.hypot(b.x - sp.x, b.y - sp.y);
    const tr = radar.tracks.get(b.id);
    b.visS = dvis < visualRange(b.size, env.visNm, env.seaState) ? (b.visS ?? 0) + RULE_PERIOD_S : 0;
    const where = `${b.label} ${b.id} ${dvis.toFixed(2)} nm brg ${Math.round(bearingOf(b.x - sp.x, b.y - sp.y))}°`;
    if (tr?.tracked) {
      b.known = true; S.force = true;
      log(ctx, 7, "INFO", `NEW TARGET ACQUIRED (radar ${tr.lastBand}-band): ${where} — REPORT TO SCC / ice service`);
    } else if (b.visS >= 20) {
      b.known = true; b.seenVisual = true; S.force = true;
      log(ctx, 7, "CAUTION", `LOOKOUT REPORTS ${where} (not on radar)`);
    }
  }

  let nearest = null;
  for (const b of c.bergs) {
    const d = Math.hypot(b.x - sp.x, b.y - sp.y) - b.rNm;
    if (!nearest || d < nearest.d) nearest = { ...b, d };
  }
  c.nearestBerg = nearest;
  if (c.bergs.some(b => Math.hypot(b.x - sp.x, b.y - sp.y) < 5)) {
    once(ctx, "glacial", 7, "CAUTION", "GLACIAL ICE IN AREA — stand-off per PWOM, radar ice mode, lookout (POLARIS 1.7)");
  } else endEpisode(ctx, "glacial");

  let worst = null;
  const prev = S.alarms.get("CPA");
  for (const tr of radar.tracks.values()) {
    if (!tr.tracked) continue;
    const b = S.bergs.find(x => x.id === tr.id);
    if (!b) continue;                                   // vessels (icebreaker) are not glacial ice
    // Hysteresis: an active CPA alarm clears only beyond stand-off + 0.1 nm or TCPA > 35 min.
    const hyst = prev?.id === tr.id ? 0.1 : 0;
    const so = b.standoffNm + (b.len / 2) / NM_M;
    // Does the route ahead pass inside the stand-off of the berg's predicted position?
    let pathMin = Infinity;
    const v = Math.max(sp.sog, 2);
    S.lookPath.forEach((p, k) => {
      const th = (k * 0.1) / v;
      pathMin = Math.min(pathMin, Math.hypot(p.x - (tr.pos.x + tr.vel.x * th), p.y - (tr.pos.y + tr.vel.y * th)));
    });
    if (tr.tcpaMin < 30 + hyst * 50 && tr.cpaNm < so + hyst && pathMin < so + hyst && !b.hit) {
      if (!worst || tr.tcpaMin < worst.tcpa) worst = { id: tr.id, cpa: tr.cpaNm, tcpa: tr.tcpaMin, label: b.label, so };
    }
  }
  if (worst) {
    setAlarm(ctx, "CPA", "CAUTION", `${worst.label} ${worst.id}: CPA ${worst.cpa.toFixed(2)} nm < stand-off ${worst.so.toFixed(2)} nm, TCPA ${worst.tcpa.toFixed(1)} min`, 7);
    S.alarms.get("CPA").id = worst.id;
  } else clearAlarm(ctx, "CPA");
  trace(ctx, "R7", `${c.bergs.length} known/tracked ice targets`, nearest ? `nearest ${nearest.label} ${nearest.id}: ${Math.max(0, nearest.d).toFixed(2)} nm outside stand-off` : "none", worst ? "CPA < STAND-OFF" : "CLEAR");
}

/** R8 — route: re-plan around obstructions, avoid elevated-risk ice where it is cheap, hold when nothing is free. */
function r8Route(ctx, c) {
  const { S } = ctx;
  const obs = c.ahead.obstruction;
  if (S.escort) routeUnderEscort(ctx, c, obs);
  else if (obs && !S.arrived) routeAround(ctx, c, obs);
  else keepRoute(ctx, c);

  // Stop short of an obstruction that has no way round.
  if (S.noPathAhead && !S.escort) {
    const o = scanAhead(ctx, c.bergs).obstruction;
    if (o && o.distNm <= HOLD_BEFORE_NM && !S.hold) {
      S.hold = o.text; S.holdT = S.t;
      log(ctx, 8, "ALARM", `HOLD POSITION ${o.distNm} nm before ${o.type} — STOP ENGINES, await icebreaker / improvement`);
      log(ctx, 8, "ALARM", "CALL MASTER");
      log(ctx, 8, "ALARM", "INFORM SCC");
      setAlarm(ctx, "HOLD", "ALARM", `HOLD: no safe route (${o.text})`, 8);
    }
  }
  if (S.hold && S.t - S.holdT >= HOLD_RETRY_S && (S.t - S.holdT) % HOLD_RETRY_S < RULE_PERIOD_S) {
    S.replanT = -Infinity; S.lastObsKey = null;   // retry on the next cycle
  }
}

/** Under escort the icebreaker plans; an obstruction in the channel ahead makes her re-plan. */
function routeUnderEscort(ctx, c, obs) {
  const { S } = ctx;
  if (obs && S.t - S.replanT >= REPLAN_COOLDOWN_S) {
    S.replanT = S.t;
    const grid = buildIbGrid(ctx, c.bergs);
    const route = ibPlan(ctx, grid, S.ship, S.path[S.path.length - 1]);
    if (route) startEscortReplan(ctx, route, grid, obs);
    else once(ctx, `escort-stop|${obs.type}`, 16, "ALARM", `ESCORT STOPPED: ${obs.text} — icebreaker and ship hold`);
  }
  trace(ctx, "R8", "escort route (icebreaker)", obs ? `obstruction ${obs.type} at ${obs.distNm} nm` : "clear", obs ? "ESCORT RE-PLAN" : "FOLLOW");
}

function routeAround(ctx, c, obs) {
  const { S } = ctx;
  const key = `${obs.type}|${obs.id ?? ""}`;
  if (S.t - S.replanT < REPLAN_COOLDOWN_S && key === S.lastObsKey) {
    trace(ctx, "R8", `obstruction ${obs.type} at ${obs.distNm} nm`, "re-plan cooldown", "WAIT");
    return;
  }
  S.replanT = S.t; S.lastObsKey = key;
  const res = replan(ctx, obs, c.bergs);
  trace(ctx, "R8", `obstruction ${obs.type} at ${obs.distNm} nm (${obs.text})`, res ? `A* detour ${res.detourNm} nm` : "no route", res ? "REROUTE" : "NO PATH");
  if (!res) {
    S.noPathAhead = obs;
    once(ctx, `nopath|${key}`, 8, "ALARM", `NO SAFE ROUTE around ${obs.type} (${obs.text}) — CALL MASTER, INFORM SCC, REQUEST ICEBREAKER ASSISTANCE`);
    requestIcebreaker(ctx, `no safe route: ${obs.text}`, 8);
    return;
  }
  adoptPath(ctx, res, `${obs.type} ${obs.distNm} nm ahead (${obs.text})`, 8);
  S.noPathAhead = null;
  if (S.hold) { log(ctx, 8, "INFO", "RESUME PASSAGE"); S.hold = null; clearAlarm(ctx, "HOLD"); }
  S.ahead = scanAhead(ctx, c.bergs);
}

/** Route clear: once per episode, try to avoid an elevated-risk regime ahead (POLARIS 1.4.5). */
function keepRoute(ctx, c) {
  const { S } = ctx;
  const { ahead } = c, sp = S.ship;
  S.noPathAhead = null;
  trace(ctx, "R8", "active route", "clear", "KEEP ROUTE");
  if (ahead.firstElevatedNm !== null) S.elevatedSeenT = S.t;
  if (ahead.firstElevatedNm !== null && ahead.firstElevatedNm > 0.3 && !S.elevatedTried && S.polaris.level === "NORMAL") {
    S.elevatedTried = true;
    const p = pointAlong(S.path, S.pathAlong + ahead.firstElevatedNm);
    const res = replan(ctx, { x: p.x, y: p.y, type: "ELEVATED" }, c.bergs, { blockElevated: true });
    if (res) {
      const grid = buildGrid(ctx, c.bergs);          // compare both routes on the normal (unblocked) cost grid
      const direct = pathHours(ctx, grid, [{ x: sp.x, y: sp.y }, ...S.path.slice(S.pathSeg + 1)]);
      const alt = pathHours(ctx, grid, res.path);
      if (alt <= 1.25 * direct) adoptPath(ctx, res, `avoid elevated-risk ice ${ahead.firstElevatedNm} nm ahead (POLARIS 1.4.5, ${pct(alt / direct - 1)} time)`, 8);
      else log(ctx, 8, "INFO", `ELEVATED-RISK ICE AHEAD: detour ${pct(alt / direct - 1)} time — proceed at Table 1.2 speed`);
    }
  }
  if (ahead.firstElevatedNm === null && S.t - (S.elevatedSeenT ?? -1e9) > 120) S.elevatedTried = false;
}

/** R9 — ice pressure at the ship and besetting. */
function r9Pressure(ctx, c) {
  const { S } = ctx;
  const { own } = c, sp = S.ship;
  if (sp.beset) {
    setAlarm(ctx, "BESET", "ALARM", `BESET IN ICE (attainable ${sp.vAtt.toFixed(1)} kn, pressure ${own.pressureLabel.toLowerCase()})`, 9);
    if (once(ctx, "beset", 9, "ALARM", "BESET — STOP ENGINES (protect propeller/rudder), CALL MASTER, INFORM SCC, REQUEST ICEBREAKER ASSISTANCE")) requestIcebreaker(ctx, "ship beset", 9);
  } else if (S.alarms.has("BESET")) {
    clearAlarm(ctx, "BESET", 9, "FREED FROM BESETTING — resume passage");
    endEpisode(ctx, "beset");
  }
  if (own.pressure >= 2) setAlarm(ctx, "PRESSURE", "ALARM", `ICE PRESSURE ${own.pressureLabel.toUpperCase()} at ship`, 9);
  else if (own.pressure === 1) setAlarm(ctx, "PRESSURE", "CAUTION", "ICE PRESSURE SLIGHT at ship", 9);
  else clearAlarm(ctx, "PRESSURE");
  trace(ctx, "R9", `pressure ${own.pressureLabel}, attainable ${sp.vAtt.toFixed(1)} kn`, sp.beset ? "BESET" : "free", sp.beset ? "BESET" : "OK");
}

/** R5 — ice resistance: attainable speed from the h–v curve of the ice class. */
function r5IceResistance(ctx, c) {
  const { S } = ctx;
  const { own } = c, v = S.ship.vAtt;
  if (v < 3 && !S.arrived) {
    once(ctx, "heavyice", 5, "CAUTION", `HEAVY ICE: equivalent ${own.hEq.toFixed(2)} m, attainable ${v.toFixed(1)} kn — full power, ramming mode if needed`);
  } else if (v > 4) endEpisode(ctx, "heavyice");
  trace(ctx, "R5", `h_eq ${own.hEq.toFixed(2)} m (Ct ${own.ct.toFixed(1)}, ridged ${own.ridged}/10, sail ${own.sail} m)`, `attainable ${v.toFixed(1)} kn`, v < 3 ? "HEAVY ICE" : "OK");
}

/** R4 — speed order: the lowest of plan, POLARIS limit, safe speed and berg caution. */
function r4SpeedOrder(ctx, c) {
  const { S, iceClass, vPlan } = ctx;
  const { pol, ahead, nearestBerg, vSafe, warnNm } = c, sp = S.ship;
  const reasons = [];
  let vCap = vPlan, binding = null;
  const limits = { plan: vPlan, polaris: null, special: null, safe: r1(vSafe), berg: null };
  const lim = elevatedSpeedLimit(iceClass);
  if (pol.level === "ELEVATED" || (ahead.firstElevatedNm !== null && ahead.firstElevatedNm <= APPROACH_NM)) {
    limits.polaris = lim;
    if (lim < vCap) { vCap = lim; binding = "polaris"; reasons.push(`POLARIS elevated risk, Table 1.2 ${iceClass} ${lim} kn`); }
  }
  if (pol.level === "SPECIAL" || (ahead.firstSpecialNm !== null && ahead.firstSpecialNm <= APPROACH_NM && !ahead.obstruction)) {
    limits.special = 3;
    if (3 < vCap) { vCap = 3; binding = "special"; reasons.push("POLARIS special consideration: minimum safe speed"); }
  }
  // 1-kn dead band below plan speed: a safe speed hovering at plan speed does not toggle the order.
  if (vSafe < vCap && vSafe < vPlan - 1) { vCap = vSafe; binding = "safe"; reasons.push(`safe speed: growler detection ${r2(warnNm)} nm`); }
  if (nearestBerg && nearestBerg.d < 0.3) {
    limits.berg = 4;
    if (4 < vCap) { vCap = 4; binding = "berg"; reasons.push(`${nearestBerg.label} ${nearestBerg.id} close (stand-off)`); }
  }
  if (S.escort) reasons.push(`escort: follow ${S.ib.name} at ${IB_FOLLOW_NM} nm`);
  if (S.hold || S.arrived) { vCap = 0; binding = S.arrived ? "arrived" : "hold"; reasons.push(S.arrived ? "arrived" : "hold"); }
  let vOrder = Math.max(0, Math.floor(vCap / 0.5 + 1e-9) * 0.5);
  // Reductions at once; an increase only after the higher cap has held ≥ 60 s and is ≥ 1 kn up (or back to plan
  // speed / leaving a hold).
  if (vOrder > sp.vOrder) {
    if (S.upSince === null || S.upSince === undefined) S.upSince = S.t;
    const held = S.t - S.upSince >= 60;
    if (!(held && (vOrder - sp.vOrder >= 1 || vOrder >= vPlan)) && sp.vOrder > 0) vOrder = sp.vOrder;
  } else S.upSince = null;
  if (Math.abs(vOrder - sp.vOrder) > 1e-9) {
    S.upSince = null;
    log(ctx, 4, "INFO", `SET SPEED ${vOrder.toFixed(1)} kn${reasons.length ? ` (${reasons.join("; ")})` : " (passage plan)"}`);
    sp.vOrder = vOrder;
  }
  S.speedReasons = reasons;
  S.speedLimits = { ...limits, binding };
  S.nearestBerg = nearestBerg ? { id: nearestBerg.id, label: nearestBerg.label, outsideNm: r2(nearestBerg.d) } : null;
  trace(ctx, "R4", `plan ${vPlan} kn, POLARIS ${pol.level}${pol.speedLimitKn ? ` limit ${pol.speedLimitKn} kn` : ""}, safe ${vSafe.toFixed(1)} kn`, `order ${vOrder.toFixed(1)} kn`, reasons[0] ?? "PLAN SPEED");
}

/** R10 — hull ice loads: speed above the POLARIS limit in elevated or special ice. */
function r10HullLoads(ctx, c) {
  const { S, SHIP, iceClass, vPlan } = ctx;
  const { pol } = c, sp = S.ship;
  const lim = pol.level === "ELEVATED" ? elevatedSpeedLimit(iceClass) : 3;
  const grace = (vPlan - lim) / SHIP.decel_kn_min * 60 + 30;     // time to slow down after entering
  if ((pol.level === "ELEVATED" || pol.level === "SPECIAL") && sp.stw > lim + 0.5 && S.t - S.levelSince > grace) {
    setAlarm(ctx, "ICE_LOAD", "ALARM", `SPEED ${sp.stw.toFixed(1)} kn ABOVE POLARIS LIMIT ${lim} kn — hull ice load`, 10);
  } else clearAlarm(ctx, "ICE_LOAD");
}
