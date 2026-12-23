// noise.mjs — the float32-exact hash and floe-edge noise shared by JavaScript (geometry built near the ship) and GLSL
// (procedural ice beyond it), so both see the same floes.

import { hash2 } from "../../../sim/world.mjs";

export const JIT = 0.8;                 // Voronoi site jitter (fraction of a lattice cell)

const f32 = Math.fround;
const fr = x => f32(x - Math.floor(x));
const mod4096 = x => f32(((x % 4096) + 4096) % 4096);
const K1 = f32(0.1031), K2 = f32(0.1030), K3 = f32(0.0973), K33 = f32(33.33);
export function hash22(px, py) {
  px = mod4096(px); py = mod4096(py);
  let a = fr(f32(px * K1)), b = fr(f32(py * K2)), c = fr(f32(px * K3));
  const d = f32(f32(f32(a * f32(b + K33)) + f32(b * f32(c + K33))) + f32(c * f32(a + K33)));
  a = f32(a + d); b = f32(b + d); c = f32(c + d);
  return [fr(f32(f32(a + b) * c)), fr(f32(f32(a + c) * b))];
}
export const presentProb = cov => Math.min(1, Math.max(0, cov * 1.1 + (cov > 0.93 ? 0.2 : 0)));
export const gapOf = (s, cov, pres) => s * (0.012 + 0.16 * (1 - cov)) * (pres > 0.5 ? 0.4 : 1);
function vnoiseJS(px, py) {
  const ix = Math.floor(px), iy = Math.floor(py);
  let fx = px - ix, fy = py - iy;
  fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
  const a = hash22(ix, iy)[0], b = hash22(ix + 1, iy)[0], c = hash22(ix, iy + 1)[0], d = hash22(ix + 1, iy + 1)[0];
  const ab = a + (b - a) * fx, cd = c + (d - c) * fx;
  return ab + (cd - ab) * fy;
}
function warpOf(mx, my, s) {
  const qx = mx / (0.8 * s), qy = my / (0.8 * s);
  return [
    s * 0.2 * (vnoiseJS(qx, qy) - 0.5 + 0.3 * (vnoiseJS(qx * 2.3 + 17, qy * 2.3 + 17) - 0.5)),
    s * 0.2 * (vnoiseJS(qx + 41, qy + 41) - 0.5 + 0.3 * (vnoiseJS(qx * 2.3 + 59, qy * 2.3 + 59) - 0.5))
  ];
}
/** Inverse of w = m + warp(m): material point whose warped position is (wx, wy). */
export function unwarp(wx, wy, s) {
  let mx = wx, my = wy;
  for (let k = 0; k < 4; k++) { const w = warpOf(mx, my, s); mx = wx - w[0]; my = wy - w[1]; }
  return [mx, my];
}

export const GLSL_HASH = `
vec2 hash22(vec2 p) {
  p = mod(p, 4096.0);
  vec3 p3 = fract(vec3(p.x * 0.1031, p.y * 0.1030, p.x * 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract(vec2((p3.x + p3.y) * p3.z, (p3.x + p3.z) * p3.y));
}
float presentProb(float cov) { return clamp(cov * 1.1 + (cov > 0.93 ? 0.2 : 0.0), 0.0, 1.0); }
float gapOf(float s, float cov, float pres) { return s * (0.012 + 0.16 * (1.0 - cov)) * (pres > 0.5 ? 0.4 : 1.0); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  float a = hash22(i).x, b = hash22(i + vec2(1.0, 0.0)).x, c = hash22(i + vec2(0.0, 1.0)).x, d = hash22(i + vec2(1.0, 1.0)).x;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
// Floe-edge warp (irregular floe outlines), in units of the floe spacing s.
vec2 warpOf(vec2 m, float s) {
  vec2 q = m / (0.8 * s);
  return s * vec2(vnoise(q) - 0.5 + 0.3 * (vnoise(q * 2.3 + 17.0) - 0.5), vnoise(q + 41.0) - 0.5 + 0.3 * (vnoise(q * 2.3 + 59.0) - 0.5)) * 0.2;
}
// Hummocks / rubble patches on a floe top: brightness term, density ~ ridged fraction.
float hummock(vec2 m, float rough) {
  float h = vnoise(m / 7.0) * 0.65 + vnoise(m / 2.1) * 0.35;
  return smoothstep(1.0 - rough * 0.9, 1.05 - rough * 0.9, h);
}
// Sastrugi: wind-carved snow ridges a few metres long, shaded by their slope towards the sun.
float sastrugi(vec2 m, vec3 sun) {
  vec2 q = vec2(dot(m, vec2(0.86, 0.51)) / 6.5, dot(m, vec2(-0.51, 0.86)) / 2.4);
  vec2 s = vec2(dot(sun.xz, vec2(0.86, -0.51)), dot(sun.xz, vec2(-0.51, -0.86)));
  float slope = vnoise(q) - vnoise(q + s * 0.32) + 0.5 * (vnoise(q * 2.7) - vnoise(q * 2.7 + s * 0.4));
  return clamp(slope, -0.5, 0.5) * 0.17;
}
`;

/** Value noise in three dimensions (iceberg surfaces). */
export function noise3(x, y, z, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const fx = x - xi, fy = y - yi, fz = z - zi;
  const s = t => t * t * (3 - 2 * t);
  const h = (a, b, c) => hash2(a * 73 + c * 19, b * 37 - c * 11, seed);
  const l = (a, b, t) => a + (b - a) * t;
  const u = s(fx), v = s(fy), w = s(fz);
  return l(l(l(h(xi, yi, zi), h(xi + 1, yi, zi), u), l(h(xi, yi + 1, zi), h(xi + 1, yi + 1, zi), u), v),
    l(l(h(xi, yi, zi + 1), h(xi + 1, yi, zi + 1), u), l(h(xi, yi + 1, zi + 1), h(xi + 1, yi + 1, zi + 1), u), v), w);
}
