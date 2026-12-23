// tables.test.mjs — published tables, Egg Code, POLARIS and the physics helpers.

import test from "node:test";
import assert from "node:assert/strict";
import {
  RIV_TABLE_1_3, RIV_TABLE_1_4, ICE_CLASSES, ICE_TYPES, NT, TYPE_INDEX, rioLevel, elevatedSpeedLimit, sprayIcing
} from "../sim/tables.mjs";
import { eggFromConcentrations, ctText, polarisRio, polarisRioFromEgg, roundToTotal } from "../sim/eggcode.mjs";
import { equivalentThickness } from "../sim/ice.mjs";
import { pdScan, detRange, assuredRange, seaClutterNm } from "../sim/radar.mjs";
import { attainableSpeed, gyroSpeedError, safeSpeedFor, stoppingDistance } from "../sim/index.mjs";

const conc = spec => { const c = new Array(NT).fill(0); for (const [k, v] of Object.entries(spec)) c[TYPE_INDEX[k]] = v; return c; };
const near = (a, b, tol = 1e-6, msg = "") => assert.ok(Math.abs(a - b) <= tol, `${msg} expected ${b} ± ${tol}, got ${a}`);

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
