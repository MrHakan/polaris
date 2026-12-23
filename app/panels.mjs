// panels.mjs — the navigator column: order, alarms and the four instruments (Ice, Ship, Checks, Log).

import { ICE_CLASSES, ICE_TYPES } from "../sim/tables.mjs";
import { polarisRio } from "../sim/eggcode.mjs";
import { fmtLat, fmtLon } from "../sim/index.mjs";
import { $, deg3, esc, num, setHTML, setText } from "./dom.mjs";
import { readOrder } from "./order.mjs";
import { eggSvg } from "./egg.mjs";

const TYPE = Object.fromEntries(ICE_TYPES.map(t => [t.key, t]));
const OPEN_WATER = "#96c8ff";
const LEVEL_TEXT = { NORMAL: "Normal operation", ELEVATED: "Elevated operational risk", SPECIAL: "Special consideration" };
const PANELS = { ice: icePanel, ship: shipPanel, checks: checksPanel, log: logPanel };
const SHORT_CLASS = { "IA Super": "IAS", "Not ice strengthened": "none" };
const plain = name => name.replace(/ \(fictional\)/, "");
const tone = (bad, warn) => (bad ? ' data-tone="bad"' : warn ? ' data-tone="warn"' : "");

export function createPanels(model, actions) {
  let tab = "ice", logShown = 200;

  const tabs = [...document.querySelectorAll("[id^=itab-]")];
  function select(name, focus = false) {
    tab = name;
    for (const b of tabs) {
      const on = b.id === `itab-${name}`;
      b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
      if (on && focus) b.focus();
      $(b.id.replace("itab", "ipanel")).hidden = !on;
    }
    render();
  }
  for (const [k, b] of tabs.entries()) {
    b.addEventListener("click", () => select(b.id.slice(5)));
    b.addEventListener("keydown", e => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (d) select(tabs[(k + d + tabs.length) % tabs.length].id.slice(5), true);
    });
  }

  $("ipanel-ice").addEventListener("click", e => {
    const b = e.target.closest("[data-class]");
    if (b) actions.setClass(b.dataset.class);
  });
  for (const [type, on] of [["pointerover", true], ["pointerout", false]]) {
    $("ipanel-ice").addEventListener(type, e => {
      const g = e.target.closest("[data-stage]");
      if (!g) return;
      const keys = model.state.iceOwn.egg.stages[g.dataset.stage]?.typeKeys ?? [];
      for (const tr of $("ipanel-ice").querySelectorAll("tr[data-type]")) tr.classList.toggle("hot", on && keys.includes(tr.dataset.type));
    });
  }
  $("ipanel-checks").addEventListener("click", e => { if (e.target.closest('[data-do="goToTrigger"]')) actions.goToTrigger(); });
  $("ipanel-log").addEventListener("click", e => {
    const t = e.target.closest("[data-t]"), a = e.target.closest("[data-do]");
    if (t) actions.seek(Number(t.dataset.t));
    else if (a?.dataset.do === "more") { logShown += 400; render(); }
    else if (a) actions[a.dataset.do]();
  });
  model.on("load", () => { logShown = 200; });

  function render() {
    const s = model.state;
    if (!s) return;
    const o = readOrder(s);
    const badge = $("order-badge");
    setText(badge, o.badge); badge.dataset.tone = o.tone;
    setText($("order-leg"), s.legName);
    setText($("order-headline"), o.headline); setText($("order-why"), o.why); setText($("order-next"), o.next);
    renderAlarms(s);
    const fails = s.polarCode.filter(c => c.status === "FAIL").length;
    setHTML($("itab-checks"), `Checks${fails ? ` <span class="count" aria-label="${fails} failed">${fails}</span>` : ""}`);
    setHTML($(`ipanel-${tab}`), PANELS[tab](s, model, { logShown }));
  }
  return { render, select, get tab() { return tab; } };
}

function renderAlarms(s) {
  const rank = { ALARM: 0, CAUTION: 1, INFO: 2 };
  const list = s.alarms.slice().sort((a, b) => rank[a.level] - rank[b.level] || b.t - a.t);
  const icon = l => l === "ALARM"
    ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0 16 16H0zM7.1 5.5l.3 5h1.2l.3-5zM7.2 12h1.6v1.7H7.2z" fill-rule="evenodd"/></svg>'
    : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1 1h14v14H1zm6.1 3 .3 6h1.2l.3-6zM7.2 11h1.6v1.7H7.2z" fill-rule="evenodd"/></svg>';
  setHTML($("alarms"), list.length
    ? list.map(a => `<li class="${a.level}">${icon(a.level)}<span><span class="sr-only">${a.level}: </span>${esc(a.text)}</span><time>${clockOf(s, a.t)}</time></li>`).join("")
    : '<li class="none">No alarms</li>');
}
const clockOf = (s, t) => {
  const [h, m, sec] = s.clock.split(":").map(Number), x = h * 3600 + m * 60 + sec - s.t + t;
  return `${String(Math.floor(x / 3600)).padStart(2, "0")}:${String(Math.floor(x / 60) % 60).padStart(2, "0")}`;
};

// ------------------------------------------------------------------------------------------------ Ice

/** Bar from a zero line: positive right in green, negative left in red. `max` = value of half the width. */
function divergingBar(v, max, w = 46, zero = 0.35) {
  const x0 = w * zero, k = v >= 0 ? (w - x0) / max.pos : x0 / max.neg, len = Math.max(v ? 1.5 : 0, Math.abs(v) * k);
  return `<svg viewBox="0 0 ${w} 10" aria-hidden="true"><rect x="${v >= 0 ? x0 : x0 - len}" y="1.5" width="${len}" height="7" rx="1.5" fill="var(${v >= 0 ? "--bar-ok" : "--bar-bad"})"/><path d="M${x0} 0v10" stroke="var(--ink-3)"/></svg>`;
}

function rioScale(rio, polar) {
  // −30 … +30, the range that matters; the mark sticks to the end beyond it.
  const x = v => 4 + (Math.max(-30, Math.min(30, v)) + 30) / 60 * 192;
  const zone = (a, b, c) => `<rect x="${x(a) + 1}" y="9" width="${x(b) - x(a) - 2}" height="7" rx="1.5" fill="var(${c})"/>`;
  const tick = v => `<text x="${v === -30 ? 1 : v === 30 ? 199 : x(v)}" y="28" font-size="10" text-anchor="${v === -30 ? "start" : v === 30 ? "end" : "middle"}" fill="var(--ink-3)">${num(v, 0)}</text>`;
  return `<svg viewBox="0 0 200 30" width="100%" aria-hidden="true">${zone(-30, polar ? -10 : 0, "--bar-bad")}${polar ? zone(-10, 0, "--bar-warn") : ""}${zone(0, 30, "--bar-ok")}` +
    `<path d="M${x(rio)} 17l-5-15h10z" fill="var(--ink)" stroke="var(--panel)" stroke-width="1.5"/>${tick(-30)}${polar ? tick(-10) : ""}${tick(0)}${tick(30)}</svg>`;
}

function icePanel(s) {
  const { polaris: p, iceOwn: io, polarisChart: pc } = s;
  const max = { pos: Math.max(6, ...p.terms.map(t => t.product)), neg: Math.max(3, ...p.terms.map(t => -t.product)) };
  const color = t => t.key === "if" ? OPEN_WATER : TYPE[t.key].sod;
  const name = t => t.key === "if" ? "Open water" : t.label;
  const terms = p.terms.map(t => `<tr data-type="${t.key}"><td><span class="nm"><i class="sw" style="background:${color(t)}"></i>${esc(name(t))}</span></td><td>${t.c.toFixed(1)}</td><td>× ${num(t.riv, 0)}</td>` +
    `<td><span class="dbar">${divergingBar(t.product, max)}<span>${num(t.product)}</span></span></td></tr>`).join("");
  return `<h2>${esc(io.regimeName)} <small>ice within half a mile</small></h2>
  <div class="egg-rio">${eggSvg(io.egg)}
    <div><p class="rio-value"><b>${num(p.rio)}</b><span>Risk Index Outcome<br>for ${esc(p.iceClass)}</span></p>
    <p class="rio-level"><i class="dot" data-level="${p.level}"></i>${LEVEL_TEXT[p.level]}</p>${rioScale(p.rio, p.polarClass)}</div>
  </div>
  <div class="tenths" role="img" aria-label="Composition of the sea surface in tenths">${p.terms.slice().reverse().map(t => `<i style="flex:${t.c.toFixed(2)};background:${color(t)}" title="${esc(name(t))} ${t.c.toFixed(1)}/10"></i>`).join("")}</div>
  <p class="tenths-scale"><span>0</span><span>sea surface in tenths</span><span>10</span></p>
  <table class="terms"><thead><tr><th scope="col">Ice type</th><th scope="col">Tenths</th><th scope="col">Risk value</th><th scope="col">Adds</th></tr></thead><tbody>${terms}
  <tr class="sum"><td>RIO</td><td>${p.terms.reduce((a, t) => a + t.c, 0).toFixed(1)}</td><td></td><td>${num(p.rio)}</td></tr></tbody></table>
  <p class="note" style="margin-top:8px">${tableNote(p)} From the Egg Code alone the RIO is ${num(pc.rio, 0)}.</p>
  <h2>The same ice for other ships <small>press a class to sail it</small></h2>${classBars(s)}`;
}

function tableNote(p) {
  const src = p.escort ? "Ice left in the icebreaker’s channel (POLARIS 1.6.1), " : "";
  return `${src}${src ? "r" : "R"}isk values from MSC.1/Circ.1519 Table ${p.table}${p.table === "1.4" ? " (decayed ice)" : ""}${p.conservative ? ", conservative columns because the visibility is too poor to confirm the ice types" : ""}.`;
}

function classBars(s) {
  const p = s.polaris, H = 62, mid = 24, up = 30, down = Math.max(30, 80);
  return `<div class="classes">${ICE_CLASSES.map(cls => {
    const r = polarisRio(s.iceOwn.conc, cls, { decayed: p.table === "1.4", conservative: p.conservative });
    const h = r.rio >= 0 ? r.rio / up * (mid - 2) : -r.rio / down * (H - mid - 2);
    const col = r.level === "NORMAL" ? "--bar-ok" : r.level === "ELEVATED" ? "--bar-warn" : "--bar-bad";
    return `<button type="button" data-class="${cls}" aria-pressed="${cls === p.iceClass}" title="${esc(cls)}: RIO ${num(r.rio)}, ${LEVEL_TEXT[r.level].toLowerCase()}">` +
      `<svg viewBox="0 0 24 ${H}" preserveAspectRatio="none" aria-hidden="true"><rect x="5" y="${r.rio >= 0 ? mid - h : mid}" width="14" height="${Math.max(1, h)}" rx="2" fill="var(${col})"/><path d="M0 ${mid}h24" stroke="var(--ink-3)" stroke-width=".8"/></svg>` +
      `<span>${num(r.rio, 0)}</span><span>${SHORT_CLASS[cls] ?? cls}</span></button>`;
  }).join("")}</div>`;
}

// ------------------------------------------------------------------------------------------------ Ship

function shipPanel(s, model) {
  const { ship, speedLimits: l, env: e, iceOwn: io, radar: r, heading: h, icing, safeSpeed: safe } = s;
  const MAX = 16;
  const rung = (label, v, cls = "", none = "no limit") => `<div class="rung ${cls} ${v === null ? "off" : ""}"><span>${label}</span><span class="track">${v === null ? "" : `<i style="width:${Math.min(100, v / MAX * 100).toFixed(1)}%"></i>`}</span><b>${v === null ? none : `${v.toFixed(1)} kn`}</b></div>`;
  const binds = k => (l.binding === k ? "binds" : "");
  const fact = (k, v, t = "") => `<div><dt>${k}</dt><dd${t}>${v}</dd></div>`;
  const hdg = h.selected === "gnss" ? h.gnss : h.gyro;
  const loss = Math.max(r.lossDb.X, r.lossDb.S), pst = model.sim.ship.pst_c;
  return `<h2>Why this speed <small>the lowest limit sets the order</small></h2>
  <div class="ladder">
    ${rung("Passage plan", l.plan, l.binding === null && ship.vOrder >= l.plan ? "binds" : "")}
    ${rung("POLARIS limit", l.special ?? l.polaris, binds("polaris") || binds("special"))}
    ${rung("Can still stop", l.safe, binds("safe"))}
    ${rung("Berg close by", l.berg, binds("berg"), "none near")}
    ${rung("Order", ship.vOrder, "order-rung")}
    ${rung("Ice allows", Math.min(ship.vAtt, 15))}
    ${rung("Through water", ship.stw)}
  </div>
  <h2>Ship</h2><dl class="facts">
    ${fact("Position", `${fmtLat(s.lat)}<br>${fmtLon(s.lon)}`)}
    ${fact("Course and speed made good", `${deg3(ship.cog)}, ${num(ship.sog)} kn`)}
    ${fact(`Heading, by ${h.selected === "gnss" ? "GNSS compass" : "gyro"}`, `${deg3(hdg)}`, tone(!h.gnssOk && s.lat >= 80, Math.abs(h.gyroErr) > 1.5))}
    ${fact("Uncorrected gyro error", `${num(h.gyroErr)}°`, tone(false, Math.abs(h.gyroErr) > 1.5))}
    ${fact("Stops within", `${safe.stopNm.toFixed(2)} nm`)}
    ${fact("Icebreaker", icebreakerText(s))}
  </dl>
  <h2>Ice at the ship</h2><dl class="facts">
    ${fact("Equivalent thickness", `${io.hEq.toFixed(2)} m`)}
    ${fact("Ridges", `${num(io.ridged)}/10, sails ${num(io.sail)} m`)}
    ${fact("Pressure", io.pressureLabel, tone(io.pressure >= 2, io.pressure === 1))}
    ${fact("Drift", `${deg3(io.drift.dir)}, ${io.drift.kn.toFixed(2)} kn`)}
  </dl>
  <h2>Weather and sea</h2><dl class="facts">
    ${fact("Wind", `${deg3(e.windDir)}, ${e.windKn.toFixed(0)} kn`)}
    ${fact("Visibility", `${e.visNm.toFixed(e.visNm < 2 ? 2 : 1)} nm${e.snowMmH > 0.05 ? `, snow ${e.snowMmH.toFixed(1)} mm/h` : ""}`, tone(e.visNm < 0.5, e.visNm < 1))}
    ${fact("Air", `${num(e.airC)} °C (ship rated to ${num(pst, 0)})`, tone(e.airC < pst, e.airC < pst + 5))}
    ${fact("Sea state", e.seaState.toFixed(0))}
    ${fact("Spray icing", esc(icing.cls), tone(["heavy", "extreme"].includes(icing.key), icing.key === "moderate"))}
    ${fact("Current", `${deg3(e.currentDir)}, ${e.currentKn.toFixed(2)} kn`)}
  </dl>
  <h2>Seeing ice</h2><dl class="facts">
    ${fact("Growler certain by radar", `${r.growlerAssuredNm.toFixed(2)} nm`, tone(false, r.growlerAssuredNm < 0.5))}
    ${fact("Growler certain by eye", `${safe.visualNm.toFixed(2)} nm`, tone(false, safe.visualNm < 0.5))}
    ${fact("Radar", `${r.primary}-band, ice mode ${r.iceMode ? "on" : "off"}`)}
    ${fact("Sea clutter, X and S", `${r.bands.X.seaClutterNm.toFixed(1)} and ${r.bands.S.seaClutterNm.toFixed(1)} nm`)}
    ${fact("Antenna icing", `${loss.toFixed(1)} dB, heater ${r.heaterOk ? "works" : "failed"}`, tone(!r.heaterOk, loss > 3))}
    ${fact("Targets tracked", r.tracked)}
  </dl>`;
}

function icebreakerText(s) {
  const ib = s.icebreaker;
  if (!ib) return s.icebreakerAvailable ? "On stand-by" : "Not available";
  const n = plain(ib.name);
  if (ib.phase === "DISPATCHED") return `${n} leaves at ${ib.readyClock.slice(0, 5)}`;
  if (ib.phase === "TRANSIT") return `${n}, ${ib.distNm.toFixed(1)} nm away`;
  if (ib.phase === "ESCORT") return `${n} leads by ${Math.max(0, ib.gapNm ?? 0).toFixed(2)} nm; her RIO ${num(ib.rio, 0)}`;
  return `${n} released`;
}

// ------------------------------------------------------------------------------------------------ Checks

const STATUS_WORD = { OK: "Met", CAUTION: "Caution", FAIL: "Not met", "N/A": "Not now" };

function checksPanel(s, model) {
  const at = model.scenario.triggers.length ? ` at the trigger, ${model.sim.clock(model.scenario.tsim_s).slice(0, 5)}` : "";
  const trace = s.traceTsim
    ? `<table class="trace"><tbody>${s.traceTsim.map(([, rule, input, result, branch]) => `<tr><td>${esc(rule)}</td><td>${esc(result)}<small>${esc(input)}</small></td><td>${esc(branch)}</td></tr>`).join("")}</tbody></table>`
    : `<p class="note">The navigator’s full reasoning is recorded once, at the moment the trigger fires.${model.scenario.triggers.length ? ' <button type="button" class="link" data-do="goToTrigger">Go there</button>' : ""}</p>`;
  return `<h2>Polar Code and POLARIS</h2><ul class="checks">${s.polarCode.map(c => `<li><span class="st" data-status="${c.status}">${STATUS_WORD[c.status]}</span><span>${esc(c.text)}<small>${esc(c.ref)}: ${esc(c.detail)}</small></span></li>`).join("")}</ul>
  <h2>Rule by rule <small>one full cycle${esc(at)}</small></h2>${trace}`;
}

// ------------------------------------------------------------------------------------------------ Log

function logPanel(s, _model, { logShown }) {
  const n = s.log.length;
  return `<div class="log-actions"><button type="button" class="link" data-do="copyLink">Copy link to this moment</button><button type="button" class="link" data-do="report">Save report</button><button type="button" class="link" data-do="csv">Save log (CSV)</button></div>
  <ol class="log" reversed>${s.log.slice(-logShown).reverse().map(l => `<li class="${l.level}"><button type="button" data-t="${l.t}" title="Go to this moment">${l.clock}</button><span class="rule">${l.rule === "T" ? "Trig" : `R${l.rule}`}</span><span>${esc(l.text)}</span></li>`).join("")}</ol>
  ${n > logShown ? `<button type="button" class="link" data-do="more">Show ${Math.min(400, n - logShown)} older</button>` : ""}`;
}
