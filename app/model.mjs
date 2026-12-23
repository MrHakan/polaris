// model.mjs — what the interface is about: one scenario, one live simulation, one recorded voyage, one clock.
//
// The live simulation (`model.sim`, `model.state`) always sits at the time on the clock. The voyage is recorded
// once in the background from start to arrival, with a snapshot every 5 min. Going to any time means restoring the
// nearest snapshot before it and stepping the last few minutes. Both runs are deterministic, so they agree.

import { createSim, END_S } from "../sim/index.mjs";
import { KEYFRAME_S } from "../sim/voyage.mjs";
import { createRecorder } from "./recorder.mjs";
import { clamp } from "./dom.mjs";

export const BASELINE = Object.freeze({ no: 0, tsim_s: 0, tsim: "0600", triggers: [], text: "Undisturbed passage", ship: null });
const SEED = 1;

export function createModel(chart, rows) {
  const recorder = createRecorder();
  const listeners = {};
  const emit = (type, arg) => { for (const fn of listeners[type] ?? []) fn(arg); };
  let last = 0, backlog = 0;

  const model = {
    chart, scenarios: [BASELINE, ...rows],
    scenario: BASELINE, iceClass: chart.ship.ice_class,
    sim: null, state: null, voyage: null,
    playing: false, speed: 60, waiting: null,
    /** Events: load (new run), state (time moved; {jump}), voyage (recording grew), play, wait. */
    on(type, fn) { (listeners[type] ??= []).push(fn); return model; },
    load, seek, setPlaying, setSpeed, advance,
    get endS() { return model.voyage?.endS ?? END_S; }
  };

  /** Start a scenario from 06:00. `iceClass` overrides the ship of the scenario. */
  function load(scenario, { iceClass = null, at = 0 } = {}) {
    setPlaying(false);
    model.scenario = scenario;
    model.iceClass = iceClass ?? scenario.ship?.ice_class ?? chart.ship.ice_class;
    model.waiting = null;
    const options = { seed: SEED, iceClass: model.iceClass };
    model.sim = createSim(chart, scenario, options);
    model.state = model.sim.state;
    const voyage = model.voyage = { samples: [], keyframes: [], t: 0, done: false, endS: null, arrivalT: null, log: null };
    recorder.record(chart, scenario, options, steps => {
      if (voyage !== model.voyage) return;
      for (const s of steps) {
        voyage.samples.push(s.sample);
        if (s.keyframe) voyage.keyframes.push(s.keyframe);
        voyage.t = s.t;
        if (s.done) Object.assign(voyage, { done: true, endS: s.endS, arrivalT: s.arrivalT, log: s.log });
      }
      emit("voyage");
      if (model.waiting !== null && (voyage.done || voyage.t >= model.waiting)) seek(model.waiting);
    });
    emit("load");
    if (at > 0) seek(at);
  }

  /** Go to `t` seconds after the start. Waits for the recording when the moment has not been recorded yet. */
  function seek(t) {
    t = clamp(Math.round(t), 0, model.endS);
    const { sim, voyage } = model;
    const now = model.state.t;
    const key = voyage.keyframes[Math.min(voyage.keyframes.length - 1, Math.floor(t / KEYFRAME_S))];
    const from = t < now ? key?.t ?? 0 : Math.max(now, key?.t ?? 0);
    if (t - from > 2 * KEYFRAME_S && !voyage.done) {
      model.waiting = t;
      emit("wait");
      return;
    }
    const waited = model.waiting !== null;
    model.waiting = null;
    if (key && (t < now || key.t > now)) sim.restore(key);
    else if (t < now) sim.reset();
    model.state = sim.runUntil(t);
    if (waited) emit("wait");
    emit("state", { jump: true });
  }

  function setPlaying(on) {
    if (on && model.state.t >= model.endS) seek(0);
    if (on === model.playing) return;
    model.playing = on; backlog = 0;
    emit("play");
  }
  function setSpeed(x) { model.speed = x; emit("play"); }

  /** Called once per animation frame with the wall clock in ms. */
  function advance(now) {
    const dt = last ? Math.min(0.25, (now - last) / 1000) : 0;
    last = now;
    if (!model.playing) return;
    backlog += dt * model.speed;
    const t0 = performance.now();
    let moved = false;
    while (backlog >= 1 && performance.now() - t0 < 28) {
      const n = Math.min(Math.floor(backlog), model.speed >= 300 ? 30 : 10);
      model.state = model.sim.step(n);
      backlog -= n; moved = true;
    }
    if (backlog > model.speed) backlog = model.speed;            // cannot keep up: drop the backlog
    if (moved) emit("state", { jump: false });
    if (model.state.t >= model.endS) setPlaying(false);
  }

  return model;
}
