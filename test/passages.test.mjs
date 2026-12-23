// passages.test.mjs — the scenario table: every row runs, and each kind of trouble gets the right answer.

import test from "node:test";
import assert from "node:assert/strict";
import { chart, finiteTree, runTo, scenarios } from "./helpers.mjs";
import { createSim, fmtClock, TRIGGER_TYPES } from "../sim/index.mjs";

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
