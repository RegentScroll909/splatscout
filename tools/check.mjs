// Self-checks for the platform-independent core (run: node tools/check.mjs).
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync, mkdirSync, existsSync, readdirSync, rmSync, utimesSync, renameSync, copyFileSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { poseFromEuler } from '../app/js/sources/orientation.js';
import { poseForward, poseUp, poseRight, poseLookDir, projectPoint, projectionFromIntrinsics, intrinsicsFromProjection, angularVelocity, transformDir, DEG, v3 } from '../app/js/core/math.js';
import { analyzeImage, FlowTracker, edgeSteepness } from '../app/js/core/analyzer.js';
import { SMEARED_PX, SmearGauge, viewShift } from '../app/js/core/motion.js';
import { DirectionSphere, VoxelMap } from '../app/js/core/coverage.js';
import { Keyframer } from '../app/js/core/keyframer.js';
import { colmapText, transformsJson } from '../app/js/core/formats.js';
import { ZipWriter, crc32 } from '../app/js/core/zip.js';
import { Coach } from '../app/js/core/coach.js';
import { analyzeCapture } from '../app/js/core/score.js';
import { sideClusters } from '../app/js/core/facing.js';
import { Bounds } from '../app/js/core/bounds.js';
import { planPass, Guide } from '../app/js/core/guide.js';
import { FloorGrid } from '../app/js/core/floorgrid.js';
import { getTemplate } from '../app/js/core/plans.js';
import { depthToPoints, unprojectIntr } from '../app/js/core/depth.js';
import { depthGrid, setScene, raycast, surfaceNormal, walkable } from '../app/js/sources/demoScene.js';
import { xf, xfInverse, xfPoints, xfPose, xfDelta, solveAlignment, checkAlignment, slideSearch, finish, XF_ID } from '../app/js/core/align.js';
import { makeKey, liveImage } from '../app/js/core/photomatch.js';
import { spaceOf, mainSpace } from '../app/js/core/spaces.js';
import { rebuildCoverage } from '../app/js/core/score.js';

// The simulated depth noise uses Math.random: seed it so every run (and CI) sees the same noise.
let seed = 20261027;
Math.random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

let passed = 0;
const near = (a, b, eps = 1e-4, msg = '') => {
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < eps, `${msg} expected ${b} got ${a.map((x) => x.toFixed(4))}`);
};
const test = (name, fn) => {
  fn();
  passed++;
  console.log('  ok', name);
};

console.log('SplatScout core checks');

test('device orientation: upright portrait facing north', () => {
  const p = poseFromEuler(0, 90, 0, 0);
  near(poseForward(p), [0, 0, -1], 1e-6, 'forward');
  near(poseUp(p), [0, 1, 0], 1e-6, 'up');
  near(poseRight(p), [1, 0, 0], 1e-6, 'right');
});
test('device orientation: turned 90° left faces west', () => {
  near(poseForward(poseFromEuler(90, 90, 0, 0)), [-1, 0, 0], 1e-6);
});
test('device orientation: lying flat looks down', () => {
  near(poseForward(poseFromEuler(0, 0, 0, 0)), [0, -1, 0], 1e-6);
});
test('device orientation: landscape keeps image-up pointing up', () => {
  // Upright facing north, then rolled 90° counter-clockwise (device z axis): gamma = -90 at beta = 0 is
  // the classic landscape pose for a phone held vertically... compose directly instead:
  const p0 = poseFromEuler(0, 90, 0, 0);
  // In landscape with screen angle 90, the camera's up axis must equal device +X. Rebuild the device
  // rotation R0*Rz(90) and check the screen-compensated pose stays upright.
  const c = Math.cos(90 * DEG), s = Math.sin(90 * DEG);
  // device x/y axes after rolling CCW: x' = R0*(c, s, 0), y' = R0*(-s, c, 0)
  const R0x = poseRight(p0), R0y = poseUp(p0);
  const xr = [R0x[0] * c + R0y[0] * s, R0x[1] * c + R0y[1] * s, R0x[2] * c + R0y[2] * s];
  const yr = [-R0x[0] * s + R0y[0] * c, -R0x[1] * s + R0y[1] * c, -R0x[2] * s + R0y[2] * c];
  // Camera up for screen angle 90 is +X_dev (rolled), camera right is -Y_dev (rolled).
  near(xr, [0, 1, 0], 1e-6, 'camera up = device x after CCW roll');
  near(yr.map((v) => -v), [1, 0, 0], 1e-6, 'camera right = -device y after CCW roll');
});

test('projection round trip', () => {
  const intr = { fx: 1500, fy: 1500, cx: 960, cy: 540, w: 1920, h: 1080 };
  const P = projectionFromIntrinsics(intr);
  const back = intrinsicsFromProjection(P, 1920, 1080);
  near([back.fx, back.fy, back.cx, back.cy], [1500, 1500, 960, 540], 1e-3);
  const pose = poseLookDir([0, 1.5, 0], [0, 0, -1]);
  const px = projectPoint(pose, intr, [0.5, 1.5 + 0.25, -2]);
  near(px.slice(0, 2), [960 + (1500 * 0.5) / 2, 540 - (1500 * 0.25) / 2], 1e-3);
});

test('angular velocity sign: yaw left is +y', () => {
  const a = poseLookDir([0, 0, 0], [0, 0, -1]);
  const b = poseLookDir([0, 0, 0], [-Math.sin(0.1), 0, -Math.cos(0.1)]);
  const w = angularVelocity(a, b, 1);
  near(w, [0, 0.1, 0], 1e-5);
});

test('COLMAP export recovers camera centres', () => {
  const pose = poseLookDir([1, 1.6, -2], [0.3, -0.2, -1]);
  const intr = { fx: 1400, fy: 1400, cx: 960, cy: 540, w: 1920, h: 1080 };
  const txt = colmapText([{ name: '0001.jpg', pose, intr }], null);
  const line = txt.images.split('\n').find((l) => l.startsWith('1 '));
  const [, qw, qx, qy, qz, tx, ty, tz] = line.split(' ').map(Number);
  // R from quaternion (world-to-camera), centre = -R^T t
  const R = [
    [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
    [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
    [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
  ];
  const C = [0, 1, 2].map((j) => -(R[0][j] * tx + R[1][j] * ty + R[2][j] * tz));
  near(C, [1, 1.6, -2], 1e-4, 'centre');
  // Camera +Z (row 2 of R) must be the viewing direction.
  near(R[2], poseForward(pose), 1e-4, 'forward');
  assert.match(txt.cameras, /1 PINHOLE 1920 1080 1400 1400 960 540/);
  const tj = JSON.parse(transformsJson([{ name: 'images/0001.jpg', pose, intr }]));
  assert.equal(tj.frames[0].transform_matrix[0][3], 1);
});

function texture(w, h, seed = 1) {
  const g = new Uint8Array(w * h);
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < 300; i++) {
    const x0 = (rnd() * w) | 0, y0 = (rnd() * h) | 0, rw = 4 + ((rnd() * 40) | 0), rh = 4 + ((rnd() * 30) | 0), v = (rnd() * 255) | 0;
    for (let y = y0; y < Math.min(h, y0 + rh); y++) for (let x = x0; x < Math.min(w, x0 + rw); x++) g[y * w + x] = v;
  }
  return g;
}
function boxBlur(g, w, h, r) {
  const o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dx = -r; dx <= r; dx++) { const xx = Math.min(w - 1, Math.max(0, x + dx)); s += g[y * w + xx]; n++; }
    o[y * w + x] = s / n;
  }
  return o;
}

test('sharpness drops with motion blur; texture detects blank frames', () => {
  const w = 640, h = 360, g = texture(w, h);
  const a = analyzeImage(g, w, h), b = analyzeImage(boxBlur(g, w, h, 4), w, h);
  assert.ok(b.sharp < a.sharp * 0.5, `blurred ${b.sharp} vs sharp ${a.sharp}`);
  const blank = analyzeImage(new Uint8Array(w * h).fill(180), w, h);
  assert.ok(blank.texture < 0.01 && a.texture > 0.05, `texture ${a.texture} blank ${blank.texture}`);
});

test('flow tracker measures image shift', () => {
  const W = 200, H = 120, big = texture(W, H, 7);
  const crop = (ox, oy) => {
    const w = 160, h = 90, o = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = big[(y + oy) * W + x + ox];
    return o;
  };
  const f = new FlowTracker();
  f.update(crop(20, 15), 160, 90);
  const r = f.update(crop(14, 18), 160, 90); // camera moved: content shifts +6 x, -3 y
  near([r.tx, r.ty], [6, -3], 0.6, 'shift');
  assert.ok(Math.abs(r.scale - 1) < 0.02);
});

test('flow tracker ignores blank walls and resolves repeated patterns without invented movement', () => {
  const w = 160, h = 90;
  const flow = new FlowTracker();
  const blank = new Uint8Array(w * h).fill(160);
  flow.update(blank, w, h);
  assert.equal(flow.update(blank, w, h), null);

  const checker = (size, dx = 0) => Uint8Array.from({ length: w * h }, (_, i) => {
    const col = Math.floor(((i % w) - dx) / size), row = Math.floor(i / w / size);
    return (col + row) & 1 ? 180 : 60;
  });
  for (const size of [4, 11]) {
    flow.reset();
    flow.update(checker(size), w, h);
    const still = flow.update(checker(size), w, h);
    near([still.tx, still.ty, still.scale], [0, 0, 1], 1e-6, 'stationary checkerboard');
    const moved = flow.update(checker(size, 2), w, h);
    near([moved.tx, moved.ty], [2, 0], 0.1, 'moving checkerboard');
  }
});

test('a manual photo releases the pending automatic candidate and keeps photos in time order', () => {
  const k = new Keyframer();
  let releases = 0;
  const pending = { release: () => releases++ };
  const state = (t, x) => ({ t, pose: poseLookDir([x, 1.4, 0], [0, 0, -1]), depthMed: 2 });
  k.committed(state(1, 0));
  const early = state(2.1, 0.13);
  assert.equal(k.offer({ t: early.t, novelty: k.novelty(early), relSharp: 1, blurRisk: 0, ok: true, data: pending }), null);
  assert.equal(releases, 0);
  k.committed(state(2.25, 0.19)); // manual shutter bypasses offer()
  assert.equal(k.seeking, false);
  assert.equal(releases, 1);
  const later = state(2.45, 0.42);
  const next = k.offer({ t: later.t, novelty: k.novelty(later), relSharp: 0.85, blurRisk: 0.1, ok: true });
  assert.equal(next.commit.t, later.t);
  assert.equal(releases, 1);
});

test('direction sphere counts distinct viewpoints', () => {
  const s = new DirectionSphere();
  const intr = { fx: 800, fy: 800, cx: 640, cy: 360, w: 1280, h: 720 };
  const pose = poseLookDir([0, 1.5, 0], [0, 0, -1]);
  const hit = s.addView(pose, intr, { pos: [0, 1.5, 0], odo: 0 }, 0);
  assert.ok(hit.length > 0);
  s.addView(pose, intr, { pos: [0, 1.5, 0], odo: 0 }, 1); // same spot: not distinct
  assert.equal(s.bins[hit[0]].distinct, 1);
  s.addView(poseLookDir([0.6, 1.5, 0], [0, 0, -1]), intr, { pos: [0.6, 1.5, 0], odo: 0 }, 2);
  assert.equal(s.bins[hit[0]].distinct, 2);
});

/** A flat wall at z = -3 (x -1..1, y 0.5..2) as world points. */
function wallPoints() {
  const w = [];
  for (let x = -1; x <= 1; x += 0.05) for (let y = 0.5; y <= 2; y += 0.05) w.push(x, y, -3);
  return new Float32Array(w);
}

test('voxel map: depth noise in mid-air is carved away, real surfaces stay', () => {
  const v = new VoxelMap(0.2, 7);
  const wall = wallPoints();
  for (let i = 0; i < 3; i++) v.integrate(wall, [0, 1.4, 0]);
  // A blob of noise between the camera and the wall, seen in two frames...
  v.integrate(new Float32Array([0.1, 1.3, -1.5]), [0, 1.4, 0]);
  v.integrate(new Float32Array([0.1, 1.3, -1.5]), [0.05, 1.4, 0]);
  assert.ok(v.isSolidAt(0.1, 1.3, -1.5), 'noise first looks solid');
  // ...then the wall behind it is seen straight through it a few more times.
  for (let i = 0; i < 6; i++) v.integrate(wall, [0, 1.4, 0]);
  assert.ok(!v.isSolidAt(0.1, 1.3, -1.5), 'noise carved');
  assert.ok(v.isSolidAt(0.1, 1.3, -2.99), 'wall kept');
});

test('voxel map counts the angles each surface was photographed from', () => {
  const v = new VoxelMap(0.2, 7);
  const wall = wallPoints();
  const intr = { fx: 900, fy: 900, cx: 640, cy: 360, w: 1280, h: 720 };
  const shots = [[0, 1.4, 0], [1, 1.4, 0], [-1, 1.4, 0]];
  for (const p of shots) v.integrate(wall, p);
  for (const p of shots) {
    const pose = poseLookDir(p, [-p[0] / 3, 0, -1]);
    // Depth image of the wall as this camera sees it.
    const nx = 40, ny = 30, d = new Float32Array(nx * ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const dc = [((i + 0.5) / nx * intr.w - intr.cx) / intr.fx, -((j + 0.5) / ny * intr.h - intr.cy) / intr.fy, -1];
      const dw = [pose[0] * dc[0] + pose[4] * dc[1] + pose[8] * dc[2], pose[1] * dc[0] + pose[5] * dc[1] + pose[9] * dc[2], pose[2] * dc[0] + pose[6] * dc[1] + pose[10] * dc[2]];
      const t = (-3 - p[2]) / dw[2];
      const hit = [p[0] + dw[0] * t, p[1] + dw[1] * t];
      if (t > 0 && Math.abs(hit[0]) <= 1 && hit[1] >= 0.5 && hit[1] <= 2) d[j * nx + i] = t;
    }
    v.observeView(pose, intr, { d, nx, ny });
  }
  const st = v.stats();
  assert.ok(st.solid > 50, 'wall mapped');
  assert.ok(st.q3 / st.solid > 0.5, `most of the wall seen from 3 angles: ${JSON.stringify(st)}`);
});

test('depth filter drops flying pixels between a near object and the wall behind it', () => {
  const intr = { fx: 500, fy: 500, cx: 320, cy: 240, w: 640, h: 480 };
  const nx = 40, ny = 30, D = new Float32Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    // Near box on the left, wall on the right, and the sensor's smoothing in between.
    D[j * nx + i] = i < 18 ? 1.5 : i === 18 ? 2.2 : i === 19 ? 3.0 : 4;
  }
  const pose = poseLookDir([0, 0, 0], [0, 0, -1]);
  const r = depthToPoints(D, nx, ny, unprojectIntr(intr), pose);
  for (let j = 1; j < ny - 1; j++) {
    assert.equal(r.d[j * nx + 18], 0, 'smeared sample dropped');
    assert.equal(r.d[j * nx + 19], 0, 'smeared sample dropped');
    assert.ok(r.d[j * nx + 10] > 0 && r.d[j * nx + 30] > 0, 'surfaces kept');
  }
});

test('scan area: outline with margin, floor, skipped spots', () => {
  const b = new Bounds({ poly: [[0, 0], [0, 4], [6, 4], [6, 0]], floorY: 0 });
  assert.ok(b.contains(3, 1, 2), 'inside');
  assert.ok(b.contains(6.2, 1, 2), 'wall on the outline counts');
  assert.ok(!b.contains(8, 1, 2), 'seen through a window');
  assert.ok(!b.contains(3, -1, 2), 'below the floor');
  b.addSkip([3, 1, 2], 0.5);
  assert.ok(!b.contains(3.2, 1, 2), 'skipped spot');
  assert.ok(Math.abs(b.area - 24) < 1e-9);
});

test('guide: a room lap faces into the room and sidesteps to the right', () => {
  const room = getTemplate('room');
  const b = new Bounds({ poly: [[-4, -3.5], [4, -3.5], [4, 3.5], [-4, 3.5]], floorY: 0 });
  const st = planPass(room.passes[0].guide, b, room.passes[0], [0, 1.4, 2.4]);
  assert.ok(st.length > 40);
  const s0 = st[0], s1 = st[1];
  assert.ok(Math.abs(s0.pos[2] - 2.5) < 0.05 && Math.abs(s0.pos[1] - 1.4) < 1e-6, 'starts on the near side, 1 m from the wall');
  assert.ok(s0.aim[2] < -0.8, 'aims across the room');
  const walk = [s1.pos[0] - s0.pos[0], s1.pos[2] - s0.pos[2]];
  const right = [-s0.aim[2], s0.aim[0]]; // right of a horizontal heading (x, z)
  assert.ok(walk[0] * right[0] + walk[1] * right[1] > 0, 'walks to the right');
});

test('guide: photos along the path complete the pass', () => {
  const room = getTemplate('room');
  const b = new Bounds({ poly: [[0, 0], [5, 0], [5, 4], [0, 4]], floorY: 0 });
  const g = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g.setPass(room.passes[0], [2.5, 1.4, 3]);
  let state = g.update({ pos: [2.5, 1.4, 3], fwd: [0, 0, -1], t: 0 });
  assert.ok(state.next && state.instruction, 'has a target');
  for (const st of g.stations) g.onPhoto(poseLookDir(st.pos, st.aim));
  state = g.update({ pos: g.stations[g.stations.length - 1].pos, fwd: [0, 0, -1], t: 1 });
  assert.equal(g.progress(), 1);
  assert.ok(state.complete, 'pass complete');
});

test('guide: never sends you back to a spot you just walked past', () => {
  const room = getTemplate('room');
  const b = new Bounds({ poly: [[0, 0], [6, 0], [6, 5], [0, 5]], floorY: 0 });
  const g = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g.setPass(room.passes[0], [3, 1.4, 4]);
  g.update({ pos: g.stations[0].pos, fwd: g.stations[0].aim, t: 0 });
  // Walk along the path without any photo landing, then stand a little past station 4.
  for (let i = 1; i <= 4; i++) g.update({ pos: g.stations[i].pos, fwd: g.stations[i].aim, t: i * 0.5 });
  const a = g.stations[4].pos, c = g.stations[5].pos;
  const L = Math.hypot(c[0] - a[0], c[2] - a[2]);
  const past = [a[0] + ((c[0] - a[0]) / L) * 0.2, 1.4, a[2] + ((c[2] - a[2]) / L) * 0.2];
  const st = g.update({ pos: past, fwd: g.stations[4].aim, t: 3 });
  assert.ok(g.stations.indexOf(st.next) >= 5, `next is ahead (got ${g.stations.indexOf(st.next)})`);
  assert.notEqual(st.phase, 'walk', 'close enough to just carry on');
});

test('guide: standing on a spot completes it; a spot that can\'t be reached is skipped', () => {
  const room = getTemplate('room');
  const b = new Bounds({ poly: [[0, 0], [6, 0], [6, 5], [0, 5]], floorY: 0 });
  const g = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g.setPass(room.passes[0], [3, 1.4, 4]);
  const s0 = g.stations[0];
  let st = g.update({ pos: s0.pos, fwd: s0.aim, t: 0 });
  assert.equal(st.next, s0);
  assert.ok(st.wantPhoto, 'asks for a photo here');
  g.update({ pos: s0.pos, fwd: s0.aim, t: 1 });
  g.update({ pos: s0.pos, fwd: s0.aim, t: 3.6 });
  assert.ok(s0.done, 'done after standing there, aimed, for a moment');
  // Next spot: the user hovers 1.5 m away and never gets there.
  st = g.update({ pos: [s0.pos[0], 1.4, s0.pos[2] - 1.5], fwd: [0, 0, 1], t: 4 });
  const target = st.next;
  let skipped = false;
  for (let t = 4.5; t < 22 && !skipped; t += 0.5) skipped = g.update({ pos: [s0.pos[0], 1.4, s0.pos[2] - 1.5], fwd: [0, 0, 1], t }).skipped;
  assert.ok(skipped && target.transit, 'skipped after ~15 s');
});

// The overhead and low laps, from a real scan (Memorial Union, Nov 2026): held at eye level the phone was at
// 1.57 m; the "overhead" lap was walked at 1.70 m tilted down 16°, and the "low" lap at 1.44 m tilted up 14°.
// The overhead lap counted the eye-level lap's photos as its own; the low lap never counted anything, and the
// guide sent its holder back for each missed spot in turn, eight minutes and 475 photos.
const tiltedPose = (pos, headingAim, pitchDeg) => {
  const l = Math.hypot(headingAim[0], headingAim[2]) || 1, c = Math.cos(pitchDeg * DEG);
  return poseLookDir(pos, [(headingAim[0] / l) * c, Math.sin(pitchDeg * DEG), (headingAim[2] / l) * c]);
};
test('guide: the overhead lap counts photos from above your head, not the eye-level lap\'s', () => {
  const room = getTemplate('room');
  const [mid, high] = room.passes;
  const b = new Bounds({ poly: [[0, 0], [6, 0], [6, 5], [0, 5]], floorY: 0 });
  const g = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g.setPass(high, [3, 1.6, 4]);
  // The eye-level lap's photos, as the session hands them over when a pass starts.
  for (const st of planPass(mid.guide, b, mid, [3, 1.6, 4])) g.onPhoto(tiltedPose([st.pos[0], 1.57, st.pos[2]], st.aim, -11));
  assert.equal(g.progress(), 0, 'eye-level photos don\'t count for the overhead lap (they did: 55% of a real lap)');
  // The real scan's "overhead" photos: barely raised, barely tilted.
  for (const st of g.stations) g.onPhoto(tiltedPose([st.pos[0], 1.7, st.pos[2]], st.aim, -16));
  assert.equal(g.progress(), 0, '1.7 m, tilted down 16°: not overhead');
  // Arms up, tilted down about 30°: it counts.
  for (const st of g.stations) g.onPhoto(tiltedPose([st.pos[0], 1.85, st.pos[2]], st.aim, -30));
  assert.equal(g.progress(), 1);
  // The eye-level lap itself still takes its photos as before.
  const g2 = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g2.setPass(mid, [3, 1.6, 4]);
  for (const st of g2.stations) g2.onPhoto(tiltedPose([st.pos[0], 1.57, st.pos[2]], st.aim, -11));
  assert.equal(g2.progress(), 1);
});

test('guide: the low lap at chest height says to lower the phone, and ends instead of looping', () => {
  const room = getTemplate('room');
  const low = room.passes[2];
  const b = new Bounds({ poly: [[0, 0], [6, 0], [6, 5], [0, 5]], floorY: 0 });
  const g = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g.setPass(low, [3, 1.45, 4]);
  const S = g.stations;
  const at = (st, y) => [st.pos[0], y, st.pos[2]];
  let st = g.update({ pos: at(S[0], 1.45), fwd: tiltedPose(at(S[0], 1.45), S[0].aim, 14).slice(8, 11).map((v) => -v), t: 0 });
  assert.deepEqual([st.phase, st.heightOff, st.wantPhoto], ['height', 'down', false]);
  assert.match(st.instruction.title, /Lower the phone to waist height/);
  assert.match(st.instruction.detail, /1\.4 m/);
  // Standing there at chest height, aimed, for a while: the spot neither counts nor gets skipped.
  for (let t = 0.5; t < 30; t += 0.5) st = g.update({ pos: at(S[0], 1.45), fwd: S[0].aim, t });
  assert.ok(!S[0].done && !S[0].transit, 'still waiting for the phone to come down');
  // Walk the whole lap at 1.45 m, photos all the way (the real scan's): none count, and at the end of the path the
  // pass ends, partly done, instead of sending you back to each missed spot.
  let t = 30;
  for (const s of S) {
    t += 0.6;
    g.onPhoto(tiltedPose(at(s, 1.45), s.aim, 14));
    st = g.update({ pos: at(s, 1.45), fwd: s.aim, t });
    if (st.complete) break;
  }
  for (let k = 0; k < 6 && !st.complete; k++) st = g.update({ pos: at(S[S.length - 1], 1.45), fwd: S[S.length - 1].aim, t: (t += 0.5) });
  assert.ok(st.complete && st.partial, `ends at the end of the path, partly done (progress ${g.progress()})`);
  assert.equal(g.progress(), 0);
  // Lowered to the waist and tilted up: the lap counts and ends as done.
  const g2 = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g2.setPass(low, [3, 1.0, 4]);
  t = 0;
  for (const s of g2.stations) {
    g2.onPhoto(tiltedPose(at(s, 1.0), s.aim, 24));
    st = g2.update({ pos: at(s, 1.0), fwd: s.aim, t: (t += 0.6) });
  }
  assert.ok(st.complete && !st.partial, 'a lap at the waist completes');
  assert.equal(g2.progress(), 1);
});

test('guide: going back for missed spots stops after a minute', () => {
  const room = getTemplate('room');
  const mid = room.passes[0];
  const b = new Bounds({ poly: [[0, 0], [7, 0], [7, 6], [0, 6]], floorY: 0 });
  const g = new Guide({ template: room, bounds: b, voxels: new VoxelMap(0.2, 7) });
  g.setPass(mid, [3.5, 1.4, 5]);
  const S = g.stations;
  // Every spot photographed but a run of seven in the middle (walked past without a photo landing).
  let st, t = 0;
  S.forEach((s, i) => {
    if (i < 20 || i > 26) g.onPhoto(poseLookDir(s.pos, s.aim));
    st = g.update({ pos: s.pos, fwd: s.aim, t: (t += 0.6) });
  });
  assert.ok(!st.complete && st.missed, 'sent back for the missed spots');
  // Lingering where the lap ended, a step in from it and well away from the missed spots (too far for each to be
  // skipped as unreachable): after a minute, the pass ends.
  const end = S[S.length - 1].pos, far = [end[0] + (3.5 - end[0]) * 0.3, 1.4, end[2] + (3 - end[2]) * 0.3];
  assert.ok(Math.hypot(far[0] - S[23].pos[0], far[2] - S[23].pos[2]) > 3, 'away from the missed spots');
  const t0 = t;
  while (!st.complete && t < t0 + 120) st = g.update({ pos: far, fwd: [0, 0, 1], t: (t += 1) });
  assert.ok(st.complete && st.partial, 'ends, partly done');
  assert.ok(t - t0 <= 62, `after about a minute (${t - t0} s)`);
});

test('grade: a scan without its overhead and low laps isn\'t an A, and says which laps are missing', () => {
  const room = getTemplate('room');
  const bounds = { poly: [[0, 0], [6, 0], [6, 5], [0, 5]], floorY: 0, margin: 0.35, skips: [], segment: 1, space: 100 };
  const b = new Bounds(bounds);
  const intr = { fx: 900, fy: 900, cx: 640, cy: 360, w: 1280, h: 720 };
  const shots = (pass, y, pitch) => planPass(pass.guide, b, pass, null).filter((s) => !s.transit).map((s) => ({ pass: pass.id, pose: tiltedPose([s.pos[0], y, s.pos[2]], s.aim, pitch) }));
  const [mid, high, low, cross] = room.passes;
  const toFrames = (list) => list.map((x, i) => ({ seq: i + 1, segment: 1, space: 100, tracking: '6dof', tracked: true, pass: x.pass, pose: Array.from(x.pose), intr, m: { relSharp: 0.9 }, flags: [], trigger: 'trans', baseline: 0.2 }));
  const capture = (frames) => ({ template: 'room', tracking: '6dof', segments: 1, bounds, boundsBySpace: { 100: bounds }, stats: { gaps: 0 } });
  // The real scan, roughly: an eye-level lap, and the other laps walked at chest height.
  const one = toFrames([...shots(mid, 1.57, -11), ...shots(high, 1.7, -16), ...shots(low, 1.45, 14), ...shots(cross, 1.5, -15)]);
  const r1 = analyzeCapture(one, capture(one));
  const plan = r1.parts.find((p) => p.id === 'plan');
  assert.ok(plan, 'a Capture plan part');
  assert.match(plan.detail, /Eye-level lap 100% · Overhead lap 0% · Low lap 0% · Cross the room 100%/);
  assert.ok(r1.score < 88 && r1.grade !== 'A', `not an A (${r1.score} ${r1.grade})`);
  assert.ok(r1.fixes.some((f) => f.level === 'bad' && /^Overhead lap: 0% .*above your head/.test(f.text)), 'says the overhead lap is missing');
  assert.ok(r1.fixes.some((f) => /^Low lap: 0% .*waist height/.test(f.text)), 'and the low lap');
  // Every lap done as asked: no cap, no fix about the plan.
  const all = toFrames([...shots(mid, 1.5, -8), ...shots(high, 1.9, -33), ...shots(low, 0.95, 26), ...shots(cross, 1.45, -15)]);
  const r2 = analyzeCapture(all, capture(all));
  assert.equal(r2.parts.find((p) => p.id === 'plan').value, 1);
  assert.ok(!r2.fixes.some((f) => /lap: \d+% of its path/.test(f.text)));
  assert.ok(r2.score > r1.score, `${r2.score} > ${r1.score}`);
});

// The practice room's geometry, scanned with a lap: the map new sessions are lined up with.
const W_AR = 1280, H_AR = 576, F_AR = W_AR / 2 / Math.tan(35 * DEG);
const INTR_AR = { fx: F_AR, fy: F_AR, cx: W_AR / 2, cy: H_AR / 2, w: W_AR, h: H_AR };
function practiceMap() {
  const vm = new VoxelMap(0.2, 7);
  for (let k = 0; k < 120; k++) {
    const a = (k / 120) * Math.PI * 2;
    const pos = [Math.cos(a) * 2.6, 1.4, Math.sin(a) * 2.2];
    const pose = poseLookDir(pos, [-Math.cos(a) + 0.3 * Math.sin(a * 3), -0.15, -Math.sin(a)]);
    vm.integrate(depthGrid(pose, INTR_AR, 24, 18, 0.25, 8).xyz, pos);
  }
  return vm;
}
/** A few seconds of looking around from p, reported in an AR session whose coordinates are S⁻¹. */
function lookAround(S, p, look, n = 10, step = 9, mirror = false) {
  const Si = xfInverse(S);
  return Array.from({ length: n }, (_, k) => {
    const h = (look + k * step) * DEG;
    const pose = poseLookDir([p[0] + 0.03 * k, 1.35, p[1]], [Math.sin(h), -0.25 + 0.05 * (k % 3), -Math.cos(h)]);
    const g = depthGrid(pose, INTR_AR, 32, 24, 0.25, 8);
    let xyz = g.xyz, pp = pose;
    if (mirror) {
      xyz = g.xyz.slice();
      for (let i = 0; i < xyz.length; i += 3) xyz[i] = -xyz[i] + 0.3;
      pp = pose.slice();
      pp[12] = -pp[12] + 0.3;
      pp[0] = -pp[0];
      pp[4] = -pp[4];
      pp[8] = -pp[8];
    }
    return { pts: xfPoints(Si, xyz), pose: xfPose(Si, pp), intr: INTR_AR, d: g.d, nx: g.nx, ny: g.ny };
  });
}

test('re-alignment: a new AR session is found in the scan at any heading', () => {
  const vm = practiceMap();
  for (const [yaw, t, p, look] of [[40, [1.2, 0.1, -0.7], [0.5, 0.8], 30], [170, [-2, 0, 1], [-1.5, -1], 200], [-95, [0.3, -0.2, 2.5], [2, -0.5], 100]]) {
    const S = xf(yaw * DEG, t);
    const r = solveAlignment(vm, lookAround(S, p, look), { floorY: 0 });
    const d = xfDelta(r.xf, S, [p[0], 1.3, p[1]]);
    assert.ok(r.ok, `locked (${r.status}, ${JSON.stringify(r.metrics)})`);
    assert.ok(d.dist < 0.1 && d.yaw < 2, `within 10 cm / 2° (got ${d.dist.toFixed(3)} m, ${d.yaw.toFixed(2)}°)`);
  }
});

test('re-alignment: refuses a look-alike room and a plain wall', () => {
  const vm = practiceMap();
  const S = xf(0.7, [0.4, 0, -0.3]);
  const mirrored = solveAlignment(vm, lookAround(S, [0.5, 0.8], 30, 10, 18, true), { floorY: 0 });
  assert.ok(!mirrored.ok, 'mirrored furniture layout is not accepted');
  const Si = xfInverse(S);
  const wall = Array.from({ length: 8 }, (_, k) => {
    const pose = poseLookDir([3.0, 1.4, -0.5 + k * 0.05], [1, -0.05 + 0.02 * (k % 3), 0.05 * (k - 4)]);
    const g = depthGrid(pose, INTR_AR, 32, 24, 0.25, 8);
    return { pts: xfPoints(Si, g.xyz), pose: xfPose(Si, pose), intr: INTR_AR, d: g.d, nx: g.nx, ny: g.ny };
  });
  const r = solveAlignment(vm, wall, { floorY: 0 });
  assert.ok(!r.ok && ['flat', 'ambiguous'].includes(r.status), `a plain wall could be anywhere (${r.status} ${JSON.stringify(r.metrics)} err ${xfDelta(r.xf, S, [3, 1.4, -0.3]).dist.toFixed(2)})`);
});

test('re-alignment: drift check finds a 12 cm offset and leaves a good alignment alone', () => {
  const vm = practiceMap();
  const S = xf(1.5 * DEG, [0.09, 0, -0.08]);
  const r = checkAlignment(vm, lookAround(S, [-2, -1.5], 200, 6, 15), XF_ID, null);
  assert.ok(r.enough, 'enough overlap');
  const d = xfDelta(r.xf, S, [-2, 1.3, -1.5]);
  assert.ok(r.delta.dist > 0.08 && d.dist < 0.05 && d.yaw < 0.8, `found the offset (${r.delta.dist.toFixed(3)} m, error ${d.dist.toFixed(3)} m)`);
  const ok = checkAlignment(vm, lookAround(XF_ID, [-2, -1.5], 200, 6, 15), XF_ID, null);
  assert.ok(ok.delta.dist < 0.08 && ok.through0 < 0.05, `no correction needed (${ok.delta.dist.toFixed(3)} m)`);
});

// ---- The practice hallway: 2.5 m wide, 18 m long, door recesses on both sides.
// A small CPU renderer gives the photos and camera images something hallway-like to match: mostly
// plain walls, some posters with their own block layouts, numbered doors.
const W_IMG = 640, H_IMG = 288;
const hash = (a, b) => { const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return s - Math.floor(s); };
function vnoise(x, y) {
  const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  return (hash(i, j) * (1 - u) + hash(i + 1, j) * u) * (1 - v) + (hash(i, j + 1) * (1 - u) + hash(i + 1, j + 1) * u) * v;
}
function hallShade(p, n) {
  if (Math.abs(n[1]) > 0.5) return 90 + 60 * vnoise(p[0] * 3, p[2] * 3) + 20 * vnoise(p[0] * 20, p[2] * 20);
  const u = Math.abs(n[0]) > 0.5 ? p[2] : p[0];
  let g = 170 + 12 * vnoise(u * 3, p[1] * 3) + 6 * vnoise(u * 18, p[1] * 18);
  if (Math.abs(p[0]) > 1.7 && p[1] < 2.1) {
    const id = Math.floor((p[2] + 30) / 1.2);
    g = 70 + 60 * hash(id, n[0]) + 25 * vnoise(u * 3 + 9, p[1] * 40);
    const px = (p[2] + 30) / 1.2 - id - 0.5, py = p[1] - 1.6;
    if (Math.abs(px) < 0.12 && Math.abs(py) < 0.07) g = 40 + 200 * hash(Math.floor(px * 25), Math.floor(py * 40) + id);
  }
  const cell = Math.floor((u + 0.3) / 1.7), f = (u + 0.3) / 1.7 - cell, h = hash(cell, n[0] * 7 + n[2] * 3);
  if (Math.abs(p[0]) < 1.7 && h > 0.62 && p[1] > 1.15 && p[1] < 2.35 && f > 0.12 && f < 0.88) {
    g = 30 + 200 * hash(Math.floor(f * (5 + Math.floor(h * 4))) + h * 31, Math.floor(p[1] * 7) + h * 13);
    if (p[1] > 1.9 && (p[1] * 28) % 1 > 0.55) g *= 0.4;
  }
  return p[1] < 0.12 ? 60 : g;
}
function hallImage(pose, half = false) {
  const gray = new Uint8Array(W_IMG * H_IMG), o = [pose[12], pose[13], pose[14]];
  for (let j = 0; j < H_IMG; j++) {
    for (let i = 0; i < W_IMG; i++) {
      const d = transformDir(pose, [(i + 0.5 - INTR_AR.cx / 2) / (INTR_AR.fx / 2), -(j + 0.5 - INTR_AR.cy / 2) / (INTR_AR.fy / 2), -1]);
      const L = Math.hypot(d[0], d[1], d[2]), t = raycast(o, [d[0] / L, d[1] / L, d[2] / L]);
      const p = [o[0] + (d[0] / L) * t, o[1] + (d[1] / L) * t, o[2] + (d[2] / L) * t];
      gray[j * W_IMG + i] = Math.max(0, Math.min(255, hallShade(p, surfaceNormal(p))));
    }
  }
  if (!half) return gray;
  // Thumbnails are scaled down from the full photo.
  const small = new Uint8Array((W_IMG / 2) * (H_IMG / 2));
  for (let y = 0; y < H_IMG / 2; y++) {
    for (let x = 0; x < W_IMG / 2; x++) {
      const k = 2 * y * W_IMG + 2 * x;
      small[y * (W_IMG / 2) + x] = (gray[k] + gray[k + 1] + gray[k + W_IMG] + gray[k + W_IMG + 1]) / 4;
    }
  }
  return small;
}
/** A crab-walk scan of the hallway: coverage map and photo keys (from thumbnails, as when resuming). */
function hallScan() {
  setScene('hallway');
  const vm = new VoxelMap(0.2, 7), keys = [];
  for (const side of [1, -1]) {
    for (let z = 8; z >= -8; z -= 0.4) {
      const pos = [-side * 0.55, 1.4, side > 0 ? z : -z];
      const pose = poseLookDir(pos, [side * Math.cos(25 * DEG), -0.1, -side * Math.sin(25 * DEG)]);
      const g = depthGrid(pose, INTR_AR, 40, 30, 0.25, 6);
      vm.integrate(g.xyz, pos);
      if (Math.round(z * 10) % 8 === 0) {
        const k = makeKey(hallImage(pose, true), W_IMG / 2, H_IMG / 2, pose, INTR_AR, g);
        if (k) keys.push(k);
      }
    }
  }
  return { vm, keys };
}
/** Sweeping the phone across one wall at p, in an AR session whose coordinates are S⁻¹. */
function hallLook(S, p, look) {
  const Si = xfInverse(S), frames = [], imgs = [];
  for (let k = 0; k < 12; k++) {
    const h = (look - 30 + k * 6) * DEG;
    const pose = poseLookDir([p[0], 1.35, p[1] - 0.04 * k], [Math.sin(h), -0.15 - 0.25 * Math.abs(Math.sin(k * 0.7)), -Math.cos(h)]);
    const g = depthGrid(pose, INTR_AR, 32, 24, 0.25, 6);
    const raw = xfPose(Si, pose);
    frames.push({ pts: xfPoints(Si, g.xyz), pose: raw, intr: INTR_AR, d: g.d, nx: g.nx, ny: g.ny });
    if (k >= 10) imgs.push(liveImage(hallImage(pose), W_IMG, H_IMG, INTR_AR, raw));
  }
  return { frames, imgs };
}

test('photo match: one spot along a plain hallway stands out', () => {
  const { keys } = hallScan();
  const S = xf(40 * DEG, [1.2, 0.1, -0.7]);
  const L = hallLook(S, [0.3, 3.2], -100);
  // Start 1.5 m off along the hallway (where depth alone can't tell).
  const r = slideSearch({ keys, imgs: L.imgs }, xf(S.yaw, [S.t[0], S.t[1], S.t[2] + 1.5]), [0, 1]);
  setScene('room');
  assert.ok(r && Math.abs(r.s + 1.5) < 0.06, `found the spot (${r && r.s.toFixed(2)} m)`);
  assert.ok(r.score > 0.6 && r.score - r.second > 0.15, `clearly (${r.score.toFixed(2)} vs ${r.second.toFixed(2)} elsewhere)`);
});

test('re-alignment in a hallway: depth alone can\'t say where along it, the photos can', () => {
  const { vm, keys } = hallScan();
  const S = xf(-95 * DEG, [0.3, -0.2, 2.5]), at = [0.2, 1.3, 3.2];
  // The app tries again every 0.8 s with new views: a few tries, and never a wrong lock.
  let placed = null;
  for (let attempt = 0; attempt < 3 && !placed; attempt++) {
    const L = hallLook(S, [0.2, 3.2], 60);
    const depthOnly = solveAlignment(vm, L.frames, { floorY: 0 });
    assert.ok(!depthOnly.ok || xfDelta(depthOnly.xf, S, at).dist < 0.12, `depth alone never locks in the wrong place (${depthOnly.status})`);
    const r = solveAlignment(vm, L.frames, { floorY: 0, photo: { keys, imgs: L.imgs } });
    const d = xfDelta(r.xf, S, at);
    assert.ok(!r.ok || (d.dist < 0.1 && d.yaw < 1.5), `photos never lock in the wrong place (${d.dist.toFixed(2)} m, ${JSON.stringify(r.metrics)})`);
    if (r.ok) placed = d;
  }
  setScene('room');
  assert.ok(placed, 'photos place it within a few tries');
});

test('guide: a hallway outline drawn around its door recesses gets a path off the walls', () => {
  setScene('hallway');
  const vm = new VoxelMap(0.2, 7);
  for (let z = 8; z >= -8; z -= 0.25) {
    for (const h of [50, 90, 130, -50, -90, -130]) {
      const pose = poseLookDir([0, 1.4, z], [Math.sin(h * DEG), -0.2, -Math.cos(h * DEG)]);
      vm.integrate(depthGrid(pose, INTR_AR, 32, 24, 0.25, 6).xyz, [0, 1.4, z]);
    }
  }
  const tpl = getTemplate('hallway');
  // A plain rectangle out to the back of the recesses: its corners are inside the walls.
  const b = new Bounds({ poly: [[-1.75, -8.5], [1.75, -8.5], [1.75, 8.5], [-1.75, 8.5]], floorY: 0 });
  const g = new Guide({ template: tpl, bounds: b, voxels: vm });
  g.setPass(tpl.passes[0], [0, 1.4, 7]);
  const planned = g.stations.filter((s) => !walkable(s.pos[0], s.pos[2])).length;
  g.update({ pos: [0, 1.4, 7], fwd: [0, 0, -1], t: 0 });
  const live = g.stations.filter((s) => !s.off);
  const stuck = live.filter((s) => !walkable(s.pos[0], s.pos[2])).length;
  const close = Math.min(...live.map((s) => g.grid.nearestWall(s.pos[0], s.pos[2]).d));
  setScene('room');
  assert.ok(planned > 20, `the outline alone puts spots against the walls (${planned})`);
  assert.equal(stuck, 0, 'every spot can be stood on');
  assert.ok(close >= 0.45 && live.length > 0.9 * g.stations.length, `spots keep ${close.toFixed(2)} m from walls, ${live.length}/${g.stations.length} kept`);
});

test('guide: the gap pass plans reachable spots and a skipped spot never comes back', () => {
  setScene('room');
  const vm = practiceMap();
  const tpl = getTemplate('room');
  const b = new Bounds({ poly: [[-3.8, -3.3], [3.8, -3.3], [3.8, 3.3], [-3.8, 3.3]], floorY: 0 });
  vm.setBounds(b);
  const g = new Guide({ template: tpl, bounds: b, voxels: vm });
  const pos = [0, 1.3, 1.6], fwd = [0, 0, -1];
  g.setPass(tpl.passes[0], pos);
  g.update({ pos, fwd, t: 0 }); // builds the wall map
  g.setPass(tpl.passes.find((p) => p.guide.kind === 'gaps'), pos); // used to throw once the wall map existed
  let st = g.update({ pos, fwd, t: 1 });
  assert.ok(st.next && !st.complete, 'a gap to fill');
  assert.ok(Math.abs(st.next.pos[1] - 1.3) < 1e-6, 'from the height the phone is held, not one you\'d have to reach');
  assert.ok(g.grid.standable(st.next.pos[0], st.next.pos[2]), 'a spot that can be stood on');
  // Standing on the marker and aimed: the photo is due (the same distance the session uses).
  const on = g.update({ pos: [st.next.pos[0] + 0.3, 1.3, st.next.pos[2]], fwd: st.next.aim, t: 2 });
  assert.ok(on.wantPhoto && on.phase === 'hold', `photo wanted when on the marker (${on.phase})`);
  // Skip it: neither it nor the patch next to it is suggested again, however long it takes.
  const skipped = st.next.target;
  g.skip(3);
  for (const t of [4, 300, 5000]) {
    const p = g.planGap(pos, fwd, t, 0);
    assert.ok(p && v3.dist(p.target, skipped) >= 0.9, `skipped spot stays skipped at t=${t}`);
  }
  setScene('room');
});

test('guide: everywhere you have walked counts as reachable, even past a gap in the depth map', () => {
  // A closed ring of wall around the spot you stand on (a depth speck can close a gap like this).
  const vm = new VoxelMap(0.2, 7);
  const ring = [];
  for (let a = 0; a < 360; a += 4) for (let y = 0.35; y < 1.9; y += 0.15) ring.push(Math.cos(a * DEG) * 0.7, y, Math.sin(a * DEG) * 0.7);
  for (let i = 0; i < 3; i++) vm.integrate(new Float32Array(ring), [0, 1.4, 0], false);
  const box = [-4, 4, -4, 4];
  assert.ok(!new FloorGrid(vm, 0, box).reachFrom([[0, 0]]).reachable(2.5, 2), 'cut off from where you stand alone');
  assert.ok(new FloorGrid(vm, 0, box).reachFrom([[0, 0], [2, 0], [2.5, 1]]).reachable(2.5, 2), 'reachable from where you walked');
});

test('spaces: sessions lined up into one map share coverage; others stay apart', () => {
  const cap = { engine: 'xr', tracking: '6dof', template: 'room' };
  const pts = new Float32Array([1, 1, -2, 1.05, 1, -2, 1, 1.05, -2]);
  const mk = (segment, space) => ({ segment, space, tracked: true, tracking: '6dof', pose: poseLookDir([0, 1.4, 0], [0, 0, -1]), intr: INTR_AR, pts });
  const frames = [mk(1, 100), mk(1, 100), mk(2, 100), mk(3, 300), { ...mk(1), space: undefined }];
  assert.equal(spaceOf(frames[4], cap), 100, 'old photos: their own session\'s space');
  assert.deepEqual(mainSpace(frames, cap), { space: 100, count: 4 });
  assert.equal(rebuildCoverage(frames, getTemplate('room'), cap).segments, 2, 'two separate maps');
});

test('keyframer takes sharp photos while walking (no need to stop)', () => {
  const k = new Keyframer({ hfovDeg: 65, tracking: '6dof' });
  let photos = 0, rushed = 0, t = 0;
  k.committed({ t: 0, pose: poseLookDir([0, 1.4, 0], [0, 0, -1]), odo: 0 });
  // Crab walk at 0.3 m/s, 2 m from the wall; candidates at ~8 Hz with ordinary sharpness.
  for (let i = 0; i < 80; i++) {
    t += 0.125;
    const pose = poseLookDir([0.3 * t, 1.4, 0], [0, 0, -1]);
    const novelty = k.novelty({ t, pose, depthMed: 2 });
    if (novelty < 0.6 && !k.seeking) continue;
    const d = k.offer({ t, relSharp: 0.7 + 0.25 * Math.sin(i * 1.7), blurRisk: 0.45, ok: true, novelty, data: null });
    if (d) {
      photos++;
      if (d.rushed) rushed++;
      k.committed({ t, pose, odo: 0 });
    }
  }
  assert.ok(photos >= 10, `photos ${photos}`);
  assert.equal(rushed, 0);
});

test('keyframer novelty grows with rotation and translation', () => {
  const k = new Keyframer({ hfovDeg: 65, tracking: '6dof' });
  const p0 = poseLookDir([0, 1.5, 0], [0, 0, -1]);
  k.committed({ t: 0, pose: p0, odo: 0 });
  assert.ok(k.novelty({ t: 0.1, pose: p0, depthMed: 2 }) < 0.1);
  assert.ok(k.novelty({ t: 0.5, pose: poseLookDir([0, 1.5, 0], [Math.sin(10 * DEG), 0, -Math.cos(10 * DEG)]), depthMed: 2 }) >= 1);
  assert.ok(k.novelty({ t: 0.5, pose: poseLookDir([0.3, 1.5, 0], [0, 0, -1]), depthMed: 2 }) >= 1);
});

/** The picture dragged by n px: along x, or with `along` = its width along y. */
const drag = (g, n, along = 1) => g.map((_, k) => {
  let v = 0;
  for (let i = 0; i < n; i++) v += g[Math.min(g.length - 1, k + i * along)];
  return v / n;
});
const asRgba = (g, shade = (v) => v) => {
  const px = new Uint8Array(4 * g.length).fill(255);
  g.forEach((v, k) => px.fill(shade(v), 4 * k, 4 * k + 3));
  return px;
};

test('smear: a dragged photo shows at full size, in the direction it was dragged', () => {
  for (const [w, h] of [[960, 430], [430, 960]]) {
    const g = texture(w, h, 7), of = (p, shade) => edgeSteepness(asRgba(p, shade), w, h);
    const sharp = of(g), across = of(drag(g, 5)), down = of(drag(g, 5, w));
    assert.ok(across.x < sharp.x - 0.5 && Math.abs(across.y - sharp.y) < 0.05, `dragged sideways: ${JSON.stringify([sharp, across])}`);
    assert.ok(down.y < sharp.y - 0.5 && Math.abs(down.x - sharp.x) < 0.05, `dragged down: ${JSON.stringify([sharp, down])}`);
    // Contrast and light don't count, and a blank wall says nothing.
    const dim = of(g, (v) => 40 + 0.3 * v);
    assert.ok(Math.abs(dim.x - sharp.x) < 0.02 && Math.abs(dim.y - sharp.y) < 0.02);
    assert.equal(of(new Uint8Array(w * h).fill(170)), null);
    // How far it was dragged, from its edges, how fast the picture moved, and a sharp look a moment before. Without
    // one (or when it's too long ago to be the same view) the guess is on the low side.
    for (const n of [1, 3, 5]) {
      const e = of(drag(g, n)), G = new SmearGauge(), alone = new SmearGauge().judge(e, n * 120, 0).px;
      G.judge(sharp, 120, 0);
      const { px } = G.judge(e, n * 120, 0.3);
      assert.ok(Math.abs(px - n) < 1, `${n} px judged as ${px.toFixed(1)}`);
      assert.ok(alone > 0.6 * n && alone < n + 0.3, `${n} px on its own judged as ${alone.toFixed(1)}`);
      assert.equal(G.judge(e, n * 120, 5).px, alone);
    }
    // The small copy the app went by before: 5 px still count as over half as sharp, which passed as a good photo.
    const small = (p) => analyzeImage(Uint8Array.from({ length: Math.floor(w / 3) * Math.floor(h / 3) }, (_, k) => p[(3 * Math.floor(k / Math.floor(w / 3)) + 1) * w + 3 * (k % Math.floor(w / 3)) + 1]), Math.floor(w / 3), Math.floor(h / 3)).sharp;
    assert.ok(small(drag(g, 5)) / small(g) > 0.5);
  }
});

test('smear: a camera with softer pictures is judged against its own best', () => {
  const G = new SmearGauge(), usual = { x: -2.05, y: -2 };
  const first = G.judge(usual, 150, 0).px;
  for (let i = 0; i < 20; i++) G.judge(usual, 150, 0.12 * i);
  const px = G.judge(usual, 150, 3).px;
  assert.ok(first > 2 && px < 1.7, `${first.toFixed(1)} px at first, then ${px.toFixed(1)}`);
  assert.ok(G.judge({ x: -2.5, y: -2 }, 600, 3.1).px >= SMEARED_PX, 'and its smeared ones still show');
});

test('smear: the picture\'s motion adds up turning and walking the right way round', () => {
  const at = (deg, x = 0) => poseLookDir([x, 1.4, 0], [Math.sin(deg * DEG), 0, -Math.cos(deg * DEG)]);
  const shift = (a, b) => viewShift(a, b, 2, INTR_AR), px = INTR_AR.fx;
  assert.ok(shift(at(3), at(3)) < 0.01);
  assert.ok(Math.abs(shift(at(0), at(0, 0.1)) - 0.05 * px) < 1, '10 cm sideways, 2 m from the wall');
  assert.ok(shift(at(0), at(1)) > px * DEG && shift(at(0), at(1)) < 1.15 * px * DEG, 'one degree');
  // Circling something 2 m away: what the step moves, the turn takes back.
  assert.ok(shift(at(0), at(-2.86, 0.1)) < 0.15 * shift(at(0), at(0, 0.1)));
  assert.ok(shift(at(0), at(2.86, 0.1)) > 1.9 * shift(at(0), at(0, 0.1)));
});

test('keyframer: with the smear known, it waits for a calm moment close by, and takes the best one if there is none', () => {
  // Past a wall 2 m away at 0.3 m/s: a photo is due every 20 cm.
  const at = (t) => poseLookDir([0.3 * t, 1.4, 0], [0, 0, -1]);
  const walk = (smear, judge = (px) => ({ px, steady: -px, drop: 0 })) => {
    const k = new Keyframer({ hfovDeg: 65, tracking: '6dof' }), photos = [];
    k.committed({ t: 0, pose: at(0), odo: 0 });
    for (let t = 0.03, look = 0, last = 0; t < 14; t += 0.03) {
      const novelty = k.novelty({ t, pose: at(t), depthMed: 2 });
      if ((novelty < 0.6 && !k.seeking) || t - look < k.lookEvery - 1e-6) continue;
      look = t;
      const j = judge(smear(t), t);
      const d = k.offer({ t, relSharp: 1, blurRisk: 0.3, ok: true, novelty, smear: j.px, steady: j.steady, drop: j.drop, data: smear(t) });
      if (!d) continue;
      const c = d.commit;
      photos.push({ px: c.data, gap: (0.3 * (c.t - last)) / 0.2, rushed: d.rushed });
      last = c.t;
      k.committed({ t: c.t, pose: at(c.t), odo: 0 });
    }
    return photos;
  };
  const most = (l, f) => Math.max(...l.map(f)).toFixed(2);
  const calm = walk(() => 1.3);
  assert.ok(calm.length >= 19 && calm.every((p) => p.gap < 1.1), `calm: ${calm.length} photos, at most ${most(calm, (p) => p.gap)} apart`);
  // A shaking hand, smeared by 1 to 4.6 px: half of all moments are over 2.8.
  const shaky = walk((t) => 2.8 + 1.8 * Math.sin(t * 9));
  assert.ok(shaky.length >= 16 && shaky.every((p) => p.px <= 2.5 && p.gap < 1.35), `shaky: ${shaky.length} photos, up to ${most(shaky, (p) => p.px)} px, ${most(shaky, (p) => p.gap)} apart`);
  // Too fast all the time: no hole, the least smeared one, and not called rushed (its smear is marked).
  const fast = walk((t) => 4.4 + Math.sin(t * 9));
  assert.ok(fast.length >= 13 && fast.every((p) => p.px < 4.6 && p.gap < 1.65 && !p.rushed), `fast: ${fast.length} photos, up to ${most(fast, (p) => p.px)} px, ${most(fast, (p) => p.gap)} apart`);
  // Crisp print dragged by 3 px still has steeper edges than most sharp photos (measured on a real one, dragged by 1 to
  // 5 px). On its own it passes as sharp; next to the calm moment just before, it doesn't.
  const print = [-0.93, -1.04, -1.18, -1.33, -1.46], edges = (px) => ({ x: print[Math.floor(px) - 1] + (px % 1) * (print[Math.min(4, Math.floor(px))] - print[Math.floor(px) - 1]), y: -0.81 });
  assert.ok(new SmearGauge().judge(edges(3), 360, 0).px < 1.8, 'on its own');
  const G = new SmearGauge(), hand = (t) => Math.max(1, 2.6 + 1.8 * Math.sin(t * 9));
  const poster = walk(hand, (px, t) => G.judge(edges(px), px * 120, t)), dragged = poster.filter((p) => p.px > 2.3).length;
  assert.ok(poster.length >= 16 && dragged <= 1 && poster.every((p) => p.gap < 1.5), `crisp print: ${dragged} of ${poster.length} dragged, up to ${most(poster, (p) => p.px)} px, ${most(poster, (p) => p.gap)} apart`);
});

test('coach prioritises critical issues and has hysteresis', () => {
  const c = new Coach();
  const base = { trackState: 'ok', rotSpeed: 5, linSpeed: 0.1, flowSpeed: 0.05, relSharp: 0.9, blurRisk: 0, mean: 120, clipHi: 0, clipLo: 0, texture: 0.2, depthMed: 1.5 };
  let r = c.update({ ...base, t: 0 });
  assert.equal(r.primary.level, 'good');
  r = c.update({ ...base, t: 1, rotSpeed: 60 });
  r = c.update({ ...base, t: 1.4, rotSpeed: 60 });
  assert.equal(r.primary.id, 'fast');
  r = c.update({ ...base, t: 1.6 });
  assert.equal(r.primary.id, 'fast', 'still shown during hysteresis');
  r = c.update({ ...base, t: 3 });
  assert.equal(r.primary.level, 'good');
});

test('coach: in front of a plain wall it asks for slower turns, and slipping tracking comes first', () => {
  const base = { trackState: 'ok', rotSpeed: 5, linSpeed: 0.1, flowSpeed: 0.05, relSharp: 0.9, blurRisk: 0, mean: 120, clipHi: 0, clipLo: 0, texture: 0.2, depthMed: 2 };
  // 20°/s: fine with detail in view, too fast at a plain wall.
  let c = new Coach();
  c.update({ ...base, t: 0, rotSpeed: 20 });
  assert.notEqual(c.update({ ...base, t: 0.5, rotSpeed: 20 }).primary.id, 'fast');
  c = new Coach();
  c.update({ ...base, t: 0, rotSpeed: 20, texture: 0.04 });
  const r = c.update({ ...base, t: 0.5, rotSpeed: 20, texture: 0.04 });
  assert.equal(r.primary.id, 'fast');
  assert.match(r.primary.title, /slowly/);
  // A plain wall up close warns before it gets blank.
  c = new Coach();
  c.update({ ...base, t: 0, texture: 0.04, depthMed: 0.8 });
  assert.equal(c.update({ ...base, t: 1, texture: 0.04, depthMed: 0.8 }).primary.id, 'lowtex');
  // Tracking slipping outranks everything but a lost one.
  c = new Coach();
  c.update({ ...base, t: 0, trackState: 'limited', relSharp: 0.3, blurRisk: 0.8 });
  assert.equal(c.update({ ...base, t: 1, trackState: 'limited', relSharp: 0.3, blurRisk: 0.8 }).primary.id, 'limited');
});

test('surfaces photographed only from the side: found, warned about, and the gap pass stands you in front of them', () => {
  // The end panel of a kitchen island: 1.6 m wide, 1 m high, facing +z, on a floor. Photos from beside it only.
  const intr = { fx: 460, fy: 460, cx: 320, cy: 240, w: 640, h: 480 }, nx = 64, ny = 48;
  const panel = [0, 0.5, 0];
  const shoot = (pos, look = panel) => {
    const pose = poseLookDir(pos, v3.norm(v3.sub(look, pos)));
    const pts = [], dimg = new Array(nx * ny).fill(0);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const d = transformDir(pose, [((i + 0.5) * 10 - 320) / 460, (240 - (j + 0.5) * 10) / 460, -1]);
      let best = Infinity;
      const toPanel = -pos[2] / d[2];
      if (toPanel > 0 && Math.abs(pos[0] + d[0] * toPanel) < 0.8 && pos[1] + d[1] * toPanel > 0 && pos[1] + d[1] * toPanel < 1) best = toPanel;
      const toFloor = -pos[1] / d[1];
      if (toFloor > 0 && toFloor < Math.min(best, 5)) best = toFloor;
      if (best === Infinity) continue;
      dimg[j * nx + i] = Math.round(best * 1000);
      pts.push(pos[0] + d[0] * best, pos[1] + d[1] * best, pos[2] + d[2] * best);
    }
    return { pose: Array.from(pose), intr, pts: new Float32Array(pts), dimg, dnx: nx, dny: ny, space: 100, segment: 1, tracking: '6dof', tracked: true, m: { relSharp: 0.9 }, flags: [], trigger: 'trans', baseline: 0.2 };
  };
  const slanted = [];
  for (const side of [-1, 1]) for (const a of [62, 66, 70, 74, 78]) for (const y of [0.9, 1.4, 1.7]) slanted.push(shoot([side * 2 * Math.sin(a * DEG), y, 2 * Math.cos(a * DEG)]));
  const bounds = { poly: [[-3, -3], [3, -3], [3, 3], [-3, 3]], floorY: 0, margin: 0.35, skips: [], segment: 1, space: 100 };
  const capture = { template: 'room', tracking: '6dof', segments: 1, bounds, boundsBySpace: { 100: bounds }, stats: { gaps: 0 } };
  const grade = (frames) => analyzeCapture(frames.map((f, i) => ({ ...f, seq: i + 1 })), capture);
  const told = (r) => r.fixes.find((f) => /only photographed from the side/.test(f.text));
  const r = grade(slanted);
  const on = [...r.voxels.vox.values()].filter((v) => VoxelMap.isSolid(v) && Math.abs(v.sz / v.n) < 0.05 && v.sy / v.n > 0.3 && v.sy / v.n < 0.8);
  const done = on.filter((v) => VoxelMap.quality(v) === 3).length;
  assert.ok(on.length > 10 && done > 0.8 * on.length, `the coverage map alone calls it done (${done} of ${on.length})`);
  assert.ok(told(r) && told(r).level === 'warn', 'the grade warns');
  const [c, ...more] = sideClusters(r.voxels);
  assert.ok(c && !more.length, 'one patch, not the floor');
  assert.ok(c.face[2] > 0.98 && v3.dist(c.center, panel) < 0.35, `the panel, facing the phone (${c.face} at ${c.center})`);
  // The gap pass: stand in front of it, and it isn't over while that's still to do.
  const tpl = getTemplate('room'), g = new Guide({ template: tpl, bounds: r.bounds, voxels: r.voxels });
  g.setPass(tpl.passes.find((p) => p.guide.kind === 'gaps'), [1.8, 1.4, 0.9]);
  r.voxels.weakClusters = () => []; // nothing else to do
  const st = g.update({ pos: [1.8, 1.4, 0.9], fwd: [-1, 0, 0], t: 1 });
  assert.ok(st.next && !st.complete, 'still something to do');
  assert.ok(-v3.dot(st.next.aim, [0, 0, 1]) > Math.cos(46 * DEG), 'facing it');
  assert.match(st.instruction.detail, /only photographed from the side.*Stand in front of it/);
  // Photographed from there, and from wherever it says next: no warning and no marker after a photo or three.
  const front = [shoot(st.next.pos, st.next.target)];
  let after = grade([...slanted, ...front]);
  for (; sideClusters(after.voxels).length && front.length < 3; after = grade([...slanted, ...front])) {
    const p = sideClusters(after.voxels)[0];
    front.push(shoot([p.center[0] + p.face[0] * 1.5, 1.4, p.center[2] + p.face[2] * 1.5], p.center));
  }
  assert.ok(!told(after), 'the warning goes');
  assert.equal(sideClusters(after.voxels).length, 0);
});

test('score: well-covered posed capture grades well', () => {
  const frames = [];
  const intr = { fx: 900, fy: 900, cx: 640, cy: 360, w: 1280, h: 720 };
  let seq = 0;
  for (const [y, pitch] of [[1.4, -5], [1.9, -30], [0.9, 25]]) {
    for (let i = 0; i < 70; i++) {
      const a = (i / 70) * Math.PI * 2;
      const pos = [Math.cos(a) * 2.5, y, Math.sin(a) * 2];
      const fwd = [-Math.cos(a) * Math.cos(pitch * DEG), Math.sin(pitch * DEG), -Math.sin(a) * Math.cos(pitch * DEG)];
      const pose = poseLookDir(pos, fwd);
      const pts = [];
      for (let k = 0; k < 40; k++) {
        const t = 1.5 + (k % 5) * 0.4;
        const off = ((k / 5) | 0) * 0.15 - 0.5;
        pts.push(pos[0] + fwd[0] * t + off * Math.sin(a), pos[1] + fwd[1] * t, pos[2] + fwd[2] * t - off * Math.cos(a));
      }
      frames.push({ seq: ++seq, segment: 1, tracking: '6dof', tracked: true, pose: Array.from(pose), intr, m: { relSharp: 0.9 }, flags: [], trigger: 'trans', baseline: 0.2, pts: new Float32Array(pts) });
    }
  }
  const r = analyzeCapture(frames, { template: 'room', tracking: '6dof', stats: { gaps: 0 } });
  assert.ok(r.score >= 60, `score ${r.score} ${JSON.stringify(r.parts.map((p) => [p.id, +p.value.toFixed(2)]))}`);
});

const zipTest = async () => {
  const z = new ZipWriter();
  const a = new TextEncoder().encode('hello splat');
  await z.add('cap/a.txt', a);
  const blob = new Blob([new Uint8Array([1, 2, 3, 4, 5])]);
  await z.add('cap/images/0001.jpg', blob, crc32(new Uint8Array([1, 2, 3, 4, 5])));
  const out = Buffer.from(await z.finish().arrayBuffer());
  const dir = mkdtempSync(join(tmpdir(), 'ssz-'));
  writeFileSync(join(dir, 't.zip'), out);
  const sys = process.env.SystemRoot || 'C:\\Windows';
  const extractors = process.platform === 'win32'
    ? [[join(sys, 'System32', 'tar.exe'), ['-xf', join(dir, 't.zip'), '-C', dir]],
       [join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${join(dir, 't.zip')}' -DestinationPath '${dir}' -Force`]]]
    : [['unzip', ['-o', join(dir, 't.zip'), '-d', dir]], ['tar', ['-xf', join(dir, 't.zip'), '-C', dir]]];
  let extracted = false;
  for (const [cmd, args] of extractors) {
    try {
      execFileSync(cmd, args, { stdio: 'ignore' });
      extracted = true;
      break;
    } catch {}
  }
  assert.ok(extracted, 'no zip extractor available');
  assert.equal(readFileSync(join(dir, 'cap', 'a.txt'), 'utf8'), 'hello splat');
  assert.deepEqual([...readFileSync(join(dir, 'cap', 'images', '0001.jpg'))], [1, 2, 3, 4, 5]);
  passed++;
  console.log('  ok zip archive extracts with the system unzip tool');
};
await zipTest();

// ---- SplatStation
const { listZip, extractZip, readZipText } = await import('../station/lib/zipread.mjs');
const { posePairs, posedPairs, renumberModel, strayedFromAR, imagesFromText } = await import('../station/lib/colmap.mjs');
const stationZip = async () => {
  const z = new ZipWriter();
  await z.add('Hall_Room_20261019/images/0001.jpg', new Uint8Array([9, 8, 7]));
  await z.add('Hall_Room_20261019/splatscout.json', JSON.stringify({ capture: { building: 'Hall' } }));
  const dir = mkdtempSync(join(tmpdir(), 'ssz-'));
  const file = join(dir, 'c.zip');
  writeFileSync(file, Buffer.from(await z.finish().arrayBuffer()));
  assert.equal((await listZip(file)).length, 2);
  assert.equal(JSON.parse(await readZipText(file, 'splatscout.json')).capture.building, 'Hall');
  await extractZip(file, join(dir, 'out'));
  assert.deepEqual([...readFileSync(join(dir, 'out', 'images', '0001.jpg'))], [9, 8, 7]);
  passed++;
  console.log('  ok station unpacks SplatScout ZIPs (top folder stripped)');
};
await stationZip();

test('station picks matching pairs from AR poses (neighbours + loop closures)', () => {
  const frames = [];
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2;
    frames.push({ name: `${String(i + 1).padStart(4, '0')}.jpg`, pose: Array.from(poseLookDir([Math.cos(a) * 2, 1.5, Math.sin(a) * 2], [-Math.cos(a), 0, -Math.sin(a)])) });
  }
  // A second lap repeats the first: frame 60+k sits where frame k was.
  for (let i = 0; i < 20; i++) frames.push({ name: `${String(61 + i).padStart(4, '0')}.jpg`, pose: frames[i].pose });
  const pairs = posePairs(frames, { temporal: 5, spatial: 10 });
  assert.ok(pairs.includes('0001.jpg 0002.jpg'), 'temporal neighbour');
  assert.ok(pairs.includes('0005.jpg 0065.jpg'), 'loop closure between laps');
  assert.ok(pairs.length < (80 * 79) / 2 / 3, 'far fewer pairs than exhaustive');
});

const { CloseUp, CLOSE_DIST } = await import('../app/js/core/closeup.js');
const { closeupsOf } = await import('../app/js/data/exporter.js');
const { closeupLooks } = await import('../station/lib/pipeline.mjs');
test('close-up: three views of a sign from 60 cm, guided there, each photo counted for its view', () => {
  // A sign on a wall (z = 0, facing +z) 1.5 m up; the phone 3 m away, off to one side.
  const cu = new CloseUp({ id: 'c1', point: [1, 1.5, 0], normal: [0, 0, -1], from: [1.5, 1.4, 3], floorY: 0, t: 0 });
  assert.deepEqual(cu.facing.map((v) => v + 0), [0, 0, 1], 'seen from the side the phone is on');
  assert.deepEqual(cu.views.map((v) => v.angle), [0, -28, 28], 'straight on, then from either side');
  for (const v of cu.views) {
    assert.ok(Math.abs(v3.dist(v.pos, cu.point) - CLOSE_DIST) < 1e-9, 'each view 60 cm from it');
    assert.ok(v.pos[1] === 1.5 && v.stand[1] === 0, 'the phone at its height, the marker on the floor');
  }
  const state = (pos, fwd, t) => cu.update({ pos, fwd, t });
  const far = state([1.5, 1.4, 3], [0, 0, -1], 1);
  assert.ok(far.phase === 'walk' && !far.wantPhoto && /walk to the marker/.test(far.instruction.title));
  const back = state([1, 1.5, 1.0], [0, 0, -1], 2);
  assert.ok(back.phase === 'go' && back.instruction.title === 'Closer' && back.carrot[2] < 1, 'on its line but 1 m away: closer');
  const v0 = cu.views[0];
  assert.ok(state(v0.pos, v0.aim, 3).wantPhoto, 'there and aimed: its photo is due');
  const skew = [Math.sin(40 * DEG), 0, -Math.cos(40 * DEG)];
  assert.equal(cu.onPhoto(poseLookDir(v0.pos, skew), 'f0'), null, 'aimed 40° away: not a close-up of it');
  assert.equal(cu.onPhoto(poseLookDir([1, 1.5, 1.2], [0, 0, -1]), 'f1'), null, '1.2 m away: not close enough');
  assert.equal(cu.onPhoto(poseLookDir(v0.pos, v0.aim), 'f2'), cu.views[0]);
  assert.equal(cu.next, cu.views[1], 'on to the next view');
  const v1 = cu.views[1];
  assert.ok(!state(cu.views[2].pos, cu.views[2].aim, 4).wantPhoto, "from the other side's marker: not this view");
  assert.equal(cu.onPhoto(poseLookDir(v1.pos, v1.aim), 'f3'), v1);
  cu.skip(5);
  assert.ok(cu.complete && state(v1.pos, v1.aim, 6).complete);
  assert.deepEqual(cu.record().photos, ['f2', 'f3']);
  assert.equal(cu.record().skipped, 1);
  // A sign above a door, 2.6 m up: looked up at from as close as the phone can be held.
  const hi = new CloseUp({ id: 'c2', point: [0, 2.6, 0], normal: [0, 0, 1], from: [0, 1.4, 2], floorY: 0, t: 0 });
  assert.ok(hi.views[0].pos[1] === 1.9 && hi.reach > CLOSE_DIST && hi.reach < 0.8);
  assert.ok(hi.update({ pos: hi.views[0].pos, fwd: hi.views[0].aim, t: 1 }).wantPhoto, 'and its photo counts from there');
});

test('close-ups in the export, and the station pairs them with the photos that saw the same spot', () => {
  // The export lists each close-up with its photos' file names; one left out of the export drops from it.
  const capture = { closeups: [{ id: 'c1', space: 100, point: [0, 1.5, 0], facing: [0, 0, 1], views: 3, photos: ['p1', 'p2', 'gone'] }, { id: 'c2', space: 100, point: [1, 1, 1], photos: ['gone'] }] };
  const out = closeupsOf(capture, [{ id: 'x' }, { id: 'p1' }, { id: 'p2' }], ['0001.jpg', '0002.jpg', '0003.jpg'], new Map([[100, 1]]));
  assert.deepEqual(out, [{ id: 'c1', part: 1, space: 100, point: [0, 1.5, 0], facing: [0, 0, 1], views: 3, photos: ['images/0002.jpg', 'images/0003.jpg'] }]);
  assert.equal(closeupsOf({}, [], []), undefined, 'none: nothing in the manifest');
  // A walk along a hallway 3 m from a sign at the origin (looking at the wall), then three close-ups of it.
  const L = [0, 1.5, 0];
  const frames = Array.from({ length: 40 }, (_, i) => ({ name: `${String(i + 1).padStart(4, '0')}.jpg`, pose: Array.from(poseLookDir([-6 + i * 0.3, 1.5, 3], [0, 0, -1])) }));
  for (const [k, a] of [0, -28, 28].entries()) {
    const p = [Math.sin(a * DEG) * 0.6, 1.5, Math.cos(a * DEG) * 0.6];
    frames.push({ name: `00${41 + k}.jpg`, pose: Array.from(poseLookDir(p, v3.sub(L, p))), look: L });
  }
  const pairs = new Set(posePairs(frames, { temporal: 2, spatial: 3 }));
  const has = (a, b) => pairs.has(`${a} ${b}`) || pairs.has(`${b} ${a}`);
  assert.ok(has('0021.jpg', '0041.jpg'), 'the close-up and the photo of the sign from 3 m straight in front');
  assert.ok(has('0017.jpg', '0042.jpg'), 'and one from 1.2 m along the hallway, which sees it too');
  assert.ok(!has('0001.jpg', '0041.jpg') && !has('0035.jpg', '0043.jpg'), 'not the photos that don\'t see it');
  // The manifest's close-ups become each photo's `look`, one point shared by a close-up's photos.
  const looks = closeupLooks({ closeups: [{ point: L.slice(), photos: ['images/0041.jpg', 'images/0042.jpg'] }, { point: [NaN, 0, 0], photos: ['images/0001.jpg'] }] });
  assert.ok(looks.get('0041.jpg') === looks.get('0042.jpg') && looks.get('0041.jpg')[1] === 1.5 && !looks.has('0001.jpg'));
});

test('station: AR poses for only some photos (club photos) are matched and numbered the way COLMAP needs', () => {
  const lens = { w: 860, h: 1920, fx: 1374.1, fy: 1374.76, cx: 430, cy: 960 };
  const frames = Array.from({ length: 40 }, (_, i) => {
    const a = (i / 40) * Math.PI * 2;
    return { name: `${String(i + 1).padStart(4, '0')}.jpg`, pose: Array.from(poseLookDir([Math.cos(a) * 2, 1.5, Math.sin(a) * 2], [-Math.cos(a), 0, -Math.sin(a)])), intr: lens };
  });
  const names = [...frames.map((f) => f.name), ...Array.from({ length: 30 }, (_, i) => `${String(41 + i).padStart(4, '0')}.jpg`)];
  assert.deepEqual(posedPairs(frames, frames.map((f) => f.name)), posePairs(frames), 'fully posed: unchanged');
  const almost = posedPairs(frames.slice(0, 38), frames.map((f) => f.name));
  assert.ok(almost.includes('0038.jpg 0039.jpg') && almost.includes('0039.jpg 0040.jpg'), 'the last two photos still get matches');
  const mixed = posedPairs(frames, names), posed = new Set(frames.map((f) => f.name));
  assert.ok(mixed.includes('0041.jpg 0042.jpg'), 'photos without a pose are matched along their own order');
  assert.ok(mixed.some((p) => posed.has(p.split(' ')[0]) !== posed.has(p.split(' ')[1])), 'and against the posed ones');
  // The phone's model numbers the posed photos 1, 2, 3 (here 0003.jpg has no pose); COLMAP's database gave
  // each photo its own camera, frame and rig. point_triangulator needs the database's numbers.
  const model = colmapText([frames[0], frames[1], frames[3]], null);
  const rows = [1, 2, 3, 4].map((k) => ({ image_id: k, name: `${String(k).padStart(4, '0')}.jpg`, camera_id: 10 + k, frame_id: 20 + k, rig_id: 30 + k }));
  const r = renumberModel(model, rows);
  const data = (txt) => txt.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(' '));
  assert.deepEqual([r.kept, r.dropped], [3, 0]);
  assert.deepEqual(data(r.images).map((p) => [p[0], p[8], p[9]]), [['1', '11', '0001.jpg'], ['2', '12', '0002.jpg'], ['4', '14', '0004.jpg']]);
  assert.deepEqual(data(r.images).map((p) => p.slice(1, 8)), data(model.images).map((p) => p.slice(1, 8)), 'the poses themselves are untouched');
  assert.deepEqual(data(r.frames).map((p) => [p[0], p[1], p.slice(9).join(' ')]), [['21', '31', '1 CAMERA 11 1'], ['22', '32', '1 CAMERA 12 2'], ['24', '34', '1 CAMERA 14 4']]);
  assert.deepEqual(data(r.cameras).map((p) => p.join(' ')), [11, 12, 14].map((id) => `${id} PINHOLE 860 1920 1374.1 1374.76 430 960`), 'each photo’s own camera, with the AR lens');
  assert.deepEqual(data(r.rigs).map((p) => p.join(' ')), ['31 1 CAMERA 11', '32 1 CAMERA 12', '34 1 CAMERA 14']);
  assert.deepEqual([renumberModel(model, rows.filter((x) => x.name !== '0002.jpg')).dropped], [1], 'a photo the database doesn’t have is left out');
  // Each camera must be the database's kind: with different lenses each photo has its own SIMPLE_RADIAL one.
  const kind = (model_, w = 860, h = 1920) => rows.map((x) => ({ ...x, camera_model: model_, width: w, height: h }));
  assert.deepEqual(data(renumberModel(model, kind(2)).cameras).map((p) => p.join(' ')), [11, 12, 14].map((id) => `${id} SIMPLE_RADIAL 860 1920 1374.43 430 960 0`), 'the AR lens, with no distortion');
  assert.equal(data(renumberModel(model, kind(1)).cameras)[0].join(' '), '11 PINHOLE 860 1920 1374.1 1374.76 430 960');
  assert.equal(renumberModel(model, kind(2, 430, 960)).kept, 0, 'a photo the database has at another size is left out');
  // After the adjustment: an AR photo moved far on few points is left out; moved far with plenty of points (the
  // tracking's drift corrected), or moved a little, it stays.
  const moved = (f, dx) => ({ ...f, pose: [...f.pose.slice(0, 12), f.pose[12] + dx, f.pose[13], f.pose[14], 1] });
  const counts = [12, 12, 80];
  let at = 0;
  const adjusted = colmapText([moved(frames[0], 0.3), moved(frames[1], 3), moved(frames[2], 3)], null).images
    .replace(/\n\n/g, () => `\n${Array.from({ length: counts[at++] }, (_, k) => `${k}.5 ${k}.5 ${k}`).join(' ')}\n`);
  assert.deepEqual(strayedFromAR(imagesFromText(adjusted), frames), ['0002.jpg']);
});

test('station: matching bridges gaps in tracking, even in a mostly posed scan', () => {
  const names = Array.from({ length: 800 }, (_, i) => String(i + 1).padStart(4, '0') + '.jpg');
  const known = names.flatMap((name, i) => i === 0 || (i >= 380 && i < 419) ? []
    : [{ name, pose: poseLookDir([i / 100, 1.5, 0], [0, 0, -1]) }]);
  const original = posePairs(known);
  const pairs = posedPairs(known, names.slice().reverse()); // the directory listing need not be sorted
  const set = new Set(pairs);
  assert.ok(original.every((pair) => set.has(pair)), 'all existing AR matches are retained');
  assert.ok(pairs.length <= original.length + 28 * 40, 'at most 28 additional matches per unposed photo');
  assert.equal(set.size, pairs.length);
  assert.ok(pairs.every((pair) => { const [a, b] = pair.split(' '); return a < b; }), 'no self or reversed pairs');
  assert.equal(new Set(pairs.flatMap((pair) => pair.split(' '))).size, names.length, 'every photo can be matched');
  assert.ok(set.has('0001.jpg 0002.jpg') && set.has('0399.jpg 0400.jpg'), 'temporal neighbours at the start and in a gap');
  assert.ok(set.has('0380.jpg 0400.jpg') && set.has('0400.jpg 0420.jpg'), 'the middle of a long gap connects to both posed edges');
});

const { cropPly, cropSources, saveUncropped } = await import('../station/lib/crop.mjs');
test('station crops a splat to the scan area', () => {
  // Tiny 3DGS-style PLY: x, y, z, opacity per splat.
  const pts = [[1, 1, 1], [5, 1, 1], [1, -2, 1], [2.9, 0.5, 2.9], [3.4, 0.5, 1]]; // the last one is within the 0.5 m margin
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${pts.length}\nproperty float x\nproperty float y\nproperty float z\nproperty float opacity\nend_header\n`;
  const body = Buffer.alloc(pts.length * 16);
  pts.forEach((p, i) => { body.writeFloatLE(p[0], i * 16); body.writeFloatLE(p[1], i * 16 + 4); body.writeFloatLE(p[2], i * 16 + 8); body.writeFloatLE(i, i * 16 + 12); });
  const dir = mkdtempSync(join(tmpdir(), 'ssc-'));
  writeFileSync(join(dir, 'in.ply'), Buffer.concat([Buffer.from(header, 'latin1'), body]));
  const r = cropPly(join(dir, 'in.ply'), join(dir, 'out.ply'), { poly: [[0, 0], [3, 0], [3, 3], [0, 3]], floorY: 0 });
  assert.deepEqual(r, { kept: 3, removed: 2 }); // outside x, below the floor
  const out = readFileSync(join(dir, 'out.ply'));
  const txt = out.toString('latin1');
  assert.match(txt, /element vertex 3\n/);
  const start = txt.indexOf('end_header\n') + 11;
  assert.deepEqual([0, 1, 2].map((i) => out.readFloatLE(start + i * 16 + 12)), [0, 3, 4]);
});

test('station crop keeps the big background splats and can be changed or undone later', () => {
  // x, y, z, opacity, log-scales; the id rides in opacity. Outside the 3 m square: a small floater
  // (id 1), a big faint blob 6 m out that paints a plain wall (id 2), and one under the floor (id 3).
  const props = ['x', 'y', 'z', 'opacity', 'scale_0', 'scale_1', 'scale_2'];
  const pts = [[1, 1, 1, 0.05], [5, 1, 1, 0.05], [9, 1, 1, 0.8], [1, -2, 1, 0.05], [2, 0.5, 2, 0.05]];
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${pts.length}\n${props.map((p) => `property float ${p}\n`).join('')}end_header\n`;
  const body = Buffer.alloc(pts.length * 28);
  pts.forEach(([x, y, z, s], i) => [x, y, z, i, Math.log(s), Math.log(s / 2), Math.log(s / 4)].forEach((v, k) => body.writeFloatLE(v, i * 28 + k * 4)));
  const dir = mkdtempSync(join(tmpdir(), 'ssc-'));
  const scene = join(dir, 'scene.ply'), outside = join(dir, 'scene.outside.ply');
  writeFileSync(join(dir, 'trained.ply'), Buffer.concat([Buffer.from(header, 'latin1'), body]));
  const ids = (f) => {
    const b = readFileSync(f), s = b.toString('latin1').indexOf('end_header\n') + 11;
    return Array.from({ length: (b.length - s) / 28 }, (_, i) => b.readFloatLE(s + i * 28 + 12)).sort();
  };
  const area = { poly: [[0, 0], [3, 0], [3, 3], [0, 3]], floorY: 0 };
  assert.deepEqual(cropPly(join(dir, 'trained.ply'), scene, area, 0.5, { outside }), { kept: 3, removed: 2 });
  assert.deepEqual(ids(scene), [0, 2, 4], 'the big blob stays');
  assert.deepEqual(ids(outside), [1, 3], 'what was removed is kept beside it');
  // Undo it (keep everything), then crop again: the same result, nothing lost on the way.
  assert.deepEqual(cropPly([scene, outside], scene, null, 0, { outside }), { kept: 5, removed: 0 });
  assert.deepEqual(ids(scene), [0, 1, 2, 3, 4]);
  assert.ok(!existsSync(outside), 'nothing left outside');
  cropPly(scene, scene, area, 0.5, { outside });
  assert.deepEqual(ids(scene), [0, 2, 4]);
  // A wider outline brings the floater back.
  cropPly([scene, outside], scene, { ...area, poly: [[0, 0], [6, 0], [6, 3], [0, 3]] }, 0.5, { outside });
  assert.deepEqual(ids(scene), [0, 1, 2, 4]);
  assert.deepEqual(cropSources(dir, { removed: 1 }), { sources: [scene, outside], whole: true });
  for (const c of [null, { off: true }, { removed: 0 }]) {
    assert.deepEqual(cropSources(dir, c), { sources: [scene], whole: true }, 'ignore left-overs from an older run');
  }
  saveUncropped(join(dir, 'trained.ply'), dir);
  assert.ok(!existsSync(outside));
  assert.deepEqual(ids(scene), [0, 1, 2, 3, 4]);
  assert.deepEqual(cropSources(dir, { removed: 1 }), { sources: [scene], whole: false });
  // A partial write must not turn into zero-filled vertices or replace the current scene.
  writeFileSync(outside, readFileSync(scene).subarray(0, -1));
  assert.throws(() => cropPly([scene, outside], scene, null, 0, { outside }), /Incomplete PLY/);
  assert.deepEqual(ids(scene), [0, 1, 2, 3, 4]);
});

const { clearSpecks } = await import('../station/lib/specks.mjs');
await (async () => {
  // Forty photos from a line at x = 0, all of a wall 4 m away at x = 4 (a point every 5 cm). In between: air.
  const dir = mkdtempSync(join(tmpdir(), 'ssp-')), n = 40;
  const cams = Array.from({ length: n }, (_, i) => [0, 1.5, i * 0.05]);
  const wall = [];
  for (let y = 0.5; y < 2.5; y += 0.05) for (let z = 0; z < 2; z += 0.05) wall.push([4, y, z]);
  writeFileSync(join(dir, 'cameras.txt'), '1 PINHOLE 640 480 500 500 320 240\n');
  writeFileSync(join(dir, 'images.txt'), cams.map((c, i) => `${i + 1} 1 0 0 0 ${c.map((v) => -v).join(' ')} 1 ${i}.jpg\n\n`).join(''));
  writeFileSync(join(dir, 'points3D.txt'), wall.map((p, i) => `${i + 1} ${p.join(' ')} 9 9 9 0.5 ${cams.map((_, k) => `${k + 1} ${i}`).join(' ')}\n`).join(''));
  // x, y, z, opacity, light, sizes; the id rides in f_rest_0.
  const sheet = [0.3, 0.05, 0.0001];
  const splats = [
    [2, 1.5, 1, 0.05, 0, sheet], // 0: a black sheet in mid-air
    [2.5, 1.4, 1, 0.1, 0.1, [0.03, 0.004, 0.003]], // 1: a dark thread
    [2, 1.5, 1, 0.9, 0, sheet], // 2: solid: something real
    [2, 1.5, 1, 0.05, 0.8, sheet], // 3: light
    [2, 1.5, 1, 0.05, 0, [0.3, 0.2, 0.15]], // 4: a soft blob, not a sheet
    [3.99, 1.52, 1.02, 0.05, 0, sheet], // 5: on the wall
    [-3, 1.5, 1, 0.05, 0, sheet], // 6: where no photo looked
  ];
  const props = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'f_rest_0', 'opacity', 'scale_0', 'scale_1', 'scale_2'], S = props.length * 4;
  const body = Buffer.alloc(splats.length * S);
  splats.forEach(([x, y, z, a, l, s], i) => [x, y, z, ...Array(3).fill((l - 0.5) / 0.2820948), i, Math.log(a / (1 - a)), ...s.map(Math.log)].forEach((v, k) => body.writeFloatLE(v, i * S + k * 4)));
  const scene = join(dir, 'scene.ply'), specks = join(dir, 'scene.specks.ply');
  writeFileSync(scene, Buffer.concat([Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${splats.length}\n${props.map((p) => `property float ${p}\n`).join('')}end_header\n`, 'latin1'), body]));
  const ids = (f) => {
    const b = readFileSync(f), at = b.toString('latin1').indexOf('end_header\n') + 11;
    return Array.from({ length: (b.length - at) / S }, (_, i) => b.readFloatLE(at + i * S + 24)).sort();
  };
  assert.deepEqual(await clearSpecks(scene, specks, dir), { kept: 5, removed: 2 });
  assert.deepEqual([ids(scene), ids(specks)], [[2, 3, 4, 5, 6], [0, 1]], 'only what is faint, black, thin and in empty air');
  assert.deepEqual(await clearSpecks(scene, specks, dir), { kept: 5, removed: 2 }, 'the same again');
  assert.deepEqual(cropPly([scene, specks], scene, null), { kept: 7, removed: 0 });
  assert.deepEqual(ids(scene), [0, 1, 2, 3, 4, 5, 6], 'all of it back');
  passed++;
  console.log('  ok dark specks: faint black sheets and threads in air the photos see through, cleared into a file beside the splat and put back');
})();

// ---- walk mode: a made-up splat of two rooms joined by a doorway, in the AR frame (phone at y≈0).
// Floor at y = -1.4 over x 0–6, z 0–4 with a shiny hole in it; textured walls at z = 0, x = 0 and
// x = 3 (doorway at z 1.5–2.5); a plain wall at x = 6 made of a few big flat splats; no wall at
// z = 4 (the floor just ends); a table in the second room; faint floaters in mid-air.
const { buildWalkMap, readCameras, walkMapFor, walkInputs } = await import('../station/lib/walkmap.mjs');
const { decodeMap, Walker, FLOOR, BLOCK, toScene, toWalk } = await import('../station/web/walk.js');
function walkScene() {
  const s = [];
  const add = (x, y, z, a, sc, q = [1, 0, 0, 0]) => s.push({ x, y, z, a, sc, q });
  const F = -1.4;
  for (let x = 0.025; x < 6; x += 0.05) for (let z = 0.025; z < 4; z += 0.05) {
    if (x > 1.0 && x < 1.8 && z > 1.5 && z < 2.3) continue; // shiny patch: nothing reconstructed
    add(x, F, z, 0.6, [0.03, 0.005, 0.03]);
  }
  for (let y = F; y < 1; y += 0.05) {
    for (let x = 0.025; x < 6; x += 0.05) add(x, y, 0, 0.7, [0.03, 0.03, 0.005]);
    for (let z = 0.025; z < 4; z += 0.05) {
      add(0, y, z, 0.7, [0.005, 0.03, 0.03]);
      if (z < 1.5 || z > 2.5 || y > F + 2.1) add(3, y, z, 0.7, [0.005, 0.03, 0.03]);
    }
  }
  // Plain wall: big thin splats every 0.4 m, flat in their own x–y plane, turned 90° about y.
  for (let y = F + 0.2; y < 1; y += 0.4) for (let z = 0.2; z < 4; z += 0.4) add(6, y, z, 0.9, [0.25, 0.25, 0.01], [Math.SQRT1_2, 0, Math.SQRT1_2, 0]);
  for (let x = 4.0; x < 5.0; x += 0.05) for (let z = 0.7; z < 1.3; z += 0.05) add(x, F + 0.75, z, 0.8, [0.03, 0.005, 0.03]); // table top
  for (const [x, z] of [[1.5, 3], [4.5, 2.6], [2.2, 1]]) add(x, F + 1.2, z, 0.3, [0.04, 0.04, 0.04]); // floaters
  return s;
}
function writeWalkPly(file, splats, k = 1, flip = false) {
  const props = ['x', 'y', 'z', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const head = `ply\nformat binary_little_endian 1.0\nelement vertex ${splats.length}\n${props.map((p) => `property float ${p}\n`).join('')}end_header\n`;
  const b = Buffer.alloc(splats.length * props.length * 4);
  splats.forEach((s, i) => {
    // flip = the scene turned upside down (180° about x), as an unposed solve can come out
    const v = [s.x * k, (flip ? -s.y : s.y) * k, (flip ? -s.z : s.z) * k, Math.log(s.a / (1 - s.a)), ...s.sc.map((g) => Math.log(g * k)),
      ...(flip ? [-s.q[1], s.q[0], -s.q[3], s.q[2]] : s.q)];
    v.forEach((x, j) => b.writeFloatLE(x, (i * props.length + j) * 4));
  });
  writeFileSync(file, Buffer.concat([Buffer.from(head, 'latin1'), b]));
}
const walkCams = (k = 1, flip = false) =>
  [[1.5, 0.6], [1.5, 1.4], [1.6, 2.0], [2.4, 2.0], [3.0, 2.0], [3.6, 2.0], [4.4, 2.2], [5.0, 2.8]].map(([x, z], i) => ({
    name: `${String(i + 1).padStart(4, '0')}.jpg`,
    C: [x * k, 0, (flip ? -z : z) * k],
    fwd: [1, 0, 0],
  }));
const walkDir = mkdtempSync(join(tmpdir(), 'ssw-'));
writeWalkPly(join(walkDir, 'scene.ply'), walkScene());
const walkMap = decodeMap(await buildWalkMap(join(walkDir, 'scene.ply'), { cams: walkCams(), up: [0, 1, 0], metric: true }));
// The same scene as an unposed (video) solve might give it: half size and upside down, so up is -y.
writeWalkPly(join(walkDir, 'flipped.ply'), walkScene(), 0.5, true);
const flippedMap = decodeMap(await buildWalkMap(join(walkDir, 'flipped.ply'), { cams: walkCams(0.5, true), up: [0, -1, 0], metric: false }));
{
  // After removing a job, a new walk map can still use the path levelled for the building view.
  const folder = join(walkDir, 'saved');
  mkdirSync(folder);
  const view = { position: [0.75, 0, -0.3], lookAt: [1.75, 0, -0.3], up: [0, -1, 0] };
  const ply = join(walkDir, 'flipped.ply');
  const one = await buildWalkMap(ply, walkInputs({ folder, view }));
  assert.ok(Math.abs(one.scale - flippedMap.scale) < 0.01, 'the start view alone has a non-empty floor search');
  const cams = walkCams(0.5).map((c) => [...c.C, ...c.fwd, 0, 1, 0]);
  writeFileSync(join(folder, 'scene.cameras.json'), JSON.stringify({ rot: [1, 0, 0, 0, -1, 0, 0, 0, -1], cams }));
  const inputs = walkInputs({ folder, view });
  assert.equal(inputs.cams.length, cams.length);
  near(inputs.cams[1].C, walkCams(0.5, true)[1].C);
  const rebuilt = await buildWalkMap(ply, inputs);
  assert.deepEqual(rebuilt.stats, flippedMap.stats);
  // Faint points far below an elevated scene should not shift the floor percentile to zero.
  const raised = walkScene().map((p) => ({ ...p, y: p.y + 20 }));
  writeWalkPly(join(folder, 'raised.ply'), raised.concat(raised.slice(0, 1000).map((p) => ({ ...p, a: 0.001 }))));
  const elevated = await buildWalkMap(join(folder, 'raised.ply'), { metric: false, cams: walkCams().map((c) => ({ ...c, C: [c.C[0], 20, c.C[2]] })) });
  assert.ok(Math.abs(elevated.scale - 1.5 / 1.4) < 0.01);
  passed++;
  console.log('  ok walk map rebuilds from saved cameras or just the start view, ignoring transparent splats');
}
// Walk from (x, z) straight towards (tx, tz) for up to `far` metres; returns where you end up.
const walkTo = (w, x, z, tx, tz, far = 8) => {
  w.place(x, z);
  const d = Math.hypot(tx - x, tz - z);
  for (let s = 0; s < far / 0.05 && Math.hypot(tx - w.x, tz - w.z) > 0.03; s++) {
    const r = Math.hypot(tx - w.x, tz - w.z);
    w.move(((tx - w.x) / r) * Math.min(0.05, r), ((tz - w.z) / r) * Math.min(0.05, r));
  }
  return [w.x, w.z, d];
};

test('walk map: floor found, plain wall, table and doorway sorted out, floor holes filled', () => {
  const m = walkMap;
  assert.ok(Math.abs(m.floorY + 1.4) < 0.05, `floor at ${m.floorY.toFixed(3)}`);
  assert.ok(Math.abs(m.eye - 1.4) < 0.06, `eye height ${m.eye.toFixed(2)}`);
  const w = new Walker(m);
  assert.equal(w.cellAt(4.5, 1.0), BLOCK, 'table blocks');
  assert.equal(w.cellAt(6.0, 2.0), BLOCK, 'plain wall of big flat splats blocks');
  assert.equal(w.cellAt(3.0, 1.0), BLOCK, 'partition wall');
  assert.equal(w.cellAt(3.0, 2.0), FLOOR, 'doorway is open');
  assert.equal(w.cellAt(1.4, 1.9), FLOOR, 'shiny hole in the floor is filled');
  for (const [x, z] of [[1.5, 3], [4.5, 2.6], [2.2, 1]]) assert.equal(w.cellAt(x, z), FLOOR, `floater at ${x},${z} doesn't block`);
  assert.ok(!w.canStand(4.5, 1.0) && w.canStand(1.5, 2.0));
});

// The floor of the space the photos were taken in (what the Campus page counts when a splat in metres has no
// scan outline): here both rooms, through the doorway; inside an outline around the first room, just that one.
const room1Map = await buildWalkMap(join(walkDir, 'scene.ply'), { cams: walkCams().slice(0, 3), up: [0, 1, 0], metric: true, polys: [[[0.1, 0.1], [2.9, 0.1], [2.9, 3.9], [0.1, 3.9]]] });
// A solve can put the odd barely-matched photo kilometres away: it mustn't stretch the map over nothing.
const strayMap = await buildWalkMap(join(walkDir, 'scene.ply'), { cams: [...walkCams(), { name: 'stray.jpg', C: [4800, 3, -1200], fwd: [1, 0, 0] }], up: [0, 1, 0], metric: true });
test('walk map: measures the floor of the space where the photos were taken', () => {
  const both = walkMap.stats.floorArea, one = room1Map.stats.floorArea;
  assert.ok(both > 20 && both < 24, `two rooms of 12 m², less their walls (the table in the second counts): ${both} m²`);
  assert.ok(one > 10 && one < 12.5, `the first room alone, inside its outline: ${one} m²`);
  assert.deepEqual([strayMap.cell, strayMap.W, strayMap.H, strayMap.stats.floorArea], [walkMap.cell, walkMap.W, walkMap.H, both], 'a camera put 5 km away changes nothing');
});

// A shiny floor (Memorial Union "Shake smart" had its floor put at counter height): it trains as a faint layer with a
// "mirror room" of splats under it that paint its reflections, so a counter top holds more level surface than the
// whole floor. A 6 × 4 m room with its floor at y = -1.6 (the phone at 0) and a counter top 0.76 m up along the
// z = 0 wall; and the same room with an ordinary matte floor.
function counterRoom(shiny) {
  const s = [];
  const add = (x, y, z, a, sc, q = [1, 0, 0, 0]) => s.push({ x, y, z, a, sc, q });
  const F = -1.6;
  for (let x = 0.025; x < 6; x += 0.05) for (let z = 0.025; z < 4; z += 0.05) add(x, F, z, shiny ? 0.2 : 0.8, shiny ? [0.015, 0.004, 0.015] : [0.03, 0.004, 0.03]);
  // The mirror room: bright splats 5–65 cm under the shiny floor, turned every way.
  for (let i = 0; shiny && i < 3000; i++) {
    add(Math.random() * 6, F - 0.05 - Math.random() * 0.6, Math.random() * 4, 0.6 + Math.random() * 0.35, [0.045, 0.02, 0.045], [0, 1, 2, 3].map(() => Math.random() - 0.5));
  }
  for (let x = 3.625; x < 5.6; x += 0.05) {
    for (let z = 0.075; z < 0.7; z += 0.05) add(x, F + 0.76, z, 0.95, [0.04, 0.005, 0.04]); // counter top
    for (let y = F + 0.025; y < F + 0.76; y += 0.05) add(x, y, 0.7, 0.9, [0.03, 0.03, 0.005]); // and its front
  }
  return s;
}
const counterCams = [[1, 1.3], [2, 1.3], [3, 1.3], [4, 1.1], [4.6, 1.0], [5.2, 1.1], [5, 2.7], [4, 2.8], [3, 2.8], [2, 2.8], [1, 2.7]]
  .map(([x, z], i) => ({ name: `${String(i + 1).padStart(4, '0')}.jpg`, C: [x, 0, z], fwd: [0, 0, -1] }));
writeWalkPly(join(walkDir, 'shiny.ply'), counterRoom(true));
writeWalkPly(join(walkDir, 'matte.ply'), counterRoom(false));
const shinyMap = await buildWalkMap(join(walkDir, 'shiny.ply'), { cams: counterCams, up: [0, 1, 0], metric: true });
const matteMap = await buildWalkMap(join(walkDir, 'matte.ply'), { cams: counterCams, up: [0, 1, 0], metric: true });
const shinyStartOnly = await buildWalkMap(join(walkDir, 'shiny.ply'), { cams: [counterCams[4]], up: [0, 1, 0], metric: true });
test('walk map: a shiny floor (a faint layer over a mirror room) is the floor, not the brighter counter top above it', () => {
  const at = (m) => m.floorY.toFixed(3);
  // The densest layer of level surface is the counter top: that's all a map from the start view alone (its job gone)
  // has to go by, as too little ground lies under one spot to tell what's under the path.
  assert.ok(Math.abs(shinyStartOnly.floorY + 0.84) < 0.01, `densest layer: the counter top (${at(shinyStartOnly)})`);
  // The floor lies under the phone's whole path, the counter top under a corner of it.
  assert.ok(Math.abs(shinyMap.floorY + 1.6) < 0.02 && !shinyMap.floorGuessed, `shiny floor at ${at(shinyMap)}`);
  assert.ok(Math.abs(shinyMap.eye - 1.6) < 0.03, `eye height ${shinyMap.eye.toFixed(2)}`);
  // An ordinary floor is the densest layer: it stays exactly there.
  assert.ok(Math.abs(matteMap.floorY + 1.6) < 1e-4 && Math.abs(matteMap.eye - 1.6) < 1e-4 && !matteMap.floorGuessed, `matte floor at ${at(matteMap)}`);
  for (const [name, m] of [['shiny', decodeMap(shinyMap)], ['matte', decodeMap(matteMap)]]) {
    const w = new Walker(m);
    assert.equal(w.cellAt(4.6, 0.4), BLOCK, `${name}: the counter blocks`);
    assert.ok(w.canStand(3, 2) && w.canStand(1, 1.3) && w.canStand(4.6, 1.2), `${name}: the room is floor`);
  }
});

test('walker: through the doorway, but not through walls, furniture or off the floor', () => {
  const w = new Walker(walkMap);
  const R = w.radius;
  let [x, z] = walkTo(w, 1.5, 2.0, 4.5, 2.0);
  assert.ok(Math.hypot(x - 4.5, z - 2.0) < 0.05, `through the doorway (ended at ${x.toFixed(2)}, ${z.toFixed(2)})`);
  [x] = walkTo(w, 1.5, 0.8, 4.5, 0.8);
  assert.ok(x < 3 - R + 0.02, `stopped by the partition (x ${x.toFixed(2)})`);
  [x] = walkTo(w, 4.5, 3.0, 9, 3.0);
  assert.ok(x < 6 - R + 0.02 && x > 5.4, `stopped by the plain wall (x ${x.toFixed(2)})`);
  [, z] = walkTo(w, 1.5, 2.0, 1.5, 9);
  assert.ok(z < 4 - R + 0.02 && z > 3.5, `stopped where the floor ends (z ${z.toFixed(2)})`);
  [x, z] = walkTo(w, 4.5, 2.2, 4.5, 0.3);
  assert.ok(z > 1.3 + R - 0.02, `stopped by the table (z ${z.toFixed(2)})`);
  // Walking diagonally into a wall slides along it instead of sticking.
  w.place(1.5, 1.0);
  const z0 = w.z;
  for (let i = 0; i < 40; i++) w.move(0.035, -0.035);
  assert.ok(w.x > 2.0 && z0 - w.z < 1.0 && w.canStand(w.x, w.z), `slid along the wall to ${w.x.toFixed(2)}, ${w.z.toFixed(2)}`);
});

test('walk map: an upside-down splat at an unknown scale comes out the same', () => {
  const m = flippedMap;
  // The phone was 1.4 m up and the estimate assumes 1.5 m, so the scale comes out ~7 % large.
  assert.ok(Math.abs(m.scale - 2) < 0.2, `scale ${m.scale.toFixed(3)}`);
  const w = new Walker(m);
  const at = (x, z) => toWalk(m, [x * 0.5, 0, -z * 0.5]); // scene point of a metric (x, z) in the original
  const door = at(3, 2), table = at(4.5, 1.0), wall = at(3, 1.0);
  assert.equal(w.cellAt(door[0], door[2]), FLOOR);
  assert.equal(w.cellAt(table[0], table[2]), BLOCK);
  assert.equal(w.cellAt(wall[0], wall[2]), BLOCK);
  const plain = at(6, 2);
  assert.equal(w.cellAt(plain[0], plain[2]), BLOCK, 'plain wall of turned big splats');
  const back = toScene(m, toWalk(m, [1, 2, 3]));
  near(back, [1, 2, 3], 1e-5, 'walk frame round trip');
});

const { reachable, barrierWalls, distanceField } = await import('../station/web/walk.js');
// The scan area's outline (the crop outline) is kept with the walk map, in its frame, and so goes to the site in
// walk.json. Here: round the first room of the upside-down, half-size splat, in that splat's own coordinates. A map
// cached before maps kept their outline gets it from the same inputs.
const flipOutline = [[0.1, -0.1], [1.45, -0.1], [1.45, -1.9], [0.1, -1.9]];
const flipInputs = { cams: walkCams(0.5, true), up: [0, -1, 0], metric: false, polys: [flipOutline] };
const outlinedRaw = await walkMapFor(join(walkDir, 'flipped.ply'), flipInputs);
{
  const cache = join(walkDir, 'flipped.walk.json'), { outline, ...before } = JSON.parse(readFileSync(cache, 'utf8'));
  assert.ok(outline && outline.length === 1, 'the cached map has its outline');
  writeFileSync(cache, JSON.stringify(before));
}
const outlinedOld = await walkMapFor(join(walkDir, 'flipped.ply'), flipInputs);
test('walk barriers: on the scan area\'s outline (the crop outline), the whole of it, in the splat\'s own coordinates', () => {
  const m = decodeMap(outlinedRaw);
  assert.deepEqual(outlinedOld.outline, outlinedRaw.outline, 'a map cached without its outline gets the same one');
  const g = barrierWalls(m);
  assert.ok(g.along === 'outline' && g.rise.length === 4 * 6, 'a wall on each side, none round the table or along the walls');
  const corners = [];
  for (let v = 0; v < g.rise.length; v++) {
    const p = g.position.subarray(v * 3, v * 3 + 3);
    assert.ok(Math.abs(toWalk(m, p)[1] - (m.floorY + g.rise[v])) < 1e-3, 'upside down: from the floor up');
    const corner = flipOutline.findIndex(([x, z]) => Math.hypot(p[0] - x, p[2] - z) < 2e-3);
    assert.ok(corner >= 0, `every corner of a wall on a corner of the outline (${p[0].toFixed(3)}, ${p[2].toFixed(3)})`);
    corners.push(corner);
  }
  const sides = [];
  for (let v = 0; v < corners.length; v += 6) sides.push([...new Set(corners.slice(v, v + 6))].sort().join('-'));
  assert.deepEqual(sides.sort(), ['0-1', '0-3', '1-2', '2-3'], 'all four sides, the last corner back to the first too');
});

test('walk barriers without a scan outline: where walking stops, closing gaps too narrow to walk and leaving out specks', () => {
  // A 2 m room with a post in it, a 30 cm corridor (narrower than the body) and a 60 cm one off it, and a speck of
  // floor on its own.
  const W = 40, H = 30, cell = 0.1, cells = new Uint8Array(W * H);
  const fill = (i0, i1, j0, j1, v) => { for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) cells[j * W + i] = v; };
  fill(2, 22, 2, 22, FLOOR);
  fill(22, 35, 10, 13, FLOOR);
  fill(22, 35, 15, 21, FLOOR);
  fill(36, 38, 2, 4, FLOOR);
  cells[12 * W + 12] = BLOCK;
  const map = { W, H, cell, x0: 0, z0: 0, floorY: 0, rot: [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: 1, cells, dist: distanceField(cells, W, H, cell) };
  const reach = reachable(map), at = (i, j) => reach[j * W + i];
  assert.ok(at(2, 2) && at(21, 21) && at(11, 12) && at(13, 12) && !at(12, 12), 'the whole room, into its corners and up to the post');
  assert.ok(at(22, 11) && !at(24, 11) && !at(30, 11), 'the 30 cm corridor is closed off at its mouth');
  assert.ok(at(30, 15) && at(34, 20), 'the 60 cm corridor, all of it');
  assert.ok(!at(36, 2), 'no speck of floor too small to stand on');
  const { position, rise, along } = barrierWalls(map);
  assert.ok(along === 'floor' && position.length && position.length === rise.length * 3 && position.length % 18 === 0, 'two triangles a side');
  assert.equal(barrierWalls({ ...map, outline: [] }).along, 'floor', 'an empty outline (no scan area) is the same');
  assert.equal(barrierWalls({ ...map, outline: [[[0.5, 0.5], [3.3, 0.5], [3.3, 2.4], [0.5, 2.4]]] }).rise.length, 4 * 6, 'with one, just its four sides');
  // Two outlines that overlap (a capture merged from two phones): round both together, none where they overlap.
  const two = barrierWalls({ ...map, outline: [[[0, 0], [2, 0], [2, 2], [0, 2]], [[1, 1], [3, 1], [3, 3], [1, 3]]] });
  let around = 0;
  for (let v = 0; v < two.rise.length; v += 6) {
    const [ax, , az] = two.position.subarray(v * 3, v * 3 + 3), [bx, , bz] = two.position.subarray(v * 3 + 3, v * 3 + 6);
    around += Math.hypot(bx - ax, bz - az);
    assert.ok(!((ax + bx) / 2 > 1 && (ax + bx) / 2 < 2 && (az + bz) / 2 > 1 && (az + bz) / 2 < 2), 'no wall where the two overlap');
  }
  assert.ok(Math.abs(around - 12) < 1e-5, `round both together, 12 m: ${around.toFixed(3)} m`);
  const pts = [];
  for (let v = 0; v < rise.length; v++) {
    const [x, y, z] = position.subarray(v * 3, v * 3 + 3);
    assert.ok(Math.abs(y - rise[v]) < 1e-6 && (rise[v] === 0 || rise[v] === 1), 'from the floor to 1 m up');
    pts.push([x, z]);
  }
  const where = (f) => pts.filter(([x, z]) => f(x, z)).length;
  assert.equal(where((x, z) => Math.hypot(x - 1.25, z - 1.25) < 0.051), 24, 'a ring round the post (four sides)');
  assert.equal(where((x, z) => x > 2.35 && z > 1.0 && z < 1.3), 0, 'nothing down the narrow corridor');
  assert.ok(where((x, z) => Math.abs(x - 3.5) < 0.01 && z > 1.5 && z < 2.1) > 0, 'across the end of the wide corridor');
  assert.equal(where((x) => x > 3.55), 0, 'none round the speck');
  // On the scanned rooms: across neither the doorway nor open floor, round the table; and an upside-down splat at
  // an unknown scale gets them right way up, 1 m tall in its own metres.
  const room = barrierWalls(walkMap), ends = [];
  for (let v = 0; v < room.rise.length; v++) ends.push(toWalk(walkMap, room.position.subarray(v * 3, v * 3 + 3)));
  assert.equal(ends.filter(([x, , z]) => x > 2.8 && x < 3.2 && z > 1.8 && z < 2.2).length, 0, 'the doorway stays open');
  assert.equal(ends.filter(([x, , z]) => x > 1.2 && x < 2.6 && z > 1.0 && z < 3.0).length, 0, 'open floor has none');
  assert.ok(ends.some(([x, , z]) => x > 4.1 && x < 4.9 && Math.abs(z - 1.35) < 0.1), 'along the table');
  const flipped = barrierWalls(flippedMap);
  for (let v = 0; v < flipped.rise.length; v += 97) {
    const p = toWalk(flippedMap, flipped.position.subarray(v * 3, v * 3 + 3));
    assert.ok(Math.abs(p[1] - (flippedMap.floorY + flipped.rise[v])) < 1e-3, 'upside down: from the floor up');
  }
  // Both viewers have the switch (🚧 Barriers, or B).
  const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const name of ['station/web/viewer.html', 'app/view.html']) {
    const page = src('../' + name);
    assert.ok(page.includes('id="barriers"') && page.includes("e.code === 'KeyB'") && page.includes('barrierWalls(walk.map)') && page.includes('barrier.along = g.along'), `${name}: the Barriers switch`);
  }
});

const { splatSettings, tuneSpark, finePicture } = await import('../station/web/render.js');
test('splat pages draw alike: Spark settings for computers and phones', () => {
  const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
  assert.equal(src('../app/js/render.js'), src('../station/web/render.js'), 'keep the two static sites in sync');
  const full = {
    preBlurAmount: 0.3, blurAmount: 0, maxStdDev: 3.33, minAlpha: 1 / 255, maxPixelRadius: 2048,
    enableLod: false, clipXY: 3, sortRadial: false, accumExtSplats: true,
  };
  const compact = { ...full, accumExtSplats: false };
  assert.deepEqual(splatSettings({}), full, 'desktop without the device memory API');
  assert.deepEqual(splatSettings({ memory: 8, mode: 'fast' }), compact);
  assert.deepEqual(splatSettings({ memory: 4 }), compact);
  assert.deepEqual(splatSettings({ touch: true }), compact);
  assert.deepEqual(splatSettings({ touch: true, mode: 'quality' }), full);
  assert.deepEqual(splatSettings({ multiple: true }), compact);
  const pages = {
    'station/web/viewer.html': src('../station/web/viewer.html'),
    'station/web/building.html + building.js': src('../station/web/building.html') + src('../station/web/building.js'),
    'app/view.html': src('../app/view.html'),
  };
  for (const [name, page] of Object.entries(pages)) {
    assert.ok(!/@mkkellogg\/gaussian-splats-3d|GaussianSplats3D\./.test(page), `${name} loads gaussian-splats-3d again`);
    // render.js changes two lines of Spark's own shaders. With another Spark, look at a splat before changing this.
    assert.ok(page.includes('/@sparkjsdev/spark@2.4.0/') && page.includes('/three@0.180.0/build/'), `${name}: Spark 2.4.0 on three 0.180.0, like the others`);
    assert.match(page, new RegExp(`import \\{ splatSettings, tuneSpark(, finePicture)? \\} from '\\./${name === 'app/view.html' ? 'js/' : ''}render\\.js';`));
    assert.match(page, /new SparkRenderer\(\{ renderer(?:: T\.renderer)?, \.\.\.settings \}\);\s+tuneSpark\(spark, SplatAccumulator\);/, `${name}: splats facing the viewer`);
    assert.ok(page.includes('new SplatMesh(') && page.includes('extSplats: true'), `${name}: full-precision positions`);
    if (name.includes('building.js')) {
      assert.match(page, /splatSettings\(\{\s*mode: params\.get\('render'\)[^}]*multiple: true/);
      continue;
    }
    assert.match(page, /const device = \{ mode: q\.get\('render'\), touch: touchFirst, memory: navigator\.deviceMemory \};\s+const settings = splatSettings\(device\);/);
    assert.ok(page.includes('const draw = finePicture(THREE, renderer, device);') && page.includes('draw(scene, camera);'), `${name}: finer colours`);
    assert.ok(!page.includes('renderer.render('), `${name} draws past finePicture`);
  }
});
test('splats face the viewer and sort half by depth; another Spark keeps its own way, with a warning', () => {
  const shape = 'vec2 scaledRenderSize = renderSize * focalAdjustment;';
  /** One page's start: Spark's renderer made and tuned, then the program for its first splat. */
  const start = (vertexShader, sorting) => {
    const spark = { sortRadial: false, material: { vertexShader } }, Acc = { generatorProgram: new Map() }, said = [], warn = console.warn;
    console.warn = (text) => said.push(text);
    let ok;
    try {
      ok = tuneSpark(spark, Acc);
      Acc.generatorProgram.set('splats', { shader: sorting });
    } finally {
      console.warn = warn;
    }
    return { ok, said, spark, vertex: spark.material.vertexShader, sorting: Acc.generatorProgram.get('splats').shader };
  };
  const a = start(`before;\n    ${shape}\n    after;`, 'float metric; metric = dot(center, dir_7) + bias; more;');
  assert.ok(a.ok && a.spark.material.needsUpdate && a.said.length === 0);
  assert.ok(a.vertex.startsWith('before;') && a.vertex.endsWith(`${shape}\n    after;`), 'added before Spark’s own shape, which stays');
  assert.ok(a.vertex.includes('viewCenter + corner.x * u + corner.y * v') && a.vertex.includes(String(1388 ** 2)));
  assert.equal(a.sorting, 'float metric; metric = 0.5 * (dot(center, dir_7) + length(center)) + bias; more;');
  assert.equal(a.spark.sortRadial, false);
  for (const text of ['another shader;', `${shape} ${shape}`]) {
    const b = start(text, 'metric = dot(center, dir) + bias;');
    assert.ok(!b.ok && b.vertex === text && b.said.length === 1 && /shapes/.test(b.said[0]), 'the vertex shader is left alone');
  }
  const c = start(shape, 'metric = other(center);');
  assert.ok(c.ok && c.sorting === 'metric = other(center);' && c.spark.sortRadial === true && /order/.test(c.said[0]), 'by distance instead');
});
test('the finer picture: half floats on computers, 10 bits on phones, straight to the canvas with render=fast', () => {
  const targets = [];
  class Any {}
  const THREE = {
    RGBAFormat: 'rgba', SRGBColorSpace: 'srgb', NearestFilter: 'nearest', HalfFloatType: 'half', Mesh: Any, PlaneGeometry: Any,
    ShaderMaterial: Any, Camera: Any, Vector2: Any,
    Scene: class { add() { return this; } },
    WebGLRenderTarget: class {
      constructor(width, height, options) {
        Object.assign(this, { width, height, options, texture: {}, sized: 0 });
        targets.push(this);
      }
      setSize(width, height) {
        Object.assign(this, { width, height, sized: this.sized + 1 });
      }
    },
  };
  const setUp = (device, extensions = ['EXT_color_buffer_float']) => {
    const steps = [], size = [1280, 800];
    targets.length = 0;
    const draw = finePicture(THREE, {
      extensions: { has: (x) => extensions.includes(x) },
      getDrawingBufferSize: (v) => ([v.x, v.y] = size),
      setRenderTarget: (t) => steps.push(t ? 'to the picture' : 'to the canvas'),
      render: (scene) => steps.push(scene === 'the scene' ? 'scene' : 'copy'),
    }, device);
    return { steps, size, target: targets[0], draw: () => draw('the scene', 'the camera') };
  };
  const desk = setUp({ memory: 8 });
  desk.draw();
  assert.deepEqual(desk.steps, ['to the picture', 'scene', 'to the canvas', 'copy']);
  assert.equal(desk.target.options.type, 'half');
  assert.ok(desk.target.isXRRenderTarget && desk.target.options.colorSpace === 'srgb', 'the same colours as on the canvas');
  desk.draw();
  assert.deepEqual([desk.target.width, desk.target.height, desk.target.sized], [1280, 800, 1], 'sized once');
  desk.size[0] = 700;
  desk.draw();
  assert.deepEqual([desk.target.width, desk.target.sized], [700, 2], 'follows the window');
  desk.size[0] = desk.steps.length = 0;
  desk.draw();
  assert.deepEqual([desk.steps.length, desk.target.width], [0, 700], 'nothing to draw in a hidden window');
  for (const [device, extensions] of [[{ touch: true }], [{ memory: 4 }], [{ memory: 8 }, []]]) {
    const t = setUp(device, extensions).target;
    assert.deepEqual([t.options.type, t.options.internalFormat], ['UNSIGNED_INT_2_10_10_10_REV', 'RGB10_A2']);
  }
  assert.equal(setUp({ touch: true, mode: 'quality' }).target.options.type, 'half');
  const fast = setUp({ memory: 8, mode: 'fast' });
  fast.draw();
  assert.ok(!fast.target && fast.steps.join() === 'scene');
});

test('station reads camera centres from COLMAP text and binary models alike', () => {
  const cams = walkCams().slice(0, 3);
  // Camera looking along +x: rows of world→camera rotation are camera x, y, z axes in world terms.
  const Rw = [[0, 0, 1], [0, -1, 0], [1, 0, 0]];
  const q = [0, Math.SQRT1_2, 0, Math.SQRT1_2]; // the same rotation as a quaternion (w, x, y, z)
  const t = (C) => Rw.map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]));
  const txtDir = join(walkDir, 'txt'), binDir = join(walkDir, 'bin');
  mkdirSync(txtDir);
  mkdirSync(binDir);
  // Text: one line per image plus its 2-D points line, which may be empty.
  writeFileSync(join(txtDir, 'images.txt'), '# Image list\n' + cams.map((c, i) => `${i + 1} ${q.join(' ')} ${t(c.C).join(' ')} 1 ${c.name}\n${i === 1 ? '' : '10 20 -1'}\n`).join(''));
  const parts = [Buffer.alloc(8)];
  parts[0].writeBigUInt64LE(BigInt(cams.length));
  cams.forEach((c, i) => {
    const h = Buffer.alloc(4 + 56 + 4);
    h.writeUInt32LE(i + 1, 0);
    [...q, ...t(c.C)].forEach((v, k) => h.writeDoubleLE(v, 4 + k * 8));
    h.writeUInt32LE(1, 60);
    const n = Buffer.alloc(8);
    n.writeBigUInt64LE(1n);
    parts.push(h, Buffer.from(c.name + '\0'), n, Buffer.alloc(24));
  });
  writeFileSync(join(binDir, 'images.bin'), Buffer.concat(parts));
  // Text with Windows line ends, read in pieces: a big scan's images.txt is longer than Node's longest string
  // (575 MB for 1,397 photos). A long 2-D points line puts the next photo's line across the first 4 MB read.
  const crDir = join(walkDir, 'crlf');
  mkdirSync(crDir);
  const head = (c, i) => `${i + 1} ${q.join(' ')} ${t(c.C).join(' ')} 1 ${c.name}\r\n`;
  const first = '# Image list\r\n' + head(cams[0], 0), padTo = (1 << 22) - 20 - first.length - 2;
  writeFileSync(join(crDir, 'images.txt'), first + '1 2 -1 '.repeat(padTo / 7 + 1).slice(0, padTo) + '\r\n' + head(cams[1], 1) + '\r\n' + head(cams[2], 2) + '10 20 -1\r\n');
  for (const dir of [txtDir, binDir, crDir]) {
    const got = readCameras(dir);
    assert.equal(got.length, 3, dir);
    got.forEach((g, i) => {
      near(g.C, cams[i].C, 1e-6, `${dir} centre ${i}`);
      near(g.fwd, [1, 0, 0], 1e-6, `${dir} forward ${i}`);
    });
  }
});

{
  const { viewHint } = await import('../station/lib/colmap.mjs');
  const fallback = join(walkDir, 'final_txt');
  const hint = await viewHint('no-converter-needed', join(walkDir, 'bin'), fallback);
  near(hint.position, walkCams()[0].C);
  near(hint.lookAt, [3, 0, 0.6]);
  assert.ok(!existsSync(fallback), 'a readable binary model needs no full text copy');
  const truncated = join(walkDir, 'partial');
  mkdirSync(truncated);
  writeFileSync(join(truncated, 'images.bin'), readFileSync(join(walkDir, 'bin', 'images.bin')).subarray(0, -1));
  assert.throws(() => readCameras(truncated), /observations end too soon/);
  passed++;
  console.log('  ok viewer uses the binary camera model directly');
}
const { partAreas, lensGroups } = await import('../station/lib/pipeline.mjs');
const { mergePairs } = await import('../station/lib/colmap.mjs');
test('merging phones: pairs within and across captures; each scan area lands in the main phone\'s coordinates', () => {
  // Phone B's AR frame is phone A's turned 70° and moved; the solve put B's photos where A has them.
  const th = 70 * DEG, rot = (x, y, z) => [Math.cos(th) * x + Math.sin(th) * z, y, -Math.sin(th) * x + Math.cos(th) * z];
  const toB = (p) => { const r = rot(...p); return [r[0] + 3, r[1] + 0.2, r[2] - 5]; };
  const polyA = [[-1, 0], [2, 0], [2, 9], [-1, 9]];
  const real = Array.from({ length: 30 }, (_, i) => [0.5 + Math.sin(i), 0, i * 0.3]);
  const partB = {
    bounds: { poly: polyA.map(([x, z]) => { const q = toB([x, -1.5, z]); return [q[0], q[2]]; }), floorY: -1.3, top: null },
    frames: real.map((p, i) => {
      const q = toB(p);
      return { name: `p2/${i}.jpg`, pose: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, q[0], q[1], q[2], 1] };
    }),
  };
  const [area] = partAreas([partB], real.map((p, i) => ({ name: `p2/${i}.jpg`, C: p })));
  near(area.poly.flat(), polyA.flat(), 1e-6, 'B\'s outline back on A\'s');
  assert.ok(Math.abs(area.floorY + 1.5) < 1e-6, `floor ${area.floorY}`);
  const names = (tag, n) => Array.from({ length: n }, (_, i) => `${tag}/${String(i + 1).padStart(4, '0')}.jpg`);
  const pairs = mergePairs([{ names: names('p1', 300) }, { names: names('p2', 250) }]);
  assert.equal(new Set(pairs).size, pairs.length, 'no pair twice');
  assert.ok(pairs.includes('p1/0001.jpg p1/0002.jpg') && pairs.includes('p2/0010.jpg p2/0026.jpg'), 'neighbours within each capture');
  const across = pairs.filter((p) => p.startsWith('p1/') && p.includes(' p2/')).length;
  assert.ok(across >= 100 * 100 && across <= 120 * 120, `${across} pairs across the captures`);
});

// ---- A scan in parts: tracking was lost, scanning carried on as a new part, SplatStation joins the parts.
// (These draw on the seeded Math.random; the seed is put back afterwards, so the checks below see the same noise.)
const seedBeforeParts = seed;
const { Relocalizer, SLICE } = await import('../app/js/capture/relocalizer.js');
// How much of a frame a look for the place may take depends on the phone. Here each is done in one go, however fast this
// computer is.
const slice = { ...SLICE }, inOneGo = () => Object.assign(SLICE, { waiting: Infinity, late: Infinity, scanning: Infinity });
inOneGo();
const { exportFiles } = await import('../app/js/data/exporter.js');
const { framesIn, boundsIn, partsOf } = await import('../app/js/core/spaces.js');
const { wallAngleFactor } = await import('../app/js/core/guide.js');
const { segmentPairs, fitPart, movePose, colmapQt, addToModel } = await import('../station/lib/colmap.mjs');
const { scanParts } = await import('../station/lib/pipeline.mjs');

// ---- Tracking trouble: jumps, losses and drift, with the relocalizer driven the way the app does it.
const { CaptureSession } = await import('../app/js/capture/session.js');
const { poseHeading, poolLive, xfCompose, xfFromPoses, putRight, fitStats, sureOf, xfApply, photoScore, fitsWell } = await import('../app/js/core/align.js');
const { lookAlikes } = await import('../app/js/core/photomatch.js');
/**
 * A depth grid as rough as a phone's: the error grows with the square of the distance (`amt` is its share of 2 m, at
 * 2 m), in patches a few hand's breadths wide, with some grain on top.
 */
function roughDepth(g, pose, amt) {
  const xyz = new Float32Array(g.xyz), n = xyz.length / 3, cam = [pose[12], pose[13], pose[14]];
  const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()), patch = Array.from({ length: 12 }, gauss);
  for (let i = 0; i < n; i++) {
    const v = [0, 1, 2].map((k) => xyz[3 * i + k] - cam[k]), e = 1 + amt * (Math.hypot(...v) / 2) * (patch[Math.floor((3 * i) / n) * 4 + Math.floor(((i % g.nx) / g.nx) * 4)] + 0.4 * gauss());
    for (let k = 0; k < 3; k++) xyz[3 * i + k] = cam[k] + v[k] * e;
  }
  return { ...g, xyz };
}
/** The practice room (or the hallway) scanned with depth that rough. */
function roughMap(amt) {
  const vm = new VoxelMap(0.2, 7), N = 120;
  for (let k = 0; k < N; k++) {
    const a = (k / N) * Math.PI * 2;
    for (const [p, d] of [[[Math.cos(a) * 2.6, 1.4, Math.sin(a) * 2.2], [-Math.cos(a), -0.15, -Math.sin(a)]], [[Math.cos(a) * 1.9, 1.4, Math.sin(a) * 1.6], [Math.cos(a), -0.1, Math.sin(a)]]]) {
      const pose = poseLookDir(p, d);
      vm.integrate(roughDepth(depthGrid(pose, INTR_AR, 24, 18, 0.25, 8), pose, amt).xyz, p);
    }
  }
  return vm;
}
/** A phone in a hand (it shakes a little) at p, facing `look` degrees and `pitch` up or down. */
const heldAt = (p, look, pitch, t) => {
  const h = (look + 0.4 * Math.sin(t * 5)) * DEG, c = Math.cos(pitch * DEG);
  return poseLookDir([p[0] + 0.004 * Math.sin(t * 7), 1.4 + 0.004 * Math.sin(t * 6), p[1]], [Math.sin(h) * c, Math.sin(pitch * DEG), -Math.cos(h) * c]);
};
const ramp = (t, t0, t1) => Math.max(0, Math.min(1, (t - t0) / (t1 - t0)));
/**
 * The phone's real pose is truth(t); the AR session reports it in coordinates that ar(t) takes to the map's (XF_ID:
 * they're the same), or has lost it (null). `rough`: see roughDepth; `moved(depth, pose, t)`: changes what's in view; `image(pose)`: the camera picture. Returns what the relocalizer said and how far off the pose shown was.
 */
function tracked({ vm, truth, ar, seconds, stub = {}, R = null, from = 0, rough = 0, moved = null, image = null, until = () => false }) {
  const s = R ? R.s : { voxels: vm, bounds: null, recording: true, paused: false, photoKeys: [], space: 100, viewSpace: 100, lastT: 0, partPhotos: () => 30, capture: { device: { depthRough: rough ? undefined : 0 } }, ...stub };
  if (!R) {
    R = new Relocalizer(s);
    R.mapUpdated(-20); // the map has been there for a while
  }
  const events = [], off = [];
  let lastDepth = -1, lastImage = -1;
  for (let i = 0; i / 30 < seconds; i++) {
    const t = from + i / 30, P = truth(t), S = ar(t);
    const fi = { pose: S ? Float32Array.from(xfPose(xfInverse(S), P)) : null, trackState: S ? 'ok' : 'lost' };
    s.lastT = t;
    const raw = S ? R.apply(fi) : null;
    R.frame(fi, raw, t);
    if (!S) continue;
    if (t - lastDepth >= (R.holding ? 0.2 : 0.25)) {
      lastDepth = t;
      let g = depthGrid(P, INTR_AR, R.holding ? 32 : 24, R.holding ? 24 : 18, 0.25, 6);
      if (moved) moved(g, P, t);
      if (rough) g = roughDepth(g, P, rough);
      const xyz = xfPoints(xfCompose(R.shown, xfInverse(S)), g.xyz);
      if (!R.holding) {
        s.voxels.integrate(xyz, [fi.pose[12], fi.pose[13], fi.pose[14]]);
        R.mapUpdated(t);
      }
      R.addDepth({ xyz, d: g.d, nx: g.nx, ny: g.ny }, raw, INTR_AR, t);
    }
    if (image && R.wantsImages && t - lastImage > 0.4) {
      lastImage = t;
      const im = image(P);
      R.addImage(liveImage(im.gray, im.w, im.h, INTR_AR, raw), t);
    }
    const ev = R.tick(t);
    if (ev) events.push({ t, ...ev });
    const e = xfDelta(R.shown, S, [P[12], P[13], P[14]]);
    off.push({ t, dist: e.dist, yaw: e.yaw, hold: R.holding });
    if (until(ev, R)) break;
  }
  const end = off[off.length - 1];
  return { R, s, events, off, end, said: events.map((e) => e.type).join(', '), left: `${(100 * end.dist).toFixed(1)} cm, ${end.yaw.toFixed(1)}° off` };
}

test('heading: which way the phone faces holds for one looking straight up or down as well', () => {
  for (const yaw of [0, 40, 170, -100]) {
    for (const pitch of [-89, -75, -30, 0, 30, 75, 89]) {
      const c = Math.cos(pitch * DEG), pose = poseLookDir([0, 1.4, 0], [Math.sin(yaw * DEG) * c, Math.sin(pitch * DEG), Math.cos(yaw * DEG) * c]);
      const e = ((poseHeading(pose) / DEG - yaw + 540) % 360) - 180;
      assert.ok(Math.abs(e) < 1, `facing ${yaw}°, tilted ${pitch}°: ${e.toFixed(0)}° off`);
    }
  }
});

test('tracking: when the AR coordinates jump, and when they hop back, nothing on screen moves and nothing stops', () => {
  const J = xf(6 * DEG, [0.4, 0.02, -0.3]);
  const r = tracked({ vm: practiceMap(), seconds: 9, truth: (t) => heldAt([-1.4 + 0.25 * t, 1.6], 20 + 4 * t, -10, t), ar: (t) => (t < 2 || t > 5 ? XF_ID : J) });
  const worst = Math.max(...r.off.map((o) => o.dist));
  assert.ok(worst < 0.03 && r.off.every((o) => o.yaw < 0.6), `never more than ${(100 * worst).toFixed(1)} cm off`);
  assert.ok(!r.events.length && r.off.every((o) => !o.hold), 'and photos never waited');
  assert.equal(r.R.log.filter((l) => l.kind === 'carried').length, 2, 'both jumps are in the record');
});

test('tracking: held still through a loss, photos carry on within a second', () => {
  const r = tracked({ vm: practiceMap(), seconds: 6, truth: (t) => heldAt([0.5, 1.7], 30, -10, t), ar: (t) => (t > 2 && t < 3.5 ? null : XF_ID) });
  assert.equal(r.said, 'trackingBack');
  assert.ok(r.events[0].t < 4.5 && r.end.dist < 0.01, `${(r.events[0].t - 3.5).toFixed(1)} s after it, ${r.left}`);
});

test('tracking: lost while the phone moves on, and ARCore goes on from its last pose: the place is found, not taken on trust', () => {
  for (const [dx, turn, lost] of [[0.35, 35, 3], [-0.6, -40, 4]]) {
    const t1 = 2 + lost, truth = (t) => heldAt([0.5 + dx * ramp(t, 2, t1), 1.7], 30 + turn * ramp(t, 2, t1) + 18 * Math.sin(Math.max(0, t - t1 - 2)), -10, t);
    const S = xfFromPoses(truth(t1), truth(2)); // it knows nothing of the way the phone went meanwhile
    const r = tracked({ vm: practiceMap(), seconds: t1 + 12, truth, ar: (t) => (t < 2 ? XF_ID : t < t1 ? null : S), until: (ev) => !!ev });
    assert.equal(r.said, 'corrected', `moved ${dx} m, turned ${turn}°`);
    assert.ok(r.end.dist < 0.12 && r.end.yaw < 2, `${r.left}, ${(r.end.t - t1).toFixed(1)} s after it`);
  }
});

test('tracking: a ceiling settles nothing after a loss; a wall in view does. A blink of tracking there costs nothing', () => {
  // Looking up, turned by 40° while tracking was gone, ARCore back at its last pose; level again 7 s later.
  const truth = (t) => heldAt([-1.4, 1.6], 20 + 40 * ramp(t, 2, 5) + 12 * Math.sin(Math.max(0, t - 13)), 78 - 88 * ramp(t, 12, 13), t);
  const S = xfFromPoses(truth(5), truth(2));
  const r = tracked({ vm: practiceMap(), seconds: 22, truth, ar: (t) => (t < 2 ? XF_ID : t < 5 ? null : S), until: (ev) => !!ev });
  assert.ok(r.off.filter((o) => o.t > 5 && o.t < 12).every((o) => o.hold), 'photos wait while only the ceiling is in view');
  assert.ok(r.end.t > 13 && Math.abs(r.R.log[0].deg - 40) < 2 && r.end.dist < 0.12 && r.end.yaw < 2, `then the 40° are put right (${r.said}, ${JSON.stringify(r.R.log)}, ${r.left})`);
  // Half a second without tracking while the phone turns on, looking up all along; the AR coordinates are still right.
  const up = (t) => heldAt([0.5, 1.7], 30 + 15 * ramp(t, 2, 2.6), 78, t);
  const b = tracked({ vm: practiceMap(), seconds: 6, truth: up, ar: (t) => (t > 2 && t < 2.6 ? null : XF_ID) });
  assert.ok(b.said === 'trackingBack' && b.events[0].t < 3.8 && b.end.dist < 0.01, `${b.said}, ${b.left}`);
});

test('scan in parts: a view that fits nowhere starts a new part by itself, and the earlier map is found in the background', () => {
  const vm = practiceMap();
  // Back in other AR coordinates (ARCore started over), with nothing but the ceiling in view.
  const S = xf(40 * DEG, [1.2, 0.1, -0.7]);
  // Along the walls, aimed across the room.
  const at = (a, pitch, t) => heldAt([2.6 * Math.cos(a), 2.2 * Math.sin(a)], Math.atan2(-Math.cos(a), Math.sin(a)) / DEG, pitch, t);
  const lost = tracked({ vm, seconds: 24, truth: (t) => at(0.4, t < 2 ? -10 : 80, t), ar: (t) => (t < 2 ? XF_ID : t < 4 ? null : S), until: (ev) => !!ev });
  const gone = lost.events[0], R = lost.R;
  assert.equal(lost.said, 'gaveUp');
  assert.ok(gone.t - 4 >= 11.9 && gone.t - 4 <= 16.2 && !gone.guess, `after ${(gone.t - 4).toFixed(1)} s, with no guess at the place (${JSON.stringify(gone.guess)})`);
  assert.ok(!lost.off.some((o) => o.t < 2 && o.hold), 'tracking fine: photos never waited');
  // What the session does then: a fresh map, and the earlier one searched for in the background.
  R.newPart();
  lost.s.partPhotos = () => 0;
  lost.s.voxels = new VoxelMap(0.2, 7);
  R.watch({ voxels: vm, space: 100, floorY: 0 }, gone.t);
  const t0 = gone.t + 1 / 30, walk = (t) => at(0.4 + 0.18 * Math.max(0, t - t0 - 1), 80 - 90 * ramp(t, t0, t0 + 1), t);
  const next = tracked({ R, from: t0, seconds: 32, truth: walk, ar: () => S, until: (ev) => !!ev && ev.type === 'partsLinked' });
  assert.ok(next.off.every((o) => !o.hold), 'photos carry on meanwhile');
  const link = next.events.find((e) => e.type === 'partsLinked');
  assert.ok(link, `found the earlier map (${R.bg ? `${R.bg.status} ${R.bg.tries} tries` : next.said})`);
  const d = xfDelta(link.xf, S, [0.5, 1.3, 0.8]);
  assert.ok(d.dist < 0.1 && d.yaw < 2, `lined up within 10 cm / 2° (${d.dist.toFixed(3)} m, ${d.yaw.toFixed(2)}°)`);
});

test('tracking: a pose that slides off is put right against the older map; one that is right is left alone', () => {
  const truth = (t) => heldAt([-1.4 + 0.15 * Math.min(t, 20), 1.6], 10 + 6 * Math.min(t, 24), -10, t);
  const fine = tracked({ vm: practiceMap(), seconds: 27, truth, ar: () => XF_ID });
  assert.ok(!fine.R.log.length && fine.end.dist === 0, 'nothing to put right');
  // 30 cm and 5° within half a second: too slow for a jump, and the map gets its depth in the wrong place meanwhile.
  const slid = xf(5 * DEG, [0.22, 0, -0.2]);
  const S = (t) => { const k = ramp(t, 7, 7.5); return { yaw: slid.yaw * k, t: slid.t.map((v) => v * k) }; };
  const r = tracked({ vm: practiceMap(), seconds: 27, truth, ar: S });
  assert.ok(Math.max(...r.off.map((o) => o.dist)) > 0.2, 'it did slide');
  assert.ok(r.end.dist < 0.13 && r.end.yaw < 2 && r.off.every((o) => !o.hold), `${r.left}, without photos waiting`);
  const walls = ({ s }) => [...s.voxels.vox.values()].filter((v) => VoxelMap.isSolid(v)).length;
  assert.ok(walls(r) < walls(fine) + 150, `and without a second wall: ${walls(r)} pieces, ${walls(fine)} had it never slid`);
});

test('map: depth mapped out of place moves where it belongs once that is known, and leaves no second wall', () => {
  const S = xf(4 * DEG, [0.25, 0, -0.18]), right = practiceMap(), vm = right.clone(), id = vm.frameId;
  for (let k = 0; k < 40; k++) {
    const pose = heldAt([-1.4 + 0.05 * k, 1.6], 10 + 3 * k, -10, k / 4), g = depthGrid(pose, INTR_AR, 24, 18, 0.25, 6), p = [pose[12], pose[13], pose[14]];
    if (k === 24) vm.keepFrom = id; // the view was seen not to fit: how the map was before stays known
    right.integrate(g.xyz, p);
    if (k < 16) vm.integrate(g.xyz, p); // still in place
    else vm.integrate(xfPoints(S, g.xyz), xfPoints(S, new Float32Array(p)));
  }
  const walls = (m) => new Set([...m.vox].filter(([, v]) => VoxelMap.isSolid(v)).map(([k]) => k)), want = walls(right);
  const extra = () => [...walls(vm)].filter((k) => !want.has(k)).length;
  const before = extra(), at = putRight(vm, id, xfInverse(S)), have = walls(vm), missing = [...want].filter((k) => !have.has(k)).length;
  assert.ok(before > 300 && extra() < 60 && missing < 60, `${before} pieces of wall that aren't there, ${extra()} after it, ${missing} of ${want.size} missing`);
  assert.ok(Math.abs(at.from - 16) <= 2 && at.of === 40, `it slipped at depth frame 16 (${at.from})`);
});

test('tracking: with depth as rough as a phone\'s, tracking that is fine is left alone, and the place is found after a loss', () => {
  const vm = roughMap(0.012), path = (t) => [1.2 - 0.1 * Math.min(t, 14), 1.5], look = (t) => 160 + 50 * Math.sin(t * 0.35);
  const fine = tracked({ vm: vm.clone(), seconds: 40, rough: 0.012, truth: (t) => heldAt([1.6 * Math.cos(t * 0.1), 1.3 * Math.sin(t * 0.1)], look(t) + 6 * t, -12, t), ar: () => XF_ID });
  assert.ok(!fine.R.log.length && fine.R.misses === 0 && fine.end.dist === 0, `left alone (${JSON.stringify(fine.R.log)})`);
  assert.ok(fine.R.rough > 0.001 && fine.R.rough < 0.015, `and it learns how rough the depth is (${(1000 * fine.R.rough).toFixed(1)} mm at 1 m)`);
  const t0 = 12, t1 = 15, truth = (t) => heldAt([path(t0)[0] + 0.3 * ramp(t, t0, t1) - 0.1 * Math.min(t, t0) + 0.1 * t0, 1.5], (t < t0 ? look(t) : look(t0) - 30 * ramp(t, t0, t1) + 20 * Math.sin(Math.max(0, t - t1 - 1))), -12, t);
  const S = xfFromPoses(truth(t1), truth(t0));
  const r = tracked({ vm, seconds: 32, rough: 0.012, truth, ar: (t) => (t < t0 ? XF_ID : t < t1 ? null : S), until: (ev) => !!ev });
  assert.equal(r.said, 'corrected');
  assert.ok(r.end.dist < 0.2 && r.end.yaw < 3, `${r.left}, ${(r.end.t - t1).toFixed(1)} s after it`);
});

test('scan in parts: a new part shown on the earlier map at a wrong guess is taken off it; at a right one it stays', () => {
  const walls = (t) => heldAt([0.5 + 0.1 * Math.sin(t), 1.2], 20 + 25 * Math.sin(t * 0.4), -8, t);
  for (const [guess, right] of [[xf(3 * DEG, [0.1, 0, 0.05]), true], [xf(90 * DEG, [-2, 0, -1]), false]]) {
    const own = new VoxelMap(0.2, 7), home = practiceMap(), s = { voxels: home, own, photoKeys: [], bounds: null, recording: true, paused: false, space: 200, viewSpace: 100, lastT: 0, partPhotos: () => 9 };
    const R = new Relocalizer(s);
    R.view = guess;
    R.watch({ voxels: practiceMap(), space: 100, floorY: 0 }, 0);
    R.bg.lastSolve = 1e9; // only the check on the guess, not the search
    const seen = [];
    for (let k = 0; k < 60; k++) {
      const t = k * 0.25, P = walls(t), g = depthGrid(P, INTR_AR, 24, 18, 0.25, 6);
      s.lastT = t;
      R.addDepth({ xyz: xfPoints(R.shown, g.xyz), d: g.d, nx: g.nx, ny: g.ny }, P, INTR_AR, t);
      const ev = finish(R._tickBg(t));
      if (ev) seen.push(ev.type);
    }
    assert.equal(seen.length > 0, !right, `${right ? 'right' : 'wrong'} guess: ${seen.join(', ') || 'stays'}`);
  }
});

test('floor: walls without the floor in view, or a ceiling on its own, aren\'t taken for one', () => {
  const live = (pitch, look = 90, p = [0.5, 1.7]) => poolLive([0, 1, 2, 3].map((k) => { const pose = heldAt(p, look + k, pitch, k), g = depthGrid(pose, INTR_AR, 32, 24, 0.25, 8); return { pts: g.xyz, pose }; })).floorY;
  assert.equal(live(80), null, 'ceiling');
  assert.equal(live(12, 180, [0.5, 2.2]), null, 'wall');
  assert.ok(Math.abs(live(-30)) < 0.05, `the floor itself (${live(-30)})`);
});

test('scan in parts: the photos to point the phone back at show a wall, and a view of just the ceiling asks to tilt down', () => {
  const say = (pitch) => CaptureSession.prototype._steep.call({ fovV: 60 }, heldAt([0, 0], 30, pitch, 0));
  assert.deepEqual([-80, -20, 0, 30, 70].map(say), [-1, 0, 0, 0, 1]);
  const frames = [-10, 0, -5, 80, 75, 85].map((pitch, k) => ({ id: `f${k}`, tracked: true, space: 100, pose: heldAt([0, k * 0.3], 0, pitch, 0) }));
  const s = Object.assign(Object.create(CaptureSession.prototype), { frames, capture: {}, space: 100, fovV: 60, overlap: null });
  assert.deepEqual(s.placePhotos(), ['f0', 'f1', 'f2'], 'the last photos of the walls, not the ones of the ceiling after them');
});

test('tracking: in a hallway, where the walls fit anywhere, the photos find the place after a loss, and nothing is taken for it without them', () => {
  const { vm, keys } = hallScan();
  // Facing the doors, 1.5 m on by the time ARCore is back, which goes on from its last pose. Then the phone looks around.
  const truth = (t) => heldAt([-0.45, 4.2 - 1.5 * ramp(t, 2, 7) - 0.1 * Math.sin(Math.max(0, t - 8))], 65 + 16 * Math.sin(Math.max(0, t - 8)), -8, t);
  const S = xfFromPoses(truth(7), truth(2)), stub = (k) => ({ photoKeys: k.map((x) => ({ ...x, space: 100, t: -20 })) });
  const lose = (k, image) => tracked({ vm: vm.clone(), stub: stub(k), image, seconds: 24, truth, ar: (t) => (t < 2 ? XF_ID : t < 7 ? null : S), until: (ev) => !!ev });
  const seen = lose(keys, (P) => ({ gray: hallImage(P), w: W_IMG, h: H_IMG })), blind = lose([], null);
  // Gone for a moment while walking along it, and back at its last pose: without photos, ARCore's word isn't enough.
  const walk = (t) => heldAt([-0.45, 4.2 - 0.5 * Math.min(t, 3.2)], 65 + 10 * Math.sin(Math.max(0, t - 5)), -8, t), W = xfFromPoses(walk(2.9), walk(2));
  const on = tracked({ vm: vm.clone(), seconds: 9, truth: walk, ar: (t) => (t < 2 ? XF_ID : t < 2.9 ? null : W), until: (ev) => !!ev });
  setScene('room');
  assert.ok(seen.said === 'corrected' && seen.end.dist < 0.12 && seen.end.yaw < 2, `with photos: ${seen.said}, ${seen.left}, ${(seen.end.t - 7).toFixed(1)} s after it`);
  assert.ok(blind.said === 'gaveUp' || blind.end.dist < 0.15, `without: ${blind.said}, ${blind.left}`);
  assert.ok(!on.said || on.end.dist < 0.15, `walking on: ${on.said}, ${on.left}`);
});

test('map: the back of a thing is another surface than its front, however close the two are', () => {
  // A cupboard 25 cm deep, standing free in the room, mapped from the front. Then the phone walks round it.
  const front = [], back = [];
  for (let x = -0.8; x <= 0.8; x += 0.05) for (let y = 0.1; y <= 1.8; y += 0.05) front.push(x, y, -1.7), back.push(x, y, -1.95);
  const vm = practiceMap();
  for (let i = 0; i < 6; i++) vm.integrate(new Float32Array(front), [0.1 * i, 1.4, -0.2]);
  const cam = [0, 1.4, -2.9], pose = poseLookDir(cam, [0, -0.1, 1]), pts = new Float32Array(back), dirs = new Float32Array(back.length);
  for (let i = 0; i < pts.length; i += 3) {
    const d = [cam[0] - pts[i], cam[1] - pts[i + 1], cam[2] - pts[i + 2]], L = Math.hypot(...d);
    for (let k = 0; k < 3; k++) dirs[i + k] = d[k] / L;
  }
  const seen = fitStats(vm, pts, XF_ID, null, dirs), blind = fitStats(vm, pts, XF_ID, null);
  assert.ok(blind.matched > 0.9 * blind.n && seen.matched < 0.1 * seen.n, `${seen.matched} of ${seen.n} points of the back match the front (${blind.matched} when nobody asks from where)`);
  // With depth as rough as a phone's, the walls behind it don't hold the view in place: the cupboard alone would move it.
  const g = roughDepth(depthGrid(pose, INTR_AR, 32, 24, 0.25, 6), pose, 0.01), all = new Float32Array([...g.xyz, ...back]);
  const r = checkAlignment(vm, [{ pts: all, pose, intr: INTR_AR, d: g.d, nx: g.nx, ny: g.ny }], XF_ID, null, XF_ID, 0.005);
  assert.ok(r.delta.dist < 0.12, `the view stays where it is (moved ${(100 * r.delta.dist).toFixed(0)} cm)`);
});

test('alignment: how exactly a view places the phone goes with how far off everything in it is', () => {
  const vm = roughMap(0.01), look = (p, dir) => {
    const frames = [0, 1, 2, 3].map((k) => {
      const pose = poseLookDir([p[0] + 0.05 * k, 1.4, p[1]], [Math.sin((dir + 8 * k) * DEG), -0.2, -Math.cos((dir + 8 * k) * DEG)]), g = roughDepth(depthGrid(pose, INTR_AR, 24, 18, 0.25, 8), pose, 0.01);
      return { pts: g.xyz, pose, intr: INTR_AR, d: g.d, nx: g.nx, ny: g.ny };
    });
    return checkAlignment(vm, frames, XF_ID, null, XF_ID, 0.005);
  };
  // 30 cm off: plain to see in a corner two metres away, hardly from across the room.
  const near = look([-2.2, 1.9], -135), far = look([3.4, 2.9], -60), off = xf(0, [0.2, 0, 0.22]);
  assert.ok(near.slack < 1.5 && far.slack > 1.5 * near.slack, `${near.slack.toFixed(1)} up close, ${far.slack.toFixed(1)} across the room`);
  assert.ok(sureOf(near.info, near.xf, off) > 2 * sureOf(far.info, far.xf, off), 'an offset is that much clearer');
});

/** The practice room with doors and posters on its walls, small and quick to draw. */
function smallPicture(pose, w = 160, h = 72) {
  const gray = new Uint8Array(w * h), o = [pose[12], pose[13], pose[14]], k = INTR_AR.w / w;
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const d = transformDir(pose, [((i + 0.5) * k - INTR_AR.cx) / INTR_AR.fx, -((j + 0.5) * k - INTR_AR.cy) / INTR_AR.fy, -1]);
      const L = Math.hypot(d[0], d[1], d[2]), t = raycast(o, [d[0] / L, d[1] / L, d[2] / L]);
      const p = [o[0] + (d[0] / L) * t, o[1] + (d[1] / L) * t, o[2] + (d[2] / L) * t];
      gray[j * w + i] = Math.max(0, Math.min(255, hallShade(p, surfaceNormal(p))));
    }
  }
  return { gray, w, h };
}

/** The practice room walked round once, with a photo of the walls every few steps: the map, and what the photos are matched by. */
function roomScan(amt = 0) {
  setScene('room');
  const vm = amt ? roughMap(amt) : practiceMap(), keys = [];
  for (let k = 0; k < 48; k++) {
    const a = (k / 48) * Math.PI * 2, out = k % 2 ? 1 : -1, pose = poseLookDir([Math.cos(a) * 2.2, 1.4, Math.sin(a) * 1.8], [out * Math.cos(a), -0.1, out * Math.sin(a)]);
    const g = depthGrid(pose, INTR_AR, 40, 30, 0.25, 6), im = smallPicture(pose, 300, 134), key = makeKey(im.gray, im.w, im.h, pose, INTR_AR, g);
    if (key) keys.push(key);
  }
  return { vm, keys };
}
const pictured = (P) => smallPicture(P, 300, 134);
/** Depth and pictures of the last moments, reported in AR coordinates S⁻¹: what solveAlignment gets. */
function viewsOf(S, poses, rough = 0) {
  const Si = xfInverse(S);
  return {
    frames: poses.map((P) => { let g = depthGrid(P, INTR_AR, 32, 24, 0.25, 6); if (rough) g = roughDepth(g, P, rough); return { pts: xfPoints(Si, g.xyz), pose: xfPose(Si, P), intr: INTR_AR, d: g.d, nx: g.nx, ny: g.ny }; }),
    imgs: poses.filter((_, k) => k >= poses.length - 2).map((P) => { const im = pictured(P); return liveImage(im.gray, im.w, im.h, INTR_AR, xfPose(Si, P)); }),
  };
}

test('photo match: a copy of the view a few cells wide tells which earlier photo was taken there, and which way it faced', () => {
  const { keys } = roomScan(), S = xf(77 * DEG, [2, 0, -1]);
  let found = 0, tried = 0;
  for (let k = 0; k < 24; k++) {
    const a = ((k + 0.4) / 24) * Math.PI * 2, out = k % 2 ? 1 : -1, look = Math.atan2(out * Math.cos(a), -out * Math.sin(a)) / DEG + (k % 3 - 1) * 9;
    const P = heldAt([Math.cos(a) * 2.35, Math.sin(a) * 1.7], look, -12, k), raw = xfPose(xfInverse(S), P), im = pictured(P);
    const near = lookAlikes(keys, liveImage(im.gray, im.w, im.h, INTR_AR, raw)).filter((l) => Math.hypot(l.pos[0] - P[12], l.pos[2] - P[14]) < 1 && Math.cos(l.heading - poseHeading(P)) > Math.cos(14 * DEG));
    tried++;
    if (near.length) found++;
  }
  assert.ok(found >= 0.8 * tried, `one of the best three was taken there, ${found} times out of ${tried}`);
});

test('alignment: where an earlier photo looks like the view is tried just as it is, however the floor plan has it', () => {
  // The room's plan fits the view as well elsewhere, and nothing else is known about where the phone went.
  const { vm, keys } = roomScan(), R = new Relocalizer({ voxels: vm, photoKeys: [], capture: {} });
  let right = 0, wrong = 0;
  for (let k = 0; k < 8; k++) {
    const a = ((k + 0.3) / 8) * Math.PI * 2, S = xf((50 + 40 * k) * DEG, [1 - 0.3 * k, 0.1, 0.2 * k]);
    const L = viewsOf(S, Array.from({ length: 8 }, (_, i) => heldAt([Math.cos(a) * (2.2 + 0.01 * i), Math.sin(a) * 1.8], Math.atan2(Math.cos(a), -Math.sin(a)) / DEG + 2 * i, -8, i / 5)));
    const photo = { keys, imgs: L.imgs }, r = solveAlignment(vm, L.frames, { floorY: 0, global: false, looks: R._looks(photo), photo });
    const at = [Math.cos(a) * 2.2, 1.4, Math.sin(a) * 1.8], d = r.xf && xfDelta(r.xf, S, xfApply(xfInverse(S), at));
    if (d && d.dist < 0.12 && d.yaw < 3) right++;
    else if (r.ok) wrong++;
  }
  assert.ok(right >= 4 && !wrong, `${right} of 8 found from the photos alone, ${wrong} wrong`);
});

test('alignment: with no floor in view, the photos tell how high the phone is held, or the floor is asked for', () => {
  const { vm, keys } = roomScan(), S = xf(30 * DEG, [0.4, 0.05, -0.3]), was = xf(30 * DEG, [0.4, 0.7, -0.3]);
  // Held 65 cm lower than when tracking was lost (somebody kneels), facing a wall with a poster or a door on it.
  const look = (p, dir, pitch, lower = 0.65, at = was) => {
    const L = viewsOf(S, Array.from({ length: 8 }, (_, i) => { const P = heldAt([p[0] + 0.01 * i, p[1]], dir + 1.5 * i, pitch, i / 5); P[13] -= lower; return P; }));
    const r = solveAlignment(vm, L.frames, { floorY: 0, global: false, priors: [{ xf: at, radius: 1, yawRange: 20 }], guesses: [at], photo: { keys, imgs: L.imgs } });
    return { ...r, high: 100 * (xfApply(r.xf, xfApply(xfInverse(S), [p[0], 1.4 - lower, p[1]]))[1] - 1.4 + lower) };
  };
  for (const [p, dir, pitch] of [[[2.3, 0.6], 80, 0], [[2.3, 0.6], 80, 14]]) {
    const r = look(p, dir, pitch);
    assert.ok(r.ok && Math.abs(r.high) < 8, `at ${p}: ${r.high.toFixed(0)} cm too high, ${r.status}`);
  }
  // Only upright edges in view: the same picture a step up. However good the match, it settles nothing.
  const same = look([-1.5, 1.6], 200, 5);
  assert.ok(same.metrics.photo > 0.9 && !same.ok && same.status === 'floor', `${same.status}, ${same.metrics.photo}`);
  // Nor does a match that's hardly better than the ones a bit higher and lower: this one fits best 20 cm too high.
  for (const n of [1443250101, 1448250116, 1455250137]) {
    seed = n;
    const vague = look([1.5, 1.4], 140, 5, 0.65, S);
    assert.ok(vague.metrics.photo > 0.9 && !vague.ok && vague.status === 'floor', `${vague.status}, ${vague.high.toFixed(0)} cm too high, ${vague.metrics.photo}`);
  }
  // Nor does a fair match, even when the search along the wall came up with a height.
  const fair = look([1.4, 1.5], 83, 8, 0.65, S);
  assert.ok(fair.metrics.photo > 0.7 && !fair.ok && fair.status === 'floor', `${fair.status}, ${fair.metrics.photo}`);
});

test('alignment: the photos have the last word on the exact spot, and the match reported is the one at that spot', () => {
  const { vm, keys } = hallScan(), S = xf(-95 * DEG, [0.3, -0.2, 2.5]), off = [];
  for (const [z, look] of [[5.1, 64], [4.4, -100], [-4, 90], [1.1, 62]]) {
    const L = hallLook(S, [0.1, z], look);
    for (const f of L.frames) f.pts = roughDepth({ xyz: f.pts, d: f.d, nx: f.nx, ny: f.ny }, f.pose, 0.01).xyz;
    const photo = { keys, imgs: L.imgs }, r = solveAlignment(vm, L.frames, { floorY: 0, global: false, priors: [{ xf: xf(S.yaw + 0.1, [S.t[0] + 0.3, S.t[1], S.t[2] - 0.4]), radius: 2, yawRange: 45 }], photo, rough: 0.005 });
    if (!r.xf || r.metrics.photo == null) continue;
    assert.ok(Math.abs(r.metrics.photo - photoScore(photo, r.xf, 1)) < 0.011, `reported ${r.metrics.photo}, ${photoScore(photo, r.xf, 1).toFixed(2)} there`);
    if (r.ok) off.push(xfDelta(r.xf, S, xfApply(xfInverse(S), [0.1, 1.35, z])).dist);
  }
  setScene('room');
  assert.ok(off.length >= 3 && Math.max(...off) < 0.05, `${off.map((v) => (100 * v).toFixed(0)).join(', ')} cm off with rough depth`);
});

test('alignment: where the photos show the very place the depth may fit loosely, but never see through a wall', () => {
  const loose = { inlierFrac: 0.42, through: 0.04, free: 0.1 };
  assert.ok(fitsWell(loose, 0.93) && !fitsWell(loose) && !fitsWell(loose, 0.8));
  assert.ok(!fitsWell({ ...loose, through: 0.2 }, 0.99) && fitsWell({ inlierFrac: 0.7, through: 0.04, free: 0.02 }));
});

test('alignment: another spot that looks the same raises no doubt where the phone can\'t have got to', () => {
  const { vm, keys } = hallScan(), S = xf(-95 * DEG, [0.3, -0.2, 2.5]);
  for (const [z, look, whole = true] of [[3.2, 90], [5, 75], [5.6, 62, false], [4.7, 80, false], [0.2, 62, false], [-0.7, 80, false]]) {
    // The same stretch of hallway once more, 6.4 m on: its photos match exactly as well as the ones taken here.
    const L = hallLook(S, [0.1, z], look), here = [0.1, 1.35, z - 0.4], mine = keys.filter((k) => Math.abs(k.pos[2] - z) < 3.2);
    const twice = (by) => [...mine, ...mine.map((k) => ({ ...k, pos: [k.pos[0], k.pos[1], k.pos[2] - by], pts: xfPoints(xf(0, [0, 0, -by]), k.pts) }))], photo = { keys: twice(6.4), imgs: L.imgs };
    // Its double is as good a match, wherever the steps of the search happen to fall.
    for (const by of whole ? [6.4, 6.415, 6.43, 6.445] : [6.4]) {
      const { score, second } = slideSearch({ keys: twice(by), imgs: L.imgs }, S, [0, 1]);
      assert.ok(score - second < (by === 6.4 ? 0.01 : 0.08), `${score.toFixed(2)} here, ${second.toFixed(2)} ${by} m on`);
    }
    if (!whole) continue;
    const o = { floorY: 0, global: false, priors: [{ xf: S, radius: 2, yawRange: 30 }], photo }, near = solveAlignment(vm, L.frames, { ...o, near: { p: here, r: 3 } }), any = solveAlignment(vm, L.frames, o);
    assert.ok(near.ok && xfDelta(near.xf, S, xfApply(xfInverse(S), here)).dist < 0.1, `${near.status}, ${near.metrics.photoPeak} ahead of the next best spot`);
    assert.ok(any.metrics.photoPeak < 0.1, `with the whole hallway open: ${any.metrics.photoPeak} ahead of its double`);
  }
  setScene('room');
});

test('alignment: a place much higher or lower than expected, with no floor in view, takes more than a good match', () => {
  const { vm, keys } = roomScan();
  // ARCore came back 60 cm and 60° off. A similar picture half a metre further up fits the walls just as well.
  for (const [p, dir, pitch, turn, t] of [[[-1.05, -1.52], 300, 0, -30, [-3.8, 0.1, 3.2]], [[0, 1.75], 104, 10, -70, [-0.8, 0.1, 1.2]]]) {
    const S = xf(turn * DEG, t), poses = Array.from({ length: 8 }, (_, i) => heldAt([p[0] + 0.01 * i, p[1]], dir + 1.5 * i, pitch, i / 5)), L = viewsOf(S, poses), P = poses[7];
    const at = xfApply(xfInverse(S), [P[12], P[13], P[14]]), y = S.yaw + 60 * DEG, q = xfApply(xf(y, [0, 0, 0]), at), was = xf(y, [P[12] + 0.45 - q[0], P[13] - q[1], P[14] + 0.4 - q[2]]);
    const photo = { keys, imgs: L.imgs }, R = new Relocalizer({ voxels: vm, photoKeys: [], capture: {} });
    const r = solveAlignment(vm, L.frames, { floorY: 0, global: false, priors: [{ xf: was, radius: 2, yawRange: 45 }], guesses: [was], looks: R._looks(photo), photo });
    const e = xfDelta(r.xf, S, at);
    assert.ok(!r.ok || (e.dist < 0.15 && e.yaw < 4), `taken ${(100 * e.dist).toFixed(0)} cm, ${e.yaw.toFixed(0)}° off with a match of ${r.metrics.photo}`);
  }
});

test('tracking: held still in a hallway after a loss, one photo that shows the very place is enough', () => {
  // 3 m on and turned to the other wall by the time ARCore is back, which goes on from its last pose. Nobody moves after that.
  const { vm, keys } = hallScan(), out = [];
  for (const k of [1, 5, 7]) {
    seed = 51 + 7 * k;
    const z0 = 5.5 - 0.9 * k, u = (t) => ramp(t, 2, 5.5), truth = (t) => heldAt([-0.45 * (2 * u(t) - 1), z0 - 3 * u(t)], -65 + 130 * u(t), -8, t), S = xfFromPoses(truth(5.5), truth(2));
    const r = tracked({ vm: vm.clone(), seconds: 12, rough: 0.005, stub: { photoKeys: keys.map((x) => ({ ...x, space: 100, t: -20 })) }, image: (P) => ({ gray: hallImage(P), w: W_IMG, h: H_IMG }), truth, ar: (t) => (t < 2 ? XF_ID : t < 5.5 ? null : S), until: (ev) => !!ev });
    out.push([r.said, r.end.dist, r.end.yaw, r.end.t - 5.5, r.left]);
  }
  setScene('room');
  for (const [said, dist, yaw, after, left] of out) assert.ok(said === 'corrected' && dist < 0.05 && yaw < 1 && after < 4, `${said || 'nothing'} after ${after.toFixed(1)} s, ${left}`);
});

test('tracking: a height that was a guess in front of a wall is put right once the floor comes into view', () => {
  // Somebody kneels while tracking is lost, and sees only wall then. ARCore goes on from its last pose: 65 cm too high.
  const { vm, keys } = roomScan(), stub = { photoKeys: keys.map((x) => ({ ...x, space: 100, t: -20 })) };
  for (const [p, dir] of [[[1.3, 2.25], 128], [[1.4, 1.5], 135], [[1.2, 2.1], 150]]) {
    const truth = (t) => { const P = heldAt([p[0] + 0.1 * Math.sin(0.5 * Math.max(0, t - 4)), p[1]], dir + 6 * Math.sin(0.6 * Math.max(0, t - 4)) + 25 * ramp(t, 8, 10), -10 + 20 * ramp(t, 2, 4) - 35 * ramp(t, 8, 9), t); P[13] -= 0.65 * ramp(t, 2, 4); return P; };
    const S = xfFromPoses(truth(4), truth(2)), r = tracked({ vm: vm.clone(), seconds: 18, stub, image: pictured, truth, ar: (t) => (t < 2 ? XF_ID : t < 4 ? null : S), until: (ev, R) => ev && ev.cm > 40 });
    assert.ok(r.end.dist < 0.12 && r.end.yaw < 2, `${r.said}: ${r.left} ${(r.end.t - 9).toFixed(1)} s after the floor came into view`);
  }
});

test('tracking: a bench that wasn\'t there before doesn\'t move the phone up or down', () => {
  // Along the back wall, close by, with a bench in front of it from 5 s on: 45 cm high, and it hides the floor.
  const truth = (t) => heldAt([0.6 + 0.4 * Math.sin(0.3 * t), 1.3], 180 + 8 * Math.sin(0.5 * t), -20, t);
  const bench = (g, P, t) => {
    if (t < 5) return;
    for (let i = 0; i < g.xyz.length; i += 3) {
      const u = (0.45 - P[13]) / (g.xyz[i + 1] - P[13]), x = P[12] + u * (g.xyz[i] - P[12]), z = P[14] + u * (g.xyz[i + 2] - P[14]);
      if (g.xyz[i + 1] < 0.45 && z > 1.85) g.xyz.set([x, 0.45, z], i);
    }
  };
  const r = tracked({ vm: practiceMap(), seconds: 25, truth, moved: bench, ar: () => XF_ID });
  assert.ok(!r.said && r.off.every((o) => o.dist < 0.05), `${r.said}, at most ${(100 * Math.max(...r.off.map((o) => o.dist))).toFixed(0)} cm off`);
});

test('tracking: with the phone pointing down, the floor fits everywhere: what stands there has to fit as well', () => {
  // Lost at a spot looking about level, back 4 s later half a metre on, turned by 40° and pointing at the floor.
  const lost = (k, n, seconds, up = 99) => {
    seed = n;
    const a = k * 2.4, r = 1.2 + (k % 5) * 0.35, p = [r * 1.15 * Math.cos(a), r * 0.95 * Math.sin(a)], turn = k % 2 ? 40 : -40;
    const truth = (t) => {
      const u = ramp(t, 2, 6), w = Math.max(0, t - 7);
      return heldAt([p[0] * (1 - 0.25 * u) + 0.1 * Math.sin(w * 0.6), p[1] * (1 - 0.25 * u)], 53 * k + turn * u + 22 * Math.sin(w * 0.7), -10 - 30 * u + 30 * ramp(t, up, up + 1), t);
    };
    const S = xfFromPoses(truth(6), truth(2));
    return tracked({ vm: practiceMap(), seconds, truth, ar: (t) => (t < 2 ? XF_ID : t < 6 ? null : S), until: (ev) => !!ev && up === 99 });
  };
  // Spots where the floor alone fits as well 30 to 50 cm from the right place, and one where the rest shows it.
  for (const [k, n] of [[151, 33], [154, 33], [181, 33]]) {
    const r = lost(k, n, 11);
    assert.ok(!r.said || r.end.dist < 0.12, `a floor settles nothing (${r.said}, ${r.left})`);
  }
  const r = lost(111, 11, 20);
  assert.equal(r.said, 'corrected');
  assert.ok(r.end.dist < 0.12 && r.end.yaw < 3, r.left);
  // Here even that leaves two hand's breadths open. Looking up again tells.
  const open = lost(151, 11, 20, 12);
  assert.ok(open.end.dist < 0.1 && open.end.yaw < 2, `${open.left} with the phone level again`);
});
test('tracking: held still after a loss, one bit of wall is no proof of the place, however often it fits', () => {
  // Turned by 80° meanwhile. Without photos, that wall fits just as well a quarter turn on.
  seed = 22;
  const a = 84, truth = (t) => heldAt([1.15 * (1 - 0.5 * ramp(t, 2, 6)) * Math.cos(a), 0.95 * (1 - 0.5 * ramp(t, 2, 6)) * Math.sin(a)], 1855 - 80 * ramp(t, 2, 6), -10, t);
  const S = xfFromPoses(truth(6), truth(2)), r = tracked({ vm: practiceMap(), seconds: 16, truth, ar: (t) => (t < 2 ? XF_ID : t < 6 ? null : S), until: (ev) => !!ev });
  assert.ok(!r.said || r.end.dist < 0.12, `${r.said}, ${r.left}`);
});
test('tracking: across a room, with everything too far off to tell the place exactly, it is found after a loss all the same', () => {
  for (const n of [11, 22]) {
    seed = n;
    const truth = (t) => {
      const u = ramp(t, 2, 5), w = Math.max(0, t - 5.5);
      return heldAt([3 - 0.16 * u + 0.15 * Math.sin(w * 0.5), -2.3], -120 + 20 * Math.sin(w * 0.6), -6, t);
    };
    const S = xfFromPoses(truth(5), truth(2)), r = tracked({ vm: roughMap(0.01), seconds: 18, rough: 0.01, truth, ar: (t) => (t < 2 ? XF_ID : t < 5 ? null : S), until: (ev) => !!ev });
    assert.ok(r.said === 'corrected' && r.end.dist < 0.2 && r.end.yaw < 3, `${r.said || 'not found'}, ${r.left}`);
  }
});
test('tracking: a place found only roughly, with everything far off, is measured again from several spots', () => {
  seed = 16338;
  const vm = roughMap(0.01), S = xf(20 * DEG, [0.4, 0, -0.2]), off = xf(1.2 * DEG, [0.17, 0.01, 0.18]);
  // From one end of the room, looking across it. The view after the loss puts the phone 22 cm off.
  const truth = (t) => heldAt([3.1 + 0.4 * Math.sin(0.35 * t), 2.6 + 0.2 * Math.cos(0.3 * t)], -60 + 28 * Math.sin(0.6 * t), -8, t);
  const P = Relocalizer.prototype, was = [P._tryGuesses, P._searchNear];
  P._tryGuesses = function* () { return null; };
  P._searchNear = function* (t) { return t > 6 ? this._found(xfCompose(off, S), t, 3.2, {}) : null; };
  let r;
  try {
    r = tracked({ vm, seconds: 34, rough: 0.01, truth, ar: (t) => (t < 2 ? XF_ID : t < 5 ? null : S) });
  } finally {
    [P._tryGuesses, P._searchNear] = was;
  }
  assert.ok(r.off.find((o) => o.t > 6.5).dist > 0.2, 'off at first');
  assert.ok(r.end.dist < 0.13 && r.end.yaw < 2.5, `${r.left} half a minute later`);
  assert.ok(!r.R.since && !r.R.loose, 'and settled: the latest depth counts again');
});
test('tracking: a slide that a single view from far off only hints at is found from several spots together', () => {
  // Across the room everything is 5 m away: with rough depth, one view can't say for sure that it's 22 cm and 5.7° off.
  const truth = (t) => heldAt([3.1 + 0.4 * Math.sin(0.35 * t), 2.6 + 0.2 * Math.cos(0.3 * t)], -60 + 28 * Math.sin(0.6 * t), -8, t);
  const p = truth(8).slice(12, 15), S = (k) => {
    const y = 5.7 * DEG * k, q = xfPoints(xf(y, [0, 0, 0]), new Float32Array(p));
    return xf(y, [p[0] - q[0] + 0.16 * k, 0, p[2] - q[2] + 0.15 * k]);
  };
  for (const n of [4, 6]) {
    seed = 900 + 7919 * n;
    const r = tracked({ vm: roughMap(0.01), seconds: 26, rough: 0.01, truth, ar: (t) => S(ramp(t, 8, 8.3)) });
    assert.ok(r.off.find((o) => o.t > 10).dist > 0.2, 'it did slide');
    assert.ok(r.end.dist < 0.13 && r.end.yaw < 2, `${r.left} 18 s later`);
  }
});
await (async () => {
  // The whole session: walking along the walls, tracking gone for 3 s while the phone turns up to the ceiling, ARCore
  // back in coordinates of its own. It says to tilt down; nobody does, so a new part starts by itself; once walls are in
  // view again, that part is lined up with the first one while photos go on.
  setScene('room');
  const template = getTemplate('room'), capture = { id: 'c', template: 'room', engine: 'demo6', stats: {}, segments: 0 };
  let onFrame;
  const source = { tracking: '6dof', kind: 'demo', info: { label: 'check', depth: true }, overlay: null, start: async (o) => { onFrame = o.onFrame; }, stop() {} };
  const quiet = console.error;
  console.error = (...a) => { if (!/save failed/.test(String(a[0]))) quiet(...a); }; // nothing can be saved here
  const session = new CaptureSession({ capture, template, source, settings: { voice: false, strictness: 'standard' }, speak: () => {} });
  await session.start();
  session.setBounds(new Bounds({ poly: [[-3.7, -3.2], [3.7, -3.2], [3.7, 3.2], [-3.7, 3.2]], floorY: 0, segment: session.segment, space: session.viewSpace }));
  const lost = 24, back = 27, down = 46, S = xf(50 * DEG, [1.2, 0.1, -0.7]), events = [], cues = new Set();
  const truth = (t) => {
    const a = 0.24 * Math.min(t, lost) + 0.24 * Math.max(0, t - down), up = 80 * (ramp(t, lost, lost + 1.5) - ramp(t, down, down + 1.5));
    return heldAt([2.5 * Math.cos(a), 2.1 * Math.sin(a)], Math.atan2(-Math.cos(a), Math.sin(a)) / DEG + 30 * Math.sin(t * 0.5) + 40 * ramp(t, lost, back), -10 + up, t);
  };
  let photos = 0, gone = 0, linked = null;
  for (let t = 0.1; t < 75 && !linked; t += 0.1) {
    const P = truth(t), away = t > lost && t < back, M = t >= back ? S : XF_ID, pose = away ? null : Float32Array.from(xfPose(xfInverse(M), P)), raw = pose && pose.slice();
    // The app moves the pose into the map's coordinates in place; depth points follow it.
    const grid = (nx, ny, a = 0.25, b = 8) => { const g = depthGrid(P, INTR_AR, nx, ny, a, b); return { ...g, xyz: xfPoints(xfCompose(xfFromPoses(raw, pose), xfInverse(M)), g.xyz) }; };
    let im = null;
    const picture = () => (im = im || smallPicture(P));
    onFrame({
      t, pose, hit: null, trackState: away ? 'lost' : 'ok', intr: INTR_AR, displayIntr: INTR_AR, toScreen: () => null, depth: away ? null : { median: () => 2, grid },
      requestAnalysis: away ? undefined : () => Promise.resolve(picture()),
      requestCandidate: away ? undefined : () => Promise.resolve({ ...picture(), image: { release() {}, sampleColors: () => null, encodeBoth: () => Promise.reject(new Error('nowhere to save')) } }),
    });
    for (let k = 0; k < 4; k++) await null;
    for (const e of session.events.splice(0)) events.push({ t, ...e });
    if (session.live.cue) cues.add(session.live.cue.label);
    if (t < lost) photos = session.frames.length;
    if (t > back && !session.voxels.vox.size) gone++;
    linked = events.find((e) => e.type === 'partsLinked');
  }
  console.error = quiet;
  const at = (type) => (events.find((e) => e.type === type) || {}).t;
  assert.ok(photos >= 15, `${photos} photos before the loss`);
  assert.ok(cues.has('Tilt down'), `the screen says to tilt down (${[...cues].join(', ')})`);
  assert.ok(at('newPart') > back + 11 && at('newPart') < back + 17 && session.partNo === 2, `a new part by itself, ${(at('newPart') - back).toFixed(1)} s after it`);
  const second = session.frames.filter((f) => f.segment === 2);
  assert.ok(linked && second.length >= 3, `lined up again, with ${second.length} photos meanwhile`);
  const link = capture.links[0], d = xfDelta(link.xf, S, [0, 1.4, 0]);
  assert.ok(link.from === second[0].space && link.to === 100 && d.dist < 0.12 && d.yaw < 2, `within ${(100 * d.dist).toFixed(0)} cm and ${d.yaw.toFixed(1)}°`);
  assert.equal(session.viewSpace, 100, 'and the first part\'s map is on screen again');
  passed++;
  console.log('  ok whole session: a loss at the ceiling, a new part by itself, and its map back once it is lined up');
})();

test('floor: the lowest broad, level layer of the depth map, not a bench, a mirror image or where AR had it before', () => {
  // Depth as the phone has it: 6 cm rough, so the floor is in two cells, one above the other.
  const vm = new VoxelMap(0.2), eye = 1.55;
  let s = 5;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647, rough = () => 0.06 * (rnd() + rnd() + rnd() - 1.5) * 1.2;
  const look = (secs, tops, from = [0, eye, 0]) => {
    for (let k = 0; k < 4 * secs; k++) {
      const pts = [];
      for (const [y, x0, x1, z0, z1, n = 150] of tops) for (let i = 0; i < n; i++) pts.push(x0 + rnd() * (x1 - x0), y + rough(), z0 + rnd() * (z1 - z0));
      vm.integrate(new Float32Array(pts), from, false);
    }
    return vm.ground(eye);
  };
  assert.equal(look(2, [[0, 0.8, 1.3, 0.8, 1.3]]), null, 'a quarter of a square metre says nothing');
  // A floor of 4 x 3 m, a bench and a desk on it, and bits mirrored in it, 60 to 90 cm down.
  const bits = Array.from({ length: 12 }, () => { const x = 0.5 + 3 * rnd(), z = 0.5 + 2 * rnd(); return [-0.6 - 0.3 * rnd(), x, x + 0.15, z, z + 0.15, 4]; });
  const things = [[0.45, 1, 2.6, 0.5, 1], [0.74, 2.4, 3.8, 2, 2.8], ...bits], g = look(8, [[0, 0, 4, 0, 3, 400], ...things]);
  assert.ok(Math.abs(g.y) < 0.03, `the floor is at ${(100 * g.y).toFixed(0)} cm`);
  assert.ok(g.area > 6 && g.near(0.45) < 0.3 * g.area, `${g.area.toFixed(1)} m² of it, ${g.near(0.45).toFixed(1)} m² of bench`);
  assert.ok(Math.abs(vm.ground(eye, (x) => x < 2).y) < 0.03 && vm.ground(eye, (x) => x < 2).area < 0.6 * g.area, 'or only part of the plan');
  assert.ok(Math.abs(vm.asOf(vm.frameId, [2, 0, 1.5]).ground(eye).y - g.y) < 0.02, 'a copy of the map as it was has no times in it, and works too');
  // AR's heights shift: the same floor is seen 30 cm higher from then on, and later 45 cm lower. The old one is still in the map.
  const up = look(14, [[0.3, 0, 4, 0, 3, 400]]);
  assert.ok(Math.abs(up.y - 0.3) < 0.04, `30 cm up: ${(100 * up.y).toFixed(0)} cm`);
  const down = look(14, [[-0.15, 0, 4, 0, 3, 400]]);
  assert.ok(Math.abs(down.y + 0.15) < 0.04, `45 cm down: ${(100 * down.y).toFixed(0)} cm`);
});
await (async () => {
  // The whole session: AR's only plane is a bench, 45 cm up, while the corners are marked right at the start. During the
  // first lap AR's heights sink by 35 cm (an outline marked in Dec 2026 ended up above the floor, and the overhead lap
  // asked for the phone at arm's length).
  setScene('room');
  const template = getTemplate('room'), capture = { id: 'c', template: 'room', engine: 'demo6', stats: {}, segments: 0 };
  let onFrame;
  const source = { tracking: '6dof', kind: 'demo', info: { label: 'check', depth: true }, overlay: null, start: async (o) => { onFrame = o.onFrame; }, stop() {} };
  const quiet = console.error;
  console.error = (...a) => { if (!/save failed/.test(String(a[0]))) quiet(...a); }; // nothing can be saved here
  const session = new CaptureSession({ capture, template, source, settings: { voice: false, strictness: 'standard' }, speak: () => {} });
  await session.start();
  session.beginBounds();
  // From the middle of the room to each corner in turn (tapped 1 s after it's reached), then once around.
  const corners = [[-3.6, -3.1], [3.6, -3.1], [3.6, 3.1], [-3.6, 3.1]], looks = [-49.3, 49.3, 130.7, 229.3], events = [], t0 = 40; // t0: seconds since the page was opened
  const down = (c) => -Math.atan2(1.4, Math.hypot(...c)) / DEG, mark = (i) => 4 + 5 * i, done = mark(3) + 0.5;
  let wait = null, off = null, real = null, tapped = 0;
  for (let t = 0.1; t < done + 45; t += 0.1) {
    let P;
    if (t < done) {
      const i = Math.min(3, Math.max(0, Math.floor((t - 4) / 5) + 1)), k = i ? ramp(t, mark(i - 1), mark(i) - 1) : 1;
      P = heldAt([0, 0], looks[Math.max(0, i - 1)] + k * (looks[i] - looks[Math.max(0, i - 1)]), down(corners[i]), t);
    } else {
      const go = ramp(t, done, done + 5), r = 0.12 * Math.max(0, t - done - 5);
      P = heldAt([2.6 * go * Math.cos(r), 2.2 * Math.sin(r)], 229.3 + 40.7 * go + r / DEG, -17 + 3 * go, t);
    }
    const sunk = 0.35 * (1 - ramp(t, done + 8, done + 12)), pose = Float32Array.from(P);
    pose[13] += sunk;
    const raw = pose.slice(), k = P[9] > 0.1 ? (P[13] - 0.45) / P[9] : 0; // the bench is wherever it looks
    const grid = (nx, ny, a = 0.25, b = 8) => { const g = depthGrid(P, INTR_AR, nx, ny, a, b); return { ...g, xyz: xfPoints(xfCompose(xfFromPoses(raw, pose), { yaw: 0, t: [0, sunk, 0] }), g.xyz) }; };
    onFrame({
      t: t0 + t, pose, hit: k > 0.3 ? { p: [P[12] - P[8] * k, 0.45 + sunk, P[14] - P[10] * k], n: [0, 1, 0] } : null, trackState: 'ok', intr: INTR_AR, displayIntr: INTR_AR, toScreen: () => null, depth: { median: () => 2, grid },
      requestAnalysis: () => Promise.resolve(smallPicture(P)),
      requestCandidate: () => Promise.resolve({ ...smallPicture(P), image: { release() {}, sampleColors: () => null, encodeBoth: () => Promise.reject(new Error('nowhere to save')) } }),
    });
    for (let q = 0; q < 4; q++) await null;
    events.push(...session.events.splice(0).map((e) => ({ t, ...e })));
    real = session.lastPose[13] - P[13]; // where the floor is in the session's coordinates
    if (session.boundsDraft) {
      const p = session.centerFloorPoint();
      if (t < 0.25) assert.ok(!session.floorKnown() && !p, 'not on AR\'s word alone');
      if (p) wait ??= t;
      if (tapped < 4 && t > mark(tapped)) tapped += session.addCorner(p) ? 1 : 0;
      if (t > done - 0.2) {
        assert.ok(session.finishBounds());
        off = [Math.abs(session.bounds.floorY - real), Math.max(...corners.map((c) => Math.min(...session.bounds.poly.map((q) => Math.hypot(q[0] - c[0], q[1] - c[1])))))];
      }
    } else if (t < done + 8) assert.ok(!events.some((e) => e.type === 'floorMoved'), 'on the floor: it stays there');
  }
  console.error = quiet;
  const moved = events.filter((e) => e.type === 'floorMoved');
  assert.ok(wait < 3, `the floor was found after ${wait} s`);
  assert.ok(off[0] < 0.05 && off[1] < 0.35, `marked ${off.map((o) => (100 * o).toFixed(0)).join(' and ')} cm off the floor and the corners (on the bench: 45 and 150)`);
  assert.ok(moved.length === 1 && Math.abs(moved[0].by + 0.35) < 0.1, `then it followed the floor once (${JSON.stringify(moved)})`);
  assert.ok(Math.abs(session.bounds.floorY - real) < 0.06, `${(100 * (session.bounds.floorY - real)).toFixed(0)} cm off at the end`);
  passed++;
  console.log(`  ok whole session: the outline is marked on the floor, not on the bench AR takes for it, and follows when AR's heights sink (${(moved[0].t - done - 12).toFixed(0)} s later)`);
})();

test('smear: how fast the picture moved when a photo was taken, whatever the frame rate, and without position jumps', () => {
  const intr = { fx: 1376, fy: 1376, cx: 960, cy: 430, w: 1920, h: 860 }, deg = 24, real = deg * DEG * intr.fx;
  // Turning at 24°/s. The camera delivers `cam` pictures a second and the phone draws `draw` times; AR moves the
  // map by `jump` metres right at the photo, or one frame after it.
  const at = (cam, draw, jump = 0, late = 0) => {
    const s = Object.assign(Object.create(CaptureSession.prototype), { trail: [], framed: null, viewSpeed: null, depthMed: 2 }), shot = { t: 1, pose: null, motion: null };
    for (let k = 0; k <= draw * 1.2; k++) {
      const t = k / draw, c = Math.floor(t * cam + 1e-6) / cam, a = deg * c * DEG, x = t > 1 - 1e-6 + late ? jump : 0;
      const pose = Float32Array.from(poseLookDir([x, 1.4, 0], [Math.sin(a), 0, -Math.cos(a)]));
      s._trackView(t, pose, intr);
      if (!shot.pose && t > 1 - 1e-6) s.framed = Object.assign(shot, { t, pose, motion: s.viewSpeed });
    }
    return shot.motion / real;
  };
  for (const [cam, draw] of [[30, 30], [60, 60], [30, 60], [30, 120], [24, 60], [15, 60]]) {
    const v = at(cam, draw);
    assert.ok(v > 0.75 && v < 1.35, `${cam} pictures and ${draw} frames a second: ${v.toFixed(2)} of the real speed`);
  }
  for (const late of [0, 0.02]) assert.ok(Math.abs(at(30, 30, 0.3, late) - 1) < 0.2, `a jump ${late ? 'after' : 'at'} the photo: ${at(30, 30, 0.3, late).toFixed(2)}`);
});

await (async () => {
  // A whole session with full-size photos at hand, as in AR mode, exposed for 1/120 s each. With a camera like the
  // Pixel's, turning at 24°/s drags them by 5 px: they're marked, the screen and the voice say so, and that stops once the turns are slower again.
  setScene('room');
  const w = 1920, h = 860, intr = { fx: 1376, fy: 1376, cx: w / 2, cy: h / 2, w, h }, g = texture(w, h, 7), taken = new Map(), said = [], shown = [];
  const photo = (n) => taken.get(n) || taken.set(n, asRgba(drag(g, n))).get(n);
  let onFrame;
  const source = { tracking: '6dof', kind: 'demo', info: { label: 'check', depth: true }, overlay: null, start: async (o) => { onFrame = o.onFrame; }, stop() {} };
  const quiet = console.error;
  console.error = (...a) => { if (!/save failed/.test(String(a[0]))) quiet(...a); }; // nothing can be saved here
  const session = new CaptureSession({ capture: { id: 'c', template: 'room', engine: 'demo6', stats: {}, segments: 0 }, template: getTemplate('room'), source, settings: { voice: true, strictness: 'standard' }, speak: (v) => said.push([t, v]) });
  await session.start();
  let t = 0;
  const speed = (at) => (at > 12 && at < 24 ? 24 : 6), a = [0, 0];
  for (t = 0.05; t < 36; t += 0.05) {
    a.push(a.at(-1) + speed(t) * 0.05);
    const P = poseLookDir([0.3 * Math.cos(0.2 * t), 1.4, 0.3 * Math.sin(0.2 * t)], [Math.sin(a.at(-1) * DEG), -0.12, -Math.cos(a.at(-1) * DEG)]), n = Math.max(1, Math.round((speed(t) * DEG * intr.fx) / 120));
    let im = null;
    const picture = () => (im = im || smallPicture(P));
    onFrame({
      t, pose: Float32Array.from(P), hit: null, trackState: 'ok', intr, displayIntr: intr, toScreen: () => null, depth: { median: () => 2, grid: (nx, ny, lo = 0.25, hi = 8) => depthGrid(P, intr, nx, ny, lo, hi) },
      requestAnalysis: () => Promise.resolve(picture()),
      requestCandidate: () => Promise.resolve({ ...picture(), image: { rgba: photo(n), w, h, release() {}, sampleColors: () => null, encodeBoth: () => Promise.reject(new Error('nowhere to save')) } }),
    });
    for (let k = 0; k < 4; k++) await null;
    session.events.length = 0;
    if (session.live.primary) shown.push([t, session.live.primary.id, session.live.chips.sharp.value]);
  }
  console.error = quiet;
  const between = (l, from, to, at) => l.filter((x) => at(x) > from && at(x) < to), photos = (from, to) => between(session.frames, from, to, (f) => session.t0 + f.t);
  const slow = [...photos(0, 12), ...photos(24.3, 36)], fast = photos(12.3, 24), marked = (f) => f.flags.includes('blurry');
  assert.ok(slow.length >= 15 && fast.length >= 15, `${slow.length} and ${fast.length} photos`);
  assert.ok(slow.every((f) => f.m.smear < 2 && !marked(f)), `turning slowly: up to ${Math.max(...slow.map((f) => f.m.smear))} px`);
  assert.ok(fast.every((f) => f.m.smear > 3 && f.m.smear < 6.5) && fast.filter(marked).length > 0.8 * fast.length, `turning fast: ${Math.min(...fast.map((f) => f.m.smear))} to ${Math.max(...fast.map((f) => f.m.smear))} px, ${fast.filter(marked).length} of ${fast.length} marked`);
  assert.ok(fast.every((f) => Math.abs(f.m.viewSpeed - 24 * DEG * intr.fx) < 120 && f.m.edgeX < f.m.edgeY - 0.4 && f.m.edgeDrop >= 0), 'with what it was judged by');
  const hint = shown.filter((x) => x[1] === 'smear').map((x) => x[0]);
  assert.ok(hint.length && hint[0] > 12.5 && hint[0] < 17 && hint.at(-1) < 32, `the hint: from ${hint[0]} to ${hint.at(-1)} s`);
  assert.ok(said.some(([at, v]) => /smearing/.test(v) && at > 12.5 && at < 25), 'spoken as well');
  assert.ok(between(shown, 14, 24, (x) => x[0]).every((x) => x[2] !== 'ok') && shown.some((x) => x[2] === 'smeared') && shown.at(-1)[2] === 'ok');
  passed++;
  console.log('  ok whole session: photos smeared by turning too fast are marked, and the app says so until it\'s slower again');
})();

/** Looking out at the wall next to spot k of n on a lap of the practice room, in an AR session that's S⁻¹ off: the frames and pictures, and where the phone is in it. */
function onLap(k, n, S, pitch, rough) {
  const a = (k / n) * Math.PI * 2 + 0.16, p = [Math.cos(a) * 1.9, Math.sin(a) * 1.5], dir = Math.atan2(Math.cos(a), -Math.sin(a)) / DEG + 12;
  const poses = Array.from({ length: 8 }, (_, i) => heldAt([p[0] + 0.01 * i, p[1]], dir + 1.5 * i, pitch, i / 5));
  return { ...viewsOf(S, poses, rough), at: xfApply(xfInverse(S), Array.from(poses[7].slice(12, 15))) };
}

test('alignment: a scan that never saw the floor doesn\'t get its height from the one in view', () => {
  const { keys } = roomScan(), vm = new VoxelMap(0.2, 7), S = xf(40 * DEG, [0.4, 0.1, -0.7]);
  for (let k = 0; k < 120; k++) {
    const a = (k / 120) * Math.PI * 2;
    for (const [p, d] of [[[Math.cos(a) * 2.6, 1.4, Math.sin(a) * 2.2], [-Math.cos(a), -0.15, -Math.sin(a)]], [[Math.cos(a) * 1.9, 1.4, Math.sin(a) * 1.6], [Math.cos(a), -0.1, Math.sin(a)]]]) {
      const { xyz } = depthGrid(poseLookDir(p, d), INTR_AR, 24, 18, 0.25, 8), high = [];
      for (let i = 0; i < xyz.length; i += 3) if (xyz[i + 1] > 0.35) high.push(xyz[i], xyz[i + 1], xyz[i + 2]);
      vm.integrate(Float32Array.from(high), p);
    }
  }
  // The photos show a wall like this one half a step up or down, and walls fit at any height.
  for (const by of [0.4, 0.5, -0.5]) {
    const moved = keys.map((k) => ({ ...k, pos: [k.pos[0], k.pos[1] + by, k.pos[2]], pts: xfPoints(xf(0, [0, by, 0]), k.pts) }));
    for (const k of [6, 7, 13]) {
      seed = 900 + k;
      const L = onLap(k, 16, S, -20, 0.005), r = solveAlignment(vm, L.frames, { floorY: null, global: false, priors: [{ xf: S, radius: 1, yawRange: 45 }], guesses: [S], photo: { keys: moved, imgs: L.imgs }, rough: 0.004 }), e = xfDelta(r.xf, S, L.at);
      assert.ok(poolLive(L.frames).floorY != null, 'the floor is in view');
      assert.ok(!r.ok || e.dist < 0.2 || r.metrics.photo >= 0.95, `taken ${(100 * e.dist).toFixed(0)} cm off with a match of ${r.metrics.photo}`);
    }
  }
});

test('alignment: a room whose two sides look exactly the same gives no place, however well one of them matches', () => {
  const { vm, keys } = roomScan(), round = xf(Math.PI, [0, 0, 0]), S = xf(40 * DEG, [0.4, 0.1, -0.7]);
  const both = [...keys, ...keys.map((k) => ({ ...k, pos: [-k.pos[0], k.pos[1], -k.pos[2]], fwd: [-k.fwd[0], k.fwd[1], -k.fwd[2]], pts: xfPoints(round, k.pts) }))];
  for (const k of [3, 7, 13]) {
    seed = 700 + k;
    const L = onLap(k, 16, S, -8, 0), here = xfApply(S, L.at), sides = [S, xfCompose(round, S)].map((x) => ({ xf: x, radius: 1.5, yawRange: 30 }));
    const look = (some, near = null) => { const photo = { keys: some, imgs: L.imgs }; return solveAlignment(vm, L.frames, { floorY: 0, global: false, priors: sides, looks: new Relocalizer({ voxels: vm, photoKeys: [], capture: {} })._looks(photo), photo, near }); };
    const one = look(keys), two = look(both), close = look(both, { p: here, r: 1.5 });
    assert.ok(one.ok && xfDelta(one.xf, S, L.at).dist < 0.1, `spot ${k}, with its own photos: ${one.status}`);
    assert.ok(!two.ok, `spot ${k}, with both sides alike: taken ${(100 * xfDelta(two.xf, S, L.at).dist).toFixed(0)} cm off with a match of ${two.metrics.photo}`);
    assert.ok((close.ok || close.status === 'floor') && xfDelta(close.xf, S, L.at).dist < 0.1, `spot ${k}, where the other side is out of reach: ${close.status}`);
  }
});

test('re-alignment: a slow, steady sweep gathers views from different spots (it used to wait for ever)', () => {
  const R = new Relocalizer({ voxels: practiceMap(), bounds: null, recording: true, paused: false, photoKeys: [], space: 100, viewSpace: 100, lastT: 0, partPhotos: () => 0 });
  R.begin('manual', 0);
  // 1 cm and 1.5° between depth samples (5 a second): what "sweep slowly" looks like.
  for (let k = 0; k < 40; k++) {
    const h = (30 + k * 1.5) * DEG;
    const pose = poseLookDir([0.5 + 0.01 * k, 1.35, 0.8], [Math.sin(h), -0.25, -Math.cos(h)]);
    const g = depthGrid(pose, INTR_AR, 32, 24, 0.25, 8);
    R.addDepth({ xyz: g.xyz, d: g.d, nx: g.nx, ny: g.ny }, pose, INTR_AR, k * 0.2);
  }
  const kept = R.state.frames.filter((f) => !f.standIn).length;
  assert.ok(kept >= 10 && R.state.frames.length <= kept + 1, `${kept} views kept, plus the latest`);
});

// A recorded scan: a real one when this PC has SplatStation's jobs, else a lap of the practice room.
const fsx = await import('node:fs');
const { homedir } = await import('node:os');
const recorded = (() => {
  const jobs = process.env.SPLATSTATION_JOBS || join(homedir(), 'SplatStation', 'jobs');
  try {
    for (const id of fsx.readdirSync(jobs)) {
      const f = join(jobs, id, 'dataset', 'splatscout.json');
      if (!existsSync(f)) continue;
      const m = JSON.parse(readFileSync(f, 'utf8'));
      const fr = (m.frames || []).filter((x) => x.tracked && x.pose && x.intrinsics);
      if (m.capture && m.capture.tracking === '6dof' && fr.length >= 150 && m.bounds && m.bounds.poly) return { name: `${m.capture.room} (${id})`, frames: fr.slice(0, 300), bounds: m.bounds };
    }
  } catch {}
  const frames = Array.from({ length: 200 }, (_, i) => {
    const a = (i / 200) * Math.PI * 4;
    return { pose: Array.from(poseLookDir([Math.cos(a) * 2.4, 1.4, Math.sin(a) * 1.9], [-Math.cos(a), -0.1, -Math.sin(a)])), intrinsics: INTR_AR, metrics: { relSharp: 0.9 }, flags: [] };
  });
  // Counter-clockwise seen from above, the way the app stores every outline (bounds.js ccw), like a real scan's.
  return { name: 'practice lap', frames, bounds: { poly: [[-3, -2.5], [-3, 2.5], [3, 2.5], [3, -2.5]], floorY: 0, margin: 0.35, skips: [] } };
})();

await (async () => {
  const rec = recorded.frames;
  const cut = Math.round(rec.length * 0.55);
  // After the loss ARCore's coordinates are the old ones turned 70° and moved: part 2's poses are in those.
  const X = xf(70 * DEG, [3, 0.2, -2]);
  const frames = rec.map((f, i) => ({
    id: `f${i}`, seq: i + 1, segment: i < cut ? 1 : 2, space: i < cut ? 100 : 200, pass: 'mid', t: i, tracked: true,
    pose: i < cut ? f.pose : Array.from(xfPose(X, f.pose)), intr: f.intrinsics, m: f.metrics || { relSharp: 0.9 }, flags: f.flags || [],
    trigger: 'trans', baseline: 0.1, jpeg: new Blob([new Uint8Array([i & 255])]),
  }));
  const moveBounds = (b, x) => ({ ...b, poly: b.poly.map(([px, pz]) => { const q = xfPoints(x, new Float32Array([px, 0, pz])); return [q[0], q[2]]; }), floorY: b.floorY + x.t[1], skips: [] });
  const outline = { ...recorded.bounds, skips: [], space: 100, segment: 1 };
  // The outline was marked in part 1; the same outline marked again in part 2 (in its coordinates) is moved back.
  const capture = { id: 'c1', building: 'Hall', room: 'Room', template: 'room', engine: 'xr', tracking: '6dof', createdAt: Date.now(), segments: 2, stats: {},
    boundsBySpace: { 100: outline, 200: { ...moveBounds(outline, X), space: 200, segment: 2 } } };
  const { files } = await exportFiles(capture, frames);
  const file = (n) => files.find((f) => f.name === n);
  const man = JSON.parse(file('splatscout.json').data);
  assert.deepEqual(man.parts.map((p) => [p.part, p.space, p.main, p.photos, p.poses]), [[1, 100, true, cut, 'poses/colmap/sparse/0'], [2, 200, false, rec.length - cut, 'poses/parts/2/colmap/sparse/0']]);
  assert.ok(man.frames.every((f, i) => f.part === (i < cut ? 1 : 2) && f.segment === (i < cut ? 1 : 2)), 'each photo records its part and segment');
  near(man.bounds.poly.flat(), outline.poly.flat(), 1e-3, 'the crop outline stays in the main part\'s coordinates');
  const centres = (txt) => imagesFromText(txt).map((im) => {
    const [qw, qx, qy, qz, tx, ty, tz] = im.qt;
    const R = [[1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)], [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)], [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)]];
    return [im.name, [0, 1, 2].map((j) => -(R[0][j] * tx + R[1][j] * ty + R[2][j] * tz))];
  });
  const main = centres(file('poses/colmap/sparse/0/images.txt').data), other = centres(file('poses/parts/2/colmap/sparse/0/images.txt').data);
  assert.deepEqual([main.length, other.length], [cut, rec.length - cut], 'one COLMAP model per part');
  near(other[0][1], frames[cut].pose.slice(12, 15), 1e-3, 'part 2 in its own AR coordinates');
  const transforms = JSON.parse(file('poses/transforms.json').data);
  assert.deepEqual(transforms.frames.map((f) => f.file_path), main.map(([n]) => `../images/${n}`),
    'the paths in poses/transforms.json reach the main images one folder up');
  assert.ok(main.every(([n]) => file(`images/${n}`)), 'the referenced photos are in the archive');

  assert.ok(transforms.frames.every((f) => f.segment === 1), 'transforms.json: the main part, segment by segment');

  // SplatStation: the parts, main first, each with its AR poses in its own coordinates.
  const mainNames = new Set(main.map(([n]) => n));
  const parts = scanParts(man, man.frames.filter((f) => mainNames.has(f.file.slice(7))).map((f) => ({ name: f.file.slice(7) })));
  assert.deepEqual(parts.map((p) => [p.part, p.main, p.names.length, p.frames.length]), [[1, true, cut, cut], [2, false, rec.length - cut, rec.length - cut]]);
  assert.ok(parts[1].bounds && !scanParts({ ...man, frames: man.frames.map((f) => ({ ...f, space: 100 })) }, null), 'a scan in one part has none');
  const pairs = segmentPairs(parts);
  const name = (i) => `${String(i + 1).padStart(4, '0')}.jpg`;
  assert.equal(new Set(pairs).size, pairs.length, 'no pair twice');
  assert.ok(pairs.includes(`${name(cut - 1)} ${name(cut)}`) && pairs.includes(`${name(cut - 30)} ${name(cut + 29)}`), 'where part 2 begins, every photo against the end of part 1');
  assert.ok(pairs.includes(`${name(0)} ${name(1)}`) && pairs.includes(`${name(cut + 1)} ${name(cut + 2)}`), 'neighbours within each part');
  // SplatStation matches these pairs only above 700 photos (below that, every photo against every other), and there
  // they are far fewer than every pair, since the parts meet through thinned sets. A small scan gets nearly all.
  const big = [0, 1].map((k) => ({ names: Array.from({ length: 400 }, (_, i) => name(k * 400 + i)) }));
  const bigPairs = segmentPairs(big).length, every = (800 * 799) / 2;
  assert.ok(bigPairs < every * 0.15, `far fewer than every pair at 800 photos (${bigPairs} of ${every})`);

  // The solve: COLMAP placed part 2's first 8 photos (its overlap with part 1) in the main part's coordinates, and
  // a ninth in the wrong place. The fit moves part 2 back, and the rest of its photos follow their AR poses.
  const images = new Map();
  for (let i = cut; i < cut + 8; i++) images.set(name(i), { qt: colmapQt(rec[i].pose) });
  const wrong = rec[cut + 40].pose.slice();
  wrong[12] += 2;
  images.set(name(cut + 40), { qt: colmapQt(wrong) });
  const fit = fitPart(parts[1].frames, images);
  assert.ok(fit && fit.inliers === 8 && fit.placed === 9, `the wrongly placed photo is left out (${fit && fit.inliers}/${fit && fit.placed})`);
  let worst = 0;
  for (const f of parts[1].frames) {
    const i = +f.name.slice(0, 4) - 1, p = movePose(fit, f.pose);
    worst = Math.max(worst, Math.hypot(p[12] - rec[i].pose[12], p[13] - rec[i].pose[13], p[14] - rec[i].pose[14]), Math.hypot(p[8] - rec[i].pose[8], p[9] - rec[i].pose[9], p[10] - rec[i].pose[10]));
  }
  assert.ok(worst < 0.01, `every photo of part 2 back where it was taken (worst ${worst.toFixed(4)})`);
  assert.equal(fitPart(parts[1].frames, new Map([...images].slice(0, 3))), null, 'three placed photos are too few to go on');
  // The outline marked in part 2 lands on part 1's.
  const cams = parts[1].frames.map((f) => ({ name: f.name, C: movePose(fit, f.pose).slice(12, 15) }));
  near(partAreas([parts[1]], cams)[0].poly.flat(), outline.poly.flat(), 0.02, 'part 2\'s outline in the main part\'s coordinates');
  // Its other photos go into the model under the database's ids; what's there already stays as it is.
  const model = colmapText(rec.slice(0, 3).map((f, i) => ({ name: name(i), pose: f.pose, intr: f.intrinsics })), null);
  const rows = new Map([0, 1, 2, cut + 20, cut + 21].map((i) => [name(i), { image_id: 100 + i, camera_id: 1, frame_id: 300 + i, rig_id: 1 }]));
  const out = addToModel(model, [{ name: name(cut + 20), qt: colmapQt(rec[cut + 20].pose) }, { name: name(1), qt: [1, 0, 0, 0, 0, 0, 0] }, { name: name(cut + 21), qt: colmapQt(rec[cut + 21].pose) }], rows);
  assert.equal(out.added, 2, 'a photo the model has is not added twice');
  assert.ok(out.images.includes(` 1 ${name(cut + 20)}\n`) && out.frames.includes(`\n${300 + cut + 21} 1 `), 'with its database image, camera, frame and rig ids');
  near(centres(out.images).find(([n]) => n === name(cut + 21))[1], rec[cut + 21].pose.slice(12, 15), 1e-4, 'at its pose');

  // On the phone, a part lined up in the background counts towards the coverage map (and only there).
  const linkCap = { ...capture, links: [{ from: 200, to: 100, xf: xfInverse(X) }], boundsBySpace: { 200: capture.boundsBySpace[200] } };
  const shown = framesIn(frames, linkCap, 100);
  assert.equal(shown.length, rec.length, 'both parts on one map');
  near(shown[cut + 5].pose.slice(12, 15), rec[cut + 5].pose.slice(12, 15), 1e-3, 'part 2 moved onto part 1');
  near(boundsIn(linkCap, 100).poly.flat(), outline.poly.flat(), 1e-3, 'and its outline');
  assert.deepEqual(partsOf(frames, linkCap).map((p) => p.space), [100, 200], 'still two parts for the export');
  passed++;
  console.log(`  ok scan in parts: a recorded scan (${recorded.name}) with tracking lost partway exports two parts; SplatStation joins them into one model`);
})();

test('plain wall: warned before tracking slips, turning fast at it too, and long walls are approached at an angle', () => {
  const base = { trackState: 'ok', rotSpeed: 5, linSpeed: 0.1, flowSpeed: 0.05, relSharp: 0.9, blurRisk: 0, mean: 120, clipHi: 0, clipLo: 0, texture: 0.2, spread: 0.9, depthMed: 2 };
  // A few corners bunched in one corner of the frame: plain, though not blank.
  let c = new Coach();
  c.update({ ...base, t: 0, texture: 0.07, spread: 0.25 });
  let r = c.update({ ...base, t: 0.6, texture: 0.07, spread: 0.25 });
  assert.equal(r.primary.title, 'Plain wall: get the corner or the floor in view');
  assert.equal(r.chips.detail.value, 'plain');
  c = new Coach();
  c.update({ ...base, t: 0, texture: 0.07, spread: 0.75 });
  assert.equal(c.update({ ...base, t: 0.6, texture: 0.07, spread: 0.75 }).primary.level, 'good', 'the same detail spread over the view is fine');
  c = new Coach();
  c.update({ ...base, t: 0, texture: 0.04, rotSpeed: 20 });
  assert.equal(c.update({ ...base, t: 0.4, texture: 0.04, rotSpeed: 20 }).primary.title, 'Plain wall: turn slowly');
  // A 6 m wall along x = 3.05 is long, a 0.8 m piece isn't; views of it are worth most at 30-70° off head-on.
  const wallMap = (z0, z1) => {
    const vm = new VoxelMap(0.2, 7), pts = [];
    for (let z = z0; z <= z1; z += 0.05) for (let y = 0.3; y <= 2.3; y += 0.05) pts.push(3.05, y, z);
    for (let i = 0; i < 3; i++) vm.integrate(new Float32Array(pts), [1, 1.4, (z0 + z1) / 2], false);
    return new Guide({ template: getTemplate('room'), bounds: null, voxels: vm });
  };
  const long = wallMap(-3, 3)._longWall([3.05, 1.3, 0.5]);
  assert.ok(long && Math.abs(Math.abs(long.n[0]) - 1) < 0.05, `found the long wall (${JSON.stringify(long)})`);
  assert.equal(wallMap(0.1, 0.9)._longWall([3.05, 1.3, 0.5]), null, 'a short piece is not one');
  const at = (deg) => wallAngleFactor([-Math.cos(deg * DEG), 0, Math.sin(deg * DEG)], long);
  assert.ok(at(0) < 0.5 && at(10) < 0.5 && at(45) === 1 && at(60) === 1, `head-on ${at(0)}, at 45° ${at(45)}`);
});

test('tracking: looking for the place takes a share of each frame, however slow the phone is, and still finds it', () => {
  // Lost for 3 s, back 60 cm on and turned by 50°.
  const { vm, keys } = roomScan(), stub = { photoKeys: keys.map((x) => ({ ...x, space: 100, t: -20 })) };
  const truth = (t) => heldAt([1.5 - 0.6 * ramp(t, 2, 5), 1.7 + 0.1 * Math.sin(Math.max(0, t - 5))], 30 + 50 * ramp(t, 2, 5) + 12 * Math.sin(0.8 * Math.max(0, t - 5)), -10, t);
  const S = xfFromPoses(truth(5), truth(2)), P = Relocalizer.prototype, due = P._due, now = performance.now.bind(performance), long = [];
  // By a clock that counts the pieces of that work, 0.4 ms each, and `other` ms for the rest of every frame.
  const run = (other) => {
    let clock = 0;
    const took = [];
    P._due = function* (t) {
      for (const it = due.call(this, t); ;) {
        const t0 = now(), r = it.next(), ms = now() - t0;
        clock += 0.4;
        if (ms > 60) long.push(Math.round(ms));
        if (r.done) return r.value;
        yield;
      }
    };
    performance.now = () => clock;
    Object.assign(SLICE, slice);
    try {
      const r = tracked({ vm: vm.clone(), seconds: 18, stub, image: pictured, truth, ar: (t) => (t < 2 ? XF_ID : t < 5 ? null : S), until: (ev, R) => { took.push(1000 * R.busy); clock += other; return !!ev; } });
      return { ...r, frames: took.filter((ms) => ms > 5).length, most: Math.max(...took) };
    } finally {
      P._due = due;
      delete performance.now;
      inOneGo();
    }
  };
  const r = run(10), late = run(40);
  assert.ok(r.frames > 40 && r.most < slice.waiting + 1, `at most ${r.most.toFixed(0)} ms of a frame, over ${r.frames} frames`);
  assert.ok(late.most > slice.waiting + 1 && late.most < slice.late + 1, `where frames come late anyway, up to ${late.most.toFixed(0)} ms`);
  for (const x of [r, late]) assert.ok(x.said === 'corrected' && x.end.dist < 0.1 && x.end.yaw < 1.5, `${x.said || 'nothing'}, ${x.left}, ${(x.end.t - 5).toFixed(1)} s after it`);
  // Nothing can stop a piece that's under way. (Some may take long because of what else this computer does.)
  assert.ok(long.length <= 3, `pieces that took long: ${long.join(', ')} ms`);
});

test('tracking: where the height is a guess, the floor settles it, and nothing else that looks like one', () => {
  // As after a loss with no floor in view: `up` m too high from then on. The scan's outline tells where its floor is.
  const poly = [[-9, -9], [9, -9], [9, 9], [-9, 9]], guess = (vm, up, truth, more = {}) => {
    const R = new Relocalizer({ voxels: vm.clone(), bounds: { poly, floorY: 0 }, recording: true, paused: false, photoKeys: [], space: 100, viewSpace: 100, lastT: 0, partPhotos: () => 30, capture: { device: { depthRough: 0 } } });
    R.mapUpdated(-20);
    R.xf = xf(0, [0, up, 0]);
    R.guessed = R._heightGuess(Array.from(truth(0).slice(12, 15)));
    return tracked({ vm, R, truth, ar: () => XF_ID, ...more });
  };
  const hall = hallScan().vm;
  // In a hallway the walls fit at any height. From 4 s on, the phone points down.
  const down = (t) => heldAt([-0.3, 2 - 0.05 * t], 60 + 14 * Math.sin(0.6 * t), 4 - 40 * ramp(t, 4, 5.5), t);
  for (const up of [0.5, -0.7]) {
    const r = guess(hall, up, down, { seconds: 12 }), at = r.off.find((o) => o.dist < 0.12);
    assert.ok(at && at.t > 4 && r.end.dist < 0.12, `${up} m too high: ${r.left}, put right ${at ? at.t.toFixed(1) : 'never'} s on`);
  }
  // A right one stays, looking slightly up all the time.
  const level = (t) => heldAt([0.2, 1 + 0.06 * Math.min(t, 6)], 70 + 16 * Math.sin(0.5 * t), 10, t), r = guess(hall, 0, level, { seconds: 20 });
  assert.ok(r.off.every((o) => o.dist < 0.12), `${r.said}, at most ${(100 * Math.max(...r.off.map((o) => o.dist))).toFixed(0)} cm off`);
  // So does one next to a table the scan doesn't have yet, which hides the floor.
  setScene('room');
  const bare = practiceMap();
  for (const [k, v] of bare.vox) if (Math.abs(v.sx / v.n) < 1.4 && Math.abs(v.sz / v.n) < 0.8 && v.sy / v.n > 0.1 && v.sy / v.n < 1.2) bare.vox.delete(k);
  const table = (t) => heldAt([0.2 + 0.1 * Math.sin(0.4 * t), 1.25], 6 * Math.sin(0.7 * t), -38, t), s = guess(bare, 0, table, { seconds: 14 });
  assert.ok(s.off.every((o) => o.dist < 0.12), `${s.said}, at most ${(100 * Math.max(...s.off.map((o) => o.dist))).toFixed(0)} cm off`);
});
seed = seedBeforeParts;

const { rigConfig, VIEWS_360, isEquirect, viewSize } = await import('../station/lib/video.mjs');
test('360 video: views cut from each frame make a rig that turns the right way', () => {
  assert.ok(isEquirect({ width: 5760, height: 2880 }) && isEquirect({ width: 1600, height: 800, spherical: false }));
  assert.ok(!isEquirect({ width: 1920, height: 1080 }) && !isEquirect({ width: 1080, height: 1920 }));
  assert.ok(isEquirect({ width: 1920, height: 1080, spherical: true }), 'tagged as spherical');
  assert.equal(viewSize({ width: 5760 }), 1440);
  assert.equal(viewSize({ width: 7680 }), 1920);
  const cams = rigConfig()[0].cameras;
  assert.equal(cams.length, VIEWS_360.length);
  assert.ok(cams[0].ref_sensor && !VIEWS_360.some((v) => v.pitch < 0), 'reference view; nothing looks down at the holder');
  cams.slice(1).forEach((c, i) => {
    const v = VIEWS_360[i + 1];
    const [w, x, y, z] = c.cam_from_rig_rotation;
    assert.ok(Math.abs(Math.hypot(w, x, y, z) - 1) < 1e-6, `${v.name} unit quaternion`);
    // The view's forward axis (its third row of cam_from_rig) in reference-view coordinates, which
    // look along +z with y down: ffmpeg's v360 turns right for +yaw and up for +pitch.
    const fwd = [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)];
    const a = (v.yaw * Math.PI) / 180, b = (v.pitch * Math.PI) / 180;
    near(fwd, [Math.sin(a) * Math.cos(b), -Math.sin(b), Math.cos(a) * Math.cos(b)], 1e-6, `${v.name} forward`);
    // Right stays level for the horizon views.
    if (!v.pitch) near([1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)], [Math.cos(a), 0, -Math.sin(a)], 1e-6, `${v.name} right`);
    assert.deepEqual(c.cam_from_rig_translation, [0, 0, 0]);
  });
});

{
  const { detectTools } = await import('../station/lib/config.mjs');
  const { ffmpeg, ffprobe } = detectTools();
  if (ffmpeg && ffprobe) {
    const { selectFrames, extractFrames } = await import('../station/lib/video.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'splat-vfr-'));
    try {
      // A gap in the timestamps, like a phone dropping frames. The stream has 40 frames in 60 time slots.
      const file = join(dir, 'gap.mkv');
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x72:r=30:d=2',
        '-vf', "select='lt(n,15)+gte(n,35)'", '-fps_mode', 'passthrough', '-c:v', 'ffv1', file], { windowsHide: true });
      const { total, selected, info } = await selectFrames({ ffmpeg, ffprobe, file, every: 0.5 });
      assert.equal(total, 40, 'one score per decoded frame, with no duplicates in the gap');
      assert.ok(selected.length >= 2 && selected.every((i) => i < total));
      const count = await extractFrames({ ffmpeg, file, frames: selected, info, outDir: join(dir, 'images') });
      assert.equal(count, selected.length, 'all selected frame numbers exist at extraction');
      await assert.rejects(selectFrames({ ffmpeg: join(dir, 'missing-ffmpeg'), ffprobe, file }), { code: 'ENOENT' });
      passed++;
      console.log('  ok video: variable-rate analysis and extraction use the same frame indices');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

// Measured quality: Brush holds photos back and logs a score; these lines are copied from Brush 0.3.
const { brushEval, trainBrush, HOLD_OUT_EVERY } = await import('../station/lib/trainer.mjs');
test('measured quality: PSNR and SSIM read from Brush\'s log, the last eval counts', () => {
  const log = [
    '[2026-11-06T05:54:50Z INFO  brush_cli] Starting up',
    '[2026-11-06T05:54:51Z INFO  brush_cli] Loaded dataset with 213 training, 20 eval views',
    '[2026-11-06T05:54:54Z INFO  brush_cli] Refine iter 234, 142726 splats.',
    '[2026-11-06T05:54:57Z INFO  brush_cli] Eval iter 500: PSNR 15.215976, ssim 0.5729805',
    '[2026-11-06T05:55:01Z INFO  brush_cli] Eval iter 1000: PSNR 18.028294, ssim 0.64160347',
    '[2026-11-06T05:55:02Z INFO  brush_cli] Done training! Took FormattedDuration(7s).',
  ];
  assert.deepEqual(brushEval(log), { psnr: 18.03, ssim: 0.6416, views: 20, step: 1000 });
  assert.equal(brushEval(log.filter((l) => !/Eval iter/.test(l))), null, 'no eval, no score');
  assert.equal(brushEval([...log, '[2026-11-06T05:55:03Z INFO  brush_cli] Eval iter 1500: PSNR NaN, ssim NaN']).psnr, 18.03, 'a broken score is ignored');
  assert.equal(brushEval(['Eval iter 7000: PSNR 21.78, ssim 0.752']).views, null, 'a score without the split line still counts');
  assert.equal(brushEval(['Loaded dataset with 233 training, 0 eval views', 'Eval iter 7000: PSNR 30, ssim 0.9']), null, 'no photos held back, no score');
});
await (async () => {
  // trainBrush against a stand-in for brush_app.exe (a Node script) that answers the way Brush 0.3 does:
  // silent unless RUST_LOG asks, a score only with an eval split, the final .ply at the last step.
  const dir = mkdtempSync(join(tmpdir(), 'sse-'));
  const fake = join(dir, 'fake-brush.mjs');
  writeFileSync(fake, `import { writeFileSync } from 'node:fs';
const a = process.argv.slice(2), opt = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null);
const steps = +opt('--total-steps'), split = +opt('--eval-split-every') || 0, out = opt('--export-path');
const say = (s) => /brush_cli=info/.test(process.env.RUST_LOG || '') && console.log('[2026-11-06T05:56:17Z INFO  brush_cli] ' + s);
writeFileSync(out + '/args.json', JSON.stringify({ args: a, log: process.env.RUST_LOG }));
say('Loaded dataset with ' + (split ? '213 training, 20' : '233 training, 0') + ' eval views');
if (split && +opt('--eval-every') <= steps) say('Eval iter ' + steps + ': PSNR 24.123456, ssim 0.8123456');
writeFileSync(out + '/splat_' + steps + '.ply', Buffer.concat([Buffer.from('ply\\nformat binary_little_endian 1.0\\nelement vertex 1234\\nproperty float x\\nproperty float y\\nproperty float z\\nend_header\\n'), Buffer.alloc(1234 * 12)]));
say('Done training! Took FormattedDuration(1s).');
`);
  const train = (holdOut, name) => trainBrush({
    brush: process.execPath, dataset: fake, outDir: join(dir, name), preset: { steps: 3000, maxResolution: 1920, maxSplats: 1e6 },
    progress: () => {}, nImages: 233, holdOut, cacheDir: dir, log: join(dir, name + '.log'),
  });
  const on = await train(HOLD_OUT_EVERY, 'on');
  assert.deepEqual(on.eval, { psnr: 24.12, ssim: 0.8123, views: 20, step: 3000, every: 12 });
  assert.equal(on.splats, 1234);
  const sent = JSON.parse(readFileSync(join(dir, 'on', 'args.json'), 'utf8'));
  const flag = (k) => sent.args[sent.args.indexOf(k) + 1];
  assert.deepEqual([flag('--eval-split-every'), flag('--eval-every')], ['12', '3000'], 'every 12th photo held back, one eval at the last step');
  assert.equal(flag('--opac-loss-weight'), '1e-8', 'opacity regularisation at 10x Brush\'s default (same quality, ~25% fewer splats)');
  assert.match(sent.log, /brush_cli=info/);
  assert.match(readFileSync(join(dir, 'on.log'), 'utf8'), /Eval iter 3000: PSNR 24\.123456/, 'the score is in the job log too');
  const off = await train(0, 'off');
  assert.equal(off.eval, null);
  const sentOff = JSON.parse(readFileSync(join(dir, 'off', 'args.json'), 'utf8'));
  assert.ok(!sentOff.args.includes('--eval-split-every') && sentOff.args[sentOff.args.indexOf('--eval-every') + 1] === '3001', 'off: every photo trains, no eval');
  passed++;
  console.log('  ok measured quality: trainBrush holds back every 12th photo, asks Brush to log, and returns its score; opacity regularisation 1e-8');
})();

// ---------------------------------------------------------------- jobs that finish (station)
// What a night of processing one big scan turned up: a bar that said 99% while nothing moved, the cameras solved
// from scratch on every retry, COLMAP's matcher stopping by chance, and the PC going to sleep part way.
const { TrainProgress } = await import('../station/lib/trainer.mjs');
test('training progress: follows Brush\'s own lines, and waits when they stop', () => {
  // Brush's lines from that scan's last run (1,026 photos, RTX 5080): one every 400 steps, some 7 s apart.
  const day = (t) => Date.parse(`2026-11-09T${t}Z`);
  const lines = [
    ['07:37:40', 'Loaded dataset with 940 training, 86 eval views'],
    ['07:37:47', 'Refine iter 401, 707943 splats.'],
    ['07:37:53', 'Refine iter 801, 736310 splats.'],
    ['07:38:00', 'Refine iter 1201, 765451 splats.'],
    ['07:38:07', 'Refine iter 1601, 801756 splats.'],
    ['07:38:14', 'Refine iter 2001, 838379 splats.'],
  ];
  const t0 = day('07:37:36'), last = day('07:38:14');
  const p = new TrainProgress({ steps: 50000, rate: 30, every: 400, now: t0 });
  near([p.estimate(t0 + 2000).step], [60], 1e-6, 'before Brush says anything: the speed remembered from the last job');
  assert.equal(p.usualGap(), null, 'too early to say what is usual');
  for (const [t, s] of lines) p.line(`[2026-11-09T${t}Z INFO  brush_cli] ${s}`, day(t));
  assert.deepEqual([Math.round(p.estimate(last).step), p.estimate(last).splats], [2001, 838379]);
  near([p.rate], [2001 / 38], 1e-6, 'the speed measured from the lines');
  near([p.estimate(last + 4000).step], [2001 + 4 * (2001 / 38)], 1e-6, 'between lines it carries on at that speed');
  near([p.estimate(last).eta], [(50000 - 2001) / (2001 / 38)], 1e-6, 'time left');
  // Brush goes quiet (the GPU stopped): the step waits a line and a half on. The clock alone used to carry it to 99%.
  assert.equal(p.estimate(last + 10 * 60000).step, 2001 + 600);
  assert.deepEqual([p.usualGap(), p.quiet(last + 200000)], [7, 200], 'lines usually 7 s apart; 200 s without one');
  // The PC slept for an hour: that isn't Brush standing still.
  p.paused(3600000, last + 3605000);
  assert.equal(p.quiet(last + 3605000), 5);
  // A Brush that says nothing still moves on by its snapshots, at the speed between them.
  const q = new TrainProgress({ steps: 30000, rate: 30, now: 0 });
  q.mark(6000, 300000);
  near([q.rate, q.estimate(360000).step], [20, 7200], 1e-6, 'snapshots only');
  q.mark(6000, 400000);
  near([q.estimate(400000).step], [8000], 1e-6, 'the same snapshot seen again changes nothing');
  assert.equal(q.usualGap(), null, 'and a run without lines is never called stalled');
});
await (async () => {
  // A stand-in for brush_app.exe that reports every --refine-every steps, as Brush does, and then either finishes
  // with its last snapshot or (a file named "hang" in its folder) goes silent while still running.
  const dir = mkdtempSync(join(tmpdir(), 'train-'));
  const fake = join(dir, 'fake-brush.mjs');
  writeFileSync(fake, `import { writeFileSync, existsSync } from 'node:fs';
const a = process.argv.slice(2), opt = (k) => a[a.indexOf(k) + 1];
const steps = +opt('--total-steps'), every = +opt('--refine-every'), out = opt('--export-path');
const say = (s) => console.log('[2026-11-09T07:37:47Z INFO  brush_cli] ' + s);
say('Loaded dataset with 233 training, 0 eval views');
let i = 0;
const tick = setInterval(() => {
  i += every;
  say('Refine iter ' + (i + 1) + ', ' + (1000 + i) + ' splats.');
  if (existsSync(out + '/hang') && i >= 2 * every) return clearInterval(tick), setInterval(() => {}, 1000);
  if (i < steps) return;
  clearInterval(tick);
  writeFileSync(out + '/splat_' + steps + '.ply', Buffer.concat([Buffer.from('ply\\nformat binary_little_endian 1.0\\nelement vertex 4321\\nproperty float x\\nproperty float y\\nproperty float z\\nend_header\\n'), Buffer.alloc(4321 * 12)]));
  say('Done training! Took FormattedDuration(1s).');
}, 40);
`);
  // 1. Processed again: the folder still has the last run's snapshots, one of them from a longer run.
  const out = join(dir, 'again');
  mkdirSync(out);
  const hourAgo = new Date(Date.now() - 3600e3);
  for (const name of ['splat_1000.ply', 'splat_9000.ply', 'splat_9000.walk.json']) {
    writeFileSync(join(out, name), 'ply\nformat binary_little_endian 1.0\nelement vertex 9999\nend_header\n');
    utimesSync(join(out, name), hourAgo, hourAgo);
  }
  const shown = [], exported = [];
  const r = await trainBrush({
    brush: process.execPath, dataset: fake, outDir: out, preset: { steps: 3000, maxResolution: 1920, maxSplats: 1e6 }, nImages: 233,
    progress: (f, note) => shown.push([f, note]), onExport: (file, iter) => exported.push(iter), stall: { poll: 50 }, cacheDir: dir,
  });
  assert.deepEqual([r.iter, r.splats, r.ply.endsWith('splat_3000.ply')], [3000, 4321, true], 'this run\'s own splat, not the old run\'s bigger one');
  assert.deepEqual(exported, [3000], 'the old snapshots aren\'t shown as this run\'s');
  assert.ok(shown.length && shown[0][0] < 0.5, `the bar starts where the run is (it used to jump to 99%): ${shown[0]}`);
  assert.ok(shown.every(([f], k) => k === 0 || f >= shown[k - 1][0] - 1e-9), 'and only moves forward');
  assert.match(shown[shown.length - 1][1], /^step ~[\d,.\s]+ \/ 3.?000 · 0\.00 M splats · ~\d+ s left$/);
  assert.deepEqual(readdirSync(out).filter((n) => /^splat_/.test(n)), ['splat_3000.ply'], 'afterwards only the finished splat is kept');
  // 2. A run whose GPU stops: Brush is still there but says nothing more. Said, and in the end stopped.
  const hung = join(dir, 'hung');
  mkdirSync(hung);
  writeFileSync(join(hung, 'hang'), '');
  const told = [], notes = [];
  await assert.rejects(trainBrush({
    brush: process.execPath, dataset: fake, outDir: hung, preset: { steps: 3000, maxResolution: 1920, maxSplats: 1e6 }, nImages: 233,
    progress: (f, note) => notes.push(note), say: (s) => told.push(s), stall: { poll: 50, after: 0.2, giveUp: 0.6 }, cacheDir: dir,
  }), /Training stopped at step 467 of 3.?000: nothing came from Brush for \d+ s, so it was ended/);
  assert.equal(told.length, 1);
  assert.match(told[0], /hasn't moved for \d+ s \(Brush last reported step 467\)/);
  // The bar waits near Brush's last line (467), at most a line and a half on, and says so.
  const waiting = notes.filter((n) => /^step ~[\d,.\s]+ \/ 3.?000 · 0\.00 M splats · no progress for \d+ s$/.test(n));
  const stepOf = (n) => +/^step ~([\d,.\s]+) \//.exec(n)[1].replace(/\D/g, '');
  assert.ok(waiting.length && waiting.every((n) => stepOf(n) >= 467 && stepOf(n) <= 467 + 350), 'the bar waits by the last line: ' + notes[notes.length - 1]);
  passed++;
  console.log('  ok training: a job processed again shows and returns its own run (not the last run\'s snapshots); a run gone silent is said and ended');
})();

{
  const dir = mkdtempSync(join(tmpdir(), 'export-'));
  const fake = join(dir, 'brush.mjs');
  const previous = join(dir, 'splat_3000.ply');
  const earlier = join(dir, 'splat_9000.ply');
  const header = 'ply\nformat binary_little_endian 1.0\nelement vertex 1\nproperty float x\nproperty float y\nproperty float z\nend_header\n';
  for (const file of [previous, earlier]) writeFileSync(file, Buffer.concat([Buffer.from(header), Buffer.alloc(12)]));
  const shown = [];
  const train = () => trainBrush({ brush: process.execPath, dataset: fake, outDir: dir,
    preset: { steps: 3000, maxResolution: 1280, maxSplats: 1e6 }, progress: () => {}, onExport: (_, iter) => shown.push(iter) });
  writeFileSync(fake, '// A run that produced no new file.\n');
  await assert.rejects(train(), /without exporting a new/);
  writeFileSync(fake, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(previous)}, ${JSON.stringify(header)});`);
  await assert.rejects(train(), /incomplete/);
  assert.deepEqual(shown, []);
  assert.ok(existsSync(earlier), 'a missing or incomplete result does not trigger snapshot cleanup');
  passed++;
  console.log('  ok training rejects stale and incomplete final exports');
}

const { withRetries, whyStopped } = await import('../station/lib/colmap.mjs');
await (async () => {
  // COLMAP 4.2's matcher stopped on this, a third of the way through a 1,026-photo scan; the next try passed.
  const stopped = Object.assign(new Error('colmap.exe exited with code 3221226505:\n…'), {
    tail: ['I20261109 00:04:26.872356 33516 pairing.cc:934] Processing block [16/39]', 'E20261109 00:04:29.144390 37332 essential_matrix.cc:252] Check failed: cam_rays1_with_jac.size() >= kMinNumSamples (4 vs. 5) '],
  });
  assert.equal(whyStopped(stopped), 'Check failed: cam_rays1_with_jac.size() >= kMinNumSamples (4 vs. 5)');
  assert.equal(whyStopped(new Error('spawn colmap.exe ENOENT\nmore')), 'spawn colmap.exe ENOENT');
  const said = [];
  let calls = 0;
  const got = await withRetries(async (k) => {
    calls++;
    if (k < 3) throw stopped;
    return 'matched';
  }, { onRetry: (e, k) => said.push(`${k}: ${whyStopped(e)}`) });
  assert.deepEqual([got, calls, said.length, said[1].slice(0, 15)], ['matched', 3, 2, '2: Check failed']);
  calls = 0;
  await assert.rejects(withRetries(async () => { calls++; throw stopped; }), /3221226505/, 'three tries, then it fails as before');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(withRetries(async () => { calls++; throw Object.assign(new Error('Cancelled'), { cancelled: true }); }), /Cancelled/);
  assert.equal(calls, 1, 'a cancelled job isn\'t tried again');
  passed++;
  console.log('  ok COLMAP\'s matcher: stopped by chance, it is sent on from where it stopped (three tries; not when cancelled)');
})();

const { matchAgreement, lapsApart, canCompareLaps } = await import('../station/lib/colmap.mjs');
await (async () => {
  // A solve that came apart lap by lap: a real scan's model ("Tezt7") looked fine at 0.54 px, yet of the matches
  // between photos taken minutes apart only 1.4% were the same 3-D point (55% for photos taken together), and its
  // splat ghosted. Here: three photos of a 70-photo capture, the first two taken together, the third much later.
  const dir = mkdtempSync(join(tmpdir(), 'agree-'));
  const { DatabaseSync } = await import('node:sqlite');
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
  const f64 = (...v) => { const b = Buffer.alloc(8 * v.length); v.forEach((x, i) => b.writeDoubleLE(x, 8 * i)); return b; };
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  // Each photo: which 3-D point (or none, -1) each of its 100 features became.
  const writeModel = (sub, photos) => {
    const d = join(dir, sub);
    mkdirSync(d);
    const parts = [u64(photos.length)];
    for (const [id, name, p3d] of photos) {
      parts.push(u32(id), f64(1, 0, 0, 0, 0, 0, 0), u32(1), Buffer.from(name + '\0'), u64(p3d.length));
      for (const p of p3d) parts.push(f64(0, 0), p < 0 ? Buffer.alloc(8, 0xff) : u64(p));
    }
    writeFileSync(join(d, 'images.bin'), Buffer.concat(parts));
    return d;
  };
  const db = join(dir, 'database.db');
  const sq = new DatabaseSync(db);
  sq.exec('create table images (image_id integer primary key, name text); create table two_view_geometries (pair_id integer primary key, rows integer, cols integer, data blob)');
  for (let i = 1; i <= 70; i++) sq.prepare('insert into images values (?, ?)').run(i, `${String(i).padStart(4, '0')}.jpg`);
  const matches = (n) => { const b = Buffer.alloc(8 * n); for (let k = 0; k < n; k++) { b.writeUInt32LE(k, 8 * k); b.writeUInt32LE(k, 8 * k + 4); } return b; };
  for (const [a, b] of [[1, 2], [1, 70]]) sq.prepare('insert into two_view_geometries values (?, ?, 2, ?)').run(a * 2147483647 + b, 100, matches(100));
  sq.close();
  const range = (f) => Array.from({ length: 100 }, (_, k) => f(k));
  const first = range((k) => k), second = range((k) => (k < 80 ? k : -1));
  // Came apart: the later photo's features became points of their own.
  const apart = await matchAgreement(db, writeModel('apart', [[1, '0001.jpg', first], [2, '0002.jpg', second], [70, '0070.jpg', range((k) => (k < 2 ? k : 1000 + k))]]));
  assert.deepEqual([apart.far, apart.near, apart.farPairs, apart.nearPairs], [0.02, 0.8, 1, 1]);
  assert.ok(lapsApart(apart, { minPairs: 1 }), 'far photos share 2% of their matches, near ones 80%: came apart');
  assert.ok(!lapsApart(apart), 'but one far pair is too few to say');
  // Held together: the later photo sees the same points.
  const held = await matchAgreement(db, writeModel('held', [[1, '0001.jpg', first], [2, '0002.jpg', second], [70, '0070.jpg', range((k) => (k < 90 ? k : -1))]]));
  assert.equal(held.far, 0.9);
  assert.ok(!lapsApart(held, { minPairs: 1 }));
  assert.ok(!canCompareLaps(held), 'one good pair cannot confirm that a second solve fixed the laps');
  assert.ok(!canCompareLaps(null) && !canCompareLaps({ ...held, far: null, farPairs: 100 }));
  assert.ok(!canCompareLaps({ ...held, near: 0.01, farPairs: 100 }), 'no reliable nearby baseline');
  assert.ok(canCompareLaps({ ...held, farPairs: 30 }));
  // A text model (COLMAP writes binary; this is the AR model the phone exports) can't be checked here.
  mkdirSync(join(dir, 'text'));
  writeFileSync(join(dir, 'text', 'images.txt'), '# images\n');
  assert.equal(await matchAgreement(db, join(dir, 'text')), null);
  // The thresholds against the club's real AR-pose solves: these two came apart, the others held.
  const real = (far, near) => lapsApart({ far, near, farPairs: 1000, nearPairs: 1000 });
  assert.deepEqual([real(0.014, 0.549), real(0.055, 0.393), real(0.241, 0.644), real(0.356, 0.508), real(0.948, 0.925)], [true, true, false, false, false]);
  passed++;
  console.log('  ok camera solve: laps that came apart (photos minutes apart that see the same things not sharing points) are found');

  // One stretch came apart, the rest held: a real scan ("Shake smart", 1,315 photos) drifted for three minutes of
  // close-ups, and its poster read twice, yet over the whole capture its far photos shared 0.37 of the near rate,
  // above the 0.3 cut. Here: 400 photos that all see points 0-89, except 0201-0300, which made a copy of their own.
  const db2 = join(dir, 'stretch.db');
  const sq2 = new DatabaseSync(db2);
  sq2.exec('create table images (image_id integer primary key, name text); create table two_view_geometries (pair_id integer primary key, rows integer, cols integer, data blob)');
  for (let i = 1; i <= 400; i++) sq2.prepare('insert into images values (?, ?)').run(i, `${String(i).padStart(4, '0')}.jpg`);
  const pairs2 = [];
  for (let i = 1; i < 400; i += 10) pairs2.push([i, i + 1]); // taken together
  for (let i = 1; i + 150 <= 400; i++) pairs2.push([i, i + 150]); // minutes apart
  for (let i = 1; i + 200 <= 400; i++) pairs2.push([i, i + 200]);
  for (const [a, b] of pairs2) sq2.prepare('insert into two_view_geometries values (?, ?, 2, ?)').run(a * 2147483647 + b, 100, matches(100));
  sq2.close();
  const photos400 = (copy) => Array.from({ length: 400 }, (_, j) => [j + 1, `${String(j + 1).padStart(4, '0')}.jpg`, range((k) => (k < 90 ? (copy(j + 1) ? 1000 + k : k) : -1))]);
  const split = await matchAgreement(db2, writeModel('stretch', photos400((i) => i > 200 && i <= 300)));
  assert.equal(split.near, 0.9);
  assert.equal(split.far, 0.4, '200 of the 450 far pairs are between photos outside the stretch, and share 90%');
  assert.deepEqual(split.part, { from: '0201.jpg', to: '0300.jpg', far: 0, farPairs: 250 });
  assert.ok(!lapsApart(split, { partRatio: 0 }), 'over the whole capture it looks fine (0.44 of the near rate)');
  assert.ok(lapsApart(split), 'but photos 0201-0300 share nothing with photos minutes before or after them: came apart');
  assert.ok(!lapsApart({ ...split, part: { ...split.part, farPairs: 99 } }), 'a stretch needs 100 far pairs to count');
  const whole = await matchAgreement(db2, writeModel('stretch-held', photos400(() => false)));
  assert.equal(whole.far, 0.9);
  assert.equal(whole.part.far, 0.9);
  assert.ok(!lapsApart(whole));
  // The club's real AR-pose solves, whole capture / weakest stretch, as fractions of the near rate (Dec 2026).
  const realPart = (all, part) => lapsApart({ far: all, near: 1, farPairs: 1000, nearPairs: 1000, part: { from: 'a', to: 'b', far: part, farPairs: 1000 } });
  // Came apart: Tezt7, Left wing low, Shake smart, Next to stair exit, Outside stairs.
  assert.deepEqual([realPart(0.03, 0.01), realPart(0.14, 0.02), realPart(0.37, 0.0), realPart(0.34, 0.13), realPart(0.55, 0.09)], [true, true, true, true, true]);
  // Held: H Wing, C42, Fancy room; Tezt7 and Left wing low solved from their photos instead.
  assert.deepEqual([realPart(0.88, 0.57), realPart(0.7, 0.6), realPart(0.77, 0.73), realPart(1.03, 0.99), realPart(1.04, 0.93)], [false, false, false, false, false]);
  passed++;
  console.log('  ok camera solve: one stretch of a capture that came apart is found, though the whole capture averages fine');
})();

const { lookAlikes: ruledOut, dropLookAlikes, putBack, photoMisses, checkSolve } = await import('../station/lib/solvecheck.mjs');
const { reconstruct, betterSolve, ENOUGH } = await import('../station/lib/colmap.mjs');
const { scanLenses } = await import('../station/lib/pipeline.mjs');
await (async () => {
  // A hallway wall photographed on the way there and on the way back: 40 photos each way, 30 cm apart, all facing it.
  // Some of it looks the same as another stretch (`twins`: [from, to, the other's start], in metres along the wall).
  const { DatabaseSync } = await import('node:sqlite');
  const LENS = [1374, 1374, 430, 960], name = (i) => `${String(i + 1).padStart(4, '0')}.jpg`, N = 80;
  const at = (x, y, z, yaw = 0) => [Math.cos(yaw), 0, -Math.sin(yaw), 0, 0, 1, 0, 0, Math.sin(yaw), 0, Math.cos(yaw), 0, x, y, z, 1];
  const taken = Array.from({ length: N }, (_, i) => at(i < 40 ? i * 0.3 : (N - 1 - i) * 0.3, 1.4 + 0.05 * Math.sin(i), i < 40 ? 0 : 0.6, 0.06 * Math.sin(i * 1.7)));
  const moved = (pose, dx, dz = 0) => pose.map((v, k) => (k === 12 ? v + dx : k === 14 ? v + dz : v));
  // The phone's own path: 25 cm of drift on the way back, plus whatever a test adds to photo i.
  const phonePath = (extra = () => 0) => taken.map((pose, i) => ({ name: name(i), t: i * 0.6, pose: moved(pose, (i < 40 ? 0 : (i - 40) * 0.00625) + extra(i)) }));
  const root = mkdtempSync(join(tmpdir(), 'photo-solve-'));
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647; // (the same hallway every time)
  const world = (sub, twins = []) => {
    const pts = [];
    for (let k = 0; k < 1700; k++) pts.push({ id: k, look: k, p: [-1 + 14 * random(), 0.3 + 2.4 * random(), -3 + 0.8 * random() - 0.4] });
    for (const [a, b, other] of twins) {
      const from = pts.filter(({ p }) => p[0] >= a && p[0] < b);
      for (const q of pts) if (q.p[0] >= other && q.p[0] < other + b - a) q.p[0] = -99; // (make room for the copy)
      for (const q of from) pts.push({ id: pts.length, look: q.look, p: [q.p[0] - a + other, q.p[1], q.p[2]] });
    }
    // Each photo's features, and every pair's matches: real ones by point, look-alikes by what a point looks like.
    const seen = taken.map((m) => {
      const out = [];
      for (const { id, look, p } of pts) {
        const d = [0, 1, 2].map((k) => p[k] - m[12 + k]), r = d[0] * m[0] + d[2] * m[2], u = d[1], f = -(d[0] * m[8] + d[2] * m[10]);
        const x = LENS[2] + (LENS[0] * r) / f + 0.6 * (random() - 0.5), y = LENS[3] - (LENS[1] * u) / f + 0.6 * (random() - 0.5);
        if (f > 0.5 && x > 0 && x < 860 && y > 0 && y < 1920) out.push({ id, look, x, y });
      }
      return out;
    });
    const file = join(root, `${sub}.db`), d = new DatabaseSync(file);
    d.exec(`create table cameras (camera_id integer primary key, model integer, width integer, height integer, params blob, prior_focal_length integer);
      create table images (image_id integer primary key, name text, camera_id integer);
      create table keypoints (image_id integer primary key, rows integer, cols integer, data blob);
      create table two_view_geometries (pair_id integer primary key, rows integer, cols integer, data blob, config integer); begin`);
    d.prepare('insert into cameras values (1, 1, 860, 1920, ?, 1)').run(Buffer.from(Float64Array.from(LENS).buffer));
    seen.forEach((f, i) => {
      d.prepare('insert into images values (?, ?, 1)').run(i + 1, name(i));
      d.prepare('insert into keypoints values (?, ?, 4, ?)').run(i + 1, f.length, Buffer.from(Float32Array.from(f.flatMap(({ x, y }) => [x, y, 1, 0])).buffer));
    });
    const add = d.prepare('insert into two_view_geometries values (?, ?, 2, ?, ?)'), kinds = new Map();
    for (let a = 0; a < N; a++) {
      const byId = new Map(seen[a].map((f, k) => [f.id, k])), byLook = new Map(seen[a].map((f, k) => [f.look, k]));
      for (let b = a + 1; b < N; b++) {
        const real = [], twin = [];
        seen[b].forEach((f, k) => (byId.has(f.id) ? real.push(byId.get(f.id), k) : byLook.has(f.look) && twin.push(byLook.get(f.look), k)));
        const use = real.length >= twin.length ? real : twin;
        if (use.length < 40) continue;
        add.run((a + 1) * 2147483647 + b + 1, use.length / 2, Buffer.from(Uint32Array.from(use).buffer), use === real ? 2 : 9);
        kinds.set(`${a} ${b}`, use === real);
      }
    }
    d.exec('commit');
    d.close();
    return { file, twins: [...kinds.values()].filter((v) => !v).length, real: [...kinds.values()].filter(Boolean).length };
  };
  const left = (file) => { const d = new DatabaseSync(file, { readOnly: true }), r = d.prepare('select config, count(*) n from two_view_geometries group by config').all(); d.close(); return Object.fromEntries(r.map((x) => [x.config, x.n])); };
  const model = (sub, poses, lens = LENS) => {
    const dir = join(root, sub);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'cameras.txt'), `1 PINHOLE 860 1920 ${lens.join(' ')}\n`);
    writeFileSync(join(dir, 'images.txt'), poses.map((m, i) => m && `${i + 1} ${colmapQt(m).join(' ')} 1 ${name(i)}\n\n`).filter(Boolean).join(''));
    writeFileSync(join(dir, 'points3D.txt'), '');
    return dir;
  };
  const straight = phonePath(), good = model('good', taken);

  // Matches the phone rules out: the two ends of the hallway look the same, 8 m apart.
  const ends = world('ends', [[1, 3, 9]]), before = left(ends.file);
  assert.ok(ends.twins > 50 && ends.real > 500, `both kinds of matches (${ends.twins} look-alike pairs, ${ends.real} real)`);
  const off = await dropLookAlikes(ends.file, [straight]);
  assert.deepEqual([off.dropped.length, off.of, off.limit, left(ends.file)], [ends.twins, ends.twins + ends.real, 2, { 2: ends.real }], 'every look-alike goes, every real one stays');
  await putBack(ends.file, off.dropped);
  assert.deepEqual(left(ends.file), before, 'they can be put back');
  // Across a leap of the phone (3 m in 0.6 s), or between parts with their own coordinates, its poses say nothing.
  const jumped = phonePath((i) => (i < 60 ? 0 : 3)), after = (p) => +p.pid / 2147483647 - 1 < 60 && p.pid % 2147483647 > 60;
  assert.ok(!(await ruledOut(ends.file, [jumped])).pairs.some(after), 'no pair is judged across a leap');
  assert.ok(!(await ruledOut(ends.file, [straight.slice(0, 60), straight.slice(60)])).pairs.some(after), 'or across two parts');
  const guessed = join(root, 'guessed.db'), gd = (copyFileSync(ends.file, guessed), new DatabaseSync(guessed));
  gd.exec('update cameras set prior_focal_length = 0');
  gd.close();
  assert.equal((await ruledOut(guessed, [straight])).pairs.length, 0, 'nor by a lens that COLMAP had to guess');

  // How a solve is checked: by its photos' matches, and by the phone.
  const plain = world('plain');
  assert.equal((await dropLookAlikes(plain.file, [straight])).dropped.length, 0);
  let c = await checkSolve(plain.file, good, [straight], N);
  assert.deepEqual([c.placed, c.out, c.strays, c.breaks, c.slid, c.cut, c.share], [N, 0, [], [], [], [], 1], 'a good solve: every photo in place, 25 cm of drift or not');
  near([c.size], [1], 0.03, 'and the right size');
  const misses = await photoMisses(plain.file, { cameras: new Map([[1, { model: 'PINHOLE', params: LENS }]]), images: (await (await import('../station/lib/colmapmodel.mjs')).readModel(good)).images });
  assert.ok([...misses.values()].every((m) => m.miss < 0.3 && m.pairs >= 8), 'matches within the pixel they were measured to');
  c = await checkSolve(plain.file, model('one-off', taken.map((m, i) => (i === 20 ? moved(m, 0.3, 0.5) : i === 30 ? null : m))), [straight], N);
  assert.deepEqual([c.placed, c.out, c.strays, c.share], [N - 1, 0, [name(20)], (N - 2) / N], 'a photo off by itself is found; one not placed counts against the solve');
  // The way back where the phone has it, 25 cm off by the end: too little to see in the phone's path, plain in the matches.
  c = await checkSolve(plain.file, model('as-tracked', straight.map((f) => f.pose)), [straight], N);
  assert.ok(c.out > 15 && !c.strays.length && !c.breaks.length, `a solve that kept the phone's drift (${c.out} photos out of place)`);
  // Torn: from photo 61 on, the far end laid over the near one. The photos either side of that don't fit together.
  const bent = taken.map((m, i) => (i < 60 ? m : moved(m, 8)));
  c = await checkSolve(plain.file, model('torn', bent), [straight], N);
  assert.deepEqual([c.breaks.map((b) => [b.at, Math.round(b.dist)]), c.slid, c.cut.length, c.cut[0], c.share <= 0.75], [[[name(60), 8]], [], 20, name(60), true], 'where the solve parts from the phone, and what lies beyond');
  // The phone is the one that's wrong: it leaps 1.4 m in 0.6 s, or slides 3 m in 3 s while the photos fit together.
  const slide = (by, from = 62) => phonePath((i) => (i < from ? 0 : Math.min(1, (i - from + 1) / 5) * by));
  for (const [path, dist] of [[phonePath((i) => (i < 60 ? 0 : 1.4)), 1.4], [slide(3), 3], [slide(1.6), 1.6]]) {
    c = await checkSolve(plain.file, good, [path], N);
    assert.deepEqual([c.breaks, c.slid.length, c.cut, c.share], [[], 1, [], 1], `the phone went ${dist} m wrong, not the solve`);
    near([c.slid[0].dist], [dist], 0.25);
  }
  // A solve that isn't the size the phone measured is folded somewhere, however well its photos fit each other.
  c = await checkSolve(plain.file, model('big', taken.map((m) => m.map((v, k) => (k > 11 && k < 15 ? 4 * v : v)))), [straight], N);
  assert.deepEqual([Math.round(c.size), c.share], [4, 0]);
  // Which solve is used.
  const [a, b] = [0.9, 0.97].map((share) => ({ check: { share } }));
  assert.ok(betterSolve(a, b) === b && betterSolve(b, a) === b && betterSolve(null, a) === a && betterSolve(a, null) === a && betterSolve(a, { check: { share: 0.9 } }) === a && ENOUGH === 0.95);
  passed++;
  console.log('  ok camera solve: look-alike matches are ruled out by the phone, and every photo of a solve is checked by its matches and the phone');

  // The whole step, with a stand-in for COLMAP: node itself, run where its commands are small scripts. Its mapper
  // gives the model named 'first' the first time, if there is one, then 'bent' while over 20 pairs of look-alikes are
  // left in the database, else 'solved' (none: it fails).
  const bin = join(root, 'bin'), images = join(root, 'images');
  mkdirSync(bin);
  mkdirSync(images);
  for (let i = 0; i < N; i++) writeFileSync(join(images, name(i)), 'x');
  writeFileSync(join(bin, 'tool.cjs'), `
    const fs = require('fs'), path = require('path'), cmd = path.basename(process.argv[1]);
    const arg = (k) => process.argv[process.argv.indexOf(k) + 1], out = process.argv.includes('--output_path') && arg('--output_path');
    const copy = (from, to) => { for (const f of fs.readdirSync(from)) if (f.endsWith('.txt')) fs.copyFileSync(path.join(from, f), path.join(to, f)); };
    const photos = (dir) => fs.readFileSync(path.join(dir, 'images.txt'), 'utf8').split(/\\n+/).filter((l) => l && l[0] !== '#');
    fs.appendFileSync('calls.txt', cmd + ' ');
    if (cmd === 'feature_extractor') fs.copyFileSync('matched.db', arg('--database_path'));
    else if (cmd === 'global_mapper') {
      const { DatabaseSync } = require('node:sqlite'), d = new DatabaseSync(arg('--database_path'), { readOnly: true });
      const twins = d.prepare('select count(*) n from two_view_geometries where config = 9').get().n, again = fs.readFileSync('calls.txt', 'utf8').split(cmd).length > 2;
      const from = !again && fs.existsSync('first') ? 'first' : twins > 20 && fs.existsSync('bent') ? 'bent' : 'solved';
      if (!fs.existsSync(from)) process.exit(1);
      fs.mkdirSync(path.join(out, '0'), { recursive: true });
      copy(from, path.join(out, '0'));
    } else if (cmd === 'model_analyzer') console.log('Registered images: ' + photos(arg('--path')).length + '\\nPoints: 5000\\nObservations: 40000\\nMean reprojection error: 0.7px');
    else if (out) {
      copy(arg('--input_path'), out);
      const gone = cmd === 'image_deleter' ? fs.readFileSync(arg('--image_names_path'), 'utf8').split('\\n').filter(Boolean) : [];
      fs.writeFileSync(path.join(out, 'images.txt'), photos(out).filter((l) => !gone.some((n) => l.endsWith(n))).map((l) => l + '\\n\\n').join(''));
    }`);
  for (const cmd of ['feature_extractor', 'exhaustive_matcher', 'global_mapper', 'model_aligner', 'model_analyzer', 'image_deleter', 'point_triangulator', 'bundle_adjuster', 'image_filterer', 'point_filtering']) writeFileSync(join(bin, cmd), "require('./tool.cjs');\n");
  const here = process.cwd();
  const solve = async (sub, db, phone, models) => {
    for (const f of ['first', 'solved', 'bent', 'calls.txt']) rmSync(join(bin, f), { recursive: true, force: true });
    for (const [n, poses] of Object.entries(models)) if (poses) renameSync(model(`${sub}-${n}`, poses), join(bin, n));
    copyFileSync(db.file, join(bin, 'matched.db'));
    const said = [], work = join(root, sub), posed = { modelDir: model(`${sub}-ar`, phone.map((f) => f.pose)), frames: phone, hold: false };
    process.chdir(bin);
    try {
      const r = await reconstruct({ colmap: process.execPath, imagesDir: images, work, camera: { model: 'PINHOLE', params: LENS.join(','), single: true }, posed, align: phone, matcher: 'auto', progress: () => {}, say: (s) => said.push(s), token: {}, log: join(work, 'job.log') });
      return { mode: r.mode, photos: r.stats.images, inPlace: r.stats.inPlace, said: said.join('\n'), solves: readFileSync('calls.txt', 'utf8').split(' ').filter((l) => l === 'global_mapper' || l === 'point_triangulator').length, matches: left(join(work, 'database.db')) };
    } finally {
      process.chdir(here);
    }
  };
  const results = await (async () => {
    // Look-alike ends: solved from the photos once they're out (with them in, the solve would fold).
    const twins = await solve('a', ends, straight, { solved: taken, bent });
    assert.deepEqual([twins.mode, twins.photos, twins.inPlace, twins.solves], ['sfm-ar', N, 1, 1], twins.said);
    assert.match(twins.said, /look-alike spots/);
    // The phone slid 3 m: real matches were ruled out on its word. They're put back, and the solve fits them too.
    const slid = await solve('b', plain, slide(3, 69), { solved: taken });
    assert.deepEqual([slid.mode, slid.photos, slid.inPlace, slid.solves, slid.matches], ['sfm-ar', N, 1, 1, { 2: plain.real }], slid.said);
    assert.match(slid.said, /look-alike spots/);
    assert.match(slid.said, /Around 007\d\.jpg the phone's own tracking slid by \d\.\d m/);
    // Without them nothing held the end of the way back in place, and it came out a fifth too short: solved once more.
    const short = taken.map((m, i) => (i < 72 ? m : m.map((v, k) => (k > 11 && k < 15 ? taken[71][k] + 0.8 * (v - taken[71][k]) : v))));
    const loose = await solve('b2', plain, slide(3, 69), { first: short, solved: taken });
    assert.deepEqual([loose.mode, loose.photos, loose.inPlace, loose.solves, loose.matches], ['sfm-ar', N, 1, 2, { 2: plain.real }], loose.said);
    assert.match(loose.said, /\(100%\) are where [^]*Sorted the matches again \(\d+ pairs back in\)/);
    // A slide of 1.6 m had ruled out none: the first solve stands.
    const less = await solve('c', plain, slide(1.6), { solved: taken });
    assert.deepEqual([less.mode, less.photos, less.inPlace, less.solves, less.matches], ['sfm-ar', N, 1, 1, { 2: plain.real }], less.said);
    // Two posters that look the same, 2.4 m apart: half of their matches are let through at first. The solve is torn,
    // and a stricter sorting mends it.
    const wall = world('posters', [[4, 5.8, 6.4]]), posters = await solve('d', wall, straight, { solved: taken, bent: taken.map((m, i) => (i < 60 ? m : moved(m, 2.4))) });
    assert.deepEqual([posters.mode, posters.photos, posters.inPlace, posters.solves], ['sfm-ar', N, 1, 2], posters.said);
    const { 2: kept, 9: missed = 0 } = posters.matches;
    assert.ok(wall.twins > 200 && missed <= 20 && kept > 0.99 * wall.real, `${missed} of ${wall.twins} look-alikes left, ${kept} of ${wall.real} real pairs`);
    assert.match(posters.said, /From 006\d\.jpg on, it parts from the phone's path by 2\.\d m\.\nSorted the matches again \(\d+ more left out\)/);
    // The photos don't hold together by themselves: from the phone's positions instead, which place them all. (Without
    // drift here: the stand-in doesn't adjust anything.)
    const exact = phonePath().map((f, i) => ({ ...f, pose: taken[i] }));
    const some = await solve('e', plain, exact, { solved: taken.map((m, i) => (i < 50 ? m : null)) });
    assert.deepEqual([some.mode, some.photos, some.solves], ['ar-poses', N, 3], some.said);
    assert.match(some.said, /Using the solve that started from the phone's AR positions/);
    const none = await solve('f', plain, exact, {});
    assert.deepEqual([none.mode, none.photos], ['ar-poses', N], none.said);
    assert.match(none.said, /from the photos didn't work/);
    // A photo in a wrong place is left out of what the splat is trained on.
    const stray = await solve('g', plain, straight, { solved: taken.map((m, i) => (i === 20 ? moved(m, 0.3, 0.5) : m)) });
    assert.deepEqual([stray.mode, stray.photos, stray.inPlace], ['sfm-ar', N - 1, (N - 1) / N], stray.said);
    assert.match(stray.said, /Left out 1 photo that landed in a wrong place \(0021\.jpg\)/);
  })();
  passed++;
  console.log('  ok camera solve: from the photos, held against the phone; where they part ways, the photos taken there say which is wrong; the phone\'s positions as the other way');
})();
test('station: a scan with photos taken sideways: one exact lens for each way it was held', () => {
  const up = { fx: 1374.2, fy: 1374.2, cx: 430, cy: 960, w: 860, h: 1920 }, side = { fx: 1374.2, fy: 1374.2, cx: 960, cy: 430, w: 1920, h: 860 };
  const frames = (list) => list.map((intrinsics, i) => ({ file: `images/${String(i + 1).padStart(4, '0')}.jpg`, intrinsics }));
  const two = scanLenses(frames([side, side, up, { ...side, fx: 1374.9 }]));
  assert.deepEqual(two.map((g) => [g.names, g.camera]), [
    [['0001.jpg', '0002.jpg', '0004.jpg'], { model: 'PINHOLE', params: '1374.2000,1374.2000,960.0000,430.0000', single: true }],
    [['0003.jpg'], { model: 'PINHOLE', params: '1374.2000,1374.2000,430.0000,960.0000', single: true }],
  ]);
  assert.equal(scanLenses(frames([up, null])), null, 'a photo without a lens: COLMAP works it out, as before');
  assert.equal(scanLenses(frames(Array.from({ length: 20 }, (_, i) => ({ ...up, fx: 1000 + 40 * i })))), null, 'a lens of its own for every photo: nothing to group');
});

const { solveKey, saveSolve, savedSolve } = await import('../station/lib/pipeline.mjs');
await (async () => {
  // Processing a capture again uses the camera solve its last run left, when nothing it was made from changed.
  const dir = mkdtempSync(join(tmpdir(), 'solve-'));
  const zip = join(dir, 'source', 'Hayden_C42_20261108.zip'), colmap = join(dir, 'colmap.exe');
  for (const d of ['source', 'colmap/posed_clean', 'dataset/images']) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(zip, 'zip bytes');
  writeFileSync(colmap, 'exe');
  for (const n of ['cameras.bin', 'images.bin', 'points3D.bin']) writeFileSync(join(dir, 'colmap/posed_clean', n), n);
  for (const n of ['0001.jpg', '0002.jpg', '0003.jpg']) writeFileSync(join(dir, 'dataset/images', n), n);
  const job = { source: { kind: 'zip', file: zip } }, cfg = { usePoses: true, matcher: 'auto', tools: { colmap } };
  const key = solveKey(job, cfg);
  assert.equal(typeof key, 'string');
  assert.equal(solveKey(job, { ...cfg }), key, 'the same capture and settings: the same key');
  assert.notEqual(solveKey({ ...job, usePoses: false }, cfg), key, 'AR positions off: another solve');
  assert.notEqual(solveKey(job, { ...cfg, matcher: 'exhaustive' }), key, 'another matcher: another solve');
  assert.equal(solveKey({ source: { kind: 'video', file: zip } }, cfg), null, 'a video is solved every time');
  assert.equal(solveKey({ source: { kind: 'merge', parts: [{ kind: 'zip', file: zip }, { kind: 'video', file: zip }] } }, cfg), null, 'so is a merge with one in it');
  assert.equal(typeof solveKey({ source: { kind: 'merge', parts: [{ kind: 'zip', file: zip }, { kind: 'zip', file: zip }] } }, cfg), 'string');
  assert.equal(solveKey({ source: { kind: 'zip', file: join(dir, 'gone.zip') } }, cfg), null, 'a capture that is gone has none');
  const rec = { modelDir: join(dir, 'colmap', 'posed_clean'), imagesDir: join(dir, 'dataset', 'images'), stats: { images: 3, points: 120, observations: 400, reprojError: 0.57 }, mode: 'ar-poses', undistorted: false };
  assert.equal(await savedSolve(dir, key, 3), null, 'nothing saved yet');
  saveSolve(dir, key, rec, 3);
  const same = async () => ({ images: 3, points: 120 });
  assert.deepEqual(await savedSolve(dir, key, 3, same), { ...rec, reused: true }, 'the solve comes back as it was saved');
  assert.equal(await savedSolve(dir, solveKey({ ...job, usePoses: false }, cfg), 3, same), null, 'not for other settings');
  assert.equal(await savedSolve(dir, key, 4, same), null, 'not for another number of photos');
  assert.equal(await savedSolve(dir, key, 3, async () => ({ images: 3, points: 119 })), null, 'not when the model on disk is no longer the one saved');
  assert.equal(await savedSolve(dir, key, 3, async () => { throw new Error('unreadable'); }), null, 'or can\'t be read');
  writeFileSync(zip, 'zip bytes, changed');
  assert.notEqual(solveKey(job, cfg), key, 'another capture file: another solve');
  writeFileSync(zip, 'zip bytes');
  rmSync(join(dir, 'dataset/images/0003.jpg'));
  assert.equal(await savedSolve(dir, key, 3, same), null, 'not when photos are missing');
  writeFileSync(join(dir, 'dataset/images/0003.jpg'), 'x');
  rmSync(join(dir, 'colmap/posed_clean/points3D.bin'));
  assert.equal(await savedSolve(dir, key, 3, same), null, 'not when the model is incomplete');
  writeFileSync(join(dir, 'colmap/posed_clean/points3D.bin'), 'x');
  writeFileSync(join(dir, 'colmap', 'solve.json'), '\0'.repeat(300)); // what a PC that stopped mid-write can leave
  assert.equal(await savedSolve(dir, key, 3, same), null, 'a spoiled note means solving again');
  passed++;
  console.log('  ok camera solve: kept for the next run of the same capture and settings, and only then');
})();

const { keptShare, libraryFolder } = await import('../station/lib/pipeline.mjs');
test('station: same-minute imports have separate scenes and keep their own share links on retries', () => {
  const library = mkdtempSync(join(tmpdir(), 'same-minute-'));
  const cfg = { dirs: { library } };
  const a = { id: 'a', building: 'Library', room: 'Lobby', created: new Date(2026, 11, 12, 12, 30, 5).getTime() };
  const b = { ...a, id: 'b', created: a.created + 12000 };
  const first = libraryFolder(cfg, a);
  assert.equal(first, join(library, 'Library', 'Lobby', '2026-12-12_1230'));
  writeFileSync(join(first, 'info.json'), JSON.stringify({ jobId: a.id, published: { name: 'link-a' } }));
  const second = libraryFolder(cfg, b);
  assert.notEqual(first, second);
  assert.equal(keptShare(second), null);
  writeFileSync(join(second, 'info.json'), JSON.stringify({ jobId: b.id, published: { name: 'link-b' } }));
  assert.equal(keptShare(libraryFolder(cfg, a)).name, 'link-a');
  assert.equal(keptShare(libraryFolder(cfg, b)).name, 'link-b');
  writeFileSync(join(first, 'info.json'), '{');
  const third = libraryFolder(cfg, { ...a, id: 'c' });
  assert.ok(third !== first && third !== second, 'preserve a folder when ownership is unclear');
  rmSync(first, { recursive: true });
  assert.equal(libraryFolder(cfg, b), second, 'a retry keeps its own folder even when an earlier slot becomes free');
  assert.equal(libraryFolder(cfg, { ...a, building: '..', room: '.' }), join(library, 'Unknown', 'Unknown', '2026-12-12_1230'));
});
(() => {
  // A shared splat processed again stays shared under the same link: the new info.json keeps Share's note.
  // (Outside stairs lost its note this way, and Share would have put a second copy on the site.)
  const dir = mkdtempSync(join(tmpdir(), 'share-'));
  assert.equal(keptShare(dir), null, 'no info.json yet: not shared');
  const note = { name: 'hayden-library-concourse-outside-stairs-2026-12-03', at: '2026-12-03T19:48:03.562Z', commit: '6e1d6a7', pushed: true, bytes: 55057310 };
  writeFileSync(join(dir, 'info.json'), JSON.stringify({ building: 'Hayden Library Concourse', room: 'Outside stairs', published: note }, null, 2));
  assert.deepEqual(keptShare(dir), note, 'the note comes back as Share left it');
  writeFileSync(join(dir, 'info.json'), JSON.stringify({ building: 'Hayden Library Concourse', room: 'Outside stairs' }));
  assert.equal(keptShare(dir), null, 'never shared');
  writeFileSync(join(dir, 'info.json'), JSON.stringify({ published: { at: '2026-12-03T19:48:03.562Z' } }));
  assert.equal(keptShare(dir), null, 'a note without a name is no share');
  writeFileSync(join(dir, 'info.json'), '\0'.repeat(300));
  assert.equal(keptShare(dir), null, 'a spoiled info.json is no share');
  rmSync(dir, { recursive: true, force: true });
  // The job reads the note before it writes the new info.json over the old one.
  const src = readFileSync(new URL('../station/lib/pipeline.mjs', import.meta.url), 'utf8');
  const read = src.indexOf('keptShare(lib)'), write = src.indexOf("writeFileSync(join(lib, 'info.json')");
  assert.ok(read > 0 && write > 0 && read < write, 'a processed splat\'s info.json keeps the share note');
  passed++;
  console.log('  ok sharing: a splat processed again keeps the link it was shared under');
})();

const { writeFileAtomic, readList } = await import('../station/lib/files.mjs');
const { keepAwake, heldAwake } = await import('../station/lib/awake.mjs');
await (async () => {
  const dir = mkdtempSync(join(tmpdir(), 'state-'));
  const f = join(dir, 'jobs.json');
  assert.deepEqual(readList(f), [], 'no job list yet');
  writeFileAtomic(f, JSON.stringify([{ id: 'a' }]));
  writeFileAtomic(f, JSON.stringify([{ id: 'a' }, { id: 'b' }]));
  assert.deepEqual(readList(f).map((j) => j.id), ['a', 'b']);
  assert.deepEqual(readdirSync(dir), ['jobs.json'], 'nothing left beside it');
  // A list a stopped PC spoiled: SplatStation still starts, and the file is kept to look at.
  writeFileSync(f, '[{"id": "a"}, {"id"');
  const bad = [];
  assert.deepEqual(readList(f, (e, kept) => bad.push(kept)), []);
  assert.equal(bad.length, 1);
  assert.match(bad[0], /jobs\.json\.unreadable-\d+$/);
  assert.deepEqual([existsSync(f), existsSync(bad[0])], [false, true]);
  writeFileSync(f, '{"not": "a list"}');
  assert.deepEqual(readList(f), []);
  // Awake while there's work (Windows; elsewhere it does nothing). Asking twice starts one helper.
  const on = await keepAwake(true);
  assert.equal(on, process.platform === 'win32', 'held awake on Windows');
  assert.equal(await keepAwake(true), on);
  assert.equal(heldAwake(), on);
  assert.equal(await keepAwake(false), false);
  assert.equal(heldAwake(), false, 'and let go');
  passed++;
  console.log(`  ok station: the job list survives a PC that stops mid-write; the PC is held awake while there's work${on ? '' : ' (Windows only: not tried here)'}`);
})();

// ---------------------------------------------------------------- club (beta)
// An in-memory stand-in for the club's Supabase project (tools/fake-supabase.mjs) answers for both the
// phone code and the station code; the ASU building list is read from disk instead of over HTTP.
const realFetch = globalThis.fetch;
const fileFetch = async (u, o) => {
  const url = new URL(String(u));
  return url.protocol === 'file:' ? new Response(readFileSync(url)) : realFetch(u, o);
};
const { createFake, FAKE_URL } = await import('../tools/fake-supabase.mjs');
const fake = createFake();
fake.install(globalThis, fileFetch);

const R = await import('../app/js/core/clubrules.js');
test('club rules: light slots, handles, which scans can be sent, and points for an approved scan', () => {
  const at = (hr) => Date.UTC(2026, 10, 3, hr + 7, 30); // Phoenix is UTC-7 all year
  assert.deepEqual([5, 6, 10, 11, 15, 16, 19, 20, 23].map((hr) => R.lightSlot(at(hr))), ['night', 'morning', 'morning', 'afternoon', 'afternoon', 'evening', 'evening', 'night', 'night']);
  assert.equal(R.phoenixDay(Date.UTC(2026, 10, 4, 5, 0)), '2026-11-03', '10 pm in Phoenix is still the 3rd');

  assert.ok(R.validHandle('Desert_Fox1') && !R.validHandle('x') && !R.validHandle('has space') && !R.validHandle('a'.repeat(21)) && !R.validHandle(null));
  const names = R.suggestHandles(40);
  assert.equal(new Set(names).size, 40);
  assert.ok(names.every(R.validHandle), 'every suggested handle is allowed');

  // The club takes full scans graded B or better; points come when it approves the splat made from one.
  assert.deepEqual(['A', 'B', 'C', 'D', 'F', '', null].map(R.canUpload), [true, true, false, false, false, false, false]);
  const S = (o) => R.scoreScan(o).points;
  assert.equal(S({ grade: 'A' }), 30);
  assert.equal(S({ grade: 'B', newArea: 64 }), 20 + 6, '1 point for every 10 m² it adds to the campus map');
  assert.equal(S({ grade: 'A', newArea: 2000 }), 30 + 30, 'up to 30');
  assert.equal(S({ grade: 'A', newArea: 400, rescan: true }), 5, 'a space the map already had as Good: a thank-you');
  assert.equal(S({ grade: 'A', rescan: true, mission: { bonus: 15, title: 'Rescan the lobby' } }), 30 + 15, 'unless a mission asked for it');
  assert.deepEqual(R.scoreScan({ grade: 'B', newArea: 120, mission: { bonus: 10, title: 'Hayden study rooms' } }).parts,
    [['Scan graded B', 20], ['120 m² new on the campus map', 12], ['Mission: Hayden study rooms', 10]]);
  assert.equal(S({ grade: 'C' }), 0);
  assert.ok(R.POINTS_HELP.some((t) => /B or better/.test(t)));
});

const campus = await import('../app/js/data/campus.js');
const asuList = await campus.buildings();
await (async () => {
  const mu = asuList.find((b) => b.code === 'memorial-union');
  assert.ok(asuList.length > 150 && mu, 'ASU building list with the Memorial Union');
  const inside = { lat: mu.c[0], lon: mu.c[1], acc: 8 };
  assert.equal(campus.distanceTo(mu, inside.lat, inside.lon), 0);
  assert.equal((await campus.sureBuilding(inside)).code, 'memorial-union', 'a good fix inside picks the building');
  assert.equal(await campus.sureBuilding({ ...inside, acc: 45 }), null, 'a poor indoor fix only suggests');
  assert.equal((await campus.near({ ...inside, acc: 45 }))[0].b.code, 'memorial-union');
  // 0.001° of latitude is about 110 m: well outside, and too far for a 10 m fix to offer it.
  assert.ok(!(await campus.near({ lat: mu.c[0] + 0.004, lon: mu.c[1], acc: 10 })).some((x) => x.b.code === 'memorial-union'));
  assert.equal((await campus.matchName('Schwada Building')).name, 'Schwada Classroom Office Building');
  assert.equal((await campus.matchName('MU')).code, 'memorial-union', 'by its building code');
  assert.equal(await campus.matchName('Snall'), null);
  assert.equal(campus.placeSlug('2', 'Room 214 (east)'), 'floor-2-room-214-east');
  assert.equal(campus.placeSlug('', ''), 'unsorted');
  const restricted = asuList.filter((b) => b.restricted);
  assert.ok(restricted.length > 20 && restricted.some((b) => b.restricted === 'residence') && restricted.some((b) => b.restricted === 'health'), 'residence halls and health buildings are marked off limits');
  assert.ok(!restricted.some((b) => ['hayden-library', 'memorial-union'].includes(b.code)), 'libraries and unions are open');
  assert.ok(!asuList.find((b) => b.name === 'Flower Child')?.restricted, 'a restaurant is not a children’s centre');
  passed++;
  console.log('  ok campus: GPS picks the building only when sure, typed names match the ASU list, housing and health are off limits');
})();

const crowdApp = await import('../app/js/data/crowd.js');
const clubApp = await import('../app/js/data/club.js');
const crowdStation = await import('../station/lib/crowd.mjs');
crowdApp.CROWD.url = FAKE_URL;
fake.db.invites.set('CLUB-TEST', { code: 'CLUB-TEST', label: 'test', max_uses: 5, uses: 0, active: true });
fake.db.restricted_buildings.set('cereus-hall', { code: 'cereus-hall', reason: 'residence' });

await (async () => {
  // Without joining, nothing can be sent.
  assert.equal(await clubApp.myProfile(), null, 'not a member yet');
  assert.deepEqual(await clubApp.leaderboard('all'), [], 'a stranger sees no leaderboard');
  assert.deepEqual(await clubApp.missions(), [], 'and no missions');
  await assert.rejects(crowdApp.uploadCapture({ id: 'x', engine: 'xr', score: { grade: 'A' } }, [{ name: 'images/0001.jpg', data: 'x', type: 'image/jpeg' }, { name: 'splatscout.json', data: '{}', type: 'application/json' }],
    { buildingCode: 'hayden-library', buildingName: 'Hayden Library', floor: '1', room: 'x' }, { save: async () => {} }), /join the club first/);
  await assert.rejects(clubApp.join('Test_Fox', 'WRONG'), /invite code/);
  await assert.rejects(clubApp.join('x', 'CLUB-TEST'), /3 to 20/);
  const me = await clubApp.join('Test_Fox', ' club-test ');
  assert.equal(me.handle, 'Test_Fox');
  assert.equal(me.consent_version, R.CONSENT_VERSION);
  assert.equal((await clubApp.myProfile({ fresh: true })).handle, 'Test_Fox');
  assert.equal((await clubApp.restrictedCodes()).get('cereus-hall'), 'residence');
  assert.deepEqual((await clubApp.leaderboard('all')).map((r) => r.handle), ['Test_Fox']);
  assert.deepEqual(await clubApp.missions(), []);
  assert.deepEqual(await clubApp.myScans(), [], 'no scans yet');
  passed++;
  console.log('  ok club (phone): nothing is accepted before joining; invite code, handle rules, restricted list, leaderboard');
})();

let phoneScan = null; // the scan this phone sends; the club reviews it further down
await (async () => {
  const photo = (n) => new Blob([new Uint8Array([0xff, 0xd8, n, 0xff, 0xd9])], { type: 'image/jpeg' });
  const files = [
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ name: `images/000${n}.jpg`, data: photo(n), type: 'image/jpeg' })),
    { name: 'splatscout.json', data: JSON.stringify({ capture: { building: 'Schwada Building', room: 'snall' }, frames: [] }), type: 'application/json' },
    { name: 'poses/colmap/sparse/0/cameras.txt', data: '# cameras\n', type: 'text/plain' },
  ];
  const capture = { id: 'c1', engine: 'xr', score: { grade: 'B' }, geo: { lat: 33.42, lon: -111.93, acc: 9 } };
  const tags = { buildingCode: 'schwada-classroom-office-building', buildingName: 'Schwada Classroom Office Building', floor: '1', room: 'Snall', contributor: 'Test_Fox' };
  const save = async () => {};
  // Graded C: the phone doesn't offer to send it, and the database refuses it too.
  await assert.rejects(crowdApp.uploadCapture({ id: 'c3', engine: 'xr', score: { grade: 'C' } }, files, tags, { save }), /refused this upload/, 'a scan graded C');
  // The connection drops part way: the upload stops, and a second try sends only what's missing.
  fake.db.failOnce.add('/images/0005.jpg');
  await assert.rejects(crowdApp.uploadCapture(capture, files, tags, { save }), /0005\.jpg.*simulated/);
  const firstId = capture.upload.id;
  assert.equal(capture.upload.status, 'uploading');
  assert.ok(capture.upload.prefix.startsWith('schwada-classroom-office-building/floor-1-snall/'), capture.upload.prefix);
  const up = await crowdApp.uploadCapture(capture, files, tags, { save });
  assert.equal(up.id, firstId, 'resumed, not started again');
  assert.equal(up.status, 'done');
  const row = fake.db.captures.get(up.id);
  assert.deepEqual([row.status, row.photo_count, row.grade, row.building_name], ['new', 6, 'B', 'Schwada Classroom Office Building']);
  for (const [k, n] of fake.db.posts) assert.equal(n, k.endsWith('0005.jpg') ? 2 : 1, `${k} sent ${n} times`);
  assert.ok(fake.db.files.has(`captures/${up.prefix}/upload.json`), 'file list sent last');
  await assert.rejects(crowdApp.uploadCapture({ id: 'c2', engine: 'xr', score: { grade: 'A' } }, files, { ...tags, buildingCode: 'cereus-hall', buildingName: 'Cereus Hall' }, { save }), /refused this upload/, 'a restricted building');
  // No single photos any more: the database refuses them.
  const single = await crowdApp.api('/rest/v1/photos', { method: 'POST', body: { id: crypto.randomUUID(), taken_at: new Date().toISOString(), building_code: 'hayden-library', building_name: 'Hayden Library', storage_path: 'x', status: 'uploading' } });
  assert.ok(!single.ok, 'a single photo is refused');

  // SplatStation brings it in as a normal SplatScout ZIP, filed under the shared building name. No points yet:
  // they come when the club approves the splat built from it.
  const dir = mkdtempSync(join(tmpdir(), 'crowd-'));
  const c = { url: FAKE_URL, key: 'sb_secret_test' };
  const zip = await crowdStation.importUpload(c, up.id, dir, () => {});
  assert.match(zip, /Schwada_Classroom_Office_Building_Snall_20\d{6}_club-/);
  assert.equal((await listZip(zip)).length, files.length);
  const m = JSON.parse(await readZipText(zip, 'splatscout.json'));
  assert.equal(m.capture.building, 'Schwada Classroom Office Building');
  assert.equal(m.capture.typedBuilding, 'Schwada Building');
  assert.deepEqual([m.club.id, m.club.buildingCode, m.club.contributor, m.club.grade], [up.id, 'schwada-classroom-office-building', 'Test_Fox', 'B']);
  assert.deepEqual([fake.db.captures.get(up.id).status, fake.db.captures.get(up.id).points], ['processed', 0]);
  assert.deepEqual((await clubApp.leaderboard('all'))[0], { handle: 'Test_Fox', points: 0, photos: 0, scans: 0 });
  assert.deepEqual((await clubApp.myScans()).map((s) => [s.status, s.grade, s.review_note]), [['processed', 'B', null]], 'the member sees it being built and reviewed');
  assert.match(crowdStation.crowdConfig(dir).error, /crowd\.json/);
  phoneScan = up.id;
  passed++;
  console.log('  ok club scans: members only, graded B or better, resume after a dropped connection, no single photos, SplatStation imports a normal ZIP (no points yet)');
})();

{
  // A big scan: its depth points outgrow the bucket's 20 MB a file as COLMAP text. SplatStation doesn't read
  // them there, so the club copy keeps only the header; points.ply goes when it fits; anything else too big stops it.
  const big = 'x'.repeat(crowdApp.FILE_LIMIT + 1);
  const head = '# 3D point list with one line of data per point:\n#   POINT3D_ID, X, Y, Z, R, G, B, ERROR, TRACK[] as (IMAGE_ID, POINT2D_IDX)\n';
  const pts = head + Array.from({ length: 500000 }, (_, i) => `${i + 1} 1.234567 -0.234567 2.345678 120 130 140 0`).join('\n') + '\n';
  assert.ok(pts.length > crowdApp.FILE_LIMIT, 'the test list is over the limit');
  const files = [
    { name: 'images/0001.jpg', data: new Blob([new Uint8Array(10)]), type: 'image/jpeg' },
    { name: 'poses/colmap/sparse/0/images.txt', data: '# images\n1 1 0 0 0 0 0 0 1 0001.jpg\n\n', type: 'text/plain' },
    { name: 'poses/colmap/sparse/0/points3D.txt', data: pts, type: 'text/plain' },
    { name: 'poses/parts/2/colmap/sparse/0/points3D.txt', data: head, type: 'text/plain' },
    { name: 'poses/points.ply', data: new Uint8Array(1000), type: 'application/octet-stream' },
  ];
  const out = crowdApp.forClub(files);
  assert.deepEqual(out.map((f) => f.name), files.map((f) => f.name), 'every file still goes');
  const p3 = out[2].data;
  assert.ok(p3.startsWith(head) && p3.split('\n').every((l) => !l || l.startsWith('#')), 'points3D.txt keeps its header, no points');
  assert.equal(out[1].data, files[1].data, 'the poses go as they are');
  assert.equal(out[4].data.length, 1000, 'points.ply goes when it fits');
  const tooBigPly = crowdApp.forClub([files[0], { name: 'poses/points.ply', data: { size: crowdApp.FILE_LIMIT + 1 } }]);
  assert.deepEqual(tooBigPly.map((f) => f.name), ['images/0001.jpg'], 'points.ply over the limit is left out');
  assert.throws(() => crowdApp.forClub([{ name: 'images/0002.jpg', data: big }]), /images\/0002\.jpg is 20\.0 MB; the club takes files up to 20\.0 MB/);
  passed++;
  console.log('  ok club uploads of a big scan: no depth points in points3D.txt (they are in points.ply), files over the limit named before sending');
}

const clubSt = await import('../station/lib/club.mjs');
const clubApi = await import('../station/lib/clubapi.mjs');
const campusLib = await import('../station/lib/campus.mjs');
await (async () => {
  // SplatStation's side: members' scans with what this PC made of them, and the review of their splats.
  const dir = mkdtempSync(join(tmpdir(), 'clubpc-'));
  const cfg = { workDir: dir, dirs: { library: join(dir, 'library'), inbox: join(dir, 'inbox'), jobs: join(dir, 'jobs') } };
  for (const d of Object.values(cfg.dirs)) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, 'crowd.json'), JSON.stringify({ url: FAKE_URL, secretKey: 'sb_secret_test' }));
  const c = { url: FAKE_URL, key: 'sb_secret_test' };
  const buildings = clubApi.buildings();
  const U = '00000000-0000-4000-8000-0000000000e1', U2 = '00000000-0000-4000-8000-0000000000e2';
  for (const [id, handle] of [[U, 'Scan_Hawk'], [U2, 'Scan_Owl']]) fake.db.profiles.set(id, { user_id: id, handle, banned: false, created_at: new Date().toISOString() });
  const S1 = 'ce000000-0000-4000-8000-000000000001', S2 = 'ce000000-0000-4000-8000-000000000002', S3 = 'ce000000-0000-4000-8000-000000000003';
  const scan = (id, o) => fake.db.captures.set(id, { id, user_id: U, created_at: new Date(Date.now() - 864e5).toISOString(), building_code: 'hayden-library', building_name: 'Hayden Library', floor: '2', room: 'Study room 3',
    storage_prefix: `hayden-library/floor-2-study-room-3/${id}`, photo_count: 240, grade: 'A', status: 'processed', points: 0, reviewed_at: null, review_note: null, contributor: 'Scan_Hawk', lat: 33.4189, lon: -111.9346, gps_accuracy_m: 9, ...o });
  scan(S1, {});
  scan(S2, { user_id: U2, contributor: 'Scan_Owl', room: 'Reading room', storage_prefix: `hayden-library/floor-2-reading-room/${S2}`, grade: 'B' });
  scan(S3, { status: 'new', floor: '1', room: 'Main lobby', storage_prefix: `hayden-library/floor-1-main-lobby/${S3}` });
  // The splats built from the first two: in metres (lined up with the phone's AR), with their scan outlines.
  const lib = [];
  const splat = (id, room, stamp, w, contributor) => {
    const path = `Hayden Library/${room}/${stamp}`;
    mkdirSync(join(cfg.dirs.library, path), { recursive: true });
    writeFileSync(join(cfg.dirs.library, path, 'info.json'), JSON.stringify({ building: 'Hayden Library', room, level: '2', created: new Date().toISOString(), photos: 240, placed: 240,
      colmap: { mode: 'sfm-ar', reprojError: 0.5 }, training: { preset: 'standard' }, capture: { grade: 'A', score: 92 }, club: { id, buildingCode: 'hayden-library', contributor, grade: 'A' },
      crop: { areas: [{ poly: [[0, 0], [w, 0], [w, 4], [0, 4]] }] } }));
    lib.push({ path, building: 'Hayden Library', room, stamp });
  };
  splat(S1, 'Study room 3', '2026-11-07_1000', 6, 'Scan_Hawk'); // 24 m²
  splat(S2, 'Reading room', '2026-11-07_1100', 100, 'Scan_Owl'); // 400 m²
  const library = () => lib.map((it) => ({ ...it, info: JSON.parse(readFileSync(join(cfg.dirs.library, it.path, 'info.json'), 'utf8')) }));
  let published = 0;
  const api = async (path, post) => {
    let out = null;
    await clubApi.handleClub({ req: { socket: { remoteAddress: '127.0.0.1' }, method: post ? 'POST' : 'GET' }, res: {}, path, cfg, readBody: async () => post || {},
      sendJson: (res, body, code = 200) => (out = { code, body }), say() {}, scanInbox() {},
      library, jobs: () => [], campus: (cc) => campusLib.campusData({ club: cc, library: library(), jobs: [], buildings, workDir: dir, jobsDir: cfg.dirs.jobs }), onCampusChanged: () => published++ });
    return out;
  };
  const studyMission = await clubSt.createMission(c, { title: 'Scan the Hayden study rooms', building_code: 'hayden-library', room: 'study room 3', bonus: 15 });
  fake.db.missions.get(studyMission.id).created_at = new Date(Date.now() - 2 * 864e5).toISOString();

  // The review list: each scan with what this PC made of it, and what approving it would earn.
  let r = await api('/api/club/scans');
  const by = (id) => r.body.scans.find((x) => x.id === id);
  assert.deepEqual([by(S1).handle, by(S1).splat.path, by(S3).splat, by(S3).award], ['Scan_Hawk', 'Hayden Library/Study room 3/2026-11-07_1000', null, null]);
  assert.equal(by(S1).award.points, 30 + 2 + 15, 'grade A, 24 m² new on the map, and the study-room mission');
  assert.deepEqual([by(S1).award.facts.newArea, by(S1).award.facts.rescan, by(S1).award.facts.score], [24, false, 92]);
  assert.equal(by(S2).award.points, 20 + 30, 'grade B, and 400 m² new (30 at most)');

  // Approve: the member gets the points, and the splat goes on the campus map.
  r = await api('/api/club/scan', { op: 'approve', id: S1 });
  assert.deepEqual([r.code, r.body.points], [200, 47]);
  assert.deepEqual([fake.db.captures.get(S1).status, fake.db.captures.get(S1).points], ['approved', 47]);
  assert.deepEqual([library()[0].info.review.status, library()[0].info.review.points], ['approved', 47]);
  assert.equal(published, 1, 'members’ phones follow');
  assert.equal((await api('/api/club/scan', { op: 'approve', id: S1 })).code, 409, 'approving twice awards nothing');
  assert.equal((await api('/api/club/scan', { op: 'approve', id: S3 })).code, 400, 'a scan whose splat isn’t built yet');
  assert.equal((await api('/api/club/scan', { op: 'approve', id: 'not-an-id' })).code, 400);
  // Not approved: no points, the member is told why, and the splat stays off the map.
  r = await api('/api/club/scan', { op: 'reject', id: S2, note: 'A person is in the scan' });
  assert.equal(r.code, 200);
  assert.deepEqual([fake.db.captures.get(S2).status, fake.db.captures.get(S2).review_note, fake.db.captures.get(S2).points], ['rejected', 'A person is in the scan', 0]);
  assert.equal(library()[1].info.review.status, 'rejected');
  // The phone's own scan from above, turned down before it was built: its owner reads why.
  await api('/api/club/scan', { op: 'reject', id: phoneScan, note: 'Too blurry or patchy' });
  assert.deepEqual((await clubApp.myScans()).map((s) => [s.status, s.review_note]), [['rejected', 'Too blurry or patchy']]);
  const board = await clubApp.leaderboard('all');
  assert.deepEqual(board.find((x) => x.handle === 'Scan_Hawk'), { handle: 'Scan_Hawk', points: 47, photos: 0, scans: 1 });
  assert.deepEqual(board.find((x) => x.handle === 'Scan_Owl'), { handle: 'Scan_Owl', points: 0, photos: 0, scans: 0 });
  assert.equal((await clubApp.missions()).find((m) => m.id === studyMission.id).done, 1, 'the mission counts the approved scan of its space');
  // Delete a scan from the cloud (its files and its row).
  assert.equal((await api('/api/club/scan', { op: 'delete', id: S3 })).code, 200);
  assert.ok(!fake.db.captures.has(S3));

  // The campus map counts the approved splat; the one not approved stays off it.
  const d = await campusLib.campusData({ club: c, library: library(), jobs: [], buildings, workDir: dir });
  const study = d.spaces.find((x) => x.room === 'Study room 3');
  assert.deepEqual([study.onMap, study.waiting, study.area, study.areaSource, study.score, study.contributors.map((x) => x.handle)], [1, 0, 24, 'measured', 92, ['Scan_Hawk']]);
  assert.ok(!d.spaces.some((x) => x.room === 'Reading room'), 'a splat not approved stays off the map');

  // -- missions, invites, members, restricted places
  await assert.rejects(clubSt.createMission(c, { title: 'x' }), /3 to 80/);
  const mission = await clubSt.createMission(c, { title: 'Hayden lobby at night', building_code: 'hayden-library', light: 'night', bonus: 99, wanted: -5 });
  assert.deepEqual([mission.bonus, mission.wanted, mission.light, mission.active], [50, 1, 'night', true], 'values are kept in range');
  await clubSt.updateMission(c, mission.id, { active: false });
  assert.equal(fake.db.missions.get(mission.id).active, false);
  await clubSt.deleteMission(c, mission.id);
  assert.ok(!fake.db.missions.has(mission.id));

  const inv = await clubSt.createInvite(c, { label: 'Robotics club', max_uses: 3 });
  assert.match(inv.code, /^CLUB-[A-HJ-NP-Z2-9]{6}$/);
  assert.equal(fake.db.invites.get(inv.code).max_uses, 3);
  await clubSt.setInviteActive(c, inv.code, false);
  assert.equal(fake.db.invites.get(inv.code).active, false);

  const members = await clubSt.listMembers(c);
  assert.deepEqual(['points', 'scans'].map((k) => members.find((x) => x.handle === 'Scan_Hawk')[k]), [47, 1]);
  await assert.rejects(clubSt.setMember(c, U2, { handle: 'bad handle' }), /3 to 20/);
  await clubSt.setMember(c, U2, { handle: 'Solar_Hawk2', banned: true });
  assert.deepEqual([fake.db.profiles.get(U2).handle, fake.db.profiles.get(U2).banned], ['Solar_Hawk2', true]);
  const purged = await clubSt.purgeMember(c, cfg, U2);
  assert.ok(purged.scans === 1 && !fake.db.profiles.has(U2) && ![...fake.db.captures.values()].some((x) => x.user_id === U2), JSON.stringify(purged));

  const flagged = [...buildings.values()].filter((b) => b.restricted).length;
  fake.db.restricted_buildings.clear();
  assert.equal(await clubSt.syncRestricted(c, buildings), flagged);
  assert.equal(fake.db.restricted_buildings.size, flagged);
  assert.ok(fake.db.restricted_buildings.has('cereus-hall'));
  await clubSt.setRestricted(c, 'hayden-library', 'lab');
  assert.equal(fake.db.restricted_buildings.get('hayden-library').reason, 'lab');
  await clubSt.setRestricted(c, 'hayden-library', null);
  assert.ok(!fake.db.restricted_buildings.has('hayden-library'));

  // -- only this PC may use the club tools
  assert.ok(clubApi.isLocal({ socket: { remoteAddress: '::ffff:127.0.0.1' } }) && clubApi.isLocal({ socket: { remoteAddress: '::1' } }));
  assert.ok(!clubApi.isLocal({ socket: { remoteAddress: '203.0.113.7' } }), 'another device on the network');
  const own = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (own) assert.ok(clubApi.isLocal({ socket: { remoteAddress: own.address } }), 'this PC’s own network address (the dashboard opened by its Wi-Fi address)');
  let answer = null;
  await clubApi.handleClub({ req: { socket: { remoteAddress: '203.0.113.7' }, method: 'GET' }, res: {}, path: '/api/club/scans', cfg, readBody: async () => ({}), sendJson: (res, body, code) => (answer = [code, body]), say() {}, scanInbox() {} });
  assert.equal(answer[0], 403, 'a phone on the Wi-Fi is refused');
  passed++;
  console.log('  ok club (PC): scans with what this PC made of them, approve (points, mission bonus, campus map) or not (the member reads why), missions, invites, members, restricted places');
})();


await (async () => {
  // The scan archive (C:\\splats on the club PC): every capture kept for good, by building, to back up. With it, a
  // reviewed scan can be freed from the club's cloud and a job deleted from History without losing the photos.
  const A = await import('../station/lib/archive.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'archive-')), arch = join(dir, 'splats');
  mkdirSync(join(dir, 'jobs', 'j1', 'source'), { recursive: true });
  const zip = join(dir, 'jobs', 'j1', 'source', 'Hayden_Library_Tezt7_20261130_club-e28e6731.zip');
  writeFileSync(zip, 'zip bytes');
  assert.equal(A.archiveFolder('Hayden Library: "East"'), 'Hayden Library_ _East_', 'no characters Windows refuses');
  assert.equal(A.archiveFolder(''), 'Unsorted');
  const r = A.archiveFile(arch, zip, 'Hayden Library');
  assert.equal(r.path, join(arch, 'Hayden Library', 'Hayden_Library_Tezt7_20261130_club-e28e6731.zip'));
  assert.ok(r.how === 'linked' || r.how === 'copied', r.how);
  assert.equal(A.archiveFile(arch, zip, 'Hayden Library').how, 'there', 'kept already: nothing to do');
  // The job is deleted: the archive's copy stays, whole.
  rmSync(join(dir, 'jobs', 'j1'), { recursive: true });
  assert.equal(readFileSync(r.path, 'utf8'), 'zip bytes');
  // Another capture with the same name but other bytes is kept beside it, not over it.
  mkdirSync(join(dir, 'jobs', 'j2', 'source'), { recursive: true });
  const other = join(dir, 'jobs', 'j2', 'source', 'Hayden_Library_Tezt7_20261130_club-e28e6731.zip');
  writeFileSync(other, 'other bytes');
  assert.equal(A.archiveFile(arch, other, 'Hayden Library').path, join(arch, 'Hayden Library', 'Hayden_Library_Tezt7_20261130_club-e28e6731_2.zip'));
  assert.equal(readFileSync(r.path, 'utf8'), 'zip bytes', 'the first one untouched');
  assert.throws(() => A.archiveFile(arch, join(dir, 'notes.txt'), 'Hayden Library'), /Not a capture/);
  // Every job's capture at once (the ones from before the archive): merges are other jobs' captures, so skipped.
  mkdirSync(join(dir, 'jobs', 'j3', 'source'), { recursive: true });
  const video = join(dir, 'jobs', 'j3', 'source', 'Lobby walk.mp4');
  // A merge's own copy of j2's capture, named as merges name them.
  mkdirSync(join(dir, 'jobs', 'j4', 'source'), { recursive: true });
  const merged = join(dir, 'jobs', 'j4', 'source', '1_Hayden_Library_Tezt7_20261130_club-e28e6731.zip');
  writeFileSync(merged, 'other bytes');
  writeFileSync(video, 'video bytes');
  const jobs = [
    { id: 'j2', building: 'Hayden Library', source: { kind: 'zip', file: other } },
    { id: 'j3', building: 'Memorial Union', source: { kind: 'video', file: video } },
    { id: 'j4', building: 'Hayden Library', source: { kind: 'merge', parts: [{ kind: 'zip', file: merged }] } },
    { id: 'j5', building: 'Gone', source: { kind: 'zip', file: join(dir, 'jobs', 'j5', 'gone.zip') } },
  ];
  const all = A.archiveJobs(arch, jobs);
  assert.deepEqual([all.linked + all.copied, all.there, all.failed.length], [1, 2, 0], `the video goes in; j2 and the merge's copy of it are in already: ${JSON.stringify(all)}`);
  assert.deepEqual(A.archiveList(arch).map((x) => [x.building, x.name]).sort(), [['Hayden Library', 'Hayden_Library_Tezt7_20261130_club-e28e6731.zip'], ['Hayden Library', 'Hayden_Library_Tezt7_20261130_club-e28e6731_2.zip'], ['Memorial Union', 'Lobby walk.mp4']]);
  assert.deepEqual(A.archiveStats(arch), { dir: arch, count: 3, bytes: 9 + 11 + 11 });
  assert.deepEqual(A.archiveStats(join(dir, 'nowhere')), { dir: join(dir, 'nowhere'), count: 0, bytes: 0 });
  // A copy across drives is checked byte for byte before it counts.
  assert.ok(A.sameFile(other, A.archiveList(arch).find((x) => x.name.endsWith('_2.zip')).path) && !A.sameFile(zip.replace('j1', 'j2'), r.path));
  passed++;
  console.log('  ok scan archive: every capture kept by building (hard-linked or checked copies), outliving its job; the club page names it as this PC\'s copy');
})();

// ---------------------------------------------------------------- club: room in the cloud
// A scan's files stay in the club's cloud storage after SplatStation imports it (the free plan has about 1 GB).
// The Club page says how full it is, and frees a reviewed scan's copy there when the reviewer asks: the files
// go, the row stays, and with it the member's points and their entry in My scans.
await (async () => {
  const c = { url: FAKE_URL, key: 'sb_secret_test' };
  const dir = mkdtempSync(join(tmpdir(), 'clubcloud-'));
  const cfg = { workDir: dir, dirs: { library: join(dir, 'library'), inbox: join(dir, 'inbox'), jobs: join(dir, 'jobs') } };
  for (const d of Object.values(cfg.dirs)) mkdirSync(d, { recursive: true });
  writeFileSync(join(dir, 'crowd.json'), JSON.stringify({ url: FAKE_URL, secretKey: 'sb_secret_test' }));
  let jobs = [];
  const said = [];
  const api = async (path, post) => {
    let out = null;
    const url = new URL('http://localhost' + path);
    await clubApi.handleClub({ req: { socket: { remoteAddress: '127.0.0.1' }, method: post ? 'POST' : 'GET' }, res: {}, path: url.pathname, url, cfg, readBody: async () => post || {},
      sendJson: (res, body, code = 200) => (out = { code, body }), say: (t) => said.push(t), scanInbox() {}, library: () => [], jobs: () => jobs, campus: async () => null, onCampusChanged() {} });
    return out;
  };
  const leaf = (p) => p.split(/[\\/]/).pop();
  const inCloud = (prefix) => [...fake.db.files].filter(([k]) => k.startsWith(`captures/${prefix}/`));
  const bytesOf = (prefix) => inCloud(prefix).reduce((s, [, d]) => s + d.length, 0);

  // This phone (Test_Fox) sends a scan: five photos, its manifest, and pose files two and five folders down.
  const files = [
    ...[1, 2, 3, 4, 5].map((n) => ({ name: `images/000${n}.jpg`, data: new Blob([new Uint8Array(1000 * n).fill(n)], { type: 'image/jpeg' }), type: 'image/jpeg' })),
    { name: 'splatscout.json', data: JSON.stringify({ capture: { building: 'Hayden Library', room: 'Room 105' }, frames: [] }), type: 'application/json' },
    { name: 'poses/colmap/sparse/0/cameras.txt', data: '# cameras\n', type: 'text/plain' },
    { name: 'poses/parts/2/colmap/sparse/0/images.txt', data: '# images\n', type: 'text/plain' },
  ];
  const capture = { id: 'cloud-1', engine: 'xr', score: { grade: 'A' } };
  const up = await crowdApp.uploadCapture(capture, files, { buildingCode: 'hayden-library', buildingName: 'Hayden Library', floor: '1', room: 'Room 105', contributor: 'Test_Fox' }, { save: async () => {} });
  const own = 15000 + files.slice(5).reduce((s, f) => s + f.data.length, 0) + fake.db.files.get(`captures/${up.prefix}/upload.json`).length;
  const N = files.length + 1; // and the file list, upload.json
  assert.equal(bytesOf(up.prefix), own);
  const other = fake.db.captures.get(phoneScan).storage_prefix; // the scan this phone sent earlier (not approved)
  const hawk = [...fake.db.captures.values()].find((x) => x.contributor === 'Scan_Hawk'); // a row with no files

  // -- how full the cloud storage is: every scan's folder listed (sub-folders too) and added up
  const before = await crowdStation.cloudUsage(c);
  assert.deepEqual(before.scans[up.id], { bytes: own, files: N });
  assert.deepEqual(before.scans[phoneScan], { bytes: bytesOf(other), files: 9 });
  assert.deepEqual(before.scans[hawk.id], { bytes: 0, files: 0 }, 'a scan with nothing in the cloud');
  assert.deepEqual([before.bytes, before.files, before.limit], [own + bytesOf(other), N + 9, 1024 * 1048576], 'against about 1 GB');
  // The server gives a folder's entries a page at a time (a 1,026-photo scan needs two): a small page finds the same files.
  const whole = await crowdStation.listFiles(c, up.prefix);
  assert.deepEqual(whole.map((f) => f.name.slice(up.prefix.length + 1)).sort(), [...files.map((f) => f.name), 'upload.json'].sort());
  assert.deepEqual(await crowdStation.listFiles(c, up.prefix, 2), whole, 'two entries at a time');
  assert.deepEqual(await crowdStation.listFiles(c, `${up.prefix}-gone`), [], 'a folder that isn’t there');
  // Each finished scan's folder is listed once and remembered; asked afresh, they are listed again.
  let listed = fake.db.lists;
  assert.deepEqual(await crowdStation.cloudUsage(c), before);
  assert.equal(fake.db.lists, listed, 'nothing listed twice');
  assert.deepEqual((await api('/api/club/storage')).body, before);
  assert.equal(fake.db.lists, listed);
  assert.deepEqual((await api('/api/club/storage?fresh=1')).body, before);
  assert.ok(fake.db.lists > listed, 'measured again when asked');
  // A scan still being sent counts too, and is measured each time (it grows).
  const G = 'c10d0000-0000-4000-8000-000000000001', gp = `hayden-library/floor-1-room-106/${G}`;
  fake.db.captures.set(G, { ...fake.db.captures.get(up.id), id: G, room: 'Room 106', storage_prefix: gp, status: 'uploading' });
  fake.db.files.set(`captures/${gp}/images/0001.jpg`, new Uint8Array(700));
  assert.deepEqual((await crowdStation.cloudUsage(c)).scans[G], { bytes: 700, files: 1 });
  fake.db.files.set(`captures/${gp}/images/0002.jpg`, new Uint8Array(300));
  let use = await crowdStation.cloudUsage(c);
  assert.deepEqual([use.scans[G], use.bytes], [{ bytes: 1000, files: 2 }, before.bytes + 1000]);
  // Deleting a scan (its files and its row) takes it out of the figure.
  await crowdStation.deleteUpload(c, G);
  assert.deepEqual([inCloud(gp).length, fake.db.captures.has(G)], [0, false]);
  assert.deepEqual(await crowdStation.cloudUsage(c), before);
  passed++;
  console.log('  ok club storage: how much the scans take in the cloud against about 1 GB (sub-folders, a page at a time, a scan still being sent), each scan measured once');

  // -- freeing a scan's cloud copy: only once it is reviewed
  await assert.rejects(crowdStation.freeUpload(c, up.id), /Review this scan first/);
  let r = await api('/api/club/scan', { op: 'free', id: up.id });
  assert.deepEqual([r.code, bytesOf(up.prefix)], [409, own], 'a scan not imported yet keeps its files');
  // SplatStation imports it: this PC's own copy is the ZIP, in the inbox and then in its job's folder.
  const zip = await crowdStation.importUpload(c, up.id, cfg.dirs.inbox);
  const scanRow = async (id) => (await api('/api/club/scans')).body.scans.find((x) => x.id === id);
  assert.deepEqual((await scanRow(up.id)).zip, { name: leaf(zip), in: 'inbox' });
  mkdirSync(join(cfg.dirs.jobs, 'j1', 'source'), { recursive: true });
  const kept = join(cfg.dirs.jobs, 'j1', 'source', leaf(zip));
  fsx.renameSync(zip, kept);
  jobs = [{ id: 'j1', status: 'done', source: { kind: 'zip', file: kept, name: leaf(kept) } }];
  assert.deepEqual((await scanRow(up.id)).zip, { name: leaf(kept), in: 'job' });
  assert.equal((await scanRow(phoneScan)).zip, null, 'a scan this PC never imported');
  assert.equal((await api('/api/club/scan', { op: 'free', id: up.id })).code, 409, 'imported, but not reviewed yet');
  // The club approves it: 36 points for Test_Fox.
  await clubSt.approveScan(c, up.id, 36);
  const boards = async () => [await clubApp.leaderboard('all'), await clubApp.leaderboard('week')];
  const boardBefore = await boards(), mineBefore = await clubApp.myScans();
  assert.deepEqual(boardBefore[0].find((x) => x.handle === 'Test_Fox'), { handle: 'Test_Fox', points: 36, photos: 0, scans: 1 });
  assert.deepEqual(mineBefore.map((s) => [s.id, s.status, s.points, s.review_note]), [[up.id, 'approved', 36, null], [phoneScan, 'rejected', 0, 'Too blurry or patchy']]);

  // Free cloud copy: the files go; the row, the points, the leaderboard and My scans stay as they were.
  listed = fake.db.lists;
  r = await api('/api/club/scan', { op: 'free', id: up.id });
  assert.deepEqual([r.code, r.body], [200, { ok: true, bytes: own, files: N }]);
  assert.equal(inCloud(up.prefix).length, 0, 'its files are gone from the cloud');
  assert.deepEqual([fake.db.captures.get(up.id).status, fake.db.captures.get(up.id).points], ['approved', 36], 'its row and points are kept');
  assert.deepEqual(await boards(), boardBefore, 'the leaderboard is unchanged');
  assert.deepEqual(await clubApp.myScans(), mineBefore, 'and so is My scans on the phone');
  assert.equal(inCloud(other).length, 9, 'another scan’s files are left alone');
  assert.ok(said.some((t) => /freed the cloud copy/.test(t) && /Hayden Library · Room 105/.test(t) && /its 36 points/.test(t)), said.join(' / '));
  listed = fake.db.lists;
  use = await crowdStation.cloudUsage(c);
  assert.deepEqual([use.scans[up.id], use.bytes, fake.db.lists], [{ bytes: 0, files: 0 }, before.bytes - own, listed], 'the figure follows, without listing anything again');
  assert.ok(existsSync(kept) && (await scanRow(up.id)).zip.in === 'job', 'this PC’s ZIP is still in its job’s folder');
  // The ZIP also counts when it is one part of a merge; once its jobs are deleted, the page is told there is none.
  jobs = [{ id: 'j2', status: 'done', source: { kind: 'merge', parts: [{ kind: 'zip', file: join(dir, 'other.zip') }, { kind: 'zip', file: kept }] } }];
  assert.deepEqual((await scanRow(up.id)).zip, { name: leaf(kept), in: 'job' });
  jobs = [];
  assert.equal((await scanRow(up.id)).zip, null);
  // Kept in the scan archive, though, the ZIP outlives its job: that copy is the one named (with the folder).
  cfg.dirs.archive = join(dir, 'splats');
  const { archiveFile } = await import('../station/lib/archive.mjs');
  const archived = archiveFile(cfg.dirs.archive, kept, 'Hayden Library').path;
  jobs = [{ id: 'j1', status: 'done', source: { kind: 'zip', file: kept, name: leaf(kept) } }];
  assert.deepEqual((await scanRow(up.id)).zip, { name: leaf(kept), in: 'archive', dir: cfg.dirs.archive }, 'the archive is named before the job');
  jobs = [];
  fsx.rmSync(kept);
  assert.ok(existsSync(archived), 'deleting the job\'s file leaves the archive\'s');
  assert.deepEqual((await scanRow(up.id)).zip, { name: leaf(kept), in: 'archive', dir: cfg.dirs.archive });
  fsx.renameSync(archived, kept); // as it was, for what follows
  delete cfg.dirs.archive;
  // A ZIP only counts when its manifest names this scan: another scan's can carry the same eight characters in its name.
  const alike = new ZipWriter();
  await alike.add('x/splatscout.json', JSON.stringify({ capture: {}, club: { id: `${up.id.slice(0, 8)}-0000-4000-8000-00000000abcd` } }));
  const twin = join(cfg.dirs.jobs, 'j1', 'source', `Another_scan_club-${up.id.slice(0, 8)}.zip`);
  writeFileSync(twin, Buffer.from(await alike.finish().arrayBuffer()));
  jobs = [{ id: 'j3', status: 'done', source: { kind: 'zip', file: twin, name: leaf(twin) } }];
  assert.equal((await scanRow(up.id)).zip, null, 'a look-alike name is not this scan’s ZIP');
  jobs = [];

  // Import again is refused, saying why (the storage itself only says "Object not found"), and writes nothing.
  await assert.rejects(crowdStation.importUpload(c, up.id, cfg.dirs.inbox), /cloud copy was freed.*can’t be imported again/);
  r = await api('/api/club/scan', { op: 'import', id: up.id });
  assert.equal(r.code, 410);
  assert.match(r.body.error, /no files in the club’s cloud storage any more \(its cloud copy was freed\)/);
  assert.deepEqual([readdirSync(cfg.dirs.inbox), fake.db.captures.get(up.id).status], [[], 'approved']);
  // Freeing it again finds nothing to free.
  assert.deepEqual((await api('/api/club/scan', { op: 'free', id: up.id })).body, { ok: true, bytes: 0, files: 0 });
  // A copy freed only in part (it stopped part way) says so when imported, and freeing it again removes the rest.
  fake.db.files.set(`captures/${up.prefix}/images/0003.jpg`, new Uint8Array(10));
  await assert.rejects(crowdStation.importUpload(c, up.id, cfg.dirs.inbox), /isn’t whole \(its file list is gone and 1 file is left/);
  assert.deepEqual(await crowdStation.freeUpload(c, up.id), { bytes: 10, files: 1 });
  assert.equal(inCloud(up.prefix).length, 0);
  // A scan that wasn't approved can be freed too: its owner still reads why it was turned down.
  r = await api('/api/club/scan', { op: 'free', id: phoneScan });
  assert.deepEqual([r.code, r.body.files, inCloud(other).length], [200, 9, 0]);
  assert.deepEqual([fake.db.captures.get(phoneScan).status, fake.db.captures.get(phoneScan).review_note], ['rejected', 'Too blurry or patchy']);
  assert.deepEqual(await clubApp.myScans(), mineBefore);
  assert.equal((await crowdStation.cloudUsage(c, { fresh: true })).bytes, 0, 'nothing left in the cloud');
  assert.equal((await api('/api/club/scan', { op: 'free', id: 'ce000000-0000-4000-8000-00000000ffff' })).code, 404, 'a scan that isn’t in the database');
  passed++;
  console.log('  ok club storage: freeing a reviewed scan’s cloud copy (the files go; the row, points, leaderboard and My scans stay), not before its review, Import again says why');

  // -- the phone: "Remove from club database" still works on a scan whose cloud copy the club freed
  await crowdApp.deleteUpload(capture);
  assert.ok(!fake.db.captures.has(up.id), 'its row is gone');
  assert.deepEqual((await clubApp.myScans()).map((s) => s.id), [phoneScan], 'and it left My scans; the other scan is still there');
  assert.deepEqual((await clubApp.leaderboard('all')).find((x) => x.handle === 'Test_Fox'), { handle: 'Test_Fox', points: 0, photos: 0, scans: 0 }, 'removing your own scan gives up its points');
  passed++;
  console.log('  ok club (phone): Remove from club database still works once the scan’s cloud copy was freed');
})();

// ---------------------------------------------------------------- campus view
const CM = await import('../app/js/core/campusmodel.js');
test('campus model: quality bands, the photo-count rule of thumb, scans, builds, sizes and floor area covered', () => {
  assert.deepEqual([0, 24, 25, 49, 50, 74, 75, 89, 90, 100].map((q) => CM.bandOf(q).id), ['none', 'none', 'rough', 'rough', 'fair', 'fair', 'good', 'good', 'excellent', 'excellent']);
  assert.deepEqual(['Main lobby', '2nd floor hallway', 'Room 214', 'Snall', 'Reading room', 'Stairwell B'].map(CM.kindOf), ['large', 'hallway', 'room', 'room', 'large', 'hallway']);
  // How many photos a scan needs: a room is Good at about 125 in one light and Excellent at about 208; bigger spaces need more.
  assert.equal(CM.photosFor(CM.GOOD, 'room'), 125);
  assert.equal(CM.photosFor(CM.EXCELLENT, 'room'), 208);
  assert.ok(CM.photosFor(CM.GOOD, 'large') > CM.photosFor(CM.GOOD, 'hallway') && CM.photosFor(CM.GOOD, 'hallway') > CM.photosFor(CM.GOOD, 'room'));
  assert.ok(CM.photoCurve(19, 'room') <= 15, 'too few photos to place');
  const curve = CM.curvePoints('room');
  assert.ok(curve.every((p, i) => !i || p[1] >= curve[i - 1][1]), 'more photos never hurt');
  const one = CM.photoEstimate({ byLight: { afternoon: 125 } }, 'room');
  assert.deepEqual([one.score, one.dominant, one.share], [75, 'afternoon', 1]);
  const mixed = CM.photoEstimate({ byLight: { afternoon: 60, evening: 60 } }, 'room');
  assert.equal(Math.round(mixed.effective), 75, 'photos in other light count a quarter');
  assert.ok(mixed.score < one.score - 15 && mixed.parts.some(([t, v]) => /mixed/.test(t) && v < 0), 'and mixed light costs points');
  assert.deepEqual(CM.photosNeeded({ room: 'Room 214', photos: { byLight: { evening: 90 } } }), { n: 33, light: 'evening' });

  assert.equal(CM.scanEstimate([{ grade: 'A' }]).score, 87);
  assert.equal(CM.scanEstimate([{ grade: 'C' }, { grade: 'B', score: 85 }]).score, 81, 'the best scan counts');
  const snall = { photos: 1052, placed: 1052, reprojError: 0.58, preset: 'standard', gradeScore: 99 };
  assert.equal(CM.builtEstimate(snall).score, 99, 'a clean build keeps what its scan promised');
  assert.equal(CM.builtEstimate({ ...snall, placed: 526 }).score, 59, 'half the photos placed');
  assert.equal(CM.builtEstimate({ ...snall, reprojError: 2.5 }).score, 59, 'a poor reprojection error');
  assert.equal(CM.builtEstimate({ ...snall, preset: 'quick' }).score, 84, 'quick training');
  assert.equal(CM.builtEstimate({ photos: 120, placed: 120, reprojError: 0.56, preset: 'quick' }).score, 63, 'no scan grade: judged by its photos');
  // Measured quality: PSNR on held-back photos replaces the estimate. Each band starts at a round number of dB.
  assert.deepEqual([13, 20, 23, 26, 29, 32, 40].map((db) => CM.bandOf(CM.psnrScore(db)).id), ['none', 'rough', 'fair', 'good', 'excellent', 'excellent', 'excellent']);
  assert.deepEqual([19.9, 22.9, 25.9, 28.9].map((db) => CM.bandOf(CM.psnrScore(db)).id), ['none', 'rough', 'fair', 'good'], 'just under each threshold');
  assert.deepEqual([CM.psnrScore(24.5), CM.psnrScore(NaN), CM.psnrScore(50)], [62.5, 0, 100]);
  const measuredBuild = CM.builtEstimate({ ...snall, preset: 'quick', reprojError: 2.5, eval: { psnr: 21.7, ssim: 0.7469, views: 20 } });
  assert.deepEqual([measuredBuild.score, measuredBuild.measured], [39, true], 'the measurement wins over the scan’s promise, the preset and the reprojection error');
  assert.match(measuredBuild.parts[0][0], /Measured: PSNR 21\.7 dB on 20 photos held back/);
  assert.equal(CM.builtEstimate({ ...snall, placed: 526, eval: { psnr: 26, ssim: 0.9, views: 44 } }).score, 45, 'photos COLMAP couldn’t place still count against it');
  assert.equal(CM.builtEstimate(snall).measured, false);

  // What would improve a space, now that the club takes full scans only.
  const fresh = CM.spaceEstimate({ room: 'Main lobby' });
  assert.deepEqual([fresh.score, fresh.source, fresh.kind], [0, 'none', 'large']);
  assert.match(fresh.advice[0], /^Not on the map yet: one scan graded B or better/);
  assert.match(CM.spaceEstimate({ room: 'Room 3', scans: [{ grade: 'A' }] }).advice[0], /The scan looks good: process it/);
  assert.match(CM.spaceEstimate({ room: 'Room 2', builds: [{ photos: 60, placed: 40, reprojError: 2, preset: 'quick' }] }).advice[0], /^On the map, but (none|rough|fair|not enough yet)/i);
  const built = CM.spaceEstimate({ room: 'Snall', builds: [snall] });
  assert.deepEqual([built.score, built.source, built.band.id, built.advice], [99, 'built', 'excellent', []]);
  assert.match(CM.spaceEstimate({ room: 'Snall', builds: [{ ...snall, gradeScore: 80 }] }).advice[0], /Good\. A new scan graded A could make it Excellent/);

  // Completion by floor area: footprint × floors (the club's count, else OpenStreetMap's, else 2).
  const hay = CM.floorArea({ levels: 4, area: 5476 });
  assert.deepEqual(hay, { area: 21904, footprint: 5476, floors: 4, set: false, guessed: false, footprintGuessed: false });
  assert.deepEqual(CM.floorArea({ area: 900 }), { area: 1800, footprint: 900, floors: 2, set: false, guessed: true, footprintGuessed: false });
  assert.deepEqual(CM.floorArea({ levels: 4, area: 5476 }, 6), { area: 32856, footprint: 5476, floors: 6, set: true, guessed: false, footprintGuessed: false }, 'the club’s count wins');
  assert.equal(CM.floorArea({}).area, 2 * CM.DEFAULT_FOOTPRINT);
  // One small room, Good, in Hayden Library is a fraction of a percent (it was 1 of 13 planned spaces, 8%).
  const tiny = CM.buildingCoverage([{ score: 80, area: CM.SIZES.small.area, floor: '1' }], hay);
  assert.ok(tiny.completion > 0 && tiny.completion < 0.001, String(tiny.completion));
  assert.equal(CM.pctText(tiny.completion), '<0.1%');
  const cov = CM.buildingCoverage([{ score: 75, area: 400, floor: '1' }, { score: 37.5, area: 60, floor: '1' }, { score: 90, area: 150, floor: '2' }, { score: 0, area: 60, floor: '' }], hay);
  assert.equal(cov.covered, 400 + 30 + 150, 'a space counts in proportion to how close it is to Good');
  assert.deepEqual([cov.good, cov.started], [2, 3]);
  assert.deepEqual(cov.byFloor.map((f) => [f.floor, f.spaces, +(f.share * 100).toFixed(2)]), [['1', 2, 7.85], ['2', 1, 2.74], ['', 1, 0]], 'floor by floor, as a share of the footprint; no floor given goes last');
  assert.equal(CM.buildingCoverage([{ score: 90, area: 5000 }], CM.floorArea({ area: 1000, levels: 1 })).completion, 1, 'never more than all of it');
  assert.deepEqual([0, 0.004, 0.01, 0.049, 0.05, 0.2, 0.5, 1].map((x) => CM.completionBin(x)), [0, 1, 2, 2, 3, 4, 5, 5]);
  assert.equal(CM.completionBin(0, true), 1, 'a scan waiting for review counts as started');
  assert.deepEqual([0, 0.0004, 0.0027, 0.024, 0.24, 1.2].map(CM.pctText), ['0%', '<0.1%', '0.3%', '2.4%', '24%', '100%']);
  assert.equal(CM.SIZES[CM.sizeOf('Main lobby')].area, 400);
  assert.deepEqual(['Main lobby', 'Room 214', 'Study room 3', 'Classroom 101', 'Reading room', 'Ballroom foyer', 'Arizona Ballroom', '2nd floor hallway'].map(CM.sizeOf),
    ['large', 'room', 'small', 'big', 'huge', 'large', 'huge', 'hallway'], 'sizes guessed from names');
  assert.ok(CM.spaceEstimate({ room: 'Room 12', kind: 'large', photos: { byLight: { morning: 125 } } }).score < CM.GOOD, 'a size the club sets changes the photo rule too');
});

await (async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'campus-'));
  const buildings = new Map(asuList.map((b) => [b.code, b]));
  for (const t of ['captures', 'missions']) fake.db[t].clear();
  const U = '00000000-0000-4000-8000-0000000000c1';
  fake.db.profiles.set(U, { user_id: U, handle: 'Map_Tester', banned: false });
  const hl = buildings.get('hayden-library');
  const day3 = Date.UTC(2026, 10, 3, 20, 0); // 1 pm on Nov 3 in Phoenix
  const scan = (id, o) => fake.db.captures.set(id, { id, user_id: U, created_at: new Date(day3).toISOString(), building_code: 'hayden-library', building_name: 'Hayden Library', floor: '1', room: 'Main Lobby',
    photo_count: 400, grade: 'A', status: 'new', points: 0, reviewed_at: null, lat: hl.c[0], lon: hl.c[1], gps_accuracy_m: 9, ...o });
  scan('cv-1', {}); // sent, not on this PC yet
  scan('cv-2', { building_code: 'memorial-union', building_name: 'Memorial Union', floor: '2', room: 'Ballroom foyer', status: 'approved', points: 40, reviewed_at: new Date(day3 + 864e5).toISOString(), lat: null, lon: null });
  scan('cv-3', { status: 'rejected', room: 'Reading room' }); // not approved: left out
  const library = [
    // Your own scan, built on this PC: on the map as it is.
    { path: 'Hayden Library/Main lobby/2026-11-01_1200', building: 'Hayden Library', room: 'Main lobby', stamp: '2026-11-01_1200',
      info: { building: 'Hayden Library', room: 'main lobby', created: new Date(Date.UTC(2026, 10, 1, 19)).toISOString(), photos: 300, placed: 290, colmap: { reprojError: 0.7, mode: 'sfm' }, training: { preset: 'standard', splats: 1e6 }, capture: null } },
    // A member's scan, approved.
    { path: 'Memorial Union/Ballroom foyer/2026-11-04_1000', building: 'Memorial Union', room: 'Ballroom foyer', stamp: '2026-11-04_1000',
      info: { building: 'Memorial Union', room: 'Ballroom foyer', level: '2', created: new Date(Date.UTC(2026, 10, 4, 17)).toISOString(), photos: 400, placed: 400, colmap: { reprojError: 0.6, mode: 'sfm' }, training: { preset: 'standard' }, capture: { grade: 'A', score: 92 }, club: { id: 'cv-2', buildingCode: 'memorial-union', contributor: 'Map_Tester' } } },
    // A member's scan, built and waiting for your review: shown, not counted.
    { path: 'Hayden Library/Study room 3/2026-11-05_1000', building: 'Hayden Library', room: 'Study room 3', stamp: '2026-11-05_1000',
      info: { building: 'Hayden Library', room: 'Study room 3', level: '2', created: new Date(Date.UTC(2026, 10, 5, 17)).toISOString(), photos: 240, placed: 240, colmap: { reprojError: 0.5, mode: 'sfm' }, training: { preset: 'standard' }, capture: { grade: 'A', score: 92 }, club: { id: 'cv-4', buildingCode: 'hayden-library', contributor: 'Map_Tester' } } },
    { path: 'Practice/Demo classroom/2026-10-19_1836', building: 'Practice', room: 'Demo classroom', stamp: '2026-10-19_1836', info: { building: 'Practice', room: 'Demo classroom', photos: 309, placed: 309 } },
  ];
  const jobs = [{ id: 'j1', status: 'waiting', building: 'Old Main', room: 'Main hall', summary: { photos: 140 }, source: { name: 'Old_Main_Main_hall.zip' } }];
  campusLib.saveFloors(workDir, 'hayden-library', 5);
  assert.deepEqual(campusLib.loadSettings(workDir), { since: null, floors: { 'hayden-library': 5 }, sizes: {} });
  assert.throws(() => campusLib.saveSize(workDir, 'x|1|y', 'enormous'), /Unknown size/);

  const club = { url: FAKE_URL, key: 'sb_secret_test' };
  const d = await campusLib.campusData({ club, library, jobs, buildings, workDir });
  assert.deepEqual(d.notes, []);
  assert.equal(d.spaces.filter((x) => x.code === 'hayden-library' && /lobby/i.test(x.room)).length, 1, 'a member’s scan of "Main Lobby" and your splat of "main lobby" are one space');
  const lobby = d.spaces.find((x) => x.code === 'hayden-library' && /lobby/i.test(x.room));
  assert.deepEqual([lobby.onMap, lobby.scans.length, lobby.waiting, lobby.source, lobby.kind], [1, 1, 0, 'built', 'large'], 'your own splat counts; the member’s scan waits');
  assert.ok(lobby.advice.some((a) => /1 scan from members isn’t built yet/.test(a)), lobby.advice.join(' / '));
  const study = d.spaces.find((x) => x.room === 'Study room 3');
  assert.deepEqual([study.onMap, study.waiting, study.score, study.covered], [0, 1, 0, 0], 'built, but waiting for your review: not counted');
  assert.match(study.advice[0], /^1 splat is waiting for your review/);
  const mu = d.spaces.find((x) => x.code === 'memorial-union');
  assert.deepEqual([mu.onMap, mu.score, mu.floor, mu.contributors.map((x) => x.handle)], [1, 92, '2', ['Map_Tester']], 'a member’s approved splat counts');
  assert.ok(!d.spaces.some((x) => x.room === 'Reading room'), 'a scan not approved is left out');
  const om = d.spaces.find((x) => x.code === 'old-main');
  assert.deepEqual([om.jobs.length, om.score], [1, 0], 'a capture waiting on the dashboard shows up, but counts once it’s built');
  assert.deepEqual([d.elsewhere.length, d.elsewhere[0].building], [1, 'Practice']);
  const hayden = d.buildings.find((b) => b.code === 'hayden-library');
  assert.deepEqual([hayden.floorArea.floors, hayden.floorArea.set, hayden.floorArea.area], [5, true, 5476 * 5], 'the club’s own floor count wins');
  assert.deepEqual([lobby.size, lobby.area, lobby.areaSource], ['large', 400, 'typical'], 'a lobby, by its name');
  assert.ok(Math.abs(hayden.completion - 400 / (5476 * 5)) < 1e-9, 'only splats on the map count');
  assert.deepEqual([hayden.onMap, hayden.waiting, hayden.builds], [1, 2, 2], 'the lobby’s scan and the study room’s splat wait for you');
  const tempe = d.campuses.find((x) => x.id === 'Tempe');
  assert.equal(tempe.started, 3);
  assert.ok(tempe.area > 1e6 && tempe.completion > 0 && tempe.completion < 0.001, `${tempe.area} m², ${tempe.completion}`);
  assert.ok(d.buildings.filter((b) => b.restricted).every((b) => b.completion === 0));
  assert.deepEqual(d.points.map((p) => [p.code, p.status]), [['hayden-library', 'new']], 'scans with a GPS reading');
  const day = d.days.find((x) => x.day === '2026-11-03');
  assert.deepEqual([day.scans, day.byLight.afternoon], [2, 2], 'days are Phoenix days');
  assert.equal(d.days.find((x) => x.day === '2026-11-04').approved, 1);
  assert.equal(d.days.find((x) => x.day === '2026-11-01').builds, 1);
  assert.deepEqual([d.totals.scans, d.totals.approved, d.totals.onMap, d.totals.waiting], [1, 1, 2, 1]);
  assert.equal(d.model.kinds.room.good, 125);
  assert.ok(d.model.kinds.room.curve.length > 20);
  // What approving the study room's splat would add: its typical 20 m² (a small room), it wasn't Good before.
  const facts = campusLib.approvalFacts(d, 'Hayden Library/Study room 3/2026-11-05_1000');
  assert.deepEqual([facts.newArea, facts.rescan, facts.build.score], [20, false, 92]);
  assert.equal(campusLib.approvalFacts(d, 'Hayden Library/Main lobby/2026-11-01_1200').rescan, true, 'the lobby is on the map as Good already');

  // A fresh start: only what arrives from then on counts (nothing is deleted), and it can be undone.
  campusLib.setSince(workDir, new Date(Date.UTC(2026, 10, 2)).toISOString());
  const fresh = await campusLib.campusData({ club, library, jobs, buildings, workDir });
  assert.equal(fresh.since, '2026-11-02T00:00:00.000Z');
  assert.deepEqual(fresh.hidden, { scans: 0, builds: 2, jobs: 1 }, 'your Nov 1 splat, the practice one, and a capture with no date');
  const freshLobby = fresh.spaces.find((x) => x.code === 'hayden-library' && /lobby/i.test(x.room));
  assert.deepEqual([freshLobby.onMap, freshLobby.scans.length], [0, 1]);
  assert.equal(fresh.buildings.find((b) => b.code === 'hayden-library').completion, 0);
  campusLib.setSince(workDir, 'now');
  const blank = await campusLib.campusData({ club, library, jobs, buildings, workDir });
  assert.deepEqual([blank.spaces.length, blank.points.length, blank.hidden.scans], [0, 0, 2], 'from now on: a blank map');
  campusLib.setSince(workDir, null);
  assert.equal((await campusLib.campusData({ club: null, library, jobs: [], buildings, workDir })).hidden.builds, 0, 'and back');
  assert.throws(() => campusLib.setSince(workDir, 'not a time'), /isn’t a time/);

  // Sizes: the club's choice (the floor area it counts for, and its photo rule), or a scan's measured floor.
  campusLib.saveSize(workDir, lobby.key, 'huge');
  const sized = (await campusLib.campusData({ club, library, jobs, buildings, workDir })).spaces.find((x) => x.key === lobby.key);
  assert.deepEqual([sized.size, sized.sizeSet, sized.area, sized.areaSource, sized.kind], ['huge', true, 1000, 'set', 'large']);
  campusLib.saveSize(workDir, lobby.key, null);
  assert.deepEqual(campusLib.loadSettings(workDir).sizes, {});
  const rect = { areas: [{ poly: [[0, 0], [6, 0], [6, 4], [0, 4]] }] };
  assert.equal(campusLib.measuredArea({ colmap: { mode: 'sfm-ar' }, crop: rect }), 24, 'lined up with the AR tracking: metres');
  assert.equal(campusLib.measuredArea({ colmap: { mode: 'sfm' }, crop: rect }), null, 'a COLMAP-only solve has no scale');
  // With no outline, the floor measured on the splat (its walk map) counts.
  assert.equal(campusLib.measuredArea({ colmap: { mode: 'ar-poses' }, floor: { area: 47.4, from: 'walk map' } }), 47, 'no outline: the floor measured on the splat');
  assert.equal(campusLib.measuredArea({ colmap: { mode: 'ar-poses' }, crop: rect, floor: { area: 47 } }), 24, 'an outline comes first');
  assert.equal(campusLib.measuredArea({ colmap: { mode: 'sfm' }, floor: { area: 47 } }), null, 'never without metres');
  assert.equal(campusLib.measuredArea({ colmap: { mode: 'ar-poses' }, floor: { area: 0.5 } }), null, 'nor from a speck of floor');
  const scanned = await campusLib.campusData({ club: null, jobs: [], buildings, workDir, library: [{ path: 'Hayden Library/Study room 3/2026-11-05_1200', building: 'Hayden Library', room: 'Study room 3', stamp: '2026-11-05_1200',
    info: { created: '2026-11-05T19:00:00.000Z', photos: 200, placed: 200, colmap: { mode: 'sfm-ar', reprojError: 0.5 }, training: { preset: 'standard' }, crop: rect } }] });
  assert.deepEqual([scanned.spaces[0].area, scanned.spaces[0].areaSource, scanned.spaces[0].size], [24, 'measured', 'small'], 'its scan’s floor, not the 20 m² a study room usually is');

  // Without the club database: this PC's splats only (members' splats wait until their approval can be read), and a note saying so.
  const local = await campusLib.campusData({ club: null, library, jobs: [], buildings, workDir });
  assert.match(local.notes[0], /isn’t set up/);
  assert.deepEqual(local.spaces.map((x) => x.onMap).sort(), [0, 0, 1]);
  assert.equal(local.totals.scans, 0);
  passed++;
  console.log('  ok campus view: approved and own splats on the map, members’ scans and splats waiting for review, floor area covered, a fresh start, sizes, campus totals, map points and daily activity');
})();

// ---------------------------------------------------------------- campus map on the phone
// SplatStation publishes the campus view's summary with the secret key; members' phones read it and colour
// the map with the same rules (app/js/data/campusmap.js).
const campusMap = await import('../app/js/data/campusmap.js');
await (async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'campusmap-'));
  const buildings = new Map(asuList.map((b) => [b.code, b]));
  const c = { url: FAKE_URL, key: 'sb_secret_test' };
  for (const t of ['captures', 'missions', 'campus_spaces', 'campus_plans']) fake.db[t].clear();
  const U = '00000000-0000-4000-8000-0000000000d1';
  fake.db.profiles.set(U, { user_id: U, handle: 'Light_Seeker', banned: false });
  const row = { user_id: U, created_at: new Date().toISOString(), floor: '2', photo_count: 180, grade: 'B', status: 'new', points: 0, reviewed_at: null, lat: null, lon: null };
  fake.db.captures.set('cm-1', { ...row, id: 'cm-1', building_code: 'hayden-library', building_name: 'Hayden Library', room: 'Room 214' }); // waiting for review
  fake.db.captures.set('cm-2', { ...row, id: 'cm-2', building_code: 'cereus-hall', building_name: 'Cereus Hall', room: 'Lounge' }); // a residence hall: never published
  const library = [
    { path: 'Memorial Union/Food court/2026-11-06_1200', building: 'Memorial Union', room: 'Food court', stamp: '2026-11-06_1200',
      info: { building: 'Memorial Union', room: 'Food court', level: '1', created: new Date().toISOString(), photos: 300, placed: 300, colmap: { mode: 'sfm', reprojError: 0.6 }, training: { preset: 'standard' }, capture: { grade: 'B', score: 80 } } },
    { path: 'Hayden Library/Main lobby/2026-11-06_1300', building: 'Hayden Library', room: 'Main lobby', stamp: '2026-11-06_1300',
      info: { building: 'Hayden Library', room: 'Main lobby', level: '1', created: new Date().toISOString(), photos: 150, placed: 150, colmap: { mode: 'sfm', reprojError: 1.8 }, training: { preset: 'quick' } } },
  ];
  campusLib.saveFloors(workDir, 'memorial-union', 1);
  const d = await campusLib.campusData({ club: c, library, jobs: [], buildings, workDir });
  assert.equal(d.clubError, null);

  // The rows members get: counts and sizes only (no handles, member ids or GPS points), nothing in off-limits buildings.
  const rows = campusLib.summaryRows(d, '2026-11-05T20:00:00.000Z');
  assert.deepEqual(rows.spaces.map((r) => r.building_code).sort(), ['hayden-library', 'hayden-library', 'memorial-union']);
  const r214 = rows.spaces.find((r) => r.room === 'Room 214'), food = rows.spaces.find((r) => r.room === 'Food court');
  assert.deepEqual([r214.builds, r214.scans, r214.score, r214.morning, r214.need_good, r214.need_light], [0, 1, 0, 0, 0, null], 'a scan waiting for review, nothing on the map yet');
  assert.deepEqual([food.builds, food.scans, food.score, food.band, food.area], [1, 0, 80, 'good', 60]);
  assert.ok(!JSON.stringify(rows).includes('Light_Seeker') && !JSON.stringify(rows).includes(U) && !/"lat"|"lon"/.test(JSON.stringify(rows)), 'no handles, ids or GPS');
  assert.deepEqual(rows.plans, [{ building_code: 'memorial-union', floors: 1, updated_at: '2026-11-05T20:00:00.000Z' }]);

  // A view built without the club database is never published (it would wipe the map).
  await assert.rejects(campusLib.publishSummary(c, { ...d, clubError: 'timeout' }), /couldn’t be read/);
  await assert.rejects(campusLib.publishSummary(c, { ...d, club: false }), /couldn’t be read/);
  let pub = await campusLib.publishSummary(c, d);
  assert.deepEqual([pub.spaces, pub.plans, fake.db.campus_spaces.size, fake.db.campus_plans.size], [3, 1, 3, 1]);

  // The phone: a stranger sees nothing; a member gets the summary and colours buildings as SplatStation does.
  const mem = {};
  campusMap.useCache({ get: () => mem.v || null, set: (v) => (mem.v = JSON.parse(JSON.stringify(v))) });
  await clubApp.leave();
  assert.equal(await clubApp.myProfile({ fresh: true }), null, 'this phone left the club');
  let sm = await campusMap.load();
  assert.deepEqual([sm.spaces.length, sm.plans.length], [0, 0], 'not a member: nothing');
  await clubApp.join('Map_Fox', 'CLUB-TEST');
  sm = await campusMap.load();
  assert.equal(sm.spaces.length, 3);
  assert.equal(sm.at, Date.parse(pub.at), 'when the club PC last published');
  const phone = campusMap.summarize(asuList, sm);
  for (const b of d.buildings.filter((x) => !x.restricted)) {
    const p = phone.find((x) => x.code === b.code);
    assert.ok(Math.abs(p.completion - b.completion) < 1e-9 && Math.abs(p.covered - b.covered) < 1e-9 && p.floorArea.area === b.floorArea.area && p.good === b.good, `${b.name}: phone ${p.completion}, station ${b.completion}`);
  }
  const mu = phone.find((x) => x.code === 'memorial-union'), hl = phone.find((x) => x.code === 'hayden-library');
  assert.deepEqual([mu.floorArea.floors, mu.floorArea.set, mu.completion, campusMap.completionBin(mu)], [1, true, 60 / 8061, 1], 'the club’s count of 1 floor; one Good room of 60 m² in 8,061 m²');
  assert.equal(campusMap.completionBin(phone.find((x) => x.code === 'old-main')), 0);
  assert.equal(campusMap.BIN_LABELS[0], 'Not on the map yet');
  assert.equal(campusMap.needText(hl.spaces.find((x) => x.room === 'Room 214')), 'A scan of it is waiting for the club’s review.');
  assert.match(campusMap.needText(hl.spaces.find((x) => x.room === 'Main lobby')), /^On the map, but rough: a new scan graded A or B/);
  assert.equal(campusMap.needText(mu.spaces[0]), 'Good. A new scan graded A could make it Excellent.');
  assert.equal(campusMap.needText({ score: 0, builds: 0, scans: 0 }), 'Not scanned yet.');
  assert.deepEqual(campusMap.notGoodYet(phone).map((p) => p.x.room), ['Main lobby'], 'spaces a better scan would improve');
  assert.equal(campusMap.scanUrl('hayden-library', '2', 'Room 214'), '#/setup?building=hayden-library&floor=2&room=Room+214');
  const near = campusMap.nearby(phone, { lat: mu.c[0], lon: mu.c[1], acc: 10 }, { within: 300 });
  assert.equal(near[0].b.code, 'memorial-union');
  assert.ok(near.every((p) => !p.b.restricted && p.dist <= 300));

  // Members can't write it.
  assert.equal((await crowdApp.api('/rest/v1/campus_spaces', { method: 'POST', body: { ...rows.spaces[0], score: 100 } })).status, 403);
  assert.equal((await crowdApp.api('/rest/v1/campus_spaces?space_key=not.is.null', { method: 'DELETE' })).status, 403);

  // A club database without supabase-campus-2.sql: the summary goes without sizes or floor counts, and the
  // phone falls back to typical sizes, which is what SplatStation used for these spaces too.
  fake.db.campusV1 = true;
  const old = await campusLib.publishSummary(c, d);
  fake.db.campusV1 = false;
  assert.deepEqual([old.legacy, old.spaces, old.plans, fake.db.campus_plans.size], [true, 3, 0, 0]);
  assert.ok([...fake.db.campus_spaces.values()].every((x) => x.area == null));
  const oldPhone = campusMap.summarize(asuList, await campusMap.load());
  assert.ok(Math.abs(oldPhone.find((x) => x.code === 'hayden-library').completion - d.buildings.find((x) => x.code === 'hayden-library').completion) < 1e-9);
  assert.equal((await campusLib.publishSummary(c, d)).legacy, false, 'once it has run, sizes go again');

  // Publishing again replaces it: a space whose only scan was turned down goes, and so does a floor count set back.
  fake.db.captures.get('cm-1').status = 'rejected';
  campusLib.saveFloors(workDir, 'memorial-union', null);
  pub = await campusLib.publishSummary(c, await campusLib.campusData({ club: c, library, jobs: [], buildings, workDir }));
  assert.deepEqual([pub.spaces, fake.db.campus_spaces.size, fake.db.campus_plans.size], [2, 2, 0]);
  assert.ok([...fake.db.campus_spaces.values()].every((x) => x.updated_at === pub.at));
  campusLib.savePublished(workDir, { ...pub, by: 'button' });
  assert.deepEqual(campusLib.loadSettings(workDir).floors, {}, 'campus.json keeps the club’s settings and the last publish side by side');
  assert.equal(campusLib.loadPublished(workDir).spaces, 2);
  // A fresh start empties the members' map too.
  campusLib.setSince(workDir, 'now');
  pub = await campusLib.publishSummary(c, await campusLib.campusData({ club: c, library, jobs: [], buildings, workDir }));
  assert.deepEqual([pub.spaces, fake.db.campus_spaces.size], [0, 0]);
  campusLib.setSince(workDir, null);

  // Offline, the phone keeps the copy it last saw.
  const online = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new TypeError('fetch failed'));
  sm = await campusMap.load();
  globalThis.fetch = online;
  assert.ok(sm.offline && sm.spaces.length === 3, 'the earlier copy, marked offline');
  passed++;
  console.log('  ok campus map (phone): SplatStation publishes counts and sizes per space (approved splats, scans in review), members read them, floor area covered matches the Campus page (with or without campus-2.sql), stale rows go, offline keeps the last copy');
})();

// ---------------------------------------------------------------- building view: captures on a building's footprint
const CMOD = await import('../station/lib/colmapmodel.mjs');
const PLACE = await import('../station/web/place.js');
const PLACEMENT = await import('../station/lib/placement.mjs');

/** COLMAP's pose of a photo taken at C looking along fwd with the image's top along up: world-to-camera quaternion and translation. */
function colmapPose(C, fwd, up) {
  const nrm = (v) => v.map((x) => x / Math.hypot(...v));
  const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const z = nrm(fwd), x = nrm(cr(z, up)), y = cr(z, x); // camera axes in the world: right, down, forward
  const [[m00, m01, m02], [m10, m11, m12], [m20, m21, m22]] = [x, y, z];
  let q;
  const tr = m00 + m11 + m22;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = [0.25 * s, (m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [(m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s];
  }
  const t = [x, y, z].map((r) => -(r[0] * C[0] + r[1] * C[1] + r[2] * C[2]));
  return { q, t, fwd: z, up: y.map((v) => -v) };
}

/** A small COLMAP model: two lenses, three photos (written out of name order; one with no 2-D points, one with 1,500), five points. */
function colmapScene() {
  const cams = [{ id: 1, model: 'PINHOLE', w: 1920, h: 860, params: [1374.76, 1374.1, 960, 430] }, { id: 2, model: 'SIMPLE_RADIAL', w: 860, h: 1920, params: [1374, 430, 960, 0.01] }];
  const shots = [
    { id: 3, cam: 1, name: '0003.jpg', C: [-1, 0.15, 0.5], fwd: [0, -1, 0], up: [0, 0, -1], n2: 3 }, // looking at the floor
    { id: 1, cam: 1, name: '0001.jpg', C: [0.5, 0.1, -0.3], fwd: [0, 0, -1], up: [0, 1, 0], n2: 1500 },
    { id: 2, cam: 2, name: 'p1/0002.jpg', C: [2, 0.2, -1], fwd: [1, -0.3, -1], up: [0, 1, 0], n2: 0 },
  ].map((s) => ({ ...s, ...colmapPose(s.C, s.fwd, s.up) }));
  const pts = [[0, -1.5, 0, 2, 0.5], [1, 0.8, -2, 3, 0.8], [2, 0, -2, 2, 9], [-1, -1.5, 1, 5, 0.3], [3, 1, -1.5, 2, 0.6]].map(([x, y, z, L, err], i) => ({ id: i + 1, xyz: [x, y, z], rgb: [10 * i, 200 - i, 7], err, track: Array.from({ length: L }, (_, k) => [1 + (k % 3), k]) }));
  return { cams, shots, pts };
}

function writeColmap(dir, m, format) {
  mkdirSync(dir, { recursive: true });
  const ids = { SIMPLE_PINHOLE: 0, PINHOLE: 1, SIMPLE_RADIAL: 2 };
  if (format === 'txt') {
    writeFileSync(join(dir, 'cameras.txt'), `# Camera list with one line of data per camera:\n#   CAMERA_ID, MODEL, WIDTH, HEIGHT, PARAMS[]\n# Number of cameras: ${m.cams.length}\n` + m.cams.map((c) => `${c.id} ${c.model} ${c.w} ${c.h} ${c.params.join(' ')}`).join('\n') + '\n');
    writeFileSync(join(dir, 'images.txt'), `# Image list with two lines of data per image:\n#   IMAGE_ID, QW, QX, QY, QZ, TX, TY, TZ, CAMERA_ID, NAME\n#   POINTS2D[] as (X, Y, POINT3D_ID)\n# Number of images: ${m.shots.length}\n`
      + m.shots.map((s) => `${s.id} ${s.q.join(' ')} ${s.t.join(' ')} ${s.cam} ${s.name}\n${Array.from({ length: s.n2 }, (_, k) => `${k} ${k + 0.5} -1`).join(' ')}`).join('\n') + '\n');
    writeFileSync(join(dir, 'points3D.txt'), `# 3D point list with one line of data per point:\n#   POINT3D_ID, X, Y, Z, R, G, B, ERROR, TRACK[] as (IMAGE_ID, POINT2D_IDX)\n# Number of points: ${m.pts.length}\n`
      + m.pts.map((p) => `${p.id} ${p.xyz.join(' ')} ${p.rgb.join(' ')} ${p.err} ${p.track.flat().join(' ')}`).join('\n') + '\n');
    return;
  }
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
  const f64 = (...v) => { const b = Buffer.alloc(8 * v.length); v.forEach((x, k) => b.writeDoubleLE(x, 8 * k)); return b; };
  writeFileSync(join(dir, 'cameras.bin'), Buffer.concat([u64(m.cams.length), ...m.cams.flatMap((c) => [u32(c.id), i32(ids[c.model]), u64(c.w), u64(c.h), f64(...c.params)])]));
  writeFileSync(join(dir, 'images.bin'), Buffer.concat([u64(m.shots.length), ...m.shots.flatMap((s) => [u32(s.id), f64(...s.q, ...s.t), u32(s.cam), Buffer.from(s.name + '\0'), u64(s.n2),
    ...Array.from({ length: s.n2 }, (_, k) => Buffer.concat([f64(k, k + 0.5), u64(k % 5)]))])]));
  writeFileSync(join(dir, 'points3D.bin'), Buffer.concat([u64(m.pts.length), ...m.pts.flatMap((p) => [u64(p.id), f64(...p.xyz), Buffer.from(p.rgb), f64(p.err), u64(p.track.length), ...p.track.flatMap(([a, b]) => [u32(a), u32(b)])])]));
}

await (async () => {
  const m = colmapScene(), dir = mkdtempSync(join(tmpdir(), 'ssm-'));
  writeColmap(join(dir, 'bin'), m, 'bin');
  writeColmap(join(dir, 'txt'), m, 'txt');
  const bin = await CMOD.readModel(join(dir, 'bin')), txt = await CMOD.readModel(join(dir, 'txt'));
  assert.deepEqual([bin.format, txt.format], ['bin', 'txt']);
  for (const md of [bin, txt]) {
    assert.deepEqual(md.images.map((i) => i.name), ['0001.jpg', '0003.jpg', 'p1/0002.jpg'], 'sorted by name, subfolders kept');
    for (const im of md.images) {
      const s = m.shots.find((x) => x.name === im.name);
      near(im.C, s.C, 1e-9, `${im.name} centre`);
      near(im.fwd, s.fwd, 1e-9, `${im.name} looks`);
      near(im.up, s.up, 1e-9, `${im.name} up`);
      assert.equal(im.cameraId, s.cam);
    }
    assert.equal(md.points.n, 5);
    assert.deepEqual([...md.points.track], [2, 3, 2, 5, 2]);
    near([...md.points.xyz.slice(9, 12)], [-1, -1.5, 1], 1e-6, 'a point');
    assert.deepEqual([...md.points.rgb.slice(3, 6)], [10, 199, 7]);
    assert.equal(md.cameras.get(2).model, 'SIMPLE_RADIAL');
  }
  assert.equal(bin.images.find((i) => i.name === '0001.jpg').points2D, 1500, 'a photo’s 2-D points are skipped, not lost track of');
  assert.deepEqual([...bin.points.err], [...txt.points.err], 'text and binary agree');
  const l1 = CMOD.lensOf(bin.cameras.get(1)), l2 = CMOD.lensOf(bin.cameras.get(2));
  near([l1.tanX, l1.tanY, l2.tanX, l2.tanY], [960 / 1374.76, 430 / 1374.1, 430 / 1374, 960 / 1374], 1e-12, 'lenses');
  assert.equal((await CMOD.readModel(join(dir, 'bin'), { points: false })).points, null);

  // Thinning: a room's floor and two walls, plus strays far off and badly seen points.
  const P = [], C = [], T = [], E = [];
  const add = (x, y, z, t = 2 + (P.length % 9), e = 0.5) => { P.push(x, y, z); C.push(100, 120, 140); T.push(t); E.push(e); };
  for (let i = 0; i < 40000; i++) add(Math.random() * 6, 0, Math.random() * 4);
  for (let i = 0; i < 10000; i++) add(Math.random() * 6, Math.random() * 2.6, 0);
  for (let i = 0; i < 8000; i++) add(0, Math.random() * 2.6, Math.random() * 4);
  for (let i = 0; i < 30; i++) add(400 + i, 50, -300);
  for (let i = 0; i < 50; i++) add(3, 1, 2, 9, 10); // in the room, but seen badly
  const raw = { n: T.length, xyz: Float32Array.from(P), rgb: Uint8Array.from(C), err: Float32Array.from(E), track: Uint32Array.from(T) };
  const th = CMOD.thinPoints(raw, { max: 3000 });
  assert.ok(th.n <= 3000 && th.n > 1500 && th.voxel > 0.02, `thinned to ${th.n} points with ${th.voxel.toFixed(3)} m voxels`);
  let x0 = Infinity, x1 = -Infinity, far = 0, bad = 0;
  for (let i = 0; i < th.n; i++) {
    x0 = Math.min(x0, th.xyz[i * 3]);
    x1 = Math.max(x1, th.xyz[i * 3]);
    if (Math.abs(th.xyz[i * 3]) > 20) far++;
    if (th.xyz[i * 3] === 3 && th.xyz[i * 3 + 1] === 1 && th.xyz[i * 3 + 2] === 2) bad++;
  }
  assert.deepEqual([far, bad], [0, 0], 'strays and badly seen points are left out');
  assert.ok(x0 < 0.15 && x1 > 5.85, 'and the room keeps its size');
  const two = CMOD.thinPoints({ n: 3, xyz: Float32Array.from([0, 0, 0, 0.001, 0, 0, 5, 0, 0]), rgb: new Uint8Array(9), track: Uint32Array.from([2, 9, 3]) }, { max: 2 });
  assert.deepEqual([...two.xyz.filter((_, i) => i % 3 === 0)].sort(), [0.0010000000474974513, 5], 'the best-seen point stands for its voxel');
  const packed = CMOD.unpackPoints(CMOD.packPoints(th));
  assert.equal(packed.n, th.n);
  assert.deepEqual([...packed.xyz.slice(0, 6)], [...th.xyz.slice(0, 6)]);
  assert.deepEqual([...packed.rgb.slice(-3)], [...th.rgb.slice(-3)]);
  assert.ok(CMOD.planSample(th, 500).length <= 1000, 'a floor-plan sample of at most 500 points');
  passed++;
  console.log('  ok building view: COLMAP models read the same as text or binary (lenses, photo centres and directions, points), thinned for the browser');
})();

test('building view: placing a capture on a footprint (frames, two-point fit, guesses, floors, coverage)', () => {
  // A frame around a point: metres east and north, and back.
  const f = PLACE.localFrame([33.419111, -111.930622]);
  const ll = f.toLatLon([25, -40]);
  near(f.toXY(ll), [25, -40], 1e-6, 'lat/lon round trip');
  // A 20 × 10 m building, given clockwise: its footprint comes back counter-clockwise, 200 m².
  const k = 111320 * Math.cos((33.419111 * Math.PI) / 180);
  const b = { c: [33.419111, -111.930622], poly: [[0, 0], [10, 0], [10, 20], [0, 20]].map(([n, e]) => [33.419111 + n / 110540, -111.930622 + e / k]) };
  const fp = PLACE.footprintOf(b);
  assert.ok(PLACE.signedArea(fp) > 0 && Math.abs(PLACE.polygonArea(fp) - 200) < 0.01, 'counter-clockwise, 200 m²');
  near([PLACE.footprintAngle(fp)], [0], 1e-9, 'walls run east–west and north–south');

  // Seen from above, a model is never mirrored: model x is east and −z is north before turning.
  const pl0 = { s: 1, theta: 0, e: 0, n: 0, floor: 1, floorY: 0 };
  near(PLACE.planOf(pl0, 1, 0), [1, 0], 1e-12, 'x → east');
  near(PLACE.planOf(pl0, 0, -1), [0, 1], 1e-12, '−z → north');
  near(PLACE.dirOf(pl0, [0, 0, -1]), [0, 1, 0], 1e-12, 'a photo looking along −z looks north');
  near(PLACE.planOf({ ...pl0, theta: Math.PI / 2 }, 1, 0), [0, 1], 1e-12, 'a quarter turn left takes east to north');
  const pl = { s: 1.7, theta: 0.65, e: 12, n: -5, floor: 3, floorY: -1.4 };
  for (const [x, z] of [[0, 0], [3.2, -1.1], [-7, 4]]) near(PLACE.modelOf(pl, ...PLACE.planOf(pl, x, z)), [x, z], 1e-9, 'there and back');
  near([PLACE.heightOf(pl, -1.4), PLACE.heightOf(pl, 0.6)], [8, 8 + 1.7 * 2], 1e-12, 'floor 3 starts 8 m up; the model is scaled');
  near(PLACE.toBuilding({ ...pl0, floor: 2, floorY: -1.5 }, [1, 0, -2]), [1, 2, 5.5], 1e-12);

  // Two clicked pairs give the placement back exactly; a model in metres keeps its scale.
  const a = [1, -2], c2 = [4, 3], to = (p) => PLACE.planOf(pl, ...p);
  const fit = PLACE.fitPoints([[a, to(a)], [c2, to(c2)]]);
  near([fit.s, fit.theta, fit.e, fit.n, fit.rms], [1.7, 0.65, 12, -5, 0], 1e-9, 'two pairs fit exactly');
  const truth = { s: 1, theta: -0.4, e: 3, n: 7 }, noisy = [[0, 0], [5, 0], [5, -3], [0, -3]].map((p, i) => [p, PLACE.planOf(truth, ...p).map((v, j) => v + (i + j) % 2 * 0.04 - 0.02)]);
  const fixed = PLACE.fitPoints(noisy, { scale: 1 });
  assert.ok(fixed.s === 1 && Math.abs(fixed.theta + 0.4) < 0.01 && fixed.rms < 0.05, 'scale held at 1, turn found from clicks a few cm off');
  assert.equal(PLACE.fitPoints([[a, [0, 0]]]), null, 'one pair can’t give a turn');
  assert.equal(PLACE.fitPoints([[a, [0, 0]], [a, [5, 5]]]), null, 'nor two clicks on the same spot');
  near(PLACE.planOf(PLACE.moveTo(pl, a, [50, 60]), ...a), [50, 60], 1e-9, 'one pair moves it');
  const about = [2, 2], turned = PLACE.turnAbout(pl, 0.3, about), sc = PLACE.scaleAbout(pl, 2, about);
  const fixedPt = PLACE.modelOf(pl, ...about);
  near(PLACE.planOf(turned, ...fixedPt), about, 1e-9, 'turning keeps its centre');
  near(PLACE.planOf(sc, ...fixedPt), about, 1e-9, 'and so does scaling');
  near([turned.theta, sc.s], [0.95, 3.4], 1e-12);

  // Which way walls run: the building's outline, and a room's points seen from above (both mod 90°).
  const rot = (p, t) => [p[0] * Math.cos(t) - p[1] * Math.sin(t), p[0] * Math.sin(t) + p[1] * Math.cos(t)];
  near([PLACE.footprintAngle(fp.map((p) => rot(p, -0.5)))], [-0.5], 1e-9);
  const room = [];
  for (let i = 0; i < 400; i++) {
    const t = i / 400;
    for (const p of [[t * 5, 0], [t * 5, 4], [0, t * 4], [5, t * 4]]) room.push(...rot([p[0] + (Math.random() - 0.5) * 0.02, p[1] + (Math.random() - 0.5) * 0.02], 0.4));
  }
  for (let i = 0; i < 300; i++) room.push(...rot([Math.random() * 5, Math.random() * 4], 0.4)); // clutter
  assert.ok(Math.abs(PLACE.wallAngle(room) - 0.4) < 0.01, `walls found at ${(PLACE.wallAngle(room) * 180 / Math.PI).toFixed(1)}°`);
  near([PLACE.wrap90(Math.PI / 2 + 0.1), PLACE.wrap90(-0.9)], [0.1, Math.PI / 2 - 0.9], 1e-12);

  // First guesses: a GPS fix 30 m outside lands just inside; captures without GPS are spread out; walls line up.
  const g = PLACE.guessPlacement({ footprint: fp, gps: [-30, 5], anchor: [0, 0], wall: 0.4, floor: 2 });
  assert.ok(PLACE.inside(fp, g.e, g.n) && g.from === 'gps' && g.floor === 2, 'GPS outside the outline → inside it');
  near([PLACE.wrap90(g.theta + 0.4 - PLACE.footprintAngle(fp))], [0], 1e-9, 'turned so its walls run with the building’s');
  const g0 = PLACE.guessPlacement({ footprint: fp, anchor: [1, 1], index: 0, count: 2 }), g1 = PLACE.guessPlacement({ footprint: fp, anchor: [1, 1], index: 1, count: 2 });
  assert.ok(g0.from === 'none' && Math.hypot(g0.e - g1.e, g0.n - g1.n) > 5, 'two captures without GPS don’t pile up');
  assert.ok([g0, g1].every((x) => PLACE.inside(fp, ...PLACE.planOf(x, 1, 1))), 'both inside');

  assert.deepEqual(['1', '2nd', 'Floor 3', 'G', 'Ground', 'B1', 'B2', 'Basement', 'L4', '', null, 'Roof'].map(PLACE.floorNumber), [1, 2, 3, 1, 1, 0, -1, 0, 4, null, null, null]);

  // How much of a floor was photographed: one photo in the middle covers a 1.5 m disc; an outline covers its area.
  const one = PLACE.floorCoverage(fp, [{ cams: [[10, 5]] }]); // the middle of the 20 m (east) × 10 m (north) footprint
  assert.ok(Math.abs(one.area - Math.PI * 1.5 * 1.5) < 1.2 && Math.abs(one.footprint - 200) < 1e-9, `${one.area} m² around one photo`);
  const half = PLACE.floorCoverage(fp, [{ cams: [], outlines: [[[0, 0], [10, 0], [10, 10], [0, 10]]] }]);
  near([half.share], [0.5], 1e-9, 'an outline over half the floor');
  assert.equal(PLACE.floorCoverage(fp, [{ cams: [[100, 100]] }]).area, 0, 'photos outside the building don’t count');

  assert.equal(PLACE.cleanPlacement({ s: 0, theta: 0, e: 0, n: 0, floor: 1 }), null);
  assert.equal(PLACE.cleanPlacement({ s: 1, theta: 0, e: 'x', n: 0, floor: 1 }), null);
  near([PLACE.cleanPlacement({ s: 1, theta: 7, e: 1, n: 2, floor: '2' }).theta], [7 - 2 * Math.PI], 1e-12, 'turns kept within ±180°');
});

await (async () => {
  // A made-up library: one capture of Schwada with its job's COLMAP model, one whose job folder is gone.
  const ws = mkdtempSync(join(tmpdir(), 'ssb-')), lib = join(ws, 'library'), jobsDir = join(ws, 'jobs');
  const buildings = new Map(asuList.map((b) => [b.code, b]));
  const code = 'schwada-classroom-office-building', sb = buildings.get(code);
  const splats = [];
  for (let x = -2; x <= 3; x += 0.25) for (let z = -2; z <= 2; z += 0.25) splats.push({ x, y: -1.5, z, a: 0.8, sc: [0.05, 0.01, 0.05], q: [1, 0, 0, 0] });
  const item = (room, stamp, info) => {
    const folder = join(lib, 'Schwada Building', room, stamp);
    mkdirSync(folder, { recursive: true });
    writeWalkPly(join(folder, 'scene.ply'), splats);
    writeFileSync(join(folder, 'info.json'), JSON.stringify(info));
    return { building: 'Schwada Building', room, stamp, path: `Schwada Building/${room}/${stamp}`, info };
  };
  const view = { position: [0.5, 0.1, -0.3], lookAt: [0.5, 0.1, -1.8], up: [0, 1, 0] };
  const A = item('Room 101', '2026-11-01_1200', { building: 'Schwada Building', room: 'Room 101', jobId: 'job1', created: '2026-11-01T19:00:00Z', view, colmap: { mode: 'ar-poses' }, crop: { areas: [{ poly: [[-2, -2], [3, -2], [3, 2], [-2, 2]], floorY: -1.5 }] } });
  const B = item('Lobby', '2026-10-01_0900', { building: 'Schwada Building', room: 'Lobby', jobId: 'gone', created: '2026-10-01T16:00:00Z', view, colmap: { mode: 'ar-poses' } });
  const other = item('Practice', '2026-10-02_0900', { building: 'Practice', room: 'Practice', jobId: 'x', colmap: { mode: 'sfm' } });
  writeColmap(join(jobsDir, 'job1', 'train', 'sparse', '0'), colmapScene(), 'bin');
  // Its capture: on floor 2, with a GPS fix 30 m west of the building's middle (outside it).
  const gps = PLACE.localFrame(sb.c).toLatLon([-60, 0]);
  mkdirSync(join(jobsDir, 'job1', 'dataset'), { recursive: true });
  writeFileSync(join(jobsDir, 'job1', 'dataset', 'splatscout.json'), JSON.stringify({ capture: { buildingCode: code, floor: '2', geo: { lat: gps[0], lon: gps[1], acc: 12 } } }));
  campusLib.saveFloors(ws, code, 4);
  const library = [A, B, other];
  const look = () => PLACEMENT.buildingView({ code, buildings, library, libraryDir: lib, jobsDir, workDir: ws });

  let v = await look();
  assert.deepEqual([v.building.floors, v.building.floorsSet, v.captures.map((c) => c.room)], [4, true, ['Lobby', 'Room 101']], 'its captures, oldest first, and the club’s floor count');
  let a = v.captures[1];
  assert.deepEqual([a.source, a.cams.length, a.metric, a.floorY, a.floorFrom, a.floorGiven, a.outlines.length, a.slot], ['colmap', 3, true, -1.5, 'outline', 2, 1, 1]);
  near(a.cams[0].slice(0, 3), [0.5, 0.1, -0.3], 1e-3, 'photo centres in the model (AR: not turned)');
  assert.ok(a.lenses.length === 2 && a.cams.every((r) => r.length === 10), 'two lenses, so each photo says which');
  assert.ok(a.guess && a.guess.from === 'gps' && a.guess.floor === 2 && PLACE.inside(v.building.footprint, a.guess.e, a.guess.n), 'guessed at its GPS fix, inside the outline, on its floor');
  assert.ok(existsSync(join(lib, 'Schwada Building', 'Room 101', '2026-11-01_1200', PLACEMENT.CAMERAS_FILE)) && PLACEMENT.pointsFileOf(lib, A.path), 'cached beside the splat');
  const b = v.captures[0];
  assert.deepEqual([b.source, b.cams.length, b.guess.from], ['splat', 0, 'none'], 'no job folder: the splat’s own points, no cameras');
  assert.ok(b.points > 100 && b.start, 'its points and where its first photo was taken');
  near([b.floorY], [-1.5], 0.02, 'the floor from its lowest points');

  // The club places it; campus.json keeps its other settings.
  PLACEMENT.savePlacement(ws, A.path, { s: 1, theta: 0.3, e: 5, n: -3, floor: 3 });
  v = await look();
  a = v.captures[1];
  assert.deepEqual([a.placement.e, a.placement.floor, a.guess, campusLib.loadSettings(ws).floors[code]], [5, 3, undefined, 4], 'placed, and the floor count is still there');
  assert.throws(() => PLACEMENT.savePlacement(ws, A.path, { s: -1 }), /placement/);
  // Deleting its job folder keeps its cameras: they were cached.
  const { rmSync: removeDir } = await import('node:fs');
  removeDir(join(jobsDir, 'job1'), { recursive: true, force: true });
  v = await look();
  assert.deepEqual([v.captures[1].source, v.captures[1].cams.length], ['colmap', 3], 'camera positions outlive the job folder');
  PLACEMENT.savePlacement(ws, A.path, null);
  assert.ok(!(await look()).captures[1].placement, 'and a placement can be forgotten');
  mkdirSync(join(ws, 'outside'), { recursive: true });
  writeWalkPly(join(ws, 'outside', 'scene.ply'), splats.slice(0, 3));
  assert.equal(PLACEMENT.libraryFolderOf(lib, '../outside'), null, 'nothing outside the library');
  assert.ok(PLACEMENT.libraryFolderOf(lib, '../library/Schwada Building/Lobby/2026-10-01_0900'), 'a way round that stays inside is fine');
  assert.equal(PLACEMENT.libraryFolderOf(lib, 'Schwada Building/Lobby'), null, 'only splat folders');
  passed++;
  console.log('  ok building view: a building’s captures with their cameras, cached beside each splat (they outlive the job), guessed at GPS, placed by the club in campus.json, the splat’s points when the model is gone');
})();

await (async () => {
  // A cropped scan in the building view shows only its scan area: its points, floor plan and lighter splats (big ones
  // too). Snapping still gets every point. With the crop off, or a scan not in AR coordinates, everything shows.
  const { readSplat } = await import('../station/lib/splatlod.mjs');
  const { readdirSync } = await import('node:fs');
  const ws = mkdtempSync(join(tmpdir(), 'ssk-')), lib = join(ws, 'library'), jobsDir = join(ws, 'jobs');
  const buildings = new Map(asuList.map((b) => [b.code, b]));
  const dot = (x, y, z, sc = 0.05) => ({ x, y, z, a: 0.8, sc: [sc, sc / 5, sc], q: [1, 0, 0, 0] });
  const room = [], beyond = [];
  for (let x = -2; x <= 2; x += 0.25) for (let z = -1.5; z <= 1.5; z += 0.25) room.push(dot(x, -1.5, z)); // its floor
  for (let x = 4; x <= 6; x += 0.25) for (let z = -1; z <= 1; z += 0.25) beyond.push(dot(x, -1.5, z)); // the next room, through a doorway
  for (let x = -1; x <= 1; x += 0.5) for (let z = -1; z <= 1; z += 0.5) beyond.push(dot(x, -3, z)); // the street, through a window
  for (let z = -1.5; z <= 1.5; z += 0.5) for (const y of [-1, -0.5, 0]) beyond.push(dot(-4, y, z, 0.4)); // big faint blobs behind a wall
  const folder = join(lib, 'Schwada Building', 'Room 120', '2026-11-08_1000');
  mkdirSync(folder, { recursive: true });
  writeWalkPly(join(folder, 'scene.ply'), [...room, ...beyond]);
  writeFileSync(join(folder, 'scene.lod-far.splat'), Buffer.alloc(32)); // a copy made before crops were shown
  const crop = { removed: 0, margin: 0.5, areas: [{ poly: [[-2.2, -1.7], [2.2, -1.7], [2.2, 1.7], [-2.2, 1.7]], floorY: -1.5, top: null }] };
  const it = { building: 'Schwada Building', room: 'Room 120', stamp: '2026-11-08_1000', path: 'Schwada Building/Room 120/2026-11-08_1000' };
  const setCrop = (c) => {
    it.info = { building: 'Schwada Building', room: 'Room 120', jobId: 'gone', colmap: { mode: 'ar-poses' }, crop: c };
    writeFileSync(join(folder, 'info.json'), JSON.stringify(it.info));
  };
  const look = async () => (await PLACEMENT.buildingView({ code: 'schwada-classroom-office-building', buildings, library: [it], libraryDir: lib, jobsDir, workDir: ws })).captures[0];
  const inRoom = ([x, y, z]) => x >= -2.7 && x <= 2.7 && z >= -2.2 && z <= 2.2 && y >= -1.9; // the outline, 0.5 m around, from 0.4 m below the floor
  const sent = () => {
    const buf = PLACEMENT.viewPoints(lib, it.path), n = buf.readUInt32LE(0);
    const at = (i) => [0, 1, 2].map((k) => buf.readFloatLE(4 + (i * 3 + k) * 4));
    return { n, at, mask: buf.length === 4 + n * 16 ? [...buf.subarray(4 + n * 15)] : buf.length === 4 + n * 15 ? null : 'bad length' };
  };
  const plan = (c) => Array.from({ length: c.plan.length / 2 }, (_, i) => [c.plan[2 * i], c.plan[2 * i + 1]]);
  const lods = () => readdirSync(folder).filter((f) => f.startsWith('scene.lod-'));
  const lodRows = async () => readSplat(readFileSync(await PLACEMENT.splatPreview({ libraryDir: lib, jobsDir, key: it.path, detail: 'far' })));

  setCrop(crop);
  let c = await look();
  assert.ok(c.cropped && c.points === room.length + beyond.length, `cropped, and every point read (${c.points})`);
  let s = sent();
  assert.ok(Array.isArray(s.mask) && s.n === c.points, 'the points come with a byte each');
  assert.ok(s.mask.every((m, i) => m === (inRoom(s.at(i)) ? 1 : 0)), 'saying which are in its scan area');
  assert.equal(s.mask.filter((m) => m).length, room.length, 'the next room, the street and the blobs behind the wall are not');
  assert.ok(plan(c).length === room.length && plan(c).every(([x, z]) => inRoom([x, 0, z])), 'the floor plan only of what’s inside');
  let rows = await lodRows();
  assert.ok(rows.length === room.length && rows.every((r) => inRoom([r.x, r.y, r.z])), `its lighter splats only inside, big ones too (${rows.length})`);
  assert.ok(lods().length === 1 && /^scene\.lod-far-[0-9a-f]{8}\.splat$/.test(lods()[0]), `the copy made before is gone (${lods()})`);

  setCrop({ ...crop, off: true });
  c = await look();
  s = sent();
  assert.ok(!c.cropped && s.mask === null, 'crop turned off: no bytes, every point shows');
  assert.ok(plan(c).some(([x]) => x > 3), 'and the floor plan has the next room again');
  rows = await lodRows();
  assert.ok(rows.length === room.length + beyond.length && lods().length === 1, `a new lighter copy with everything (${rows.length}), the cropped one gone`);

  assert.equal(PLACEMENT.cropOf({ colmap: { mode: 'sfm' }, crop }), null, 'not in AR coordinates: an outline means nothing');
  assert.equal(typeof PLACEMENT.cropOf({ colmap: { mode: 'sfm-ar' }, crop }), 'function', 'aligned to AR: it does');
  assert.equal(PLACEMENT.cropOf({ colmap: { mode: 'ar-poses' }, crop: { areas: [{ poly: [[0, 0], [1, 0]], floorY: 0 }] } }), null, 'two corners aren’t an outline');
  assert.equal(PLACEMENT.cropOf({ colmap: { mode: 'ar-poses' } }), null, 'no crop');
  passed++;
  console.log('  ok building view: a cropped scan shows only its scan area (points, floor plan, lighter splats with the big ones), snapping still gets every point, and turning the crop off shows everything');
})();

// ---- review: snapping a new capture onto the ones already placed, like a jigsaw piece
/** Points on a corridor's surfaces (floor, both walls, and a short partition) between e0 and e1, in building metres. */
function corridorScan(e0, e1, perM2, stub = 5) {
  const pts = [], jit = () => (Math.random() - 0.5) * 0.02;
  const area = (a, b) => Math.round(a * b * perM2);
  for (let i = 0; i < area(e1 - e0, 3); i++) pts.push(e0 + Math.random() * (e1 - e0), Math.random() * 3, jit()); // floor (h = 0)
  for (const n of [0, 3]) for (let i = 0; i < area(e1 - e0, 2.6); i++) pts.push(e0 + Math.random() * (e1 - e0), n + jit(), Math.random() * 2.6); // side walls
  if (stub > e0 && stub < e1) for (let i = 0; i < area(1, 2.6); i++) pts.push(stub + jit(), Math.random(), Math.random() * 2.6); // a partition 1 m long
  return pts;
}

test('building view: snapping a capture onto its placed neighbours (a turn, a shift and a rise only)', () => {
  // A is placed (e 0–6 m); B, scanned on another day, runs on to e = 10 and overlaps A between 4 and 6 m, where the
  // partition at e = 5 pins it along the corridor. B is in the right place when its placement is the identity.
  const A = corridorScan(0, 6, 200), B = corridorScan(4, 10, 80);
  const model = []; // B's model points (x, y, z) = (e, h, −n): what its COLMAP model would hold
  for (let i = 0; i < B.length; i += 3) model.push([B[i], B[i + 2], -B[i + 1]]);
  const right = { s: 1, theta: 0, e: 0, n: 0, floor: 1, floorY: 0, dh: 0 };
  // Dropped in by hand: 3° out, 30 cm along, 20 cm across, 4 cm too high.
  const wrong = { ...PLACE.turnAbout(right, 0.052, [7, 1.5]), floor: 1, floorY: 0 };
  Object.assign(wrong, { e: wrong.e + 0.3, n: wrong.n - 0.2, dh: 0.04 });
  const at = (pl) => Float32Array.from(model.flatMap((p) => PLACE.toBuilding(pl, p)));
  const r = PLACE.snapPoints(at(wrong), Float32Array.from(A));
  assert.ok(r.ok, r.reason);
  const fixed = PLACE.applySnap(wrong, r);
  assert.ok(Math.abs(fixed.theta) < 0.004 && Math.hypot(fixed.e, fixed.n) < 0.03 && Math.abs(fixed.dh) < 0.015, `snapped to θ ${(fixed.theta * 180 / Math.PI).toFixed(2)}°, (${fixed.e.toFixed(3)}, ${fixed.n.toFixed(3)}), rise ${fixed.dh.toFixed(3)}`);
  // (Two scans never sample a wall at the same spots: at these densities about 3 cm apart is a perfect fit.)
  assert.ok(r.before.rms > r.rms && r.rms < 0.045 && r.overlap > 0.2 && r.overlap > r.before.overlap, `fit ${r.before.rms.toFixed(3)} → ${r.rms.toFixed(3)} m over ${(r.overlap * 100).toFixed(0)}% of its points`);
  const f = PLACE.fitOf(at(right), Float32Array.from(A));
  assert.ok(f.rms < 0.045 && f.overlap > 0.2 && Math.abs(f.rms - r.rms) < 0.005, 'where it belongs, it fits as well as the snap made it');
  // Nothing to snap to: too far from A, or asked for more than a nudge.
  const far = PLACE.snapPoints(at({ ...wrong, e: wrong.e + 25 }), Float32Array.from(A));
  assert.ok(!far.ok && /overlap/.test(far.reason), far.reason);
  const big = PLACE.snapPoints(at(wrong), Float32Array.from(A), { maxTurn: 0.001 });
  assert.ok(!big.ok && /nudge/.test(big.reason), 'more than a nudge is refused');
  assert.ok(!PLACE.snapPoints(at(wrong), new Float32Array(0)).ok, 'nothing placed: nothing to snap to');
  // The rise is kept in the placement (and saved), within half a metre.
  near([PLACE.heightOf({ ...right, dh: 0.2 }, 1)], [1.2], 1e-12);
  assert.deepEqual([PLACE.cleanPlacement({ s: 1, theta: 0, e: 0, n: 0, floor: 1, dh: 3 }).dh, PLACE.cleanPlacement({ s: 1, theta: 0, e: 0, n: 0, floor: 1 }).dh], [0.5, 0]);
});

await (async () => {
  // Lighter copies of a splat for the building view: the most important splats inside the capture's box, as .splat rows.
  const { splatLod, readSplat, quatOf } = await import('../station/lib/splatlod.mjs');
  const props = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const logit = (a) => Math.log(a / (1 - a));
  const splats = [ // [x, y, z, opacity, size]
    [0.2, 0.1, -0.3, 0.9, 0.08], // big and opaque: kept
    [0.5, 0.5, 0.5, 0.6, 0.01], // small: left out when only two fit
    [5, 0, 0, 0.95, 0.3], // outside the box
    [0, 0, 0.1, 0.01, 0.2], // nearly see-through
    [-0.4, 0.2, 0.6, 0.7, 0.05], // medium: kept
  ];
  const head = `ply\nformat binary_little_endian 1.0\nelement vertex ${splats.length}\n${props.map((p) => `property float ${p}\n`).join('')}end_header\n`;
  const body = Buffer.alloc(splats.length * props.length * 4);
  splats.forEach(([x, y, z, a, s], i) => [x, y, z, 1, -0.5, 0, logit(a), Math.log(s), Math.log(s / 2), Math.log(s / 4), 1, 0, 0, 0].forEach((v, k) => body.writeFloatLE(v, (i * props.length + k) * 4)));
  const dir = mkdtempSync(join(tmpdir(), 'ssl-')), ply = join(dir, 'scene.ply'), out = join(dir, 'scene.lod.splat');
  writeFileSync(ply, Buffer.concat([Buffer.from(head, 'latin1'), body]));
  const r = await splatLod({ ply, out, max: 2, box: [-1, -1, -1, 1, 1, 1] });
  assert.deepEqual([r.count, r.kept, readFileSync(out).length], [5, 2, 64]);
  const rows = readSplat(readFileSync(out));
  near([rows[0].x, rows[0].y, rows[0].z, rows[1].x], [0.2, 0.1, -0.3, -0.4], 1e-6, 'the two that count most, in file order');
  near(rows[0].scale, [0.08, 0.04, 0.02], 1e-6, 'sizes in metres, not logs');
  const C0 = 0.28209479177387814;
  assert.deepEqual(rows[0].rgba, [Math.round((0.5 + C0) * 255), Math.round((0.5 - 0.5 * C0) * 255), 128, Math.round(0.9 * 255)], 'colour from its first spherical harmonic, opacity as alpha');
  near(rows[0].rot, [1, 0, 0, 0], 0.01, 'its turn');
  // A model that isn't upright (COLMAP alone) is levelled like its points: a quarter turn about x.
  const R = [1, 0, 0, 0, 0, -1, 0, 1, 0];
  await splatLod({ ply, out, max: 5, rot: R });
  const turned = readSplat(readFileSync(out));
  near([turned[0].x, turned[0].y, turned[0].z], [0.2, 0.3, 0.1], 1e-6, 'centre turned');
  near(turned[0].rot, quatOf(R), 0.01, 'and its own turn with it');
  assert.equal(turned.length, 4, 'the see-through one is always left out');
  passed++;
  console.log('  ok building view: lighter copies of a splat (the most important splats in its box, levelled, as .splat rows)');
})();

await (async () => {
  // The club site's copies: SPZ (what Spark reads, about half the bytes of .splat), of the splats that look biggest from
  // where the photos were taken. With the biggest ones instead, Outside stairs lost the lettering on its bins (Dec 2026).
  const { splatLod, readSpz, readSplat, nearestDistance, quatOf } = await import('../station/lib/splatlod.mjs');
  // The nearest photo, by k-d tree: the same as looking at every one.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 20 - 10;
  const spots = Array.from({ length: 300 }, () => [rnd(), rnd() / 5, rnd()]);
  const nearest = nearestDistance(spots);
  for (let t = 0; t < 2000; t++) {
    const q = [rnd() * 2, rnd(), rnd() * 2];
    near([nearest(...q)], [Math.min(...spots.map((p) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])))], 1e-9, 'nearest photo');
  }
  near([nearestDistance([[1, 2, 3]])(1, 2, 7), nearestDistance([[0, 0, 0], [0, 0, 0], [5, 0, 0]])(4, 0, 0)], [4, 1], 1e-12, 'one photo; the same spot twice');
  assert.equal(nearestDistance([])(0, 0, 0), Infinity);

  const props = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const plyOf = (rows) => {
    const body = Buffer.alloc(rows.length * props.length * 4);
    rows.forEach((r, i) => r.forEach((v, k) => body.writeFloatLE(v, (i * props.length + k) * 4)));
    return Buffer.concat([Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${rows.length}\n${props.map((p) => `property float ${p}\n`).join('')}end_header\n`, 'latin1'), body]);
  };
  const logit = (a) => Math.log(a / (1 - a)), s45 = Math.SQRT1_2;
  // [x, y, z, colour (degree-0 harmonic) ×3, opacity logit, log sizes ×3, turn (w, x, y, z)]
  const rows = [
    [10, 0, 0, 1, -0.5, 0, logit(0.9), Math.log(0.3), Math.log(0.15), Math.log(0.075), 1, 0, 0, 0], // big, 10 m from the photo
    [0.3, 0.2, -0.1, 0.5, 0.25, -1, logit(0.9), Math.log(0.02), Math.log(0.01), Math.log(0.005), s45, 0, 0, s45], // small, beside it
    [-1234.5678, 3.25, -0.001, -2, 3, 0, logit(0.05), -9, -8, 7, -s45, 0, 0, -s45], // far and faint; w < 0; too long for SPZ
  ];
  const dir = mkdtempSync(join(tmpdir(), 'spz-')), ply = join(dir, 'scene.ply'), out = join(dir, 'scene.spz');
  writeFileSync(ply, plyOf(rows));
  // One splat to keep: the biggest is the far one; seen from the photo at the origin, the small one beside it.
  await splatLod({ ply, out, max: 1 });
  near([readSpz(readFileSync(out)).splats[0].x], [10], 1e-3, 'without photos: the biggest');
  await splatLod({ ply, out, max: 1, eyes: [[0, 0, 0]] });
  near([readSpz(readFileSync(out)).splats[0].x], [0.3], 1e-3, 'with them: the one that looks biggest from where they were taken');
  // Nearer than `near` counts as `near`: a splat on top of a photo isn't infinitely important.
  await splatLod({ ply, out, max: 1, eyes: [[0.3, 0.2, -0.1]], near: 50 });
  near([readSpz(readFileSync(out)).splats[0].x], [10], 1e-3, 'within 50 units of it, all are as near as 50');
  // What SPZ keeps of each splat: version 2, 24-bit centres to a quarter of a millimetre, the rest a byte each.
  const r = await splatLod({ ply, out, max: 10 });
  const spz = readSpz(readFileSync(out));
  assert.deepEqual([r.kept, spz.count, spz.fractionBits, spz.shDegree, readFileSync(out).subarray(0, 2).toString('hex')], [3, 3, 12, 0, '1f8b'], 'gzipped');
  spz.splats.forEach((s, i) => {
    const [x, y, z, r0, g0, b0, op, l0, l1, l2] = rows[i];
    near([s.x, s.y, s.z], [x, y, z].map(Math.fround), 1 / 8192 + 1e-9, `centre ${i} (the PLY's float, to half a 4096th)`);
    near(s.scale.map(Math.log), [l0, l1, l2].map((l) => Math.min(5.9375, Math.fround(l))), 1 / 32 + 1e-9, `size ${i} (to half a sixteenth in logs; e^5.94 m at most)`);
    near(s.rgb, [r0, g0, b0].map((c) => 0.5 + 0.28209479177387814 * c), 0.004, `colour ${i}`);
    near([s.alpha], [1 / (1 + Math.exp(-op))], 0.5 / 255 + 1e-9, `opacity ${i}`);
  });
  near(spz.splats[0].rot, [1, 0, 0, 0], 0.01, 'no turn');
  near(spz.splats[1].rot, [s45, 0, 0, s45], 0.01, 'a quarter turn about z');
  near(spz.splats[2].rot, [s45, 0, 0, s45], 0.01, 'the same turn written with w < 0');
  // Levelled like the .splat copies: a quarter turn about x moves the centre and turns the splat.
  const R = [1, 0, 0, 0, 0, -1, 0, 1, 0];
  await splatLod({ ply, out, max: 1, rot: R });
  const t = readSpz(readFileSync(out)).splats[0];
  near([t.x, t.y, t.z], [10, 0, 0], 1e-3);
  near(t.rot, quatOf(R), 0.01, 'its turn with it');
  // Equal scores used to drop the whole cutoff bin, including every row of a uniformly sized scene.
  const select = async (opacities, max, ext) => {
    const dest = join(dir, 'selection.' + ext);
    writeFileSync(ply, plyOf(opacities.map((a, x) => [x, 0, 0, 1, 0, 0, logit(a), -2, -3, -4, 1, 0, 0, 0])));
    const result = await splatLod({ ply, out: dest, max, inside: (x) => x < 10 });
    const bytes = readFileSync(dest), decoded = ext === 'spz' ? readSpz(bytes).splats : readSplat(bytes);
    assert.equal(result.kept, decoded.length);
    return decoded.map((s) => s.x);
  };
  for (const ext of ['splat', 'spz']) {
    assert.deepEqual(await select([0.8, 0.8, 0.8], 2, ext), [0, 2], 'spread ties across the file');
    // Keep the two higher scores (even a tiny difference counts), and two of six ties, in file order.
    const scores = [0.01, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.88, 0.80001, 0.5, 0.99];
    assert.deepEqual(await select(scores, 4, ext), [2, 5, 7, 8], 'exact selection after opacity and area filters');
    assert.deepEqual(await select(scores, 20, ext), [1, 2, 3, 4, 5, 6, 7, 8, 9], 'never backfill from filtered rows');
    assert.deepEqual(await select(scores, 0, ext), [], 'zero budget');
  }

  // SPZ v2 drops w. Near a half-turn, check the three ellipsoid axes since flipping two signs
  // leaves exactly the same shape. Cover the x, y and z choices, with different signs and scales.
  const turns = [[0.02, 0.9, -0.35, 0.2], [-0.01, 0.23, -0.8, 0.51], [0, -0.34, 0.17, 0.9]];
  const axes = (q) => {
    const len = Math.hypot(...q), [w, x, y, z] = q.map((v) => v / len);
    return [
      [1 - 2 * (y * y + z * z), 2 * (x * y + w * z), 2 * (x * z - w * y)],
      [2 * (x * y - w * z), 1 - 2 * (x * x + z * z), 2 * (y * z + w * x)],
      [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)],
    ];
  };
  writeFileSync(ply, plyOf(turns.map((q, i) => [i, 0, 0, 1, 0, 0, logit(0.8), -2, -4, -6, ...q])));
  await splatLod({ ply, out, max: turns.length });
  const rotated = readSpz(readFileSync(out)).splats;
  assert.equal(rotated.length, turns.length);
  rotated.forEach(({ rot, scale }, i) => {
    near(scale.map(Math.log), [-2, -4, -6], 1e-6, 'same scale on each axis');
    const wanted = axes(turns[i]);
    axes(rot).forEach((axis, j) => {
      const dot = axis.reduce((s, v, k) => s + v * wanted[j][k], 0);
      assert.ok(Math.abs(dot) > Math.cos(1.7 * Math.PI / 180), 'ellipsoid axis within 1.7 degrees');
    });
  });

  rmSync(dir, { recursive: true, force: true });
  passed++;
  console.log('  ok club site copies: SPZ (version 2, gzipped), the splats that look biggest from the nearest photo (k-d tree), levelled like the .splat ones');
})();

await (async () => {
  // Sharing a splat on the club's GitHub Pages site: a lighter copy in app/splats/<name>/, listed in index.json,
  // committed on its own and pushed. Here the repository's "GitHub" is a local bare repository (git's insteadOf).
  const PUB = await import('../station/lib/publish.mjs');
  assert.equal(PUB.pagesUrl('https://github.com/RegentScroll909/splatscout.git'), 'https://regentscroll909.github.io/splatscout/');
  assert.equal(PUB.pagesUrl('git@github.com:club/club.github.io.git'), 'https://club.github.io/');
  assert.equal(PUB.pagesUrl('https://gitlab.com/club/site.git'), null, 'not GitHub: no Pages site');
  const info = { building: 'Hayden Library Concourse', room: 'Tezt7 (east)', created: '2026-11-29T22:59:00Z' };
  assert.equal(PUB.shareName(info), 'hayden-library-concourse-tezt7-east-2026-11-29');
  assert.equal(PUB.shareName(info, new Set(['hayden-library-concourse-tezt7-east-2026-11-29'])), 'hayden-library-concourse-tezt7-east-2026-11-29-2', 'a name already taken gets a number');
  assert.equal(PUB.shareName({ building: 'Café Ñandú', room: '' }).startsWith('cafe-nandu-'), true, 'plain letters only');

  const sh = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const top = mkdtempSync(join(tmpdir(), 'pub-')), remote = join(top, 'remote.git'), root = join(top, 'repo');
  sh(top, 'init', '-q', '--bare', '-b', 'main', remote);
  mkdirSync(root);
  sh(root, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'test@example.com'], ['user.name', 'Test'], ['core.autocrlf', 'false'], [`url.${remote}.insteadOf`, 'https://github.com/club/scout.git']]) sh(root, 'config', k, v);
  sh(root, 'remote', 'add', 'origin', 'https://github.com/club/scout.git');
  mkdirSync(join(root, 'app', 'splats'), { recursive: true });
  writeFileSync(join(root, 'app', 'splats', 'index.json'), '{"splats": []}\n');
  writeFileSync(join(root, 'README.md'), 'first\n');
  sh(root, 'add', '-A');
  sh(root, 'commit', '-qm', 'init');
  sh(root, 'push', '-q', 'origin', 'main');
  // A library splat (five splats, one of them nearly see-through) with its info.
  const props = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const five = [[0.2, 0.1, -0.3, 0.9, 0.08], [0.5, 0.5, 0.5, 0.6, 0.01], [5, 0, 0, 0.95, 0.3], [0, 0, 0.1, 0.01, 0.2], [-0.4, 0.2, 0.6, 0.7, 0.05]];
  const body = Buffer.alloc(five.length * props.length * 4);
  five.forEach(([x, y, z, a, s], i) => [x, y, z, 1, -0.5, 0, Math.log(a / (1 - a)), Math.log(s), Math.log(s / 2), Math.log(s / 4), 1, 0, 0, 0].forEach((v, k) => body.writeFloatLE(v, (i * props.length + k) * 4)));
  const lib = join(top, 'library', 'Hayden', 'Tezt7', 'stamp');
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, 'scene.ply'), Buffer.concat([Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex ${five.length}\n${props.map((p) => `property float ${p}\n`).join('')}end_header\n`, 'latin1'), body]));
  writeFileSync(join(lib, 'thumb.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  writeFileSync(join(lib, 'info.json'), JSON.stringify({ ...info, photos: 409, view: { position: [1, 0, 2], lookAt: [0, 0, 0], up: [0, 1, 0] } }));
  // Other work in progress in the folder (changed and staged): publishing must leave it alone.
  writeFileSync(join(root, 'README.md'), 'work in progress\n');
  sh(root, 'add', 'README.md');
  // Started from the club PC's desktop, SplatStation got a PATH without git, though git is installed ("git isn't
  // installed", Nov 2026). It runs the git config.mjs finds in its install folder instead. Here PATH has no git at all.
  const { detectTools } = await import('../station/lib/config.mjs');
  const gitOnPath = detectTools().git, PATH = process.env.PATH;
  let share, r;
  process.env.PATH = join(top, 'no-tools');
  try {
    PUB.useGit(null);
    assert.match((await PUB.repoState(root)).problem, /git wasn't found on this PC/);
    const gitExe = detectTools().git;
    if (process.platform === 'win32' && existsSync(join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe'))) assert.match(gitExe || '', /Git[\\/]cmd[\\/]git\.exe$/i, 'found in its install folder');
    PUB.useGit(gitExe || gitOnPath);
    assert.ok((await PUB.repoState(root)).ok);
    // With its walk map (walkMapFor's, cache key and all), for walk mode on the site.
    const walkMap = { key: '2|123|456|0.000,1.000,0.000', version: 2, cell: 0.1, x0: -1, z0: -1, W: 2, H: 1, floorY: -1.5, eye: 1.6, rot: [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: 1, start: { x: 0, z: 0, yaw: 0 }, outline: [[[-1, -1], [0.5, -1], [0, 0]]], cells: 'AQE=' };
    share = await PUB.writeShare({ root, folder: lib, title: 'Tezt7, Hayden', credit: 'ASU 3D Campus Club', walk: walkMap });
    r = await PUB.commitAndPush(root, share.files, 'Publish splat: Tezt7');
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(share.name, 'hayden-library-concourse-tezt7-east-2026-11-29');
  const meta = JSON.parse(readFileSync(join(root, 'app', 'splats', share.name, 'splat.json'), 'utf8'));
  assert.deepEqual([meta.title, meta.credit, meta.splats, meta.original, meta.files.full.file, meta.files.light, meta.thumb, meta.walk, meta.view.up], ['Tezt7, Hayden', 'ASU 3D Campus Club', 4, 5, 'scene.spz', undefined, 'thumb.jpg', 'walk.json', [0, 1, 0]], 'a small splat gets no lighter copy; the see-through splat is left out');
  const { readSpz } = await import('../station/lib/splatlod.mjs');
  const spzFile = readFileSync(join(root, 'app', 'splats', share.name, 'scene.spz'));
  assert.deepEqual([readSpz(spzFile).count, meta.files.full.bytes], [4, spzFile.length], 'an SPZ copy, its size in splat.json (the site checks the download against it)');
  const pubWalk = JSON.parse(readFileSync(join(root, 'app', 'splats', share.name, 'walk.json'), 'utf8'));
  assert.ok(!('key' in pubWalk) && pubWalk.cells === 'AQE=' && pubWalk.eye === 1.6 && JSON.stringify(pubWalk.outline) === '[[[-1,-1],[0.5,-1],[0,0]]]', 'the walk map goes on the site with its scan outline (the barriers), without this PC\'s cache key');
  // The site walks with SplatStation's own code: app/js/walk.js is a copy of station/web/walk.js, and stays one.
  const src = (f) => readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(src('../app/js/walk.js'), src('../station/web/walk.js'), 'app/js/walk.js must stay the same as station/web/walk.js: change both');
  // The site's viewer reads both: SPZ copies, and the .splat ones shared before December 2026.
  const viewPage = src('../app/view.html');
  assert.ok(viewPage.includes('spz ? SplatFileType.SPZ : SplatFileType.SPLAT') && viewPage.includes('/\\.spz$/i.test(pick.file)'), 'app/view.html picks the file type by its extension');
  assert.ok(r.pushed && r.commit, JSON.stringify(r));
  assert.deepEqual(sh(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(),
    ['scene.spz', 'splat.json', 'thumb.jpg', 'walk.json'].map((f) => `app/splats/${share.name}/${f}`).concat('app/splats/index.json'), 'only the splat went in');
  assert.equal(sh(remote, 'rev-parse', 'main'), sh(root, 'rev-parse', 'HEAD'), 'and it is on "GitHub"');
  assert.equal(sh(root, 'diff', '--cached', '--name-only'), 'README.md', 'the work in progress is still staged, not committed');
  assert.deepEqual(PUB.readIndex(root).splats.map((s) => s.name), [share.name]);
  // Updating a splat shared before SPZ (Dec 2026): the same link, and its old .splat copy goes in the same commit.
  const oldCopy = `app/splats/${share.name}/scene.splat`;
  writeFileSync(join(root, oldCopy), Buffer.alloc(64));
  sh(root, 'add', '--', oldCopy);
  sh(root, 'commit', '-qm', 'a copy shared before SPZ', '--', oldCopy);
  sh(root, 'push', '-q', 'origin', 'main');
  writeFileSync(join(lib, 'info.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(lib, 'info.json'), 'utf8')), published: { name: share.name } }));
  const update = await PUB.writeShare({ root, folder: lib, title: 'Tezt7, Hayden', credit: 'ASU 3D Campus Club', walk: walkMap });
  const updated = await PUB.commitAndPush(root, update.files, 'Publish splat: Tezt7');
  assert.ok(update.name === share.name && updated.pushed, JSON.stringify(updated));
  assert.deepEqual(sh(root, 'ls-files', '--', `app/splats/${share.name}`).split('\n').map((f) => f.split('/').pop()).sort(), ['scene.spz', 'splat.json', 'thumb.jpg', 'walk.json'], 'the old .splat copy is gone from the repository');
  assert.ok(!existsSync(join(root, oldCopy)));
  // Publishing would push other unpushed work too: refused, nothing committed.
  sh(root, 'commit', '-qm', 'local work');
  const again = await PUB.writeShare({ root, folder: lib, title: 'Tezt7 again' });
  assert.ok(JSON.parse(readFileSync(join(root, 'app', 'splats', again.name, 'splat.json'), 'utf8')).walk === null && !existsSync(join(root, 'app', 'splats', again.name, 'walk.json')), 'no walk map: no walk mode on the site');
  await assert.rejects(PUB.commitAndPush(root, again.files, 'Publish splat'), /1 commit not on GitHub yet/);
  await PUB.restorePaths(root, again.files);
  assert.equal(JSON.parse(readFileSync(join(root, 'app', 'splats', share.name, 'splat.json'), 'utf8')).title, 'Tezt7, Hayden', 'the refused copy was put back as it was');
  assert.ok(existsSync(join(root, 'app', 'splats', share.name, 'walk.json')), 'its walk map too');
  sh(root, 'reset', '-q', '--soft', 'HEAD~1');
  // GitHub has moved on: refused until it's pulled.
  const other = join(top, 'other');
  sh(top, 'clone', '-q', '-b', 'main', remote, other);
  for (const [k, v] of [['user.email', 'o@example.com'], ['user.name', 'O']]) sh(other, 'config', k, v);
  writeFileSync(join(other, 'NEWS.md'), 'news\n');
  sh(other, 'add', 'NEWS.md');
  sh(other, 'commit', '-qm', 'news');
  sh(other, 'push', '-q', 'origin', 'main');
  await assert.rejects(PUB.commitAndPush(root, PUB.removeShare(root, share.name), 'Unpublish'), /GitHub has 1 commit this PC doesn't/);
  sh(root, 'restore', '--source=HEAD', '--staged', '--worktree', '--', 'app/splats');
  sh(root, 'pull', '-q', '--no-rebase', 'origin', 'main');
  // Unpublished: the folder and its entry go in one commit.
  const gone = await PUB.commitAndPush(root, PUB.removeShare(root, share.name), 'Unpublish splat: Tezt7');
  assert.ok(gone.pushed);
  assert.ok(!existsSync(join(root, 'app', 'splats', share.name)) && PUB.readIndex(root).splats.length === 0);
  // Not on main, or not a GitHub repository: nothing to publish to.
  sh(root, 'checkout', '-q', '-b', 'side');
  assert.match((await PUB.repoState(root)).problem, /branch side/);
  sh(root, 'checkout', '-q', 'main');
  sh(root, 'remote', 'set-url', 'origin', 'https://gitlab.com/club/scout.git');
  assert.match((await PUB.repoState(root)).problem, /isn't a GitHub repository/);
  // The sizes it keeps to (GitHub refuses files over 100 MB and warns over 50; a Pages site is 1 GB at most): an SPZ
  // copy is 19 bytes a splat before gzip, so under 50 MB even if gzip saved nothing.
  const { SPZ_ROW } = await import('../station/lib/splatlod.mjs');
  assert.ok(PUB.FULL_MAX * SPZ_ROW + 16 < 50 * 1048576 && PUB.SITE_BUDGET < 1024 * 1048576);
  // Where the photos were taken, for picking the splats: the cameras kept beside the splat (levelled: turned back to
  // the splat's own coordinates), else the job's (walkInputs), never the start view standing in for them.
  const camsDir = join(top, 'cams');
  mkdirSync(camsDir);
  assert.deepEqual(PUB.photoSpots(camsDir), [], 'nothing to go on: the biggest splats, as before');
  const fromJob = [{ name: 'p1.jpg', C: [1, 2, 3], fwd: [0, 0, 1] }, { name: 'p2.jpg', C: [4, 5, 6], fwd: [0, 0, 1] }];
  assert.deepEqual(PUB.photoSpots(camsDir, fromJob), [[1, 2, 3], [4, 5, 6]]);
  assert.deepEqual(PUB.photoSpots(camsDir, [{ name: 'start', C: [0, 1.6, 0], fwd: [0, 0, 1] }]), [], 'the start view is no photo');
  // Levelled by a quarter turn about x (y ← -z, z ← y): kept as [1, -3, 2] for the splat's [1, 2, 3].
  writeFileSync(join(camsDir, 'scene.cameras.json'), JSON.stringify({ version: 1, rot: [1, 0, 0, 0, 0, -1, 0, 1, 0], cams: [[1, -3, 2, 0, 0, 1, 0, 1, 0]] }));
  near(PUB.photoSpots(camsDir, fromJob)[0], [1, 2, 3], 1e-12, 'the kept cameras come first, back in splat coordinates');
  passed++;
  console.log('  ok sharing a splat: an SPZ copy (picked by its photos) and its walk map on the club site, committed alone and pushed (by the git in its install folder when PATH has none), an update dropping a .splat copy shared before; refused when it would push other work or GitHub moved on');
})();

globalThis.fetch = realFetch;

console.log(`\n${passed} checks passed`);
