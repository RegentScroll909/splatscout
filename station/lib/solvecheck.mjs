// Checking a camera solve against two witnesses: the photos' own matched features, and the phone's AR tracking.
//
// The photos tell exactly how two views fit together (to a fraction of a pixel) but can be fooled: a lobby whose two
// ends look the same gets folded onto itself, and its photos still fit each other. The phone's tracking drifts by
// centimetres to a metre over a scan, but over a few seconds it's good to a few centimetres, and it always knows
// which way it was facing. So:
//  * dropLookAlikes: matches between photos that, by the phone, can't have seen the same thing are taken out before
//    the cameras are solved.
//  * checkSolve: the photos of a finished solve that aren't where their matches or the phone's movement put them.
// Now and then it's the phone that slides or leaps by metres. Where the two part ways, the photos taken in the
// seconds around that moment say which of them is wrong: they overlap, so their matches are real.
// colmap.mjs decides with these which solve to train on.

import { existsSync } from 'node:fs';
import { readModel } from './colmapmodel.mjs';

const median = (v) => {
  if (!v.length) return null;
  const s = Float64Array.from(v).sort();
  return s[s.length >> 1];
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const degrees = (cos) => (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
const breathe = () => new Promise((r) => setImmediate(r)); // keep the station answering during a long read

/** Pixel to viewing direction (x, y at depth 1) for COLMAP's plain and radial lenses; null for any other. */
export function rayOf(cam) {
  const p = cam && cam.params;
  if (!p) return null;
  let fx, fy, cx, cy, k1 = 0, k2 = 0, p1 = 0, p2 = 0;
  if (cam.model === 'PINHOLE') [fx, fy, cx, cy] = p;
  else if (cam.model === 'SIMPLE_PINHOLE') [fx, cx, cy] = p;
  else if (cam.model === 'SIMPLE_RADIAL') [fx, cx, cy, k1] = p;
  else if (cam.model === 'RADIAL') [fx, cx, cy, k1, k2] = p;
  else if (cam.model === 'OPENCV') [fx, fy, cx, cy, k1, k2, p1, p2] = p;
  else return null;
  if (fy == null) fy = fx;
  if (!(fx > 0 && fy > 0)) return null;
  const bent = k1 || k2 || p1 || p2;
  const ray = (x, y) => {
    const X = (x - cx) / fx, Y = (y - cy) / fy;
    if (!bent) return [X, Y];
    // Undo the bending: a few rounds of taking off what the lens adds at the current guess.
    let u = X, v = Y;
    for (let k = 0; k < 8; k++) {
      const r2 = u * u + v * v, g = r2 * (k1 + k2 * r2);
      const du = u * g + 2 * p1 * u * v + p2 * (r2 + 2 * u * u), dv = v * g + 2 * p2 * u * v + p1 * (r2 + 2 * v * v);
      u = X - du;
      v = Y - dv;
    }
    return [u, v];
  };
  ray.f = (fx + fy) / 2;
  return ray;
}

/** A phone's AR pose (column-major camera-to-world, OpenGL axes) as COLMAP has cameras: x right, y down, z ahead. */
const arCamera = (m) => ({ R: [0, 1, 2].map((i) => [m[i], -m[4 + i], -m[8 + i]]), C: [m[12], m[13], m[14]] });

// ---- The match database
const PAIR = 2147483647n; // COLMAP's pair id: image_id1 × this + image_id2
const LENSES = ['SIMPLE_PINHOLE', 'PINHOLE', 'SIMPLE_RADIAL', 'RADIAL', 'OPENCV'];
const floats = (T, b) => new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

/** Each photo's features as viewing directions (x, y at depth 1), read once and kept. */
function featureRays(d, rays) {
  const q = d.prepare('select rows, cols, data from keypoints where image_id = ?'), kept = new Map();
  return (id) => {
    let out = kept.get(id);
    if (out) return out;
    const r = q.get(id), ray = rays.get(id);
    out = new Float32Array(r && r.data ? r.rows * 2 : 0);
    const f = out.length ? floats(Float32Array, r.data) : null;
    for (let k = 0; k < out.length / 2; k++) {
      const [u, v] = ray(f[k * r.cols], f[k * r.cols + 1]);
      out[k * 2] = u;
      out[k * 2 + 1] = v;
    }
    kept.set(id, out);
    return out;
  };
}

/** A row of matches: {pid, a, b, n, at(k) → the k-th match's two feature numbers}. */
function pairOf(r) {
  const id = BigInt(r.pair_id), m = Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  return { pid: r.pair_id, a: Number(id / PAIR), b: Number(id % PAIR), n: r.rows, at: (k) => [m.readUInt32LE(k * 8), m.readUInt32LE(k * 8 + 4)] };
}

/** Every pair of photos with at least `min` verified matches. */
function* verifiedPairs(d, min) {
  for (const r of d.prepare('select cast(pair_id as text) pair_id, rows, data from two_view_geometries where rows >= ?').iterate(min)) if (r.data) yield pairOf(r);
}

/** The same among a few photos (their numbers in the database). */
function* pairsAmong(d, ids, min) {
  const q = d.prepare('select cast(pair_id as text) pair_id, rows, data from two_view_geometries where pair_id = ? and rows >= ?'), v = [...ids].sort((a, b) => a - b);
  for (let i = 0; i < v.length; i++) for (let j = i + 1; j < v.length; j++) {
    const r = q.get(BigInt(v[i]) * PAIR + BigInt(v[j]), min);
    if (r && r.data) yield pairOf(r);
  }
}

/**
 * Can two photos, taken from where `cams` has them, have seen the same things? Each match gives two lines of sight,
 * which should meet. Looking along a hallway's wall, any two identical doors give lines that meet too, only much too
 * far away. So photos taken within seconds of each other first say how far each feature is (learn), and the lines
 * have to meet about there (across): within `slack` times nearer or farther. (By the phone a distance can be well
 * off, with two photos 30 cm apart and tracking good to a few centimetres; by a solve it's right to a few percent.)
 * @param {Map<number, {R, C, part, i}>} cams by photo number: turn and place, and the i-th photo of which part
 */
function sights(d, cams, rays, { near = 12, depth = 40, sample = 60, slack = 1.7 } = {}) {
  const features = featureRays(d, rays), range = new Map();
  const reach = (r) => (r ? [r / slack, r * slack] : [0.2, depth]);
  // Where a match's two lines come nearest each other (s and t metres along them), and how near.
  const meet = (A, B, fa, fb, w, i, j, da = 0, db = 0) => {
    const line = (cam, f, k) => {
      const x = f[k * 2], y = f[k * 2 + 1], n = 1 / Math.hypot(x, y, 1);
      return cam.R.map((r) => (r[0] * x + r[1] * y + r[2]) * n);
    };
    const u = line(A, fa, i), v = line(B, fb, j), c = dot(u, v), uw = dot(u, w), vw = dot(v, w), [s0, s1] = reach(da), [t0, t1] = reach(db);
    const at = (s, t) => ({ c, s, t, gap: Math.hypot(w[0] + t * v[0] - s * u[0], w[1] + t * v[1] - s * u[1], w[2] + t * v[2] - s * u[2]) });
    const n = 1 - c * c, s = (uw - c * vw) / n, t = (c * uw - vw) / n;
    if (n > 1e-9 && s >= s0 && s <= s1 && t >= t0 && t <= t1) return at(s, t);
    // Not where both may be: nearest with one of the two at the end of its reach.
    let best = null;
    for (const q of [s0, s1]) { const m = at(q, Math.max(t0, Math.min(t1, q * c - vw))); if (!best || m.gap < best.gap) best = m; }
    for (const q of [t0, t1]) { const m = at(Math.max(s0, Math.min(s1, uw + q * c)), q); if (m.gap < best.gap) best = m; }
    return best;
  };
  // Per feature: its distance, and how wide apart the two photos that gave it saw it (the widest wins).
  const rangeOf = (id) => {
    const n = features(id).length / 2;
    return range.get(id) || range.set(id, { cos: new Float32Array(n).fill(0.9994), at: new Float32Array(n) }).get(id);
  };
  return {
    learn(p) {
      const A = cams.get(p.a), B = cams.get(p.b);
      if (!A || !B || A.part !== B.part || Math.abs(A.i - B.i) > near) return;
      const w = minus(B.C, A.C);
      if (Math.hypot(...w) < 0.05) return;
      const fa = features(p.a), fb = features(p.b), seen = [];
      for (let k = 0; k < p.n; k++) {
        const [i, j] = p.at(k);
        seen.push({ i, j, ...meet(A, B, fa, fb, w, i, j) });
      }
      if (median(seen.map((m) => m.gap)) > 0.2) return; // (neighbours can match a look-alike too)
      const ra = rangeOf(p.a), rb = rangeOf(p.b);
      for (const m of seen) {
        if (m.gap > 0.2 + 0.05 * m.s) continue;
        if (m.c < ra.cos[m.i]) [ra.cos[m.i], ra.at[m.i]] = [m.c, m.s];
        if (m.c < rb.cos[m.j]) [rb.cos[m.j], rb.at[m.j]] = [m.c, m.t];
      }
    },
    /** For a pair: how far the lines of sight pass each other (m), and how far apart they point (degrees). */
    across(p) {
      const A = cams.get(p.a), B = cams.get(p.b), fa = features(p.a), fb = features(p.b), w = minus(B.C, A.C);
      const ra = range.get(p.a), rb = range.get(p.b), cos = [], off = [];
      for (let k = 0, step = Math.max(1, Math.floor(p.n / sample)); k < p.n; k += step) {
        const [i, j] = p.at(k), m = meet(A, B, fa, fb, w, i, j, ra ? ra.at[i] : 0, rb ? rb.at[j] : 0);
        cos.push(m.c);
        off.push(m.gap);
      }
      return { off: median(off), turn: degrees(median(cos)) };
    },
  };
}

/**
 * Takes out matches between photos that, by the phone, can't have seen the same thing. Look-alike spots (the two ends
 * of a lobby, a row of identical doors) match each other as well as real views do, and a solve from the photos alone
 * can fold the place onto itself to please them. In "Lobby" (Nov 2026) over half of all matched pairs were
 * look-alikes, and the solve had the room turned by 180° half way through; without them it came out right.
 * The lines of sight may pass each other by as much as tracking drifts over the scan. And one surface is only matched
 * from roughly one side, so they can't look at it from opposite directions (floors and ceilings, from up to about
 * 120° apart). Photos aren't compared across parts of a scan with their own AR coordinates, or across a leap, and
 * not at all when their lens isn't known.
 * @param {string} dbFile the COLMAP database, matched and not yet solved (changed in place)
 * @param {Array<Array<{name, pose: number[], t?: number}>>} phone its poses, one list per set of AR coordinates
 * @param {{cuts?: string[], most?: number}} [o] cuts: photos taken while the phone is known to have slid (neither they
 *   nor the photos before and after are compared); most: the farthest apart lines of sight may pass (m)
 * @returns {Promise<{dropped: object[], of: number, strong: number, limit: number}|null>} dropped: the rows taken out
 *   (see putBack); of: the pairs compared, strong: those with 40 matches or more; limit: the distance used (m)
 */
export async function dropLookAlikes(dbFile, phone, o = {}) {
  const r = await lookAlikes(dbFile, phone, o);
  if (!r) return null;
  const out = r.pairs.filter((p) => p.out), dropped = [];
  if (out.length) {
    const { DatabaseSync } = await import('node:sqlite');
    const d = new DatabaseSync(dbFile);
    try {
      const row = d.prepare('select * from two_view_geometries where pair_id = ?'), del = d.prepare('delete from two_view_geometries where pair_id = ?');
      d.exec('begin');
      for (const p of out) {
        dropped.push(row.get(BigInt(p.pid)));
        del.run(BigInt(p.pid));
      }
      d.exec('commit');
    } finally {
      d.close();
    }
  }
  return { dropped, of: r.pairs.length, strong: r.pairs.filter((p) => p.n >= 40).length, limit: r.limit };
}

/** Puts matches dropLookAlikes took out back into the database. */
export async function putBack(dbFile, rows) {
  if (!rows.length) return;
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(dbFile), cols = Object.keys(rows[0]);
  try {
    const add = d.prepare(`insert or replace into two_view_geometries (${cols.join(', ')}) values (${cols.map(() => '?').join(', ')})`);
    d.exec('begin');
    for (const r of rows) add.run(...cols.map((c) => r[c]));
    d.exec('commit');
  } finally {
    d.close();
  }
}

/**
 * The phone's poses in the order they were taken, cut where tracking leapt: over a metre from one photo to the next,
 * faster than 1.5 m/s. (In the club's 16 scans of autumn 2026 only four steps were that fast, up to 5.2 m in 2.9 s.)
 * Poses before and after a leap say nothing about each other.
 */
function stretches(parts, cuts = []) {
  const all = [], at = new Set(cuts);
  for (const part of parts) {
    let last = null;
    for (const f of part.filter((x) => x.pose).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const step = last ? Math.hypot(...[12, 13, 14].map((k) => f.pose[k] - last.pose[k])) : Infinity;
      if (at.has(f.name) || (step > 1 && step / Math.max(0.2, last ? f.t - last.t || 1 : 1) > 1.5)) all.push([]);
      all[all.length - 1].push(f);
      last = f;
    }
  }
  return all;
}

/** Every matched pair of photos with AR poses, and whether the phone rules it out (see dropLookAlikes). */
export async function lookAlikes(dbFile, phone, { cuts, most = 6, least = 2, turned = 120, minMatches = 15 } = {}) {
  if (!existsSync(dbFile)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(dbFile, { readOnly: true });
  try {
    // (Not a lens COLMAP had to guess, for photos that came without one: the lines of sight would be off.)
    const lens = new Map(d.prepare('select * from cameras').all().filter((r) => r.prior_focal_length !== 0)
      .map((r) => [r.camera_id, rayOf({ model: LENSES[r.model], params: r.params && [...floats(Float64Array, r.params)] })]));
    const pose = new Map(), rays = new Map(), cams = new Map();
    stretches(phone, cuts).forEach((s, part) => s.forEach((f, i) => pose.set(f.name, { ...arCamera(f.pose), part, i })));
    for (const r of d.prepare('select image_id, name, camera_id from images').all()) {
      if (!pose.has(r.name) || !lens.get(r.camera_id)) continue;
      cams.set(r.image_id, pose.get(r.name));
      rays.set(r.image_id, lens.get(r.camera_id));
    }
    const s = sights(d, cams, rays), pairs = [];
    let done = 0;
    for (const p of verifiedPairs(d, minMatches)) {
      s.learn(p);
      if (++done % 1000 === 0) await breathe();
    }
    for (const p of verifiedPairs(d, minMatches)) {
      const A = cams.get(p.a), B = cams.get(p.b);
      if (!A || !B || A.part !== B.part) continue;
      pairs.push({ pid: p.pid, n: p.n, apart: Math.abs(A.i - B.i), ...s.across(p) });
      if (++done % 1000 === 0) await breathe();
    }
    // What the phone's drift comes to in this scan: strong matches between photos far apart in it are mostly real.
    const usual = median(pairs.filter((p) => p.n >= 80 && p.apart > 30 && p.turn < 60).map((p) => p.off)) || 0;
    const limit = Math.min(most, Math.max(least, 6 * usual));
    for (const p of pairs) p.out = p.turn > turned || p.off > limit;
    return { pairs, limit, usual };
  } finally {
    d.close();
  }
}

/**
 * How far a pair's matched features miss, in pixels. Two photos' cameras say on which line of the other photo a
 * feature must lie; the miss is its distance from that line, the median over the pair's matches. No 3-D points are
 * involved, so a solve can't hide a second copy of the room. Null when either photo isn't in the model.
 * @returns {(p) => number|null} for verifiedPairs' pairs
 */
function misser(d, model, sample = 100) {
  const lens = new Map([...model.cameras].map(([id, cam]) => [id, rayOf(cam)]));
  const ids = new Map(d.prepare('select image_id, name from images').all().map((r) => [r.name, r.image_id])), cams = new Map(), rays = new Map();
  for (const im of model.images) {
    const id = ids.get(im.name), ray = lens.get(im.cameraId);
    if (id == null || !ray) continue;
    cams.set(id, { R: [im.right, im.up.map((v) => -v), im.fwd], C: im.C });
    rays.set(id, ray);
  }
  const features = featureRays(d, rays), e = [];
  return (p) => {
    const A = cams.get(p.a), B = cams.get(p.b);
    if (!A || !B) return null;
    // The essential matrix of the two cameras, [t]x R: R and t take A's coordinates into B's.
    const t = B.R.map((w) => dot(w, minus(A.C, B.C)));
    if (Math.hypot(...t) < 1e-9) return null;
    const R = B.R.map((w) => A.R.map((q) => dot(w, q)));
    const E = [0, 1, 2].map((j) => [t[1] * R[2][j] - t[2] * R[1][j], t[2] * R[0][j] - t[0] * R[2][j], t[0] * R[1][j] - t[1] * R[0][j]]); // by columns
    const fa = features(p.a), fb = features(p.b), f = (rays.get(p.a).f + rays.get(p.b).f) / 2;
    e.length = 0;
    for (let k = 0, step = Math.max(1, Math.floor(p.n / sample)); k < p.n; k += step) {
      const [i, j] = p.at(k), x = [fa[i * 2], fa[i * 2 + 1], 1], y = [fb[j * 2], fb[j * 2 + 1], 1];
      const l = [0, 1, 2].map((r) => E[0][r] * x[0] + E[1][r] * x[1] + E[2][r]), m = [dot(E[0], y), dot(E[1], y)];
      const n = l[0] * l[0] + l[1] * l[1] + m[0] * m[0] + m[1] * m[1];
      if (n > 0) e.push((Math.abs(dot(l, y)) / Math.sqrt(n)) * Math.SQRT2 * f);
    }
    return median(e);
  };
}

/**
 * How far each photo's matched features miss: the median over its pairs (see misser).
 * @param {string} dbFile
 * @param {{cameras: Map, images: object[]}} model readModel's
 * @returns {Promise<Map<string, {miss: number|null, pairs: number}>|null>} by photo; pairs with fewer than `minMatches` don't count
 */
export async function photoMisses(dbFile, model, { minMatches = 80 } = {}) {
  if (!existsSync(dbFile)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const missOf = misser(d, model), by = new Map(d.prepare('select image_id from images').all().map((r) => [r.image_id, []]));
    let done = 0;
    for (const p of verifiedPairs(d, minMatches)) {
      const miss = missOf(p);
      if (miss != null) for (const id of [p.a, p.b]) by.get(id).push(miss);
      if (++done % 2000 === 0) await breathe();
    }
    const ids = new Map(d.prepare('select image_id, name from images').all().map((r) => [r.name, r.image_id]));
    return new Map(model.images.map((im) => {
      const v = by.get(ids.get(im.name)) || [];
      return [im.name, { miss: median(v), pairs: v.length }];
    }));
  } finally {
    d.close();
  }
}

// ---- Against the phone's movement
// How far apart (m) the lines of sight of real matches between neighbours may pass in a solve. In 16 good ones it was
// never over 0.005; across a tear or a slide put into them on purpose (1.5 to 5 m), never under 0.07.
const HOLDS = 0.03;

/** Where the phone's coordinates go in the model, by one photo: its turn and its two positions. */
function seenBy(f, im) {
  const a = arCamera(f.pose), M = [0, 1, 2].map((i) => [im.right[i], -im.up[i], im.fwd[i]]);
  return { name: f.name, t: f.t, from: a.C, to: im.C, T: M.map((r) => a.R.map((q) => dot(r, q))) };
}
const carry = (n, p) => n.T.map((r, i) => dot(r, minus(p, n.from)) + n.to[i]);
const turnBetween = (a, b) => {
  let tr = 0;
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) tr += a.T[i][j] * b.T[i][j];
  return degrees((tr - 1) / 2);
};
const middle = (v) => [0, 1, 2].map((k) => median(v.map((p) => p[k])));

/** The solve's size against the phone's (1 is right), by how far apart each has photos a few seconds from each other. */
const steps = (L) => L.flatMap((a, i) => [4, 6, 8].map((k) => L[i + k]).filter(Boolean).map((b) => [Math.hypot(...minus(a.from, b.from)), Math.hypot(...minus(a.to, b.to))]))
  .filter(([d]) => d > 0.3 && d < 4).map(([d, m]) => m / d);
/** The size of a stretch by its photos nearest a break (more of them when they hardly moved); null when that's too few. */
const sizeNear = (nearest) => {
  const r = [30, 100].map((n) => steps(nearest(n))).find((v) => v.length >= 5);
  return r ? median(r) : null;
};

/**
 * A solve against the phone's own movement, photo by photo in the order they were taken. Over the few seconds
 * between neighbours the phone is good to a few centimetres, whatever it drifts to over the scan.
 *  * strays: photos that don't sit where the ones just before them, nor those just after them, put them.
 *  * breaks: places where the solve and the phone part ways for good (over a metre, or 20°): the solve is folded or
 *    torn there.
 *  * slid: places where they do, and it's the phone that's wrong. It leapt (1.4 m in 0.7 s, in a real scan), or the
 *    photos taken around there fit together in the solve, link by link (`apart`), and it has the right size either
 *    side. (The size is what gives away a folded place whose photos all fit their neighbours: "Lobby" came out five
 *    times too big.)
 * @param {Array<{name, C, fwd, up, right}>} images the model's photos, in the phone's metres
 * @param {Array<Array<{name, pose: number[], t?: number}>>} parts the phone's poses, one list per set of AR coordinates
 * @param {(before: string[], after: string[]) => number} [apart] how far (m) the lines of sight of matches between
 *   these photos pass each other in the solve; Infinity when there are too few to say
 * @returns {{strays: Set<string>, breaks: object[], slid: object[], cut: Set<string>, size: number|null}} breaks and
 *   slid: {at (photo), dist (m), turn (degrees), photos (taken while they part)}; cut: the photos a break puts
 *   somewhere else than the biggest stretch without one; size: the whole solve's against the phone's
 */
export function againstPhone(images, parts, apart = () => Infinity) {
  const by = new Map(images.map((im) => [im.name, im])), strays = new Set(), breaks = [], slid = [], cut = new Set(), sizes = [];
  for (const part of parts) {
    const L = part.filter((f) => f.pose && by.has(f.name)).sort((a, b) => (a.name < b.name ? -1 : 1)).map((f, k) => ({ ...seenBy(f, by.get(f.name)), k }));
    for (const r of steps(L)) sizes.push(r);
    L.forEach((q, i) => {
      const sides = [L.slice(Math.max(0, i - 8), i), L.slice(i + 1, i + 9)].filter((s) => s.length >= 3);
      if (sides.length && !sides.some((s) => median(s.map((n) => Math.hypot(...minus(carry(n, q.from), q.to)))) < 0.3 && median(s.map((n) => turnBetween(n, q))) < 8)) strays.add(q.name);
    });
    // Where they part: the photos before a gap against those after it, strays aside. One for each such place, where
    // it's widest.
    const K = L.filter((q) => !strays.has(q.name)), at = [];
    let last = null;
    for (let i = 4; i + 4 <= K.length; i++) {
      const before = K.slice(Math.max(0, i - 6), i), after = K.slice(i, i + 6), p = K[i].from;
      const dist = Math.hypot(...minus(middle(before.map((n) => carry(n, p))), middle(after.map((n) => carry(n, p)))));
      const turn = median(before.map((b) => median(after.map((a) => turnBetween(a, b)))));
      if (dist < 1 && turn < 20) continue;
      if (last && i - last.to <= 6) {
        if (dist > last.dist) Object.assign(last, { i, at: K[i].name, dist });
        last.turn = Math.max(last.turn, turn);
        last.to = i;
      } else at.push((last = { i, from: i, to: i, at: K[i].name, dist, turn }));
    }
    const torn = at.filter(({ i, from, to, at, dist, turn }) => {
      let leapt = false;
      for (let k = Math.max(1, i - 5); k < Math.min(K.length, i + 6); k++) {
        const d = Math.hypot(...minus(K[k].from, K[k - 1].from)), dt = Math.max(0.2, K[k].t - K[k - 1].t || 1);
        if (d > 0.4 && d / dt > 1.5 && Math.hypot(...minus(K[k].to, K[k - 1].to)) < d) leapt = true;
      }
      const either = [(n) => K.slice(Math.max(0, i - n), i), (n) => K.slice(i, i + n)].map(sizeNear).filter((v) => v != null);
      let phone = leapt || (either.length > 0 && either.every((v) => v > 0.7 && v < 1.4));
      const names = (v) => v.map((q) => q.name), start = K[from - 1].k + 1, end = K[to].k;
      for (let k = start; phone && !leapt && k <= end; k++) phone = apart(names(L.slice(Math.max(0, k - 10), k)), names(L.slice(k, k + 10))) < HOLDS;
      (phone ? slid : breaks).push({ at, dist, turn, photos: names(L.slice(start, end + 1)) });
      return !phone;
    });
    // The stretches between breaks: those that agree with the biggest one are in place, the rest are cut off from it.
    if (torn.length) {
      const ends = [0, ...torn.map((b) => b.i), K.length], runs = ends.slice(1).map((e, k) => K.slice(ends[k], e)).filter((r) => r.length);
      const main = runs.reduce((a, b) => (b.length > a.length ? b : a)), m = main[main.length >> 1];
      for (const r of runs) {
        const q = r[r.length >> 1];
        if (r !== main && (Math.hypot(...minus(carry(m, q.from), q.to)) > 1 || turnBetween(m, q) > 20)) for (const x of r) cut.add(x.name);
      }
    }
  }
  return { strays, breaks, slid, cut, size: sizes.length >= 5 ? median(sizes) : null };
}

/**
 * Both witnesses on one solve.
 * @returns {Promise<{placed, out, strays: string[], breaks, slid, cut: string[], size, share}>} out: photos whose
 *   matches miss by over `maxMiss` px; strays: photos neither the phone's movement nor their matches support, and cut:
 *   the ones beyond a break (both to be left out); share: of all the scan's photos, how many are where they should be
 *   (none when the solve isn't even the right size: it's folded, or couldn't be lined up)
 */
export async function checkSolve(dbFile, modelDir, parts, total, { maxMiss = 1.5, minPairs = 3 } = {}) {
  const model = await readModel(modelDir, { points: false }), misses = (await photoMisses(dbFile, model)) || new Map();
  const known = (n) => (misses.get(n) || { pairs: 0 }).pairs >= minPairs, fits = (n) => known(n) && misses.get(n).miss <= maxMiss;
  const phone = againstPhone(model.images, parts, existsSync(dbFile) ? await linesApart(dbFile, model) : undefined);
  const strays = [...phone.strays].filter((n) => !fits(n)).sort(), cut = [...phone.cut].sort(), { breaks, slid, size } = phone;
  const gone = new Set([...strays, ...cut]), out = model.images.filter((im) => known(im.name) && !fits(im.name) && !gone.has(im.name)).length;
  const sound = size == null || (size > 0.75 && size < 1.33);
  return { placed: model.images.length, out, strays, breaks, slid, cut, size, share: sound ? (model.images.length - out - gone.size) / total : 0 };
}

/**
 * againstPhone's `apart` for a model: the matches between two groups of its photos, by the model's cameras. The
 * photos nearest to each other say it, since they overlap most. Between photos farther apart, look-alikes can outnumber
 * what's real: beside a menu board, a dozen pairs had 100 of them each, and the neighbours thousands of real matches.
 */
async function linesApart(dbFile, model) {
  const { DatabaseSync } = await import('node:sqlite');
  const by = new Map(model.images.map((im) => [im.name, im])), lens = new Map([...model.cameras].map(([id, cam]) => [id, rayOf(cam)]));
  return (before, after) => {
    const d = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const id = d.prepare('select image_id from images where name = ?'), cams = new Map(), rays = new Map();
      [...before, ...after].forEach((name, i) => {
        const im = by.get(name), r = id.get(name);
        if (!r || !lens.get(im.cameraId)) return;
        cams.set(r.image_id, { R: [0, 1, 2].map((k) => [im.right[k], -im.up[k], im.fwd[k]]), C: im.C, part: i < before.length ? 0 : 1, i });
        rays.set(r.image_id, lens.get(im.cameraId));
      });
      const s = sights(d, cams, rays, { slack: 1.2 }), links = [], heard = [];
      for (const p of pairsAmong(d, cams.keys(), 15)) {
        const A = cams.get(p.a), B = cams.get(p.b);
        s.learn(p);
        if (A.part !== B.part && p.n >= 40) links.push([Math.abs(A.i - B.i), p]);
      }
      let matches = 0;
      for (const [, p] of links.sort((x, y) => x[0] - y[0])) {
        if (matches >= 200) break;
        heard.push([s.across(p).off, p.n]);
        matches += p.n;
      }
      if (matches < 80) return Infinity;
      let sum = 0; // the median over their matches
      return heard.sort((x, y) => x[0] - y[0]).find(([, n]) => (sum += n) >= matches / 2)[0];
    } finally {
      d.close();
    }
  };
}
