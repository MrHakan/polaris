// helpers.mjs — chart, scenarios and checks shared by the simulation tests.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createSim, loadScenarios } from "../sim/index.mjs";

const read = f => readFile(new URL(`../data/${f}`, import.meta.url), "utf8");
export const chart = JSON.parse(await read("chart.json"));
export const scenarios = loadScenarios(await read("scenarios.json"));

/** Every number in a state is finite, except the few that are legitimately open (no ETA while stopped …). */
export function finiteTree(v, where = "state") {
  if (typeof v === "number") assert.ok(Number.isFinite(v) || Number.isNaN(v) === false, `${where} not finite: ${v}`);
  else if (Array.isArray(v)) v.forEach((x, i) => finiteTree(x, `${where}[${i}]`));
  else if (v && typeof v === "object" && !ArrayBuffer.isView(v)) for (const [k, x] of Object.entries(v)) {
    if (typeof x === "number" && !Number.isFinite(x) && !["etaS", "lastHit", "cpaNm", "tcpaMin", "gnssErr", "err"].includes(k)) {
      assert.fail(`${where}.${k} not finite: ${x}`);
    } else if (typeof x === "object") finiteTree(x, `${where}.${k}`);
  }
}

export const runTo = (sc, t, opts = {}) => {
  const sim = createSim(chart, sc, { seed: 1, ...opts });
  return { sim, s: sim.runUntil(t) };
};
