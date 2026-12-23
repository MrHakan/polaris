// recorder.mjs — runs recordVoyage in a worker, or in short slices on the main thread where module workers fail.

import { recordVoyage } from "../sim/voyage.mjs";

export function createRecorder() {
  let id = 0, onSteps = null, worker = null, job = null;
  const materials = new Map();

  function receive(steps) {
    for (const { keyframe } of steps) {
      if (!keyframe) continue;                       // re-attach the ice material posted once per version
      const m = keyframe.ice.material;
      if (m.c0) materials.set(m.id, m); else keyframe.ice.material = materials.get(m.id);
    }
    onSteps(steps);
  }

  function fallback() {
    worker = null;
    if (!job) return;
    const { chart, scenario, options } = job, mine = id;
    const it = recordVoyage(chart, scenario, options);
    const slice = () => {
      if (mine !== id) return;
      const steps = [], t0 = performance.now();
      while (performance.now() - t0 < 22) { const r = it.next(); if (r.done) break; steps.push(r.value); }
      if (steps.length) { receive(steps); setTimeout(slice, 14); }
    };
    slice();
  }

  try {
    worker = new Worker(new URL("./recorder.worker.mjs", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => { if (data.id === id) receive(data.steps); };
    worker.onerror = e => { e.preventDefault?.(); fallback(); };
  } catch { /* fall back on first use */ }

  return {
    /** Record a voyage; `cb(steps)` receives the steps of recordVoyage in order. Cancels the previous one. */
    record(chart, scenario, options, cb) {
      id++; onSteps = cb; materials.clear();
      job = { chart, scenario, options };
      if (worker) worker.postMessage({ id, ...job }); else fallback();
    }
  };
}
