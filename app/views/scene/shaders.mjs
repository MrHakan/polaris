// shaders.mjs — the GLSL programs of the 3D view.

import { GLSL_HASH, JIT } from "./noise.mjs";

export const TRACK_N = 24;              // points of the broken-channel polyline
export const MIN_CPU_FLOE = 20;         // m: smaller floes stay procedural
export const NEAR_PER_S = 25;           // floes are solid geometry within this many floe spacings

const PREC = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

export const LIT_VS = `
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

export const LIT_FS = PREC + `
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
    base *= 1.0 + sastrugi(m, uSunDir) * fine;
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

export const FLAT_VS = `
attribute vec3 aPos; attribute vec4 aCol;
uniform mat4 uProj, uView; uniform vec3 uOffset;
varying vec4 vCol; varying vec3 vRel;
void main() { vRel = aPos + uOffset; vCol = aCol; gl_Position = uProj * uView * vec4(vRel, 1.0); }`;
export const FLAT_FS = PREC + `
varying vec4 vCol; varying vec3 vRel;
uniform vec3 uFogCol, uCamRel; uniform float uFogK, uFogS;
void main() {
  float f = exp(-uFogK * uFogS * length(vRel - uCamRel));
  gl_FragColor = vec4(mix(uFogCol, vCol.rgb, f), vCol.a * f);
}`;

export const SKY_VS = `
attribute vec2 aPos; attribute vec3 aRay;
varying vec3 vRay;
void main() { vRay = aRay; gl_Position = vec4(aPos, 0.9999, 1.0); }`;
export const SKY_FS = PREC + `
varying vec3 vRay;
uniform vec3 uSunDir, uZenith, uHorizon, uFogCol, uSunCol; uniform float uFoggy, uTime;
${GLSL_HASH}
float cloudNoise(vec2 p) { return vnoise(p) * 0.52 + vnoise(p * 2.1 + 7.3) * 0.28 + vnoise(p * 4.3 + 19.1) * 0.2; }
void main() {
  vec3 r = normalize(vRay);
  float e = r.y, up = clamp(e, 0.0, 1.0);
  float sd = max(dot(r, uSunDir), 0.0);
  // Clear Arctic air: pale band over the ice, warmer under the sun.
  vec3 col = mix(uHorizon, uZenith, pow(up, 0.5));
  float glow = pow(sd, 5.0) * exp(-up * 5.0);
  col = mix(col, vec3(1.0, 0.89, 0.70), glow * 0.55);
  col = mix(col, uHorizon * 0.92, smoothstep(0.0, -0.08, e));
  col += uSunCol * (pow(sd, 1400.0) * 7.0 + pow(sd, 60.0) * 0.28 + pow(sd, 7.0) * 0.07) * (1.0 - uFoggy * 0.85);
  if (e > 0.015) {
    // Streets of stratus on a plane high above, thinning towards the zenith.
    vec2 q = r.xz / (e + 0.11) * vec2(1.15, 2.6) + vec2(uTime * 0.004, 0.0);
    float c = smoothstep(0.50, 0.80, cloudNoise(q)) * smoothstep(0.015, 0.14, e) * (1.0 - 0.45 * up);
    float under = cloudNoise(q + uSunDir.xz * 0.22);
    vec3 lit = mix(vec3(0.72, 0.77, 0.82), vec3(1.0, 0.97, 0.92), clamp(1.25 - under + 0.35 * sd, 0.0, 1.0));
    col = mix(col, lit, c * 0.8);
  }
  col = mix(col, uFogCol, uFoggy * (0.55 + 0.45 * (1.0 - clamp(e * 3.0, 0.0, 1.0))));
  gl_FragColor = vec4(col, 1.0);
}`;

export const SHADOW_VS = `
attribute vec3 aPos;
uniform mat4 uProj, uView, uModel; uniform vec3 uOffset, uSunDir;
varying vec3 vRel;
void main() {
  vec3 p = (uModel * vec4(aPos, 1.0)).xyz + uOffset;
  float h = max(0.0, p.y - 0.62);
  vRel = vec3(p.x - uSunDir.x / uSunDir.y * h, 0.62, p.z - uSunDir.z / uSunDir.y * h);
  gl_Position = uProj * uView * vec4(vRel, 1.0);
}`;
export const SHADOW_FS = PREC + `
varying vec3 vRel;
uniform vec3 uCamRel; uniform float uDark, uFogK;
void main() { gl_FragColor = vec4(0.10, 0.17, 0.30, uDark * exp(-uFogK * length(vRel - uCamRel))); }`;

export const WATER_VS = `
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
export const WATER_FS = PREC + `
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

export const SNOW_VS = `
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
export const SNOW_FS = PREC + `
varying float vA;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float a = smoothstep(0.5, 0.15, length(c)) * vA * 0.9;
  if (a < 0.02) discard;
  gl_FragColor = vec4(0.97, 0.98, 1.0, a);
}`;

export const ICE_VS = `
attribute vec3 aPos;
uniform mat4 uProj, uView; uniform vec3 uOffset;
varying vec3 vAbs; varying vec3 vRel;
void main() { vAbs = aPos; vRel = aPos + uOffset; gl_Position = uProj * uView * vec4(vRel, 1.0); }`;

export const ICE_FS = PREC + `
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
  float fineSnow = 1.0 - smoothstep(0.6, 2.5, fp);
  if (fineSnow > 0.0) top *= 1.0 + sastrugi(m, uSunDir) * fineSnow;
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
