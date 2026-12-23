// scene3d.mjs — the 3D view. Hand-written WebGL 1, no library.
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

import { ICE_TYPES, NT, TYPE_INDEX, FORM_CODES, FORM_FLOE_M } from "../../../sim/tables.mjs";
import { fbm, hash2 } from "../../../sim/world.mjs";
import { buildBerg, buildRidge } from "./glacial.mjs";
import { IDENT, lookAt, MeshBuilder, perspective, rotY } from "./mesh.mjs";
import { gapOf, hash22, JIT, presentProb, unwarp } from "./noise.mjs";
import {
  FLAT_FS, FLAT_VS, ICE_FS, ICE_VS, LIT_FS, LIT_VS, MIN_CPU_FLOE, NEAR_PER_S, SHADOW_FS, SHADOW_VS, SKY_FS, SKY_VS, SNOW_FS, SNOW_VS,
  TRACK_N, WATER_FS, WATER_VS
} from "./shaders.mjs";
import { buildCargoShip, buildIcebreaker } from "./ships.mjs";
import { sunDirection } from "./sun.mjs";

const NM = 1852;
const DEG = Math.PI / 180;
const RIDGE_S = 220;             // ridge lattice (m, material space)
const NEAR_R = 1500;             // CPU floes inside this radius (m)
const RIDGE_R = 2600;            // CPU ridges inside this radius (m)
const REBUILD_M = 0.25 * NM;     // rebuild near geometry after this much ship motion
const FLOE_OF_IDX = FORM_CODES.map(f => {
  const v = FORM_FLOE_M[f.code];
  return v && v > 0 ? v : 40;    // fast ice ("8"), icebergs ("9"), unknown: 40 m texture scale
});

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
  const casters = [];                                          // [meshes, offset, model] drawn this frame that throw a shadow
  const t0 = performance.now();
  let lastFrame = { origin: [0, 0, 0] };

  // ---------------- camera ----------------
  const camDefaults = {
    chase: { yaw: 24, pitch: 13, dist: 300 },
    bridge: { yaw: 0, pitch: -3, fov: 60 },
    orbit: { yaw: 210, pitch: 20, dist: 700 },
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
    gl = canvas.getContext("webgl", { antialias: true, alpha: false, depth: true, stencil: true, premultipliedAlpha: false, powerPreference: "high-performance" })
      || canvas.getContext("experimental-webgl", { antialias: true, alpha: false, depth: true, stencil: true });
    if (!gl) throw new Error("WebGL is not available");
    P = {
      lit: compile(LIT_VS, LIT_FS, "lit"),
      flat: compile(FLAT_VS, FLAT_FS, "flat"),
      sky: compile(SKY_VS, SKY_FS, "sky"),
      water: compile((G_vtf() ? "#define USE_VTF\n" : "") + WATER_VS, WATER_FS, "water"),
      snow: compile(SNOW_VS, SNOW_FS, "snow"),
      shadow: compile(SHADOW_VS, SHADOW_FS, "shadow"),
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
    G.ship = uploadBuilder(buildCargoShip());
    G.ib = uploadBuilder(buildIcebreaker());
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

  // ---------------- near-field floes and ridges ----------------
  function buildNear(cx, cy) {      // cx, cy: map metres of the build centre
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
        pos.push(x, 0.6, -y); col.push(192, 24, 120, 120);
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
      near = buildNear(shipMx, shipMy);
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
      const back = 37.6;                                // just forward of the wheelhouse front
      const yaw = hdg + s.yaw * DEG, pitch = s.pitch * DEG;
      eye = [-fwd[0] * back, 25.2, -fwd[2] * back];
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
    const low = 1 - Math.min(1, sun[1] / 0.5);           // 1 at the horizon, 0 at 30° and higher: warmer light
    const sunCol = [(1.08 + 0.2 * low) * sunK, (0.97 - 0.02 * low) * sunK, (0.80 - 0.18 * low) * sunK];
    const amb = [0.42 + 0.33 * (1 - sunK), 0.50 + 0.30 * (1 - sunK), 0.62 + 0.23 * (1 - sunK)];
    const zenith = [0.27, 0.46, 0.68], horizon = [0.80, 0.85, 0.88];
    const fogCol = [0.80 - 0.04 * foggy, 0.84 - 0.03 * foggy, 0.88 - 0.03 * foggy];
    const waterDeep = [0.03, 0.10, 0.13];

    gl.viewport(0, 0, vw, vh);
    gl.clearColor(fogCol[0], fogCol[1], fogCol[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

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
      gl.uniform3fv(pr.u.uFogCol, fogCol); gl.uniform3fv(pr.u.uSunCol, sunCol); gl.uniform1f(pr.u.uFoggy, foggy); gl.uniform1f(pr.u.uTime, now);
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
      casters.length = 0;
      const solid = (meshes, offset, model) => { drawLit(meshes, offset, model); casters.push([meshes, offset, model]); };
      const live = new Set();
      for (const b of state.bergs || []) {
        const bx = b.x * NM, by = b.y * NM;
        if (Math.hypot(bx - shipMx, by - shipMy) > maxD) continue;
        const key = `${b.id}|${b.size}|${b.h}|${b.len}|${b.draft}|${b.shape}`;
        live.add(key);
        let m = bergMeshes.get(key);
        if (!m) { m = uploadBuilder(buildBerg(b)); bergMeshes.set(key, m); }
        solid(m, rel(bx, by, 0), rotY(((b.shape | 0) % 360) * DEG));
      }
      for (const [k, m] of bergMeshes) if (!live.has(k) && bergMeshes.size > 64) { freeMesh(m); bergMeshes.delete(k); }
      solid(G.ship, [0, 0, 0], rotY(-hdg));
      for (const v of state.vessels || []) {            // the icebreaker
        const vx = v.x * NM, vy = v.y * NM;
        if (Math.hypot(vx - shipMx, vy - shipMy) <= maxD) solid(G.ib, rel(vx, vy, 0), rotY(-(v.hdg ?? 0) * DEG));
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

    // ---- shadows ----
    // Ships and bergs flattened along the sun ray onto the ice; the stencil keeps overlapping triangles from
    // darkening twice. In fog there is no sun to cast them.
    const dark = 0.5 * (1 - foggy) * sunK;
    if (dark > 0.02) {
      const pr = P.shadow, u = pr.u;
      gl.useProgram(pr.p);
      gl.uniformMatrix4fv(u.uProj, false, proj); gl.uniformMatrix4fv(u.uView, false, view);
      gl.uniform3fv(u.uSunDir, sun); gl.uniform1f(u.uDark, dark); gl.uniform1f(u.uFogK, fogK * fogS); gl.uniform3fv(u.uCamRel, camRel);
      gl.depthMask(false);
      gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.EQUAL, 0, 0xff); gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      for (const [meshes, offset, model] of casters) {
        gl.uniform3fv(u.uOffset, offset); gl.uniformMatrix4fv(u.uModel, false, model);
        for (const m of meshes) {
          gl.bindBuffer(gl.ARRAY_BUFFER, m.p); gl.enableVertexAttribArray(pr.a.aPos); gl.vertexAttribPointer(pr.a.aPos, 3, gl.FLOAT, false, 0, 0);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ib); gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_SHORT, 0);
        }
      }
      gl.disable(gl.STENCIL_TEST);
      disableAttribs();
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
