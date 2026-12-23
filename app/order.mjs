// order.mjs — turns the state of the navigator into the sentence a watchkeeper needs: what to do, why, what next.
// Pure text; no DOM (tested in test/order.test.mjs).

const kn = v => `${v.toFixed(1)} kn`;
const plain = name => name.replace(/ \(fictional\)/, "");

/** The navigator's obstruction text in plain words. */
function explain(text) {
  const rio = /^RIO (-?[\d.]+)/.exec(text), depth = /^depth ([\d.]+) m/.exec(text), pressure = /^ice pressure (\w+)/.exec(text), berg = /^(.+) stand-off ([\d.]+) nm/.exec(text);
  if (rio) return `the ice there has a RIO of ${rio[1].replace("-", "−")}, too low for this ship`;
  if (depth) return `only ${depth[1]} m of water`;
  if (pressure) return `${pressure[1]} ice pressure`;
  if (berg) return `the ${berg[2]} nm stand-off of ${berg[1].charAt(0).toLowerCase()}${berg[1].slice(1)}`;
  return text;
}

const STATUS = {
  TRANSIT: ["Under way", "ok"], REDUCED: ["Reduced speed", "warn"], ESCORT: ["Under escort", "warn"],
  HOLD: ["Holding", "bad"], BESET: ["Beset", "bad"], ARRIVED: ["Arrived", "info"]
};

/** @returns {{badge, tone, headline, why, next}} */
export function readOrder(s) {
  const [badge, tone] = STATUS[s.status];
  return { badge, tone, headline: headline(s), why: why(s), next: next(s) };
}

function headline(s) {
  const { vOrder, stw } = s.ship;
  switch (s.status) {
    case "ARRIVED": return "Stop. The passage is complete.";
    case "BESET": return "Stop engines. The ship is stuck.";
    case "HOLD": return "Hold position.";
    case "ESCORT": return "Follow the icebreaker.";
    default: return `${vOrder < s.ship.vPlan ? (stw > vOrder + 0.4 ? "Slow to" : "Keep to") : "Proceed at"} ${kn(vOrder)}.`;
  }
}

function why(s) {
  const { ship, speedLimits: lim, polaris: p, nearestBerg: b, safeSpeed: safe, icebreaker: ib } = s;
  if (s.status === "ARRIVED") return `Reached ${s.route.at(-1).name} at ${s.arrivalClock} UTC. Hand over to the berthing pilot.`;
  if (s.status === "BESET") return `Ice pressure is ${s.iceOwn.pressureLabel.toLowerCase()} and full power gives only ${kn(ship.vAtt)}. Protect the propeller and rudder.`;
  if (s.status === "HOLD") return `There is no safe way on: ${explain(s.holdReason)}. ${helpComing(s)}`;
  if (s.status === "ESCORT") return `${plain(ib.name)} is breaking the channel. Stay 0.4 nm behind her${Number.isFinite(ib.gapNm) ? `; the gap is ${Math.max(0, ib.gapNm).toFixed(2)} nm` : ""}.`;

  const parts = [];
  if (lim?.binding === "polaris") parts.push(p.level === "ELEVATED"
    ? `The ice here is an elevated risk for ${p.iceClass}, so POLARIS caps the speed at ${lim.polaris} kn.`
    : `Elevated-risk ice starts within a mile. POLARIS caps ${p.iceClass} at ${lim.polaris} kn in it.`);
  else if (lim?.binding === "special") parts.push("This ice needs special consideration. Go no faster than steerage.");
  else if (lim?.binding === "safe") parts.push(`A growler would only be seen for certain at ${safe.warnNm} nm. This is the speed that still stops in time.`);
  else if (lim?.binding === "berg" && b) parts.push(`${b.label} ${b.id} is close. Pass it slowly and keep its stand-off.`);
  else if (ship.vOrder < ship.vPlan) parts.push("The limit has just lifted. Speed goes up once that has held for a minute.");
  else if (ship.vAtt >= ship.vOrder - 0.5) parts.push("Nothing limits the planned speed.");
  if (ship.vAtt < ship.vOrder - 0.5) parts.push(`${parts.length ? "The" : "No rule limits the plan, but the"} ice lets the ship make only ${kn(ship.vAtt)}.`);
  return parts.join(" ");
}

function helpComing(s) {
  const ib = s.icebreaker;
  if (!ib) return s.icebreakerAvailable ? "An icebreaker has been asked for." : "No icebreaker is available. Wait for the ice to ease.";
  if (ib.phase === "DISPATCHED") return `${plain(ib.name)} leaves her station at ${ib.readyClock}.`;
  if (ib.phase === "TRANSIT") return ib.stw < 0.1 ? `${plain(ib.name)} is standing by; the pressure stops even her.` : `${plain(ib.name)} is ${ib.distNm.toFixed(1)} nm away.`;
  return "";
}

function next(s) {
  if (s.status === "ARRIVED") return `${s.detours} change${s.detours === 1 ? "" : "s"} of route on the way, ${s.impacts.length || "no"} ice impact${s.impacts.length === 1 ? "" : "s"}.`;
  const la = s.lookahead, eta = `${s.remainNm.toFixed(1)} nm to go${s.eta === "—" ? "" : `, ETA ${s.eta.slice(0, 5)}`}.`;
  const d = s.lastDetour, mins = d ? Math.round((s.t - d.t) / 60) : Infinity;
  const changed = mins <= 12 ? `Route changed ${mins < 1 ? "just now" : `${mins} min ago`}. ` : "";
  if (la.obstruction) return `${changed}Blocked ${la.obstruction.distNm.toFixed(1)} nm ahead: ${explain(la.obstruction.text)}. ${eta}`;
  if (la.firstElevatedNm !== null && la.firstElevatedNm > 0.1) return `${changed}Elevated-risk ice ${la.firstElevatedNm.toFixed(1)} nm ahead. ${eta}`;
  return `${changed}Route clear for the next ${la.lengthNm.toFixed(1)} nm, RIO no lower than ${la.minRio === null ? "—" : la.minRio.toFixed(1).replace("-", "−")}. ${eta}`;
}

const TRIGGER_TEXT = {
  wind: t => `Wind ${t.to_kn} kn from ${String(t.dir).padStart(3, "0")}°`,
  ice_intrusion: t => `${{ hmy: "Heavy multi-year", lmy: "Light multi-year", sy: "Second-year", tkfy: "Thick first-year", mfy: "Medium first-year" }[t.ice]} ice ${t.conc}/10, ${t.ahead_nm} nm ahead, ${t.length_nm} × ${t.width_nm} nm`,
  calving: t => t.source === "glacier" ? `Glacier calves a ${t.size.replace("_", " ")} berg and ${t.growlers} pieces` : `Nearest berg breaks into ${t.growlers} pieces`,
  growler: t => `Unreported ${t.size.replace("_", " ")} ${t.ahead_nm} nm ahead`,
  visibility: t => `Visibility ${t.to_nm} nm${t.snow_mmh ? `, snow ${t.snow_mmh} mm/h` : ""}`,
  sea_state: t => `Sea state ${t.to}`,
  antenna_icing: t => `Antenna icing ${t.loss_db} dB, heater ${t.heater}`,
  air_temp: t => `Air ${String(t.to_c).replace("-", "−")} °C`,
  ice_decay: t => t.confirmed === "yes" ? "Decayed ice confirmed" : "Decay not confirmed",
  icebreaker: t => t.available === "yes" ? `Icebreaker available, leaves after ${t.dispatch_min} min` : "No icebreaker available",
  heading_fault: t => t.source === "gyro" ? `Gyro error ${t.err_deg}°` : "GNSS compass fails"
};
/** A trigger in words, for lists and headings. */
export const triggerText = t => (TRIGGER_TEXT[t.type] ?? (x => x.type))(t);

const EVENTS = [
  ["arrive", /^ARRIVED/, "Arrived"],
  ["impact", /^(ALARM|CAUTION): ICE IMPACT/, "Ice impact"],
  ["hold", /^HOLD POSITION/, "Hold position"],
  ["escort", /^ICEBREAKER .* REQUESTED|ESCORT COMMENCED|ESCORT COMPLETED|escort completed/, "Icebreaker"],
  ["route", /^REROUTE/, "Route changed"],
  ["alarm", /^ALARM:|^NO SAFE ROUTE|^BESET/, "Alarm"]
];
/** The moments of a voyage worth a mark on the strip: [{t, clock, kind, label, text}], one per kind per 4 min. */
export function voyageEvents(log) {
  const out = [];
  for (const l of log) {
    const hit = EVENTS.find(([, re]) => re.test(l.text));
    if (!hit || out.some(e => e.kind === hit[0] && l.t - e.t < 240)) continue;
    out.push({ t: l.t, clock: l.clock, kind: hit[0], label: hit[2], text: l.text });
  }
  return out;
}
