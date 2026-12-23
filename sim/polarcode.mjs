// polarcode.mjs — Polar Code chapter 9 / 12 and POLARIS checks, evaluated every rule cycle.

import { elevatedSpeedLimit, POLAR_CODE_CHECKS } from "./tables.mjs";
import { fmtLat } from "./world.mjs";
import { shipLat } from "./ship.mjs";
import { ICE_CHART_MAX_AGE_H } from "./constants.mjs";

const CHECKS = {
  ice_info: (_, c) => [c.ageH > ICE_CHART_MAX_AGE_H ? "CAUTION" : "OK", `ice chart ${c.ageH.toFixed(1)} h old`],
  echo: ({ SHIP }) => [SHIP.echo_sounders >= 2 ? "OK" : "FAIL", `${SHIP.echo_sounders} independent`],
  antenna: ({ S }) => [S.heaterOk ? "OK" : "FAIL", `heater ${S.heaterOk ? "on" : "FAILED"}, loss X ${S.lossDb.X.toFixed(1)} dB`],
  heading: ({ S }) => [S.heading.gnssOk ? "OK" : "FAIL", `gyro + ${S.heading.gnssOk ? "GNSS compass" : "— (GNSS compass failed)"}`],
  gnss_cmp: ctx => {
    const lat = shipLat(ctx), h = ctx.S.heading;
    return [lat < 80 ? "N/A" : h.gnssOk && h.selected === "gnss" ? "OK" : "FAIL", fmtLat(lat)];
  },
  lights: ({ S, SHIP }) => S.env.daylight24h
    ? ["N/A", "24 h daylight"]
    : [SHIP.searchlights >= 2 ? "OK" : "FAIL", `${SHIP.searchlights} searchlights`],
  pst: ({ S, SHIP }) => [
    S.env.airC < SHIP.pst_c ? "FAIL" : S.env.airC < SHIP.pst_c + 5 ? "CAUTION" : "OK",
    `${S.env.airC.toFixed(1)} °C vs PST ${SHIP.pst_c} °C`
  ],
  navigator: (_, c) => c.own.ct >= 1 ? ["OK", "in ice: ice navigator on bridge"] : ["N/A", "open water"],
  polaris: ({ S, iceClass }, { pol }) => [
    pol.level === "SPECIAL" ? "FAIL" : pol.level === "ELEVATED" ? (S.ship.stw <= elevatedSpeedLimit(iceClass) + 0.5 ? "CAUTION" : "FAIL") : "OK",
    `RIO ${pol.rio.toFixed(1)} ${pol.level.toLowerCase()}`
  ],
  glacial: (_, { nearestBerg: b }) => [
    !b ? "N/A" : b.d < 0 ? "FAIL" : "OK",
    b ? `${b.id} ${Math.max(0, b.d).toFixed(2)} nm outside stand-off` : "no glacial ice known"
  ]
};

/** [{id, ref, text, status "OK"|"CAUTION"|"FAIL"|"N/A", detail}] for the current rule cycle `c`. */
export function evaluatePolarCode(ctx, c) {
  return POLAR_CODE_CHECKS.map(check => {
    const [status, detail] = CHECKS[check.id](ctx, c);
    return { ...check, status, detail };
  });
}
