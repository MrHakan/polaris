// words.test.mjs — what the interface says: orders, events, scenario sheet, links, report. No browser needed.

import test from "node:test";
import assert from "node:assert/strict";
import { chart, runTo, scenarios } from "./helpers.mjs";
import { createSim, normalizeTrigger, TRIGGER_TYPES } from "../sim/index.mjs";
import { readOrder, triggerText, voyageEvents } from "../app/order.mjs";
import { byTheme, decodeCustom, encodeCustom } from "../app/scenarios.mjs";
import { logCsv, reportMarkdown } from "../app/report.mjs";

const clean = text => { assert.ok(text.length > 3 && !/undefined|NaN|null|\[object/.test(text), text); return text; };
const order = s => { const o = readOrder(s); for (const k of ["badge", "headline", "why", "next"]) clean(o[k]); return o; };

test("chart data: every iceberg floats, and the passage plan stays in safe water", () => {
  const { world, safetyDepthM } = createSim(chart);
  for (const b of chart.bergs) assert.ok(!world.isLand(b.x, b.y), `${b.id} is on land`);
  for (const wp of chart.route.waypoints) assert.ok(world.depthAt(wp.x, wp.y) > safetyDepthM, `${wp.name} is shallow`);
});

test("the order: plan speed, a safe speed in fog, a berg close by", () => {
  assert.equal(order(createSim(chart).state).headline, "Proceed at 12.0 kn.");
  const fog = order(runTo(scenarios[0], 1200).s);
  assert.match(fog.headline, /^Keep to \d/); assert.match(fog.why, /growler/i); assert.equal(fog.tone, "warn");
  const berg = createSim(chart); let s = berg.state;
  while (s.speedLimits.binding !== "berg" && s.t < 6000) s = berg.step(60);
  assert.match(order(s).why, /is close\. Pass it slowly/);
});

test("the order: hold without an icebreaker, then beside one under escort", () => {
  const stuck = createSim(chart, scenarios.find(r => r.no === 28)); let s = stuck.state;
  while (s.status !== "HOLD" && s.t < 4 * 3600) s = stuck.step(60);
  assert.equal(order(s).headline, "Hold position.");
  assert.match(order(s).why, /has a RIO of −[\d.]+, too low for this ship\. No icebreaker is available/);
  const led = createSim(chart, scenarios.find(r => r.no === 23)); s = led.state;
  while (s.status !== "ESCORT" && s.t < 4 * 3600) s = led.step(60);
  assert.equal(order(s).headline, "Follow the icebreaker.");
});

test("every trigger, with every option, has words", () => {
  for (const t of TRIGGER_TYPES) {
    const base = normalizeTrigger({ type: t.type });
    clean(triggerText(base));
    for (const f of t.fields) for (const o of f.options ?? []) clean(triggerText({ ...base, [f.key]: o }));
  }
});

test("scenario sheet holds each scenario once; custom scenarios survive a link", () => {
  const base = { no: 0, triggers: [], text: "x", ship: null, tsim_s: 0 };
  const listed = byTheme([base, ...scenarios]).flatMap(g => g.rows);
  assert.equal(new Set(listed.map(s => s.no)).size, scenarios.length + 1);
  const sc = decodeCustom(encodeCustom({ tsim_s: 5400, triggers: [normalizeTrigger({ type: "visibility", to_nm: 0.3 })] }));
  assert.equal(sc.no, "custom"); assert.equal(sc.tsim_s, 5400); assert.equal(sc.triggers[0].to_nm, 0.3); clean(sc.text);
  assert.throws(() => decodeCustom('{"t":0,"x":[{"type":"kraken"}]}'), RangeError);
});

test("events and exports", () => {
  const sc = scenarios.find(r => r.no === 8), { sim, s } = runTo(sc, 6000);
  const ev = voyageEvents(s.log);
  assert.ok(ev.some(e => e.kind === "route"));
  for (let k = 1; k < ev.length; k++) assert.ok(ev[k].t >= ev[k - 1].t);
  const model = { scenario: sc, state: s, sim };
  assert.match(reportMarkdown(model), /## Command log/); clean(reportMarkdown(model));
  assert.equal(logCsv(model).trim().split("\n").length, s.log.length + 1);
});
