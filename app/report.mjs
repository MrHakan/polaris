// report.mjs — voyage report (Markdown) and command log (CSV) at the current moment. Pure text builders.

import { describeTrigger, fmtLat, fmtLon } from "../sim/index.mjs";

const cell = v => String(v ?? "").replace(/\|/g, "\\|");
const row = cells => `| ${cells.map(cell).join(" | ")} |`;
const table = (head, rows) => [row(head), `|${head.map(() => "---").join("|")}|`, ...rows.map(row)];
const rule = l => (l.rule === "T" ? "TRG" : `R${l.rule}`);

export function fileTag({ scenario, state }) {
  return `${scenario.no === "custom" ? "custom" : `row${scenario.no}`}_${state.ship.iceClass.replace(/\s+/g, "")}_${state.clock.replace(/:/g, "")}`;
}

export function logCsv({ state }) {
  const q = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return [["time_utc", "rule", "level", "command"], ...state.log.map(l => [l.clock, rule(l), l.level, l.text])].map(r => r.map(q).join(",")).join("\n") + "\n";
}

export function reportMarkdown({ scenario: sc, state: s, sim }) {
  const p = s.polaris, tsim = sim.clock(sc.tsim_s).slice(0, 5);
  return [
    "# POLARIS voyage report", "", "Synthetic training simulator. Not for navigation.", "",
    ...table(["Item", "Value"], [
      ["Scenario", sc.no === "custom" ? sc.text : `${sc.no}: ${sc.text}`],
      ["Triggers", sc.triggers.length ? `${sc.triggers.map(describeTrigger).join("; ")} (at ${tsim})` : "none"],
      ["Ship", `${s.ship.name}, ice class ${s.ship.iceClass}`],
      ["Report time", `${s.clock} UTC, ${fmtLat(s.lat)} ${fmtLon(s.lon)}, ${s.legName}`],
      ["Status", `${s.status}${s.arrived ? `, arrived ${s.arrivalClock}` : `, ${s.remainNm.toFixed(1)} nm to go, ETA ${s.eta}`}`],
      ["Route changes", s.detours],
      ["Ice impacts", s.impacts.map(i => `${i.id} ${i.severity} ${i.speed} kn`).join(", ") || "none"],
      ...(s.icebreaker ? [["Icebreaker", `${s.icebreaker.name} (${s.icebreaker.cls}), ${s.icebreaker.phase}`]] : [])
    ]),
    "", `## POLARIS at ${s.clock}`, "",
    `RIO **${p.rio.toFixed(1)}**, ${p.level} (${p.iceClass}, Table ${p.table}${p.conservative ? ", conservative columns" : ""}${p.escort ? ", icebreaker channel" : ""}).`, "",
    `Egg Code (${s.iceOwn.regimeName}): \`${s.iceOwn.egg.text}\``, "",
    ...table(["Ice type", "C", "RIV", "C × RIV"], p.terms.map(t => [t.label, t.c.toFixed(1), t.riv, t.product.toFixed(1)])),
    "", "## Polar Code checks", "", ...table(["Ref", "Check", "Status", "Detail"], s.polarCode.map(c => [c.ref, c.text, c.status, c.detail])),
    ...(s.traceTsim ? ["", `## Rule cycle at ${tsim}`, "", ...table(["#", "Rule", "Input", "Result", "Branch"], s.traceTsim)] : []),
    "", "## Command log", "", ...table(["UTC", "Rule", "Level", "Command"], s.log.map(l => [l.clock, rule(l), l.level, l.text]))
  ].join("\n") + "\n";
}
