// Surfaces photographed only from the side.
//
// Three clearly different angles are enough for the coverage map, but not if all of them graze the surface: the splat
// then looks right from those angles and comes apart from the front, blurry and see-through, more so when the surface
// is glossy (a polished kitchen island did exactly that, in a scan graded 98). Upright surfaces only: floors and
// ceilings are always seen at a slant and have their own laps.

import { VoxelMap } from './coverage.js';

export const FACING = 50; // degrees off straight on: one photo at least this square to a surface is enough
const FACING_COS = Math.cos((FACING * Math.PI) / 180);
const TOP = 2.5; // m above the floor: higher up, nobody can face it
const REACH = 2; // voxels around one that say how its surface runs

/**
 * The way an upright surface faces (level unit vector, either way), or null where there isn't one. From the floor plan of
 * the upright surfaces around it, not align.js's normal: phone depth on a glossy or plain panel is rough enough to
 * spread it over two layers of voxels, which that one rejects as not flat.
 */
export function wallNormal(vm, v) {
  const solid = (x, y, z) => {
    const u = vm.vox.get(vm.key(x, y, z));
    return u && VoxelMap.isSolid(u) ? u : null;
  };
  // More of it well above or below: not a floor or a tabletop, even one that lies on the line between two layers.
  const upright = (u) => [-1, 1].some((d) => {
    const o = solid(u.ix, u.iy + d, u.iz);
    return o && Math.abs(o.sy / o.n - u.sy / u.n) > 0.5 * vm.size;
  });
  if (!upright(v)) return null;
  let w = 0, mx = 0, mz = 0, xx = 0, zz = 0, xz = 0, count = 0;
  for (let a = -REACH; a <= REACH; a++) for (let c = -REACH; c <= REACH; c++) for (let b = -1; b <= 1; b++) {
    const u = solid(v.ix + a, v.iy + b, v.iz + c);
    if (!u || !upright(u)) continue;
    const x = u.sx / u.n - v.sx / v.n, z = u.sz / u.n - v.sz / v.n;
    w += u.n; mx += u.n * x; mz += u.n * z;
    xx += u.n * x * x; zz += u.n * z * z; xz += u.n * x * z;
    count++;
  }
  if (count < 6) return null;
  xx = xx / w - (mx / w) ** 2; zz = zz / w - (mz / w) ** 2; xz = xz / w - (mx / w) * (mz / w);
  const mid = (xx + zz) / 2, r = Math.hypot((xx - zz) / 2, xz);
  if (mid - r > 0.2 * (mid + r)) return null; // a corner, a post or clutter, not a face
  const along = Math.atan2(2 * xz, xx - zz) / 2;
  return [-Math.sin(along), 0, Math.cos(along)];
}

/** The way an upright surface faces (unit vector towards where it was seen from), if no photo was taken facing it; else null. */
export function sideOnly(vm, v) {
  if (!v.dirs.length) return null; // no photo at all: the coverage map already says so
  if (vm.bounds && vm.bounds.poly && v.sy / v.n > vm.bounds.floorY + TOP) return null;
  // Worked out again when there's a new angle, or the depth that says how the surface lies has grown a good deal.
  if (v._sd === v.dirs.length && v.n < v._sn * 1.5) return v._sf;
  v._sd = v.dirs.length;
  v._sn = v.n;
  v._sf = null;
  const n = wallNormal(vm, v);
  if (!n) return null;
  if (v.dirs.some((d) => Math.abs(d[0] * n[0] + d[2] * n[2]) >= FACING_COS)) return null;
  const s = n[0] * v.vx + n[2] * v.vz < 0 ? -1 : 1;
  return (v._sf = [n[0] * s, 0, n[2] * s]);
}

/**
 * Patches of upright surface in the scan area with photos, but none facing them, on a coarse grid: like
 * VoxelMap.weakClusters, with `face` (the way the patch faces) and a key of their own.
 */
export function sideClusters(vm, cell = 0.8, minCount = 4) {
  const cells = new Map();
  for (const v of vm.vox.values()) {
    if (!VoxelMap.isSolid(v) || !vm.inBounds(v)) continue;
    const f = sideOnly(vm, v);
    if (!f) continue;
    const p = VoxelMap.centroid(v);
    // The two sides of a thin wall, or two walls meeting in a corner, are patches of their own.
    const way = Math.round(Math.atan2(f[2], f[0]) / (Math.PI / 2)) & 3;
    const at = p.map((x) => Math.floor(x / cell)), key = `side:${way}:${at}`;
    let c = cells.get(key);
    if (!c) cells.set(key, (c = { key, at, n: 0, sum: [0, 0, 0], face: [0, 0, 0] }));
    c.n++;
    for (let k = 0; k < 3; k++) {
      c.sum[k] += p[k];
      c.face[k] += f[k];
    }
  }
  // A panel can lie across several cells with a little in each: the fullest one takes in its neighbours facing the same way.
  const list = [...cells.values()].sort((a, b) => b.n - a.n || (a.key < b.key ? -1 : 1)), out = [];
  for (const c of list) {
    if (c.taken) continue;
    const len = Math.hypot(c.face[0], c.face[2]) || 1;
    let count = 0;
    const sum = [0, 0, 0], face = [0, 0];
    for (const o of list) {
      if (o.taken || o.at.some((x, k) => Math.abs(x - c.at[k]) > 1)) continue;
      if ((o.face[0] * c.face[0] + o.face[2] * c.face[2]) / (len * (Math.hypot(o.face[0], o.face[2]) || 1)) < 0.7) continue;
      o.taken = true;
      count += o.n;
      for (let k = 0; k < 3; k++) sum[k] += o.sum[k];
      face[0] += o.face[0];
      face[1] += o.face[2];
    }
    if (count < minCount) continue;
    const l = Math.hypot(face[0], face[1]) || 1;
    out.push({ key: c.key, count, deficit: count, dirs: [], center: sum.map((x) => x / count), face: [face[0] / l, 0, face[1] / l] });
  }
  return out;
}

/** Those patches in all: about how much surface (m²), and how much of the upright surface with photos that is (0-1). */
export function sideArea(vm) {
  let upright = 0;
  for (const v of vm.vox.values()) {
    if (!VoxelMap.isSolid(v) || !vm.inBounds(v) || !v.dirs.length) continue;
    if (wallNormal(vm, v)) upright++;
  }
  const patches = sideClusters(vm), count = patches.reduce((s, c) => s + c.count, 0);
  return { patches, area: count * vm.size * vm.size, share: upright ? count / upright : 0 };
}
