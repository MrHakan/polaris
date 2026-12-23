// voyage.mjs — records a whole passage once, so that any moment of it can be shown at once.
//
// `recordVoyage` steps a fresh simulation from the start to 10 min after arrival (or the hard stop). It yields
//   samples    one row per minute: what the voyage strip and the report draw
//   keyframes  a full snapshot every 5 min: sim.restore(keyframe) resumes the run exactly there
// It is a generator: the worker drains it, the fallback on the main thread takes a slice per idle period.

import { createSim } from "./engine.mjs";
import { END_S } from "./constants.mjs";

export const SAMPLE_S = 60;
export const KEYFRAME_S = 300;
const AFTER_ARRIVAL_S = 600;

/** The figures of one moment that the strip needs. */
export function sampleOf(s) {
  return {
    t: s.t, rio: s.polaris.rio, level: s.polaris.level, ct: s.iceOwn.ct, pressure: s.iceOwn.pressure, hEq: s.iceOwn.hEq,
    stw: s.ship.stw, vOrder: s.ship.vOrder, vAtt: s.ship.vAtt, status: s.status, x: s.ship.x, y: s.ship.y, fast: s.iceOwn.fast
  };
}

/** @yields {{t, done, sample, keyframe?, log?, arrivalT?, endS?}} once per simulated minute */
export function* recordVoyage(chart, scenario, options) {
  const sim = createSim(chart, scenario, options);
  let s = sim.state;
  for (;;) {
    const endS = s.arrived ? Math.min(END_S, s.arrivalT + AFTER_ARRIVAL_S) : END_S;
    const done = s.t >= endS;
    yield {
      t: s.t, done, sample: sampleOf(s),
      ...(s.t % KEYFRAME_S === 0 ? { keyframe: sim.snapshot() } : {}),
      ...(done ? { log: s.log, arrivalT: s.arrivalT, endS } : {})
    };
    if (done) return;
    s = sim.step(SAMPLE_S);
  }
}
