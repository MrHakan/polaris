// performance.mjs — what the ship can do: speed in ice, stopping, safe speed, compass error, lookout range.

import { ICE_CAPABILITY_M, VISUAL_DET_NM } from "./tables.mjs";
import { clamp, DEG } from "./world.mjs";
import { REACTION_S, STOP_K } from "./constants.mjs";

/** Attainable speed (kn) in ice of equivalent thickness hEq (m) and pressure index P (OWN h–v curve). */
export function attainableSpeed(hEq, pressure, iceClass, vOw) {
  const hCap = ICE_CAPABILITY_M[iceClass];
  const k = Math.log(vOw / 3) / hCap;
  return vOw * Math.exp(-k * Math.max(0, hEq)) * (1 - 0.22 * clamp(pressure, 0, 3));
}

/** Stopping distance (nm): reaction run + crash stop, shortened in ice. */
export function stoppingDistance(v, ct = 0) {
  return v * REACTION_S / 3600 + STOP_K * (1 - 0.6 * clamp(ct, 0, 10) / 10) * v * v;
}

/** Highest speed (kn) that stops within `rangeNm` − 0.1 nm margin. */
export function safeSpeedFor(rangeNm, ct = 0) {
  const avail = rangeNm - 0.1;
  if (avail <= 0) return 0;
  const k = STOP_K * (1 - 0.6 * clamp(ct, 0, 10) / 10), b = REACTION_S / 3600;
  return (-b + Math.sqrt(b * b + 4 * k * avail)) / (2 * k);
}

/** Uncorrected gyro speed error (deg): tan δ = V cos C / (900 cos φ). */
export function gyroSpeedError(vKn, courseDeg, latDeg) {
  return Math.atan(vKn * Math.cos(courseDeg * DEG) / (900 * Math.cos(latDeg * DEG))) / DEG;
}

/** Lookout detection range (nm) of an ice target of `size` in visibility `visNm` and sea state `ss`. */
export function visualRange(size, visNm, ss) {
  const small = size === "growler" || size === "bergy_bit";
  return Math.min(visNm, VISUAL_DET_NM[size] * (small ? Math.max(0.2, 1 - ss / 12) : 1));
}
