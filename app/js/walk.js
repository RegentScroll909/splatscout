// Walk mode for finished splats: the walk map SplatStation builds from a splat (station/lib/walkmap.mjs)
// and a walker that keeps a body-sized circle out of walls and furniture, sliding along them.
// Plain ES module with no DOM use, so the viewer and tools/check.mjs share it. The club site's page for shared
// splats (app/view.html) walks with the same code: app/js/walk.js is a copy of station/web/walk.js, kept
// identical by tools/check.mjs, so change both or neither.

export const NOTHING = 0; // no floor seen here (usually beyond a wall)
export const FLOOR = 1; // walkable floor
export const BLOCK = 2; // wall or furniture between knee and head height

export function encodeCells(cells) {
  let s = '';
  for (let i = 0; i < cells.length; i += 0x8000) s += String.fromCharCode.apply(null, cells.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Turn the JSON from /api/walkmap into a map with a distance field for the walker. */
export function decodeMap(json) {
  const raw = atob(json.cells);
  const cells = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) cells[i] = raw.charCodeAt(i);
  if (cells.length !== json.W * json.H) throw new Error('Walk map is damaged');
  return { ...json, cells, dist: distanceField(cells, json.W, json.H, json.cell) };
}

const FAR = 1e12; // "no blocked cell yet": far beyond any squared distance on a map, still exact in a double

// Felzenszwalb & Huttenlocher's 1-D squared distance transform, in place over f[start + q*stride].
function edt1d(f, start, stride, n, d, v, z) {
  const at = (q) => f[start + q * stride];
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = (at(q) + q * q - (at(v[k]) + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (at(q) + q * q - (at(v[k]) + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    d[q] = (q - v[k]) * (q - v[k]) + at(v[k]);
  }
  for (let q = 0; q < n; q++) f[start + q * stride] = d[q];
}

/**
 * Distance (metres) from each cell centre to the nearest cell centre you can't stand on. The map
 * edge counts as blocked.
 */
export function distanceField(cells, W, H, cell) {
  const w = W + 2, h = H + 2; // one blocked cell of padding all round
  const f = new Float64Array(w * h).fill(0);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) f[(j + 1) * w + i + 1] = cells[j * W + i] === FLOOR ? FAR : 0;
  const n = Math.max(w, h);
  const d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let j = 0; j < h; j++) edt1d(f, j * w, 1, w, d, v, z);
  for (let i = 0; i < w; i++) edt1d(f, i, w, h, d, v, z);
  const out = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) out[j * W + i] = Math.sqrt(f[(j + 1) * w + i + 1]) * cell;
  return out;
}

export const WALK = { radius: 0.25, step: 0.04 };

export class Walker {
  /** @param {object} map decoded walk map ({x0, z0, cell, W, H, cells, dist, ...}) */
  constructor(map, { radius = WALK.radius } = {}) {
    this.map = map;
    this.radius = radius;
    this.x = 0;
    this.z = 0;
  }

  /** Free space around a point: distance to the nearest wall/edge, minus half a cell. */
  clearance(x, z) {
    const m = this.map;
    const u = (x - m.x0) / m.cell - 0.5, v = (z - m.z0) / m.cell - 0.5;
    const i = Math.floor(u), j = Math.floor(v);
    if (i < 0 || j < 0 || i >= m.W - 1 || j >= m.H - 1) return -1;
    const fu = u - i, fv = v - j, D = m.dist, W = m.W;
    const a = D[j * W + i], b = D[j * W + i + 1], c = D[(j + 1) * W + i], d = D[(j + 1) * W + i + 1];
    return (a * (1 - fu) + b * fu) * (1 - fv) + (c * (1 - fu) + d * fu) * fv - m.cell / 2;
  }

  canStand(x, z) {
    return this.clearance(x, z) >= this.radius;
  }

  cellAt(x, z) {
    const m = this.map;
    const i = Math.floor((x - m.x0) / m.cell), j = Math.floor((z - m.z0) / m.cell);
    return i < 0 || j < 0 || i >= m.W || j >= m.H ? NOTHING : m.cells[j * m.W + i];
  }

  /** Nearest point you can stand on (searching outwards), or null if there is none within `maxDist`. */
  nearestFree(x, z, maxDist = Infinity) {
    const m = this.map;
    const need = this.radius + m.cell / 2 + 0.02;
    let best = null, bestD = maxDist * maxDist;
    for (let j = 0; j < m.H; j++) {
      const cz = m.z0 + (j + 0.5) * m.cell;
      const dz = cz - z;
      if (dz * dz >= bestD) continue;
      for (let i = 0; i < m.W; i++) {
        if (m.dist[j * m.W + i] < need) continue;
        const cx = m.x0 + (i + 0.5) * m.cell;
        const d2 = (cx - x) * (cx - x) + dz * dz;
        if (d2 < bestD) [best, bestD] = [[cx, cz], d2];
      }
    }
    return best;
  }

  /** Put the walker at (x, z), or at the nearest free spot. Returns false if nowhere is free. */
  place(x, z) {
    const p = this.canStand(x, z) ? [x, z] : this.nearestFree(x, z);
    if (!p) return false;
    [this.x, this.z] = p;
    return true;
  }

  _grad(x, z) {
    const h = this.map.cell / 2;
    return [this.clearance(x + h, z) - this.clearance(x - h, z), this.clearance(x, z + h) - this.clearance(x, z - h)];
  }

  /**
   * Try to move by (dx, dz): walls push you out along the distance field, so you slide along them
   * instead of sticking. Returns the distance actually moved.
   */
  move(dx, dz) {
    const len = Math.hypot(dx, dz);
    if (!len) return 0;
    const n = Math.ceil(len / WALK.step);
    const sx = dx / n, sz = dz / n, step = len / n;
    const x0 = this.x, z0 = this.z;
    for (let s = 0; s < n; s++) {
      let nx = this.x + sx, nz = this.z + sz;
      for (let k = 0; k < 4; k++) {
        const c = this.clearance(nx, nz);
        if (c >= this.radius) break;
        const [gx, gz] = this._grad(nx, nz);
        const g = Math.hypot(gx, gz);
        if (g < 1e-6) break;
        nx += (gx / g) * (this.radius - c);
        nz += (gz / g) * (this.radius - c);
      }
      if (this.clearance(nx, nz) < this.radius - 0.005 || Math.hypot(nx - this.x, nz - this.z) > step * 1.5) break;
      this.x = nx;
      this.z = nz;
    }
    return Math.hypot(this.x - x0, this.z - z0);
  }
}

/** Walk-frame point (x, y, z) → splat (scene) coordinates, undoing the map's rotation and scale. */
export function toScene(map, p) {
  const R = map.rot, k = map.scale;
  const x = p[0] / k, y = p[1] / k, z = p[2] / k;
  return [R[0] * x + R[3] * y + R[6] * z, R[1] * x + R[4] * y + R[7] * z, R[2] * x + R[5] * y + R[8] * z];
}

/** Splat (scene) point → walk frame. */
export function toWalk(map, p) {
  const R = map.rot, k = map.scale;
  return [
    (R[0] * p[0] + R[1] * p[1] + R[2] * p[2]) * k,
    (R[3] * p[0] + R[4] * p[1] + R[5] * p[2]) * k,
    (R[6] * p[0] + R[7] * p[1] + R[8] * p[2]) * k,
  ];
}

/**
 * Where a walker's body can get to (1) or not (0), cell by cell: the floor within its radius of a spot where it can
 * stand. Gaps narrower than the body and specks of floor too small to stand on are left out, so the edge of this
 * area is where walking stops.
 */
export function reachable(map, radius = WALK.radius) {
  const { W, H, cell, cells, dist } = map;
  // Squared distance, in cells, from each cell to the nearest spot the walker's centre can be.
  const f = new Float64Array(W * H);
  for (let c = 0; c < W * H; c++) f[c] = cells[c] === FLOOR && dist[c] - cell / 2 >= radius ? 0 : FAR;
  const n = Math.max(W, H);
  const d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let j = 0; j < H; j++) edt1d(f, j * W, 1, W, d, v, z);
  for (let i = 0; i < W; i++) edt1d(f, i, W, H, d, v, z);
  const r = (radius + cell / 2) / cell, out = new Uint8Array(W * H);
  for (let c = 0; c < W * H; c++) out[c] = cells[c] === FLOOR && f[c] <= r * r + 1e-6 ? 1 : 0;
  return out;
}

// Marching squares: the edge through a square of four cell centres (bits 1, 2, 4, 8 = its corners (i, j), (i+1, j),
// (i+1, j+1), (i, j+1) inside), as pairs of the square's sides it crosses (0 j side, 1 i+1 side, 2 j+1 side, 3 i
// side). Diagonal corners (5, 10) stay apart: no body fits between them.
const SQUARES = [[], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], [[3, 0], [1, 2]], [[0, 2]], [[2, 3]], [[2, 3]], [[0, 2]], [[0, 1], [2, 3]], [[1, 2]], [[1, 3]], [[0, 1]], [[3, 0]], []];

/**
 * The edge of an area of cells (mask: 1 inside) as line segments in the walk frame, [x1, z1, x2, z2, ...]: along
 * the cells' sides, with corners cut at 45°. Outside the map counts as outside the area.
 */
export function areaEdge(map, mask) {
  const { W, H, cell, x0, z0 } = map;
  const at = (i, j) => (i < 0 || j < 0 || i >= W || j >= H ? 0 : mask[j * W + i]);
  const out = [], h = cell / 2;
  for (let j = -1; j < H; j++) {
    for (let i = -1; i < W; i++) {
      const s = SQUARES[at(i, j) | (at(i + 1, j) << 1) | (at(i + 1, j + 1) << 2) | (at(i, j + 1) << 3)];
      if (!s.length) continue;
      const X = x0 + (i + 0.5) * cell, Z = z0 + (j + 0.5) * cell;
      const P = [X + h, Z, X + cell, Z + h, X + h, Z + cell, X, Z + h];
      for (const [a, b] of s) out.push(P[2 * a], P[2 * a + 1], P[2 * b], P[2 * b + 1]);
    }
  }
  return new Float32Array(out);
}

function insideLoop(p, x, z) {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, zi] = p[i], [xj, zj] = p[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * The edge of the area inside any of some outlines (closed loops of [x, z]) as line segments [x1, z1, x2, z2, ...]:
 * their sides, less the parts inside another of them. Merged captures have an outline per phone, and they overlap.
 */
export function loopsEdge(loops) {
  const out = [];
  loops.forEach((p, n) => {
    const others = loops.filter((_, m) => m !== n);
    p.forEach(([bx, bz], i) => {
      const [ax, az] = p[(i || p.length) - 1]; // closed: the last corner back to the first too
      const rx = bx - ax, rz = bz - az, cut = [0, 1];
      for (const q of others) {
        q.forEach(([dx, dz], j) => {
          const [cx, cz] = q[(j || q.length) - 1], sx = dx - cx, sz = dz - cz, den = rx * sz - rz * sx;
          if (Math.abs(den) < 1e-12) return;
          const t = ((cx - ax) * sz - (cz - az) * sx) / den, u = ((cx - ax) * rz - (cz - az) * rx) / den;
          if (t > 0 && t < 1 && u >= 0 && u <= 1) cut.push(t);
        });
      }
      cut.sort((s, t) => s - t);
      for (let k = 1; k < cut.length; k++) {
        const t0 = cut[k - 1], t1 = cut[k], tm = (t0 + t1) / 2;
        if (t1 - t0 < 1e-9 || others.some((q) => insideLoop(q, ax + rx * tm, az + rz * tm))) continue;
        out.push(ax + rx * t0, az + rz * t0, ax + rx * t1, az + rz * t1);
      }
    });
  });
  return out;
}

/**
 * See-through walls for the viewers' Barriers switch, `height` metres up from the floor: on the scan area's outline
 * (map.outline, the crop outline the floor stops at), to show where the scanned part ends. A map without one (a splat
 * made without AR positions, or shared before maps kept their outline) gets them along the edge of the floor the
 * body can reach instead. Triangles in splat coordinates (`position`, x y z each), with `rise` 0 along the floor and
 * 1 along the top, so the page can fade them upwards; `along`: 'outline' or 'floor'.
 */
export function barrierWalls(map, { height = 1, radius = WALK.radius } = {}) {
  const loops = (map.outline || []).filter((p) => p.length >= 3);
  const seg = loops.length ? loopsEdge(loops) : areaEdge(map, reachable(map, radius));
  const n = seg.length / 4, position = new Float32Array(n * 18), rise = new Float32Array(n * 6);
  const y0 = map.floorY, y1 = map.floorY + height;
  let o = 0, k = 0;
  const put = (x, y, z, t) => {
    position.set(toScene(map, [x, y, z]), o);
    o += 3;
    rise[k++] = t;
  };
  for (let s = 0; s < seg.length; s += 4) {
    const ax = seg[s], az = seg[s + 1], bx = seg[s + 2], bz = seg[s + 3];
    put(ax, y0, az, 0);
    put(bx, y0, bz, 0);
    put(bx, y1, bz, 1);
    put(ax, y0, az, 0);
    put(bx, y1, bz, 1);
    put(ax, y1, az, 1);
  }
  return { position, rise, along: loops.length ? 'outline' : 'floor' };
}
