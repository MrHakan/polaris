// route.mjs — ice routing: A* over the ice grid with time cost (attainable speed per cell) and a blocked mask
// (land, depth ≤ safety depth, POLARIS "special consideration", ice pressure, iceberg stand-off discs),
// then line-of-sight smoothing. Pure, no DOM.

const SQ2 = Math.SQRT2;

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0];
    const lk = k.pop(), lv = v.pop();
    if (k.length) {
      let i = 0;
      const n = k.length;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i, mk = lk;
        if (l < n && k[l] < mk) { m = l; mk = k[l]; }
        if (r < n && k[r] < mk) { m = r; mk = k[r]; }
        if (m === i) break;
        k[i] = k[m]; v[i] = v[m]; i = m;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

/**
 * A* on a grid.
 * @param grid {nx, ny, cell, blocked:Uint8Array, cost:Float32Array (hours per nm, > 0)}
 * @param from {x, y}, to {x, y} (nm)
 * @param o    {minCostPerNm (heuristic, hours per nm), escape: radius nm around `from` where blocked is ignored}
 * @returns {path:[{x,y}], hours} | null
 */
export function aStar(grid, from, to, o = {}) {
  const { nx, ny, cell, blocked, cost } = grid;
  const idx = (x, y) => {
    const ix = Math.max(0, Math.min(nx - 1, Math.floor(x / cell)));
    const iy = Math.max(0, Math.min(ny - 1, Math.floor(y / cell)));
    return iy * nx + ix;
  };
  const s = idx(from.x, from.y), g = idx(to.x, to.y);
  const escape = o.escape ?? 0;
  const sx = from.x, sy = from.y;
  const isBlocked = i => {
    if (!blocked[i]) return false;
    if (escape <= 0) return true;
    const x = (i % nx + 0.5) * cell, y = (Math.floor(i / nx) + 0.5) * cell;
    return Math.hypot(x - sx, y - sy) > escape;
  };
  if (isBlocked(g)) return null;
  const h0 = o.minCostPerNm ?? 1 / 15;
  const gx = g % nx, gy = Math.floor(g / nx);
  const hfun = i => {
    const dx = Math.abs(i % nx - gx), dy = Math.abs(Math.floor(i / nx) - gy);
    return (Math.max(dx, dy) + (SQ2 - 1) * Math.min(dx, dy)) * cell * h0;
  };
  const N = nx * ny;
  const gs = new Float64Array(N).fill(Infinity), came = new Int32Array(N).fill(-1);
  const closed = new Uint8Array(N);
  const heap = new Heap();
  gs[s] = 0;
  heap.push(hfun(s), s);
  const dxs = [1, -1, 0, 0, 1, 1, -1, -1], dys = [0, 0, 1, -1, 1, -1, 1, -1];
  let found = false, expanded = 0;
  const maxExpand = o.maxExpand ?? N * 4;
  while (heap.size) {
    const c = heap.pop();
    if (closed[c]) continue;
    closed[c] = 1;
    if (c === g) { found = true; break; }
    if (++expanded > maxExpand) break;
    const cx = c % nx, cy = Math.floor(c / nx);
    for (let d = 0; d < 8; d++) {
      const xx = cx + dxs[d], yy = cy + dys[d];
      if (xx < 0 || yy < 0 || xx >= nx || yy >= ny) continue;
      const n = yy * nx + xx;
      if (closed[n] || isBlocked(n)) continue;
      // No corner cutting past blocked cells on diagonals.
      if (d >= 4 && (isBlocked(cy * nx + xx) || isBlocked(yy * nx + cx))) continue;
      const len = (d >= 4 ? SQ2 : 1) * cell;
      const ng = gs[c] + len * 0.5 * (cost[c] + cost[n]);
      if (ng < gs[n]) {
        gs[n] = ng; came[n] = c;
        heap.push(ng + hfun(n), n);
      }
    }
  }
  if (!found) return null;
  const cells = [];
  for (let c = g; c !== -1; c = came[c]) cells.push(c);
  cells.reverse();
  const pts = cells.map(c => ({ x: (c % nx + 0.5) * cell, y: (Math.floor(c / nx) + 0.5) * cell }));
  pts[0] = { x: from.x, y: from.y };
  pts[pts.length - 1] = { x: to.x, y: to.y };
  return { path: pts, hours: gs[g] };
}

/** Walk a segment on the grid; true when every sampled cell is free (and cost stays below `maxCost`). */
export function lineFree(grid, a, b, o = {}) {
  const { nx, ny, cell, blocked, cost } = grid;
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(1, Math.ceil(L / (cell * 0.4)));
  const escape = o.escape ?? 0;
  for (let k = 0; k <= n; k++) {
    const x = a.x + (b.x - a.x) * k / n, y = a.y + (b.y - a.y) * k / n;
    const ix = Math.floor(x / cell), iy = Math.floor(y / cell);
    if (ix < 0 || iy < 0 || ix >= nx || iy >= ny) return false;
    const i = iy * nx + ix;
    if (blocked[i] && !(escape > 0 && Math.hypot(x - o.from.x, y - o.from.y) <= escape)) return false;
    if (o.maxCost && cost[i] > o.maxCost) return false;
  }
  return true;
}

/**
 * String-pull an A* cell path: keep a point only when the straight line to the next kept point would
 * cross a blocked cell or noticeably costlier ice (cost ratio > 1.25 of the cheaper end).
 */
export function smoothPath(grid, path, o = {}) {
  if (path.length <= 2) return path.slice();
  const out = [path[0]];
  let i = 0;
  while (i < path.length - 1) {
    let j = path.length - 1;
    for (; j > i + 1; j--) {
      if (!lineFree(grid, path[i], path[j], o)) continue;
      if (costAlong(grid, path[i], path[j]) <= 1.08 * costPath(grid, path, i, j)) break;
    }
    out.push(path[j]);
    i = j;
  }
  return out;
}

function costAt(grid, x, y) {
  const ix = Math.max(0, Math.min(grid.nx - 1, Math.floor(x / grid.cell)));
  const iy = Math.max(0, Math.min(grid.ny - 1, Math.floor(y / grid.cell)));
  return grid.cost[iy * grid.nx + ix];
}

function costAlong(grid, a, b) {
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const n = Math.max(1, Math.ceil(L / (grid.cell * 0.5)));
  let s = 0;
  for (let k = 0; k < n; k++) {
    const t = (k + 0.5) / n;
    s += costAt(grid, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
  }
  return s / n * L;
}

function costPath(grid, path, i, j) {
  let s = 0;
  for (let k = i; k < j; k++) s += costAlong(grid, path[k], path[k + 1]);
  return s;
}

export function pathLength(path) {
  let s = 0;
  for (let k = 0; k < path.length - 1; k++) s += Math.hypot(path[k + 1].x - path[k].x, path[k + 1].y - path[k].y);
  return s;
}

/** Point at along-track distance `d` on a polyline, with segment index and course. */
export function pointAlong(path, d) {
  let acc = 0;
  for (let k = 0; k < path.length - 1; k++) {
    const a = path[k], b = path[k + 1];
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    if (acc + L >= d || k === path.length - 2) {
      const t = L > 0 ? Math.max(0, Math.min(1, (d - acc) / L)) : 0;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, seg: k, along: d };
    }
    acc += L;
  }
  return { ...path[path.length - 1], seg: path.length - 2, along: acc };
}

/** Project a point onto a polyline: {along, xte (+ = right/starboard of track), seg, x, y}. */
export function projectOnPath(path, p, fromSeg = 0) {
  let best = null, acc = 0;
  for (let k = 0; k < path.length - 1; k++) {
    const a = path[k], b = path[k + 1];
    const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy);
    if (k >= fromSeg && L > 0) {
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (L * L)));
      const qx = a.x + dx * t, qy = a.y + dy * t;
      const dist = Math.hypot(p.x - qx, p.y - qy);
      // Cross product sign: + when the point is right of the leg direction (x east, y north).
      const side = Math.sign(dx * (p.y - a.y) - dy * (p.x - a.x)) * -1;
      if (!best || dist < best.dist - 1e-9) best = { dist, xte: side * dist, along: acc + t * L, seg: k, x: qx, y: qy };
    }
    acc += L;
  }
  return best;
}
