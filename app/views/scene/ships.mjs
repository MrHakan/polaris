// ships.mjs — MV Polar Tern (150 m multipurpose cargo ship) and IB Nordstjerna (110 m icebreaker), modelled in
// metres: bow towards −Z, y up, waterline at y = 0. Hulls are lofted from station curves; everything else is built
// from a few solids. Both ships are fictional.

import { MeshBuilder } from "./mesh.mjs";

const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
const clamp01 = v => Math.max(0, Math.min(1, v));
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => { const l = Math.hypot(...a) || 1; return a.map(v => v / l); };

/** Solids that write into one mesh builder. */
function kit(mb) {
  const quad = (pts, n, c) => { mb.ensure(4); mb.quad(...pts.map((p, k) => mb.v(...p, ...(Array.isArray(n[0]) ? n[k] : n), ...c))); };

  /** Box between two corners, with its own colour for the top. */
  function box([x0, y0, z0], [x1, y1, z1], c, top = c) {
    quad([[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]], [0, 0, 1], c);
    quad([[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0]], [0, 0, -1], c);
    quad([[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]], [1, 0, 0], c);
    quad([[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]], [-1, 0, 0], c);
    quad([[x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]], [0, 1, 0], top);
  }
  /** Rectangular bar from a to b, `w` wide and `h` deep. */
  function bar(a, b, w, h, c) {
    const d = unit(sub(b, a)), side = unit(Math.abs(d[1]) > 0.95 ? [1, 0, 0] : cross(d, [0, 1, 0])), up = cross(side, d);
    const at = (p, s, u) => p.map((v, k) => v + side[k] * s * w / 2 + up[k] * u * h / 2);
    for (const [s0, u0, s1, u1, n] of [[-1, 1, 1, 1, up], [1, -1, -1, -1, up.map(v => -v)], [1, 1, 1, -1, side], [-1, -1, -1, 1, side.map(v => -v)]]) {
      quad([at(a, s0, u0), at(b, s0, u0), at(b, s1, u1), at(a, s1, u1)], n, c);
    }
    quad([at(b, -1, -1), at(b, 1, -1), at(b, 1, 1), at(b, -1, 1)], d, c);
    quad([at(a, 1, -1), at(a, -1, -1), at(a, -1, 1), at(a, 1, 1)], d.map(v => -v), c);
  }
  /** Upright round post, optionally tapered. */
  function post(x, z, y0, y1, r0, c, r1 = r0, n = 12) {
    for (let k = 0; k < n; k++) {
      const a = k / n * 2 * Math.PI, b = (k + 1) / n * 2 * Math.PI, A = [Math.cos(a), 0, Math.sin(a)], B = [Math.cos(b), 0, Math.sin(b)];
      quad([[x + A[0] * r0, y0, z + A[2] * r0], [x + B[0] * r0, y0, z + B[2] * r0], [x + B[0] * r1, y1, z + B[2] * r1], [x + A[0] * r1, y1, z + A[2] * r1]], [A, B, B, A], c);
      mb.ensure(3); mb.tri(mb.v(x, y1, z, 0, 1, 0, ...c), mb.v(x + A[0] * r1, y1, z + A[2] * r1, 0, 1, 0, ...c), mb.v(x + B[0] * r1, y1, z + B[2] * r1, 0, 1, 0, ...c));
    }
  }
  function ellipsoid([x, y, z], [rx, ry, rz], c, n = 10) {
    const p = (i, j) => { const a = i / n * Math.PI, b = j / n * 2 * Math.PI; return [Math.sin(a) * Math.cos(b), Math.cos(a), Math.sin(a) * Math.sin(b)]; };
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const q = [p(i, j), p(i, j + 1), p(i + 1, j + 1), p(i + 1, j)];
      quad(q.map(v => [x + v[0] * rx, y + v[1] * ry, z + v[2] * rz]), q.map(v => unit([v[0] / rx, v[1] / ry, v[2] / rz])), c);
    }
  }
  /** Row of window panes on a vertical wall from a to b (same y), standing 4 cm off the wall. */
  function windows(a, b, y0, y1, count, c, fill = 0.62) {
    const d = sub(b, a), n = unit([-d[2], 0, d[0]]);
    for (let k = 0; k < count; k++) {
      const at = t => [a[0] + d[0] * t + n[0] * 0.04, 0, a[2] + d[2] * t + n[2] * 0.04], p = at((k + 0.5 - fill / 2) / count), q = at((k + 0.5 + fill / 2) / count);
      quad([[p[0], y0, p[2]], [q[0], y0, q[2]], [q[0], y1, q[2]], [p[0], y1, p[2]]], n, c);
    }
  }

  /**
   * Hull from rows of half-breadths. Every row j has a height, its own stem and stern position, an entrance length
   * and a run, so the bow can rake forward above the ice and cut away below it.
   */
  function hull({ rows, beam, deckY, deckInset = 0.35, deck, sheer = () => 0, stations = 44 }) {
    const width = (r, u) => {
      const entry = Math.pow(Math.sin(Math.min(1, u / r.entry) * Math.PI / 2), r.full ?? 0.8);
      return beam / 2 * (r.b ?? 1) * entry * (1 - (1 - (r.stern ?? 1)) * smooth(0.8, 1, u) ** 1.4);
    };
    const point = (j, i) => { const r = rows[j], u = (i / stations) ** 1.25; return [width(r, u), r.y + (r.sheer ? sheer(u) : 0), r.z0 + (r.z1 - r.z0) * u]; };
    const P = rows.map((_, j) => Array.from({ length: stations + 1 }, (_, i) => point(j, i)));
    const normal = (j, i) => {
      const a = P[Math.max(0, j - 1)][i], b = P[Math.min(rows.length - 1, j + 1)][i], c = P[j][Math.max(0, i - 1)], d = P[j][Math.min(stations, i + 1)];
      const n = unit(cross(sub(b, a), sub(d, c)));
      return n[0] < 0 ? n.map(v => -v) : n;
    };
    for (const side of [1, -1]) {
      const flip = ([x, y, z]) => [x * side, y, z];
      for (let j = 0; j + 1 < rows.length; j++) for (let i = 0; i < stations; i++) {
        quad([P[j][i], P[j][i + 1], P[j + 1][i + 1], P[j + 1][i]].map(flip), [normal(j, i), normal(j, i + 1), normal(j + 1, i + 1), normal(j + 1, i)].map(flip), rows[j].color);
      }
    }
    // Transom and deck.
    for (let j = 0; j + 1 < rows.length; j++) { const a = P[j][stations], b = P[j + 1][stations]; quad([[-a[0], a[1], a[2]], a, b, [-b[0], b[1], b[2]]], [0, 0, 1], rows[j].color); }
    for (let i = 0; i < stations; i++) {
      const a = P[0][i], b = P[0][i + 1], ya = deckY + sheer((i / stations) ** 1.25), yb = deckY + sheer(((i + 1) / stations) ** 1.25);
      const x = p => Math.max(0, p[0] - deckInset);
      quad([[-x(a), ya, a[2]], [x(a), ya, a[2]], [x(b), yb, b[2]], [-x(b), yb, b[2]]], [0, 1, 0], deck);
      for (const s of [1, -1]) quad([[s * x(a), ya, a[2]], [s * x(b), yb, b[2]], [s * x(b), b[1], b[2]], [s * x(a), a[1], a[2]]], [-s, 0, 0], rows[0].color);
    }
  }
  return { box, bar, post, ellipsoid, windows, hull, quad };
}

const GLASS = hex("#17242b"), WHITE = hex("#eeeee6"), GREY = hex("#8b9692"), DARK = hex("#23292b"), ORANGE = hex("#e8641b");

export function buildCargoShip() {
  const mb = new MeshBuilder(), k = kit(mb);
  const RED = hex("#a5301c"), BOOT = hex("#1b1c1e"), BOTTOM = hex("#5a201a"), DECK = hex("#56655c"), HATCH = hex("#3f7466"), COAMING = hex("#2c5247"), CRANE = hex("#dfae45");
  const D = 8;
  k.hull({
    beam: 24, deckY: D, deck: DECK, sheer: u => 3 * (1 - smooth(0.1, 0.16, u)),
    rows: [
      { y: D + 1.1, z0: -76, z1: 75, entry: 0.2, full: 0.62, stern: 0.94, sheer: true, color: RED },
      { y: 4.2, z0: -74, z1: 75, entry: 0.23, full: 0.7, stern: 0.94, color: RED },
      { y: 1.3, z0: -71.5, z1: 74.4, entry: 0.27, full: 0.8, stern: 0.88, color: RED },
      { y: 1.3, z0: -71.5, z1: 74.4, entry: 0.27, full: 0.8, stern: 0.88, color: BOOT },
      { y: -0.9, z0: -67.5, z1: 73, entry: 0.29, full: 0.88, stern: 0.76, color: BOTTOM },
      { y: -5, z0: -57, z1: 69, entry: 0.32, b: 0.98, full: 1, stern: 0.35, color: BOTTOM },
      { y: -8.5, z0: -46, z1: 62, entry: 0.34, b: 0.72, full: 1.1, stern: 0.08, color: BOTTOM }
    ]
  });
  // Forecastle: windlass, bitts, foremast.
  k.box([-3.6, D + 3, -61], [3.6, D + 4.4, -57], GREY);
  for (const x of [-5, 5]) k.post(x, -56, D + 3, D + 4.2, 0.45, DARK);
  k.post(0, -64, D + 3, D + 17, 0.42, WHITE, 0.22); k.bar([-1.8, D + 13.2, -64], [1.8, D + 13.2, -64], 0.22, 0.22, WHITE);
  k.box([-0.5, D + 14.6, -64.7], [0.5, D + 15.4, -64], DARK);
  // Breakwater and four holds.
  k.bar([-8, D + 1, -49.5], [0, D + 1, -51.5], 0.3, 2, RED); k.bar([0, D + 1, -51.5], [8, D + 1, -49.5], 0.3, 2, RED);
  for (const z of [-46, -26, -3, 17]) {
    const L = 17;
    k.box([-8.6, D, z], [8.6, D + 1.7, z + L], COAMING);
    k.box([-8.9, D + 1.7, z - 0.3], [8.9, D + 2.6, z + L + 0.3], HATCH);
    for (let q = 0; q <= 4; q++) k.box([-8.9, D + 2.6, z + q * L / 4 - 0.18], [8.9, D + 2.78, z + q * L / 4 + 0.18], COAMING);
  }
  // Two cranes to port, jibs stowed fore and aft.
  for (const z of [-27.5, -6]) {
    const x = -10.2;
    k.post(x, z, D, D + 13, 1.35, CRANE); k.box([x - 1.7, D + 13, z - 1.7], [x + 1.7, D + 17.4, z + 1.7], CRANE, GREY);
    k.windows([x - 1.7, 0, z - 1.7], [x + 1.7, 0, z - 1.7].map((v, i) => i === 0 ? x + 1.7 : v), D + 14.6, D + 16.4, 1, GLASS, 0.7);
    k.bar([x, D + 15.2, z + 1.5], [x, D + 5.4, z + 25], 0.9, 1.1, CRANE); k.bar([x, D + 17.2, z + 0.6], [x, D + 6.4, z + 24.5], 0.12, 0.12, DARK);
  }
  // Accommodation: five decks with a balcony line at each.
  const z0 = 40, z1 = 57;
  for (let d = 0; d < 5; d++) {
    const y = D + d * 2.9, w = d < 2 ? 10.6 : 9.4, back = z1 - d * 0.9;
    k.box([-w, y, z0], [w, y + 2.75, back], WHITE); k.box([-w - 0.35, y + 2.75, z0 - 0.35], [w + 0.35, y + 2.9, back + 0.35], GREY);
    if (d) { k.windows([w, 0, z0], [-w, 0, z0], y + 1.05, y + 1.95, 9, GLASS, 0.42); k.windows([w, 0, back], [w, 0, z0], y + 1.05, y + 1.95, 7, GLASS, 0.38); k.windows([-w, 0, z0], [-w, 0, back], y + 1.05, y + 1.95, 7, GLASS, 0.38); }
  }
  // Wheelhouse with full-width wings.
  const y = D + 14.5;
  k.box([-12.6, y - 0.3, z0 - 1.2], [12.6, y, z0 + 5], GREY); k.box([-12.6, y, z0 - 1.2], [12.6, y + 1.1, z0 - 1], WHITE);
  for (const x of [-12.6, 12.4]) k.box([x, y, z0 - 1.2], [x + 0.2, y + 1.1, z0 + 5], WHITE);
  k.box([-9.6, y, z0 - 0.4], [9.6, y + 3.1, z0 + 9], WHITE); k.box([-10, y + 3.1, z0 - 1.1], [10, y + 3.4, z0 + 9.4], GREY);
  k.windows([9.6, 0, z0 - 0.4], [-9.6, 0, z0 - 0.4], y + 1.15, y + 2.6, 11, GLASS, 0.88);
  k.windows([9.6, 0, z0 + 9], [9.6, 0, z0 - 0.4], y + 1.15, y + 2.6, 5, GLASS, 0.85); k.windows([-9.6, 0, z0 - 0.4], [-9.6, 0, z0 + 9], y + 1.15, y + 2.6, 5, GLASS, 0.85);
  // Radar mast, scanners, satellite domes.
  const m = y + 3.4;
  for (const x of [-0.9, 0.9]) k.bar([x * 1.5, m, z0 + 4.5], [x * 0.6, m + 9.5, z0 + 4.5], 0.28, 0.28, WHITE);
  for (const h of [3, 6, 8.4]) k.bar([-1.5, m + h, z0 + 4.2], [1.5, m + h, z0 + 4.2], 0.2, 0.2, WHITE);
  k.bar([-2.1, m + 6.6, z0 + 3.4], [2.1, m + 6.6, z0 + 3.4], 0.4, 0.36, WHITE); k.bar([-1.4, m + 9, z0 + 3.4], [1.1, m + 9, z0 + 4.8], 0.35, 0.3, WHITE);
  k.ellipsoid([5.4, m + 1.5, z0 + 5], [1.25, 1.35, 1.25], WHITE); k.ellipsoid([-5.4, m + 1.1, z0 + 5], [0.9, 1, 0.9], WHITE);
  // Funnel with the company band, lifeboats in their davits, stern gear.
  k.box([-3, D + 8.7, 58.6], [3, D + 21.5, 65.4], CRANE); k.box([-3.06, D + 16, 58.54], [3.06, D + 19, 65.46], hex("#17513f")); k.box([-3.1, D + 21.5, 58.5], [3.1, D + 22.3, 65.5], DARK);
  for (const x of [-1.2, 1.2]) k.post(x, 62.5, D + 22.3, D + 24, 0.55, DARK);
  k.box([-7, D, 57], [7, D + 8.7, 66], WHITE, GREY);
  for (const s of [-1, 1]) { k.ellipsoid([s * 11.3, D + 7.6, 50], [1.35, 1.25, 4.2], ORANGE, 12); for (const z of [47, 53]) k.bar([s * 10.2, D + 6, z], [s * 11.6, D + 10.2, z], 0.3, 0.3, GREY); }
  k.box([-3, D, 69], [3, D + 1.3, 71.5], GREY);
  return mb;
}

export function buildIcebreaker() {
  const mb = new MeshBuilder(), k = kit(mb);
  const HULL = hex("#16222c"), BOTTOM = hex("#3b1c1a"), HOUSE = hex("#dd9730"), DECK = hex("#5b5f58");
  const D = 7.5;
  k.hull({
    beam: 26, deckY: D, deck: DECK, sheer: u => 3.4 * (1 - smooth(0.02, 0.46, u)), stations: 36,
    rows: [
      { y: D + 1.1, z0: -55.5, z1: 55, entry: 0.34, full: 0.62, stern: 0.93, sheer: true, color: HULL },
      { y: 4, z0: -53, z1: 55, entry: 0.36, full: 0.7, stern: 0.93, color: HULL },
      { y: 0.6, z0: -47, z1: 54, entry: 0.4, full: 0.8, stern: 0.85, color: HULL },
      { y: 0.6, z0: -47, z1: 54, entry: 0.4, full: 0.8, stern: 0.85, color: BOTTOM },
      { y: -3.5, z0: -34, z1: 50, entry: 0.42, b: 0.94, full: 0.95, stern: 0.4, color: BOTTOM },
      { y: -8, z0: -20, z1: 42, entry: 0.4, b: 0.66, full: 1.1, stern: 0.1, color: BOTTOM }
    ]
  });
  k.box([-3, D + 2.6, -42], [3, D + 4.2, -38.5], GREY);
  // House forward, stepped back deck by deck.
  for (let d = 0; d < 5; d++) {
    const y = D + (d ? 1.2 + d * 2.9 : 0), w = 10.8 - d * 0.5, a = -25 + d * 1.1, b = 13 - d * 4.4;
    k.box([-w, y, a], [w, y + (d ? 2.75 : 4), b], HOUSE); k.box([-w - 0.35, y + (d ? 2.75 : 3.95), a - 0.35], [w + 0.35, y + (d ? 2.9 : 4.1), b + 0.35], GREY);
    if (d) { k.windows([w, 0, a], [-w, 0, a], y + 1, y + 1.9, 8, GLASS, 0.45); k.windows([w, 0, b], [w, 0, a], y + 1, y + 1.9, 9 - d, GLASS, 0.4); k.windows([-w, 0, a], [-w, 0, b], y + 1, y + 1.9, 9 - d, GLASS, 0.4); }
  }
  const y = D + 15.7;
  k.box([-13.4, y, -21.5], [13.4, y + 3.1, -13], WHITE); k.box([-13.8, y + 3.1, -22.2], [13.8, y + 3.4, -12.6], GREY);
  k.windows([13.4, 0, -21.5], [-13.4, 0, -21.5], y + 1.1, y + 2.6, 14, GLASS, 0.88); k.windows([-13.4, 0, -13], [13.4, 0, -13], y + 1.1, y + 2.6, 12, GLASS, 0.8);
  for (const s of [-1, 1]) k.windows([s * 13.4, 0, s > 0 ? -13 : -21.5], [s * 13.4, 0, s > 0 ? -21.5 : -13], y + 1.1, y + 2.6, 4, GLASS, 0.85);
  k.post(0, -16.5, y + 3.4, y + 15, 0.7, HOUSE, 0.3); k.bar([-2.6, y + 8.6, -17.3], [2.6, y + 8.6, -17.3], 0.45, 0.4, WHITE); k.bar([-1.4, y + 12, -17.3], [1.4, y + 12, -16.3], 0.35, 0.3, WHITE);
  k.ellipsoid([6, y + 4.9, -16], [1.5, 1.6, 1.5], WHITE); k.ellipsoid([-6, y + 4.6, -16], [1.1, 1.2, 1.1], WHITE);
  for (const x of [-6.2, 6.2]) { k.box([x - 2, D + 4, 5], [x + 2, D + 17, 11], HOUSE); k.box([x - 2.05, D + 13, 4.95], [x + 2.05, D + 15, 11.05], WHITE); k.box([x - 2.1, D + 17, 4.9], [x + 2.1, D + 18, 11.1], DARK); }
  for (const s of [-1, 1]) k.ellipsoid([s * 12, D + 8.4, -4], [1.3, 1.2, 3.8], ORANGE, 12);
  // Helicopter deck aft with its circle, towing notch and winch.
  k.box([-11, D + 4.6, 24], [11, D + 5.2, 46], hex("#46524c"));
  for (const [x, z] of [[-10, 25], [10, 25], [-10, 45], [10, 45]]) k.post(x, z, D, D + 4.6, 0.35, GREY);
  for (let i = 0; i < 32; i++) {
    const a = i / 32 * 2 * Math.PI, b = (i + 1) / 32 * 2 * Math.PI, p = (r, t) => [Math.cos(t) * r, D + 5.24, 35 + Math.sin(t) * r];
    k.quad([p(8, a), p(8, b), p(7.2, b), p(7.2, a)], [0, 1, 0], WHITE);
  }
  for (const x of [-2, 1.4]) k.box([x, D + 5.2, 31.6], [x + 0.6, D + 5.25, 38.4], WHITE); k.box([-2, D + 5.2, 34.7], [2, D + 5.25, 35.3], WHITE);
  k.box([-3, D, 48], [3, D + 2.4, 51], GREY);
  return mb;
}
