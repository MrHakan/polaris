// ice.test.mjs — ice dynamics, pressure and the icebreaker escort (POLARIS 1.6).

import test from "node:test";
import assert from "node:assert/strict";
import { chart, scenarios } from "./helpers.mjs";
import { createSim } from "../sim/index.mjs";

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
