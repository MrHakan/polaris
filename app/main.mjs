// main.mjs — starts the app and wires the parts together: model, views, navigator column, voyage strip, controls.

import { loadScenarios } from "../sim/index.mjs";
import { ICE_CLASSES } from "../sim/tables.mjs";
import { $, download, esc, pressOne, setText, toast } from "./dom.mjs";
import { HELP } from "./help.mjs";
import { createModel } from "./model.mjs";
import { triggerText } from "./order.mjs";
import { createPanels } from "./panels.mjs";
import { createStrip } from "./strip.mjs";
import { createScenarioSheet, decodeCustom, encodeCustom } from "./scenarios.mjs";
import { createSound } from "./sound.mjs";
import { fileTag, logCsv, reportMarkdown } from "./report.mjs";
import { createChart } from "./views/chart.mjs";
import { createRadar } from "./views/radar.mjs";
import { createOutside } from "./views/outside.mjs";

const VIEWS = ["chart", "radar", "3d"], LIGHTS = ["day", "dusk", "night"], SPEEDS = [1, 10, 60, 300, 900];
const PANEL_MS = 200;

const json = async f => {
  const r = await fetch(new URL(`../data/${f}`, import.meta.url));
  if (!r.ok) throw new Error(`${f}: ${r.status}`);
  return r.json();
};

try {
  const [chartData, rows] = await Promise.all([json("chart.json"), json("scenarios.json")]);
  start(createModel(chartData, loadScenarios(rows)));
} catch (e) {
  console.error(e);
  document.body.insertAdjacentHTML("beforeend", `<p class="view-msg">Polaris could not start: ${esc(e.message)}. Serve the folder over HTTP (npm start) and reload the page.</p>`);
}

function start(model) {
  let view = "chart", panelT = 0, panelDue = true;

  // ---- parts ----
  const setClass = cls => { const t = model.state.t; model.load(model.scenario, { iceClass: cls, at: t }); syncUrl(); };
  const panels = createPanels(model, {
    setClass, seek: t => { model.setPlaying(false); model.seek(t); }, copyLink, goToTrigger,
    report: () => download(`polaris_report_${fileTag(model)}.md`, reportMarkdown(model), "text/markdown"),
    csv: () => download(`polaris_log_${fileTag(model)}.csv`, logCsv(model), "text/csv")
  });
  const strip = createStrip(model);
  const chart = createChart(model), radar = createRadar(model);
  const outside = createOutside(model, { chart, radar, openView });
  const sheet = createScenarioSheet(model, sc => { model.load(sc); syncUrl(); });
  const sound = createSound(model);

  // ---- header ----
  for (const c of ICE_CLASSES) $("class-select").add(new Option(c, c));
  $("class-select").addEventListener("change", e => setClass(e.target.value));
  for (const v of VIEWS) $(`tab-${v}`).addEventListener("click", () => openView(v));
  $("scene-canvas").addEventListener("camerachange", syncUrl);
  $("chart-canvas").addEventListener("modechange", syncUrl);
  for (const b of document.querySelectorAll(".seg-light button")) b.addEventListener("click", () => setLight(b.dataset.light));
  $("btn-sound").addEventListener("click", () => {
    const on = sound.toggle();
    $("btn-sound").setAttribute("aria-pressed", String(on)); $("btn-sound").title = `Alarm sound: ${on ? "on" : "off"}`;
  });

  function openView(v) {
    view = v;
    for (const k of VIEWS) { $(`tab-${k}`).setAttribute("aria-selected", String(k === v)); $(`view-${k}`).hidden = k !== v; }
    outside.viewChanged(v); chart.refresh(); syncUrl();
  }
  function setLight(l) {
    document.documentElement.dataset.light = l;
    try { localStorage.setItem("polaris.light", l); } catch { /* storage blocked */ }
    pressOne("light", l); chart.refresh(); strip.invalidate();
  }

  // ---- transport ----
  $("play").addEventListener("click", () => model.setPlaying(!model.playing));
  function goToTrigger() {
    if (!model.scenario.triggers.length) return toast("Nothing is triggered in this scenario");
    model.setPlaying(false); model.seek(model.scenario.tsim_s + 1);
  }
  for (const b of document.querySelectorAll("button[data-speed]")) b.addEventListener("click", () => model.setSpeed(Number(b.dataset.speed)));

  // ---- model → page ----
  model.on("load", () => {
    const sc = model.scenario;
    setText($("scenario-title"), sc.text);
    setText($("scenario-meta"), sc.triggers.length ? `${model.sim.clock(sc.tsim_s).slice(0, 5)}  ${sc.no === "custom" ? "Your own scenario" : sc.triggers.map(triggerText).join("; ")}` : "Nothing goes wrong on the way");
    $("class-select").value = model.iceClass;
    panelDue = true;
  });
  model.on("state", () => { panelDue = true; setText($("clock"), model.state.clock); });
  model.on("play", () => {
    $("play").classList.toggle("on", model.playing); $("play").setAttribute("aria-label", model.playing ? "Pause" : "Play");
    pressOne("speed", model.speed); panelDue = true;
  });
  model.on("wait", () => {
    $("busy").hidden = model.waiting === null;
    if (model.waiting !== null) setText($("busy-text"), `Sailing ahead to ${model.sim.clock(model.waiting).slice(0, 5)}…`);
  });

  // ---- links ----
  function params({ time = false } = {}) {
    const p = new URLSearchParams(), sc = model.scenario;
    if (sc.no === "custom") p.set("custom", encodeCustom(sc)); else if (sc.no) p.set("sc", sc.no);
    if (model.iceClass !== (sc.ship?.ice_class ?? model.chart.ship.ice_class)) p.set("class", model.iceClass);
    if (time && model.state.t) p.set("t", model.state.t);
    if (view !== "chart") p.set("tab", view);
    if (view === "3d") p.set("cam", outside.camera);
    if (view === "chart" && chart.mode !== "chart") p.set("mode", chart.mode);
    return p.size ? `?${p}` : location.pathname;
  }
  let ready = false;
  function syncUrl() { if (ready) history.replaceState(null, "", params()); }
  async function copyLink() {
    const url = new URL(params({ time: true }), location.href).href;
    try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch { history.replaceState(null, "", url); toast("The link is in the address bar"); }
  }

  // ---- keyboard ----
  $("help-dialog").innerHTML = HELP;
  $("help-dialog").addEventListener("click", e => { if (e.target === $("help-dialog") || e.target.closest(".close")) $("help-dialog").close(); });
  $("btn-help").addEventListener("click", () => $("help-dialog").showModal());
  document.addEventListener("keydown", e => {
    if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]") || e.target.closest("input, select, textarea")) return;
    const speed = d => model.setSpeed(SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, SPEEDS.indexOf(model.speed) + d))]);
    const act = {
      " ": () => { if (e.target.closest("button, summary")) return false; model.setPlaying(!model.playing); },
      c: () => openView("chart"), r: () => openView("radar"), v: () => openView("3d"), b: () => { openView("3d"); outside.setCamera("bridge"); },
      ",": () => speed(-1), ".": () => speed(1), s: () => sheet.open(), t: goToTrigger,
      l: () => setLight(LIGHTS[(LIGHTS.indexOf(document.documentElement.dataset.light) + 1) % 3]), "?": () => $("help-dialog").showModal()
    }[e.key];
    if (act && act() !== false) e.preventDefault();
  });

  // ---- open where the link points ----
  const q = new URLSearchParams(location.search);
  let sc = model.scenarios.find(s => String(s.no) === q.get("sc")) ?? model.scenarios[0];
  if (q.get("custom")) try { sc = decodeCustom(q.get("custom")); } catch { toast("That scenario link is damaged; showing the plain passage"); }
  pressOne("light", document.documentElement.dataset.light);
  model.load(sc, { iceClass: ICE_CLASSES.includes(q.get("class")) ? q.get("class") : null, at: Number(q.get("t")) || 0 });
  if (q.get("mode")) chart.setMode(q.get("mode"));
  if (q.get("cam")) outside.setCamera(q.get("cam"));
  openView(VIEWS.includes(q.get("tab")) ? q.get("tab") : "chart");
  ready = true;
  document.fonts?.ready.then(() => { chart.refresh(); strip.invalidate(); });

  requestAnimationFrame(function frame(now) {
    model.advance(now);
    strip.frame();
    if (panelDue && (!model.playing || now - panelT > PANEL_MS)) { panelDue = false; panelT = now; panels.render(); }
    if (view === "chart") chart.frame(); else if (view === "radar") radar.render($("radar-canvas"), now); else outside.render(now);
    requestAnimationFrame(frame);
  });
}
