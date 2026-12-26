// Re-alignment: put a new or drifted AR coordinate frame back onto the scan.
//
// Every AR session has its own origin and heading, and ARCore can shift its frame after losing
// tracking. All of them share gravity, so two frames differ only by a turn about the vertical axis
// and a shift: 4 numbers. They are found by matching what the depth sensor sees now against the
// surfaces already in the coverage map:
//  1. Floor-plan search: a horizontal slice of the live depth points is turned and slid over a
//     blurred floor plan of the mapped surfaces (every heading and place, or near a guess).
//  2. ICP: the best candidates are refined in 3D (point-to-plane, heading + shift only).
//  3. Visibility check: from the aligned pose, the live depth must not see through mapped surfaces.
//  4. Photos: where depth can't decide (along a plain hallway, or between look-alike places), the
//     earlier photos are compared with the live camera image (photomatch.js).

import { DEG, clamp, mat4Mul, posePosition, v3 } from './math.js';
import { VoxelMap } from './coverage.js';
import { photoAgreement, filterSteps, FINE, COARSE } from './photomatch.js';

// ------------------------------------------------------------------ heading + shift transforms
// xf = {yaw (rad), t: [x, y, z]}: p' = Ry(yaw) p + t, where Ry turns +z towards +x.

export const XF_ID = Object.freeze({ yaw: 0, t: Object.freeze([0, 0, 0]) });

export const xf = (yaw = 0, t = [0, 0, 0]) => ({ yaw, t: [t[0], t[1], t[2]] });

export function xfApply(a, p) {
  const c = Math.cos(a.yaw), s = Math.sin(a.yaw);
  return [c * p[0] + s * p[2] + a.t[0], p[1] + a.t[1], -s * p[0] + c * p[2] + a.t[2]];
}

export function xfApplyDir(a, d) {
  const c = Math.cos(a.yaw), s = Math.sin(a.yaw);
  return [c * d[0] + s * d[2], d[1], -s * d[0] + c * d[2]];
}

/** a after b: p → a(b(p)). */
export function xfCompose(a, b) {
  const r = xfApplyDir(a, b.t);
  return { yaw: wrap(a.yaw + b.yaw), t: [r[0] + a.t[0], r[1] + a.t[1], r[2] + a.t[2]] };
}

export function xfInverse(a) {
  const r = xfApplyDir({ yaw: -a.yaw }, a.t);
  return { yaw: wrap(-a.yaw), t: [-r[0], -r[1], -r[2]] };
}

export function xfIsIdentity(a) {
  return !a || (a.yaw === 0 && a.t[0] === 0 && a.t[1] === 0 && a.t[2] === 0);
}

/** Column-major 4x4. */
export function xfMatrix(a) {
  const c = Math.cos(a.yaw), s = Math.sin(a.yaw);
  const m = new Float32Array(16);
  m[0] = c; m[2] = -s; m[5] = 1; m[8] = s; m[10] = c;
  m[12] = a.t[0]; m[13] = a.t[1]; m[14] = a.t[2]; m[15] = 1;
  return m;
}

export function xfPose(a, pose, out) {
  return mat4Mul(xfMatrix(a), pose, out);
}

export function xfPoints(a, pts) {
  const c = Math.cos(a.yaw), s = Math.sin(a.yaw);
  const out = new Float32Array(pts.length);
  for (let i = 0; i < pts.length; i += 3) {
    const x = pts[i], z = pts[i + 2];
    out[i] = c * x + s * z + a.t[0];
    out[i + 1] = pts[i + 1] + a.t[1];
    out[i + 2] = -s * x + c * z + a.t[2];
  }
  return out;
}

/** How far apart two transforms are: {dist (m), yaw (deg)}, measured at point p (default origin). */
export function xfDelta(a, b, p = [0, 0, 0]) {
  const pa = xfApply(a, p), pb = xfApply(b, p);
  return { dist: Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]), yaw: Math.abs(wrap(a.yaw - b.yaw)) / DEG };
}

/**
 * Heading of a pose: the angle of its horizontal view direction. Looking straight down it's where the phone's top
 * edge points; looking straight up, the top edge points back, so it's the other way.
 */
export function poseHeading(pose) {
  let x = -pose[8], z = -pose[10];
  if (Math.hypot(x, z) < 0.3) [x, z] = pose[9] > 0 ? [pose[4], pose[6]] : [-pose[4], -pose[6]];
  return Math.atan2(x, z);
}

/**
 * The transform that puts pose `from` onto pose `to` (heading and position). The turn is the part about the
 * vertical of the whole turn between the two, so it holds for a phone pointing straight up or down too, where the
 * headings themselves flip over.
 */
export function xfFromPoses(to, from) {
  const turn = (i, j) => to[i] * from[j] + to[4 + i] * from[4 + j] + to[8 + i] * from[8 + j];
  const yaw = Math.atan2(turn(0, 2) - turn(2, 0), turn(0, 0) + turn(2, 2));
  const r = xfApplyDir({ yaw }, [from[12], from[13], from[14]]);
  return { yaw, t: [to[12] - r[0], to[13] - r[1], to[14] - r[2]] };
}

const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

// ------------------------------------------------------------------ small linear algebra

/** Solve A x = b (n x n, row-major Float64Array) by Gaussian elimination. Returns null if singular. */
export function solve(A, b, n) {
  const M = Float64Array.from(A), x = Float64Array.from(b);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r * n + c]) > Math.abs(M[p * n + c])) p = r;
    if (Math.abs(M[p * n + c]) < 1e-12) return null;
    if (p !== c) {
      for (let k = 0; k < n; k++) [M[c * n + k], M[p * n + k]] = [M[p * n + k], M[c * n + k]];
      [x[c], x[p]] = [x[p], x[c]];
    }
    for (let r = c + 1; r < n; r++) {
      const f = M[r * n + c] / M[c * n + c];
      if (!f) continue;
      for (let k = c; k < n; k++) M[r * n + k] -= f * M[c * n + k];
      x[r] -= f * x[c];
    }
  }
  for (let r = n - 1; r >= 0; r--) {
    let s = x[r];
    for (let k = r + 1; k < n; k++) s -= M[r * n + k] * x[k];
    x[r] = s / M[r * n + r];
  }
  return x;
}

/** Eigenvalues (ascending) and unit eigenvectors of a symmetric n x n matrix (Jacobi rotations). */
export function eigSym(A, n) {
  const a = Float64Array.from(A);
  const v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p * n + q] * a[p * n + q];
    if (off < 1e-20) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (Math.abs(apq) < 1e-30) continue;
        const theta = (a[q * n + q] - a[p * n + p]) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = a[k * n + p], akq = a[k * n + q];
          a[k * n + p] = c * akp - s * akq;
          a[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = a[p * n + k], aqk = a[q * n + k];
          a[p * n + k] = c * apk - s * aqk;
          a[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = v[k * n + p], vkq = v[k * n + q];
          v[k * n + p] = c * vkp - s * vkq;
          v[k * n + q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const idx = [...Array(n).keys()].sort((i, j) => a[i * n + i] - a[j * n + j]);
  return { values: idx.map((i) => a[i * n + i]), vectors: idx.map((i) => Array.from({ length: n }, (_, k) => v[k * n + i])) };
}

// ------------------------------------------------------------------ a little at a time
// Finding a place can take a phone a second, and the camera picture stands still while anything runs. So whatever takes
// long is a generator (the functions called ...Steps): it stops every millisecond or so, and whoever runs it can let the
// picture go on in between. The function of the same name without the Steps does all of it at once.

/** Runs one of those to its end. */
export function finish(steps) {
  let r = steps.next();
  while (!r.done) r = steps.next();
  return r.value;
}

// ------------------------------------------------------------------ map lookups

/**
 * Surface normal of a voxel from the solid voxels around it (cached), or null where it isn't flat. v._off is then where
 * that surface is (normal · point): what was seen from close by counts most, so depth from far off, which lands in front
 * of the wall and behind it, hardly moves it.
 */
export function voxelNormal(vm, v) {
  if (v._nn === v.n) return v._nrm;
  const pts = [], w = [];
  let sum = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        const u = vm.vox.get(vm.key(v.ix + dx, v.iy + dy, v.iz + dz));
        if (!u || !VoxelMap.isSolid(u)) continue;
        pts.push([u.sx / u.n, u.sy / u.n, u.sz / u.n]);
        w.push(u.n);
        sum += u.n;
      }
    }
  }
  let nrm = null;
  if (pts.length >= 4) {
    const m = [0, 0, 0];
    pts.forEach((p, i) => { for (let k = 0; k < 3; k++) m[k] += (p[k] * w[i]) / sum; });
    const C = new Float64Array(9);
    pts.forEach((p, n) => {
      const d = [p[0] - m[0], p[1] - m[1], p[2] - m[2]];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i * 3 + j] += d[i] * d[j] * w[n];
    });
    const e = eigSym(C, 3);
    // Flat enough: the thinnest direction is much thinner than the middle one.
    if (e.values[0] < 0.2 * e.values[1]) {
      nrm = e.vectors[0];
      v._off = nrm[0] * m[0] + nrm[1] * m[1] + nrm[2] * m[2];
    }
  }
  v._nn = v.n;
  v._nrm = nrm;
  return nrm;
}

/**
 * Whether a mapped surface was seen from its other side only: walking around a cupboard, its back comes into view a
 * hand or two from its front, and would pull everything towards it. (gx, gy, gz): from the live point to the phone.
 */
function otherSide(v, nrm, gx, gy, gz) {
  const inv = 1 / v.n, x = v.vx * inv, y = v.vy * inv, z = v.vz * inv;
  if (!nrm) return x * gx + y * gy + z * gz < -0.5;
  const a = nrm[0] * x + nrm[1] * y + nrm[2] * z, b = nrm[0] * gx + nrm[1] * gy + nrm[2] * gz;
  return a * b < 0 && Math.abs(a) > 0.2 && Math.abs(b) > 0.2;
}

/** How far p is from the stretch lo to lo + s, squared. */
const gapTo = (p, lo, s) => (p < lo ? (lo - p) ** 2 : p > lo + s ? (p - lo - s) ** 2 : 0);

/** Nearest surface voxel to p within maxDist: {v, p (centroid), d2} or null. */
function nearest(vm, x, y, z, maxDist, accept) {
  const s = vm.size;
  const ix = Math.floor(x / s), iy = Math.floor(y / s), iz = Math.floor(z / s);
  const R = s >= 0.15 ? 1 : Math.min(2, Math.ceil(maxDist / s));
  let best = null, bd = maxDist * maxDist;
  for (let dx = -R; dx <= R; dx++) {
    // (Cells too far off to hold anything nearer are most of them, and looking one up is what takes long.)
    const ax = gapTo(x, (ix + dx) * s, s);
    if (ax >= bd) continue;
    for (let dy = -R; dy <= R; dy++) {
      const ay = ax + gapTo(y, (iy + dy) * s, s);
      if (ay >= bd) continue;
      for (let dz = -R; dz <= R; dz++) {
        if (ay + gapTo(z, (iz + dz) * s, s) >= bd) continue;
        const v = vm.vox.get(vm.key(ix + dx, iy + dy, iz + dz));
        if (!v || !VoxelMap.isSolid(v) || (accept && !accept(v))) continue;
        const inv = 1 / v.n;
        const ex = v.sx * inv - x, ey = v.sy * inv - y, ez = v.sz * inv - z;
        const d2 = ex * ex + ey * ey + ez * ez;
        if (d2 < bd) {
          bd = d2;
          best = v;
        }
      }
    }
  }
  return best ? { v: best, d2: bd } : null;
}

// ------------------------------------------------------------------ ICP (heading + shift)

/**
 * Refine `x0` (live frame → scan frame) so the live points `pts` (flat xyz, live frame) lie on the
 * map's surfaces.
 * @param {VoxelMap} vm
 * @param {Float32Array} pts
 * @param {{yaw, t}} x0
 * @param {object} [o]
 * @param {number} [o.iters]
 * @param {number} [o.maxDist] correspondence distance at the start (m), shrinking to o.minDist
 * @param {number} [o.minDist]
 * @param {(v) => boolean} [o.accept] which map voxels may be matched
 * @param {number|null} [o.yPrior] keep the vertical shift near this value (floor heights agree)
 * @param {number|null} [o.ySoft] a guess for the vertical shift, used only to keep the fit steady
 * @param {{yaw, t}|null} [o.prior] keep what the surfaces don't pin down (the position along a plain
 *   hallway) near this guess; directions the surfaces do pin down are hardly affected
 * @returns {{xf, n, matched, inliers, overlap, rms, cond, weak, weakDir}}
 */
export const icp = (vm, pts, x0, o) => finish(icpSteps(vm, pts, x0, o));

export function* icpSteps(vm, pts, x0, o = {}) {
  const iters = o.iters || 10, maxDist = o.maxDist || 0.35, minDist = o.minDist || 0.08;
  const n = pts.length / 3, weight = o.weight || null, dirs = o.dirs || null;
  let cur = xf(x0.yaw, x0.t);
  let H = null, mass = 0, near = 1;
  // Where the live points' centre lands under the prior.
  let pc = null;
  if (o.prior) {
    const m = [0, 0, 0];
    for (let i = 0; i < pts.length; i += 3) for (let k = 0; k < 3; k++) m[k] += pts[i + k] / (n || 1);
    pc = xfApply(o.prior, m);
  }
  for (let it = 0; it < iters; it++) {
    yield;
    const md = iters > 1 ? maxDist + ((minDist - maxDist) * it) / (iters - 1) : minDist;
    const q = xfPoints(cur, pts);
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < q.length; i += 3) {
      cx += q[i];
      cy += q[i + 1];
      cz += q[i + 2];
    }
    cx /= n || 1;
    cy /= n || 1;
    cz /= n || 1;
    const A = new Float64Array(16), g = new Float64Array(4);
    let wsum = 0, ws = 0;
    let wp = 1;
    const add = (J, r, w0) => {
      const w = w0 * wp;
      ws += w * wp;
      for (let i = 0; i < 4; i++) {
        g[i] += w * J[i] * r;
        for (let j = 0; j < 4; j++) A[i * 4 + j] += w * J[i] * J[j];
      }
      wsum += w;
    };
    const co = Math.cos(cur.yaw), si = Math.sin(cur.yaw);
    for (let i = 0; i < q.length; i += 3) {
      const x = q[i], y = q[i + 1], z = q[i + 2];
      const m = nearest(vm, x, y, z, md, o.accept);
      if (!m) continue;
      if (dirs && otherSide(m.v, voxelNormal(vm, m.v), co * dirs[i] + si * dirs[i + 2], dirs[i + 1], co * dirs[i + 2] - si * dirs[i])) continue;
      wp = weight ? weight[i / 3] : 1;
      const v = m.v, inv = 1 / v.n;
      const mx = v.sx * inv, my = v.sy * inv, mz = v.sz * inv;
      const vx = x - cx, vz = z - cz;
      const nrm = voxelNormal(vm, v);
      if (nrm) {
        const r = nrm[0] * x + nrm[1] * y + nrm[2] * z - v._off;
        add([nrm[0] * vz - nrm[2] * vx, nrm[0], nrm[1], nrm[2]], r, huber(r, 0.04));
      } else {
        // Corners and clutter: plain point-to-point, weighted down.
        add([vz, 1, 0, 0], x - mx, 0.3 * huber(x - mx, 0.06));
        add([0, 0, 1, 0], y - my, 0.3 * huber(y - my, 0.06));
        add([-vx, 0, 0, 1], z - mz, 0.3 * huber(z - mz, 0.06));
      }
    }
    wp = 1;
    if (wsum < 20) break;
    if (o.yPrior != null) add([0, 0, 1, 0], cur.t[1] - o.yPrior, wsum * 0.02);
    H = A.map((v) => v / wsum);
    mass = wsum;
    near = ws / wsum;
    if (o.ySoft != null) {
      // A guess for the height (no floor in view): keeps the fit from wandering up or down, but
      // doesn't count as the surfaces pinning it down.
      A[10] += wsum * 0.02;
      g[2] += wsum * 0.02 * (cur.t[1] - o.ySoft);
    }
    if (pc) {
      // A weak pull towards the prior (the step turns about the live centre, so the centre moves by
      // exactly the shift). Added after H, so the conditioning still reports what the data pins down.
      const pw = wsum * 0.004;
      const res = [wrap(cur.yaw - o.prior.yaw), cx - pc[0], cy - pc[1], cz - pc[2]];
      for (let i = 0; i < 4; i++) {
        A[i * 4 + i] += pw;
        g[i] += pw * res[i];
      }
    }
    for (let i = 0; i < 4; i++) A[i * 4 + i] += 1e-4 * wsum;
    const d = solve(A, g.map((v) => -v), 4);
    if (!d) break;
    const step = clamp(d[0], -0.2, 0.2);
    // Turn about the live points' centre, then shift.
    const rc = xfApplyDir({ yaw: step }, [cur.t[0] - cx, 0, cur.t[2] - cz]);
    cur = { yaw: wrap(cur.yaw + step), t: [rc[0] + cx + d[1], cur.t[1] + d[2], rc[2] + cz + d[3]] };
    if (Math.abs(step) < 1e-4 && Math.hypot(d[1], d[2], d[3]) < 5e-4 && it > 2) break;
  }
  yield;
  return { xf: cur, ...fitStats(vm, pts, cur, o.accept, dirs, o.reach), ...conditioning(H), info: H && { H, mass, near, mid: centreOf(pts) } };
}

function huber(r, c) {
  const a = Math.abs(r);
  return a <= c ? 1 : c / a;
}

/**
 * How well the live points sit on the map under `x`. "inFree": live surfaces where the map has
 * seen empty space, which happens when only the room's outline matches. "close": the share within 12 cm of a mapped
 * surface, which tells the right place from one some 40 cm off where the points only lie in the planes of other things.
 * "upright": the share that fits of what the floor and the ceiling don't account for. Those two fit anywhere in the
 * room, and can be most of the view. "stands": the share that fits of what's next to anything but those two, out of
 * what such depth can reach there (`reach`: per point, see reachOf). "level": the share that lies on a mapped floor,
 * table top or ceiling.
 */
export function fitStats(vm, pts, x, accept, dirs = null, reach = null) {
  const q = xfPoints(x, pts), co = Math.cos(x.yaw), si = Math.sin(x.yaw);
  const n = q.length / 3;
  let matched = 0, inliers = 0, se = 0, inFree = 0, close = 0, level = 0, up = 0, most = 0;
  for (let i = 0; i < q.length; i += 3) {
    const m = nearest(vm, q[i], q[i + 1], q[i + 2], 0.3, accept);
    if (!m) {
      if (vm.isFreeAt(q[i], q[i + 1], q[i + 2])) inFree++;
      continue;
    }
    const nrm = voxelNormal(vm, m.v);
    if (dirs && otherSide(m.v, nrm, co * dirs[i] + si * dirs[i + 2], dirs[i + 1], co * dirs[i + 2] - si * dirs[i])) continue;
    matched++;
    if (m.d2 < 0.0144) close++;
    const r = nrm ? Math.abs(nrm[0] * q[i] + nrm[1] * q[i + 1] + nrm[2] * q[i + 2] - m.v._off) : Math.sqrt(m.d2);
    const flat = nrm && Math.abs(nrm[1]) > 0.85;
    if (!flat) most += reach ? reach[i / 3] : 1;
    if (r < 0.07) {
      inliers++;
      if (flat) level++;
      else up++;
    }
    se += Math.min(r, 0.3) ** 2;
  }
  return {
    n, matched, inliers, overlap: n ? matched / n : 0, inlierFrac: matched ? inliers / matched : 0,
    rms: matched ? Math.sqrt(se / matched) : 1, freeFrac: n ? inFree / n : 0, close: n ? close / n : 0,
    upright: n > level ? up / (n - level) : 0, stands: most ? Math.min(1, up / most) : 0, level: n ? level / n : 0,
  };
}

/**
 * Which directions the fit pins down: cond = smallest eigenvalue; weak = 'height' | 'slide' | null
 * (the first one to fix); weakHeight: the height is open (no floor in view); weakDir: a floor
 * direction [x, z] (unit) the surfaces leave open, e.g. along a hallway; flat: (nearly) no walls in view, just a
 * ceiling or a floor, so every direction is open.
 */
function conditioning(H) {
  if (!H) return { cond: 0, weak: 'slide', weakHeight: true, weakDir: null, slideDir: null, flat: true };
  const e = eigSym(H, 4);
  const cond = e.values[0];
  // Sliding on the floor, with the heading free to adjust: the shift block with the heading
  // eliminated. Its weak direction runs along a wall (or a hallway, even when its doors and recesses
  // pin it down a little); weak means much weaker than across it, not just below a fixed number.
  const hy = H[0] || 1e-9;
  const sxx = H[5] - (H[1] * H[1]) / hy, sxz = H[7] - (H[1] * H[3]) / hy, szz = H[15] - (H[3] * H[3]) / hy;
  const mean = (sxx + szz) / 2, dev = Math.sqrt(((sxx - szz) / 2) ** 2 + sxz * sxz);
  const lo = mean - dev, hi = mean + dev;
  const a = Math.atan2(2 * sxz, sxx - szz) / 2 + Math.PI / 2;
  const slideDir = [Math.cos(a), Math.sin(a)];
  const weakDir = lo < 0.03 || lo < 0.1 * hi ? slideDir : null;
  // Height: only floors, ceilings and tabletops pin it down.
  const weakHeight = H[10] < Math.max(0.03, 0.1 * hi);
  const weak = cond < 0.03 || weakDir || weakHeight ? (weakHeight ? 'height' : 'slide') : null;
  return { cond, weak, weakHeight, weakDir, slideDir, flat: hi < 0.05 };
}

// ------------------------------------------------------------------ how rough the depth is
// A phone's depth is a few centimetres off at 2 m and decimetres at 5 m: its error grows with the square of the
// distance. `rough` is that error at 1 m (metres; 0: exact). Shares of a view that fit the map are divided by what
// such depth can reach at the distances in view, so that the right place scores the same with any phone, close to a
// wall or across a hall.

const EXACT = 0.87; // the share within 7 cm of their surface that exact depth reaches at the right place
const GRAIN = 0.04; // m: how far off a point is even with exact depth (the map is that coarse)
const weigh = (e) => 1 / (1 + (e / GRAIN) ** 2); // what a point is worth that's off by about e (m)
// Points that are off together: some 10 where the depth is exact (near 1), 40 where its own error rules: that comes in
// whole patches of a view.
const patch = (near) => 40 - 30 * near;

/**
 * What the depth's own error leaves of a view that is where it belongs. far: how far the points were, squared (m²).
 * fit, close: the shares left within 7 and 12 cm of their surfaces; spill: the share more than 30 cm in front of
 * them, where the map knows empty space.
 */
export function blurOf(rough, far) {
  if (!rough || !far.length) return { fit: 1, close: 1, spill: 0 };
  let fit = 0, close = 0, spill = 0;
  for (const d2 of far) {
    const k = 0.85 / Math.max(1e-6, rough * d2); // tanh(0.85 x) is close to erf(x / √2)
    fit += Math.tanh(0.07 * k);
    close += Math.tanh(0.12 * k);
    spill += (1 - Math.tanh(0.3 * k)) / 2;
  }
  fit = Math.max(0.3, fit / far.length); // less than that says nothing any more
  return { fit, close: Math.max(0.3, close / far.length), spill: spill / far.length };
}

/** How likely each point is within 7 cm of its surface when all is where it belongs. */
const reachOf = (rough, far) => (rough ? Float32Array.from(far, (d2) => Math.max(0.3, Math.tanh((0.07 * 0.85) / Math.max(1e-6, rough * d2)))) : null);

/** How much each point counts in a fit: rough depth from far off counts little next to what's close by. */
export function weightsOf(rough, far) {
  return rough ? Float32Array.from(far, (d2) => weigh(rough * d2)) : null;
}

/** How rough the depth is when this share of a view fits where it belongs. */
export function roughness(share, far) {
  if (share >= EXACT) return 0;
  let lo = 0, hi = 0.05;
  for (let i = 0; i < 12; i++) {
    const m = (lo + hi) / 2;
    if (EXACT * blurOf(m, far).fit > share) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}

/**
 * How clearly a view tells alignment b from a: how far apart they put its surfaces, next to how far off its depth is.
 * Below 3 or so it could be the depth's error alone. info: what a fit found out (icp).
 */
export function sureOf(info, a, b) {
  if (!info) return 0;
  const p = xfApply(a, info.mid), q = xfApply(b, info.mid), d = [wrap(b.yaw - a.yaw), q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  let s = 0;
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) s += d[i] * info.H[i * 4 + j] * d[j];
  return Math.sqrt(Math.max(0, s) * info.mass / patch(info.near)) / GRAIN;
}

/**
 * How exactly a view places the phone (at `pos` in the live frame), as a multiple of the usual 8 cm and 2°: 1 with
 * something close by, 5 and more with everything 6 m off. What it leaves open (along a wall) doesn't count.
 */
export function slackOf(fit, pos) {
  if (!fit.info) return 9;
  const { H, mass, near, mid } = fit.info, k = mass / (patch(near) * GRAIN * GRAIN), c = xfApply(fit.xf, mid), p = xfApply(fit.xf, pos);
  // The errors of the heading and of the place on the floor, from what the surfaces say about them.
  const A = [H[0] * k + 1, H[1] * k, H[3] * k, H[4] * k, H[5] * k + 1, H[7] * k, H[12] * k, H[13] * k, H[15] * k + 1], C = inverse3(A);
  if (!C) return 9;
  // The phone turns about the middle of what it sees, so an error in the heading moves it as well.
  const lx = p[0] - c[0], lz = p[2] - c[2];
  const along = (x, z) => { const y = x * lz - z * lx; return y * y * C[0] + x * x * C[4] + z * z * C[8] + 2 * (y * x * C[1] + y * z * C[2] + x * z * C[5]); };
  const xx = along(1, 0), zz = along(0, 1), xz = (along(Math.SQRT1_2, Math.SQRT1_2) - along(Math.SQRT1_2, -Math.SQRT1_2)) / 2;
  const d = fit.weakDir, v = d ? along(-d[1], d[0]) : (xx + zz) / 2 + Math.hypot((xx - zz) / 2, xz);
  return Math.max(1, (1.5 * Math.sqrt(Math.max(0, v))) / 0.08, (1.5 * Math.sqrt(Math.max(0, C[0]))) / (2 * DEG));
}

function inverse3(m) {
  const [a, b, c, d, e, f, g, h, i] = m, A = e * i - f * h, B = c * h - b * i, D = b * f - c * e, det = a * A + d * B + g * D;
  return Math.abs(det) < 1e-12 ? null : [A, B, D, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d].map((v) => v / det);
}

// How well the photos have to match to show this very place, and to settle by themselves what the depth leaves open.
// On ten real scans a wrong place reached 0.95 in about 1 of 100 tries before the depth was asked; simulated, none did.
export const SHOWN = 0.9, SURELY = 0.95;

/**
 * Does the depth fit the map there? Where the photos show this very place (photo: how well they match), it only has to
 * agree roughly. It still mustn't see through walls: that's what tells the places apart that only look alike.
 */
export const fitsWell = (k, photo = null) => k.through <= 0.12 &&
  (photo >= SHOWN ? k.inlierFrac >= 0.35 && k.free <= 0.15 : k.inlierFrac >= 0.6 && k.free <= 0.06);

// ------------------------------------------------------------------ visibility check

const centres = new WeakMap();
/** The middle of every surface voxel (flat xyz), kept until the map changes: a look goes through them dozens of times. */
function surfaceCentres(vm, accept) {
  const known = !accept && centres.get(vm);
  if (known && known.version === vm.version) return known.xyz;
  const xyz = [];
  for (const v of vm.vox.values()) {
    if (!VoxelMap.isSolid(v) || (accept && !accept(v))) continue;
    const inv = 1 / v.n;
    xyz.push(v.sx * inv, v.sy * inv, v.sz * inv);
  }
  const flat = Float64Array.from(xyz);
  if (!accept) centres.set(vm, { version: vm.version, xyz: flat });
  return flat;
}

/**
 * From the aligned live poses, does the live depth see through mapped surfaces? Counts mapped
 * surfaces that the live depth agrees with (match) and ones it sees past (through).
 * @param frames [{pose (live frame), intr, d, nx, ny}]
 */
export const visibility = (vm, frames, x, accept, maxFrames) => finish(visibilitySteps(vm, frames, x, accept, maxFrames));

export function* visibilitySteps(vm, frames, x, accept, maxFrames = 10) {
  let match = 0, through = 0;
  const step = Math.max(1, Math.floor(frames.length / maxFrames));
  const M = xfMatrix(x);
  const tol0 = 0.5 * vm.size + 0.05;
  for (let fi = frames.length - 1; fi >= 0; fi -= step) {
    const f = frames[fi];
    if (!f.d) continue;
    yield;
    const pose = mat4Mul(M, f.pose);
    const { d, nx, ny } = f, intr = f.intr;
    const cx = pose[12], cy = pose[13], cz = pose[14], S = surfaceCentres(vm, accept);
    for (let k = 0; k < S.length; k += 3) {
      const wx = S[k] - cx, wy = S[k + 1] - cy, wz = S[k + 2] - cz;
      const zc = -(pose[8] * wx + pose[9] * wy + pose[10] * wz);
      if (zc < 0.3 || zc > 6) continue;
      const px = pose[0] * wx + pose[1] * wy + pose[2] * wz;
      const py = pose[4] * wx + pose[5] * wy + pose[6] * wz;
      const u = (intr.cx + (intr.fx * px) / zc) / intr.w;
      const w = (intr.cy - (intr.fy * py) / zc) / intr.h;
      if (u < 0.05 || u > 0.95 || w < 0.05 || w > 0.95) continue;
      const i = Math.min(nx - 1, Math.floor(u * nx)), j = Math.min(ny - 1, Math.floor(w * ny));
      const tol = tol0 + 0.03 * zc;
      let near = false, all = true, any = false;
      for (let jj = Math.max(0, j - 1); jj <= Math.min(ny - 1, j + 1); jj++) {
        for (let ii = Math.max(0, i - 1); ii <= Math.min(nx - 1, i + 1); ii++) {
          const m = d[jj * nx + ii];
          if (!(m > 0)) continue;
          any = true;
          if (Math.abs(m - zc) < tol) near = true;
          if (m < zc + 2 * tol) all = false;
        }
      }
      if (!any) continue;
      if (near) match++;
      else if (all) through++;
    }
  }
  return { match, through, ratio: match + through ? through / (match + through) : 0 };
}

// ------------------------------------------------------------------ live data

/**
 * Pool live depth frames into one evenly spaced point set (live frame).
 * @param frames [{pts: Float32Array, pose}]
 * @returns {{pts, n, floorY, camY, far, dirs}} far: how far each point was from the phone, squared (m²);
 *   dirs: which way the phone was from it (flat unit vectors, live frame)
 */
export function poolLive(frames, cell = 0.08, maxPts = 1500) {
  const cells = new Map();
  let camY = 0;
  for (const f of frames) {
    camY += f.pose[13] / frames.length;
    const p = f.pts, [cx, cy, cz] = [f.pose[12], f.pose[13], f.pose[14]];
    for (let i = 0; i < p.length; i += 3) {
      const k = `${Math.floor(p[i] / cell)},${Math.floor(p[i + 1] / cell)},${Math.floor(p[i + 2] / cell)}`;
      let c = cells.get(k);
      if (!c) cells.set(k, (c = [0, 0, 0, 0, 0, 0, 0, 0]));
      c[0] += p[i];
      c[1] += p[i + 1];
      c[2] += p[i + 2];
      c[3]++;
      const dx = cx - p[i], dy = cy - p[i + 1], dz = cz - p[i + 2], d2 = dx * dx + dy * dy + dz * dz, u = 1 / Math.sqrt(d2 || 1);
      c[4] += d2;
      c[5] += u * dx;
      c[6] += u * dy;
      c[7] += u * dz;
    }
  }
  let list = [...cells.values()].map((c) => { const u = 1 / (Math.hypot(c[5], c[6], c[7]) || 1); return [c[0] / c[3], c[1] / c[3], c[2] / c[3], c[4] / c[3], c[5] * u, c[6] * u, c[7] * u]; });
  if (list.length > maxPts) {
    // Deterministic thinning keeps results repeatable.
    const k = list.length / maxPts;
    list = Array.from({ length: maxPts }, (_, i) => list[Math.floor(i * k)]);
  }
  const pts = new Float32Array(list.length * 3), dirs = new Float32Array(list.length * 3);
  list.forEach((p, i) => {
    pts.set(p.slice(0, 3), i * 3);
    dirs.set(p.slice(4), i * 3);
  });
  const low = floorOf(list.map((p) => p[1]));
  return { pts, n: list.length, floorY: low != null && isBelow(low, camY) ? low : null, camY, far: Float32Array.from(list, (p) => p[3]), dirs };
}

/** Whether a level surface at height y can be the floor under a phone at height camY (a ceiling on its own looks like one). */
export const isBelow = (y, camY) => camY - y > 0.4;

/**
 * Floor height from a set of point heights, or null: a layer at the bottom, denser than what's right above it.
 * (Facing a wall without the floor in view, its lowest points are no denser than the rest: taken for the floor,
 * they'd put the view a hand's breadth or two too low, and nothing would fit.)
 */
export function floorOf(ys) {
  if (ys.length < 40) return null;
  const s = ys.slice().sort((a, b) => a - b);
  const f = s[Math.floor(s.length * 0.04)];
  let near = 0, above = 0;
  for (const y of s) {
    if (y > f + 0.24) break;
    if (y > f + 0.08) above++;
    else if (y > f - 0.08) near++;
  }
  return near >= Math.max(15, 0.06 * s.length, 1.4 * above) ? f : null;
}

/** The height of a map's floor, or null when the floor itself hasn't been mapped (VoxelMap.floorY always answers). */
export function mapFloor(vm) {
  if (vm.bounds && vm.bounds.poly) return vm.bounds.floorY;
  const ys = [];
  for (const v of vm.vox.values()) if (VoxelMap.isSolid(v)) ys.push(v.sy / v.n);
  return floorOf(ys);
}

/** The same, but only when it lies flat: where no floor was mapped, the lowest row of a wall passes for one. */
export function flatFloor(vm) {
  const y = mapFloor(vm), pts = [];
  if (y == null) return null;
  for (const v of vm.vox.values()) if (VoxelMap.isSolid(v) && Math.abs(v.sy / v.n - y) < 0.08) pts.push(v.sx / v.n, v.sy / v.n, v.sz / v.n);
  return fitStats(vm, Float32Array.from(pts), XF_ID).level > 0.5 ? y : null;
}

// ------------------------------------------------------------------ floor-plan search

/** A blurred floor plan of the mapped surfaces between knee and head height. */
export class FloorPlan {
  constructor(vm, floorY, res) {
    finish(this.build(vm, floorY, res));
  }

  * build(vm, floorY, res = 0.1) {
    if (floorY == null) floorY = mapFloor(vm);
    const pts = [];
    let done = 0;
    for (const v of vm.vox.values()) {
      if (++done % 5000 === 0) yield;
      if (!VoxelMap.isSolid(v)) continue;
      const y = v.sy / v.n;
      if (floorY != null && (y < floorY + 0.3 || y > floorY + 2.1)) continue;
      pts.push([v.sx / v.n, v.sz / v.n]);
    }
    this.floorY = floorY;
    this.n = pts.length;
    this.res = res;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of pts) {
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      z0 = Math.min(z0, z);
      z1 = Math.max(z1, z);
    }
    if (!pts.length) [x0, z0, x1, z1] = [0, 0, 0, 0];
    this.x0 = x0 - 1;
    this.z0 = z0 - 1;
    this.W = Math.ceil((x1 - x0 + 2) / res) + 1;
    this.H = Math.ceil((z1 - z0 + 2) / res) + 1;
    this.fine = new Float32Array(this.W * this.H);
    const sig = 0.12, R = 3;
    for (const [x, z] of pts) {
      if (++done % 1000 === 0) yield;
      const gx = (x - this.x0) / res, gz = (z - this.z0) / res;
      const ix = Math.floor(gx), iz = Math.floor(gz);
      for (let dz = -R; dz <= R; dz++) {
        for (let dx = -R; dx <= R; dx++) {
          const cx = ix + dx, cz = iz + dz;
          if (cx < 0 || cz < 0 || cx >= this.W || cz >= this.H) continue;
          const ex = (cx + 0.5 - gx) * res, ez = (cz + 0.5 - gz) * res;
          const val = Math.exp(-(ex * ex + ez * ez) / (2 * sig * sig));
          const k = cz * this.W + cx;
          if (val > this.fine[k]) this.fine[k] = val;
        }
      }
    }
    // Coarser levels (3x and 9x the cell size, max-pooled) for the wide search.
    this.cres = res * 3;
    [this.coarse, this.CW, this.CH] = pool3(this.fine, this.W, this.H);
    this.c2res = res * 9;
    [this.coarse2, this.C2W, this.C2H] = pool3(this.coarse, this.CW, this.CH);
  }

  fineAt(x, z) {
    const ix = Math.floor((x - this.x0) / this.res), iz = Math.floor((z - this.z0) / this.res);
    return ix < 0 || iz < 0 || ix >= this.W || iz >= this.H ? 0 : this.fine[iz * this.W + ix];
  }
}

export function* floorPlanSteps(vm, floorY) {
  const plan = Object.create(FloorPlan.prototype);
  yield* plan.build(vm, floorY);
  return plan;
}

function pool3(src, W, H) {
  const w = Math.ceil(W / 3), h = Math.ceil(H / 3);
  const out = new Float32Array(w * h);
  for (let z = 0; z < H; z++) {
    for (let x = 0; x < W; x++) {
      const k = Math.floor(z / 3) * w + Math.floor(x / 3);
      if (src[z * W + x] > out[k]) out[k] = src[z * W + x];
    }
  }
  return [out, w, h];
}

/** Sum of a pooled level over offset points, for the cell (ix, iz). */
function levelSum(field, W, H, ix, iz, off) {
  let sum = 0;
  for (let i = 0; i < off.length; i += 2) {
    const gx = ix + off[i], gz = iz + off[i + 1];
    if (gx >= 0 && gz >= 0 && gx < W && gz < H) sum += field[gz * W + gx];
  }
  return sum;
}

/**
 * Candidate alignments of the live slice (live-frame [x, z] points) on the floor plan.
 * @param {FloorPlan} plan
 * @param {number[][]} live2 live points [x, z]
 * @param {object} [o]
 * @param {Array<{xf, radius, yawRange}>} [o.priors] search near these guesses (yawRange in degrees)
 * @param {boolean} [o.global] also search every heading and place
 * @returns {Array<{yaw, tx, tz, score, prior}>} best first, distinct from each other; prior: the guess it was found near
 */
export const searchPlan = (plan, live2, o) => finish(planSteps(plan, live2, o));

export function* planSteps(plan, live2, o = {}) {
  if (!live2.length || !plan.n) return [];
  let mx = 0, mz = 0;
  for (const [x, z] of live2) {
    mx += x / live2.length;
    mz += z / live2.length;
  }
  const rel = live2.map(([x, z]) => [x - mx, z - mz]);
  const found = [];
  const offsets = (yawDeg, res) => {
    const yaw = yawDeg * DEG, c = Math.cos(yaw), sn = Math.sin(yaw);
    const off = new Int16Array(rel.length * 2);
    rel.forEach(([x, z], i) => {
      off[2 * i] = Math.round((c * x + sn * z) / res);
      off[2 * i + 1] = Math.round((-sn * x + c * z) / res);
    });
    return off;
  };
  // Per heading: score the 0.9 m cells, then the 0.3 m cells inside the promising ones.
  const scan = (yawDeg, inWindow, prior = null) => {
    const off2 = offsets(yawDeg, plan.c2res), off1 = offsets(yawDeg, plan.cres);
    const top = [];
    for (let iz = 0; iz < plan.C2H; iz++) {
      for (let ix = 0; ix < plan.C2W; ix++) {
        if (inWindow && !inWindow(plan.x0 + (ix + 0.5) * plan.c2res, plan.z0 + (iz + 0.5) * plan.c2res, plan.c2res)) continue;
        top.push([levelSum(plan.coarse2, plan.C2W, plan.C2H, ix, iz, off2), ix, iz]);
      }
    }
    top.sort((p, q) => q[0] - p[0]);
    let best = null;
    for (const [ub, ix2, iz2] of top.slice(0, 6)) {
      if (best && ub < best.sum) break;
      for (let dz = 0; dz < 3; dz++) {
        for (let dx = 0; dx < 3; dx++) {
          const ix = ix2 * 3 + dx, iz = iz2 * 3 + dz;
          if (inWindow && !inWindow(plan.x0 + (ix + 0.5) * plan.cres, plan.z0 + (iz + 0.5) * plan.cres, 0)) continue;
          const sum = levelSum(plan.coarse, plan.CW, plan.CH, ix, iz, off1);
          if (!best || sum > best.sum) best = { sum, ix, iz };
        }
      }
    }
    if (best) found.push({ yawDeg, cx: plan.x0 + (best.ix + 0.5) * plan.cres, cz: plan.z0 + (best.iz + 0.5) * plan.cres, score: best.sum / rel.length, prior });
  };
  if (o.global !== false) {
    for (let a = 0; a < 360; a += 3) {
      yield;
      scan(a, null);
    }
  }
  for (const pr of o.priors || []) {
    const c = xfApply(pr.xf, [mx, 0, mz]);
    const yaw0 = pr.xf.yaw / DEG;
    const win = (x, z, r) => Math.abs(x - c[0]) <= pr.radius + r && Math.abs(z - c[2]) <= pr.radius + r;
    for (let a = -pr.yawRange; a <= pr.yawRange; a += 2) {
      yield;
      scan(yaw0 + a, win, pr);
    }
  }
  found.sort((a, b) => b.score - a.score);
  // Distinct candidates, refined on the fine plan.
  const picks = [];
  for (const f of found) {
    if (picks.length >= 6) break;
    if (picks.some((p) => Math.hypot(p.cx - f.cx, p.cz - f.cz) < 0.7 && Math.abs(angDiff(p.yawDeg, f.yawDeg)) < 12)) continue;
    picks.push(f);
  }
  const out = [];
  for (const p of picks) {
    yield;
    out.push({ ...refinePlan(plan, rel, p, mx, mz), prior: p.prior });
  }
  return out.sort((a, b) => b.score - a.score);
}

function refinePlan(plan, rel, p, mx, mz) {
  let best = null;
  for (let da = -4; da <= 4; da += 1) {
    const yaw = (p.yawDeg + da) * DEG, c = Math.cos(yaw), s = Math.sin(yaw);
    const r = rel.map(([x, z]) => [c * x + s * z, -s * x + c * z]);
    for (let dz = -0.3; dz <= 0.301; dz += plan.res) {
      for (let dx = -0.3; dx <= 0.301; dx += plan.res) {
        const cx = p.cx + dx, cz = p.cz + dz;
        let sum = 0;
        for (const [x, z] of r) sum += plan.fineAt(cx + x, cz + z);
        if (!best || sum > best.sum) best = { sum, yaw, cx, cz };
      }
    }
  }
  // Live centre (mx, mz) maps to (cx, cz): t = c − R·m.
  const rm = xfApplyDir({ yaw: best.yaw }, [mx, 0, mz]);
  return { yaw: wrap(best.yaw), tx: best.cx - rm[0], tz: best.cz - rm[2], score: best.sum / rel.length };
}

const angDiff = (a, b) => ((a - b + 540) % 360) - 180;

// ------------------------------------------------------------------ the whole solve

/**
 * Find where the live frames sit in the scan.
 * @param {VoxelMap} vm the scan's coverage map
 * @param {Array} frames live depth frames [{pts (live frame), pose (live frame), intr, d, nx, ny}]
 * @param {object} o
 * @param {FloorPlan} [o.plan] cached floor plan of the map
 * @param {number|null} [o.floorY] the scan's floor height
 * @param {Array<{xf, radius, yawRange}>} [o.priors] guesses (e.g. "the frame didn't change")
 * @param {Array<{yaw, t}>} [o.guesses] alignments to try just as they are, besides what the search finds: held
 *   still, the bit of wall in view may not single them out on the floor plan
 * @param {Array<{yaw, t}>} [o.looks] where an earlier photo looks like the live image (lookAlikes in photomatch.js): the
 *   photos home in on the place from there, and it's tried
 * @param {{p: number[], r: number}} [o.near] the phone can't be farther than r metres from p
 * @param {boolean} [o.global] search the whole map too
 * @param {(v) => boolean} [o.accept]
 * @returns {{ok, xf, confidence, status, metrics, slack}}
 *   status: 'more' (need more data) | 'new' (not looking at mapped surfaces) | 'flat' (walls only)
 *   | 'floor' (height unknown) | 'ambiguous' | 'mismatch' (outline fits, contents don't)
 *   | 'unlike' (shape fits, photos of the spot don't) | 'matching' | 'locked'
 * @param {{keys, imgs}} [o.photo] earlier photos' keys and live camera images (photomatch.js)
 * @param {number} [o.rough] how rough the phone's depth is (see blurOf)
 */
export const solveAlignment = (vm, frames, o) => finish(solveSteps(vm, frames, o));

export function* solveSteps(vm, frames, o = {}) {
  const live = poolLive(frames);
  if (live.n < 120) return { ok: false, xf: null, confidence: 0, status: 'more' };
  const blur = blurOf(o.rough, live.far), empty = (fit) => Math.max(0, fit.freeFrac - blur.spill);
  yield;
  const plan = o.plan || (yield* floorPlanSteps(vm, o.floorY));
  // Horizontal slice of the live points, at the same heights as the plan.
  const lo = live.floorY != null ? live.floorY + 0.3 : live.camY - 1.1;
  const hi = live.floorY != null ? live.floorY + 2.1 : live.camY + 0.7;
  const seen = new Set();
  const live2 = [];
  for (let i = 0; i < live.pts.length; i += 3) {
    const y = live.pts[i + 1];
    if (y < lo || y > hi) continue;
    const k = `${Math.floor(live.pts[i] / 0.1)},${Math.floor(live.pts[i + 2] / 0.1)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    live2.push([live.pts[i], live.pts[i + 2]]);
  }
  const thin = live2.length > 260 ? live2.filter((_, i) => i % Math.ceil(live2.length / 260) === 0) : live2;
  if (thin.length < 25) return { ok: false, xf: null, confidence: 0, status: 'more' };

  const guesses = (o.guesses || []).map((g) => ({ yaw: g.yaw, tx: g.t[0], tz: g.t[2], from: g }));
  const photo = o.photo && o.photo.keys && o.photo.keys.length >= 3 && o.photo.imgs && o.photo.imgs.length ? o.photo : null;
  if (photo) yield* filterSteps(photo);
  const looks = [];
  for (const l of photo && o.looks || []) {
    const x = yield* homeSteps(photo, l);
    looks.push({ yaw: x.yaw, tx: x.t[0], tz: x.t[2], prior: { xf: x }, look: l });
  }
  const cands = [...guesses, ...looks, ...(yield* planSteps(plan, thin, { priors: o.priors, global: o.global })).slice(0, 5)];
  if (!cands.length) return { ok: false, xf: null, confidence: 0, status: 'new' };
  const level = o.floorY != null && live.floorY != null; // the floor tells the height
  const yGuess = (fallback) => (level ? o.floorY - live.floorY : fallback);
  const yPrior = (ty) => (level ? ty : null);
  const mid = centreOf(live.pts), phone = posePosition(frames[frames.length - 1].pose);
  // No floor in view: guess the height from how high the phone was held while scanning.
  let camGuess = 0;
  if (o.floorY != null) {
    const ys = photo ? photo.keys.map((k) => k.pos[1]).sort((a, b) => a - b) : [];
    camGuess = (ys.length ? ys[ys.length >> 1] : o.floorY + 1.4) - live.camY;
  }
  // The photos settled a search: a good match, and nothing as good elsewhere.
  const clear = (r, margin = 0.15) => !!(r && r.score >= 0.6 && r.score - r.second >= margin);
  // Candidates on the same hallway line share one photo search. With no floor in view the search
  // also looks up and down a little (the height guess can be some centimetres off, and the fine
  // photo match is sharp).
  const lines = [];
  const lineSearch = function* (x, dir, lift) {
    const c = xfApply(x, mid);
    for (const L of lines) {
      const d = [c[0] - L.c[0], c[2] - L.c[2]];
      const along = d[0] * L.dir[0] + d[1] * L.dir[1];
      if (Math.abs(angDiff(x.yaw / DEG, L.yaw / DEG)) < 4 && Math.abs(c[1] - L.c[1]) < 0.15 &&
        Math.hypot(d[0] - along * L.dir[0], d[1] - along * L.dir[1]) < 0.3) return L.r;
    }
    const r = yield* slideSteps(photo, x, dir, o.near ? stretch(xfApply(x, phone), dir, o.near) : null, { lift: lift ? 0.3 : 0 });
    lines.push({ c, dir, yaw: x.yaw, r });
    return r;
  };
  // Each candidate: quick ICP on a subset, then how much of the map the live depth confirms. With
  // photos, each candidate is also slid along its hallway line: repeated doors and recesses fit the
  // walls in many places, and only the photos tell them apart.
  const sub = thinPoints(live.pts, 600), weight = weightsOf(o.rough, live.far), subWeight = weight && thinPoints(weight, 600, 1), subDirs = thinPoints(live.dirs, 600);
  const tried = [];
  const consider = function* (fit, high, yP, slid, from = null) {
    if (o.near && v3.dist(xfApply(fit.xf, phone), o.near.p) > o.near.r) return null;
    const at = tried.findIndex((t) => xfDelta(t.fit.xf, fit.xf, mid).dist < 0.1 && xfDelta(t.fit.xf, fit.xf, mid).yaw < 1.5);
    // The same place again: only what the photos add counts (exactly where along the wall, and how high).
    if (at >= 0 && (!slid || tried[at].slid)) return null;
    const ph = photo ? photoScore(photo, fit.xf, 2) : null;
    const c = { fit, vis: yield* visibilitySteps(vm, frames, fit.xf, o.accept, 6), open: camerasInOpen(vm, frames, fit.xf), high, yP, photo: ph, slid, from };
    if (at < 0) tried.push(c);
    else if ((ph ?? -1) >= (tried[at].photo ?? -1) - 0.02) tried[at] = c;
    return c;
  };
  for (const c of cands) {
    const prior = c.from ? { xf: c.from } : c.prior || (o.priors || []).find((p) => Math.abs(angDiff(p.xf.yaw / DEG, c.yaw / DEG)) < 30);
    const ty = yGuess(prior ? prior.xf.t[1] : o.priors && o.priors[0] ? o.priors[0].xf.t[1] : camGuess);
    const at = xf(c.yaw, [c.tx, ty, c.tz]), high = xfApply(c.look || at, phone)[1];
    const fit = yield* icpSteps(vm, sub, at, { iters: 8, accept: o.accept, yPrior: yPrior(ty), ySoft: ty, prior: c.from || c.look ? at : null, weight: subWeight, dirs: subDirs });
    const first = yield* consider(fit, high, yPrior(ty), null, c.from);
    if (!photo) continue;
    // No floor in view: the photos tell whether the phone is held much higher or lower than guessed (kneeling, arm up).
    const tall = first && yPrior(ty) == null && !(first.photo >= SHOWN) ? yield* slideSteps(photo, fit.xf, [0, 1, 0], [-0.9, 0.9]) : null;
    if (tall && tall.score >= 0.6 && Math.abs(tall.s) > 0.15) {
      yield* consider(yield* icpSteps(vm, sub, tall.xf, { iters: 8, accept: o.accept, ySoft: tall.xf.t[1], prior: tall.xf, weight: subWeight, dirs: subDirs }), high, null, null);
    }
    const dir = fit.weakDir || fit.slideDir;
    const open = fit.weakHeight && yPrior(ty) == null;
    const slid = dir ? yield* lineSearch(fit.xf, dir, open) : null;
    if (!slid || slid.score < 0.3) continue;
    // A height from the photos when they match well there.
    const yP = yPrior(ty) != null ? yPrior(ty) : open && slid.score >= 0.45 && Math.abs(slid.dy) < 0.28 ? slid.xf.t[1] : null;
    // The full ICP again from there: the candidate may have fitted the walls a little off sideways.
    const f2 = yield* icpSteps(vm, sub, slid.xf, { iters: 8, maxDist: 0.35, minDist: 0.06, accept: o.accept, yPrior: yP, ySoft: yP == null ? slid.xf.t[1] : null, prior: slid.xf, weight: subWeight, dirs: subDirs });
    yield* consider(f2, high, yP, slid);
  }
  if (!tried.length) return { ok: false, xf: null, confidence: 0, status: 'new' };
  const maxMatch = Math.max(1, ...tried.map((t) => t.vis.match));
  const anyPhoto = tried.some((t) => t.photo != null);
  for (const t of tried) {
    t.score = t.fit.inlierFrac * t.fit.overlap * clamp(1 - 4 * t.vis.ratio, 0, 1) * clamp(1 - 4 * empty(t.fit), 0, 1) + 0.3 * (t.vis.match / maxMatch);
    if (t.open != null) t.score *= 0.2 + 0.8 * t.open;
    // Photos weigh heavily: along a hallway, wrong places fit the walls as well as the right one.
    if (anyPhoto) t.score *= (0.15 + clamp(t.photo == null ? 0.25 : t.photo, 0, 1)) ** 2;
    if (t.from) t.score *= 1.1; // a guess that fits as well as anything else is the better bet
  }
  tried.sort((p, q) => q.score - p.score);
  const top = tried[0];
  // Polish the winner with every point.
  const reach = reachOf(o.rough, live.far);
  let best = yield* icpSteps(vm, live.pts, top.fit.xf, {
    iters: 6, maxDist: 0.2, minDist: 0.06, accept: o.accept, yPrior: top.yP, ySoft: top.yP == null ? top.fit.xf.t[1] : null,
    prior: top.slid || top.from ? top.fit.xf : null, weight, dirs: live.dirs, reach,
  });
  // Another, clearly different alignment that fits almost as well: the room looks alike there.
  const elsewhere = tried.filter((t) => xfDelta(t.fit.xf, top.fit.xf, mid).dist > 0.6 || xfDelta(t.fit.xf, top.fit.xf, mid).yaw > 15);
  const rival = elsewhere.find((t) => t.score > top.score * 0.88);
  // What the surfaces leave open must have been settled by the photos: one clear peak along the
  // hallway line, right where the winner sits, which also gives the height.
  const topDir = top.fit.weakDir || top.fit.slideDir;
  const along = photo && topDir ? yield* lineSearch(top.fit.xf, topDir, best.weakHeight && top.yP == null) : null;
  const placed = clear(along) && xfDelta(top.fit.xf, along.xf, mid).dist < 0.3;
  // The photos have the last word on the exact spot: rough depth lets the fit slide along a wall by a hand or two.
  const shot = photo ? yield* settleSteps(photo, placed ? [best.xf, along.xf] : [best.xf], best.xf, best.info) : null;
  if (shot && shot.xf !== best.xf) best = { ...best, xf: shot.xf, ...fitStats(vm, live.pts, shot.xf, o.accept, live.dirs, reach) };
  const ph = shot ? shot.score : null, shown = ph >= SHOWN;
  const vis = yield* visibilitySteps(vm, frames, best.xf, o.accept);
  // A match that shows the very place settles the rest too, where it's better than anywhere else that way: upright
  // edges look the same a step up, and a rail looks the same all along the wall.
  const alone = function* (min, d, far) { return ph >= min && ph - (yield* besideSteps(photo, best.xf, d, far)) >= 0.1; };
  const openSlide = best.weakDir && (!placed || best.flat) && !((!along || along.score - along.second >= 0.1) && (yield* alone(SURELY, [best.weakDir[0], 0, best.weakDir[1]], 2)));
  // Much higher or lower than expected, with no floor to tell: that's rare, and takes more than a good match.
  const leap = !level && Math.abs(xfApply(best.xf, phone)[1] - top.high) > 0.2;
  const openHeight = (best.weakHeight && !level && !(yield* alone(SHOWN, [0, 1, 0], 0.9))) || (leap && !(ph >= SURELY));
  // (The place along the wall comes first: showing the floor wouldn't settle that.)
  const weak = !best.weak && !leap ? null : openSlide ? 'slide' : openHeight ? 'height' : best.weak && !best.weakDir && !best.weakHeight && !(ph >= SURELY) ? 'slide' : null;
  // Photos of this spot exist but don't look like the live view (the shape fits somewhere it
  // shouldn't), or only half agree (a repeated door or recess): wait for a clearer view.
  const unlike = ph != null && ph < 0.35;
  const unsure = ph != null && !unlike && ph < 0.65;
  const metrics = {
    matched: best.matched, inlierFrac: +best.inlierFrac.toFixed(3), overlap: +best.overlap.toFixed(3), rms: +best.rms.toFixed(3),
    through: +vis.ratio.toFixed(3), visMatch: vis.match, inFree: +best.freeFrac.toFixed(3), camOpen: top.open == null ? null : +top.open.toFixed(2), cond: +best.cond.toFixed(4), weak: best.weak, n: live.n,
    rival: rival ? +(rival.score / top.score).toFixed(2) : 0,
    photo: ph == null ? null : +ph.toFixed(2),
    photoPeak: along ? +(along.score - along.second).toFixed(2) : null,
    stands: +best.stands.toFixed(2),
  };
  const fits = Math.min(1, best.inlierFrac / blur.fit), free = empty(best);
  // With the phone pointing down or up, a floor or a ceiling fills the view, and that fits everywhere: what stands
  // there has to fit as well (less so where a photo clearly shows this place).
  const lying = best.stands < (shown ? 0.35 : 0.62);
  // Where the photos show this very place, the depth only has to agree roughly (see fitsWell).
  const conf =
    clamp((fits - (shown ? 0.05 : 0.3)) / 0.45, 0, 1) *
    clamp(best.overlap / 0.45, 0, 1) *
    clamp(1 - (vis.ratio - 0.05) / 0.25, 0, 1) *
    clamp(1 - (free - 0.02) / (shown ? 0.3 : 0.1), 0, 1) *
    clamp(best.matched / 300, 0, 1) *
    (weak || lying ? 0.5 : 1) *
    (rival ? 0.4 : 1);
  const most = shown ? 0.15 : 0.06;
  let status = 'matching';
  if (best.overlap < 0.2) status = 'new';
  else if (free > most) status = 'mismatch';
  else if (weak === 'height') status = 'floor';
  else if (weak) status = 'flat';
  else if (rival) status = 'ambiguous';
  else if (unlike) status = 'unlike';
  else if (unsure) status = 'flat';
  // The phone must stand where the map saw open space (not inside or behind a wall).
  const walled = top.open != null && top.open < 0.5;
  const good = conf >= 0.55 && fits >= (shown ? 0.35 : 0.6) && !lying && vis.ratio <= 0.12 && free <= most && best.matched >= 250 && !weak && !rival && !unlike && !unsure && !walled && vis.match >= 60;
  // Elsewhere the photos haven't had the last word yet: where the depth fits as well, that can show the place's double.
  const share = (t) => t.fit.inlierFrac * t.fit.overlap;
  let double = false;
  for (const t of good && ph != null ? elsewhere.filter((e) => share(e) >= 0.8 * share(top) && !(e.open < 0.5)).slice(0, 2) : []) {
    double = double || (yield* settleSteps(photo, [t.fit.xf], t.fit.xf, t.fit.info)).score >= ph - 0.1;
  }
  const ok = good && !double;
  if (double) status = 'ambiguous';
  return { ok, xf: best.xf, confidence: conf, status: ok ? 'locked' : status, metrics, slack: slackOf(best, posePosition(frames[frames.length - 1].pose)) };
}

/**
 * The phone turned out to be misplaced, and `x` takes its coordinates (the map's) to the right ones: what it mapped
 * meanwhile stands beside the walls it belongs to, as a second set. The map goes back to how it was after depth frame
 * `id`, and the depth since then is added again, moved from the frame on from which that fits better. Everything up to
 * frame `fine` is known to be right.
 */
export function putRight(vm, id, x, fine = id) {
  const back = vm.rewind(id);
  if (!back) return;
  const { frames, views } = back;
  const fits = (pts, a) => {
    const f = fitStats(vm, pts, a);
    return f.close + f.inlierFrac * f.overlap - f.freeFrac;
  };
  let from = frames.length, best = 0, sum = 0;
  for (let i = frames.length - 1; i >= 0 && frames[i].id > fine; i--) {
    const pts = thinPoints(frames[i].points, 200);
    sum += fits(pts, x) - fits(pts, XF_ID);
    if (sum >= best) {
      best = sum;
      from = i;
    }
  }
  frames.forEach((f, i) => {
    if (i < from) vm.integrate(f.points, f.cam);
    else vm.integrate(xfPoints(x, f.points), xfApply(x, f.cam));
  });
  for (const [k, dirs, kfs] of views) {
    const v = vm.vox.get(k);
    if (v && !v.dirs.length) Object.assign(v, { dirs, kfs });
  }
  return { from, of: frames.length };
}

// ------------------------------------------------------------------ photos

/** Photo agreement if the live images were taken under alignment x; null without overlapping photos. */
export function photoScore(photo, x, stride = 2, level = FINE) {
  return photoAgreement(photo.keys, photo.imgs, photo.imgs.map((im) => xfPose(x, im.raw)), stride, level);
}

/**
 * Where the photos agree best with the live images, close to one of `starts` (a few centimetres, or a few decimetres
 * where the score keeps rising: with everything far off, a step aside and a turn look alike). How clearly the depth
 * speaks for `fit` instead (`info`: what that fit found out) is weighed against it.
 * @returns {{xf, score}} score: the photo agreement there, null without overlapping photos
 */
export const settleByPhoto = (photo, starts, fit, info) => finish(settleSteps(photo, starts, fit, info));

export function* settleSteps(photo, starts, fit, info) {
  const raw = photo.imgs[photo.imgs.length - 1].raw, at = [raw[12], raw[13], raw[14]];
  const worth = (x) => {
    const v = photoScore(photo, x, 2);
    return v == null ? -1 : v - 0.01 * sureOf(info, fit, x) ** 2;
  };
  let best = starts[0], top = -1;
  for (const x of starts) {
    yield;
    const v = worth(x);
    if (v > top) (best = x), (top = v);
  }
  if (top > 0) best = yield* climbSteps(best, raw, info ? Math.max(1, v3.dist(at, info.mid)) : 2, [0.06, 0.03, 0.015, 0.0075], worth);
  return { xf: best, score: photoScore(photo, best, 1) };
}

/**
 * From an alignment to the one nearby that's worth most: steps to the side, ahead and up, and turns about the phone.
 * @param raw the phone's pose; far: how far away the things it sees are (m)
 * @param {number[]} sizes of the steps (m), one after the other
 */
function* climbSteps(x0, raw, far, sizes, worth) {
  const at = [raw[12], raw[13], raw[14]];
  let best = x0, top = worth(x0);
  const h = poseHeading(xfPose(x0, raw)), fx = Math.sin(h), fz = Math.cos(h);
  const step = (x, side, ahead, up, turn) => {
    const c = xfApply(x, at), yaw = wrap(x.yaw + turn), r = xfApplyDir({ yaw }, at);
    return { yaw, t: [c[0] - side * fz + ahead * fx - r[0], c[1] + up - r[1], c[2] + side * fx + ahead * fz - r[2]] };
  };
  for (const s of sizes) {
    // (First aside and turned back, so that the same things stay in view.)
    for (const [a, b, up, t] of [[1, 0, 0, 1], [1, 0, 0, 0], [0, 0, 0, 1], [0, 1, 0, 0], [0, 0, 0.5, 0]]) {
      for (const d of [s, -s]) {
        for (let n = 0; n < 8; n++) {
          yield;
          const x = step(best, a * d, b * d, up * d, (t * d) / far), v = worth(x);
          if (!(v > top + 0.001)) break;
          best = x;
          top = v;
        }
      }
    }
  }
  return best;
}

/** From where to where [m] a line from c along dir [x, z] is within near.r of near.p (a point on it if it never is). */
function stretch(c, dir, near) {
  const x = c[0] - near.p[0], z = c[2] - near.p[2], b = x * dir[0] + z * dir[1], h = Math.sqrt(Math.max(0, b * b - x * x - z * z + near.r * near.r));
  return [-b - h, -b + h];
}

/** How well the photos match at best 20 cm to `far` metres away from x along a direction [x, y, z], either way. */
function* besideSteps(photo, x, d, far) {
  let most = -1;
  for (let s = 0.2; s <= far + 1e-9; s += 0.05) {
    for (const e of [s, -s]) {
      yield;
      most = Math.max(most, photoScore(photo, { yaw: x.yaw, t: [x.t[0] + d[0] * e, x.t[1] + d[1] * e, x.t[2] + d[2] * e] }, 2) ?? -1);
    }
  }
  return most;
}

/** From where an earlier photo looks like the live image (up to a metre and 15 degrees off) to where the photos agree. */
function* homeSteps(photo, x) {
  const raw = photo.imgs[photo.imgs.length - 1].raw, score = (stride, level) => (a) => photoScore(photo, a, stride, level) ?? -1;
  return yield* climbSteps(yield* climbSteps(x, raw, 2.5, [0.3, 0.15], score(4, COARSE)), raw, 2.5, [0.1, 0.05], score(3, FINE));
}

/**
 * Slide x along a direction to where the photos agree best with the live images. Settles the
 * position along a hallway, which depth can't. The coarse image scale, every 8 cm, finds the
 * places worth a look; the fine scale (its match peak is only a few centimetres wide, but wrong
 * places score low) decides between them.
 * @param {{keys, imgs}} photo
 * @param {number[]} dir unit [x, z] on the floor, or [x, y, z]
 * @param {number[]|null} [range] [lo, hi] metres to search; default: as far as there are photos along that line
 * @param {object} [o]
 * @param {number} [o.apart] how far from the peak another one counts as a different place
 * @param {number} [o.lift] also search the height up to this far (no floor in view)
 * @returns {{xf, s, dy, score, second}|null} second: the best other place, -1 if none
 */
export const slideSearch = (photo, x, dir, range, o) => finish(slideSteps(photo, x, dir, range, o));

export function* slideSteps(photo, x, dir, range = null, { apart = 0.8, lift = 0 } = {}) {
  const d3 = dir.length === 3 ? dir : [dir[0], 0, dir[1]];
  dir = [d3[0], d3[2]];
  const shifted = (s, dy = 0) => ({ yaw: x.yaw, t: [x.t[0] + d3[0] * s, x.t[1] + d3[1] * s + dy, x.t[2] + d3[2] * s] });
  let lo, hi;
  if (range) [lo, hi] = range;
  else {
    const r = photo.imgs[photo.imgs.length - 1].raw;
    const c = xfApply(x, [r[12], r[13], r[14]]);
    lo = Infinity;
    hi = -Infinity;
    for (const k of photo.keys) {
      const s = (k.pos[0] - c[0]) * dir[0] + (k.pos[2] - c[2]) * dir[1];
      lo = Math.min(lo, s);
      hi = Math.max(hi, s);
    }
    lo = Math.max(-40, lo - 2);
    hi = Math.min(40, hi + 2);
    if (!(hi >= lo)) return null;
  }
  // Places worth a look: local peaks of the coarse scale (or, over a short range, every few cm).
  let starts = [];
  if (hi - lo <= 1.2) {
    for (let s = lo; s <= hi + 1e-9; s += 0.04) starts.push(s);
  } else {
    const c = [];
    for (let s = lo; s <= hi + 1e-9; s += 0.08) {
      yield;
      c.push([s, photoScore(photo, shifted(s), 3, COARSE)]);
    }
    const peaks = c.filter((p, i) => p[1] != null && !(c[i - 1] && c[i - 1][1] > p[1]) && !(c[i + 1] && c[i + 1][1] > p[1]));
    peaks.sort((a, b) => b[1] - a[1]);
    for (const p of peaks) {
      if (p[1] < peaks[0][1] - 0.35 || starts.length >= 6) break;
      if (starts.every((s) => Math.abs(s - p[0]) > 0.3)) starts.push(p[0]);
    }
  }
  if (!starts.length) return null;
  // Each one at the fine scale, close by (and up and down when the height is open).
  const found = [];
  for (const s0 of starts) {
    let b = null;
    const span = hi - lo <= 1.2 ? 0 : 0.12;
    for (let s = s0 - span; s <= s0 + span + 1e-9; s += 0.03) {
      for (let dy = -lift; dy <= lift + 1e-9; dy += 0.05) {
        yield;
        const v = photoScore(photo, shifted(s, dy), 2);
        if (v != null && (!b || v > b.v)) b = { s, dy, v };
      }
    }
    if (b) found.push(b);
  }
  if (!found.length) return null;
  found.sort((a, b) => b.v - a.v);
  // Polish the winner, and the best place elsewhere the same way: else its double would seem to match less well.
  const polish = function* (p) {
    let b = { ...p, v: photoScore(photo, shifted(p.s, p.dy), 1) ?? p.v };
    for (let s = p.s - 0.02; s <= p.s + 0.02 + 1e-9; s += 0.01) {
      for (let dy = lift ? p.dy - 0.03 : 0; dy <= (lift ? p.dy + 0.03 : 0) + 1e-9; dy += 0.015) {
        yield;
        const v = photoScore(photo, shifted(s, dy), 1);
        if (v != null && v > b.v) b = { s, dy, v };
      }
    }
    return b;
  };
  const other = found.find((f) => Math.abs(f.s - found[0].s) > apart);
  let best = yield* polish(found[0]), next = other ? yield* polish(other) : null;
  if (next && next.v > best.v) [best, next] = [next, best];
  return { xf: shifted(best.s, best.dy), s: best.s, dy: best.dy, score: best.v, second: next ? next.v : -1 };
}

/**
 * Quick check that the current alignment still fits (drift and tracking jumps): ICP from `cur`
 * over the latest frames, against older parts of the map.
 * @param {{yaw, t}|null} [prior] keep what the surfaces leave open (along a hallway) near this guess
 * @param {number} [rough] how rough the phone's depth is (see blurOf)
 * @returns {{xf, delta: {dist, yaw}, matched, inlierFrac, inlierFrac0, close, close0, free, through, through0, weak, weakDir, weakHeight, flat, info, slack, rough0, enough}}
 *   (…0: as `cur` is, the rest: as fitted; rough0: how rough the depth is if `cur` is right)
 */
export const checkAlignment = (vm, frames, cur, accept, prior, rough) => finish(checkSteps(vm, frames, cur, accept, prior, rough));

export function* checkSteps(vm, frames, cur, accept, prior = null, rough = 0) {
  const live = poolLive(frames, 0.1, 800);
  const before = yield* visibilitySteps(vm, frames, cur, accept, 4);
  const visN0 = before.match + before.through;
  if (live.n < 60) return { enough: false, through0: before.ratio, visMatch0: before.match, visN0 };
  const weight = weightsOf(rough, live.far), dirs = live.dirs;
  let fit = yield* icpSteps(vm, live.pts, cur, { iters: 8, maxDist: 0.3, minDist: 0.08, accept, prior, weight, dirs });
  // Still turning when the matching window closed in: once more from there, so a jump in heading
  // isn't left half-corrected.
  const d1 = xfDelta(fit.xf, cur, centreOf(live.pts));
  if (d1.yaw > 1 || d1.dist > 0.12) fit = yield* icpSteps(vm, live.pts, fit.xf, { iters: 8, maxDist: 0.2, minDist: 0.06, accept, prior, weight, dirs });
  // Where the view leaves something open, the fit wanders by a hand or two: there the phone stays where it was,
  // unless that fits less well (a door frame in a long wall tells a little).
  if (prior && (fit.weakDir || fit.weakHeight)) {
    const x = keepOpen(fit.xf, prior, frames[frames.length - 1].pose, fit), as = fitStats(vm, live.pts, x, accept, dirs);
    if (as.inlierFrac + as.close >= fit.inlierFrac + fit.close - 0.05) fit = { ...fit, xf: x, ...as };
  }
  const after = yield* visibilitySteps(vm, frames, fit.xf, accept, 4), as = fitStats(vm, live.pts, cur, accept, dirs);
  const blur = blurOf(rough, live.far), share = (v, most) => Math.min(1, v / most);
  return {
    xf: fit.xf,
    delta: xfDelta(fit.xf, cur, centreOf(live.pts)),
    matched: fit.matched,
    inlierFrac: share(fit.inlierFrac, blur.fit),
    inlierFrac0: share(as.inlierFrac, blur.fit),
    close: share(fit.close, blur.close),
    close0: share(as.close, blur.close),
    free: Math.max(0, fit.freeFrac - blur.spill),
    info: fit.info,
    slack: slackOf(fit, posePosition(frames[frames.length - 1].pose)),
    rough0: roughness(as.inlierFrac, live.far),
    overlap: fit.overlap,
    weak: fit.weak,
    weakDir: fit.weakDir,
    weakHeight: fit.weakHeight,
    flat: fit.flat,
    upright: share(fit.upright, blur.fit),
    through0: before.ratio,
    visMatch0: before.match,
    visN0,
    through: after.ratio,
    visMatch: after.match,
    enough: fit.matched >= 120 && after.match + after.through >= 40,
  };
}

/**
 * x, with the phone (its `pose` in the live frame) where `was` has it in the directions that the view of `fit` leaves
 * open: along a plain wall (weakDir), and up and down when neither a floor nor a ceiling is in view (weakHeight).
 */
export function keepOpen(x, was, pose, { weakDir: d, weakHeight }) {
  const at = [pose[12], pose[13], pose[14]], p = xfApply(was, at), q = xfApply(x, at);
  const s = d ? (p[0] - q[0]) * d[0] + (p[2] - q[2]) * d[1] : 0;
  return { yaw: x.yaw, t: [x.t[0] + (d ? d[0] * s : 0), x.t[1] + (weakHeight ? p[1] - q[1] : 0), x.t[2] + (d ? d[1] * s : 0)] };
}

/**
 * Share of the live camera positions (under x) that stand where the map saw open space, or next to
 * it. A fit that puts the phone inside or behind a wall is wrong however well the surfaces match.
 * null when the map has no open-space record.
 */
function camerasInOpen(vm, frames, x) {
  if (!vm.free.size) return null;
  const s = vm.size;
  const near = [[0, 0, 0], [s, 0, 0], [-s, 0, 0], [0, 0, s], [0, 0, -s], [0, s, 0], [0, -s, 0]];
  let ok = 0, n = 0;
  for (let i = 0; i < frames.length; i += Math.max(1, frames.length >> 2)) {
    const p = xfApply(x, [frames[i].pose[12], frames[i].pose[13], frames[i].pose[14]]);
    n++;
    if (near.some(([dx, dy, dz]) => vm.isFreeAt(p[0] + dx, p[1] + dy, p[2] + dz))) ok++;
  }
  return n ? ok / n : null;
}

function thinPoints(pts, max, per = 3) {
  const n = pts.length / per;
  if (n <= max) return pts;
  const out = new Float32Array(max * per), k = n / max;
  for (let i = 0; i < max; i++) out.set(pts.subarray(Math.floor(i * k) * per, Math.floor(i * k) * per + per), i * per);
  return out;
}

function centreOf(pts) {
  const c = [0, 0, 0], n = pts.length / 3 || 1;
  for (let i = 0; i < pts.length; i += 3) {
    c[0] += pts[i] / n;
    c[1] += pts[i + 1] / n;
    c[2] += pts[i + 2] / n;
  }
  return c;
}
