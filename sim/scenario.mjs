// scenario.mjs — trigger types (the custom editor is generated from them) and scenario rows.

import { clamp } from "./world.mjs";

const field = (key, label, min, max, step, value, options) => ({
  key, label, min, max, step, default: value, ...(options ? { options } : {})
});

export const TRIGGER_TYPES = [
  {
    type: "wind", label: "Wind shift (ice drift / pressure)",
    fields: [field("to_kn", "Wind speed (kn)", 0, 60, 1, 28), field("dir", "Wind from (°T)", 0, 359, 1, 220)]
  },
  {
    type: "ice_intrusion", label: "Ice chart update: old-ice tongue",
    fields: [
      field("ice", "Ice type", 0, 0, 1, "hmy", ["hmy", "lmy", "sy", "tkfy", "mfy"]),
      field("conc", "Concentration (tenths)", 1, 10, 1, 7),
      field("ahead_nm", "Distance ahead on route (nm)", 0.5, 10, 0.1, 3),
      field("length_nm", "Length across track (nm)", 0.5, 12, 0.1, 5),
      field("width_nm", "Width along track (nm)", 0.2, 5, 0.1, 1.2)
    ]
  },
  {
    type: "calving", label: "Calving / berg break-up",
    fields: [field("source", "Source", 0, 0, 1, "nearest_berg", ["nearest_berg", "glacier"]),
      field("size", "New berg size (glacier)", 0, 0, 1, "large", ["small", "medium", "large", "very_large"]),
      field("growlers", "Growlers / bergy bits", 0, 20, 1, 8)]
  },
  {
    type: "growler", label: "Undetected growler ahead",
    fields: [field("ahead_nm", "Distance ahead (nm)", 0.3, 6, 0.1, 1.5),
      field("offset_nm", "Offset from track (nm, + = stbd)", -1, 1, 0.01, 0),
      field("size", "Size", 0, 0, 1, "growler", ["growler", "bergy_bit"])]
  },
  {
    type: "visibility", label: "Fog / snow",
    fields: [field("to_nm", "Visibility (nm)", 0.05, 20, 0.05, 0.3), field("snow_mmh", "Snowfall (mm/h)", 0, 10, 0.5, 0)]
  },
  { type: "sea_state", label: "Sea state (swell at the ice edge)", fields: [field("to", "Douglas sea state", 0, 9, 1, 5)] },
  {
    type: "antenna_icing", label: "Radar antenna icing (PC 9.3.2.1.3)",
    fields: [field("loss_db", "Icing loss (dB)", 0, 20, 0.5, 8), field("heater", "Anti-icing heater", 0, 0, 1, "failed", ["failed", "ok"])]
  },
  { type: "air_temp", label: "Air temperature", fields: [field("to_c", "Air temperature (°C)", -50, 5, 0.5, -32)] },
  {
    type: "ice_decay", label: "Ice decay confirmed (POLARIS Table 1.4)",
    fields: [field("confirmed", "Confirmed by ice navigator", 0, 0, 1, "yes", ["yes", "no"])]
  },
  {
    type: "icebreaker", label: "Icebreaker support (POLARIS 1.6)",
    fields: [field("available", "Icebreaker available", 0, 0, 1, "no", ["no", "yes"]),
      field("dispatch_min", "Dispatch delay (min)", 0, 240, 1, 15)]
  },
  {
    type: "heading_fault", label: "Heading sensor fault (PC 9.3.2.2/9.3.2.3)",
    fields: [field("source", "Failed source", 0, 0, 1, "gyro", ["gyro", "gnss_compass"]), field("err_deg", "Gyro error (°)", 0, 20, 0.1, 4)]
  }
];

const TRIGGER_DEFAULTS = new Map(TRIGGER_TYPES.map(t => [t.type, Object.fromEntries(t.fields.map(f => [f.key, f.default]))]));

export function normalizeTrigger(tr) {
  if (!tr || !TRIGGER_DEFAULTS.has(tr.type)) throw new RangeError(`Unknown trigger type ${tr?.type}`);
  const def = TRIGGER_TYPES.find(t => t.type === tr.type);
  const out = { type: tr.type };
  for (const f of def.fields) {
    let v = tr[f.key] ?? f.default;
    if (f.options) {
      if (!f.options.includes(v)) throw new RangeError(`${tr.type}.${f.key}: ${v} not in ${f.options}`);
    } else {
      v = Number(v);
      if (!Number.isFinite(v)) throw new TypeError(`${tr.type}.${f.key} must be a number`);
      v = clamp(v, f.min, f.max);
    }
    out[f.key] = v;
  }
  return out;
}

export function normalizeScenario(sc = {}) {
  const tsim = Number(sc.tsim_s ?? 0);
  if (!Number.isFinite(tsim) || tsim < 0) throw new RangeError("tsim_s must be ≥ 0");
  return {
    no: sc.no ?? null, tsim_s: tsim, tsim: sc.tsim ?? null, text: sc.text ?? "",
    triggers: (sc.triggers ?? []).map(normalizeTrigger),
    ship: sc.ship ?? null
  };
}

export function loadScenarios(json) {
  const arr = typeof json === "string" ? JSON.parse(json) : json;
  if (!Array.isArray(arr)) throw new TypeError("scenarios must be an array");
  return arr.map(normalizeScenario);
}

export function describeTrigger(tr) {
  const v = Object.entries(tr).filter(([k]) => k !== "type").map(([k, x]) => `${k}=${x}`).join(", ");
  return `${tr.type}${v ? ` (${v})` : ""}`;
}
