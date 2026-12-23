// tables.mjs — every lookup table the simulator uses, in one place, with its source.
// Pure data + tiny accessors. No DOM, no randomness.
//
// Sources
//  [IMO-1519]  MSC.1/Circ.1519 (6 June 2016), Appendix POLARIS: Tables 1.1 (RIO criteria), 1.2 (speed limits),
//              1.3 (RIV), 1.4 (RIV, decayed ice). Checked against the circular text.
//  [WMO-259]   WMO Sea-Ice Nomenclature (WMO No. 259) and the Egg Code (JCOMM ice chart symbology):
//              stage-of-development codes S, form codes F, concentration in tenths.
//  [JCOMM-CC]  JCOMM Ice Chart Colour Code Standard (concentration colours; SoD colours approximate).
//  [IIP]       International Ice Patrol iceberg size categories (height above water / waterline length).
//  [PC]        International Code for Ships Operating in Polar Waters (Polar Code), MSC.385(94), Part I-A chapter 9
//              (safety of navigation), chapter 12 (manning), 1.3 (polar service temperature).
//  [OVERLAND]  Overland et al. (1986) spray-icing predictor PPR and its icing classes.
//  OWN         Values marked OWN are the simulator's own illustrative model parameters (PWOM-style), flagged
//              `# ASSUMPTION` in README.md. Change them here, never inline in the engine.

// ---------------------------------------------------------------------------------------------------------
// Ice classes (rows of RIV tables 1.3/1.4) [IMO-1519]
// ---------------------------------------------------------------------------------------------------------
export const ICE_CLASSES = Object.freeze([
  "PC1", "PC2", "PC3", "PC4", "PC5", "PC6", "PC7", "IA Super", "IA", "IB", "IC", "Not ice strengthened"
]);

export const isPolarClass = cls => /^PC[1-7]$/.test(cls);

// ---------------------------------------------------------------------------------------------------------
// POLARIS ice types = columns of tables 1.3/1.4 (after "Ice Free") [IMO-1519], thickness [WMO-259]
// h = representative thickness (m) used by the ship-performance model (OWN, inside the WMO range).
// egg = WMO stage-of-development code used in the Egg Code ("1." = 1 with the dot, medium FY ice, ...).
// sod = SoD colour (after [JCOMM-CC], approximate).
// ---------------------------------------------------------------------------------------------------------
export const ICE_TYPES = Object.freeze([
  { key: "new",  col: 1,  label: "New ice",                         short: "New",     hMin: 0.00, hMax: 0.10, h: 0.05, egg: "1",  sod: "#f0d2fa" },
  { key: "grey", col: 2,  label: "Grey ice",                        short: "Grey",    hMin: 0.10, hMax: 0.15, h: 0.12, egg: "4",  sod: "#873cd7" },
  { key: "gw",   col: 3,  label: "Grey-white ice",                  short: "Grey-wh", hMin: 0.15, hMax: 0.30, h: 0.22, egg: "5",  sod: "#dc50eb" },
  { key: "tfy1", col: 4,  label: "Thin first-year ice, 1st stage",  short: "TFY 1",   hMin: 0.30, hMax: 0.50, h: 0.40, egg: "8",  sod: "#d7fa82" },
  { key: "tfy2", col: 5,  label: "Thin first-year ice, 2nd stage",  short: "TFY 2",   hMin: 0.50, hMax: 0.70, h: 0.60, egg: "9",  sod: "#afd223" },
  { key: "mfyt", col: 6,  label: "Medium first-year ice < 1 m",     short: "MFY<1m",  hMin: 0.70, hMax: 1.00, h: 0.85, egg: "1.", sod: "#00c814" },
  { key: "mfy",  col: 7,  label: "Medium first-year ice",           short: "MFY",     hMin: 0.70, hMax: 1.20, h: 1.10, egg: "1.", sod: "#00c814" },
  { key: "tkfy", col: 8,  label: "Thick first-year ice",            short: "Thick FY",hMin: 1.20, hMax: 2.00, h: 1.60, egg: "4.", sod: "#007800" },
  { key: "sy",   col: 9,  label: "Second-year ice",                 short: "2nd-yr",  hMin: 1.50, hMax: 2.50, h: 2.10, egg: "8.", sod: "#ff7800" },
  { key: "lmy",  col: 10, label: "Light multi-year ice (< 2.5 m)",  short: "LMY",     hMin: 2.00, hMax: 2.50, h: 2.40, egg: "9.", sod: "#c80000" },
  { key: "hmy",  col: 11, label: "Heavy multi-year ice",            short: "HMY",     hMin: 2.50, hMax: 5.00, h: 3.50, egg: "9.", sod: "#8c0000" }
]);
export const NT = ICE_TYPES.length;                    // 11 ice types
export const TYPE_INDEX = Object.freeze(Object.fromEntries(ICE_TYPES.map((t, i) => [t.key, i])));

// Ice types that an ice chart (Egg Code) cannot split: an Egg "1." is MFY, a "9." is MY. Without a confirmed
// observation POLARIS uses the conservative column [IMO-1519 1.1.2]: "1." -> Medium FY, "9." -> Heavy MY.
export const CONSERVATIVE_TYPE = Object.freeze({ mfyt: "mfy", lmy: "hmy" });

// ---------------------------------------------------------------------------------------------------------
// Table 1.3 — Risk Index Values. Columns: [Ice Free, New, Grey, Grey-white, TFY1, TFY2, MFY<1m, MFY, Thick FY,
// Second-year, Light MY, Heavy MY] [IMO-1519]
// ---------------------------------------------------------------------------------------------------------
export const RIV_TABLE_1_3 = Object.freeze({
  "PC1":                  [3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 1, 1],
  "PC2":                  [3, 3, 3, 3, 2, 2, 2, 2, 2, 1, 1, 0],
  "PC3":                  [3, 3, 3, 3, 2, 2, 2, 2, 2, 1, 0, -1],
  "PC4":                  [3, 3, 3, 3, 2, 2, 2, 2, 1, 0, -1, -2],
  "PC5":                  [3, 3, 3, 3, 2, 2, 1, 1, 0, -1, -2, -2],
  "PC6":                  [3, 2, 2, 2, 2, 1, 1, 0, -1, -2, -3, -3],
  "PC7":                  [3, 2, 2, 2, 1, 1, 0, -1, -2, -3, -3, -3],
  "IA Super":             [3, 2, 2, 2, 2, 1, 0, -1, -3, -3, -4, -4],
  "IA":                   [3, 2, 2, 2, 1, 0, -1, -2, -3, -4, -5, -5],
  "IB":                   [3, 2, 2, 1, 0, -1, -2, -3, -4, -5, -6, -6],
  "IC":                   [3, 2, 1, 0, -1, -2, -3, -4, -5, -6, -7, -8],
  "Not ice strengthened": [3, 1, 0, -1, -2, -3, -4, -5, -6, -7, -8, -8]
});

// Table 1.4 — Risk Index Values, decayed ice conditions [IMO-1519]. Use only when decay is confirmed by ice
// information / visual observation by personnel qualified under Polar Code chapter 12 [IMO-1519 1.1.3].
export const RIV_TABLE_1_4 = Object.freeze({
  "PC1":                  [3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 1, 1],
  "PC2":                  [3, 3, 3, 3, 2, 2, 2, 2, 2, 1, 1, 0],
  "PC3":                  [3, 3, 3, 3, 2, 2, 2, 2, 2, 1, 0, -1],
  "PC4":                  [3, 3, 3, 3, 2, 2, 2, 2, 1, 0, -1, -2],
  "PC5":                  [3, 3, 3, 3, 2, 2, 2, 2, 1, -1, -2, -2],
  "PC6":                  [3, 2, 2, 2, 2, 1, 2, 1, 0, -2, -3, -3],
  "PC7":                  [3, 2, 2, 2, 1, 1, 1, 0, -1, -3, -3, -3],
  "IA Super":             [3, 2, 2, 2, 2, 1, 1, 0, -1, -3, -4, -4],
  "IA":                   [3, 2, 2, 2, 1, 0, 0, -1, -2, -4, -5, -5],
  "IB":                   [3, 2, 2, 1, 0, -1, -1, -2, -3, -5, -6, -6],
  "IC":                   [3, 2, 1, 0, -1, -2, -2, -3, -4, -6, -7, -8],
  "Not ice strengthened": [3, 1, 0, -1, -2, -3, -3, -4, -5, -7, -8, -8]
});

/** RIV row for an ice class: index 0 = ice free, index t.col = ice type t. */
export function rivRow(iceClass, decayed = false) {
  const row = (decayed ? RIV_TABLE_1_4 : RIV_TABLE_1_3)[iceClass];
  if (!row) throw new RangeError(`Unknown ice class ${iceClass}`);
  return row;
}

// Table 1.1 — RIO criteria [IMO-1519]
export const RIO_LEVELS = Object.freeze({
  NORMAL: { code: "NORMAL", label: "Normal operation" },
  ELEVATED: { code: "ELEVATED", label: "Elevated operational risk" },
  SPECIAL: { code: "SPECIAL", label: "Operation subject to special consideration" }
});

/** Operational level for a RIO value and ice class [IMO-1519 Table 1.1]. */
export function rioLevel(rio, iceClass) {
  if (rio >= 0) return "NORMAL";
  if (isPolarClass(iceClass)) return rio >= -10 ? "ELEVATED" : "SPECIAL";
  return "SPECIAL";
}

// Table 1.2 — recommended speed limits for elevated risk operations, knots [IMO-1519]
export function elevatedSpeedLimit(iceClass) {
  if (iceClass === "PC1") return 11;
  if (iceClass === "PC2") return 8;
  if (iceClass === "PC3" || iceClass === "PC4" || iceClass === "PC5") return 5;
  return 3; // below PC5
}

// ---------------------------------------------------------------------------------------------------------
// Egg Code tables [WMO-259]
// ---------------------------------------------------------------------------------------------------------
export const EGG_STAGE_CODES = Object.freeze([
  { code: "1",  label: "New ice" },
  { code: "2",  label: "Nilas, ice rind" },
  { code: "3",  label: "Young ice" },
  { code: "4",  label: "Grey ice" },
  { code: "5",  label: "Grey-white ice" },
  { code: "6",  label: "First-year ice" },
  { code: "7",  label: "Thin first-year ice" },
  { code: "8",  label: "Thin first-year ice, first stage" },
  { code: "9",  label: "Thin first-year ice, second stage" },
  { code: "1.", label: "Medium first-year ice" },
  { code: "4.", label: "Thick first-year ice" },
  { code: "7.", label: "Old ice" },
  { code: "8.", label: "Second-year ice" },
  { code: "9.", label: "Multi-year ice" },
  { code: "▲.", label: "Ice of land origin" }
]);

// Egg stage code -> POLARIS ice-type key used when the RIO is computed from the Egg Code alone (ice chart, no
// confirmed observation): conservative columns [IMO-1519 1.1.2].
export const EGG_TO_POLARIS = Object.freeze({
  "1": "new", "2": "new", "3": "gw", "4": "grey", "5": "gw", "6": "tfy2", "7": "tfy2", "8": "tfy1", "9": "tfy2",
  "1.": "mfy", "4.": "tkfy", "7.": "hmy", "8.": "sy", "9.": "hmy"
});

export const FORM_CODES = Object.freeze([
  { code: "0", label: "Pancake ice", size: "0.3–3 m" },
  { code: "1", label: "Small ice cake, brash ice", size: "< 2 m" },
  { code: "2", label: "Ice cake", size: "2–20 m" },
  { code: "3", label: "Small floe", size: "20–100 m" },
  { code: "4", label: "Medium floe", size: "100–500 m" },
  { code: "5", label: "Big floe", size: "500 m–2 km" },
  { code: "6", label: "Vast floe", size: "2–10 km" },
  { code: "7", label: "Giant floe", size: "> 10 km" },
  { code: "8", label: "Fast ice", size: "—" },
  { code: "9", label: "Icebergs, growlers or floebergs", size: "—" },
  { code: "X", label: "Undetermined or unknown", size: "—" }
]);
// Representative floe diameter (m) per form code: used for the 2D/3D floe texture and radar texture (OWN).
export const FORM_FLOE_M = Object.freeze({ "0": 2, "1": 1.5, "2": 10, "3": 60, "4": 250, "5": 1000, "6": 4000, "7": 12000, "8": 0, "X": 40 });

// Concentration classes and WMO concentration colours [JCOMM-CC]
export const CT_CLASSES = Object.freeze([
  { key: "if", label: "Ice free",                 min: 0,    max: 0.05, color: "#0064ff" },
  { key: "ow", label: "Open water (< 1/10)",      min: 0.05, max: 1,    color: "#96c8ff" },
  { key: "vod", label: "Very open drift 1–3/10",  min: 1,    max: 3.5,  color: "#8cffa0" },
  { key: "od", label: "Open drift 4–6/10",        min: 3.5,  max: 6.5,  color: "#ffff00" },
  { key: "cd", label: "Close drift 7–8/10",       min: 6.5,  max: 8.5,  color: "#ff7d07" },
  { key: "vcd", label: "Very close / compact 9–10/10", min: 8.5, max: 10.01, color: "#ff0000" }
]);
export const FAST_ICE_COLOR = "#969696";

export function ctClass(ct) {
  for (const c of CT_CLASSES) if (ct < c.max) return c;
  return CT_CLASSES[CT_CLASSES.length - 1];
}

// ---------------------------------------------------------------------------------------------------------
// Icebergs [IIP] + PWOM stand-off (OWN). height/len in m above the waterline; draft factor OWN (pinnacled/
// dome bergs ~3x height; tabular deeper). standoff = PWOM safe stand-off distance [IMO-1519 1.7.3], OWN values.
// rcs = relative radar cross-section index used by the radar model (OWN).
// ---------------------------------------------------------------------------------------------------------
export const BERG_SIZES = Object.freeze({
  growler:   { label: "Growler",            hMin: 0,  hMax: 1,   lMin: 0,   lMax: 5,   h: 0.8, len: 4,   draftK: 4.0, standoffNm: 0.25, windK: 0.025 },
  bergy_bit: { label: "Bergy bit",          hMin: 1,  hMax: 5,   lMin: 5,   lMax: 15,  h: 3,   len: 11,  draftK: 4.0, standoffNm: 0.30, windK: 0.020 },
  small:     { label: "Small berg",         hMin: 5,  hMax: 15,  lMin: 15,  lMax: 60,  h: 11,  len: 45,  draftK: 3.5, standoffNm: 0.50, windK: 0.018 },
  medium:    { label: "Medium berg",        hMin: 16, hMax: 45,  lMin: 61,  lMax: 120, h: 32,  len: 95,  draftK: 3.0, standoffNm: 0.80, windK: 0.015 },
  large:     { label: "Large berg",         hMin: 46, hMax: 75,  lMin: 121, lMax: 200, h: 60,  len: 170, draftK: 2.6, standoffNm: 1.00, windK: 0.012 },
  very_large:{ label: "Very large berg",    hMin: 76, hMax: 150, lMin: 201, lMax: 600, h: 90,  len: 320, draftK: 2.4, standoffNm: 1.50, windK: 0.010 }
});
export const BERG_SIZE_KEYS = Object.freeze(Object.keys(BERG_SIZES));

// ---------------------------------------------------------------------------------------------------------
// Radar (OWN, after typical ice-navigation guidance): calm-sea detection range (nm) of ice targets for a
// 25–30 m antenna, X-band (3 cm) and S-band (10 cm). Small ice (growlers, bergy bits) is lost in sea clutter;
// S-band suffers less from sea clutter and precipitation, X-band resolves better in calm water.
// ---------------------------------------------------------------------------------------------------------
export const RADAR_BANDS = Object.freeze({
  X: { label: "X-band 9.4 GHz", scanS: 2.5, clutterBase: 0.4, clutterPerSS: 0.55, clutterPd: 0.12, snowAtt: 0.09, beamDeg: 1.0 },
  S: { label: "S-band 3.0 GHz", scanS: 3.0, clutterBase: 0.25, clutterPerSS: 0.32, clutterPd: 0.25, snowAtt: 0.02, beamDeg: 1.9 }
});
export const RADAR_DET_NM = Object.freeze({
  growler:    { X: 2.0,  S: 1.6 },
  bergy_bit:  { X: 3.5,  S: 3.0 },
  small:      { X: 6.5,  S: 6.0 },
  medium:     { X: 10.5, S: 10.5 },
  large:      { X: 14.0, S: 14.0 },
  very_large: { X: 18.0, S: 18.0 },
  vessel:     { X: 12.0, S: 12.0 }      // icebreaker / ship (steel, large RCS)
});
// Visual (lookout) detection range in good visibility, daylight (OWN); reduced by swell for small ice:
// growler/bergy bit × (1 − sea state / 12). The effective range is min(this, visibility).
export const VISUAL_DET_NM = Object.freeze({ growler: 1.0, bergy_bit: 2.5, small: 6, medium: 10, large: 14, very_large: 16 });
// Scan-to-scan integration ("ice mode") multiplies the in-clutter Pd of small ice targets (OWN).
export const ICE_MODE_GAIN = 2.2;
export const RADAR_ANTENNA_M = 28;  // antenna height above water (OWN)

// ---------------------------------------------------------------------------------------------------------
// Ship performance in ice (OWN, illustrative). hCap = equivalent level-ice thickness (m) at which the ship
// still makes 3 kn at full power. Attainable speed v(h) = V_ow * exp(-k h), k = ln(V_ow/3)/hCap.
// ---------------------------------------------------------------------------------------------------------
export const ICE_CAPABILITY_M = Object.freeze({
  "PC1": 3.0, "PC2": 2.5, "PC3": 2.0, "PC4": 1.6, "PC5": 1.25, "PC6": 1.0, "PC7": 0.8,
  "IA Super": 1.0, "IA": 0.8, "IB": 0.6, "IC": 0.4, "Not ice strengthened": 0.2
});

// ---------------------------------------------------------------------------------------------------------
// Spray icing (Overland 1986) [OVERLAND]: PPR = Va (Tf − Ta) / (1 + 0.3 (Tw − Tf)), Va m/s, Tf = −1.7 °C.
// ---------------------------------------------------------------------------------------------------------
export const SEA_FREEZE_C = -1.7;
export const ICING_CLASSES = Object.freeze([
  { key: "none", label: "None", max: 0, cmh: "0" },
  { key: "light", label: "Light", max: 22.4, cmh: "< 0.7 cm/h" },
  { key: "moderate", label: "Moderate", max: 53.3, cmh: "0.7–2.0 cm/h" },
  { key: "heavy", label: "Heavy", max: 83.0, cmh: "2.0–4.0 cm/h" },
  { key: "extreme", label: "Extreme", max: Infinity, cmh: "> 4.0 cm/h" }
]);
export function sprayIcing(windKn, airC, seaC) {
  const va = windKn * 0.514444;
  const ppr = va * (SEA_FREEZE_C - airC) / (1 + 0.3 * (seaC - SEA_FREEZE_C));
  if (ppr <= 0) return { ppr, cls: ICING_CLASSES[0] };
  return { ppr, cls: ICING_CLASSES.find(c => c.key !== "none" && ppr < c.max) };
}

// ---------------------------------------------------------------------------------------------------------
// Polar Code chapter 9 / 12 / 1.3 checks [PC] — the engine evaluates each one every rule cycle.
// ---------------------------------------------------------------------------------------------------------
export const POLAR_CODE_CHECKS = Object.freeze([
  { id: "ice_info",   ref: "PC 9.3.1",       text: "Means to receive and display current ice information (ice chart age)" },
  { id: "echo",       ref: "PC 9.3.2.1.1",   text: "Two independent echo sounders / two independent transducers" },
  { id: "antenna",    ref: "PC 9.3.2.1.3",   text: "Ice accretion prevented on navigation/communication antennas" },
  { id: "heading",    ref: "PC 9.3.2.2",     text: "Two independent non-magnetic heading sources" },
  { id: "gnss_cmp",   ref: "PC 9.3.2.3",     text: "North of 80° N: GNSS compass (or equivalent) in use" },
  { id: "lights",     ref: "PC 9.3.2.4",     text: "Two remotely rotatable narrow-beam searchlights (not in 24 h daylight)" },
  { id: "pst",        ref: "PC 1.3 / PST",   text: "Air temperature above the Polar Service Temperature" },
  { id: "navigator",  ref: "PC 12",          text: "Ice navigator (qualified officer) on the bridge in ice" },
  { id: "polaris",    ref: "PC 1.5 / POLARIS", text: "Operation inside the PWOM limits (RIO level, speed limit)" },
  { id: "glacial",    ref: "POLARIS 1.7",    text: "Glacial ice: stand-off distance observed" }
]);
