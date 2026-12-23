// scenarios.mjs — the scenario sheet: the prepared table by theme, and a form to build your own.

import { normalizeScenario, TRIGGER_TYPES } from "../sim/index.mjs";
import { $, esc } from "./dom.mjs";
import { triggerText } from "./order.mjs";

const THEMES = [
  ["The passage and other ships", sc => sc.no === 0 || sc.ship],
  ["Ice", sc => ["ice_intrusion", "ice_decay", "wind"].includes(sc.triggers[0].type)],
  ["Icebergs and growlers", sc => ["growler", "calving"].includes(sc.triggers[0].type)],
  ["Weather and sea", sc => ["visibility", "sea_state", "air_temp"].includes(sc.triggers[0].type)],
  ["Failing instruments", () => true]
];
export function byTheme(scenarios) {
  const groups = THEMES.map(([title]) => ({ title, rows: [] }));
  for (const sc of scenarios) groups[THEMES.findIndex(([, test]) => test(sc))].rows.push(sc);
  return groups;
}

/** A custom scenario as a URL parameter, and back. */
export const encodeCustom = sc => JSON.stringify({ t: sc.tsim_s, x: sc.triggers });
export function decodeCustom(text) {
  const { t, x } = JSON.parse(text);
  return customScenario(t, x);
}
function customScenario(tsim_s, triggers) {
  return normalizeScenario({ no: "custom", tsim_s, triggers, text: triggers.length ? triggers.map(triggerText).join("; ") : "Undisturbed passage" });
}

export function createScenarioSheet(model, onPick) {
  const dlg = $("scenario-dialog");
  const hhmm = t => model.sim.clock(t).slice(0, 5);
  $("open-scenarios").addEventListener("click", open);

  function open() {
    const cur = model.scenario;
    dlg.innerHTML = `<div class="sheet-head"><h2 id="scenario-dialog-title">Choose what happens</h2><button type="button" class="close" aria-label="Close">×</button></div>
      <div class="sheet-body">${byTheme(model.scenarios).map(g => `<section class="sc-group"><h3>${g.title}</h3>${g.rows.map(sc => `
        <button type="button" class="sc-row" data-no="${sc.no}" ${sc.no === cur.no ? 'aria-current="true"' : ""}><time>${hhmm(sc.tsim_s)}</time><span>${esc(sc.text)}</span>${sc.ship ? `<span class="cls">${esc(sc.ship.ice_class)}</span>` : "<span></span>"}</button>`).join("")}</section>`).join("")}
        <form class="custom" id="custom"><h3>Build your own</h3><p>Pick a moment and anything that should go wrong then. Several things can happen at once.</p>
          <div class="custom-when"><label for="custom-time">Happens at</label><input type="time" id="custom-time" min="06:00" max="14:59" required value="${hhmm(cur.triggers.length ? cur.tsim_s : 5400)}"> UTC</div>
          <div id="custom-list"></div>
          <div class="custom-actions"><button type="button" class="btn" id="custom-add">Add another</button><button type="submit" class="btn btn-primary">Sail it</button></div></form></div>`;
    const list = $("custom-list");
    for (const t of cur.triggers.length ? cur.triggers : [{ type: "ice_intrusion" }]) list.append(triggerRow(t));
    $("custom-add").addEventListener("click", () => { const r = triggerRow({ type: "visibility" }); list.append(r); r.querySelector("select").focus(); });
    $("custom").addEventListener("submit", e => {
      e.preventDefault();
      const [h, m] = $("custom-time").value.split(":").map(Number);
      dlg.close();
      onPick(customScenario((h * 60 + m) * 60 - 21600, [...list.children].map(readRow)));
    });
    dlg.showModal();
    const here = dlg.querySelector('[aria-current="true"]');
    here?.scrollIntoView({ block: "center" }); here?.focus({ preventScroll: true });
  }
  dlg.addEventListener("click", e => {
    if (e.target === dlg || e.target.closest(".close")) return dlg.close();
    const row = e.target.closest(".sc-row");
    if (row) { dlg.close(); onPick(model.scenarios.find(s => String(s.no) === row.dataset.no)); }
  });
  return { open };
}

function triggerRow(init) {
  const row = document.createElement("div");
  row.className = "trig";
  const build = (type, values = {}) => {
    const def = TRIGGER_TYPES.find(t => t.type === type);
    const field = f => {
      const v = values[f.key] ?? f.default;
      return `<label>${esc(f.label)}${f.options
        ? `<select data-key="${f.key}">${f.options.map(o => `<option value="${o}" ${o === v ? "selected" : ""}>${OPTION_TEXT[o] ?? o.replace("_", " ")}</option>`).join("")}</select>`
        : `<input type="number" data-key="${f.key}" min="${f.min}" max="${f.max}" step="${f.step}" value="${v}" required>`}</label>`;
    };
    row.innerHTML = `<label>What<select data-type>${TRIGGER_TYPES.map(t => `<option value="${t.type}" ${t.type === type ? "selected" : ""}>${esc(t.label)}</option>`).join("")}</select></label>${def.fields.map(field).join("")}<button type="button" class="link">Remove</button>`;
    row.querySelector("[data-type]").addEventListener("change", e => { build(e.target.value); row.querySelector("[data-type]").focus(); });
    row.querySelector(".link").addEventListener("click", () => row.remove());
  };
  build(init.type, init);
  return row;
}
const OPTION_TEXT = { hmy: "heavy multi-year", lmy: "light multi-year", sy: "second-year", tkfy: "thick first-year", mfy: "medium first-year", gnss_compass: "GNSS compass" };
const readRow = row => Object.fromEntries([["type", row.querySelector("[data-type]").value],
  ...[...row.querySelectorAll("[data-key]")].map(i => [i.dataset.key, i.type === "number" ? Number(i.value) : i.value])]);
