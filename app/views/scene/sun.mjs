// sun.mjs — where the sun stands over the sound at the time on the clock.

const DEG = Math.PI / 180;

/** Unit vector towards the sun in scene axes (x east, y up, z south); never lower than 3° so the ice stays lit. */
export function sunDirection(dateStr, clock, latDeg, lonDeg) {
  const d = new Date(`${dateStr || "2026-05-24"}T00:00:00Z`);
  const start = Date.UTC(d.getUTCFullYear(), 0, 0);
  const N = Math.floor((d.getTime() - start) / 86400000);
  const decl = 23.44 * Math.sin(2 * Math.PI * (284 + N) / 365) * DEG;
  const [hh, mm, ss] = String(clock || "08:00:00").split(":").map(Number);
  const utc = hh + mm / 60 + (ss || 0) / 3600;
  const H = ((utc + lonDeg / 15) - 12) * 15 * DEG;
  const phi = latDeg * DEG;
  const sinE = Math.sin(phi) * Math.sin(decl) + Math.cos(phi) * Math.cos(decl) * Math.cos(H);
  const elev = Math.asin(Math.max(-1, Math.min(1, sinE)));
  const az = (Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(decl) * Math.cos(phi)) / DEG + 180 + 360) % 360;
  const e = Math.max(elev, 3 * DEG);
  return [Math.sin(az * DEG) * Math.cos(e), Math.sin(e), -Math.cos(az * DEG) * Math.cos(e)];
}
