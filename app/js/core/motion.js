// Motion analysis: speed, "turning in place" detection, and (for orientation-only tracking)
// separating image motion caused by rotation from motion caused by moving (parallax).

import { DEG, clamp } from './math.js';

/**
 * Sliding window over recent motion: how much the view rotated vs how much the camera moved.
 * `trans` is metres in AR mode or the parallax odometer (frame widths) in camera mode.
 */
export class MotionWindow {
  constructor(seconds = 3) {
    this.seconds = seconds;
    this.samples = [];
  }
  push(t, rotDeg, trans) {
    this.samples.push({ t, rotDeg, trans });
    while (this.samples.length && t - this.samples[0].t > this.seconds) this.samples.shift();
  }
  totals() {
    let rot = 0, trans = 0;
    for (const s of this.samples) {
      rot += s.rotDeg;
      trans += s.trans;
    }
    return { rot, trans };
  }
  /** True when the user has been turning a lot without moving. */
  rotatingInPlace(sixdof) {
    const { rot, trans } = this.totals();
    return sixdof ? rot > 25 && trans < 0.12 : rot > 25 && trans < 0.05;
  }
}

/**
 * Orientation-only (camera mode) parallax estimator.
 * Gyro rotation predicts how the image should move; whatever image motion is left over
 * (plus zoom and non-rigid flow) must come from the camera physically moving.
 */
export class Parallax3DoF {
  constructor(flowWidth, hfovDeg) {
    this.w = flowWidth;
    this.f = this.w / 2 / Math.tan((hfovDeg * DEG) / 2);
    this.gain = 1; // learned correction of the focal length estimate
    this.odo = 0;
  }

  /**
   * @param flow FlowTracker result (pixels at flow scale) for the interval
   * @param omega angular velocity in the camera frame (rad/s) [x right, y up, z back]
   * @param dt seconds
   */
  update(flow, omega, dt) {
    if (!flow || dt <= 0) return { flowSpeed: 0, transRate: 0, transWidths: 0 };
    const px = this.f * this.gain * omega[1] * dt;
    const py = this.f * this.gain * omega[0] * dt;
    const pmag2 = px * px + py * py;
    // Learn the gain during clear rotations with a rigid-looking image motion.
    if (pmag2 > 4 && flow.resid < 1.2 && Math.abs(flow.scale - 1) < 0.02) {
      const r = (flow.tx * px + flow.ty * py) / pmag2;
      if (r > 0.5 && r < 1.8) this.gain = clamp(this.gain * (0.9 + 0.1 * r), 0.6, 1.6);
    }
    const ex = flow.tx - px, ey = flow.ty - py;
    const residualPx = Math.hypot(ex, ey) + Math.abs(flow.scale - 1) * (this.w / 2) + 0.5 * flow.resid;
    // Ignore sub-pixel noise.
    const transWidths = Math.max(0, residualPx - 0.6) / this.w;
    this.odo += transWidths;
    return {
      flowSpeed: Math.hypot(flow.tx, flow.ty) / this.w / dt,
      transRate: transWidths / dt,
      transWidths,
    };
  }
}

/**
 * Expected motion blur risk (0..1) from rotation and translation speed: the image motion in pixels
 * during a typical indoor exposure (~1/60 s), measured at a 1920 px long side (the resolution splats
 * are trained at). ~1.5 px is invisible, ~8 px is clearly smeared. Using the camera's real focal
 * length matters: the Pixel's AR camera is only ~35° wide in portrait, so a frame-width measure would
 * call gentle motion blurry.
 * @param {number} rotSpeedDeg rotation speed (°/s)
 * @param {number|null} linSpeed translation speed (m/s), null when unknown
 * @param {number} depthM distance to the surfaces (m)
 * @param {{fx:number, w:number, h:number}} [intr] camera intrinsics
 */
export function blurRisk(rotSpeedDeg, linSpeed, depthM, intr) {
  const f = intr && intr.fx ? (intr.fx * 1920) / Math.max(intr.w, intr.h) : 1500;
  const ang = rotSpeedDeg * DEG + (linSpeed != null && depthM > 0 ? linSpeed / depthM : 0);
  const px = (ang * f) / 60;
  return clamp((px - 1.5) / 6.5, 0, 1);
}

// Five spots of a photo: its middle, and halfway out to the corners (rolling the phone moves only those).
const SPOTS = [[0, 0], [-0.25, -0.25], [0.25, -0.25], [-0.25, 0.25], [0.25, 0.25]];

/**
 * How far the picture moves between two camera poses: px in the photo, for surfaces `depth` metres away (average of
 * five spots). Turning and walking can cancel out, as when circling something, which adding up their speeds misses.
 * @param {ArrayLike<number>} a camera-to-world pose (column-major)
 * @param {ArrayLike<number>} b
 * @param {number} depth
 * @param {{fx:number, fy:number, w:number, h:number}} intr
 */
export function viewShift(a, b, depth, intr) {
  let sum = 0, n = 0;
  for (const [u, v] of SPOTS) {
    const px = u * intr.w, py = v * intr.h;
    const x = (px / intr.fx) * depth, y = (py / intr.fy) * depth;
    const dx = a[12] + a[0] * x + a[4] * y - a[8] * depth - b[12];
    const dy = a[13] + a[1] * x + a[5] * y - a[9] * depth - b[13];
    const dz = a[14] + a[2] * x + a[6] * y - a[10] * depth - b[14];
    const z = -(dx * b[8] + dy * b[9] + dz * b[10]);
    if (z < 0.05) continue;
    sum += Math.hypot((intr.fx * (dx * b[0] + dy * b[1] + dz * b[2])) / z - px, (intr.fy * (dx * b[4] + dy * b[5] + dz * b[6])) / z - py);
    n++;
  }
  return n ? sum / n : 0;
}

// The score a photo gets, and what photos with that score really were (px of smear). Fitted to 9,869 photos of 15
// real scans: how smeared each one is shows in the same spots of the building seen by its other photos.
const SMEAR = { base: -9.35, soft: -5.44, sharp: 2.03, motion: 1.6, drop: 4.5 };
const SMEAR_PX = [[-4, 1.15], [-2.7, 1.27], [-2.15, 1.43], [-1.7, 1.7], [-1.2, 1.95], [-0.65, 2.2], [-0.1, 2.5], [0.45, 2.9], [0.95, 3.35], [1.45, 3.65], [2.1, 4], [2.9, 4.6], [3.7, 5.2], [6, 7]];
// How long a look is compared with the ones before it (s): long enough for a shaking hand to have had a calm moment,
// short enough to be the same part of the room.
const COMPARE = 1.5;
// The sharpest fifth of every one of those scans was steeper than this. A camera that never gets there is a softer
// one, and is judged against its own best.
const SOFTEST = -1.7;

/** From this many px on, a photo is marked as blurry. */
export const SMEARED_PX = 3.5;

/**
 * Judges how smeared a photo is, from its edges at full size (edgeSteepness), how fast the picture moved, and how
 * steep the edges were a moment before.
 */
export class SmearGauge {
  constructor() {
    this.seen = []; // the softer direction of the last 120 looks
    this.recent = []; // the looks of the last COMPARE seconds
  }

  /**
   * @param {{x:number, y:number}} edge
   * @param {number|null} motion px/s in the photo when it was taken (viewShift)
   * @param {number} t when it was taken (s)
   * @returns {{px:number, steady:number, drop:number}} px: the estimated smear (sharp: under 2). steady: for choosing
   *   between moments a fraction of a second apart, higher is sharper. drop: how much steeper the edges were a moment
   *   before (0: these are the steepest).
   */
  judge(edge, motion, t) {
    // A moving camera smears one direction and leaves the one across it alone: the softer one tells how much, and
    // a sharp one beside it says that it's motion, not a soft subject.
    let soft = Math.min(edge.x, edge.y), sharp = Math.max(edge.x, edge.y);
    const fast = Math.log(1 + (motion == null ? 250 : Math.max(0, motion)) / 100);
    const steady = soft + 0.3 * sharp - 0.07 * fast;
    // Crisp print still looks fairly crisp when it's smeared by 3 px, softer things never do: that the same part of
    // the room had steeper edges a moment ago tells the two apart.
    this.recent = this.recent.filter((r) => r.t <= t && t - r.t <= COMPARE);
    this.recent.push({ t, ...edge });
    const drop = Math.max(...this.recent.map((r) => Math.max(r.x - edge.x, r.y - edge.y)));
    this.seen.push(soft);
    if (this.seen.length > 120) this.seen.shift();
    if (this.seen.length >= 15) {
      const best = [...this.seen].sort((p, q) => p - q)[Math.floor(this.seen.length * 0.8)];
      const lift = clamp(SOFTEST - best, 0, 0.5);
      soft += lift;
      sharp += lift;
    }
    const s = SMEAR.base + SMEAR.soft * soft + SMEAR.sharp * sharp + SMEAR.motion * fast + SMEAR.drop * drop;
    let i = 1;
    while (i < SMEAR_PX.length - 1 && s > SMEAR_PX[i][0]) i++;
    const [a, p] = SMEAR_PX[i - 1], [b, q] = SMEAR_PX[i];
    return { px: p + clamp((s - a) / (b - a), 0, 1) * (q - p), steady, drop };
  }
}
