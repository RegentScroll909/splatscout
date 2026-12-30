// Guided capture. Turns the scan area into a walking path for each pass (where to stand, which way to
// aim), ticks off the parts of it that were photographed, and when a pass has no path (details,
// freestyle, stairs) plans the best next viewpoint for surfaces that still need angles.
//
// The path is planned from the outline the user marked, then fitted to the walls the depth sensor
// finds as the scan goes on: spots too close to a wall move away from it, spots behind a wall (an
// outline drawn around door recesses, say) move to the nearest place that can be walked to, or drop
// out until one can be.

import { offsetPoly, principalAxes, clipLine, polyCentroid, inwardNormal, horiz, dist2D } from './bounds.js';
import { DEG, v3, clamp, angleBetween, poseForward, posePosition } from './math.js';
import { VoxelMap } from './coverage.js';
import { FloorGrid } from './floorgrid.js';
import { voxelNormal } from './align.js';
import { sideClusters } from './facing.js';
import { heightOff } from './plans.js';

const SPACING = 0.4; // m between path stations
const DONE_RADIUS = 0.6; // a photo this close to a station (and aimed about right) completes it
const DONE_ANGLE = 35 * DEG;
// An overhead or low pass is about its height and its tilt: a photo counts only at the height the pass asks
// for (HEIGHTS.ok in plans.js) and tilted within this of its aim. Judged on the whole angle, as the other
// passes are, an eye-level photo tilted down 11° was close enough to a station tilted down 35°, and the
// overhead lap counted the eye-level lap's photos as its own.
const PITCH_TOL = 18; // degrees
const MISSED_TIME = 60; // s going back for missed spots at the end of a path before the pass is called done
const MOSTLY_MISSED = 0.6; // the end of a path with less than this done: the pass didn't take, move on
const AT_STATION = 0.6; // m: standing "on" a station
const DWELL = 2.5; // s standing on a station, aimed, before it counts even without a new photo
const STUCK = 15; // s on the same station without progress before it's skipped
const NEAR = 1.2; // m from the next station: closer = follow the path, farther = walk to it
const HEIGHT = { chest: 1.4, high: 1.9, low: 0.85 };
const AT_GAP = 0.6; // m: standing on a gap marker (the session takes its photo there)
const GAP_AIM = 22; // degrees: aimed closely enough at it for that photo
const GAP_TIMEOUT = 25; // s on one gap target before trying another
const GAPS_DONE = 0.93; // surface coverage at which the gap pass counts as done
const SQUARE_ON = Math.cos(45 * DEG); // a surface photographed only from the side: how squarely to face it now
const ALL_ROUND = Array.from({ length: 12 }, (_, i) => i * 30);
const LONG_WALL = 2.5; // m of flat wall around a spot: seen head-on from close up, that's a plain view

export const passHeight = (pass) => HEIGHT[pass && pass.height] || HEIGHT.chest;

const tilted = (pass) => !!(pass && (pass.height === 'high' || pass.height === 'low'));
const pitchOf = (d) => Math.asin(clamp(d[1], -1, 1)) / DEG;
/** Degrees between two directions seen from above (180 when either points straight up or down). */
function headingApart(a, b) {
  const la = Math.hypot(a[0], a[2]), lb = Math.hypot(b[0], b[2]);
  if (la < 0.1 || lb < 0.1) return 180;
  return Math.acos(clamp((a[0] * b[0] + a[2] * b[2]) / (la * lb), -1, 1)) / DEG;
}

/**
 * Whether the phone, `h` metres above the floor and pointing along `fwd`, is how a pass wants it for a spot
 * aimed along `aim`. An overhead or low pass: at its height, tilted within PITCH_TOL of the aim and facing
 * within DONE_ANGLE of it. Any other pass: within half a metre of its height and DONE_ANGLE of the aim.
 */
export function fitsPass(pass, h, fwd, aim) {
  if (tilted(pass)) {
    return h != null && !heightOff(pass, h) && Math.abs(pitchOf(fwd) - pitchOf(aim)) < PITCH_TOL && headingApart(fwd, aim) < DONE_ANGLE / DEG;
  }
  return (h == null || Math.abs(h - passHeight(pass)) < 0.5) && angleBetween(fwd, aim) < DONE_ANGLE;
}

/** Whether a photo taken from `pose` completes path station `st` of `pass` (the floor at `floorY`). */
export function photoCounts(st, pose, pass, floorY) {
  const p = posePosition(pose);
  if (dist2D(st.pos, p) >= DONE_RADIUS) return false;
  return fitsPass(pass, floorY == null ? null : p[1] - floorY, poseForward(pose), st.aim);
}

// The voxel itself first, then its neighbours.
const NEAR_CELLS = [[0, 0, 0]];
for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) if (dx || dy || dz) NEAR_CELLS.push([dx, dy, dz]);

/** How much a view of a long wall is worth by its angle: head-on is a plain view, 30-70° off it is best. */
export function wallAngleFactor(aim, wall) {
  const a = horiz(aim);
  const off = Math.acos(clamp(Math.abs(a[0] * wall.n[0] + a[2] * wall.n[2]), 0, 1)) / DEG;
  return off < 20 ? 0.3 : off < 30 ? 0.65 : off > 70 ? 0.6 : 1;
}

/** How far from the walls a pass's path should stay. */
function wallClearance(spec) {
  if (!spec) return 0.6;
  if (spec.kind === 'orbit') return 0.5;
  return typeof spec.inset === 'number' ? Math.min(spec.inset, 0.8) : 0.6;
}

/** Aim direction from a horizontal heading (unit x/z) and a pitch in degrees. */
function aimFrom(hx, hz, pitchDeg) {
  const c = Math.cos(pitchDeg * DEG), s = Math.sin(pitchDeg * DEG);
  const l = Math.hypot(hx, hz) || 1;
  return [(hx / l) * c, s, (hz / l) * c];
}

/** Evenly spaced samples along a closed polygon, with the inward normal and walking direction. */
function sampleLoop(poly) {
  const out = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (L < 1e-6) continue;
    const n = Math.max(1, Math.round(L / SPACING));
    const nrm = inwardNormal(a, b);
    const tan = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push({ x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t, nrm, tan });
    }
  }
  // Smooth normals around corners so the aim sweeps across them instead of snapping.
  const m = out.length;
  return out.map((p, i) => {
    let nx = 0, nz = 0;
    for (let d = -3; d <= 3; d++) {
      const q = out[(i + d + m) % m];
      nx += q.nrm[0];
      nz += q.nrm[1];
    }
    const l = Math.hypot(nx, nz) || 1;
    return { ...p, nrm: [nx / l, nz / l] };
  });
}

/**
 * Build the stations for one pass.
 * @returns {Array<{pos, aim, s, transit?, done}>|null} null when this pass has no path
 */
export function planPass(spec, bounds, pass, from) {
  if (!spec || !bounds || !bounds.poly || spec.kind === 'gaps') return null;
  const y = bounds.floorY + passHeight(pass);
  const ax = principalAxes(bounds.poly);
  const width = ax.short1 - ax.short0;
  let stations = [];

  if (spec.kind === 'loop') {
    let inset = spec.inset === 'center' ? width * 0.42 : Math.min(spec.inset, width * 0.32);
    inset = Math.max(0.25, inset);
    let poly = offsetPoly(bounds.poly, inset);
    if (!poly) poly = offsetPoly(bounds.poly, inset / 2);
    if (!poly) return null;
    const pts = sampleLoop(poly);
    if (pts.length < 3) return null;
    // Start at the point nearest the user; the polygon is counter-clockwise, so walking it keeps the
    // area on your left: you face into the space and sidestep to your right.
    let i0 = 0;
    if (from) {
      let bd = Infinity;
      pts.forEach((p, i) => {
        const d = Math.hypot(p.x - from[0], p.z - from[2]);
        if (d < bd) [bd, i0] = [d, i];
      });
    }
    const yaw = (spec.yaw || 0) * DEG;
    // A little past the start, so the loop closes.
    const n = pts.length + Math.min(pts.length, Math.round(1.2 / SPACING));
    for (let k = 0; k < n; k++) {
      const p = pts[(i0 + k) % pts.length];
      const hx = p.nrm[0] * Math.cos(yaw) + p.tan[0] * Math.sin(yaw);
      const hz = p.nrm[1] * Math.cos(yaw) + p.tan[1] * Math.sin(yaw);
      stations.push({ pos: [p.x, y, p.z], aim: aimFrom(hx, hz, spec.pitch || 0) });
    }
  } else if (spec.kind === 'lanes') {
    const inset = Math.min(spec.inset, width * 0.3);
    const inner = offsetPoly(bounds.poly, inset) || bounds.poly;
    const n = Math.max(1, Math.floor((width - 2 * inset) / spec.spacing) + 1);
    const span = (n - 1) * spec.spacing;
    const mid = (ax.short0 + ax.short1) / 2;
    const lanes = [];
    for (let k = 0; k < n; k++) {
      const off = mid - span / 2 + k * spec.spacing;
      const p = [ax.center[0] + ax.short[0] * off, ax.center[1] + ax.short[1] * off];
      const c = clipLine(p, ax.long, inner);
      if (!c || c[1] - c[0] < 0.8) continue;
      lanes.push([p, c]);
    }
    if (!lanes.length) return null;
    // Start with the lane end nearest the user, then go back and forth (lawnmower).
    let flip = false;
    if (from) {
      const [p, c] = lanes[0];
      const e0 = [p[0] + ax.long[0] * c[0], p[1] + ax.long[1] * c[0]], e1 = [p[0] + ax.long[0] * c[1], p[1] + ax.long[1] * c[1]];
      const [q, d] = lanes[lanes.length - 1];
      const f0 = [q[0] + ax.long[0] * d[0], q[1] + ax.long[1] * d[0]];
      const dists = [Math.hypot(e0[0] - from[0], e0[1] - from[2]), Math.hypot(e1[0] - from[0], e1[1] - from[2]), Math.hypot(f0[0] - from[0], f0[1] - from[2])];
      if (dists[2] < Math.min(dists[0], dists[1])) lanes.reverse();
      const [p2, c2] = lanes[0];
      const g0 = [p2[0] + ax.long[0] * c2[0], p2[1] + ax.long[1] * c2[0]], g1 = [p2[0] + ax.long[0] * c2[1], p2[1] + ax.long[1] * c2[1]];
      flip = Math.hypot(g1[0] - from[0], g1[1] - from[2]) < Math.hypot(g0[0] - from[0], g0[1] - from[2]);
    }
    lanes.forEach(([p, c], li) => {
      const fwd = (li % 2 === 0) !== flip ? 1 : -1;
      const t0 = fwd > 0 ? c[0] : c[1], t1 = fwd > 0 ? c[1] : c[0];
      const L = Math.abs(t1 - t0);
      const m = Math.max(1, Math.round(L / SPACING));
      const dir = [ax.long[0] * fwd, ax.long[1] * fwd];
      // Aim to the left of the walking direction; with one lane only, sweep left and right.
      const left = [dir[1], -dir[0]];
      if (li > 0) {
        // Short transit to the start of this lane.
        const prev = stations[stations.length - 1];
        const start = [p[0] + ax.long[0] * t0, p[1] + ax.long[1] * t0];
        const gap = Math.hypot(start[0] - prev.pos[0], start[1] - prev.pos[2]);
        const k = Math.max(1, Math.round(gap / SPACING));
        for (let j = 1; j < k; j++) {
          const u = j / k;
          stations.push({ pos: [prev.pos[0] + (start[0] - prev.pos[0]) * u, y, prev.pos[2] + (start[1] - prev.pos[2]) * u], aim: prev.aim, transit: true });
        }
      }
      for (let j = 0; j <= m; j++) {
        const t = t0 + ((t1 - t0) * j) / m;
        const side = lanes.length === 1 && Math.floor(j / 3) % 2 === 1 ? -1 : 1;
        stations.push({ pos: [p[0] + ax.long[0] * t, y, p[1] + ax.long[1] * t], aim: aimFrom(left[0] * side, left[1] * side, spec.pitch || 0) });
      }
    });
  } else if (spec.kind === 'orbit') {
    const [cx, cz] = polyCentroid(bounds.poly);
    const R = Math.max(...bounds.poly.map(([x, z]) => Math.hypot(x - cx, z - cz))) + spec.radius;
    const n = Math.max(12, Math.round((2 * Math.PI * R) / SPACING));
    let a0 = 0;
    if (from) a0 = Math.atan2(from[2] - cz, from[0] - cx);
    // Decreasing angle = counter-clockwise seen from above: facing the object, you walk to your right.
    const total = n + Math.round(n / 12);
    for (let k = 0; k < total; k++) {
      const a = a0 - (k / n) * 2 * Math.PI;
      const px = cx + Math.cos(a) * R, pz = cz + Math.sin(a) * R;
      stations.push({ pos: [px, y, pz], aim: aimFrom(cx - px, cz - pz, spec.pitch || 0) });
    }
  } else {
    return null;
  }

  let s = 0;
  stations = stations.map((st, i) => {
    if (i) s += dist2D(st.pos, stations[i - 1].pos);
    return { ...st, s, done: false };
  });
  return stations;
}

export class Guide {
  /**
   * @param {object} o
   * @param {object} o.template capture template
   * @param {import('./bounds.js').Bounds|null} o.bounds scan area (paths need one)
   * @param {VoxelMap} o.voxels coverage map
   */
  constructor({ template, bounds, voxels }) {
    this.template = template;
    this.bounds = bounds;
    this.voxels = voxels;
    this.pass = null;
    this.stations = null;
    this.k = 0;
    this.gap = null;
    this.skipped = new Map(); // cluster key -> skip until t (Infinity: for good)
    this.skippedNear = []; // centres of clusters skipped for good: their neighbours stay skipped too
    this.visits = new Map(); // cluster key -> times photographed as a target
    this.timeouts = new Map(); // cluster key -> times given up on
    this.walked = []; // [x, z] every half metre the user has been
    this.sweep = null; // horizontal direction the gap targets have been leading you (unit x/z)
    this.lastGapAt = null;
    this.state = null;
    this.nextIdx = -1;
    this.nextSince = 0;
    this.dwellT = 0;
    this.aiming = false;
    this.skippedSpots = 0;
    this.grid = null; // FloorGrid: walls and what can be walked to
    this.gridT = -Infinity;
    this.gridVer = -1;
    this.gridAt = null;
    this.fitted = null; // the grid the path was last fitted to
  }

  get floorY() {
    if (this.bounds && this.bounds.poly) return this.bounds.floorY;
    const f = this.voxels.floorY();
    return f == null ? null : f;
  }

  /** True when this pass is walked along a planned path. */
  get hasPath() {
    return !!(this.stations && this.stations.length);
  }

  setBounds(b) {
    this.bounds = b;
    if (this.pass) this.setPass(this.pass, this._from);
  }

  setPass(pass, from) {
    this.pass = pass;
    this._from = from;
    this.stations = planPass(pass.guide, this.bounds, pass, from);
    this.k = 0;
    this.gap = null;
    this.complete = false;
    this.partial = false;
    this.missedT = null;
    this.visited = new Set(); // path spots the user has been nearest to (how much of the path was walked)
    this.nextIdx = -1;
    this.dwellT = 0;
    this.aiming = false;
    this.fitted = null;
    if (this.grid) this._fitPath();
  }

  /** Rebuild the walkable floor plan now and then (the map grows, the user moves). */
  _refreshGrid(pos, t, floorY) {
    const vm = this.voxels;
    if (t - this.gridT < 1 || (vm.version === this.gridVer && this.gridAt && dist2D(this.gridAt, pos) < 0.5)) return;
    this.gridT = t;
    this.gridVer = vm.version;
    this.gridAt = pos.slice();
    let box;
    const b = this.bounds;
    if (b && b.poly) {
      const xs = b.poly.map((p) => p[0]), zs = b.poly.map((p) => p[1]);
      box = [Math.min(...xs) - 1, Math.max(...xs) + 1, Math.min(...zs) - 1, Math.max(...zs) + 1];
    } else {
      box = [pos[0] - 8, pos[0] + 8, pos[2] - 8, pos[2] + 8];
    }
    this.grid = new FloorGrid(vm, floorY, box).reachFrom([[pos[0], pos[2]], ...this.walked]);
    if (this.stations) this._fitPath();
  }

  /** Remember where the user has been (every half metre): all of it can be walked to. */
  _noteWalked(pos) {
    const W = this.walked, last = W[W.length - 1];
    if (last && Math.hypot(pos[0] - last[0], pos[2] - last[1]) < 0.5) return;
    W.push([pos[0], pos[2]]);
    if (W.length > 600) W.splice(0, W.length - 600);
  }

  /** Move the path's spots off the walls found so far; spots that can't be reached sit out. */
  _fitPath() {
    const g = this.grid;
    if (!g || !this.stations || this.fitted === g) return; // passes that fill gaps have no path
    this.fitted = g;
    const want = wallClearance(this.pass && this.pass.guide);
    const S = this.stations;
    for (const st of S) {
      if (st.done) continue;
      if (!st.base) st.base = st.pos.slice();
      const q = g.fit(st.base[0], st.base[2], want);
      st.off = !q;
      if (q) st.pos = [q[0], st.base[1], q[1]];
    }
    // Even out the moves along the path, so it doesn't zigzag in and out of every doorway.
    const shift = S.map((st) => (st.base && !st.off ? [st.pos[0] - st.base[0], st.pos[2] - st.base[2]] : null));
    S.forEach((st, i) => {
      if (st.done || st.off || !st.base) return;
      let sx = 0, sz = 0, n = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(S.length - 1, i + 2); j++) {
        if (!shift[j]) continue;
        sx += shift[j][0];
        sz += shift[j][1];
        n++;
      }
      const p = [st.base[0] + sx / n, st.base[2] + sz / n];
      if (g.standable(p[0], p[1]) && g.nearestWall(p[0], p[1]).d >= want - 0.1) st.pos = [p[0], st.base[1], p[1]];
    });
  }

  /** Fraction of the current path that has been photographed. */
  progress() {
    if (!this.stations) return null;
    let n = 0, d = 0;
    for (const st of this.stations) {
      if (st.transit || (st.off && !st.done)) continue;
      n++;
      if (st.done) d++;
    }
    return n ? d / n : 1;
  }

  /** A photo was taken from `pose`: complete nearby stations / the current gap target. */
  onPhoto(pose) {
    const p = posePosition(pose), f = poseForward(pose);
    if (this.stations) {
      for (const st of this.stations) {
        if (st.done || st.transit) continue;
        if (photoCounts(st, pose, this.pass, this.floorY)) st.done = true;
      }
    }
    if (this.gap && dist2D(this.gap.pos, p) < AT_GAP + 0.15 && angleBetween(f, this.gap.aim) < 30 * DEG) this.gap.hits = (this.gap.hits || 0) + 1;
  }

  /**
   * Per guidance tick (about 1 Hz).
   * @returns guide state: {mode, next, aimPoint, instruction, progress, complete, trail, stand, ghost}
   */
  update({ pos, fwd, t }) {
    const floorY = this.floorY != null ? this.floorY : pos[1] - 1.4;
    this._noteWalked(pos);
    this._refreshGrid(pos, t, floorY);
    let st;
    if (this.stations) st = this._updatePath(pos, fwd, floorY, t);
    else st = this._updateGaps(pos, fwd, t, floorY);
    this.state = st;
    return st;
  }

  _updatePath(pos, fwd, floorY, t) {
    const S = this.stations;
    // Where along the path is the user? Look near the last position first, so a path that passes
    // close to itself (laps, lanes) doesn't make the progress jump.
    let k = this.k, bd = Infinity;
    for (let i = Math.max(0, this.k - 3); i < Math.min(S.length, this.k + 14); i++) {
      const d = dist2D(S[i].pos, pos);
      if (d < bd) [bd, k] = [d, i];
    }
    if (bd > 2.5) {
      for (let i = 0; i < S.length; i++) {
        const d = dist2D(S[i].pos, pos);
        if (d < bd - 0.5) [bd, k] = [d, i];
      }
    }
    this.k = k;
    // Already past the nearest station? Then the next one is ahead: never send the user backwards
    // for a spot they just walked through (missed spots are collected at the end instead).
    let from = k;
    const ahead = S[Math.min(S.length - 1, k + 1)].pos, behind = S[Math.max(0, k - 1)].pos;
    const tx = ahead[0] - behind[0], tz = ahead[2] - behind[2], tl = Math.hypot(tx, tz);
    if (tl > 1e-3 && ((pos[0] - S[k].pos[0]) * tx + (pos[2] - S[k].pos[2]) * tz) / tl > 0.15) from = k + 1;
    let next = -1;
    for (let i = from; i < S.length; i++) {
      if (S[i].done || S[i].transit || S[i].off) continue;
      // Furniture where the path wants you to stand (before the walkable floor plan knows about it):
      // walk around it, that spot doesn't count.
      if (!this.grid && this._blocked(S[i].pos, floorY)) {
        S[i].transit = true;
        continue;
      }
      next = i;
      break;
    }
    let missed = false;
    if (next < 0) {
      // Reached the end: send the user back to spots that were skipped, nearest first.
      let best = Infinity;
      S.forEach((s2, i) => {
        if (s2.done || s2.transit || s2.off) return;
        const d = dist2D(s2.pos, pos);
        if (d < best) [best, next] = [d, i];
      });
      missed = next >= 0;
    }
    const progress = this.progress();
    // The end of the path with spots missed. Going back for a few is worth it; for most of a lap it isn't (the
    // photos weren't counting: the phone at the wrong height, say), and going back for each in turn, every one
    // skipped after STUCK seconds, is the loop a real scan got stuck in for eight minutes. So: back for the
    // missed spots for up to MISSED_TIME, and with most of the path missed, not at all. The pass then ends as
    // partly done, and says so.
    if (missed && this.missedT == null) this.missedT = t;
    // Walked to the end of the path (most of its spots passed on the way) with most of it not counted: same.
    this.visited.add(k);
    const walkedIt = k >= S.length - 3 && this.visited.size >= S.length * 0.6;
    const giveUp = (missed && (progress < MOSTLY_MISSED || t - this.missedT > MISSED_TIME)) || (walkedIt && progress < MOSTLY_MISSED);
    const complete = next < 0 || (progress >= 0.94 && k >= S.length - 3) || giveUp;
    if (complete) {
      this.complete = true;
      this.partial = giveUp;
      return { mode: 'path', progress, complete: true, partial: giveUp, next: null, trail: [], instruction: null };
    }
    if (next !== this.nextIdx) {
      this.nextIdx = next;
      this.nextSince = t;
      this.dwellT = 0;
    }
    const target = S[next];
    const distTo = dist2D(target.pos, pos);
    const offAim = angleBetween(fwd, target.aim) / DEG;
    // An overhead or low pass: is the phone up (or down) where the pass wants it? Until it is, nothing counts.
    const h = pos[1] - floorY;
    const off = heightOff(this.pass, h);

    // Standing on the station and aimed: it's done after a moment even if no photo was accepted
    // (the session also asks for one), so nobody gets stuck shuffling on the spot.
    const at = distTo < AT_STATION && (tilted(this.pass) ? !off : Math.abs(target.pos[1] - pos[1]) < 0.6);
    const aimed = tilted(this.pass) ? fitsPass(this.pass, h, fwd, target.aim) : offAim < 30;
    if (at && aimed) {
      if (!this.dwellT) this.dwellT = t;
      else if (t - this.dwellT > DWELL) {
        target.done = true;
        this.nextSince = t;
      }
    } else {
      this.dwellT = 0;
    }
    // Not getting anywhere with this spot (can't reach it, can't aim there): skip it. Not while the phone is
    // being raised or lowered as asked: that's the guide's own instruction taking a moment.
    if (off) this.nextSince = t;
    let skipped = false;
    if (!target.done && t - this.nextSince > STUCK && distTo < 2.5) {
      target.transit = true;
      target.skippedSpot = true;
      this.skippedSpots++;
      this.nextSince = t;
      skipped = true;
    }

    // Trail: from the user's feet to the next station, then along the path for a few metres.
    const trail = [[pos[0], floorY, pos[2]]];
    let len = 0;
    for (let i = next; i < S.length && len < 6; i++) {
      if (S[i].off && i > next) continue;
      const p = S[i].pos;
      const last = trail[trail.length - 1];
      len += Math.hypot(p[0] - last[0], p[2] - last[2]);
      trail.push([p[0], floorY, p[2]]);
      if (missed) break;
    }
    const aimPoint = this._aimPoint(target.pos, target.aim);
    // One thing at a time: walk to the path, then aim, then move along it.
    const near = distTo <= NEAR;
    if (!near) this.aiming = false;
    else if (this.aiming ? offAim < 15 : offAim > 25) this.aiming = !this.aiming;
    // "Hold steady" only once someone has lingered on a spot without its photo; walking past at a
    // steady pace is the normal way to follow a path. On the path, the phone's height comes before all else.
    const phase = !near ? 'walk' : off ? 'height' : this.aiming ? 'aim' : at && !target.done && this.dwellT && t - this.dwellT > 1 ? 'hold' : 'go';
    const carrot = near ? this._carrot(next, pos, 0.8) : [target.pos[0], floorY, target.pos[2]];
    const instruction =
      phase === 'walk'
        ? { title: missed ? 'Go back to a spot you missed' : 'Walk to the path', detail: `Follow the arrows on the floor (${distTo.toFixed(1)} m).` }
        : phase === 'height'
          ? off === 'down'
            ? { title: 'Lower the phone to waist height', detail: `This lap only counts photos taken about 1 m up, tilted up. You're at ${h.toFixed(1)} m: photos wait until the phone is lower.` }
            : { title: 'Raise the phone above your head', detail: `This lap only counts photos taken with your arms up, tilted down. You're at ${h.toFixed(1)} m: photos wait until the phone is higher.` }
          : phase === 'aim'
            ? { title: 'Turn to the ring', detail: 'Turn slowly until the phone points where the arrow shows, then carry on along the path.' }
            : phase === 'hold'
              ? { title: 'Hold steady', detail: 'Taking a photo of this spot.' }
              : { title: 'Follow the path', detail: 'Move the way the arrow points at a slow, steady pace.' };
    return {
      mode: 'path', progress, complete: false, missed, next: target, aimPoint, aimDir: target.aim, offAim, distTo, trail, instruction,
      phase, carrot, wantPhoto: at && aimed && !target.done, skipped, stuck: t - this.nextSince > 8,
      heightOff: off, height: h,
      ghost: !near ? { pos: target.pos, aim: target.aim } : null,
      stand: !near ? [target.pos[0], floorY, target.pos[2]] : null,
    };
  }

  /** A point `ahead` metres further along the path from the user's spot near station `next`. */
  _carrot(next, pos, ahead) {
    const S = this.stations;
    const a = S[Math.max(0, next - 1)].pos, b = S[next].pos;
    const ex = b[0] - a[0], ez = b[2] - a[2], L2 = ex * ex + ez * ez;
    const u = L2 > 1e-6 ? clamp(((pos[0] - a[0]) * ex + (pos[2] - a[2]) * ez) / L2, 0, 1) : 1;
    let cur = [a[0] + ex * u, a[2] + ez * u];
    let remain = ahead;
    for (let i = next; i < S.length; i++) {
      if ((S[i].transit || S[i].off) && i > next) continue;
      const p = [S[i].pos[0], S[i].pos[2]];
      const d = Math.hypot(p[0] - cur[0], p[1] - cur[1]);
      if (d >= remain) return [cur[0] + ((p[0] - cur[0]) * remain) / d, b[1], cur[1] + ((p[1] - cur[1]) * remain) / d];
      remain -= d;
      cur = p;
    }
    return [cur[0], b[1], cur[1]];
  }

  _updateGaps(pos, fwd, t, floorY) {
    // Keep the current target until it's photographed, gone, or clearly not working out.
    if (this.gap) {
      const g = this.gap;
      const c = (g.face ? sideClusters(this.voxels) : this.voxels.weakClusters(0.8, 3)).find((x) => x.key === g.key);
      const fixed = !c || c.deficit <= g.deficit0 * 0.45 || (g.hits || 0) >= 1;
      if (fixed) {
        // Photographed twice as a target and still short of angles: it won't get better, let it be.
        const n = (this.visits.get(g.key) || 0) + 1;
        this.visits.set(g.key, n);
        if (c && n >= 2) this._skipGap(g, Infinity);
        this.gap = null;
      } else if (t - g.t0 > GAP_TIMEOUT) {
        // Not reached: try others first; the second time, for good.
        const n = (this.timeouts.get(g.key) || 0) + 1;
        this.timeouts.set(g.key, n);
        this._skipGap(g, n >= 2 ? Infinity : t + 300);
        this.gap = null;
      }
    }
    if (!this.gap) {
      this.gap = this.planGap(pos, fwd, t, floorY);
      // Keep sweeping the way the targets have been leading, so a hallway is done in one go and
      // back rather than up and down it again and again.
      if (this.gap) {
        const from = this.lastGapAt || pos;
        const d = [this.gap.pos[0] - from[0], this.gap.pos[2] - from[2]], l = Math.hypot(d[0], d[1]);
        if (l > 0.3) {
          const s = this.sweep ? [this.sweep[0] + d[0] / l, this.sweep[1] + d[1] / l] : [d[0] / l, d[1] / l];
          const sl = Math.hypot(s[0], s[1]);
          this.sweep = sl > 1e-3 ? [s[0] / sl, s[1] / sl] : null;
        }
        this.lastGapAt = this.gap.pos;
      }
    }
    const g = this.gap;
    const vs = this.voxels.stats();
    if (!g) {
      // Nothing left that can be reached and would add angles: this pass is as done as it gets.
      return { mode: 'gaps', progress: null, complete: vs.solid > 50, next: null, trail: [], instruction: null };
    }
    // The last few percent take as long again as the rest: call it done here (the targets stay up
    // for anyone who wants to carry on).
    // But not while a surface was only photographed from the side: the coverage can't see that.
    const complete = vs.solid > 50 && vs.coverage >= GAPS_DONE && !g.face;
    const distTo = dist2D(g.pos, pos);
    const offAim = angleBetween(fwd, g.aim) / DEG;
    const at = distTo <= AT_GAP;
    if (!at) this.aiming = false;
    else if (this.aiming ? offAim < 15 : offAim > 25) this.aiming = !this.aiming;
    const phase = !at ? 'walk' : this.aiming ? 'aim' : 'hold';
    const instruction = phase === 'walk'
      ? { title: 'Next spot: walk to the marker', detail: g.face
        ? `This surface was only photographed from the side, so it can come out see-through. Stand in front of it (${distTo.toFixed(1)} m).`
        : `Stand on the ring on the floor (${distTo.toFixed(1)} m), then aim where the arrow shows.` }
      : phase === 'aim'
        ? { title: 'Aim at the ring', detail: 'Turn slowly to point the phone at the red area inside the ring.' }
        : { title: 'Hold steady', detail: 'Taking a photo of this spot.' };
    return {
      mode: 'gaps', progress: null, complete, next: g, aimPoint: g.target, aimDir: g.aim, offAim, distTo, instruction,
      phase, carrot: [g.pos[0], floorY, g.pos[2]], stuck: t - g.t0 > 12, wantPhoto: at && offAim < GAP_AIM,
      trail: !at ? [[pos[0], floorY, pos[2]], [g.pos[0], floorY, g.pos[2]]] : [],
      stand: [g.pos[0], floorY, g.pos[2]],
      ghost: !at ? { pos: g.pos, aim: g.aim } : null,
    };
  }

  /** Stop suggesting a gap until `until` (Infinity: for good, and its neighbours with it). */
  _skipGap(g, until) {
    this.skipped.set(g.key, until);
    if (until === Infinity) this.skippedNear.push(g.target);
  }

  /** Something solid where you'd stand: checked at knee, waist and phone height (tables, chairs). */
  _blocked(p, floorY) {
    const vm = this.voxels, r = vm.size;
    const ys = floorY != null ? [floorY + 0.45, floorY + 0.85, p[1]] : [p[1]];
    for (const y of ys) {
      for (const [dx, dz] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) {
        if (vm.isSolidAt(p[0] + dx, y, p[2] + dz)) return true;
      }
    }
    return false;
  }

  /** Where a station's aim lands: the first surface along it, or a point 2.5 m ahead. */
  _aimPoint(p, aim) {
    const hit = this.voxels.raycast(p, aim, 8, 0.3);
    return hit ? hit.point : v3.add(p, v3.scale(aim, 2.5));
  }

  /**
   * Next-best view: the weak surface cluster that a reachable, unobstructed viewpoint would add the
   * most new angles to. Viewpoints are at the height the phone is held now (the marker only says
   * where to stand, so nobody is asked to reach up or crouch), and nearby targets in front of you
   * win over ones behind you or across the space, so you sweep along instead of spinning round.
   */
  planGap(pos, fwd, t, floorY) {
    const b = this.bounds;
    const eye = clamp(pos[1], floorY + 0.9, floorY + 1.8);
    const fh = horiz(fwd);
    const reach = this.template.viewDist || 1.6;
    let best = null;
    // Surfaces photographed only from the side need a photo facing them; the rest, an angle they don't have yet.
    for (const c of [...sideClusters(this.voxels), ...this.voxels.weakClusters(0.8, 3)]) {
      const until = this.skipped.get(c.key);
      if (until && t < until) continue;
      if (this.skippedNear.some((p) => v3.dist(p, c.center) < 0.9)) continue;
      if (!(b && b.poly) && v3.dist(c.center, pos) > this.template.maxObsDist) continue;
      // On a long flat wall: look at it at an angle, so a corner, the floor or what's along it is in
      // view too (head-on from close up, a plain wall fills the view and AR tracking slips).
      const wall = c.face ? null : this._longWall(c.center);
      const front = c.face ? Math.atan2(c.face[2], c.face[0]) / DEG : 0;
      for (const r of [reach * 0.75, reach, reach * 1.4]) {
        for (const az of c.face ? [front, front - 15, front + 15, front - 30, front + 30] : ALL_ROUND) {
          const cam = [c.center[0] + Math.cos(az * DEG) * r, eye, c.center[2] + Math.sin(az * DEG) * r];
          const aim = v3.norm(v3.sub(c.center, cam));
          if (Math.abs(aim[1]) > Math.sin(60 * DEG)) continue; // steeper than that is hard to hold
          let novelty = 90;
          for (const d of c.dirs) novelty = Math.min(novelty, angleBetween(v3.scale(aim, -1), d) / DEG);
          if (novelty < 22) continue;
          if (c.face && -v3.dot(aim, c.face) < SQUARE_ON) continue;
          if (b && !b.standable(cam[0], cam[2], 0.4)) continue;
          // Behind a wall, in furniture, or out of reach.
          if (this.grid && !this.grid.standable(cam[0], cam[2])) continue;
          if (this.voxels.isSolidAt(cam[0], cam[1], cam[2])) continue;
          // Line of sight from the viewpoint to the surface.
          const span = v3.dist(cam, c.center);
          const hit = this.voxels.raycast(cam, aim, span + 0.3, 0.1);
          if (hit && hit.t < span - 0.45 && v3.dist(hit.point, c.center) > 0.5) continue;
          // Surface gained per second spent: one photo adds an angle to each weak voxel it sees, and
          // getting there costs walking, turning and a few seconds to stop and take it. Ranking by
          // how much a patch lacks instead sent people to the far end for each big patch, then back.
          const walk = dist2D(pos, cam);
          const cost = 4 + walk / 0.6 + angleBetween(fh, horiz(aim)) / DEG / 30;
          // Ahead along the sweep (1) or back where you came from (0); spots underfoot count as ahead.
          const ahead = !this.sweep || walk < 0.5 ? 1 : (1 + ((cam[0] - pos[0]) * this.sweep[0] + (cam[2] - pos[2]) * this.sweep[1]) / walk) / 2;
          const score = (c.count * Math.min(1, novelty / 45) * (0.3 + 0.7 * ahead) * (wall ? wallAngleFactor(aim, wall) : 1)) / cost;
          if (!best || score > best.score) {
            best = { score, pos: cam, aim, target: c.center, key: c.key, face: c.face || null, deficit0: c.deficit, t0: t, kind: 'gap' };
          }
        }
      }
    }
    return best;
  }

  /**
   * The flat, upright wall a spot is on, when it runs on for LONG_WALL metres or more: {n} (its
   * horizontal normal), else null.
   */
  _longWall(p) {
    const vm = this.voxels, s = vm.size;
    const ix = Math.floor(p[0] / s), iy = Math.floor(p[1] / s), iz = Math.floor(p[2] / s);
    let v = null;
    for (const [dx, dy, dz] of NEAR_CELLS) {
      const u = vm.vox.get(vm.key(ix + dx, iy + dy, iz + dz));
      if (u && VoxelMap.isSolid(u)) {
        v = u;
        break;
      }
    }
    const n = v && voxelNormal(vm, v);
    if (!n || Math.abs(n[1]) > 0.3) return null;
    const l = Math.hypot(n[0], n[2]), nx = n[0] / l, nz = n[2] / l;
    // How far it runs on to either side along the wall (a gap of a voxel or two is fine).
    const run = (dir) => {
      let len = 0, miss = 0;
      for (let k = 1; k * s <= LONG_WALL; k++) {
        const x = p[0] - nz * dir * k * s, z = p[2] + nx * dir * k * s;
        if ([-1, 0, 1].some((o) => vm.isSolidAt(x + nx * o * s, p[1], z + nz * o * s))) {
          len = k * s;
          miss = 0;
        } else if (++miss > 2) break;
      }
      return len;
    };
    return run(1) + run(-1) >= LONG_WALL ? { n: [nx, 0, nz] } : null;
  }

  /** Skip the spot the guide points at (the user can't or won't get there): it doesn't come back. */
  skip(t) {
    const st = this.stations && this.nextIdx >= 0 ? this.stations[this.nextIdx] : null;
    if (st && !st.done) {
      st.transit = true;
      st.skippedSpot = true;
      this.skippedSpots++;
      this.nextSince = t;
      return;
    }
    if (this.gap) this._skipGap(this.gap, Infinity);
    this.gap = null;
  }

  /** For the practice room's autopilot: where to walk and aim next. */
  autopilot(pos) {
    const st = this.state;
    if (!st || !st.next) return null;
    if (st.mode === 'path' && this.stations) {
      const i = this.stations.indexOf(st.next);
      const ahead = this.stations[Math.min(this.stations.length - 1, i + 1)];
      return { pos: ahead.pos, aim: st.next.aim };
    }
    return { pos: st.next.pos, aim: st.next.aim };
  }
}
