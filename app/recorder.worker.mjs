// recorder.worker.mjs — records voyages off the main thread. In: {id, chart, scenario, options}; a new request
// replaces the running one. Out: {id, chunk} with a few simulated minutes each.

import { recordVoyage } from "../sim/voyage.mjs";

let current = 0;
const pause = () => new Promise(r => setTimeout(r, 0));     // lets a newer request in

self.onmessage = async ({ data: { id, chart, scenario, options } }) => {
  current = id;
  const sent = new Set();                                   // ice-material versions already posted
  let steps = [], transfer = [], t0 = performance.now();
  const flush = () => {
    self.postMessage({ id, steps }, transfer);
    steps = []; transfer = []; t0 = performance.now();
  };
  for (const step of recordVoyage(chart, scenario, options)) {
    if (step.keyframe) {
      const ice = step.keyframe.ice = { ...step.keyframe.ice };
      for (const v of Object.values(ice)) if (ArrayBuffer.isView(v)) transfer.push(v.buffer);
      if (sent.has(ice.material.id)) ice.material = { id: ice.material.id };
      sent.add(ice.material.id);
    }
    steps.push(step);
    if (step.done || performance.now() - t0 > 60) { flush(); await pause(); if (current !== id) return; }
  }
};
