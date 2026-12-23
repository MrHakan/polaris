// mesh.mjs — small matrix helpers (column-major Float32Array) and the mesh builder used by every solid object.

export function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}
export function lookAt(e, t, u) {
  let zx = e[0] - t[0], zy = e[1] - t[1], zz = e[2] - t[2];
  let l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
  let xx = u[1] * zz - u[2] * zy, xy = u[2] * zx - u[0] * zz, xz = u[0] * zy - u[1] * zx;
  l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  return new Float32Array([xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
    -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1]);
}
export function rotY(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1]);
}
export const IDENT = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// ---------------------------------------------------------------------------------------------------------
// Mesh builder: positions / normals / colours (+ optional site), auto-split into ≤ 65000-vertex chunks.
// ---------------------------------------------------------------------------------------------------------
export class MeshBuilder {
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
