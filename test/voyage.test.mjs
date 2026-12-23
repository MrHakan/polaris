// voyage.test.mjs — snapshots resume exactly, resets repeat exactly, and a recorded voyage is the voyage itself.

import test from "node:test";
import assert from "node:assert/strict";
import { chart, scenarios } from "./helpers.mjs";
import { createSim } from "../sim/index.mjs";
import { KEYFRAME_S, recordVoyage, SAMPLE_S } from "../sim/voyage.mjs";

const row = no => scenarios.find(s => s.no === no);

for (const [no, what] of [[8, "an ice-chart update"], [23, "an icebreaker escort"]]) {
  test(`snapshot and restore: identical to an uninterrupted run through ${what}`, () => {
    const a = createSim(chart, row(no), { seed: 1 }), b = createSim(chart, row(no), { seed: 1 });
    a.runUntil(3000); const early = a.snapshot();
    a.runUntil(6000); const late = a.snapshot();
    const end = a.runUntil(7200);
    b.restore(late);
    assert.deepEqual(b.runUntil(7200), end, "forward from a later snapshot");
    b.restore(early);
    assert.deepEqual(b.runUntil(7200), end, "back to an earlier snapshot, and the snapshot is reusable");
    assert.deepEqual(b.ice.conc, a.ice.conc);
    b.reset();
    assert.deepEqual(b.runUntil(7200), end, "reset repeats the run, radar noise included");
  });
}

test("snapshots survive a structured clone (worker boundary)", () => {
  const a = createSim(chart, row(6), { seed: 1 });
  a.runUntil(2800);
  const key = structuredClone(a.snapshot()), end = a.runUntil(3300);
  const b = createSim(chart, row(6), { seed: 1 });
  b.restore(key);
  assert.deepEqual(b.runUntil(3300), end);
});

test("recorded voyage: one sample a minute, a keyframe every 5 min, ends 10 min after arrival", () => {
  const steps = [...recordVoyage(chart, { tsim_s: 0, triggers: [] }, { seed: 1 })], last = steps.at(-1);
  steps.forEach((s, k) => {
    assert.equal(s.t, k * SAMPLE_S);
    assert.equal(Boolean(s.keyframe), s.t % KEYFRAME_S === 0);
    assert.equal(s.done, s === last);
  });
  assert.ok(last.arrivalT > 4 * 3600 && last.endS === last.arrivalT + 600);
  assert.ok(last.log.some(l => /^ARRIVED/.test(l.text)));
  const live = createSim(chart, { tsim_s: 0, triggers: [] }, { seed: 1 });
  const s = live.runUntil(9000), rec = steps[150].sample;
  assert.deepEqual([rec.x, rec.y, rec.rio, rec.stw], [s.ship.x, s.ship.y, s.polaris.rio, s.ship.stw]);
});
