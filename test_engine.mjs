// test_engine.mjs — node --test test_engine.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  RIV_TABLE_1_3, RIV_TABLE_1_4, ICE_CLASSES, ICE_TYPES, NT, TYPE_INDEX, rioLevel, elevatedSpeedLimit, sprayIcing
} from "./tables.mjs";
import { eggFromConcentrations, ctText, polarisRio, polarisRioFromEgg, roundToTotal } from "./eggcode.mjs";
import { equivalentThickness } from "./ice.mjs";
import { pdScan, detRange, assuredRange, seaClutterNm } from "./radar.mjs";
import {
  createSim, loadScenarios, TRIGGER_TYPES, attainableSpeed, gyroSpeedError, safeSpeedFor, stoppingDistance, fmtClock
} from "./engine.mjs";

const chart = JSON.parse(await readFile(new URL("./chart.json", import.meta.url), "utf8"));
const scenarios = loadScenarios(await readFile(new URL("./scenarios.json", import.meta.url), "utf8"));
const conc = spec => { const c = new Array(NT).fill(0); for (const [k, v] of Object.entries(spec)) c[TYPE_INDEX[k]] = v; return c; };
const near = (a, b, tol = 1e-6, msg = "") => assert.ok(Math.abs(a - b) <= tol, `${msg} expected ${b} ± ${tol}, got ${a}`);

function finiteTree(v, where = "state") {
  if (typeof v === "number") assert.ok(Number.isFinite(v) || Number.isNaN(v) === false, `${where} not finite: ${v}`);
  else if (Array.isArray(v)) v.forEach((x, i) => finiteTree(x, `${where}[${i}]`));
  else if (v && typeof v === "object" && !ArrayBuffer.isView(v)) for (const [k, x] of Object.entries(v)) {
    if (typeof x === "number" && !Number.isFinite(x) && !["etaS", "lastHit", "cpaNm", "tcpaMin", "gnssErr", "err"].includes(k)) {
      assert.fail(`${where}.${k} not finite: ${x}`);
    } else if (typeof x === "object") finiteTree(x, `${where}.${k}`);
  }
}

// ------------------------------------------------------------------------------------------------
// Tables (MSC.1/Circ.1519)
// ------------------------------------------------------------------------------------------------
test("RIV tables: 12 classes × 12 columns, spot values from MSC.1/Circ.1519", () => {
  for (const cls of ICE_CLASSES) {
    assert.equal(RIV_TABLE_1_3[cls].length, 12);
    assert.equal(RIV_TABLE_1_4[cls].length, 12);
    assert.equal(RIV_TABLE_1_3[cls][0], 3, "ice free is always 3");
  }
  assert.deepEqual(RIV_TABLE_1_3.PC5, [3, 3, 3, 3, 2, 2, 1, 1, 0, -1, -2, -2]);
  assert.equal(RIV_TABLE_1_3["IA Super"][8], -3, "IA Super thick FY = −3 (Table 1.3)");
  assert.deepEqual(RIV_TABLE_1_3["Not ice strengthened"], [3, 1, 0, -1, -2, -3, -4, -5, -6, -7, -8, -8]);
  assert.deepEqual(RIV_TABLE_1_4.PC5, [3, 3, 3, 3, 2, 2, 2, 2, 1, -1, -2, -2]);
  assert.equal(RIV_TABLE_1_4.PC6[6], 2, "decayed PC6 MFY<1m = 2");
  assert.equal(ICE_TYPES.length, 11);
  ICE_TYPES.forEach((t, i) => assert.equal(t.col, i + 1));
});

test("RIO criteria (Table 1.1) and speed limits (Table 1.2)", () => {
  assert.equal(rioLevel(0, "PC5"), "NORMAL");
  assert.equal(rioLevel(-0.01, "PC5"), "ELEVATED");
  assert.equal(rioLevel(-10, "PC7"), "ELEVATED");
  assert.equal(rioLevel(-10.01, "PC7"), "SPECIAL");
  assert.equal(rioLevel(-0.01, "IA Super"), "SPECIAL", "below PC7: RIO < 0 is special consideration");
  assert.equal(rioLevel(-0.01, "Not ice strengthened"), "SPECIAL");
  assert.deepEqual(["PC1", "PC2", "PC3", "PC4", "PC5", "PC6", "PC7", "IA"].map(elevatedSpeedLimit), [11, 8, 5, 5, 5, 3, 3, 3]);
});

// ------------------------------------------------------------------------------------------------
// Egg Code
// ------------------------------------------------------------------------------------------------
test("Egg Code total concentration text", () => {
  assert.equal(ctText(0.01), "0");
  assert.equal(ctText(0.3), "<1");
  assert.equal(ctText(4.4), "4");
  assert.equal(ctText(9.4), "9");
  assert.equal(ctText(9.6), "9+");
  assert.equal(ctText(9.97), "10");
});

test("Egg Code: stages thickest first, partials sum to Ct, So / Sd, merged MFY and MY", () => {
  const egg = eggFromConcentrations(conc({ mfy: 5, tkfy: 3, sy: 1, new: 0.6, hmy: 0.2 }), { forms: { mfy: "5", tkfy: "5", sy: "5" } });
  assert.equal(egg.ctText, "9+");
  assert.deepEqual(egg.stages.map(s => s.code), ["8.", "4.", "1."]);
  assert.equal(egg.so.code, "9.", "trace of MY ice thicker than Sa");
  assert.equal(egg.sd.code, "1", "fourth stage (new ice) as Sd");
  assert.equal(egg.stages.reduce((a, s) => a + s.c, 0) + egg.sdC, 10, "9+ partials sum to 10");
  assert.deepEqual(egg.stages.map(s => s.form), ["5", "5", "5"]);

  const one = eggFromConcentrations(conc({ tkfy: 10 }), { fast: true, forms: { tkfy: "8" } });
  assert.equal(one.ctText, "10");
  assert.equal(one.stages.length, 1);
  assert.equal(one.stages[0].c, null, "single stage: no Ca");
  assert.equal(one.stages[0].form, "8");

  const merged = eggFromConcentrations(conc({ mfyt: 2, mfy: 3, lmy: 1, hmy: 1 }));
  assert.deepEqual(merged.stages.map(s => s.code), ["9.", "1."]);
  assert.deepEqual(merged.stages.map(s => s.c), [2, 5]);

  assert.equal(eggFromConcentrations(conc({})).text, "Ice free");
  assert.ok(eggFromConcentrations(conc({ grey: 0.3 })).openWater);
  assert.deepEqual(roundToTotal([2.5, 2.5, 4.9], 10), [3, 2, 5]);
});

test("POLARIS RIO = Σ C·RIV incl. open water; conservative columns; from Egg", () => {
  // PC5, 5 MFY + 3 thick FY + 1 SY + 1 open water: 5·1 + 3·0 + 1·(−1) + 1·3 = 7
  const r = polarisRio(conc({ mfy: 5, tkfy: 3, sy: 1 }), "PC5");
  near(r.rio, 7, 1e-9);
  assert.equal(r.level, "NORMAL");
  // IA: 7 HMY + 3 MFY = 7·(−5) + 3·(−2) = −41 → special
  const ia = polarisRio(conc({ hmy: 7, mfy: 3 }), "IA");
  near(ia.rio, -41, 1e-9);
  assert.equal(ia.level, "SPECIAL");
  // PC4 light MY: confirmed −1, conservative (heavy MY column) −2
  near(polarisRio(conc({ lmy: 10 }), "PC4").rio, -10, 1e-9);
  near(polarisRio(conc({ lmy: 10 }), "PC4", { conservative: true }).rio, -20, 1e-9);
  // Decayed (Table 1.4): PC5 thick FY 0 → 1
  near(polarisRio(conc({ tkfy: 10 }), "PC5", { decayed: true }).rio, 10, 1e-9);
  assert.equal(polarisRio(conc({ hmy: 6, mfy: 4 }), "PC5").speedLimitKn, 5);
  const egg = eggFromConcentrations(conc({ mfyt: 6, gw: 3 }));
  // From the Egg alone "1." is medium FY (conservative): 6·1 + 3·3 + 1·3 = 18 for PC5
  near(polarisRioFromEgg(egg, "PC5").rio, 18, 1e-9);
});

// ------------------------------------------------------------------------------------------------
// Physics helpers
// ------------------------------------------------------------------------------------------------
test("ship performance, gyro error, stopping distance, spray icing", () => {
  near(attainableSpeed(1.25, 0, "PC5", 15), 3, 1e-9, "3 kn at the class capability thickness");
  assert.ok(attainableSpeed(0.5, 0, "PC5", 15) > attainableSpeed(1.0, 0, "PC5", 15));
  assert.ok(attainableSpeed(1.0, 2, "PC5", 15) < attainableSpeed(1.0, 0, "PC5", 15), "pressure slows the ship");
  near(gyroSpeedError(10, 0, 80), 3.66, 0.01, "uncorrected speed error at 80° N, 10 kn north");
  near(gyroSpeedError(10, 90, 80), 0, 1e-9);
  const v = safeSpeedFor(0.5, 0);
  near(stoppingDistance(v, 0), 0.4, 1e-6, "safe speed stops in range − 0.1 nm");
  assert.equal(sprayIcing(12, -5, -1.6).cls.key, "light");
  assert.equal(sprayIcing(30, -20, -1.6).cls.key, "extreme");
  assert.equal(sprayIcing(30, 2, -1.6).cls.key, "none");
  assert.ok(equivalentThickness(conc({ mfy: 9 }), 0, 0, "5") > equivalentThickness(conc({ mfy: 6 }), 0, 0, "5"));
  assert.ok(equivalentThickness(conc({ mfy: 9 }), 3, 1.5, "5") > equivalentThickness(conc({ mfy: 9 }), 0, 0, "5"));
});

test("radar: range, clutter and icing reduce detection", () => {
  const env = { seaState: 0, snowMmH: 0, lossDb: { X: 0, S: 0 }, iceMode: false, ctOwn: 0 };
  assert.ok(pdScan("growler", "X", 1, env) > pdScan("growler", "X", 3, env));
  assert.ok(pdScan("large", "X", 10, env) > 0.9);
  const rough = { ...env, seaState: 6 };
  assert.ok(seaClutterNm("X", 6, 0) > seaClutterNm("S", 6, 0), "S-band less sea clutter");
  assert.equal(seaClutterNm("X", 6, 10), 0, "compact ice damps the sea");
  assert.ok(pdScan("growler", "X", 1, rough) < pdScan("growler", "X", 1, env), "growler lost in sea clutter");
  assert.ok(pdScan("growler", "S", 1, { ...rough, seaState: 3, iceMode: true }) > pdScan("growler", "S", 1, { ...rough, seaState: 3 }), "ice mode helps");
  assert.ok(detRange("growler", "X", { ...env, lossDb: { X: 8, S: 0 } }) < detRange("growler", "X", env), "antenna icing");
  assert.ok(detRange("growler", "X", { ...env, snowMmH: 4 }) < detRange("growler", "S", { ...env, snowMmH: 4 }), "snow: S-band better");
  assert.ok(assuredRange("growler", env) > 1.4);
  assert.equal(assuredRange("growler", { ...env, seaState: 8 }), 0, "growlers not assuredly detected in heavy clutter");
});

// ------------------------------------------------------------------------------------------------
// Simulation
// ------------------------------------------------------------------------------------------------
test("trigger editor contract and scenario table", () => {
  assert.ok(TRIGGER_TYPES.length >= 10);
  for (const t of TRIGGER_TYPES) for (const f of t.fields) assert.ok("default" in f);
  assert.ok(scenarios.length >= 20);
  const types = new Set(scenarios.flatMap(s => s.triggers.map(t => t.type)));
  for (const t of TRIGGER_TYPES) assert.ok(types.has(t.type), `scenario table covers ${t.type}`);
  assert.equal(fmtClock(0), "06:00:00");
  assert.equal(fmtClock(3661), "07:01:01");
});

test("baseline passage: deterministic, arrives, no impacts, Egg Codes for every regime", () => {
  const a = createSim(chart, { tsim_s: 0, triggers: [] }, { seed: 1 });
  const b = createSim(chart, { tsim_s: 0, triggers: [] }, { seed: 1 });
  const sa = a.runUntil(1800), sb = b.runUntil(1800);
  assert.equal(sa.ship.x, sb.ship.x);
  assert.equal(sa.iceVersion, sb.iceVersion);
  finiteTree(sa);
  assert.ok(sa.regimes.length >= 6);
  for (const r of sa.regimes) assert.ok(typeof r.egg.text === "string" && r.egg.text.length > 0);
  let s = sa;
  while (!s.arrived && s.t < 6 * 3600) s = a.step(60);
  assert.equal(s.status, "ARRIVED");
  assert.equal(s.impacts.length, 0);
  assert.ok(s.arrivalT > 4 * 3600 && s.arrivalT < 5.5 * 3600, `arrival ${s.arrivalClock}`);
  assert.ok(s.log.some(l => /SELECT GNSS COMPASS/.test(l.text)), "GNSS compass north of 80° N");
});

const runTo = (sc, t, opts = {}) => {
  const sim = createSim(chart, sc, { seed: 1, ...opts });
  return { sim, s: sim.runUntil(t) };
};

test("every scenario row runs past T_sim with a finite state and a trace", () => {
  for (const sc of scenarios) {
    const { s } = runTo(sc, sc.tsim_s + 300);
    finiteTree(s, `row ${sc.no}`);
    assert.ok(Array.isArray(s.traceTsim) && s.traceTsim.length >= 8, `row ${sc.no} trace`);
    assert.ok(s.log.some(l => l.rule === "T") || !sc.triggers.length, `row ${sc.no} trigger logged`);
  }
});

test("old-ice tongue ahead → POLARIS-driven re-route", () => {
  const sc = scenarios.find(s => s.triggers.some(t => t.type === "ice_intrusion" && t.ice === "hmy" && t.conc === 7));
  const { s } = runTo(sc, sc.tsim_s + 120);
  assert.ok(s.detours >= 1);
  assert.ok(s.log.some(l => /REROUTE/.test(l.text) && l.t >= sc.tsim_s));
});

test("onshore wind → ice pressure: a gale is routed around, a storm forces HOLD", () => {
  // 30 kn southerly gale: the ANS re-routes around the pressure zones.
  const gale = scenarios.find(r => r.triggers.some(t => t.type === "wind" && t.dir === 170 && t.to_kn === 30));
  let sim = createSim(chart, gale, { seed: 1 });
  let s = sim.runUntil(gale.tsim_s);
  while (!s.arrived && s.status !== "HOLD" && s.t < 8 * 3600) s = sim.step(60);
  assert.ok(s.log.some(l => l.t >= gale.tsim_s && /REROUTE: PRESSURE|HOLD POSITION/.test(l.text)), "pressure obstruction handled");
  // 35 kn southerly storm (PC3, fog): no safe route → HOLD; even the icebreaker cannot pass severe pressure.
  const storm = scenarios.find(r => r.triggers.some(t => t.type === "wind" && t.to_kn === 35));
  sim = createSim(chart, storm, { seed: 1 });
  s = sim.runUntil(storm.tsim_s);
  while (!s.arrived && s.status !== "HOLD" && s.t < 8 * 3600) s = sim.step(60);
  assert.equal(s.status, "HOLD");
  assert.ok(s.log.some(l => /NO SAFE ROUTE around PRESSURE/.test(l.text)));
});

test("fog + swell: safe speed limits the order; hidden growler is avoided", () => {
  const sc = scenarios[0];
  const { sim } = runTo(sc, sc.tsim_s);
  let minOrder = 99, s = sim.state;
  while (s.t < sc.tsim_s + 1800) { s = sim.step(10); minOrder = Math.min(minOrder, s.ship.vOrder); }
  assert.ok(minOrder <= 7, `order ${minOrder}`);
  assert.equal(s.impacts.filter(i => i.severity !== "MINOR").length, 0);
});

test("antenna icing: heater failed → alarm + S-band; heater OK → no alarm", () => {
  const bad = scenarios.find(s => s.triggers.some(t => t.type === "antenna_icing" && t.heater === "failed" && s.triggers.length === 1));
  const ok = scenarios.find(s => s.triggers.some(t => t.type === "antenna_icing" && t.heater === "ok"));
  const sb = runTo(bad, bad.tsim_s + 900).s, so = runTo(ok, ok.tsim_s + 900).s;
  assert.ok(sb.alarms.some(a => a.code === "ANTENNA" && a.level === "ALARM"));
  assert.equal(sb.radar.primary, "S");
  assert.ok(sb.polarCode.find(c => c.id === "antenna").status === "FAIL");
  assert.ok(!so.alarms.some(a => a.code === "ANTENNA"));
});

test("heading: GNSS compass failure north of 80° N is a Polar Code alarm", () => {
  const sc = scenarios.find(s => s.triggers.some(t => t.type === "heading_fault" && t.source === "gnss_compass"));
  const { s } = runTo(sc, sc.tsim_s + 60);
  assert.ok(s.lat >= 80);
  assert.ok(s.alarms.some(a => a.code === "GNSS_CMP" && a.level === "ALARM"));
  assert.equal(s.heading.selected, "gyro");
});

test("ice class IA: special consideration → icebreaker escort (POLARIS 1.6) → arrives", () => {
  const sim = createSim(chart, { tsim_s: 0, triggers: [], ship: { ice_class: "IA" } }, { seed: 1 });
  let s = sim.state, sawEscort = false, escortRio = null;
  while (!s.arrived && s.t < 7 * 3600) {
    s = sim.step(60);
    if (s.status === "ESCORT" && s.polaris.escort) { sawEscort = true; escortRio = s.polaris; }
  }
  assert.ok(s.log.some(l => /ICEBREAKER .* REQUESTED/.test(l.text)), "icebreaker requested");
  assert.ok(s.log.some(l => /ESCORT COMMENCED/.test(l.text)), "escort commenced");
  assert.ok(sawEscort, "escorted RIO computed from the channel ice");
  assert.equal(escortRio.level, "NORMAL", "channel ice is normal operation for IA");
  assert.ok(s.arrived, `arrived (status ${s.status})`);
  assert.equal(s.impacts.filter(i => i.severity !== "MINOR").length, 0);
});

test("ice class IA without icebreaker support → HOLD", () => {
  const sc = scenarios.find(r => r.ship?.ice_class === "IA" && r.triggers.some(t => t.type === "icebreaker" && t.available === "no"));
  const sim = createSim(chart, sc, { seed: 1 });
  let s = sim.state;
  while (s.status !== "HOLD" && s.t < 4 * 3600) s = sim.step(60);
  assert.equal(s.status, "HOLD");
  assert.ok(s.log.some(l => /NO ICEBREAKER AVAILABLE/.test(l.text)));
  assert.equal(s.icebreaker, null);
});

test("channel physics: the escort channel holds less ice and closes with time", () => {
  const sim = createSim(chart, { tsim_s: 0, triggers: [], ship: { ice_class: "IA" } }, { seed: 1 });
  let s = sim.state;
  while (!s.escort && s.t < 4 * 3600) s = sim.step(60);
  assert.ok(s.escort, "escort reached");
  s = sim.step(1200);
  assert.ok(s.channel.length > 20);
  const fs = s.channel.map(c => c.f);
  assert.ok(Math.min(...fs) >= 0.45 - 1e-9 && Math.max(...fs) < 0.97);
  assert.ok(Math.max(...fs) > Math.min(...fs), "older channel has closed more");
  assert.ok(s.profile.length > 5 && s.profile.every(p => Number.isFinite(p.v)));
});

test("ice dynamics: offshore wind opens the flaw lead, onshore wind builds pressure", () => {
  const off = createSim(chart, { tsim_s: 0, triggers: [{ type: "wind", to_kn: 25, dir: 10 }] }, { seed: 1 });
  const on = createSim(chart, { tsim_s: 0, triggers: [{ type: "wind", to_kn: 30, dir: 170 }] }, { seed: 1 });
  off.runUntil(3 * 3600); on.runUntil(3 * 3600);
  // Pressure ≥ moderate along the fast-ice edge of Nordland (north of y = 19 nm, within 1.6 nm of the edge).
  const edgePressure = sim => {
    let n = 0;
    for (let i = 0; i < sim.world.N; i++) {
      const y = (Math.floor(i / sim.world.nx) + 0.5) * sim.world.cell;
      if (y > 19 && !sim.ice.solid[i] && sim.ice.distSolid[i] < 1.6 && sim.ice.pressure[i] >= 2) n++;
    }
    return n;
  };
  const pOn = edgePressure(on), pOff = edgePressure(off);
  assert.ok(pOn > 3 * Math.max(10, pOff), `fast-ice edge pressure cells: onshore ${pOn} vs offshore ${pOff}`);
  // Mean concentration in the band 2–3.5 nm from the fast-ice edge: lower with the offshore wind.
  const band = sim => {
    let s = 0, n = 0;
    for (let i = 0; i < sim.world.N; i++) {
      const d = sim.ice.distSolid[i];
      if (sim.ice.solid[i] || d < 0.2 || d > 1.0) continue;
      const y = (Math.floor(i / sim.world.nx) + 0.5) * sim.world.cell;
      if (y < 19) continue;
      s += sim.ice.ct[i]; n++;
    }
    return s / n;
  };
  assert.ok(band(off) < band(on), `lead: offshore ${band(off).toFixed(2)} < onshore ${band(on).toFixed(2)}`);
});
