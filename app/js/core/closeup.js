// Close-ups of things worth reading in the splat: signs, room numbers, plaques, notices.
//
// The phone's AR camera sees about 0.73 mm of a wall per pixel for each metre it is away (1920 px across 70°),
// so from 2–4 m, where most photos are taken, small print (letters ~3 mm tall) is a blur in the photos
// themselves and no splat can bring it back. From about 0.6 m it's legible. Which things matter is for the
// person scanning to say (a detector would also flag brick, carpet and ceiling tiles), so they aim the centre
// cross at the thing and tap Close-up. This plans photos of it from that close: straight on and from either
// side, because one view of a sign trains a flat decal that floats when seen from anywhere else. It then guides
// to each view the way the gap markers do (walk to the marker, come closer, aim, hold steady) and says when a
// photo there is due. The session takes the photos and records them as close-ups (pass "closeup").

import { DEG, v3, clamp, angleBetween, posePosition, poseForward } from './math.js';

export const CLOSE_DIST = 0.6; // m from the thing for its photos
export const CLOSE_MAX = 0.8; // m: farther than this, a photo isn't a close-up
export const CLOSE_MIN = 0.45; // m: closer than this, a frame covers too little to match (the coach says so too)
export const SIDE_ANGLE = 28; // degrees to either side of straight on
const AT = 0.45; // m from a view's floor marker: standing on it
const AIM_OK = 15; // degrees: aimed at the thing
const VIEW_TOL = 15; // degrees around the thing: a photo counts for the view it's within this of
const STUCK = 20; // s on one view before the Skip button shows

const norm2 = (d) => {
  const l = Math.hypot(d[0], d[2]);
  return l > 1e-6 ? [d[0] / l, 0, d[2] / l] : null;
};
/** d turned by `a` radians about the vertical. */
const rotY = (d, a) => [d[0] * Math.cos(a) + d[2] * Math.sin(a), 0, -d[0] * Math.sin(a) + d[2] * Math.cos(a)];
/** Signed angle (radians) about the vertical from horizontal direction a to b, matching rotY. */
const angleY = (a, b) => Math.atan2(a[2] * b[0] - a[0] * b[2], a[0] * b[0] + a[2] * b[2]);

export class CloseUp {
  /**
   * @param {object} o
   * @param {string} o.id
   * @param {number[]} o.point the thing, on its surface (the coordinates shown)
   * @param {number[]|null} o.normal its surface's normal when known (an AR hit), else null
   * @param {number[]} o.from where the phone was when it was marked
   * @param {number} o.floorY
   * @param {number} o.t
   */
  constructor({ id, point, normal = null, from, floorY, t }) {
    this.id = id;
    this.point = point.slice();
    this.floorY = floorY;
    this.t0 = t;
    // Seen from in front of its own surface when that's known and upright, else from where the phone was.
    const toPhone = norm2([from[0] - point[0], 0, from[2] - point[2]]);
    let n = normal && Math.hypot(normal[0], normal[2]) > 0.6 ? norm2(normal) : null;
    if (n && toPhone && n[0] * toPhone[0] + n[2] * toPhone[2] < 0) n = [-n[0], 0, -n[2]]; // the side the phone is on
    this.facing = n || toPhone || [0, 0, 1];
    // The phone at the thing's height when it can be held there; a sign above a door is looked up at.
    const eye = clamp(point[1], floorY + 0.6, floorY + 1.9);
    const dy = point[1] - eye;
    const flat = Math.sqrt(Math.max(0.3 * 0.3, CLOSE_DIST * CLOSE_DIST - dy * dy));
    this.reach = Math.hypot(flat, dy); // how close the phone can get to it
    this.views = [0, -SIDE_ANGLE, SIDE_ANGLE].map((a, i) => {
      const d = rotY(this.facing, a * DEG);
      const pos = [point[0] + d[0] * flat, eye, point[2] + d[2] * flat];
      return { i, angle: a, pos, aim: v3.norm(v3.sub(point, pos)), stand: [pos[0], floorY, pos[2]], done: false, skipped: false, photos: [] };
    });
    this._for = null;
    this.since = t;
    this.closing = false;
  }

  /** The next view still to take, or null. */
  get next() {
    return this.views.find((v) => !v.done && !v.skipped) || null;
  }

  get complete() {
    return !this.next;
  }

  get photoCount() {
    return this.views.reduce((s, v) => s + v.photos.length, 0);
  }

  /** How far the phone may be for a close-up (more for a thing it can't get near, like a sign up high). */
  get maxRange() {
    return Math.max(CLOSE_MAX, this.reach + 0.15);
  }

  /** The view a photo from here, aimed this way, counts for: null when it's too far, too near or not aimed at it. */
  viewFor(pos, fwd) {
    const to = v3.sub(this.point, pos), range = v3.len(to);
    if (range > this.maxRange || range < CLOSE_MIN || angleBetween(fwd, v3.norm(to)) > AIM_OK * 1.5 * DEG) return null;
    const side = norm2([pos[0] - this.point[0], 0, pos[2] - this.point[2]]);
    if (!side) return null;
    const a = angleY(this.facing, side) / DEG;
    let best = null;
    for (const v of this.views) {
      const off = Math.abs(a - v.angle);
      if (off <= VIEW_TOL && (!best || off < best.off)) best = { v, off };
    }
    return best ? best.v : null;
  }

  /** A photo was taken: it counts for its view, if it's one. Returns the view or null. */
  onPhoto(pose, frameId) {
    const v = this.viewFor(posePosition(pose), poseForward(pose));
    if (!v) return null;
    v.photos.push(frameId);
    v.done = true;
    return v;
  }

  /** Skip the view the guide points at (can't get there: a desk in the way). */
  skip(t) {
    const v = this.next;
    if (v) v.skipped = true;
    this.since = t;
  }

  /**
   * Guidance (about twice a second), shaped like the gap guide's so the session's arrow, markers and photo
   * trigger work the same: walk to the marker, come close, aim, hold steady.
   */
  update({ pos, fwd, t }) {
    const v = this.next;
    const done = this.views.filter((x) => x.done).length, total = this.views.length;
    if (!v) return { mode: 'closeup', closeup: this, next: null, complete: true, progress: 1, done, total, trail: [], instruction: null };
    if (this._for !== v) {
      this._for = v;
      this.since = t;
      this.closing = false;
    }
    const fy = this.floorY;
    const distTo = Math.hypot(v.pos[0] - pos[0], v.pos[2] - pos[2]);
    const to = v3.sub(this.point, pos), range = v3.len(to);
    const aimDir = v3.norm(to);
    const offAim = angleBetween(fwd, aimDir) / DEG;
    // On this view's side of the thing (a little inside what counts, so its photo does), and near enough to it.
    const side = norm2([pos[0] - this.point[0], 0, pos[2] - this.point[2]]);
    const onLine = !!side && Math.abs(angleY(this.facing, side) / DEG - v.angle) <= VIEW_TOL - 3;
    const at = distTo <= AT || (onLine && range <= this.maxRange + 0.4);
    const far = range > this.maxRange - 0.05, near = range < CLOSE_MIN;
    // Once close, aim; a little hysteresis so the arrow doesn't flick between "aim" and "hold".
    if (!at || !onLine || far || near) this.closing = false;
    else if (this.closing ? offAim < 18 : offAim > 22) this.closing = !this.closing;
    const phase = !at ? 'walk' : !onLine || far || near ? 'go' : this.closing ? 'aim' : 'hold';
    // Coming closer (or backing off): the point at the right distance on the line to the thing.
    const want = Math.min(CLOSE_DIST, this.maxRange - 0.1);
    const back = range > 1e-6 ? v3.scale(v3.sub(pos, this.point), 1 / range) : v.aim.map((x) => -x);
    const spot = v3.add(this.point, v3.scale(back, Math.max(want, CLOSE_MIN + 0.05)));
    const n = `${done + 1} of ${total}`;
    const cm = Math.round(CLOSE_DIST * 100);
    const instruction =
      phase === 'walk'
        ? { title: `Close-up ${n}: walk to the marker`, detail: `Stand on the ring on the floor (${distTo.toFixed(1)} m), about ${cm} cm from what you marked.` }
        : phase === 'go'
          ? !onLine
            ? { title: 'Step onto the marker', detail: `This close-up is from ${v.angle ? `${Math.abs(v.angle)}° to one side` : 'straight in front'}: move along until you're on the ring.` }
            : far
              ? { title: 'Closer', detail: `Bring the phone to about ${cm} cm from it (it's ${Math.round(range * 100)} cm now). Small print needs it that close.` }
              : { title: 'A little farther back', detail: `About ${cm} cm from it: any closer and the photo covers too little to match the others.` }
          : phase === 'aim'
            ? { title: 'Aim at it', detail: 'Turn slowly to put the centre cross on what you marked.' }
            : { title: `Hold steady: close-up ${n}`, detail: 'Taking the close-up.' };
    return {
      mode: 'closeup', closeup: this, next: v, complete: false, progress: done / total, done, total,
      aimPoint: this.point, aimDir, offAim, distTo, range, instruction, phase,
      carrot: phase === 'go' && onLine ? spot : [v.pos[0], fy, v.pos[2]],
      wantPhoto: at && onLine && !far && !near && offAim < AIM_OK,
      stuck: t - this.since > STUCK,
      trail: phase === 'walk' ? [[pos[0], fy, pos[2]], [v.pos[0], fy, v.pos[2]]] : [],
      stand: [v.pos[0], fy, v.pos[2]],
      ghost: phase === 'walk' ? { pos: v.pos, aim: v.aim } : null,
    };
  }

  /** What's kept with the capture: the thing, where it was seen from, and its photos. */
  record() {
    return {
      id: this.id,
      point: this.point.map((x) => Math.round(x * 1000) / 1000),
      facing: this.facing.map((x) => Math.round(x * 1000) / 1000),
      t: this.t0,
      views: this.views.length,
      done: this.views.filter((v) => v.done).length,
      skipped: this.views.filter((v) => v.skipped).length,
      photos: this.views.flatMap((v) => v.photos),
    };
  }
}
