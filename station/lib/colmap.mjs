// Camera reconstruction with COLMAP (GPU SIFT + matching).
//  * A scan:  solved from its photos with COLMAP's global mapper, moved into the phone's AR coordinates, and checked
//             against the phone's own movement (solvecheck.mjs). When too many photos end up out of place, the AR
//             poses are tried as the starting cameras instead (posedReconstruction), and the better solve is used.
//  * Club photos: AR poses as the starting cameras; COLMAP triangulates points, places the other photos and refines
//             the poses (bundle adjustment).
//  * No AR poses: COLMAP's global mapper alone.
// Produces <out>/sparse/0 with PINHOLE cameras plus an images folder, ready for splat training.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { run, capture } from './run.mjs';
import { quatFromRotation } from '../../app/js/core/math.js';
import { checkSolve, dropLookAlikes, putBack } from './solvecheck.mjs';

/**
 * Where to start a viewer: the first photo's position/direction, plus the average "up" of all
 * cameras (robust world-up for both AR-posed and COLMAP-solved scenes).
 */
export async function viewHint(colmap, modelDir, tmpDir) {
  // Both the walk map and the building view read the training model directly. Convert only as a
  // fallback for an unfamiliar binary format. A full text copy can cost hundreds of MB per job.
  const { readModel } = await import('./colmapmodel.mjs');
  let model;
  try {
    model = await readModel(modelDir, { points: false });
  } catch {
    mkdirSync(tmpDir, { recursive: true });
    await run(colmap, ['model_converter', '--input_path', modelDir, '--output_path', tmpDir, '--output_type', 'TXT']);
    model = await readModel(tmpDir, { points: false });
  }
  const cams = model.images; // readModel returns them in name order.
  if (!cams.length) return null;
  const up = [0, 0, 0];
  const center = [0, 0, 0];
  for (const c of cams) for (let k = 0; k < 3; k++) {
    if (!c.name.startsWith('up/')) up[k] += c.up[k]; // a 360 frame's upward view is turned on its back
    center[k] += c.C[k] / cams.length;
  }
  const n = Math.hypot(...up) || 1;
  const first = cams[0];
  const r = (v) => v.map((x) => Math.round(x * 1000) / 1000);
  return {
    position: r(first.C),
    lookAt: r(first.C.map((v, k) => v + first.fwd[k] * 1.5)),
    up: r(up.map((v) => v / n)),
    center: r(center),
  };
}

/** Parse `colmap model_analyzer` output into numbers. */
export async function modelStats(colmap, modelDir) {
  try {
    const { stdout, stderr } = await capture(colmap, ['model_analyzer', '--path', modelDir], {
      env: { ...process.env, QT_PLUGIN_PATH: colmap.replace(/\\bin\\colmap\.exe$/i, '\\plugins') },
    });
    const s = stdout + stderr;
    const num = (re) => {
      const m = re.exec(s);
      return m ? parseFloat(m[1]) : 0;
    };
    return {
      images: num(/Registered images:\s*([\d.]+)/),
      points: num(/Points:\s*([\d.]+)/),
      observations: num(/Observations:\s*([\d.]+)/),
      reprojError: num(/Mean reprojection error:\s*([\d.]+)/),
    };
  } catch {
    return { images: 0, points: 0, observations: 0, reprojError: 0 };
  }
}

const isModel = (d) => existsSync(join(d, 'cameras.bin')) || existsSync(join(d, 'cameras.txt'));

/**
 * Run a step that can be carried on after it stops by chance, up to `tries` times in all. COLMAP 4.2's matcher
 * now and then ends on a check of its own while verifying a pair ("Check failed: cam_rays1_with_jac.size() >=
 * kMinNumSamples (4 vs. 5)"): its sampling is random, and the same photos pass the next time. The pairs matched
 * so far are in the database and aren't matched again (a second run over a finished database takes under a
 * second), so another go carries on from where it stopped.
 * @param {(attempt: number) => Promise<any>} step
 * @param {{tries?: number, onRetry?: (error: Error, attempt: number) => void}} [o]
 */
export async function withRetries(step, { tries = 3, onRetry = () => {} } = {}) {
  for (let k = 1; ; k++) {
    try {
      return await step(k);
    } catch (e) {
      if (e.cancelled || k >= tries) throw e;
      onRetry(e, k);
    }
  }
}

/** Why a COLMAP step stopped, in a few words: its "Check failed" line (without the log prefix), or its exit code. */
export function whyStopped(e) {
  const line = (e.tail || []).slice().reverse().find((l) => /Check failed|^E\d{8} /.test(l));
  if (line) return line.replace(/^[A-Z]\d{8} [\d:.]+\s+\d+ \S+\]\s*/, '').trim().slice(0, 140);
  return String(e.message || e).split('\n')[0].slice(0, 140);
}

/** Photos in a folder, including one level of subfolders (the views cut from 360 video). */
export function countImages(dir) {
  let n = 0;
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    if (f.isDirectory()) n += readdirSync(join(dir, f.name)).filter((x) => /\.(jpe?g|png)$/i.test(x)).length;
    else if (/\.(jpe?g|png)$/i.test(f.name)) n++;
  }
  return n;
}

/** The sub-model with the most registered images in a mapper output folder. */
export async function largestModel(colmap, dir) {
  if (!existsSync(dir)) return null;
  let best = null;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (!statSync(p).isDirectory() || !isModel(p)) continue;
    const st = await modelStats(colmap, p);
    if (!best || st.images > best.stats.images) best = { path: p, stats: st };
  }
  return best;
}

/**
 * Pairs to match, chosen from AR poses: temporal neighbours plus spatial neighbours that look in
 * a similar direction (catches loop closures between laps). A close-up (a frame with `look`, the point it's a
 * close-up of: SplatScout 2.9) is also paired with the photos that saw that point from farther away, nearest
 * first: its spatial neighbours are mostly its own close-up's photos, and matched only to those, the sharp detail
 * could settle a little off the rest of the scan and ghost. Returns "a.jpg b.jpg" lines.
 */
export function posePairs(frames, { temporal = 10, spatial = 25, maxAngleDeg = 70, looks = 15 } = {}) {
  const n = frames.length;
  const pos = frames.map((f) => [f.pose[12], f.pose[13], f.pose[14]]);
  const fwd = frames.map((f) => [-f.pose[8], -f.pose[9], -f.pose[10]]);
  const cosMax = Math.cos((maxAngleDeg * Math.PI) / 180);
  const set = new Set();
  const add = (i, j) => {
    if (i === j) return;
    const a = Math.min(i, j), b = Math.max(i, j);
    set.add(a * 100000 + b);
  };
  for (let i = 0; i < n; i++) {
    for (let k = 1; k <= temporal && i + k < n; k++) add(i, i + k);
    const cands = [];
    for (let j = 0; j < n; j++) {
      if (Math.abs(i - j) <= temporal) continue;
      const c = fwd[i][0] * fwd[j][0] + fwd[i][1] * fwd[j][1] + fwd[i][2] * fwd[j][2];
      if (c < cosMax) continue;
      const d = Math.hypot(pos[i][0] - pos[j][0], pos[i][1] - pos[j][1], pos[i][2] - pos[j][2]);
      cands.push([d + (1 - c) * 2, j]);
    }
    cands.sort((a, b) => a[0] - b[0]);
    for (const [, j] of cands.slice(0, spatial)) add(i, j);
  }
  const cosSees = Math.cos((25 * Math.PI) / 180);
  for (let i = 0; i < n; i++) {
    const L = frames[i].look;
    if (!L) continue;
    const seen = [];
    for (let j = 0; j < n; j++) {
      if (j === i || frames[j].look === L) continue; // its own close-up's photos pair up in time
      const v = [L[0] - pos[j][0], L[1] - pos[j][1], L[2] - pos[j][2]], d = Math.hypot(v[0], v[1], v[2]);
      if (d < 0.3 || d > 6) continue;
      // Within 25° of where that photo was aimed: the point is in it.
      if ((v[0] * fwd[j][0] + v[1] * fwd[j][1] + v[2] * fwd[j][2]) / d < cosSees) continue;
      seen.push([d, j]);
    }
    seen.sort((a, b) => a[0] - b[0]);
    for (const [, j] of seen.slice(0, looks)) add(i, j);
  }
  return [...set].map((k) => `${frames[Math.floor(k / 100000)].name} ${frames[k % 100000].name}`);
}

/**
 * Pairs to match from AR poses. Photos without poses still need matches for image_registrator. Match them
 * in capture order, including over the edges of a tracking gap. For a large unposed set (e.g. another
 * outing), also match across the two sets as if they were separate captures being merged.
 * @param {Array<{name, pose}>} frames the photos with an AR pose
 * @param {string[]} names every photo
 */
export function posedPairs(frames, names) {
  const posed = new Set(frames.map((f) => f.name));
  const order = names.slice().sort(); // numbered photos; directory order isn't guaranteed
  const rest = order.filter((n) => !posed.has(n));
  if (!rest.length) return posePairs(frames);
  const pairs = new Set(rest.length <= names.length * 0.1
    ? posePairs(frames)
    : mergePairs([{ names: frames.map((f) => f.name), frames }, { names: rest }]));
  const anchors = order.filter((name) => posed.has(name));
  let before = 0;
  for (const [i, name] of order.entries()) {
    if (posed.has(name)) {
      before++;
      continue;
    }
    // Up to ten neighbours each way, plus the nearest four posed photos each way even in a long gap.
    // Use mergePairs' ordering so a pair counts once whichever end first included the other.
    const add = (other) => {
      if (name !== other) pairs.add(name < other ? `${name} ${other}` : `${other} ${name}`);
    };
    order.slice(Math.max(0, i - 10), i + 11).forEach(add);
    anchors.slice(Math.max(0, before - 4), before + 4).forEach(add);
  }
  return [...pairs];
}

// COLMAP's camera models by the number its database stores, and an undistorted lens (fx, fy, cx, cy) in each.
const CAMERA_MODEL = ['SIMPLE_PINHOLE', 'PINHOLE', 'SIMPLE_RADIAL', 'RADIAL', 'OPENCV'];
const lensAs = (model, [fx, fy, cx, cy]) => {
  const f = (fx + fy) / 2;
  return { SIMPLE_PINHOLE: [f, cx, cy], PINHOLE: [fx, fy, cx, cy], SIMPLE_RADIAL: [f, cx, cy, 0], RADIAL: [f, cx, cy, 0, 0], OPENCV: [fx, fy, cx, cy, 0, 0, 0, 0] }[model] || null;
};

/**
 * The AR pose model under COLMAP's own numbering. point_triangulator needs each image in it under the id the
 * database gave that photo, with the database's camera, rig and frame ids too: any other numbering stops it
 * with "Check failed: existing_frame.DataIds() == frame.DataIds()". The phone numbers its model 1, 2, 3 … over
 * the photos it has poses for, which matches only while every photo has one. Each camera must also be the
 * database's kind of camera ("Check failed: existing_camera.model_id == camera.model_id"): when the photos'
 * lenses differ, the database gives every photo its own SIMPLE_RADIAL camera, so the AR lens is written that
 * way, with no distortion. Photos the database doesn't have, or has at another size, are left out.
 * @param {{cameras: string, images: string}} model the model's cameras.txt and images.txt
 * @param {Array<{image_id: number, name: string, camera_id: number, camera_model?: number, width?: number, height?: number, frame_id?: number, rig_id?: number}>} rows the database's images
 * @returns {{cameras: string, images: string, rigs: string, frames: string, points3D: string, kept: number, dropped: number}}
 */
export function renumberModel(model, rows) {
  const byName = new Map(rows.map((r) => [r.name, r]));
  const camLine = new Map();
  for (const l of model.cameras.split(/\r?\n/)) {
    const p = l.trim().split(/\s+/);
    if (l.startsWith('#') || p.length < 5) continue;
    camLine.set(p[0], p.slice(1)); // MODEL WIDTH HEIGHT PARAMS…
  }
  /** The model's camera as the database's camera of this photo, or null when it can't be. */
  const asDatabase = (c, db) => {
    if (db.camera_model == null) return c.join(' '); // (a database we couldn't read cameras from: as it is)
    const kind = CAMERA_MODEL[db.camera_model];
    if (!kind || +c[1] !== db.width || +c[2] !== db.height) return null;
    if (kind === c[0]) return c.join(' ');
    const params = c[0] === 'PINHOLE' ? lensAs(kind, c.slice(3, 7).map(Number)) : null;
    return params ? [kind, c[1], c[2], ...params.map((v) => +v.toFixed(6))].join(' ') : null;
  };
  const lines = model.images.split(/\r?\n/).filter((l) => !l.startsWith('#'));
  const cams = new Map(), rigs = new Map();
  let images = '', frames = '', kept = 0, dropped = 0;
  for (let i = 0; i < lines.length; i += 2) {
    const p = lines[i].trim().split(/\s+/);
    if (p.length < 10) continue;
    const name = p.slice(9).join(' '), db = byName.get(name), cam = camLine.get(p[8]) && db && asDatabase(camLine.get(p[8]), db);
    if (!db || !cam) {
      dropped++;
      continue;
    }
    const camId = db.camera_id, rigId = db.rig_id ?? camId, frameId = db.frame_id ?? db.image_id, qt = p.slice(1, 8).join(' ');
    if (!cams.has(camId)) cams.set(camId, cam);
    rigs.set(rigId, camId);
    images += `${db.image_id} ${qt} ${camId} ${name}\n\n`;
    frames += `${frameId} ${rigId} ${qt} 1 CAMERA ${camId} ${db.image_id}\n`;
    kept++;
  }
  return {
    cameras: '# Camera list with one line of data per camera:\n#   CAMERA_ID, MODEL, WIDTH, HEIGHT, PARAMS[]\n' + [...cams].map(([id, l]) => `${id} ${l}\n`).join(''),
    images: '# Image list with two lines of data per image:\n#   IMAGE_ID, QW, QX, QY, QZ, TX, TY, TZ, CAMERA_ID, NAME\n#   POINTS2D[] as (X, Y, POINT3D_ID)\n' + images,
    rigs: '# Rig calib list with one line of data per calib:\n#   RIG_ID, NUM_SENSORS, REF_SENSOR_TYPE, REF_SENSOR_ID, SENSORS[]\n' + [...rigs].map(([id, cam]) => `${id} 1 CAMERA ${cam}\n`).join(''),
    frames: '# Frame list with one line of data per frame:\n#   FRAME_ID, RIG_ID, RIG_FROM_WORLD[QW, QX, QY, QZ, TX, TY, TZ], NUM_DATA_IDS, DATA_IDS[]\n' + frames,
    points3D: '# 3D point list with one line of data per point:\n#   POINT3D_ID, X, Y, Z, R, G, B, ERROR, TRACK[] as (IMAGE_ID, POINT2D_IDX)\n',
    kept, dropped,
  };
}

/** A COLMAP text model's photos: name, pose (qw qx qy qz tx ty tz) and how many 3-D points each sees. */
export function imagesFromText(text) {
  const lines = text.split(/\r?\n/).filter((l) => !l.startsWith('#')), out = [];
  for (let i = 0; i < lines.length; i += 2) {
    const p = lines[i].trim().split(/\s+/);
    if (p.length < 10) continue;
    const pts = (lines[i + 1] || '').trim().split(/\s+/);
    let seen = 0;
    for (let k = 2; k < pts.length; k += 3) if (pts[k] !== '-1') seen++;
    out.push({ name: p.slice(9).join(' '), qt: p.slice(1, 8).map(Number), seen });
  }
  return out;
}

/** The same from a model folder, binary (what COLMAP writes) or text. */
export function modelImages(dir) {
  const bin = join(dir, 'images.bin');
  if (!existsSync(bin)) return imagesFromText(readFileSync(join(dir, 'images.txt'), 'utf8'));
  const b = readFileSync(bin), out = [];
  let o = 8;
  for (let i = 0, n = Number(b.readBigUInt64LE(0)); i < n && o < b.length; i++) {
    o += 4; // image id
    const qt = [];
    for (let k = 0; k < 7; k++, o += 8) qt.push(b.readDoubleLE(o));
    o += 4; // camera id
    const end = b.indexOf(0, o);
    const name = b.toString('utf8', o, end);
    o = end + 1;
    const np = Number(b.readBigUInt64LE(o));
    o += 8;
    let seen = 0;
    // Each 2-D point: x, y, then its 3-D point's id (all ones when it has none).
    for (let k = 0; k < np; k++, o += 24) if (b.readUInt32LE(o + 16) !== 0xffffffff || b.readUInt32LE(o + 20) !== 0xffffffff) seen++;
    out.push({ name, qt, seen });
  }
  return out;
}

/**
 * AR-posed photos the adjustment couldn't hold where AR tracking had them: moved over `far` metres from their AR
 * position while seeing under `few` points. (Plenty of points and moved: COLMAP correcting the tracking's drift,
 * which is kept. Few points and moved a little: still fine.)
 * @param {Array<{name: string, qt: number[], seen: number}>} images the adjusted model's photos (in the AR frame)
 * @param {Array<{name: string, pose: number[]}>} frames the AR poses
 * @returns {string[]} the photos' names
 */
export function strayedFromAR(images, frames, { far = 1, few = 50 } = {}) {
  const ar = new Map(frames.map((f) => [f.name, [f.pose[12], f.pose[13], f.pose[14]]]));
  const out = [];
  for (const { name, qt, seen } of images) {
    const a = ar.get(name);
    if (!a || seen >= few) continue;
    const [qw, qx, qy, qz, tx, ty, tz] = qt;
    const R = [
      [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
      [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
      [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
    ];
    const C = [0, 1, 2].map((j) => -(R[0][j] * tx + R[1][j] * ty + R[2][j] * tz));
    if (Math.hypot(a[0] - C[0], a[1] - C[1], a[2] - C[2]) > far) out.push(name);
  }
  return out;
}

/**
 * Whether a model agrees with the matches it was made from, for photos taken far apart in the capture: of the
 * verified feature matches between two photos that are both in the model, the share that ended up as one and the
 * same 3-D point. Photos taken together (`near`) for comparison. A solve from AR poses can come apart lap by lap:
 * tracking drifts by a few centimetres and a degree or two between laps, triangulation then can't join a lap's
 * view of a wall to another's, so each lap makes its own copy of the room, and the model looks fine (every point
 * sits on its own lap's photos to half a pixel) while the splat trained on it ghosts and smears. In a real scan
 * ("Tezt7", 409 photos in four laps) 1.4% of the far pairs' matches were shared (55% near); solved from the
 * photos instead, 95%.
 * A solve can also come apart for one stretch of a capture only: tracking drifted for a few minutes while the phone
 * was close to things, the app then put it right, and those minutes made their own copy of what they saw. Averaged
 * over the whole capture that hides. In "Shake smart" (1,315 photos, Dec 2026) 23% of the far pairs' matches were
 * shared (62% near), yet photos 0401-0500 shared under 1% with photos taken minutes before or after them, and the
 * splat showed its poster's text twice. So the capture is also cut into stretches of `part` photos, starting every
 * half stretch (each photo is in two, so a bad stretch isn't split between two), and the stretch whose far pairs
 * share least comes back as `part`.
 * @param {string} dbFile the COLMAP database the model was made from
 * @param {string} modelDir a binary model (images.bin); a text one gives null
 * @param {{far?: number, near?: number, minInliers?: number, part?: number, partPairs?: number}} [o] photos at least
 *   `far` apart in capture order (by name) count as far, `near` or fewer as near; pairs with fewer verified matches
 *   than `minInliers` don't count; a stretch is `part` photos, and counts with at least `partPairs` far pairs
 * @returns {Promise<{far: number, near: number, farPairs: number, nearPairs: number,
 *   part: {from: string, to: string, far: number, farPairs: number}|null}|null>}
 */
export async function matchAgreement(dbFile, modelDir, { far = 60, near = 8, minInliers = 80, part = 100, partPairs = 100 } = {}) {
  const bin = join(modelDir, 'images.bin');
  if (!existsSync(bin) || !existsSync(dbFile)) return null;
  // Each photo in the model: which 3-D point each of its features became (-1: none).
  const b = readFileSync(bin), imgs = new Map();
  let o = 8;
  for (let i = 0, n = Number(b.readBigUInt64LE(0)); i < n && o < b.length; i++) {
    const id = b.readUInt32LE(o);
    o += 4 + 56 + 4; // id, quaternion and translation, camera id
    o = b.indexOf(0, o) + 1; // name
    const np = Number(b.readBigUInt64LE(o));
    o += 8;
    const p3d = new Int32Array(np);
    for (let k = 0; k < np; k++, o += 24) {
      const lo = b.readUInt32LE(o + 16), hi = b.readUInt32LE(o + 20);
      p3d[k] = lo === 0xffffffff && hi === 0xffffffff ? -1 : lo;
    }
    imgs.set(id, p3d);
  }
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(dbFile, { readOnly: true });
  const acc = { far: [0, 0, 0], near: [0, 0, 0] }; // shared matches, matches, pairs
  // Far pairs by stretch: the index of a stretch's first photo -> shared matches, matches, pairs. Every stretch is a
  // full `part` photos (the last one ends at the last photo), so a capture's few last photos don't make one alone.
  const stretches = new Map();
  let names = [], starts = [];
  try {
    const rows = d.prepare('select image_id, name from images').all().sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    names = rows.map((r) => r.name);
    const step = Math.max(1, Math.floor(part / 2));
    for (let s = 0; s + part < names.length; s += step) starts.push(s);
    starts.push(Math.max(0, names.length - part));
    starts = [...new Set(starts)];
    const order = new Map(rows.map((r, i) => [r.image_id, i]));
    const MAX = 2147483647n; // COLMAP's pair id: image_id1 * 2147483647 + image_id2
    for (const r of d.prepare('select pair_id, rows, data from two_view_geometries where rows >= ?').iterate(minInliers)) {
      const pid = BigInt(r.pair_id), a = Number(pid / MAX), c = Number(pid % MAX);
      const A = imgs.get(a), C = imgs.get(c);
      if (!A || !C || !r.data) continue;
      const ia = order.get(a), ic = order.get(c), gap = Math.abs(ia - ic);
      const bucket = gap >= far ? acc.far : gap <= near ? acc.near : null;
      if (!bucket) continue;
      const buf = Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      let shared = 0;
      for (let k = 0; k < r.rows; k++) {
        const p = A[buf.readUInt32LE(k * 8)];
        if (p >= 0 && p === C[buf.readUInt32LE(k * 8 + 4)]) shared++;
      }
      bucket[0] += shared;
      bucket[1] += r.rows;
      bucket[2]++;
      if (bucket !== acc.far) continue;
      // The stretches either photo is in, each counted once.
      for (const s of starts) {
        if (!((s <= ia && ia < s + part) || (s <= ic && ic < s + part))) continue;
        const x = stretches.get(s) || [0, 0, 0];
        x[0] += shared;
        x[1] += r.rows;
        x[2]++;
        stretches.set(s, x);
      }
    }
  } finally {
    d.close();
  }
  const f = (x) => (x[1] ? x[0] / x[1] : null);
  let weakest = null;
  for (const [s, x] of stretches) {
    if (x[2] < partPairs || !x[1]) continue;
    if (!weakest || x[0] / x[1] < weakest.far) weakest = { from: names[s], to: names[Math.min(s + part, names.length) - 1], far: x[0] / x[1], farPairs: x[2] };
  }
  return { far: f(acc.far), near: f(acc.near), farPairs: acc.far[2], nearPairs: acc.near[2], part: weakest };
}

/** A missing comparison cannot confirm that a second solve fixed a split between laps. */
const MIN_FAR_PAIRS = 30;
export function canCompareLaps(a, minPairs = MIN_FAR_PAIRS) {
  return Number.isFinite(a?.far) && a.near >= 0.1 && a.farPairs >= minPairs;
}

/**
 * A model whose photos taken far apart don't agree (see matchAgreement): enough such pairs, and their matches
 * shared at under 0.3 times the rate of photos taken together; or one stretch of 100 photos whose far pairs share
 * at under 0.25 times that rate. The club's AR-pose solves, whole capture / weakest stretch (Dec 2026):
 * - came apart: Tezt7 0.03 / 0.01 (its splat ghosted even seen from where its own photos were taken), Left wing
 *   low 0.14 / 0.02, Shake smart 0.37 / 0.00 (its poster's text twice), Next to stair exit 0.34 / 0.13, Outside
 *   stairs 0.55 / 0.09;
 * - held together: H Wing 0.88 / 0.57, C42 0.70 / 0.60, Fancy room 0.77 / 0.73; Tezt7 and Left wing low solved
 *   from their photos instead: 1.03 / 0.99 and 1.04 / 0.93.
 */
export function lapsApart(a, { minPairs = MIN_FAR_PAIRS, ratio = 0.3, partPairs = 100, partRatio = 0.25 } = {}) {
  if (!canCompareLaps(a, 1)) return false;
  if (a.farPairs >= minPairs && a.far / a.near < ratio) return true;
  return !!(a.part && a.part.farPairs >= partPairs && a.part.far / a.near < partRatio);
}

/** The database's images with their camera, frame and rig ids (Node's built-in SQLite reads it). */
async function databaseImages(db) {
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(db, { readOnly: true });
  try {
    try {
      return d.prepare(`select i.image_id, i.name, i.camera_id, c.model as camera_model, c.width, c.height, fd.frame_id, f.rig_id from images i
        join cameras c on c.camera_id = i.camera_id
        left join frame_data fd on fd.data_id = i.image_id and fd.sensor_type = 0 and fd.sensor_id = i.camera_id
        left join frames f on f.frame_id = fd.frame_id`).all();
    } catch {
      return d.prepare('select image_id, name, camera_id from images').all(); // a database from before rigs and frames
    }
  } finally {
    d.close();
  }
}

/**
 * Pairs to match when merging captures from several phones: each capture with itself (photos
 * close in time, plus pairs from its AR poses), and each capture against the others through an
 * evenly thinned set of photos. Their coordinates are unrelated, so poses can't say which overlap.
 * @param {Array<{names: string[], frames?: Array<{name, pose}>}>} parts image names as COLMAP knows them
 */
export function mergePairs(parts, across = parts.length > 2 ? 80 : 120) {
  const set = new Set();
  const add = (a, b) => {
    if (a !== b) set.add(a < b ? `${a} ${b}` : `${b} ${a}`);
  };
  for (const part of parts) {
    const n = part.names;
    for (let i = 0; i < n.length; i++) for (const k of [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 24, 32]) if (i + k < n.length) add(n[i], n[i + k]);
    if (part.frames && part.frames.length >= 10) for (const l of posePairs(part.frames)) add(...l.split(' '));
  }
  const thin = parts.map((part) => {
    const n = part.names, step = Math.max(1, n.length / across), out = [];
    for (let x = 0; x < n.length; x += step) out.push(n[Math.floor(x)]);
    return out;
  });
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) for (const a of thin[i]) for (const b of thin[j]) add(a, b);
  return [...set];
}

/**
 * Pairs for a scan in parts (tracking was lost and it carried on as a new part, in new AR coordinates): each part
 * with itself (neighbours in time, and pairs from its own AR poses) and against the others through thinned sets,
 * as when merging captures, plus every photo against every other where one part ends and the next begins: a new
 * part starts with photos of what was covered just before, which is what joins the two.
 * @param {Array<{names: string[], frames?: Array<{name, pose}>}>} parts photo names in capture order (sorting by
 *   name puts every photo in capture order)
 */
export function segmentPairs(parts, edge = 30) {
  const set = new Set(mergePairs(parts));
  const all = parts.flatMap((s, k) => s.names.map((n) => [n, k])).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (let i = 1; i < all.length; i++) {
    const was = all[i - 1][1], now = all[i][1];
    if (was === now) continue;
    const before = [], after = [];
    for (let j = i - 1; j >= 0 && before.length < edge; j--) if (all[j][1] === was) before.push(all[j][0]);
    for (let j = i; j < all.length && after.length < edge; j++) if (all[j][1] === now) after.push(all[j][0]);
    for (const a of before) for (const b of after) set.add(a < b ? `${a} ${b}` : `${b} ${a}`);
  }
  return [...set];
}

// ---- Placing a part of a scan by its own AR poses
// Camera-to-world rotation (OpenCV axes: x right, y down, z forward, as columns) and centre of a COLMAP pose.
function colmapCamera(qt) {
  const [qw, qx, qy, qz, tx, ty, tz] = qt;
  const R = [ // world-to-camera
    [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
    [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
    [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
  ];
  return { R: [0, 1, 2].map((i) => [0, 1, 2].map((j) => R[j][i])), C: [0, 1, 2].map((j) => -(R[0][j] * tx + R[1][j] * ty + R[2][j] * tz)) };
}

// The same for a phone's AR pose (camera-to-world 4 x 4, column-major, OpenGL axes).
function arCamera(m) {
  return { R: [0, 1, 2].map((i) => [m[i], -m[4 + i], -m[8 + i]]), C: [m[12], m[13], m[14]] };
}

const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const turn = (yaw, p) => [Math.cos(yaw) * p[0] + Math.sin(yaw) * p[2], p[1], -Math.sin(yaw) * p[0] + Math.cos(yaw) * p[2]];

/**
 * Where a part of a scan sits in the model, from its photos the model has placed: a turn about the vertical and
 * a shift taking its AR coordinates into the model's (both are AR frames in metres with gravity up, the model
 * being in the main part's). Each placed photo gives its own turn (from how it's rotated) and shift; the ones
 * that agree are kept, so a photo registered in the wrong place doesn't move the part.
 * @param {Array<{name: string, pose: number[]}>} frames the part's photos with their AR poses
 * @param {Map<string, {qt: number[]}>} images the model's photos by name
 * @returns {{yaw: number, t: number[], inliers: number, placed: number, err: number}|null}
 */
export function fitPart(frames, images, { minPlaced = 4, far = 0.3, turnTol = 5 } = {}) {
  const pairs = [];
  for (const f of frames) {
    const im = images.get(f.name);
    if (!im || !f.pose) continue;
    const a = arCamera(f.pose), m = colmapCamera(im.qt);
    // The turn taking this photo's AR rotation onto the model's: m.R · a.Rᵀ.
    const T = [0, 1, 2].map((i) => [0, 1, 2].map((j) => m.R[i][0] * a.R[j][0] + m.R[i][1] * a.R[j][1] + m.R[i][2] * a.R[j][2]));
    const tilt = Math.acos(Math.max(-1, Math.min(1, T[1][1]))) * 180 / Math.PI;
    pairs.push({ a: a.C, m: m.C, yaw: Math.atan2(T[0][2] - T[2][0], T[0][0] + T[2][2]), tilt });
  }
  if (pairs.length < minPlaced) return null;
  const level = pairs.filter((q) => q.tilt < turnTol);
  if (level.length < minPlaced) return null;
  // The median turn, then the median shift under it, then the photos that agree with both.
  const ref = level[0].yaw;
  const offs = level.map((q) => wrapAngle(q.yaw - ref)).sort((x, y) => x - y);
  const yaw0 = wrapAngle(ref + offs[offs.length >> 1]);
  const shifts = level.map((q) => {
    const r = turn(yaw0, q.a);
    return [q.m[0] - r[0], q.m[1] - r[1], q.m[2] - r[2]];
  });
  const t0 = [0, 1, 2].map((k) => shifts.map((s) => s[k]).sort((x, y) => x - y)[shifts.length >> 1]);
  const resid = (q, yaw, t) => {
    const r = turn(yaw, q.a);
    return Math.hypot(r[0] + t[0] - q.m[0], r[1] + t[1] - q.m[1], r[2] + t[2] - q.m[2]);
  };
  const ok = level.filter((q) => Math.abs(wrapAngle(q.yaw - yaw0)) < (turnTol * Math.PI) / 180 && resid(q, yaw0, t0) < far);
  if (ok.length < minPlaced || ok.length < pairs.length * 0.5) return null;
  const yaw = wrapAngle(yaw0 + ok.reduce((s, q) => s + wrapAngle(q.yaw - yaw0), 0) / ok.length);
  const t = [0, 1, 2].map((k) => ok.reduce((s, q) => s + (q.m[k] - turn(yaw, q.a)[k]), 0) / ok.length);
  const errs = ok.map((q) => resid(q, yaw, t)).sort((x, y) => x - y);
  return { yaw, t, inliers: ok.length, placed: pairs.length, err: errs[errs.length >> 1] };
}

/**
 * How far apart a COLMAP pose (QW QX QY QZ TX TY TZ) and an AR pose are: centres (m) and turn (degrees).
 */
export function posesApart(qt, pose) {
  const m = colmapCamera(qt), a = arCamera(pose);
  let tr = 0;
  for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++) tr += m.R[k][i] * a.R[k][i];
  return { dist: Math.hypot(m.C[0] - a.C[0], m.C[1] - a.C[1], m.C[2] - a.C[2]), deg: (Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * 180) / Math.PI };
}

/** An AR pose (OpenGL camera-to-world, column-major) moved by a fit: turned about the vertical, then shifted. */
export function movePose(fit, m) {
  const c = Math.cos(fit.yaw), s = Math.sin(fit.yaw);
  const out = m.slice();
  for (const k of [0, 4, 8, 12]) {
    out[k] = c * m[k] + s * m[k + 2];
    out[k + 2] = -s * m[k] + c * m[k + 2];
  }
  out[12] += fit.t[0];
  out[13] += fit.t[1];
  out[14] += fit.t[2];
  return out;
}

/** COLMAP's QW QX QY QZ TX TY TZ for an AR pose (the same conversion as the phone's export). */
export function colmapQt(m) {
  const c0 = [m[0], m[1], m[2]], c1 = [-m[4], -m[5], -m[6]], c2 = [-m[8], -m[9], -m[10]];
  const q = quatFromRotation(c0[0], c0[1], c0[2], c1[0], c1[1], c1[2], c2[0], c2[1], c2[2]);
  const C = [m[12], m[13], m[14]];
  return [...q, ...[c0, c1, c2].map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]))];
}

/**
 * The model with some photos added at given poses (COLMAP text model, COLMAP 4 rigs and frames included): each
 * photo under its database ids, as point_triangulator needs. Photos the model already has, or whose camera or rig
 * it doesn't have, are left out.
 * @param {{images: string, frames: string, cameras: string, rigs: string}} model
 * @param {Array<{name: string, qt: number[]}>} add
 * @param {Map<string, {image_id, camera_id, frame_id?, rig_id?}>} byName the database's images
 * @returns {{images: string, frames: string, added: number}}
 */
export function addToModel(model, add, byName) {
  const ids = (txt) => new Set(txt.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.trim().split(/\s+/)[0]));
  const cams = ids(model.cameras), rigs = ids(model.rigs || ''), frames = ids(model.frames || '');
  const have = new Set(imagesFromText(model.images).map((im) => im.name));
  const imageIds = new Set();
  model.images.split(/\r?\n/).filter((l) => !l.startsWith('#')).forEach((l, i) => i % 2 === 0 && l.trim() && imageIds.add(l.trim().split(/\s+/)[0]));
  let images = '', fr = '', added = 0;
  for (const { name, qt } of add) {
    const db = byName.get(name);
    if (!db || have.has(name) || imageIds.has(String(db.image_id)) || !cams.has(String(db.camera_id))) continue;
    const rig = db.rig_id ?? db.camera_id, frame = db.frame_id ?? db.image_id;
    if (model.rigs != null && !rigs.has(String(rig))) continue;
    if (frames.has(String(frame))) continue;
    const q = qt.map((v) => +v.toFixed(9)).join(' ');
    images += `${db.image_id} ${q} ${db.camera_id} ${name}\n\n`;
    fr += `${frame} ${rig} ${q} 1 CAMERA ${db.camera_id} ${db.image_id}\n`;
    added++;
  }
  const end = (s) => (s && !s.endsWith('\n') ? s + '\n' : s || '');
  return { images: end(model.images) + images, frames: end(model.frames) + fr, added };
}

/**
 * @param {object} p
 * @param {string} p.colmap path to colmap.exe
 * @param {string} p.imagesDir folder with the photos
 * @param {string} p.work working folder for databases and models
 * @param {object|null} p.camera {model, params, single} camera hint
 * @param {object|null} p.posed {modelDir, frames:[{name, pose}]} AR prior, or null
 * @param {Array|null} [p.align] [{name, pose}] AR poses: an SfM solve is moved into their frame
 * @param {string} p.matcher auto | exhaustive | sequential
 * @param {object|null} [p.rig] views cut from 360 video: {config} COLMAP rig configuration; the
 *   images sit in one folder per view, and p.camera holds the views' exact (PINHOLE) lens
 * @param {Array|null} [p.parts] captures being merged: [{names, camera, frames?}], one folder each
 * @param {Array|null} [p.segments] a scan in parts (one camera; tracking was lost between them): [{names, frames,
 *   main, part}], each part's AR poses in its own coordinates; the main part's are `posed`
 * @param {(stage:string, fraction:number, note?:string)=>void} p.progress
 * @param {(msg:string)=>void} p.say
 * @param {object} p.token cancellation token
 * @param {string} p.log log file
 * @returns {Promise<{modelDir, stats, mode}>}
 */
export async function reconstruct(p) {
  const { colmap, imagesDir, work, camera, posed, rig, progress, say, token, log } = p;
  mkdirSync(work, { recursive: true });
  const db = join(work, 'database.db');
  if (existsSync(db)) rmSync(db);
  const nImages = countImages(imagesDir);
  if (nImages < 10) throw new Error(`Only ${nImages} images: at least 10 are needed (100+ recommended).`);

  // ---- 1. Features
  progress('features', 0, `${nImages} images`);
  say(`Extracting features from ${nImages} images (GPU)…`);
  const cameraArgs = (cam) => {
    if (!cam) return ['--ImageReader.camera_model', 'SIMPLE_RADIAL', '--ImageReader.single_camera', '1'];
    const a = ['--ImageReader.camera_model', cam.model, '--ImageReader.single_camera', cam.single ? '1' : '0'];
    return cam.params ? a.concat('--ImageReader.camera_params', cam.params) : a;
  };
  // Merged captures: one run per phone, each with its own lens. Photos of one capture with different lenses
  // (club photos: AR and ordinary ones): one run per lens.
  const groups = p.parts || p.lenses;
  const runs = groups
    ? groups.map((part, i) => {
      const list = join(work, `images_${i + 1}.txt`);
      writeFileSync(list, part.names.join('\n') + '\n');
      return { args: ['--image_list_path', list, ...cameraArgs(part.camera)], n: part.names.length };
    })
    : [{
      args: rig
        ? ['--ImageReader.camera_model', camera.model, '--ImageReader.camera_params', camera.params, '--ImageReader.single_camera_per_folder', '1']
        : cameraArgs(camera),
      n: nImages,
    }];
  let done = 0;
  for (const r of runs) {
    const before = done;
    await run(colmap, ['feature_extractor', '--database_path', db, '--image_path', imagesDir,
      '--FeatureExtraction.use_gpu', '1', '--SiftExtraction.max_num_features', '8192', ...r.args], {
      log, token,
      onLine: (l) => {
        const m = /Processed file \[(\d+)\/(\d+)\]/.exec(l);
        if (m) done = before + (+m[1] / +m[2]) * r.n;
        else if (/Processed file/.test(l)) done++;
        progress('features', Math.min(0.99, done / nImages));
      },
    });
    done = before + r.n;
  }

  if (rig) {
    // Group the views of each 360 frame into one rig frame (same file name in every view folder).
    const cfg = join(work, 'rig.json');
    writeFileSync(cfg, JSON.stringify(rig.config, null, 2));
    await run(colmap, ['rig_configurator', '--database_path', db, '--rig_config_path', cfg], { log, token });
  }

  // ---- 2. Matching
  progress('matching', 0);
  let mode = p.matcher;
  if (p.parts) mode = 'merge';
  else if (mode === 'auto') mode = rig ? 'sequential' : nImages <= 700 ? 'exhaustive' : posed ? 'poses' : 'sequential';
  const segs = !p.parts && p.segments && p.segments.length > 1 ? p.segments : null;
  say(`Matching features (${mode === 'poses' ? `pairs chosen from AR poses${segs ? ', within each part of the scan and across them' : ''}` : mode === 'merge' ? 'within each capture, and across them' : mode})…`);
  const onMatch = (l) => {
    // Exhaustive matching works in blocks: "Processing block [i/n, j/n]".
    const b = /block \[(\d+)\/(\d+),\s*(\d+)\/(\d+)\]/.exec(l);
    if (b) return progress('matching', ((+b[1] - 1) * +b[4] + +b[3]) / (+b[2] * +b[4]));
    const m = /\[(\d+)\/(\d+)\]/.exec(l);
    if (m) progress('matching', +m[1] / +m[2]);
  };
  // The matcher can stop by chance; what it had matched is kept, so it's sent on from there (withRetries).
  const match = (args) => withRetries(() => run(colmap, args, { log, token, onLine: onMatch }), {
    onRetry: (e, k) => say(`COLMAP's matcher stopped by itself (${whyStopped(e)}). The pairs it had matched are kept: carrying on from there (try ${k + 1} of 3)…`),
  });
  if (mode === 'exhaustive') {
    await match(['exhaustive_matcher', '--database_path', db, '--FeatureMatching.use_gpu', '1']);
  } else if (mode === 'poses' || mode === 'merge') {
    const pairsFile = join(work, 'pairs.txt');
    const all = () => readdirSync(imagesDir).filter((f) => /\.(jpe?g|png)$/i.test(f));
    writeFileSync(pairsFile, (mode === 'merge' ? mergePairs(p.parts) : segs ? segmentPairs(segs) : posedPairs(posed.frames, all())).join('\n') + '\n');
    await match(['matches_importer', '--database_path', db, '--match_list_path', pairsFile, '--match_type', 'pairs',
      '--FeatureMatching.use_gpu', '1']);
  } else {
    // With a rig, each neighbouring frame brings all of its views along (expand_rig_images), so
    // fewer neighbours cover the same ground.
    await match(['sequential_matcher', '--database_path', db, '--FeatureMatching.use_gpu', '1',
      '--SequentialMatching.overlap', rig ? '8' : '25', '--SequentialMatching.quadratic_overlap', '1']);
  }

  // ---- 3. Cameras + points
  let result = null;
  if (posed && !posed.hold) {
    // The phone's own path: one list of poses for each part of the scan with its own AR coordinates.
    result = await solveScan(p, db, nImages, (segs || [posed]).map((s) => s.frames));
  } else if (posed) {
    result = await posedReconstruction(p, db, nImages);
    if (!result) say('AR-pose reconstruction was weak; falling back to full structure-from-motion.');
    else if (result.apart) result = await solveFromPhotos(p, db, nImages, result);
  }
  if (!result) result = await unposedReconstruction(p, db, nImages);

  // ---- 4. Undistort to PINHOLE when the camera model has lens distortion
  const out = join(work, 'final');
  if (existsSync(out)) rmSync(out, { recursive: true, force: true });
  if (result.needsUndistort) {
    progress('undistort', 0);
    say('Undistorting images for training…');
    const und = join(work, 'undistorted');
    if (existsSync(und)) rmSync(und, { recursive: true, force: true });
    await run(colmap, ['image_undistorter', '--image_path', imagesDir, '--input_path', result.modelDir,
      '--output_path', und, '--output_type', 'COLMAP'], { log, token });
    // image_undistorter writes sparse/ directly; trainers expect sparse/0.
    const s0 = join(und, 'sparse', '0');
    mkdirSync(s0, { recursive: true });
    for (const f of readdirSync(join(und, 'sparse'))) {
      if (f !== '0') renameSync(join(und, 'sparse', f), join(s0, f));
    }
    progress('undistort', 1);
    return { modelDir: s0, imagesDir: join(und, 'images'), stats: result.stats, mode: result.mode, undistorted: true };
  }
  return { modelDir: result.modelDir, imagesDir, stats: result.stats, mode: result.mode, undistorted: false };
}

// Refining AR poses. Above 1,000 photos COLMAP switches Ceres to an iterative solver: on a 1,052-photo
// capture it took 8 min a pass, kept failing to find a step and never settled. The direct sparse solver
// copes with a few thousand photos and did the same pass in 5 min. Ceres also never stops early unless
// told to, so it stops once a step improves the error by less than one part in a million.
const BA_ARGS = ['--BundleAdjustment.refine_principal_point', '0',
  '--BundleAdjustmentCeres.max_num_images_direct_sparse_cpu_solver', '4000', '--BundleAdjustmentCeres.function_tolerance', '1e-6'];

/** The camera setting of each feature extraction run: per capture when merging, per lens, or the one. */
const lensesOf = (p) => (p.parts || p.lenses ? (p.parts || p.lenses).map((x) => x.camera) : [p.camera]);

const fresh = (d) => {
  if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  return d;
};

// Enough photos where they should be to use a solve without trying the other way. Over the club's 16 scans of autumn
// 2026, good solves from the photos had 98-100% there; one that had folded a lobby onto itself had 80%.
export const ENOUGH = 0.95;

/** Which of two checked solves to train on: the one with more photos where they should be. The first wins a tie. */
export const betterSolve = (a, b) => (!a || (b && b.check.share > a.check.share) ? b || a : a);

/**
 * A scan's cameras, with the phone's AR poses as a witness instead of the starting point. Tracking drifts between
 * laps, and a solve that starts from it leaves each lap as far off as it had drifted by then, looking fine on its
 * numbers. So the cameras come from the photos alone, are moved into the phone's coordinates (metres, level floor,
 * the scan outline) and checked there, photo by photo (checkSolve). Starting from the AR poses is still the better
 * way where the photos don't hold together by themselves (plain walls, gaps in overlap), so that's tried too when
 * fewer than ENOUGH of them end up where they should be.
 * @param {Array<Array<{name, pose, t?}>>} phone the scan's AR poses, one list per part with its own coordinates
 */
async function solveScan(p, db, nImages, phone) {
  const { say } = p;
  let out = [], best = null, failed = null;
  try {
    const r = await dropLookAlikes(db, phone);
    if (r && r.dropped.length) {
      out = r.dropped;
      say(`Left out ${out.length.toLocaleString()} of ${r.of.toLocaleString()} matched pairs of photos: by the phone's tracking, they can't have seen the same thing (look-alike spots).`);
    }
  } catch (e) { // (the finished solve is checked against the phone either way)
    say(`Couldn't check the matches against the phone's tracking (${e.message.split('\n')[0]}).`);
  }
  try {
    best = await judged(p, db, nImages, phone, await unposedReconstruction(p, db, nImages), 'from the photos');
    if (best.mode === 'sfm-ar' && (best.check.slid.length || best.check.share < ENOUGH)) best = await sortedAgain(p, db, nImages, phone, best, out);
  } catch (e) {
    if (e.cancelled) throw e;
    failed = e;
    say(`Solving the cameras from the photos didn't work (${e.message.split('\n')[0]}).`);
  }
  if (!best || best.check.share < ENOUGH) {
    say(`${best ? `That's fewer than the ${pct(ENOUGH)} a good solve has. ` : ''}Solving them again, this time starting from the phone's AR positions…`);
    const posed = await posedReconstruction(p, db, nImages);
    if (!posed && !best) throw failed;
    if (!posed) say('That came out weak: using the solve from the photos.');
    else {
      const other = await judged(p, db, nImages, phone, posed, 'from the AR positions'), use = betterSolve(best, other);
      if (best) say(`Using the solve ${use === other ? "that started from the phone's AR positions" : 'from the photos'}: more of its photos are where they should be.`);
      best = use;
    }
    if (best.mode !== 'sfm' && best.check.share < 0.8) say('Many photos are still out of place, so expect blurred or doubled surfaces. More overlap between laps, and slower turns, would help.');
  }
  return withoutMisplaced(p, best);
}

/** A finished solve with its check (checkSolve): how many of its photos are where they should be. */
async function judged(p, db, nImages, phone, solve, how) {
  const { say, log } = p, where = (v) => v.map((b) => `${b.at}: ${b.dist.toFixed(1)} m, ${b.turn.toFixed(0)}°`).join('; ');
  let check = { placed: solve.stats.images, out: 0, strays: [], breaks: [], slid: [], cut: [], size: null, share: 0 };
  // (Outside the phone's coordinates a solve can't be checked against it, or cropped: any other solve is better.)
  if (solve.mode === 'sfm') say("The solve from the photos couldn't be lined up with the phone's AR positions.");
  else {
    try {
      check = await checkSolve(db, solve.modelDir, phone, nImages);
    } catch (e) {
      say(`Couldn't check the solve ${how} (${e.message.split('\n')[0]}): going by how many photos it placed.`);
      check.share = check.placed / nImages;
    }
    say(`Solved ${how}: ${Math.round(check.share * nImages)} of ${nImages} photos (${Math.floor(100 * check.share + 1e-6)}%) are where their matches and the phone's movement put them.` +
      (!check.share && check.size ? ` It came out ${check.size.toFixed(1)} times the size the phone measured, so it's folded somewhere.`
        : check.cut.length ? ` From ${check.breaks[0].at} on, it parts from the phone's path by ${check.breaks[0].dist.toFixed(1)} m.` : ''));
  }
  if (log) {
    try {
      appendFileSync(log, `\nSolve ${how}: ${check.placed} of ${nImages} photos placed, ${check.out} out of place by their matches, ${check.strays.length} by the phone's movement (${someOf(check.strays)}), ` +
        `${check.cut.length} cut off (${where(check.breaks) || 'no breaks'}), the phone slid at ${where(check.slid) || 'none'}, size ${check.size ? check.size.toFixed(3) : 'unknown'}: ${(100 * check.share).toFixed(1)}% in place.\n`);
    } catch {}
  }
  return { ...solve, check };
}

/**
 * The solve from the photos and the phone part ways somewhere, and checkSolve has found which of them is wrong
 * there. Either way the matches had been sorted by a wrong guess, so they are sorted again. Where the phone slid, real
 * ones across that moment had been ruled out: back in, they're one more check on the solve, and when it doesn't pass,
 * the photos are solved once more. Where the solve is torn or folded, look-alikes nearer to each other than the
 * phone's drift seemed to be had been let through: those go, and the photos are solved once more too.
 * @param {object[]} out the matches ruled out the first time (dropLookAlikes)
 */
async function sortedAgain(p, db, nImages, phone, first, out) {
  const { say } = p, { slid, share } = first.check, torn = share < ENOUGH;
  if (slid.length) say(`Around ${slid[0].at} the phone's own tracking slid by ${slid[0].dist.toFixed(1)} m: the photos taken there fit together, so they're believed.`);
  await putBack(db, out);
  const r = await dropLookAlikes(db, phone, { cuts: slid.flatMap((b) => b.photos), ...(torn ? { most: 1 } : {}) });
  const was = new Set(out.map((x) => x.pair_id)), now = new Set(r.dropped.map((x) => x.pair_id));
  const back = out.filter((x) => !now.has(x.pair_id) && x.rows >= 40).length, gone = r.dropped.filter((x) => !was.has(x.pair_id)).length;
  if (!torn && back) first = { ...first, check: await checkSolve(db, first.modelDir, phone, nImages) };
  if (first.check.share >= ENOUGH || (!gone && back < 0.02 * r.strong)) return first;
  say(`Sorted the matches again (${[back && `${back.toLocaleString()} pairs back in`, gone && `${gone.toLocaleString()} more left out`].filter(Boolean).join(', ')}). Solving the photos once more…`);
  const again = await judged(p, db, nImages, phone, await unposedReconstruction({ ...p, into: 'sfm_again' }, db, nImages), 'from the photos again');
  return again.check.share >= ENOUGH ? again : betterSolve(first, again);
}

/** The solve to train on, without the photos that landed in a wrong place. */
async function withoutMisplaced(p, solve) {
  const { colmap, work, say, token, log } = p, { check } = solve, gone = [...check.strays, ...check.cut];
  const inPlace = solve.mode === 'sfm' ? null : +check.share.toFixed(4); // (not lined up with the phone: unknown)
  if (!gone.length) return { ...solve, stats: { ...solve.stats, inPlace } };
  const list = join(work, 'misplaced.txt'), kept = fresh(join(work, 'placed'));
  writeFileSync(list, gone.join('\n') + '\n');
  await run(colmap, ['image_deleter', '--input_path', solve.modelDir, '--output_path', kept, '--image_names_path', list], { log, token });
  say(`Left out ${gone.length} photo${gone.length > 1 ? 's' : ''} that landed in a wrong place (${someOf(gone)}).`);
  return { ...solve, modelDir: kept, stats: { ...(await modelStats(colmap, kept)), inPlace } };
}

const someOf = (names) => (names.length ? `${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}` : 'none');

/**
 * Move a model into the phone's AR coordinates (metres, level, the same as the scan area) by where the phone says the
 * photos were taken. Null when they don't fit.
 */
async function toPhone(p, from, to) {
  if (!p.align || p.align.length < 10) return null;
  const ref = join(p.work, 'ar_centres.txt');
  writeFileSync(ref, p.align.map((f) => `${f.name} ${f.pose[12]} ${f.pose[13]} ${f.pose[14]}`).join('\n') + '\n');
  try {
    await run(p.colmap, ['model_aligner', '--input_path', from, '--output_path', fresh(to), '--ref_images_path', ref,
      '--ref_is_gps', '0', '--alignment_type', 'custom', '--alignment_max_error', '0.3'], { log: p.log, token: p.token });
  } catch (e) {
    if (e.cancelled) throw e;
    return null;
  }
  return ['bin', 'txt'].some((x) => existsSync(join(to, `images.${x}`))) ? to : null;
}

/**
 * One COLMAP run of the camera solve. On a big capture it prints nothing for minutes, so the stage note keeps counting
 * them: a working step shouldn't look stuck.
 * @param {(line: string) => [number, string]|null} [stageOf] the stage a line of its output says has begun
 */
async function longStep(p, frac, note, args, stageOf) {
  let t0 = Date.now();
  p.progress('mapping', frac, note);
  const tick = setInterval(() => p.progress('mapping', frac, `${note} · ${Math.floor((Date.now() - t0) / 60000)} min`), 15000);
  try {
    await run(p.colmap, args, {
      log: p.log, token: p.token,
      onLine: (l) => {
        const at = stageOf && stageOf(l);
        if (!at || at[1] === note) return;
        [frac, note] = at;
        t0 = Date.now();
        p.progress('mapping', frac, note);
      },
    });
  } finally {
    clearInterval(tick);
  }
}

async function posedReconstruction(p, db, nImages) {
  const { colmap, imagesDir, work, posed, progress, say, token, log } = p;
  say(`Triangulating with ${posed.frames.length} AR camera poses…`);
  progress('mapping', 0.05, 'AR poses');
  const tri1 = fresh(join(work, 'posed_tri')), ba1 = fresh(join(work, 'posed_ba')), tri2 = fresh(join(work, 'posed_tri2'));
  // The AR model under the database's numbering (see renumberModel).
  let input = posed.modelDir;
  try {
    const m = renumberModel({ cameras: readFileSync(join(posed.modelDir, 'cameras.txt'), 'utf8'), images: readFileSync(join(posed.modelDir, 'images.txt'), 'utf8') }, await databaseImages(db));
    if (m.kept >= 2) {
      input = join(work, 'posed_in');
      if (existsSync(input)) rmSync(input, { recursive: true, force: true });
      mkdirSync(input, { recursive: true });
      for (const k of ['cameras', 'images', 'rigs', 'frames', 'points3D']) writeFileSync(join(input, `${k}.txt`), m[k]);
      if (m.dropped) say(`${m.dropped} AR poses are for photos COLMAP couldn't read; left out.`);
    }
  } catch (e) {
    say(`Couldn't match the AR poses to COLMAP's numbering (${e.message.split('\n')[0]}); using them as they are.`);
  }
  const step = (frac, note, args) => longStep(p, frac, note, args);
  try {
    await run(colmap, ['point_triangulator', '--database_path', db, '--image_path', imagesDir, '--input_path', input,
      '--output_path', tri1, '--clear_points', '1', '--refine_intrinsics', '0'], { log, token });
    // Club photos (posed.hold): the first adjustment keeps the AR poses where they are and refines only the points
    // and lens. Adjusted freely, one outing's photos alone can let a weakly linked stretch slide: in a club test,
    // 18 of 120 photos moved over a metre (the full 233-photo scan of the same room moved none). The last
    // adjustment, with every photo placed, refines all poses. A scan keeps its free first adjustment.
    say(posed.hold ? 'Fitting the points to the AR poses (bundle adjustment)…' : `Refining the AR poses (bundle adjustment)…${nImages > 600 ? ` ${nImages} photos: this takes a few minutes.` : ''}`);
    await step(0.3, posed.hold ? 'fitting points' : 'refining poses', ['bundle_adjuster', '--input_path', tri1, '--output_path', ba1, ...BA_ARGS,
      ...(posed.hold ? ['--BundleAdjustment.refine_rig_from_world', '0'] : [])]);
    progress('mapping', 0.55, 're-triangulating');
    await run(colmap, ['point_triangulator', '--database_path', db, '--image_path', imagesDir, '--input_path', ba1,
      '--output_path', tri2, '--clear_points', '1', '--refine_intrinsics', '0'], { log, token });
    let model = tri2;
    // Photos without an AR pose here (another AR session, ordinary photos, tracking lost) are placed by COLMAP, in
    // rounds: each round places the photos that see enough of what has been triangulated so far, then
    // triangulates what they add, so the next can place photos of parts the AR poses never saw. (One pass placed
    // 207 of 233 photos of a club test room; three rounds placed all of them.)
    // The other parts of a scan (tracking was lost between them) have AR poses of their own, in their own
    // coordinates: once a few of a part's photos are placed, they say where the part sits, and all its other
    // photos go where its AR poses put them, plain walls included (see fitPart).
    const parts = (p.segments || []).filter((s) => !s.main && s.frames && s.frames.length >= 3);
    const moved = []; // those parts' AR poses, moved into the model (for the check after the last adjustment)
    if (posed.frames.length < nImages) {
      say(parts.length
        ? `Joining the scan's other ${parts.length > 1 ? `${parts.length} parts` : 'part'} (${nImages - posed.frames.length} photos in their own AR coordinates, or without an AR pose)…`
        : `Registering ${nImages - posed.frames.length} photos that had no AR pose…`);
      let placed = (await modelStats(colmap, tri2)).images;
      for (let k = 1; k <= (parts.length ? 6 : 4) && placed < nImages; k++) {
        progress('mapping', 0.6 + 0.04 * k, `${parts.length ? 'joining the parts' : 'adding photos without AR poses'} (round ${k})`);
        const reg = fresh(join(work, `posed_reg${k}`)), tri = fresh(join(work, `posed_reg${k}_tri`));
        await run(colmap, ['image_registrator', '--database_path', db, '--input_path', model, '--output_path', reg], { log, token });
        await run(colmap, ['point_triangulator', '--database_path', db, '--image_path', imagesDir, '--input_path', reg,
          '--output_path', tri, '--clear_points', '0', '--refine_intrinsics', '0'], { log, token });
        let n = (await modelStats(colmap, tri)).images;
        model = tri;
        if (parts.some((s) => !s.fit)) {
          const r = await placeParts(p, db, model, parts, k, moved);
          if (r) [model, n] = [r.dir, r.images];
        }
        if (n <= placed) break;
        placed = n;
      }
      for (const s of parts) if (!s.fit) say(`Part ${s.part || '?'} of the scan (${s.names.length} photos) couldn't be joined: too few of its photos match the rest. Its first photos should show what was scanned just before tracking was lost.`);
    }
    const fin = fresh(join(work, 'posed_final')), kept = fresh(join(work, 'posed_kept')), clean = fresh(join(work, 'posed_clean'));
    await step(0.85, 'final refinement', ['bundle_adjuster', '--input_path', model, '--output_path', fin, ...BA_ARGS]);
    // An AR photo the adjustment dragged far from where AR tracking had it, on only a few points, is one the solve
    // couldn't hold (in a club test, one moved 3 m on 12 points): it goes, rather than teach the splat a wrong view.
    let held = fin;
    try {
      const strays = strayedFromAR(modelImages(fin), [...posed.frames, ...moved]);
      if (strays.length) {
        const list = join(work, 'strayed.txt');
        writeFileSync(list, strays.join('\n') + '\n');
        await run(colmap, ['image_deleter', '--input_path', fin, '--output_path', fresh(join(work, 'posed_held')), '--image_names_path', list], { log, token });
        held = join(work, 'posed_held');
        say(`Left out ${strays.length} AR photo${strays.length > 1 ? 's' : ''} the solve moved over a metre from where AR tracking had ${strays.length > 1 ? 'them' : 'it'}, on few points (${strays.slice(0, 5).join(', ')}).`);
      }
    } catch (e) {
      if (e.cancelled) throw e;
    }
    // Then out with what the adjustment couldn't make fit: a photo whose lens ran off (placed wrongly), and the
    // odd point flung far off, which would spoil the error figure and the splat's start. Photos with few points
    // stay (by default the filter drops those under 10): a plain wall gives few, and its AR pose is still good.
    let out = held;
    try {
      await run(colmap, ['image_filterer', '--input_path', held, '--output_path', kept, '--max_extra_param', '1', '--min_num_observations', '0'], { log, token });
      await run(colmap, ['point_filtering', '--input_path', kept, '--output_path', clean, '--max_reproj_error', '4'], { log, token });
      out = clean;
    } catch (e) {
      if (e.cancelled) throw e;
    }
    // The adjustment is free to shrink or stretch the whole model: a real scan of a lobby came out at 78% of its size.
    // (Club photos: the first adjustment held the poses, so it hardly moves.)
    if (!posed.hold) out = (await toPhone(p, out, join(work, 'posed_aligned'))) || out;
    const stats = await modelStats(colmap, out);
    say(`AR-pose model: ${stats.images}/${nImages} photos, ${stats.points} points, ${stats.reprojError.toFixed(2)} px error.`);
    progress('mapping', 1);
    if (stats.images < nImages * 0.6 || stats.points < 2000 || stats.reprojError > 2.5) return null;
    // Do photos taken far apart (another lap) agree with each other? A solve can look fine on its numbers and
    // still have come apart lap by lap (see matchAgreement); reconstruct() then solves it from the photos.
    let agree = null;
    try {
      agree = await matchAgreement(db, out);
    } catch {}
    // Into the job's log either way: a solve can look fine on its numbers and still hide this.
    if (agree && log) {
      const share = (x) => (x == null ? 'none' : pct(x)), s = agree.part;
      try {
        appendFileSync(log, `\nMatch agreement: photos taken minutes apart share ${share(agree.far)} of their matches as one 3-D point (${agree.farPairs} pairs), photos taken together ${share(agree.near)}; ` +
          `${s ? `weakest stretch ${s.from} to ${s.to}, ${share(s.far)} (${s.farPairs} pairs)` : 'no stretch with enough pairs to judge'}.${lapsApart(agree) ? ' Came apart.' : ''}\n`);
      } catch {}
    }
    // Any lens with distortion (photos without an exact lens, each refined) means undistorting the photos for
    // training. A scan's single PINHOLE camera, or club photos that are all AR photos, need nothing.
    return { modelDir: out, stats, mode: 'ar-poses', agree, apart: lapsApart(agree), needsUndistort: lensesOf(p).some((c) => !/PINHOLE/.test(c ? c.model : 'SIMPLE_RADIAL')) };
  } catch (e) {
    if (e.cancelled) throw e;
    say('AR-pose reconstruction failed: ' + e.message.split('\n')[0]);
    return null;
  }
}

/**
 * Each part of the scan with enough photos placed in the model by now (and not placed yet): fit where it sits,
 * then add its other photos at their moved AR poses and triangulate what they see. Returns the new model, or
 * null when no part could be placed this round.
 */
async function placeParts(p, db, model, parts, k, moved) {
  const { colmap, imagesDir, work, say, token, log } = p;
  const toText = async (dir, name) => {
    const txt = fresh(join(work, name));
    await run(colmap, ['model_converter', '--input_path', dir, '--output_path', txt, '--output_type', 'TXT'], { log, token });
    const read = (n) => (existsSync(join(txt, `${n}.txt`)) ? readFileSync(join(txt, `${n}.txt`), 'utf8') : null);
    return { txt, m: { cameras: read('cameras') || '', images: read('images') || '', rigs: read('rigs'), frames: read('frames') } };
  };
  let { txt, m } = await toText(model, `posed_parts${k}`);
  const images = new Map(imagesFromText(m.images).map((im) => [im.name, im]));
  const add = [], wrong = [];
  for (const s of parts) {
    if (s.fit) continue;
    const fit = fitPart(s.frames, images);
    if (!fit) continue;
    s.fit = fit;
    // Photos of the part COLMAP registered far from where the part's AR poses put them were matched to a look-alike
    // spot: along the plain walls of a real test room, a run of 23 photos landed 1-4 m off on hundreds of points
    // each, where their AR poses, moved, were within 30 cm. They go back where their AR poses say. (Closer than
    // that, it's the AR tracking's own drift, which the adjustment corrects.)
    const off = s.frames.filter((f) => {
      if (!images.has(f.name)) return false;
      const d = posesApart(images.get(f.name).qt, movePose(fit, f.pose));
      return d.dist > 0.6 || d.deg > 8;
    });
    const rest = s.frames.filter((f) => !images.has(f.name) || off.includes(f));
    for (const f of s.frames) moved.push({ name: f.name, pose: movePose(fit, f.pose) });
    for (const f of rest) add.push({ name: f.name, qt: colmapQt(movePose(fit, f.pose)) });
    wrong.push(...off.map((f) => f.name));
    say(`Part ${s.part || '?'} of the scan joined: ${fit.inliers} of its ${fit.placed} registered photos agree on where it sits (within ${Math.max(1, Math.round(fit.err * 100))} cm). Its other ${rest.length - off.length} photos go where its AR poses put them` +
      (off.length ? `, and so do ${off.length} it had registered over 60 cm from there (matched to a look-alike spot).` : '.'));
  }
  if (!add.length) return null;
  if (wrong.length) {
    const list = join(work, `posed_parts${k}_wrong.txt`);
    writeFileSync(list, wrong.join('\n') + '\n');
    const kept = fresh(join(work, `posed_parts${k}_kept`));
    await run(colmap, ['image_deleter', '--input_path', model, '--output_path', kept, '--image_names_path', list], { log, token });
    ({ txt, m } = await toText(kept, `posed_parts${k}_b`));
  }
  const out = addToModel(m, add, new Map((await databaseImages(db)).map((r) => [r.name, r])));
  if (!out.added) return null;
  writeFileSync(join(txt, 'images.txt'), out.images);
  if (m.frames != null) writeFileSync(join(txt, 'frames.txt'), out.frames);
  const tri = fresh(join(work, `posed_parts${k}_tri`));
  await run(colmap, ['point_triangulator', '--database_path', db, '--image_path', imagesDir, '--input_path', txt,
    '--output_path', tri, '--clear_points', '0', '--refine_intrinsics', '0'], { log, token });
  return { dir: tri, images: (await modelStats(colmap, tri)).images };
}

const pct = (x) => `${(100 * x).toFixed(x < 0.1 ? 1 : 0)}%`;

/**
 * The AR-pose solve came apart, between laps or for one stretch of the capture (lapsApart): solve the cameras from
 * the photos alone, and line that up with the AR positions (metres, level floor, the scan outline where it was
 * marked). It's used when it places about as many photos and its far-apart photos agree; otherwise the AR-pose
 * solve stays, said so.
 */
async function solveFromPhotos(p, db, nImages, posed) {
  const { say } = p, a = posed.agree, s = a.part, photo = (f) => f.replace(/\.\w+$/, '');
  const laps = lapsApart(a, { partRatio: 0 });
  if (laps) say(`The AR-pose solve came apart between laps: of the matches between photos taken minutes apart that show the same things, only ${pct(a.far)} became the same 3-D points (${pct(a.near)} for photos taken together). Tracking drifted between laps, so each lap would leave its own copy of the room in the splat (doubled, smeared surfaces). Solving the cameras from the photos instead; this takes about as long again.`);
  else say(`The AR-pose solve came apart for one stretch of the scan: photos ${photo(s.from)} to ${photo(s.to)} share only ${pct(s.far)} of their matches with photos taken minutes before or after them that show the same things (${pct(a.near)} for photos taken together). Tracking drifted there for a while, so those minutes would leave their own copy of what they saw in the splat (doubled signs, smeared surfaces). Solving the cameras from the photos instead; this takes about as long again.`);
  let sfm = null;
  try {
    sfm = await unposedReconstruction(p, db, nImages);
  } catch (e) {
    if (e.cancelled) throw e;
    say(`Solving from the photos didn't work (${e.message.split('\n')[0]}): keeping the AR-pose solve.`);
    return posed;
  }
  let again = null;
  try {
    again = await matchAgreement(db, sfm.modelDir);
  } catch {}
  const enough = sfm.stats.images >= posed.stats.images * 0.9;
  const verified = canCompareLaps(again);
  if (sfm.mode === 'sfm-ar' && enough && verified && !lapsApart(again)) {
    say(`Using the solve from the photos: ${sfm.stats.images} of ${nImages} photos placed, ${pct(again.far)} of the far-apart matches now shared${again.part ? ` (${pct(again.part.far)} in its weakest stretch)` : ''}, lined up with the AR positions.`);
    return { ...sfm, agree: again, replaced: { mode: posed.mode, agree: a } };
  }
  const reason = sfm.mode !== 'sfm-ar' ? "couldn't be lined up with the AR positions"
    : !enough ? `placed only ${sfm.stats.images} of ${nImages} photos`
    : !verified ? 'had too few reliable matches to verify the repair' : 'came apart too';
  say(`Keeping the AR-pose solve because the solve from photos ${reason}. ${laps ? 'Expect some doubled surfaces. Try capturing more overlap between laps.' : `Expect some doubled surfaces in what photos ${photo(s.from)} to ${photo(s.to)} saw.`}`);
  return posed;
}

async function unposedReconstruction(p, db, nImages) {
  const { colmap, imagesDir, work, camera, progress, say, token, log } = p;
  const sfm = join(work, p.into || 'sfm');
  if (existsSync(sfm)) rmSync(sfm, { recursive: true, force: true });
  mkdirSync(sfm, { recursive: true });
  say('Solving camera positions (COLMAP global mapper)…');
  // Views cut from 360 frames have an exact lens and a known turn between them: keep both fixed.
  const fixed = p.rig ? ['--GlobalMapper.refine_sensor_from_rig', '0', '--GlobalMapper.ba_refine_focal_length', '0',
    '--GlobalMapper.ba_refine_extra_params', '0'] : [];
  // A scan's 8,000 features a photo make far more tracks than placing the cameras takes. With the longest 500 or so of
  // each photo, a 555-photo scan was solved in 4 min instead of 7, to the same fit (0.67 px); every match still counts
  // when the points are triangulated again at the end.
  const quick = p.posed && !p.posed.hold ? ['--GlobalMapper.track_required_tracks_per_view', '500'] : [];
  const stages = [[/rotation averaging/i, 0.25, 'rotation averaging'], [/track establishment/i, 0.4, 'building tracks'],
    [/global positioning/i, 0.55, 'global positioning'], [/bundle adjustment/i, 0.75, 'bundle adjustment'], [/retriangulat/i, 0.9, 'retriangulation']];
  await longStep(p, 0.05, 'structure-from-motion', ['global_mapper', '--database_path', db, '--image_path', imagesDir, '--output_path', sfm, ...fixed, ...quick],
    (l) => { const at = stages.find(([re]) => re.test(l)); return at ? at.slice(1) : null; });
  const best = await largestModel(colmap, sfm);
  if (!best || best.stats.images < 10) {
    throw new Error('COLMAP could not reconstruct this capture. Check for blur, blank walls, or gaps in overlap.');
  }
  if (best.stats.images < nImages * 0.8) {
    say(`Warning: only ${best.stats.images} of ${nImages} photos were placed. The capture probably has a gap in overlap.`);
  }
  const aligned = `${sfm}_aligned`;
  if (existsSync(aligned)) rmSync(aligned, { recursive: true, force: true });
  mkdirSync(aligned, { recursive: true });
  let modelDir = best.path;
  let mode = 'sfm';
  // With phone AR poses: move the model into the AR frame (metric scale, gravity up, same
  // coordinates as the scan area). Otherwise level it (Manhattan world) so viewers start upright.
  if (p.align && p.align.length >= 10) {
    progress('mapping', 0.95, 'aligning to the phone\'s AR frame');
    if (await toPhone(p, best.path, aligned)) {
      modelDir = aligned;
      mode = 'sfm-ar';
      say('Aligned the solve to the phone\'s AR coordinates.');
    }
  }
  if (mode === 'sfm') {
    try {
      progress('mapping', 0.95, 'levelling the scene');
      await run(colmap, ['model_orientation_aligner', '--image_path', imagesDir, '--input_path', best.path, '--output_path', aligned,
        '--method', 'MANHATTAN-WORLD'], { log, token });
      modelDir = aligned;
    } catch (e) {
      if (e.cancelled) throw e;
    }
  }
  progress('mapping', 1);
  say(`Model: ${best.stats.images}/${nImages} photos, ${best.stats.points} points, ${best.stats.reprojError.toFixed(2)} px error.`);
  const models = lensesOf(p).map((c) => (c ? c.model : 'SIMPLE_RADIAL'));
  return { modelDir, stats: best.stats, mode, needsUndistort: models.some((m) => !/PINHOLE/.test(m)) };
}
