// batch.mjs — one scenario row of the batch report: snapshot 1 s after T_sim, then the outcome of the passage.

import { readFile } from "node:fs/promises";
import { createSim, describeTrigger, END_S, loadScenarios } from "../sim/index.mjs";

const read = f => readFile(new URL(`../data/${f}`, import.meta.url), "utf8");
const chart = JSON.parse(await read("chart.json"));
export const ROWS = [
  { no: 0, tsim_s: 0, tsim: "0600", triggers: [], text: "Baseline (no trigger)" },
  ...loadScenarios(await read("scenarios.json"))
];

export const HEADERS = [
  "No", "T_sim", "Trigger", "Ice class", "Position at T_sim", "Status", "STW→order (kn)", "Egg Code (own regime)",
  "RIO (level, table)", "RIO ahead (min)", "Safe speed (kn)", "Growler assured (nm)", "Alarms at T_sim", "Outcome",
  "Detours", "Impacts", "Key commands after T_sim"
];

const KEY = /^(SET SPEED|REROUTE|HOLD POSITION|RESUME|SELECT |RADAR ICE MODE|POLARIS|ICE CHART|NEW TARGET|LOOKOUT|ANTENNA HEATER|BESET|NO SAFE ROUTE|ARRIVED|ALARM:|CAUTION:|CALL MASTER|INFORM SCC|ICE IMPACT|HEAVY ICE|PWOM|ADDITIONAL LOOKOUT|FREED)/;

/** Table cells (strings, in HEADERS order) of scenario `no`. */
export function runRow(no) {
  const sc = ROWS.find(r => r.no === no);
  if (!sc) throw new RangeError(`No scenario ${no}`);
  const sim = createSim(chart, sc, { seed: 1 });
  let s = sim.runUntil(sc.tsim_s + (sc.triggers.length ? 1 : 0));
  const { polaris: p, lookahead: la } = s;
  const snap = [
    sc.no, sc.tsim ?? s.clock.slice(0, 5).replace(":", ""), sc.triggers.map(describeTrigger).join("; ") || "—", s.ship.iceClass,
    `${s.lat.toFixed(3)}°N ${s.lon.toFixed(3)}°E, ${s.legName}`, s.status, `${s.ship.stw.toFixed(1)}→${s.ship.vOrder.toFixed(1)}`,
    s.iceOwn.egg.text, `${p.rio.toFixed(1)} (${p.level}, T${p.table}${p.conservative ? ", cons." : ""})`,
    la.minRio === null ? "—" : `${la.minRio} (${la.minLevel})`, s.safeSpeed.vSafe.toFixed(1), s.radar.growlerAssuredNm.toFixed(2),
    s.alarms.map(a => `${a.level} ${a.code}`).join(", ") || "—"
  ];
  while (!s.arrived && s.t < END_S) s = sim.step(60);
  const keyLog = s.log.filter(l => l.t >= sc.tsim_s && KEY.test(l.text)).filter((l, i, a) => i === 0 || l.text !== a[i - 1].text);
  return [
    ...snap, s.arrived ? `ARRIVED ${s.arrivalClock}` : `${s.status} at ${s.clock}`, s.detours,
    s.impacts.map(i => `${i.id} ${i.severity} ${i.speed} kn`).join(", ") || "—",
    keyLog.slice(0, 14).map(l => `${l.clock} R${l.rule}: ${l.text}`).join("; ")
  ].map(String);
}
