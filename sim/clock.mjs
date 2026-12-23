// clock.mjs — simulated UTC clock.

/** Seconds after midnight of "HH:MM". */
export function parseStart(s = "06:00") {
  const m = /^(\d{1,2}):?(\d{2})$/.exec(String(s));
  if (!m) throw new RangeError(`Bad start time ${s}`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

/** HH:MM:SS (UTC) of `t` seconds after the start time. */
export function fmtClock(t, start = "06:00") {
  const base = typeof start === "number" ? start : parseStart(start);
  const s = Math.round(base + Math.max(0, t)) % 86400;
  const p = v => String(v).padStart(2, "0");
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}
