// view3d.mjs — 3D view of the POLARIS polar navigation simulator. Hand-written WebGL1, no library.
//
//   const v = createView3D(canvas, { world, ice, chart });
//   v.render(state);  v.resize();  v.setCamera("chase" | "bridge" | "orbit" | "top");  v.dispose();
//
// Scene space: metres, GL y-up. Map metres (east = x_nm·1852, north = y_nm·1852) map to scene X = east,
// Z = −north. Every mesh stores float32 vertices relative to its own float64 origin; each frame the render
// origin is the own ship, so all GPU coordinates stay small (no float32 jitter 60 km from the corner).
//
// Ice: one procedural "ice plane" covers the whole area. Its fragment shader reads the ice grid from three data
// textures (concentration / thickness / new ice / fast ice, material displacement ox−x, floe form / pressure /
// ridging / sail) and draws Voronoi floes in MATERIAL coordinates (so the pattern drifts with the ice), leads,
// nilas, ridges, brash in the ship's channel, and fades to the mean coverage where floes are sub-pixel.
// Near the ship (≤ 1.5 nm) the same floes (same hash, same Voronoi, same gap rule) are built as real extruded
// geometry with freeboard and submerged sides, and rubble ridges as 3D piles; the plane discards those floes.
// All of this is read-only on world / ice / state.

import { ICE_TYPES, NT, TYPE_INDEX, FORM_CODES, FORM_FLOE_M } from "./tables.mjs";
import { fbm, hash2 } from "./world.mjs";

const NM = 1852;
const DEG = Math.PI / 180;
const JIT = 0.8;                 // Voronoi site jitter (fraction of a lattice cell)
const RIDGE_S = 220;             // ridge lattice (m, material space)
const NEAR_R = 1500;             // CPU floes inside this radius (m) …
const NEAR_PER_S = 25;           // … and inside 25 floe spacings
const MIN_CPU_FLOE = 20;         // smaller floes stay procedural
const RIDGE_R = 2600;            // CPU ridges inside this radius (m)
const REBUILD_M = 0.25 * NM;     // rebuild near geometry after this much ship motion
const TRACK_N = 24;
const FLOE_OF_IDX = FORM_CODES.map(f => {
  const v = FORM_FLOE_M[f.code];
  return v && v > 0 ? v : 40;    // fast ice ("8"), icebergs ("9"), unknown: 40 m texture scale
});

// ---------------------------------------------------------------------------------------------------------
// Float32-exact hash shared by JS (geometry) and GLSL (procedural ice) so both see the same floes.
// ---------------------------------------------------------------------------------------------------------
const f32 = Math.fround;
const fr = x => f32(x - Math.floor(x));
const mod4096 = x => f32(((x % 4096) + 4096) % 4096);
const K1 = f32(0.1031), K2 = f32(0.1030), K3 = f32(0.0973), K33 = f32(33.33);
function hash22(px, py) {
  px = mod4096(px); py = mod4096(py);
  let a = fr(f32(px * K1)), b = fr(f32(py * K2)), c = fr(f32(px * K3));
  const d = f32(f32(f32(a * f32(b + K33)) + f32(b * f32(c + K33))) + f32(c * f32(a + K33)));
  a = f32(a + d); b = f32(b + d); c = f32(c + d);
  return [fr(f32(f32(a + b) * c)), fr(f32(f32(a + c) * b))];
}
const presentProb = cov => Math.min(1, Math.max(0, cov * 1.1 + (cov > 0.93 ? 0.2 : 0)));
const gapOf = (s, cov, pres) => s * (0.012 + 0.16 * (1 - cov)) * (pres > 0.5 ? 0.4 : 1);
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
function unwarp(wx, wy, s) {
  let mx = wx, my = wy;
  for (let k = 0; k < 4; k++) { const w = warpOf(mx, my, s); mx = wx - w[0]; my = wy - w[1]; }
  return [mx, my];
}

const GLSL_HASH = `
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
`;

// ---------------------------------------------------------------------------------------------------------
// Small matrix helpers (column-major Float32Array)
// ---------------------------------------------------------------------------------------------------------
function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}
function lookAt(e, t, u) {
  let zx = e[0] - t[0], zy = e[1] - t[1], zz = e[2] - t[2];
  let l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
  let xx = u[1] * zz - u[2] * zy, xy = u[2] * zx - u[0] * zz, xz = u[0] * zy - u[1] * zx;
  l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  return new Float32Array([xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
    -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1]);
}
function rotY(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]);
}
const IDENT = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// ---------------------------------------------------------------------------------------------------------
// Mesh builder: positions / normals / colours (+ optional site), auto-split into ≤ 65000-vertex chunks.
// ---------------------------------------------------------------------------------------------------------
class MeshBuilder {
  constructor() { this.chunks = []; this.newChunk(); }
  newChunk() {
    this.c = { p: [], n: [], col: [], s: [], idx: [], nv: 0 };
    this.chunks.push(this.c);
  }
  ensure(k) { if (this.c.nv + k > 65000) this.newChunk(); }
  v(x, y, z, nx, ny, nz, r, g, b, a = 1, sx = 0, sz = 0) {
    const c = this.c;
    c.p.push(x, y, z); c.n.push(nx, ny, nz);
    const q = v => Math.max(0, Math.min(255, Math.round(v * 255)));
    c.col.push(q(r), q(g), q(b), q(a));
    c.s.push(sx, sz);
    return c.nv++;
  }
  tri(a, b, c) { this.c.idx.push(a, b, c); }
  quad(a, b, c, d) { this.c.idx.push(a, b, c, a, c, d); }
}

// ---------------------------------------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------------------------------------
const PREC = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

const LIT_VS = `
attribute vec3 aPos; attribute vec3 aNor; attribute vec4 aCol; attribute vec2 aMat;
uniform mat4 uProj, uView, uModel; uniform vec3 uOffset;
varying vec3 vNor; varying vec4 vCol; varying vec3 vRel; varying vec2 vMat;
void main() {
  vMat = aMat;
  vec4 w = uModel * vec4(aPos, 1.0);
  w.xyz += uOffset;
  vRel = w.xyz;
  vNor = (uModel * vec4(aNor, 0.0)).xyz;
  vCol = aCol;
  gl_Position = uProj * uView * vec4(w.xyz, 1.0);
}`;

const LIT_FS = PREC + `
varying vec3 vNor; varying vec4 vCol; varying vec3 vRel; varying vec2 vMat;
uniform vec3 uSunDir, uSunCol, uAmb, uFogCol, uCamRel, uWaterDeep, uOrigin; uniform float uFogK, uFogS, uPixAng;
uniform vec2 uTrack[${TRACK_N}]; uniform float uTrackN, uChanW, uChannel;
${GLSL_HASH}
float chanDist(vec2 q) {
  float d = 1e9;
  for (int i = 0; i < ${TRACK_N - 1}; i++) {
    if (float(i) >= uTrackN - 1.0) break;
    vec2 a = uTrack[i], b = uTrack[i + 1], ab = b - a;
    float t = clamp(dot(q - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    d = min(d, length(q - a - ab * t));
  }
  return d;
}
void main() {
  // Ice broken by the own ship: the channel cuts through near-field floes and ridges.
  if (uChannel > 0.5 && vRel.y > -0.5 && chanDist(vRel.xz) < uChanW) discard;
  vec3 n = normalize(vNor);
  vec3 base = vCol.rgb;
  if (vCol.a < 0.75 && n.y > 0.7) {                     // snow-covered floe top (material coordinates)
    vec2 sc = vRel.xz + uOrigin.xz;
    vec2 m = vec2(sc.x, -sc.y) + vMat;
    vec3 V = vRel - uCamRel; float dist = length(V);
    float fp = dist * uPixAng / max(0.08, abs(V.y) / dist);
    float fine = 1.0 - smoothstep(0.6, 2.5, fp);
    float sn = vnoise(m / 9.0) * 0.6 + mix(0.5, vnoise(m / 2.3), fine) * 0.4;
    base *= 0.95 + 0.07 * sn;
    float hk = hummock(m, vCol.a / 0.7);
    base = mix(base, base * vec3(0.88, 0.91, 0.95), hk * 0.4 * (1.0 - smoothstep(1.0, 6.0, fp)));
  }
  float diff = max(dot(n, uSunDir), 0.0);
  float hemi = 0.78 + 0.22 * n.y;
  vec3 col = base * (uAmb * hemi + uSunCol * diff);
  if (vRel.y < 0.0) {                                   // submerged: blue-green, fading with depth
    float d = clamp(-vRel.y / 38.0, 0.0, 1.0);
    col = mix(col * vec3(0.45, 0.82, 0.86), uWaterDeep, 0.25 + 0.75 * d);
  }
  float f = exp(-uFogK * uFogS * length(vRel - uCamRel));
  gl_FragColor = vec4(mix(uFogCol, col, f), 1.0);
}`;

const FLAT_VS = `
attribute vec3 aPos; attribute vec4 aCol;
uniform mat4 uProj, uView; uniform vec3 uOffset;
varying vec4 vCol; varying vec3 vRel;
void main() { vRel = aPos + uOffset; vCol = aCol; gl_Position = uProj * uView * vec4(vRel, 1.0); }`;
const FLAT_FS = PREC + `
varying vec4 vCol; varying vec3 vRel;
uniform vec3 uFogCol, uCamRel; uniform float uFogK, uFogS;
void main() {
  float f = exp(-uFogK * uFogS * length(vRel - uCamRel));
  gl_FragColor = vec4(mix(uFogCol, vCol.rgb, f), vCol.a * f);
}`;

const SKY_VS = `
attribute vec2 aPos; attribute vec3 aRay;
varying vec3 vRay;
void main() { vRay = aRay; gl_Position = vec4(aPos, 0.9999, 1.0); }`;
const SKY_FS = PREC + `
varying vec3 vRay;
uniform vec3 uSunDir, uZenith, uHorizon, uFogCol, uSunCol; uniform float uFoggy;
void main() {
  vec3 r = normalize(vRay);
  float e = r.y;
  vec3 col = mix(uHorizon, uZenith, pow(clamp(e, 0.0, 1.0), 0.55));
  col = mix(col, uHorizon * 0.92, smoothstep(0.0, -0.08, e));
  float sd = max(dot(r, uSunDir), 0.0);
  col += uSunCol * (pow(sd, 900.0) * 6.0 + pow(sd, 40.0) * 0.25 + pow(sd, 6.0) * 0.08) * (1.0 - uFoggy * 0.85);
  col = mix(col, uFogCol, uFoggy * (0.55 + 0.45 * (1.0 - clamp(e * 3.0, 0.0, 1.0))));
  gl_FragColor = vec4(col, 1.0);
}`;

const WATER_VS = `
attribute vec2 aPos;
uniform mat4 uProj, uView; uniform vec3 uOrigin; uniform float uTime, uAmp; uniform vec2 uWind;
#ifdef USE_VTF
uniform sampler2D uTexA; uniform vec2 uSize;
#endif
varying vec3 vRel; varying vec3 vNor; varying vec2 vAbs;
void main() {
  vec2 xz = aPos;
  vec2 abs2 = xz + uOrigin.xz;
  float fade = 1.0 - smoothstep(900.0, 3500.0, length(xz));
#ifdef USE_VTF
  // Ice damps waves: none above ~3/10 local concentration, so wave crests never rise through floes.
  vec4 A = texture2DLod(uTexA, vec2(abs2.x, -abs2.y) / uSize, 0.0);
  float c = clamp((A.r + A.b) * 3.0, 0.0, 1.0);
  fade *= (1.0 - c) * (1.0 - c) * (1.0 - smoothstep(0.45, 0.55, A.a));
#endif
  float h = 0.0; vec2 g = vec2(0.0);
  vec2 d0 = uWind, d1 = vec2(-uWind.y, uWind.x);
  vec2 dirs[4];
  dirs[0] = d0; dirs[1] = normalize(d0 + 0.6 * d1); dirs[2] = normalize(d0 - 0.5 * d1); dirs[3] = normalize(d0 + 1.4 * d1);
  float lens[4]; lens[0] = 78.0; lens[1] = 47.0; lens[2] = 29.0; lens[3] = 17.0;
  float amps[4]; amps[0] = 1.0; amps[1] = 0.55; amps[2] = 0.32; amps[3] = 0.18;
  for (int i = 0; i < 4; i++) {
    float k = 6.2831853 / lens[i];
    float w = sqrt(9.81 * k);
    float ph = k * dot(dirs[i], abs2) - w * uTime + float(i) * 1.7;
    float a = uAmp * amps[i] * fade * (1.0 - smoothstep(lens[i] * 5.0, lens[i] * 14.0, length(xz)));
    h += a * sin(ph);
    g += a * k * cos(ph) * dirs[i];
  }
  vNor = normalize(vec3(-g.x, 1.0, -g.y));
  vRel = vec3(xz.x, h, xz.y);
  vAbs = abs2;
  gl_Position = uProj * uView * vec4(vRel, 1.0);
}`;
const WATER_FS = PREC + `
varying vec3 vRel; varying vec3 vNor; varying vec2 vAbs;
uniform vec3 uCamRel, uSunDir, uSunCol, uFogCol, uZenith, uHorizon, uWaterDeep; uniform float uFogK, uFogS, uTime, uRipple;
void main() {
  vec3 n = vNor;
  // small ripples for glitter
  float r1 = sin(dot(vAbs, vec2(0.71, 0.70)) * 0.9 + uTime * 2.1) + sin(dot(vAbs, vec2(-0.45, 0.89)) * 1.3 - uTime * 2.7);
  float r2 = cos(dot(vAbs, vec2(0.93, -0.36)) * 1.1 + uTime * 1.9) + cos(dot(vAbs, vec2(0.2, 0.98)) * 0.7 - uTime * 1.4);
  n = normalize(n + vec3(r1, 0.0, r2) * 0.035 * uRipple * (1.0 - smoothstep(60.0, 300.0, length(vRel - uCamRel))));
  vec3 V = vRel - uCamRel; float dist = length(V); vec3 v = V / dist;
  vec3 R = reflect(v, n);
  float cosT = max(dot(-v, n), 0.0);
  float F = 0.02 + 0.98 * pow(1.0 - cosT, 5.0);
  vec3 sky = mix(uHorizon, uZenith, pow(clamp(R.y, 0.0, 1.0), 0.6));
  vec3 col = mix(uWaterDeep, sky, F);
  col += uSunCol * pow(max(dot(R, uSunDir), 0.0), 220.0) * 2.5;
  float a = mix(0.70, 0.97, F);
  float f = exp(-uFogK * uFogS * dist);
  gl_FragColor = vec4(mix(uFogCol, col, f), mix(1.0, a, f));
}`;

const SNOW_VS = `
attribute vec3 aSeed;
uniform mat4 uProj, uView; uniform vec3 uCamRel, uCamAbs, uDrift; uniform float uTime, uBox, uSize;
varying float vA;
void main() {
  vec3 p = aSeed * uBox + uDrift * uTime - uCamAbs;
  p = mod(p, uBox) - 0.5 * uBox;
  p.x += sin(uTime * 1.3 + aSeed.y * 40.0) * 0.6;
  vec4 v = uView * vec4(uCamRel + p, 1.0);
  gl_Position = uProj * v;
  float z = max(-v.z, 0.5);
  gl_PointSize = clamp(uSize / z, 1.0, 7.0);
  vA = clamp(1.0 - length(p) / (0.55 * uBox), 0.0, 1.0);
}`;
const SNOW_FS = PREC + `
varying float vA;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float a = smoothstep(0.5, 0.15, length(c)) * vA * 0.9;
  if (a < 0.02) discard;
  gl_FragColor = vec4(0.97, 0.98, 1.0, a);
}`;

const ICE_VS = `
attribute vec3 aPos;
uniform mat4 uProj, uView; uniform vec3 uOffset;
varying vec3 vAbs; varying vec3 vRel;
void main() { vAbs = aPos; vRel = aPos + uOffset; gl_Position = uProj * uView * vec4(vRel, 1.0); }`;

const ICE_FS = PREC + `
varying vec3 vAbs; varying vec3 vRel;
uniform sampler2D uTexA, uTexB, uTexC;
uniform vec2 uN, uSize;
uniform float uFloe[11];
uniform vec2 uNearC; uniform float uNearR, uRidgeR, uRidgeS;
uniform vec2 uTrack[${TRACK_N}]; uniform float uTrackN, uChanW;
uniform vec3 uCamRel, uSunDir, uSunCol, uAmb, uFogCol; uniform float uFogK, uFogS, uPixAng;
${GLSL_HASH}
vec2 uvOf(vec2 pm) { return pm / uSize; }
vec4 tA(vec2 pm) { return texture2D(uTexA, uvOf(pm)); }
vec4 tC(vec2 pm) { return texture2D(uTexC, uvOf(pm)); }
float b255(float v) { return floor(v * 255.0 + 0.5); }
vec2 dec(vec4 t) { return vec2((b255(t.r) * 256.0 + b255(t.g)) * 0.5 - 16384.0, (b255(t.b) * 256.0 + b255(t.a)) * 0.5 - 16384.0); }
vec2 dispAt(vec2 pm) {
  vec2 tc = pm / uSize * uN - 0.5;
  vec2 i0 = floor(tc), f = tc - i0;
  vec2 lo = 0.5 / uN, hi = 1.0 - 0.5 / uN;
  vec2 u00 = clamp((i0 + 0.5) / uN, lo, hi), u11 = clamp((i0 + 1.5) / uN, lo, hi);
  vec2 a = dec(texture2D(uTexB, u00)), b = dec(texture2D(uTexB, vec2(u11.x, u00.y)));
  vec2 c = dec(texture2D(uTexB, vec2(u00.x, u11.y))), d = dec(texture2D(uTexB, u11));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float chanDist(vec2 q) {          // q: map metres (east, north)
  float d = 1e9;
  for (int i = 0; i < ${TRACK_N - 1}; i++) {
    if (float(i) >= uTrackN - 1.0) break;
    vec2 a = uTrack[i], b = uTrack[i + 1], ab = b - a;
    float t = clamp(dot(q - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    d = min(d, length(q - a - ab * t));
  }
  return d;
}
float floeSize(float idx) {
  float s = 40.0;
  for (int k = 0; k < 11; k++) if (abs(float(k) - idx) < 0.5) s = uFloe[k];
  return s;
}
vec3 iceTop(float h) {
  vec3 c = mix(vec3(0.50, 0.56, 0.60), vec3(0.70, 0.75, 0.79), smoothstep(0.08, 0.14, h));
  c = mix(c, vec3(0.84, 0.88, 0.91), smoothstep(0.15, 0.26, h));
  return mix(c, vec3(0.95, 0.97, 0.99), smoothstep(0.28, 0.45, h));
}
void main() {
  vec2 p = vec2(vAbs.x, -vAbs.z);
  if (p.x < 0.0 || p.y < 0.0 || p.x > uSize.x || p.y > uSize.y) discard;
  vec4 A = tA(p);
  if (A.a > 0.55) discard;                                  // fast ice: separate mesh
  float ctOld = A.r, hOld = A.g * 4.0, newC = A.b;
  if (ctOld < 0.004 && newC < 0.004) discard;
  vec4 C = tC(p);
  float idx = floor(C.r * 255.0 / 20.0 + 0.5);
  float s = floeSize(idx);
  vec3 V = vRel - uCamRel; float dist = length(V); vec3 vd = V / dist;
  float fp = dist * uPixAng / max(0.08, abs(vd.y));
  vec2 m = p + dispAt(p);
  float chD = chanDist(p);
  bool inChan = chD < uChanW;
  float sc = inChan ? 3.5 : s;

  // Voronoi in (warped) material space (iq's border distance)
  vec2 mw = m + (inChan ? vec2(0.0) : warpOf(m, sc));
  vec2 x = mw / sc, n = floor(x), fx = x - n;
  vec2 mg = vec2(0.0), mr = vec2(0.0); float md = 8.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 g = vec2(float(i), float(j));
    vec2 o = 0.5 + (hash22(n + g) - 0.5) * ${JIT.toFixed(2)};
    vec2 r = g + o - fx; float d = dot(r, r);
    if (d < md) { md = d; mr = r; mg = g; }
  }
  float ed = 8.0;
  for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
    vec2 g = mg + vec2(float(i), float(j));
    vec2 o = 0.5 + (hash22(n + g) - 0.5) * ${JIT.toFixed(2)};
    vec2 r = g + o - fx;
    if (dot(mr - r, mr - r) > 1e-5) ed = min(ed, dot(0.5 * (mr + r), normalize(r - mr)));
  }
  vec2 cellId = n + mg;
  vec2 siteM = (cellId + 0.5 + (hash22(cellId) - 0.5) * ${JIT.toFixed(2)}) * sc;
  vec2 siteCur = p + (siteM - mw);
  vec4 As = tA(siteCur), Cs = tC(siteCur);
  float chanCov = min(0.6, (ctOld + newC) * 0.9);         // broken ice in the ship's channel
  float covS = inChan ? chanCov : As.r;
  float presS = floor(Cs.g * 255.0 / 85.0 + 0.5);
  vec2 hp = hash22(cellId + vec2(1291.0, 2741.0));
  bool present = hp.x < (inChan ? chanCov : presentProb(covS));
  float g = inChan ? sc * 0.16 : gapOf(sc, covS, presS);
  float e = ed * sc - 0.5 * g;
  if (idx < 0.5 && !inChan) e = 0.43 * sc - length(mr) * sc;   // pancake ice: round cakes
  // CPU-built floe here? (same site test as the geometry builder)
  if (!inChan && sc >= ${MIN_CPU_FLOE.toFixed(1)} && present && As.a < 0.45 &&
      abs(floeSize(floor(Cs.r * 255.0 / 20.0 + 0.5)) - sc) < 0.5 &&
      length(siteCur - uNearC) < min(uNearR, ${NEAR_PER_S.toFixed(1)} * sc) && chanDist(siteCur) >= uChanW && e > -fp) discard;

  float t = smoothstep(0.12, 0.45, fp / sc);
  float aD = present ? smoothstep(-fp, fp, e) : 0.0;
  float avg = inChan ? chanCov * 0.9 : ctOld;
  float iceA = mix(aD, avg, t);
  float rimW = clamp(sc * 0.05, 0.25, 5.0);
  float rim = present ? 1.0 - smoothstep(0.0, max(rimW, fp), e) : 0.0;
  float hTop = inChan ? max(hOld, 0.3) : hOld;
  vec3 top = iceTop(hTop) * (0.97 + 0.06 * hp.y);
  float sn = vnoise(m / 9.0) * 0.6 + vnoise(m / 2.3) * 0.4;
  top *= 0.96 + 0.06 * sn;
  float rough = clamp(C.b * 1.8 + C.g * 0.8, 0.0, 1.0);
  top = mix(top, top * vec3(0.88, 0.91, 0.95), hummock(m, rough) * 0.4 * (1.0 - smoothstep(1.0, 6.0, fp)));
  vec3 iceCol = mix(top, vec3(0.42, 0.68, 0.74), rim * 0.6 * (1.0 - t));

  // Rubble ridges (beyond the 3D ridge radius); same lattice and rule as the geometry builder.
  if (C.b > 0.004 || C.g > 0.1) {
    vec2 xr = m / uRidgeS, nr = floor(xr);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
      vec2 id = nr + vec2(float(i), float(j));
      vec2 sM = (id + 0.5 + (hash22(id) - 0.5) * 0.8) * uRidgeS;
      vec2 sC = p + (sM - m);
      if (length(sC - uNearC) < uRidgeR) continue;
      vec4 Ar = tA(sC), Cr = tC(sC);
      if (Ar.r + Ar.b < 0.7) continue;
      float sail = Cr.a * 4.0, pr = floor(Cr.g * 255.0 / 85.0 + 0.5);
      vec2 h4 = hash22(id + vec2(37.0, 113.0));
      if (h4.x >= Cr.b * 2.4 * (1.0 + 0.6 * pr) || sail < 0.3) continue;
      float th = h4.y * 3.14159265;
      vec2 dir = vec2(cos(th), sin(th));
      float L = (0.55 + 0.4 * hash22(id + vec2(71.0, 19.0)).x) * uRidgeS;
      vec2 q = m - sM; float tt = clamp(dot(q, dir), -0.5 * L, 0.5 * L);
      vec2 perp = q - dir * tt; float dd = length(perp);
      float w = 3.0 * sail + 2.0;
      float ra = (1.0 - smoothstep(w - fp, w + fp, dd)) * min(1.0, w / max(fp, 0.001));
      if (ra > 0.0) {
        float side = sign(dir.x * q.y - dir.y * q.x);
        vec2 n2 = normalize(vec2(-dir.y, dir.x)) * side;
        float shade = 0.9 + 0.12 * dot(n2, normalize(vec2(uSunDir.x, -uSunDir.z))) * (1.0 - dd / w);
        float speck = vnoise(m / 1.3);
        vec3 rc = vec3(0.92, 0.95, 0.98) * shade * (0.86 + 0.2 * speck);
        iceCol = mix(iceCol, rc, ra * 0.9);
        iceA = max(iceA, ra);
      }
    }
  }
  // Nilas / new ice in the leads
  float nil = clamp(newC / max(1.0 - ctOld, 0.05), 0.0, 1.0);
  float pch = vnoise(m / 35.0) * 0.7 + vnoise(m / 9.0) * 0.3;
  float nilD = smoothstep(pch - 0.08, pch + 0.08, nil);
  float aN = mix(nilD, nil, smoothstep(5.0, 25.0, fp)) * 0.88;
  vec3 nilCol = vec3(0.30, 0.37, 0.41) * (0.92 + 0.12 * vnoise(m / 4.0));
  float alpha = iceA + (1.0 - iceA) * aN;
  if (alpha < 0.01) discard;
  vec3 col = (iceCol * iceA + nilCol * (1.0 - iceA) * aN) / alpha;
  col *= uAmb + uSunCol * max(uSunDir.y, 0.0);
  float f = exp(-uFogK * uFogS * dist);
  gl_FragColor = vec4(mix(uFogCol, col, f), alpha);
}`;

// ---------------------------------------------------------------------------------------------------------
// Sun position (UTC clock, chart date, lat/lon)
// ---------------------------------------------------------------------------------------------------------
function sunDirection(dateStr, clock, latDeg, lonDeg) {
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

// ---------------------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------------------
export function createView3D(canvas, { world, ice, chart, debug = {} } = {}) {
  if (!canvas || !world || !ice) throw new TypeError("createView3D(canvas, {world, ice, chart}) required");
  const W = world.width * NM, H = world.height * NM;          // domain size (map metres)
  const nx = world.nx, ny = world.ny, cellM = world.cell * NM, N = world.N;
  let gl = null, lost = false, disposed = false;
  let P = {};                                                   // programs
  let G = {};                                                   // static GPU meshes / textures
  let near = null;                                              // CPU floes + ridges (meshes + build centre)
  const bergMeshes = new Map();
  let lastIceVersion = -1, texDirty = true;
  let wake = null, route = null, routeKey = "";
  const t0 = performance.now();
  let lastFrame = { origin: [0, 0, 0] };

  // ---------------- camera ----------------
  const camDefaults = {
    chase: { yaw: 0, pitch: 14, dist: 420 },
    bridge: { yaw: 0, pitch: -3, fov: 60 },
    orbit: { yaw: 210, pitch: 24, dist: 1100 },
    top: { yaw: 0, pitch: 58, dist: 4200 }
  };
  const cam = { mode: "chase", s: JSON.parse(JSON.stringify(camDefaults)) };

  // ---------------- per-cell data (quantised exactly as uploaded) ----------------
  const qA = new Uint8Array(N * 4), qB = new Uint8Array(N * 4), qC = new Uint8Array(N * 4);
  const dX = new Float32Array(N), dY = new Float32Array(N);    // decoded displacement (m)
  const fastBlur = new Float32Array(N);

  // Static fast-ice indicator, blurred, with land next to fast ice counted as fast (no water gap at the coast).
  (function buildFastBlur() {
    const ind = new Float32Array(N);
    for (let i = 0; i < N; i++) ind[i] = ice.fast[i] ? 1 : 0;
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      const i = iy * nx + ix;
      if (!world.land[i]) continue;
      let f = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = ix + dx, yy = iy + dy;
        if (xx >= 0 && yy >= 0 && xx < nx && yy < ny && ice.fast[yy * nx + xx]) f = 1;
      }
      ind[i] = f;
    }
    for (let iy = 0; iy < ny; iy++) for (let ix = 0; ix < nx; ix++) {
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = Math.min(nx - 1, Math.max(0, ix + dx)), yy = Math.min(ny - 1, Math.max(0, iy + dy));
        s += ind[yy * nx + xx]; n++;
      }
      fastBlur[iy * nx + ix] = s / n;
    }
  })();

  function refreshCellData() {
    const valid = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      const o = i * NT;
      let ctOld = 0, hs = 0;
      for (let k = 1; k < NT; k++) { const c = ice.conc[o + k]; ctOld += c; hs += c * ICE_TYPES[k].h; }
      const newC = ice.conc[o + TYPE_INDEX.new];
      const hOld = ctOld > 0 ? hs / ctOld : 0;
      qA[i * 4] = Math.round(Math.min(1, ctOld / 10) * 255);
      qA[i * 4 + 1] = Math.round(Math.min(1, hOld / 4) * 255);
      qA[i * 4 + 2] = Math.round(Math.min(1, newC / 10) * 255);
      qA[i * 4 + 3] = Math.round(fastBlur[i] * 255);
      qC[i * 4] = Math.min(255, ice.floe[i] * 20);
      qC[i * 4 + 1] = Math.min(255, ice.pressure[i] * 85);
      qC[i * 4 + 2] = Math.round(Math.min(1, ice.ridged[i] / 10) * 255);
      qC[i * 4 + 3] = Math.round(Math.min(1, ice.sail[i] / 4) * 255);
      const ok = ice.ox[i] > -1e5;
      valid[i] = ok ? 1 : 0;
      if (ok) {
        const x = (i % nx + 0.5) * world.cell, y = (Math.floor(i / nx) + 0.5) * world.cell;
        dX[i] = (ice.ox[i] - x) * NM; dY[i] = (ice.oy[i] - y) * NM;
      }
    }
    // Fill cells without ice material (new leads) from valid neighbours so the pattern does not tear.
    for (let pass = 0; pass < 6; pass++) {
      let changed = false;
      for (let i = 0; i < N; i++) {
        if (valid[i]) continue;
        const ix = i % nx, iy = Math.floor(i / nx);
        let sx = 0, sy = 0, n = 0;
        for (const [ddx, ddy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const xx = ix + ddx, yy = iy + ddy;
          if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
          const j = yy * nx + xx;
          if (valid[j] === 1) { sx += dX[j]; sy += dY[j]; n++; }
        }
        if (n) { dX[i] = sx / n; dY[i] = sy / n; valid[i] = 2; changed = true; }
      }
      for (let i = 0; i < N; i++) if (valid[i] === 2) valid[i] = 1;
      if (!changed) break;
    }
    for (let i = 0; i < N; i++) {
      if (!valid[i]) { dX[i] = 0; dY[i] = 0; }
      const qx = Math.max(0, Math.min(65535, Math.round((dX[i] + 16384) * 2)));
      const qy = Math.max(0, Math.min(65535, Math.round((dY[i] + 16384) * 2)));
      qB[i * 4] = qx >> 8; qB[i * 4 + 1] = qx & 255; qB[i * 4 + 2] = qy >> 8; qB[i * 4 + 3] = qy & 255;
      dX[i] = qx / 2 - 16384; dY[i] = qy / 2 - 16384;
    }
  }

  // CPU mirrors of the texture lookups (texel-centre convention, clamp to edge).
  function bilinA(mx, my, ch) {
    let tx = mx / W * nx - 0.5, ty = my / H * ny - 0.5;
    tx = Math.max(0, Math.min(nx - 1, tx)); ty = Math.max(0, Math.min(ny - 1, ty));
    const ix = Math.min(nx - 2, Math.floor(tx)), iy = Math.min(ny - 2, Math.floor(ty));
    const fx = tx - ix, fy = ty - iy, i = iy * nx + ix;
    const a = qA[i * 4 + ch], b = qA[(i + 1) * 4 + ch], c = qA[(i + nx) * 4 + ch], d = qA[(i + nx + 1) * 4 + ch];
    return ((a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy) / 255;
  }
  function nearestC(mx, my, ch) {
    const ix = Math.max(0, Math.min(nx - 1, Math.floor(mx / W * nx))), iy = Math.max(0, Math.min(ny - 1, Math.floor(my / H * ny)));
    return qC[(iy * nx + ix) * 4 + ch];
  }
  function dispAt(mx, my) {
    let tx = mx / W * nx - 0.5, ty = my / H * ny - 0.5;
    const ix = Math.floor(tx), iy = Math.floor(ty), fx = tx - ix, fy = ty - iy;
    const at = (x, y) => Math.max(0, Math.min(ny - 1, y)) * nx + Math.max(0, Math.min(nx - 1, x));
    const i00 = at(ix, iy), i10 = at(ix + 1, iy), i01 = at(ix, iy + 1), i11 = at(ix + 1, iy + 1);
    return [
      (dX[i00] * (1 - fx) + dX[i10] * fx) * (1 - fy) + (dX[i01] * (1 - fx) + dX[i11] * fx) * fy,
      (dY[i00] * (1 - fx) + dY[i10] * fx) * (1 - fy) + (dY[i01] * (1 - fx) + dY[i11] * fx) * fy
    ];
  }
  /** Current position of material point (mx, my): fixed-point inversion of m = p + d(p). */
  function currentOf(mx, my) {
    let px = mx, py = my;
    for (let k = 0; k < 4; k++) { const d = dispAt(px, py); px = mx - d[0]; py = my - d[1]; }
    return [px, py];
  }
  const floeSizeIdx = idx => FLOE_OF_IDX[Math.max(0, Math.min(FLOE_OF_IDX.length - 1, Math.round(idx / 20)))];

  // ---------------- GL setup ----------------
  function compile(vs, fs, name) {
    const mk = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) {
        throw new Error(`${name} shader: ${gl.getShaderInfoLog(sh)}`);
      }
      return sh;
    };
    const p = gl.createProgram();
    gl.attachShader(p, mk(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw new Error(`${name} link: ${gl.getProgramInfoLog(p)}`);
    const prog = { p, a: {}, u: {} };
    const na = gl.getProgramParameter(p, gl.ACTIVE_ATTRIBUTES);
    for (let i = 0; i < na; i++) { const info = gl.getActiveAttrib(p, i); prog.a[info.name] = gl.getAttribLocation(p, info.name); }
    const nu = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < nu; i++) {
      const info = gl.getActiveUniform(p, i);
      const nm = info.name.replace(/\[0\]$/, "");
      prog.u[nm] = gl.getUniformLocation(p, info.name);
    }
    return prog;
  }

  const G_vtf = () => gl.getParameter(gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS) > 0;
  function initGL() {
    gl = canvas.getContext("webgl", { antialias: true, alpha: false, depth: true, premultipliedAlpha: false, powerPreference: "high-performance" })
      || canvas.getContext("experimental-webgl", { antialias: true, alpha: false, depth: true });
    if (!gl) throw new Error("WebGL is not available");
    P = {
      lit: compile(LIT_VS, LIT_FS, "lit"),
      flat: compile(FLAT_VS, FLAT_FS, "flat"),
      sky: compile(SKY_VS, SKY_FS, "sky"),
      water: compile((G_vtf() ? "#define USE_VTF\n" : "") + WATER_VS, WATER_FS, "water"),
      snow: compile(SNOW_VS, SNOW_FS, "snow"),
      ice: compile(ICE_VS, ICE_FS, "ice")
    };
    G = {};
    near = null; bergMeshes.clear(); wake = null; route = null; routeKey = "";
    lastIceVersion = -1; texDirty = true;
    G.texA = makeTex(gl.LINEAR); G.texB = makeTex(gl.NEAREST); G.texC = makeTex(gl.NEAREST);
    G.terrain = uploadBuilder(buildTerrain());
    G.fast = uploadBuilder(buildFastIce());
    G.icePlane = buildIcePlane();
    G.water = buildWater();
    G.sky = { buf: gl.createBuffer(), ray: gl.createBuffer() };
    gl.bindBuffer(gl.ARRAY_BUFFER, G.sky.buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]), gl.STATIC_DRAW);
    G.snow = buildSnow();
    G.ship = uploadBuilder(buildShip());
    G.ib = uploadBuilder(buildShip([0.88, 0.36, 0.05]));     // icebreaker: orange hull
    gl.disable(gl.CULL_FACE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  function makeTex(filter) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, nx, ny, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    return t;
  }
  function uploadTextures() {
    for (const [t, data] of [[G.texA, qA], [G.texB, qB], [G.texC, qC]]) {
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.UNSIGNED_BYTE, data);
    }
  }

  function uploadBuilder(mb) {
    const out = [];
    for (const c of mb.chunks) {
      if (!c.nv || !c.idx.length) continue;
      const mk = (arr, T) => { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new T(arr), gl.STATIC_DRAW); return b; };
      const ib = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(c.idx), gl.STATIC_DRAW);
      out.push({ p: mk(c.p, Float32Array), n: mk(c.n, Float32Array), col: mk(c.col, Uint8Array), s: mk(c.s, Float32Array), ib, count: c.idx.length });
    }
    return out;
  }
  function freeMesh(m) {
    if (!m || !gl) return;
    for (const c of m) { for (const k of ["p", "n", "col", "s", "ib"]) if (c[k]) gl.deleteBuffer(c[k]); }
  }

  // ---------------- static geometry ----------------
  /** Fine-grid scalar sampler (bilinear over cell centres) for terrain. */
  function buildTerrain() {
    const mb = new MeshBuilder();
    const fx = 2 * nx + 1, fy = 2 * ny + 1, step = cellM / 2;
    const Hf = new Float32Array(fx * fy), glac = new Uint8Array(fx * fy), land = new Uint8Array(fx * fy);
    const cellH = i => world.land[i] ? world.elev[i] : -Math.min(world.depth[i], 70);
    for (let j = 0; j < fy; j++) for (let i = 0; i < fx; i++) {
      const mx = i * step, my = j * step;
      let tx = mx / cellM - 0.5, ty = my / cellM - 0.5;
      tx = Math.max(0, Math.min(nx - 1.0001, tx)); ty = Math.max(0, Math.min(ny - 1.0001, ty));
      const ix = Math.floor(tx), iy = Math.floor(ty), ax = tx - ix, ay = ty - iy, c = iy * nx + ix;
      let h = (cellH(c) * (1 - ax) + cellH(c + 1) * ax) * (1 - ay) + (cellH(c + nx) * (1 - ax) + cellH(c + nx + 1) * ax) * ay;
      const ni = Math.min(ny - 1, Math.floor(my / cellM)) * nx + Math.min(nx - 1, Math.floor(mx / cellM));
      const k = j * fx + i;
      if (h > 0) {
        land[k] = 1;
        h += (fbm(mx / 400, my / 400, 909, 4) - 0.5) * Math.min(60, h * 0.35);
        if (world.land[ni] === 2) { glac[k] = 1; h = Math.max(h, 24 + 10 * fbm(mx / 700, my / 700, 31, 2)); }
      }
      Hf[k] = h;
    }
    const nor = (i, j) => {
      const h = (a, b) => Hf[Math.max(0, Math.min(fy - 1, b)) * fx + Math.max(0, Math.min(fx - 1, a))];
      const gx = (h(i + 1, j) - h(i - 1, j)) / (2 * step), gy = (h(i, j + 1) - h(i, j - 1)) / (2 * step);
      const l = Math.hypot(gx, 1, gy);
      return [-gx / l, 1 / l, gy / l];          // scene: X = east, Z = −north
    };
    const vid = new Int32Array(fx * fy).fill(-1);
    let chunkRef = null;
    const vert = (i, j) => {
      const k = j * fx + i;
      if (vid[k] >= 0 && chunkRef === mb.c) return vid[k];
      const mx = i * step, my = j * step, h = Hf[k];
      const n = nor(i, j);
      let col;
      if (h <= 0.2) col = [0.30, 0.32, 0.30];
      else if (glac[k]) {
        const v = fbm(mx / 300, my / 300, 71, 3);
        col = [0.80 + 0.1 * v, 0.88 + 0.06 * v, 0.96];
      } else {
        const slope = 1 - n[1];
        const snow = Math.max(0, Math.min(1, 1 - (slope - 0.10) / 0.12)) * Math.min(1, h / 25);
        const v = fbm(mx / 250, my / 250, 55, 3);
        const rock = [0.30 + 0.08 * v, 0.28 + 0.07 * v, 0.27 + 0.05 * v];
        col = [rock[0] + (0.93 - rock[0]) * snow, rock[1] + (0.95 - rock[1]) * snow, rock[2] + (0.98 - rock[2]) * snow];
      }
      const id = mb.v(mx, h, -my, n[0], n[1], n[2], col[0], col[1], col[2]);
      vid[k] = id;
      return id;
    };
    for (let j = 0; j < fy - 1; j++) {
      for (let i = 0; i < fx - 1; i++) {
        const k = j * fx + i;
        if (Math.max(Hf[k], Hf[k + 1], Hf[k + fx], Hf[k + fx + 1]) < -28) continue;
        mb.ensure(4);
        if (chunkRef !== mb.c) { chunkRef = mb.c; vid.fill(-1); }
        const a = vert(i, j), b = vert(i + 1, j), c = vert(i + 1, j + 1), d = vert(i, j + 1);
        mb.quad(a, b, c, d);
      }
    }
    // Glacier front ice cliffs along the zero contour next to glacier land.
    const segs = contour(Hf, fx, fy, step, 0.0, (i, j) => glac[j * fx + i] || glac[j * fx + i + 1] || glac[(j + 1) * fx + i] || glac[(j + 1) * fx + i + 1]);
    for (const [ax, ay, bx, by, nxo, nyo] of segs) {
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 1) continue;                                   // (nxo, nyo): outward, towards the sea
      const pieces = Math.max(1, Math.round(len / 45));
      for (let q = 0; q < pieces; q++) {
        const x0 = ax + (bx - ax) * q / pieces, y0 = ay + (by - ay) * q / pieces;
        const x1 = ax + (bx - ax) * (q + 1) / pieces, y1 = ay + (by - ay) * (q + 1) / pieces;
        const h0 = 20 + 14 * hash2(Math.round(x0), Math.round(y0), 5), h1 = 20 + 14 * hash2(Math.round(x1), Math.round(y1), 5);
        const ix0 = x0 - nxo * 140, iy0 = y0 - nyo * 140, ix1 = x1 - nxo * 140, iy1 = y1 - nyo * 140;
        mb.ensure(8);
        const tint = 0.9 + 0.1 * hash2(Math.round(x0 * 3), Math.round(y1 * 3), 9);
        const c1 = [0.62 * tint, 0.80 * tint, 0.92 * tint], c2 = [0.80, 0.90, 0.97];
        const a = mb.v(x0, -14, -y0, nxo, 0, -nyo, ...c1), b = mb.v(x1, -14, -y1, nxo, 0, -nyo, ...c1);
        const c = mb.v(x1, h1, -y1, nxo, 0.15, -nyo, ...c2), d = mb.v(x0, h0, -y0, nxo, 0.15, -nyo, ...c2);
        mb.quad(a, b, c, d);
        const e = mb.v(x0, h0, -y0, 0, 1, 0, 0.88, 0.94, 0.99), f = mb.v(x1, h1, -y1, 0, 1, 0, 0.88, 0.94, 0.99);
        const g = mb.v(ix1, h1 * 0.95, -iy1, 0, 1, 0, 0.86, 0.92, 0.98), hh = mb.v(ix0, h0 * 0.95, -iy0, 0, 1, 0, 0.86, 0.92, 0.98);
        mb.quad(e, f, g, hh);
      }
    }
    return mb;
  }

  /** Marching-squares contour segments of field f (fine grid) at level `thr` where `pick(i,j)` is true. */
  function contour(f, fx, fy, step, thr, pick) {
    const segs = [];
    for (let j = 0; j < fy - 1; j++) for (let i = 0; i < fx - 1; i++) {
      if (pick && !pick(i, j)) continue;
      const v = [f[j * fx + i], f[j * fx + i + 1], f[(j + 1) * fx + i + 1], f[(j + 1) * fx + i]];
      const c = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]];
      const pts = [];
      for (let k = 0; k < 4; k++) {
        const a = v[k], b = v[(k + 1) % 4];
        if ((a > thr) !== (b > thr)) {
          const t = (thr - a) / (b - a);
          const p0 = c[k], p1 = c[(k + 1) % 4];
          pts.push({ x: (p0[0] + (p1[0] - p0[0]) * t) * step, y: (p0[1] + (p1[1] - p0[1]) * t) * step, k });
        }
      }
      // Pair crossings; outward normal points to the side where the field is ≤ thr.
      for (let q = 0; q + 1 < pts.length; q += 2) {
        const a = pts[q], b = pts[q + 1];
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        let nxo = (b.y - a.y) / len, nyo = -(b.x - a.x) / len;
        const px = ((a.x + b.x) / 2 + nxo * 0.2 * step) / step - i, py = ((a.y + b.y) / 2 + nyo * 0.2 * step) / step - j;
        const u = Math.max(0, Math.min(1, px)), w = Math.max(0, Math.min(1, py));
        const val = (v[0] * (1 - u) + v[1] * u) * (1 - w) + (v[3] * (1 - u) + v[2] * u) * w;
        if (val > thr) { nxo = -nxo; nyo = -nyo; }
        segs.push([a.x, a.y, b.x, b.y, nxo, nyo]);
      }
    }
    return segs;
  }

  /** Fast ice: filled contour of the blurred fast indicator at 0.45, with an ice-edge wall. */
  function buildFastIce() {
    const mb = new MeshBuilder();
    const fx = 2 * nx + 1, fy = 2 * ny + 1, step = cellM / 2;
    const F = new Float32Array(fx * fy);
    for (let j = 0; j < fy; j++) for (let i = 0; i < fx; i++) {
      const mx = i * step, my = j * step;
      let tx = mx / cellM - 0.5, ty = my / cellM - 0.5;
      tx = Math.max(0, Math.min(nx - 1.0001, tx)); ty = Math.max(0, Math.min(ny - 1.0001, ty));
      const ix = Math.floor(tx), iy = Math.floor(ty), ax = tx - ix, ay = ty - iy, c = iy * nx + ix;
      const q = k => Math.round(fastBlur[k] * 255) / 255;
      F[j * fx + i] = (q(c) * (1 - ax) + q(c + 1) * ax) * (1 - ay) + (q(c + nx) * (1 - ax) + q(c + nx + 1) * ax) * ay;
    }
    const thr = 0.45, top = 0.38;
    const colAt = (mx, my) => {
      const v = fbm(mx / 120, my / 120, 401, 3), w = fbm(mx / 30, my / 30, 402, 2);
      const b = 0.93 + 0.05 * v - 0.03 * w;
      return [b, b + 0.015, b + 0.03];
    };
    for (let j = 0; j < fy - 1; j++) for (let i = 0; i < fx - 1; i++) {
      const v = [F[j * fx + i], F[j * fx + i + 1], F[(j + 1) * fx + i + 1], F[(j + 1) * fx + i]];
      if (Math.max(...v) <= thr) continue;
      const c = [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]];
      const poly = [];
      for (let k = 0; k < 4; k++) {
        const a = v[k], b = v[(k + 1) % 4];
        if (a > thr) poly.push([c[k][0] * step, c[k][1] * step]);
        if ((a > thr) !== (b > thr)) {
          const t = (thr - a) / (b - a), p0 = c[k], p1 = c[(k + 1) % 4];
          poly.push([(p0[0] + (p1[0] - p0[0]) * t) * step, (p0[1] + (p1[1] - p0[1]) * t) * step]);
        }
      }
      if (poly.length < 3) continue;
      mb.ensure(poly.length);
      const ids = poly.map(([x, y]) => mb.v(x, top, -y, 0, 1, 0, ...colAt(x, y)));
      for (let k = 1; k + 1 < ids.length; k++) mb.tri(ids[0], ids[k], ids[k + 1]);
    }
    for (const [ax, ay, bx, by, nxo, nyo] of contour(F, fx, fy, step, thr, null)) {
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 0.5) continue;
      mb.ensure(4);
      const a = mb.v(ax, -1.6, -ay, nxo, 0, -nyo, 0.30, 0.55, 0.62), b = mb.v(bx, -1.6, -by, nxo, 0, -nyo, 0.30, 0.55, 0.62);
      const c = mb.v(bx, top, -by, nxo, 0, -nyo, 0.62, 0.80, 0.86), d = mb.v(ax, top, -ay, nxo, 0, -nyo, 0.62, 0.80, 0.86);
      mb.quad(a, b, c, d);
    }
    return mb;
  }

  function buildIcePlane() {
    const tiles = 48;
    const pos = [], idx = [];
    for (let j = 0; j <= tiles; j++) for (let i = 0; i <= tiles; i++) pos.push(W * i / tiles, 0.03, -H * j / tiles);
    for (let j = 0; j < tiles; j++) for (let i = 0; i < tiles; i++) {
      const a = j * (tiles + 1) + i;
      idx.push(a, a + 1, a + tiles + 2, a, a + tiles + 2, a + tiles + 1);
    }
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.STATIC_DRAW);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
    return { b, ib, count: idx.length };
  }

  function buildWater() {
    const rings = 96, segs = 128, pos = [0, 0], idx = [];
    const radii = [];
    for (let r = 0; r < rings; r++) radii.push(3 + 3 * (Math.pow(1.085, r) - 1));
    for (let r = 0; r < rings; r++) for (let s = 0; s < segs; s++) {
      const a = 2 * Math.PI * s / segs, k = r === rings - 1 ? 6 : 1;
      pos.push(Math.cos(a) * radii[r] * k, Math.sin(a) * radii[r] * k);
    }
    for (let s = 0; s < segs; s++) idx.push(0, 1 + s, 1 + (s + 1) % segs);
    for (let r = 0; r < rings - 1; r++) for (let s = 0; s < segs; s++) {
      const a = 1 + r * segs + s, b = 1 + r * segs + (s + 1) % segs, c = a + segs, d = b + segs;
      idx.push(a, c, d, a, d, b);
    }
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.STATIC_DRAW);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
    return { b, ib, count: idx.length };
  }

  function buildSnow() {
    const n = 4000, seeds = new Float32Array(n * 3);
    let s = 12345;
    const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    for (let i = 0; i < n * 3; i++) seeds[i] = rnd();
    const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, seeds, gl.STATIC_DRAW);
    return { b, n };
  }

  /** Own ship in local metres: bow towards −Z, y up, waterline y = 0. */
  function buildShip(hull = [0.62, 0.08, 0.07]) {
    const mb = new MeshBuilder();
    const L = 150, B = 24, T = 8.5, D = 7.5;
    const st = 28;
    const halfB = z => {                              // z from −L/2 (bow) to +L/2 (stern)
      const u = (z + L / 2) / L;                      // 0 bow .. 1 stern
      if (u < 0.28) return B / 2 * Math.pow(Math.sin(u / 0.28 * Math.PI / 2), 0.75);
      if (u > 0.9) return B / 2 * (1 - 0.25 * ((u - 0.9) / 0.1) ** 2);
      return B / 2;
    };
    const keelY = z => { const u = (z + L / 2) / L; return u < 0.12 ? -T + (0.12 - u) / 0.12 * (T * 0.85) : -T; };
    const red = hull, bottom = [0.33, 0.07, 0.06], black = [0.08, 0.08, 0.09];
    const rows = [D, 1.2, 0.0, -0.6, null];          // deck edge, topside, waterline (boot top), bilge, keel
    const ring = (z) => {
      const hb = halfB(z), ky = keelY(z);
      return [[hb, D], [hb, 1.2], [hb, 0], [hb * 0.98, -0.8], [hb * 0.92, (ky - 0.8) * 0.7], [hb * 0.55, ky], [0, ky]];
    };
    const colOf = y => y > 1.1 ? red : y > -0.9 ? black : bottom;
    for (let s = 0; s < st; s++) {
      const z0 = -L / 2 + L * s / st, z1 = -L / 2 + L * (s + 1) / st;
      const r0 = ring(z0), r1 = ring(z1);
      for (const side of [1, -1]) {
        for (let k = 0; k + 1 < r0.length; k++) {
          const p = [[side * r0[k][0], r0[k][1], z0], [side * r1[k][0], r1[k][1], z1], [side * r1[k + 1][0], r1[k + 1][1], z1], [side * r0[k + 1][0], r0[k + 1][1], z0]];
          const ux = p[1][0] - p[0][0], uy = p[1][1] - p[0][1], uz = p[1][2] - p[0][2];
          const vx = p[3][0] - p[0][0], vy = p[3][1] - p[0][1], vz = p[3][2] - p[0][2];
          let nxx = uy * vz - uz * vy, nyy = uz * vx - ux * vz, nzz = ux * vy - uy * vx;
          const l = Math.hypot(nxx, nyy, nzz) || 1; nxx /= l; nyy /= l; nzz /= l;
          if (nxx * side < 0) { nxx = -nxx; nyy = -nyy; nzz = -nzz; }
          const c = colOf((r0[k][1] + r0[k + 1][1]) / 2);
          mb.ensure(4);
          const ids = p.map(q => mb.v(q[0], q[1], q[2], nxx, nyy, nzz, ...c));
          mb.quad(...ids);
        }
      }
      // deck
      mb.ensure(4);
      const dc = [0.36, 0.40, 0.38];
      const d0 = mb.v(-halfB(z0), D, z0, 0, 1, 0, ...dc), d1 = mb.v(halfB(z0), D, z0, 0, 1, 0, ...dc);
      const d2 = mb.v(halfB(z1), D, z1, 0, 1, 0, ...dc), d3 = mb.v(-halfB(z1), D, z1, 0, 1, 0, ...dc);
      mb.quad(d0, d1, d2, d3);
    }
    // transom
    mb.ensure(4);
    const zt = L / 2, hbT = halfB(zt);
    mb.quad(mb.v(-hbT, D, zt, 0, 0, 1, ...red), mb.v(hbT, D, zt, 0, 0, 1, ...red), mb.v(hbT, -T * 0.6, zt, 0, 0, 1, ...bottom), mb.v(-hbT, -T * 0.6, zt, 0, 0, 1, ...bottom));
    const box = (x0, x1, y0, y1, z0, z1, c, ctop) => {
      const faces = [
        [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]],
        [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]],
        [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]],
        [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]],
        [[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]]
      ];
      for (const f of faces) {
        mb.ensure(4);
        const cc = f[4][1] === 1 && ctop ? ctop : c;
        mb.quad(...f.slice(0, 4).map(q => mb.v(q[0], q[1], q[2], ...f[4], ...cc)));
      }
    };
    const white = [0.93, 0.93, 0.91], grey = [0.55, 0.57, 0.58];
    // accommodation block aft with bridge
    box(-10, 10, D, D + 12, 38, 60, white, grey);
    box(-9, 9, D + 12, D + 18, 40, 56, white, grey);
    box(-13, 13, D + 18, D + 21.5, 40, 47, white, [0.2, 0.22, 0.24]);       // bridge + wings
    box(-12.8, 12.8, D + 19.2, D + 20.8, 39.95, 40.0, [0.10, 0.14, 0.18]);  // bridge windows
    // funnel
    box(-3, 3, D + 12, D + 26, 58, 66, [0.92, 0.72, 0.10], [0.1, 0.1, 0.1]);
    box(-3.05, 3.05, D + 23, D + 26, 57.95, 66.05, [0.1, 0.1, 0.1]);
    // forecastle, hatches, cranes, mast
    box(-halfB(-60) * 0.9, halfB(-60) * 0.9, D, D + 2.5, -68, -52, red, [0.36, 0.40, 0.38]);
    for (const zc of [-40, -18, 4, 24]) box(-8, 8, D, D + 1.6, zc - 8, zc + 8, [0.20, 0.42, 0.30]);
    box(-0.5, 0.5, D + 2.5, D + 20, -60.5, -59.5, [0.85, 0.85, 0.85]);
    box(-0.4, 0.4, D + 21.5, D + 30, 43, 44, [0.85, 0.85, 0.85]);
    return mb;
  }

  // ---------------- icebergs ----------------
  const ICO = (() => {
    const t = (1 + Math.sqrt(5)) / 2;
    let v = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]]
      .map(p => { const l = Math.hypot(...p); return p.map(c => c / l); });
    let f = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
    const levels = [];
    levels.push({ v: v.map(p => p.slice()), f: f.map(x => x.slice()) });
    for (let lvl = 0; lvl < 3; lvl++) {
      const cache = new Map(), nv = v.map(p => p.slice()), nf = [];
      const mid = (a, b) => {
        const key = a < b ? `${a}_${b}` : `${b}_${a}`;
        if (cache.has(key)) return cache.get(key);
        const p = [(nv[a][0] + nv[b][0]) / 2, (nv[a][1] + nv[b][1]) / 2, (nv[a][2] + nv[b][2]) / 2];
        const l = Math.hypot(...p);
        nv.push(p.map(c => c / l));
        cache.set(key, nv.length - 1);
        return nv.length - 1;
      };
      for (const [a, b, c] of f) { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]); }
      v = nv; f = nf;
      levels.push({ v: v.map(p => p.slice()), f: f.map(x => x.slice()) });
    }
    return levels;
  })();

  function noise3(x, y, z, seed) {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const fx = x - xi, fy = y - yi, fz = z - zi;
    const s = t => t * t * (3 - 2 * t);
    const h = (a, b, c) => hash2(a * 73 + c * 19, b * 37 - c * 11, seed);
    const l = (a, b, t) => a + (b - a) * t;
    const u = s(fx), v = s(fy), w = s(fz);
    return l(l(l(h(xi, yi, zi), h(xi + 1, yi, zi), u), l(h(xi, yi + 1, zi), h(xi + 1, yi + 1, zi), u), v),
      l(l(h(xi, yi, zi + 1), h(xi + 1, yi, zi + 1), u), l(h(xi, yi + 1, zi + 1), h(xi + 1, yi + 1, zi + 1), u), v), w);
  }

  function buildBerg(b) {
    const big = b.size === "large" || b.size === "very_large" || b.size === "medium";
    const lvl = big ? 3 : b.size === "small" ? 2 : 1;
    const ico = ICO[lvl];
    const seed = (b.shape | 0) + 17;
    const tabular = b.size === "very_large" || (b.size === "large" && seed % 3 === 0);
    const halfL = Math.max(1.2, b.len / 2), halfW = halfL * (0.62 + 0.3 * hash2(seed, 1, 3));
    const hTop = Math.max(0.5, b.h), draft = Math.max(1.5, b.draft);
    const pos = ico.v.map(d => {
      let [x, y, z] = d;
      if (tabular) {                                   // superellipsoid → flat top, steep sides
        const e = 0.25;
        const sgn = q => Math.sign(q) * Math.pow(Math.abs(q), e);
        x = sgn(x); z = sgn(z); y = y > 0 ? Math.pow(y, 0.18) : -Math.pow(-y, 0.35);
      }
      const n1 = noise3(d[0] * 1.6 + seed, d[1] * 1.6, d[2] * 1.6, seed), n2 = noise3(d[0] * 4.2, d[1] * 4.2 + seed, d[2] * 4.2, seed + 1);
      const r = 0.72 + 0.42 * n1 + 0.16 * n2;
      let px = x * halfL * r, pz = z * halfW * r, py;
      if (y >= 0) {
        const peak = tabular ? 1 : (0.55 + 0.6 * noise3(d[0] * 2 + 5, 1, d[2] * 2, seed + 2));
        py = Math.pow(y, tabular ? 1 : 0.9) * hTop * peak * (tabular ? 1 : 1.25) * (0.9 + 0.2 * n2);
      } else {
        py = y * draft * (0.85 + 0.3 * n1);
        px *= 1.25; pz *= 1.25;                        // wider below the waterline
      }
      return [px, py, pz];
    });
    // smooth normals
    const nrm = pos.map(() => [0, 0, 0]);
    for (const [a, bb, c] of ico.f) {
      const p = pos[a], q = pos[bb], r = pos[c];
      const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      for (const k of [a, bb, c]) { nrm[k][0] += n[0]; nrm[k][1] += n[1]; nrm[k][2] += n[2]; }
    }
    const mb = new MeshBuilder();
    // flat-ish shading for a faceted look: emit per face with face normal blended with vertex normal
    for (const [a, bb, c] of ico.f) {
      const p = pos[a], q = pos[bb], r = pos[c];
      const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
      let fn = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const fl = Math.hypot(...fn) || 1; fn = fn.map(c2 => c2 / fl);
      const cy = (p[1] + q[1] + r[1]) / 3;
      const streak = hash2(Math.round(p[0] * 0.5), Math.round(p[2] * 0.5), seed);
      mb.ensure(3);
      const ids = [a, bb, c].map(k => {
        const vn = nrm[k], vl = Math.hypot(...vn) || 1;
        const n = [0.55 * fn[0] + 0.45 * vn[0] / vl, 0.55 * fn[1] + 0.45 * vn[1] / vl, 0.55 * fn[2] + 0.45 * vn[2] / vl];
        const up = n[1] / (Math.hypot(...n) || 1);
        let col;
        if (cy > 0) {
          const blue = Math.max(0, 0.5 - up) * (0.5 + 0.5 * streak);
          col = [0.93 - 0.30 * blue, 0.96 - 0.14 * blue, 1.0 - 0.02 * blue];
        } else col = [0.55, 0.85, 0.92];
        return mb.v(pos[k][0], pos[k][1], pos[k][2], n[0], n[1], n[2], ...col);
      });
      mb.tri(...ids);
    }
    return uploadBuilder(mb);
  }

  // ---------------- near-field floes and ridges ----------------
  function buildNear(cx, cy, state) {      // cx, cy: map metres of the build centre
    const mb = new MeshBuilder();
    // Scales present in the zone.
    const scales = new Set();
    const r0 = NEAR_R + 300;
    for (let my = cy - r0; my <= cy + r0; my += cellM) for (let mx = cx - r0; mx <= cx + r0; mx += cellM) {
      if (mx < 0 || my < 0 || mx > W || my > H) continue;
      const s = floeSizeIdx(nearestC(mx, my, 0));
      if (s >= MIN_CPU_FLOE && bilinA(mx, my, 0) > 0.01) scales.add(s);
    }
    let floes = 0;
    for (const s of scales) {
      const Rs = Math.min(NEAR_R, NEAR_PER_S * s);
      // material bounding box of the zone
      let dmin = [Infinity, Infinity], dmax = [-Infinity, -Infinity];
      for (let my = cy - Rs - s; my <= cy + Rs + s; my += Math.min(cellM, Rs / 2)) for (let mx = cx - Rs - s; mx <= cx + Rs + s; mx += Math.min(cellM, Rs / 2)) {
        const d = dispAt(mx, my);
        dmin = [Math.min(dmin[0], d[0]), Math.min(dmin[1], d[1])]; dmax = [Math.max(dmax[0], d[0]), Math.max(dmax[1], d[1])];
      }
      const n0x = Math.floor((cx - Rs - s + dmin[0]) / s) - 1, n1x = Math.floor((cx + Rs + s + dmax[0]) / s) + 1;
      const n0y = Math.floor((cy - Rs - s + dmin[1]) / s) - 1, n1y = Math.floor((cy + Rs + s + dmax[1]) / s) + 1;
      if ((n1x - n0x) * (n1y - n0y) > 60000) continue;
      const site = (ix, iy) => { const h = hash22(ix, iy); return [(ix + 0.5 + (h[0] - 0.5) * JIT) * s, (iy + 0.5 + (h[1] - 0.5) * JIT) * s]; };
      for (let iy = n0y; iy <= n1y; iy++) for (let ix = n0x; ix <= n1x; ix++) {
        const sm = site(ix, iy);                               // warped-material space
        const smm = unwarp(sm[0], sm[1], s);                    // material space
        const [px, py] = currentOf(smm[0], smm[1]);
        if (Math.hypot(px - cx, py - cy) >= Rs) continue;
        if (px < 0 || py < 0 || px > W || py > H) continue;
        if (floeSizeIdx(nearestC(px, py, 0)) !== s) continue;
        if (bilinA(px, py, 3) >= 0.45) continue;
        const cov = bilinA(px, py, 0);
        const hp = hash22(ix + 1291, iy + 2741);
        if (!(hp[0] < presentProb(cov))) continue;
        const pres = Math.round(nearestC(px, py, 1) / 85);
        const g = gapOf(s, cov, pres);
        // Voronoi cell by half-plane clipping against the 5×5 neighbourhood, inset by g/2.
        let poly = [[sm[0] - 1.6 * s, sm[1] - 1.6 * s], [sm[0] + 1.6 * s, sm[1] - 1.6 * s], [sm[0] + 1.6 * s, sm[1] + 1.6 * s], [sm[0] - 1.6 * s, sm[1] + 1.6 * s]];
        for (let jy = -2; jy <= 2 && poly.length >= 3; jy++) for (let jx = -2; jx <= 2; jx++) {
          if (!jx && !jy) continue;
          const o = site(ix + jx, iy + jy);
          let nxx = o[0] - sm[0], nyy = o[1] - sm[1];
          const l = Math.hypot(nxx, nyy); nxx /= l; nyy /= l;
          const mxm = (o[0] + sm[0]) / 2, mym = (o[1] + sm[1]) / 2;
          const sd = q => (q[0] - mxm) * nxx + (q[1] - mym) * nyy + g / 2;   // keep sd ≤ 0
          const out = [];
          for (let k = 0; k < poly.length; k++) {
            const a = poly[k], b = poly[(k + 1) % poly.length];
            const da = sd(a), db = sd(b);
            if (da <= 0) out.push(a);
            if ((da <= 0) !== (db <= 0)) { const t = da / (da - db); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
          }
          poly = out;
          if (poly.length < 3) break;
        }
        if (poly.length < 3) continue;
        // Warped-space polygon → material (subdivided, inverse warp) → current position (rigid offset).
        const ox = smm[0] - px, oy = smm[1] - py;
        const dense = [];
        for (let k = 0; k < poly.length; k++) {
          const a = poly[k], b = poly[(k + 1) % poly.length];
          const pieces = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (s / 5)));
          for (let q = 0; q < pieces; q++) {
            const t = q / pieces;
            dense.push(unwarp(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, s));
          }
        }
        poly = dense;
        const h = bilinA(px, py, 1) * 4;
        const fb = 0.03 + Math.min(0.45, Math.max(0.04, 0.1 * h)), bot = -Math.min(3.0, Math.max(0.1, 0.85 * h));
        const tone = 0.97 + 0.06 * hp[1];
        const topCol = iceTopJS(h).map(c => c * tone);
        const side = [0.40, 0.67, 0.74], sideTop = [0.62, 0.82, 0.86];
        const sx = px - cx, sz = -(py - cy);
        const pts = poly.map(q => [q[0] - ox - cx, -(q[1] - oy - cy)]);
        const rough = Math.min(1, Math.max(0, nearestC(px, py, 2) / 255 * 1.8 + nearestC(px, py, 1) / 255 * 0.8));
        mb.ensure(pts.length * 5 + 1);
        // Fan from the site (the warped outline is star-shaped around it, not always convex).
        const cId = mb.v(sx, fb, sz, 0, 1, 0, ...topCol, 0.7 * rough, ox, oy);
        const tids = pts.map(q => mb.v(q[0], fb, q[1], 0, 1, 0, ...topCol, 0.7 * rough, ox, oy));
        for (let k = 0; k < tids.length; k++) mb.tri(cId, tids[k], tids[(k + 1) % tids.length]);
        for (let k = 0; k < pts.length; k++) {
          const a = pts[k], b = pts[(k + 1) % pts.length];
          let nxx = b[1] - a[1], nzz = -(b[0] - a[0]);
          const l = Math.hypot(nxx, nzz) || 1; nxx /= l; nzz /= l;
          if (nxx * (a[0] - sx) + nzz * (a[1] - sz) < 0) { nxx = -nxx; nzz = -nzz; }
          const i0 = mb.v(a[0], fb, a[1], nxx, 0.25, nzz, ...sideTop), i1 = mb.v(b[0], fb, b[1], nxx, 0.25, nzz, ...sideTop);
          const i2 = mb.v(b[0], bot, b[1], nxx, 0, nzz, ...side), i3 = mb.v(a[0], bot, a[1], nxx, 0, nzz, ...side);
          mb.quad(i0, i1, i2, i3);
        }
        floes++;
      }
    }
    // Ridges.
    let ridges = 0;
    {
      const RS = RIDGE_S, R = RIDGE_R;
      const d0 = dispAt(cx, cy);
      const n0x = Math.floor((cx - R - 600 + d0[0]) / RS) - 1, n1x = Math.floor((cx + R + 600 + d0[0]) / RS) + 1;
      const n0y = Math.floor((cy - R - 600 + d0[1]) / RS) - 1, n1y = Math.floor((cy + R + 600 + d0[1]) / RS) + 1;
      for (let iy = n0y; iy <= n1y; iy++) for (let ix = n0x; ix <= n1x; ix++) {
        const h0 = hash22(ix, iy);
        const sm = [(ix + 0.5 + (h0[0] - 0.5) * 0.8) * RS, (iy + 0.5 + (h0[1] - 0.5) * 0.8) * RS];
        const [px, py] = currentOf(sm[0], sm[1]);
        if (Math.hypot(px - cx, py - cy) >= R || px < 0 || py < 0 || px > W || py > H) continue;
        if (bilinA(px, py, 0) + bilinA(px, py, 2) < 0.7) continue;
        const ridged = nearestC(px, py, 2) / 255, sail = nearestC(px, py, 3) / 255 * 4, pr = Math.round(nearestC(px, py, 1) / 85);
        const h4 = hash22(ix + 37, iy + 113);
        if (!(h4[0] < ridged * 2.4 * (1 + 0.6 * pr)) || sail < 0.3) continue;
        const th = h4[1] * Math.PI;
        const L = (0.55 + 0.4 * hash22(ix + 71, iy + 19)[0]) * RS;
        const ox = sm[0] - px, oy = sm[1] - py;
        const base = 0.03 + Math.min(0.45, Math.max(0.04, 0.1 * bilinA(px, py, 1) * 4)) + 0.08;
        buildRidge(mb, sm[0] - ox - cx, sm[1] - oy - cy, Math.cos(th), Math.sin(th), L, Math.min(3.5, sail), ix * 7919 + iy * 104729, base);
        ridges++;
      }
    }
    return { meshes: uploadBuilder(mb), cx, cy, floes, ridges };
  }

  function buildRidge(mb, mx, my, dx, dy, L, sail, seed, base) {
    // mx, my: centre relative to the build centre (map metres, north positive); base: floe top height (m).
    const nSec = Math.max(4, Math.round(L / 5));
    const px = -dy, py = dx;
    const rnd = k => hash2(seed & 0xffff, k, (seed >>> 16) & 0xffff);
    let prev = null;
    for (let k = 0; k <= nSec; k++) {
      const t = k / nSec - 0.5;
      const taper = Math.sin(Math.PI * (t + 0.5));
      const hc = Math.max(0.15, sail * (0.55 + 0.45 * rnd(k)) * Math.pow(taper, 0.6));
      const lat = (rnd(k + 500) - 0.5) * 3;
      const cxp = mx + dx * L * t + px * lat, cyp = my + dy * L * t + py * lat;
      const w = 3.0 * hc + 2;
      const sec = {
        l: [cxp + px * w, cyp + py * w, base], c: [cxp, cyp, base + hc], r: [cxp - px * w, cyp - py * w, base]
      };
      if (prev) {
        for (const [a0, a1, b0, b1] of [[prev.l, prev.c, sec.l, sec.c], [prev.c, prev.r, sec.c, sec.r]]) {
          const u = [b0[0] - a0[0], b0[2] - a0[2], -(b0[1] - a0[1])], v = [a1[0] - a0[0], a1[2] - a0[2], -(a1[1] - a0[1])];
          let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
          const l = Math.hypot(...n) || 1; n = n.map(c => c / l);
          if (n[1] < 0) n = n.map(c => -c);
          const b = 0.84 + 0.14 * rnd(k * 3 + (a0 === prev.l ? 1 : 2));
          const col = [0.90 * b, 0.94 * b, 0.98 * b];
          mb.ensure(4);
          const q = [a0, b0, b1, a1].map(p => mb.v(p[0], p[2], -p[1], ...n, ...col));
          mb.quad(...q);
        }
      }
      // rubble blocks along the crest
      if (k % 2 === 1) {
        const s = 0.4 + 1.2 * rnd(k + 900) * Math.min(1, sail / 1.5);
        const bx = sec.c[0] + (rnd(k + 1300) - 0.5) * w * 0.8, by = sec.c[1] + (rnd(k + 1700) - 0.5) * w * 0.8;
        const bz = base + hc * (0.4 + 0.5 * rnd(k + 2100));
        const a = rnd(k + 2500) * Math.PI;
        const ca = Math.cos(a), sa = Math.sin(a);
        const corner = (ux, uy, uz) => [bx + (ux * ca - uy * sa) * s, by + (ux * sa + uy * ca) * s, bz + uz * s * 0.7];
        const b = 0.86 + 0.14 * rnd(k + 3000);
        const col = [0.88 * b, 0.93 * b, 0.98 * b];
        const fcs = [[[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1], [0, 1, 0]],
          [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1], [sa, 0.2, -ca]],
          [[1, 1, -1], [-1, 1, -1], [-1, 1, 1], [1, 1, 1], [-sa, 0.2, ca]],
          [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1], [ca, 0.2, sa]],
          [[-1, 1, -1], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-ca, 0.2, -sa]]];
        for (const f of fcs) {
          mb.ensure(4);
          const q = f.slice(0, 4).map(c => corner(...c)).map(p => mb.v(p[0], p[2], -p[1], f[4][0], f[4][1], -f[4][2], ...col));
          mb.quad(...q);
        }
      }
      prev = sec;
    }
  }

  function iceTopJS(h) {
    const sm = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
    const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
    let c = mix([0.50, 0.56, 0.60], [0.70, 0.75, 0.79], sm(0.08, 0.14, h));
    c = mix(c, [0.84, 0.88, 0.91], sm(0.15, 0.26, h));
    return mix(c, [0.95, 0.97, 0.99], sm(0.28, 0.45, h));
  }

  // ---------------- dynamic overlays ----------------
  function buildRouteMesh(path, ox, oy) {
    if (!path || path.length < 2) return null;
    const pos = [], col = [], idx = [];
    const w = 3.5;
    for (let k = 0; k + 1 < path.length; k++) {
      const a = path[k], b = path[k + 1];
      const ax = a.x * NM - ox, ay = a.y * NM - oy, bx = b.x * NM - ox, by = b.y * NM - oy;
      const l = Math.hypot(bx - ax, by - ay); if (l < 1) continue;
      const nxx = -(by - ay) / l * w, nyy = (bx - ax) / l * w;
      const base = pos.length / 3;
      for (const [x, y] of [[ax + nxx, ay + nyy], [ax - nxx, ay - nyy], [bx - nxx, by - nyy], [bx + nxx, by + nyy]]) {
        pos.push(x, 0.6, -y); col.push(215, 60, 185, 95);
      }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
    if (!idx.length) return null;
    const pb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, pb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.STATIC_DRAW);
    const cb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, cb); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(col), gl.STATIC_DRAW);
    const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
    return { pb, cb, ib, count: idx.length, ox, oy };
  }

  // ---------------- input ----------------
  const pointers = new Map();
  let pinchD = null;
  function onDown(e) {
    canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinchD = Math.hypot(a.x - b.x, a.y - b.y); }
  }
  function onMove(e) {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    const s = cam.s[cam.mode];
    if (pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchD) zoom(pinchD / Math.max(1, d));
      pinchD = d;
      return;
    }
    if (cam.mode === "bridge") {
      s.yaw = ((s.yaw - dx * 0.15) + 540) % 360 - 180;
      s.pitch = Math.max(-35, Math.min(30, s.pitch + dy * 0.12));
    } else {
      s.yaw = (s.yaw - dx * 0.3 + 360) % 360;
      const lo = cam.mode === "top" ? 20 : 2, hi = 89;
      s.pitch = Math.max(lo, Math.min(hi, s.pitch + dy * 0.2));
    }
  }
  function onUp(e) { pointers.delete(e.pointerId); if (pointers.size < 2) pinchD = null; }
  function zoom(f) {
    const s = cam.s[cam.mode];
    if (cam.mode === "bridge") s.fov = Math.max(12, Math.min(85, s.fov * f));
    else {
      const [lo, hi] = cam.mode === "chase" ? [60, 6000] : cam.mode === "orbit" ? [60, 14000] : [300, 22000];
      s.dist = Math.max(lo, Math.min(hi, s.dist * f));
    }
  }
  function onWheel(e) { e.preventDefault(); zoom(Math.exp(e.deltaY * 0.0012)); }
  function onDbl() { cam.s[cam.mode] = JSON.parse(JSON.stringify(camDefaults[cam.mode])); }
  function onLost(e) { e.preventDefault(); lost = true; }
  function onRestored() { lost = false; try { initGL(); } catch (err) { console.error(err); } }
  canvas.style.touchAction = "none";
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onUp);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("dblclick", onDbl);
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);

  // ---------------- drawing helpers ----------------
  function bindLit(m, prog) {
    const a = prog.a;
    gl.bindBuffer(gl.ARRAY_BUFFER, m.p); gl.enableVertexAttribArray(a.aPos); gl.vertexAttribPointer(a.aPos, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.n); gl.enableVertexAttribArray(a.aNor); gl.vertexAttribPointer(a.aNor, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, m.col); gl.enableVertexAttribArray(a.aCol); gl.vertexAttribPointer(a.aCol, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    if (a.aMat !== undefined) { gl.bindBuffer(gl.ARRAY_BUFFER, m.s); gl.enableVertexAttribArray(a.aMat); gl.vertexAttribPointer(a.aMat, 2, gl.FLOAT, false, 0, 0); }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ib);
  }
  function drawLit(meshes, offset, model = IDENT, channel = 0) {
    if (!meshes) return;
    const u = P.lit.u;
    gl.uniform3fv(u.uOffset, offset);
    gl.uniformMatrix4fv(u.uModel, false, model);
    gl.uniform1f(u.uChannel, channel);
    for (const m of meshes) { bindLit(m, P.lit); gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_SHORT, 0); }
  }
  function disableAttribs(maxN = 8) { for (let i = 0; i < maxN; i++) gl.disableVertexAttribArray(i); }

  // ---------------- public ----------------
  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }

  function setCamera(mode) {
    if (!camDefaults[mode]) throw new RangeError(`Unknown camera mode ${mode}`);
    cam.mode = mode;
  }

  // Vertical lens shift (NDC units, + = picture moves up): keeps the horizon in the visible part of the
  // canvas when the UI covers its lower part (bridge console). The view direction itself is unchanged.
  let viewShift = 0;
  function setViewShift(v) { viewShift = Math.max(-0.9, Math.min(0.9, Number(v) || 0)); }

  function render(state) {
    if (disposed || !state) return;
    if (!gl && !lost) initGL();
    if (lost || !gl || gl.isContextLost()) return;
    resize();
    const now = (performance.now() - t0) / 1000;
    const vw = canvas.width, vh = canvas.height;

    // Ice data.
    if (ice.version !== lastIceVersion) { refreshCellData(); lastIceVersion = ice.version; texDirty = true; }
    if (texDirty) { uploadTextures(); texDirty = false; }

    // Render origin = own ship (map metres).
    const sp = state.ship;
    const shipMx = sp.x * NM, shipMy = sp.y * NM;
    const O = [shipMx, 0, -shipMy];
    const rel = (mx, my, y = 0) => [mx - O[0], y, -my - O[2]];

    // Rebuild the near field when the ship has moved, or (at most ~1/s) when the ice has drifted.
    const wall = performance.now();
    if (!near || Math.hypot(near.cx - shipMx, near.cy - shipMy) > REBUILD_M ||
        (near.version !== ice.version && wall - near.wall > 900)) {
      if (near) freeMesh(near.meshes);
      const tb = performance.now();
      near = buildNear(shipMx, shipMy, state);
      near.buildMs = Math.round(performance.now() - tb);
      near.wall = wall;
      near.version = ice.version;
    }

    // Camera.
    const hdg = sp.hdg * DEG;
    const fwd = [Math.sin(hdg), 0, -Math.cos(hdg)];
    const s = cam.s[cam.mode];
    let eye, target, fov = 50 * DEG;
    if (cam.mode === "bridge") {
      const back = 38.5;                                // just forward of the wheelhouse front
      const yaw = hdg + s.yaw * DEG, pitch = s.pitch * DEG;
      eye = [-fwd[0] * back, 28.5, -fwd[2] * back];
      const d = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
      target = [eye[0] + d[0] * 100, eye[1] + d[1] * 100, eye[2] + d[2] * 100];
      fov = s.fov * DEG;
    } else {
      const yaw = (cam.mode === "chase" ? hdg + Math.PI : 0) + s.yaw * DEG;
      const pitch = s.pitch * DEG;
      target = [0, cam.mode === "top" ? 0 : 9, 0];
      eye = [target[0] + Math.sin(yaw) * Math.cos(pitch) * s.dist, target[1] + Math.sin(pitch) * s.dist, target[2] - Math.cos(yaw) * Math.cos(pitch) * s.dist];
      eye[1] = Math.max(eye[1], 3);
    }
    const aspect = vw / vh;
    const nearP = cam.mode === "bridge" ? 3.0 : Math.max(1.5, Math.min(60, s.dist * 0.05));
    const proj = perspective(fov, aspect, nearP, 60000);
    if (viewShift) proj[9] = -viewShift;              // off-axis projection (lens shift)
    const view = lookAt(eye, target, [0, 1, 0]);
    const pixAng = fov / vh;

    // Environment.
    const env = state.env || {};
    const vis = Math.max(0.05, env.visNm ?? 10);
    const fogK = 3.0 / (vis * NM);                       // ≈ 5 % contrast at the visibility range
    const foggy = 1 - Math.max(0, Math.min(1, (vis - 0.5) / 9.5));
    // Fog/haze lies in the lowest ~250 m: a high camera looks down through only part of it.
    const fogS = Math.min(1, 250 / Math.max(250, eye[1]));
    const sun = sunDirection(chart?.date, state.clock, state.lat ?? 80, state.lon ?? 18);
    const sunK = Math.max(0.25, Math.min(1, vis / 4));
    const sunCol = [1.0 * sunK, 0.95 * sunK, 0.86 * sunK];
    const amb = [0.50 + 0.25 * (1 - sunK), 0.55 + 0.25 * (1 - sunK), 0.63 + 0.22 * (1 - sunK)];
    const zenith = [0.30, 0.50, 0.74], horizon = [0.80, 0.86, 0.91];
    const fogCol = [0.80 - 0.04 * foggy, 0.84 - 0.03 * foggy, 0.88 - 0.03 * foggy];
    const waterDeep = [0.03, 0.10, 0.13];

    gl.viewport(0, 0, vw, vh);
    gl.clearColor(fogCol[0], fogCol[1], fogCol[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // ---- sky ----
    {
      const pr = P.sky;
      gl.useProgram(pr.p);
      gl.disable(gl.DEPTH_TEST); gl.depthMask(false); gl.disable(gl.BLEND);
      // corner rays: invert the camera basis
      const fz = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
      const lz = Math.hypot(...fz); const F = fz.map(c => c / lz);
      let R = [-F[2], 0, F[0]];                          // right = forward × up
      const lr = Math.hypot(...R) || 1; R = R.map(c => c / lr);
      const U = [R[1] * F[2] - R[2] * F[1], R[2] * F[0] - R[0] * F[2], R[0] * F[1] - R[1] * F[0]];
      const th = Math.tan(fov / 2), tw = th * aspect;
      const ray = (sx, sy0) => {
        const sy = sy0 - viewShift;                      // same lens shift as the projection
        return [F[0] + R[0] * sx * tw + U[0] * sy * th, F[1] + R[1] * sx * tw + U[1] * sy * th, F[2] + R[2] * sx * tw + U[2] * sy * th];
      };
      const rays = [ray(-1, -1), ray(1, -1), ray(1, 1), ray(-1, -1), ray(1, 1), ray(-1, 1)].flat();
      gl.bindBuffer(gl.ARRAY_BUFFER, G.sky.ray); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(rays), gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(pr.a.aRay); gl.vertexAttribPointer(pr.a.aRay, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, G.sky.buf);
      gl.enableVertexAttribArray(pr.a.aPos); gl.vertexAttribPointer(pr.a.aPos, 2, gl.FLOAT, false, 0, 0);
      gl.uniform3fv(pr.u.uSunDir, sun); gl.uniform3fv(pr.u.uZenith, zenith); gl.uniform3fv(pr.u.uHorizon, horizon);
      gl.uniform3fv(pr.u.uFogCol, fogCol); gl.uniform3fv(pr.u.uSunCol, sunCol); gl.uniform1f(pr.u.uFoggy, foggy);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      disableAttribs();
    }

    // Track polyline (channel), map metres relative to the origin: scene (X, Z).
    const trackRel = new Float32Array(TRACK_N * 2);
    let trackN = 0;
    {
      const pts = [];
      const bow = [shipMx + Math.sin(hdg) * 75, shipMy + Math.cos(hdg) * 75];
      // Under escort the icebreaker's channel runs ahead of the bow to her stern.
      const ib = state.icebreaker;
      if (ib && ib.phase === "ESCORT" && ib.distNm < 1.5) {
        const ibS = [ib.x * NM - Math.sin(ib.hdg * DEG) * 55, ib.y * NM - Math.cos(ib.hdg * DEG) * 55];
        for (let k = 0; k < 5; k++) pts.push([ibS[0] + (bow[0] - ibS[0]) * k / 5, ibS[1] + (bow[1] - ibS[1]) * k / 5]);
      }
      pts.push(bow, [shipMx, shipMy]);
      const tr = state.track || [];
      let acc = 0, last = [shipMx, shipMy];
      for (let k = tr.length - 1; k >= 0 && pts.length < TRACK_N; k--) {
        const p = [tr[k].x * NM, tr[k].y * NM];
        const d = Math.hypot(p[0] - last[0], p[1] - last[1]);
        if (d < 40) continue;
        acc += d;
        if (acc > 2200) break;
        pts.push(p); last = p;
      }
      trackN = pts.length;
      pts.forEach((p, k) => { trackRel[2 * k] = p[0] - O[0]; trackRel[2 * k + 1] = -p[1] - O[2]; });
    }
    const chanW = (sp.beamNm ? sp.beamNm * NM : 24) * 0.65;
    const camRel = eye;

    // ---- opaque lit meshes ----
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true); gl.disable(gl.BLEND);
    {
      const pr = P.lit, u = pr.u;
      gl.useProgram(pr.p);
      gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
      gl.uniform3fv(u.uSunDir, sun); gl.uniform3fv(u.uSunCol, sunCol); gl.uniform3fv(u.uAmb, amb);
      gl.uniform3fv(u.uFogCol, fogCol); gl.uniform3fv(u.uCamRel, camRel); gl.uniform1f(u.uFogK, fogK); gl.uniform1f(u.uFogS, fogS);
      gl.uniform3fv(u.uWaterDeep, waterDeep); gl.uniform3fv(u.uOrigin, O); gl.uniform1f(u.uPixAng, pixAng);
      gl.uniform2fv(u.uTrack, trackRel); gl.uniform1f(u.uTrackN, trackN); gl.uniform1f(u.uChanW, chanW);
      drawLit(G.terrain, [-O[0], 0, -O[2]]);
      drawLit(G.fast, [-O[0], 0, -O[2]]);
      if (near && !debug.noNear) drawLit(near.meshes, [near.cx - O[0], 0, -near.cy - O[2]], IDENT, 1);
      // icebergs
      const maxD = Math.min(26000, 5 / fogK);
      const live = new Set();
      for (const b of state.bergs || []) {
        const bx = b.x * NM, by = b.y * NM;
        if (Math.hypot(bx - shipMx, by - shipMy) > maxD) continue;
        const key = `${b.id}|${b.size}|${b.h}|${b.len}|${b.draft}|${b.shape}`;
        live.add(key);
        let m = bergMeshes.get(key);
        if (!m) { m = buildBerg(b); bergMeshes.set(key, m); }
        drawLit(m, rel(bx, by, 0), rotY(((b.shape | 0) % 360) * DEG));
      }
      for (const [k, m] of bergMeshes) if (!live.has(k) && bergMeshes.size > 64) { freeMesh(m); bergMeshes.delete(k); }
      // own ship
      drawLit(G.ship, [0, 0, 0], rotY(-hdg));
      // other vessels (icebreaker), scaled from the own-ship mesh by length
      for (const v of state.vessels || []) {
        const vx = v.x * NM, vy = v.y * NM;
        if (Math.hypot(vx - shipMx, vy - shipMy) > maxD) continue;
        const m = rotY(-(v.hdg ?? 0) * DEG), k = (v.len ?? 150) / 150;
        for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) m[c * 4 + r] *= k;
        drawLit(G.ib, rel(vx, vy, 0), m);
      }
      disableAttribs();
    }
    // Deep-water floor (opaque, below every seabed shallower than 40 m) so translucent water looks the same
    // everywhere, with lighter shoals only where the seabed is shallow.
    {
      const pr = P.flat, u = pr.u;
      gl.useProgram(pr.p);
      gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
      gl.uniform3fv(u.uOffset, [0, 0, 0]); gl.uniform3fv(u.uFogCol, fogCol); gl.uniform3fv(u.uCamRel, camRel);
      gl.uniform1f(u.uFogK, fogK); gl.uniform1f(u.uFogS, fogS);
      if (!G.abyss) {
        G.abyss = { pb: gl.createBuffer(), cb: gl.createBuffer() };
        const R = 70000;
        gl.bindBuffer(gl.ARRAY_BUFFER, G.abyss.pb);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-R, -40, -R, R, -40, -R, R, -40, R, -R, -40, -R, R, -40, R, -R, -40, R]), gl.STATIC_DRAW);
        const c = waterDeep.map(v => Math.round(v * 255));
        gl.bindBuffer(gl.ARRAY_BUFFER, G.abyss.cb);
        gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(Array(6).fill([...c, 255]).flat()), gl.STATIC_DRAW);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, G.abyss.pb); gl.enableVertexAttribArray(pr.a.aPos); gl.vertexAttribPointer(pr.a.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, G.abyss.cb); gl.enableVertexAttribArray(pr.a.aCol); gl.vertexAttribPointer(pr.a.aCol, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
      disableAttribs();
    }

    // ---- water (translucent, no depth write) ----
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    {
      const pr = P.water, u = pr.u;
      gl.useProgram(pr.p);
      gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
      const hs = [0, 0.1, 0.5, 1.25, 2.5, 4, 6, 9, 14, 16][Math.max(0, Math.min(9, Math.round(env.seaState ?? 2)))];
      const ctOwn = (state.iceOwn?.ct ?? 0) / 10;
      const vtf = u.uTexA !== undefined && u.uTexA !== null;
      const amp = hs * 0.32 * (vtf ? 1 : Math.pow(1 - Math.min(1, ctOwn * 3), 2));
      if (vtf) {
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, G.texA);
        gl.uniform1i(u.uTexA, 0); gl.uniform2f(u.uSize, W, H);
      }
      const wt = ((env.windDir ?? 0) + 180) * DEG;                     // wind blows towards
      gl.uniform3fv(u.uOrigin, O); gl.uniform1f(u.uTime, now); gl.uniform1f(u.uAmp, amp);
      gl.uniform2f(u.uWind, Math.sin(wt), -Math.cos(wt));
      gl.uniform3fv(u.uCamRel, camRel); gl.uniform3fv(u.uSunDir, sun); gl.uniform3fv(u.uSunCol, sunCol);
      gl.uniform3fv(u.uFogCol, fogCol); gl.uniform3fv(u.uZenith, zenith); gl.uniform3fv(u.uHorizon, horizon);
      gl.uniform3fv(u.uWaterDeep, waterDeep); gl.uniform1f(u.uFogK, fogK); gl.uniform1f(u.uFogS, fogS);
      gl.uniform1f(u.uRipple, 0.3 + Math.min(1, (env.windKn ?? 10) / 25) * (1 - ctOwn));
      gl.bindBuffer(gl.ARRAY_BUFFER, G.water.b);
      gl.enableVertexAttribArray(pr.a.aPos); gl.vertexAttribPointer(pr.a.aPos, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, G.water.ib);
      gl.drawElements(gl.TRIANGLES, G.water.count, gl.UNSIGNED_SHORT, 0);
      disableAttribs();
    }

    // ---- wake (open water foam) ----
    {
      const tr = state.track || [];
      const pts = [[shipMx + Math.sin(hdg) * -60, shipMy + Math.cos(hdg) * -60]];
      for (let k = tr.length - 1; k >= 0 && pts.length < 30; k--) {
        const p = [tr[k].x * NM, tr[k].y * NM];
        const l = pts[pts.length - 1];
        if (Math.hypot(p[0] - l[0], p[1] - l[1]) < 25) continue;
        pts.push(p);
      }
      if (pts.length >= 2 && sp.sog > 1) {
        const pos = [], col = [], idx = [];
        let acc = 0;
        for (let k = 0; k < pts.length; k++) {
          const a = pts[k], b = pts[Math.min(pts.length - 1, k + 1)], c = pts[Math.max(0, k - 1)];
          let dx = b[0] - c[0], dy = b[1] - c[1]; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
          if (k) acc += Math.hypot(a[0] - pts[k - 1][0], a[1] - pts[k - 1][1]);
          const w = 10 + acc * 0.08;
          const al = Math.max(0, 1 - acc / 900) * Math.min(1, sp.sog / 6) * 0.55 * (1 - Math.min(1, (state.iceOwn?.ct ?? 0) / 6));
          for (const sgn of [1, -1]) { pos.push(a[0] - dy * w * sgn - O[0], 0.25, -(a[1] + dx * w * sgn) - O[2]); col.push(235, 245, 250, Math.round(al * 255)); }
          if (k) { const b0 = (k - 1) * 2, b1 = k * 2; idx.push(b0, b0 + 1, b1 + 1, b0, b1 + 1, b1); }
        }
        if (!wake) wake = { pb: gl.createBuffer(), cb: gl.createBuffer(), ib: gl.createBuffer() };
        const pr = P.flat, u = pr.u;
        gl.useProgram(pr.p);
        gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
        gl.uniform3fv(u.uOffset, [0, 0, 0]); gl.uniform3fv(u.uFogCol, fogCol); gl.uniform3fv(u.uCamRel, camRel); gl.uniform1f(u.uFogK, fogK); gl.uniform1f(u.uFogS, fogS);
        gl.bindBuffer(gl.ARRAY_BUFFER, wake.pb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(pr.a.aPos); gl.vertexAttribPointer(pr.a.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, wake.cb); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(col), gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(pr.a.aCol); gl.vertexAttribPointer(pr.a.aCol, 4, gl.UNSIGNED_BYTE, true, 0, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wake.ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.DYNAMIC_DRAW);
        gl.drawElements(gl.TRIANGLES, idx.length, gl.UNSIGNED_SHORT, 0);
        disableAttribs();
      }
    }

    // ---- procedural ice plane (writes depth) ----
    gl.depthMask(true);
    if (!debug.noPlane) {
      const pr = P.ice, u = pr.u;
      gl.useProgram(pr.p);
      gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
      gl.uniform3fv(u.uOffset, [-O[0], 0, -O[2]]);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, G.texA); gl.uniform1i(u.uTexA, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, G.texB); gl.uniform1i(u.uTexB, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, G.texC); gl.uniform1i(u.uTexC, 2);
      gl.uniform2f(u.uN, nx, ny); gl.uniform2f(u.uSize, W, H);
      gl.uniform1fv(u.uFloe, new Float32Array(FLOE_OF_IDX));
      gl.uniform2f(u.uNearC, near ? near.cx : -1e9, near ? near.cy : -1e9);
      gl.uniform1f(u.uNearR, near ? NEAR_R : 0); gl.uniform1f(u.uRidgeR, near ? RIDGE_R : 0); gl.uniform1f(u.uRidgeS, RIDGE_S);
      // channel polyline in map metres for the ice shader
      const trMap = new Float32Array(TRACK_N * 2);
      for (let k = 0; k < trackN; k++) { trMap[2 * k] = trackRel[2 * k] + O[0]; trMap[2 * k + 1] = -(trackRel[2 * k + 1] + O[2]); }
      gl.uniform2fv(u.uTrack, trMap); gl.uniform1f(u.uTrackN, trackN); gl.uniform1f(u.uChanW, chanW);
      gl.uniform3fv(u.uCamRel, camRel); gl.uniform1f(u.uPixAng, pixAng);
      gl.uniform3fv(u.uSunDir, sun); gl.uniform3fv(u.uSunCol, sunCol); gl.uniform3fv(u.uAmb, amb);
      gl.uniform3fv(u.uFogCol, fogCol); gl.uniform1f(u.uFogK, fogK); gl.uniform1f(u.uFogS, fogS);
      gl.bindBuffer(gl.ARRAY_BUFFER, G.icePlane.b);
      gl.enableVertexAttribArray(pr.a.aPos); gl.vertexAttribPointer(pr.a.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, G.icePlane.ib);
      gl.drawElements(gl.TRIANGLES, G.icePlane.count, gl.UNSIGNED_SHORT, 0);
      disableAttribs();
      gl.activeTexture(gl.TEXTURE0);
    }

    // ---- active route ----
    gl.depthMask(false);
    {
      const path = state.activePath || [];
      const key = path.length ? `${path.length}|${path[0].x.toFixed(3)}|${path[0].y.toFixed(3)}|${path[path.length - 1].x.toFixed(3)}` : "";
      if (key !== routeKey) {
        if (route) { gl.deleteBuffer(route.pb); gl.deleteBuffer(route.cb); gl.deleteBuffer(route.ib); }
        route = buildRouteMesh(path, path.length ? path[0].x * NM : 0, path.length ? path[0].y * NM : 0);
        routeKey = key;
      }
      if (route) {
        const pr = P.flat, u = pr.u;
        gl.useProgram(pr.p);
        gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
        gl.uniform3fv(u.uOffset, [route.ox - O[0], 0, -route.oy - O[2]]);
        gl.uniform3fv(u.uFogCol, fogCol); gl.uniform3fv(u.uCamRel, camRel); gl.uniform1f(u.uFogK, fogK); gl.uniform1f(u.uFogS, fogS);
        gl.bindBuffer(gl.ARRAY_BUFFER, route.pb); gl.enableVertexAttribArray(pr.a.aPos); gl.vertexAttribPointer(pr.a.aPos, 3, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, route.cb); gl.enableVertexAttribArray(pr.a.aCol); gl.vertexAttribPointer(pr.a.aCol, 4, gl.UNSIGNED_BYTE, true, 0, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, route.ib);
        gl.drawElements(gl.TRIANGLES, route.count, gl.UNSIGNED_SHORT, 0);
        disableAttribs();
      }
    }

    // ---- snow ----
    const snow = env.snowMmH ?? 0;
    if (snow > 0.05) {
      const pr = P.snow, u = pr.u;
      gl.useProgram(pr.p);
      gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
      gl.uniform3fv(u.uCamRel, camRel);
      gl.uniform3fv(u.uCamAbs, [camRel[0] + O[0], camRel[1], camRel[2] + O[2]]);
      const wt = ((env.windDir ?? 0) + 180) * DEG, wk = (env.windKn ?? 10) * 0.514 * 0.6;
      gl.uniform3fv(u.uDrift, [Math.sin(wt) * wk, -1.4, -Math.cos(wt) * wk]);
      gl.uniform1f(u.uTime, now); gl.uniform1f(u.uBox, 90); gl.uniform1f(u.uSize, 110 * vh / 900);
      gl.bindBuffer(gl.ARRAY_BUFFER, G.snow.b);
      gl.enableVertexAttribArray(pr.a.aSeed); gl.vertexAttribPointer(pr.a.aSeed, 3, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.POINTS, 0, Math.round(G.snow.n * Math.min(1, 0.2 + snow / 5)));
      disableAttribs();
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    lastFrame = { origin: O, floes: near?.floes ?? 0, ridges: near?.ridges ?? 0, buildMs: near?.buildMs ?? 0 };
  }

  function dispose() {
    disposed = true;
    canvas.removeEventListener("pointerdown", onDown);
    canvas.removeEventListener("pointermove", onMove);
    canvas.removeEventListener("pointerup", onUp);
    canvas.removeEventListener("pointercancel", onUp);
    canvas.removeEventListener("wheel", onWheel);
    canvas.removeEventListener("dblclick", onDbl);
    canvas.removeEventListener("webglcontextlost", onLost);
    canvas.removeEventListener("webglcontextrestored", onRestored);
    if (gl && !gl.isContextLost()) {
      freeMesh(G.terrain); freeMesh(G.fast); freeMesh(G.ship); freeMesh(G.ib);
      if (near) freeMesh(near.meshes);
      for (const m of bergMeshes.values()) freeMesh(m);
      for (const k of ["texA", "texB", "texC"]) if (G[k]) gl.deleteTexture(G[k]);
      for (const pr of Object.values(P)) gl.deleteProgram(pr.p);
    }
    bergMeshes.clear();
    near = null;
  }

  return { render, resize, setCamera, setViewShift, dispose, get stats() { return { ...lastFrame, camera: cam.mode, viewShift }; } };
}
