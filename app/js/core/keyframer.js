// Keyframe selection: decides WHEN a new photo is needed (novelty) and WHICH frame to keep
// (the sharpest frame seen while the photo is due). It works while walking: the search starts a
// little before the photo is due and keeps the best frame of the stretch, it doesn't wait for the
// user to stop.

import { DEG, clamp, poseForward, posePosition, angleBetween, v3 } from './math.js';

// overlap: scales the spacing between photos. minRelSharp: sharpness (relative to the best recent
// frames) that counts as good. calmRisk: predicted motion blur below which a frame counts as good
// regardless (a plain wall is never "sharp"). window: how long to look for a better frame once due.
// sharpPx, finePx: with the smear measured on the full-size photo (AR mode), what is taken at once and what is
// good enough after a look around.
export const STRICTNESS = {
  relaxed: { overlap: 1.2, minRelSharp: 0.45, calmRisk: 0.35, window: 0.35, sharpPx: 2.1, finePx: 2.7 },
  standard: { overlap: 1.0, minRelSharp: 0.55, calmRisk: 0.25, window: 0.45, sharpPx: 1.8, finePx: 2.2 },
  strict: { overlap: 0.8, minRelSharp: 0.7, calmRisk: 0.15, window: 0.6, sharpPx: 1.6, finePx: 1.9 },
};

export class Keyframer {
  /**
   * @param {object} o
   * @param {number} o.hfovDeg horizontal field of view of the capture camera
   * @param {'6dof'|'3dof'} o.tracking
   * @param {keyof STRICTNESS} [o.strictness]
   */
  constructor({ hfovDeg = 65, tracking = '6dof', strictness = 'standard' } = {}) {
    this.tracking = tracking;
    this.cfg = STRICTNESS[strictness] || STRICTNESS.standard;
    this.setFov(hfovDeg);
    this.reset();
  }

  setFov(hfovDeg) {
    // ~15% of the field of view per keyframe keeps ~85% overlap between neighbours.
    this.rotTrigger = clamp(0.15 * hfovDeg, 7, 16) * this.cfg.overlap;
  }

  reset() {
    this.last = null; // {t, fwd, pos, odo}
    this.disp = 0; // accumulated image displacement since last keyframe (frame widths, camera mode)
    this.seeking = false;
    this.seekStart = 0;
    this.best = null;
    this.forced = false;
  }

  /** Make a photo due now (the user is standing where the guide wants a new viewpoint). */
  request() {
    this.forced = true;
  }

  /** Seconds from one look to the next: a little more often while every moment so far is smeared. */
  get lookEvery() {
    return this.best && this.best.smear > this.cfg.finePx ? 0.09 : 0.12;
  }

  /** Accumulate image motion between analysis ticks (camera mode). */
  addDisplacement(widths) {
    this.disp += widths;
  }

  /**
   * How "new" the current view is compared with the last keyframe. >= 1 means a keyframe is due.
   * @param s {t, pose, odo, depthMed}
   */
  novelty(s) {
    if (!this.last) return 10;
    const fwd = poseForward(s.pose);
    const rot = angleBetween(fwd, this.last.fwd) / DEG / this.rotTrigger;
    let trans = 0;
    if (this.tracking === '6dof' && this.last.pos) {
      const depth = s.depthMed > 0 ? s.depthMed : 2.5;
      // About a tenth of the distance to the surfaces: ~90% overlap, plenty of parallax.
      const trig = clamp(0.1 * depth, 0.15, 0.5) * this.cfg.overlap;
      trans = v3.dist(posePosition(s.pose), this.last.pos) / trig;
    } else {
      trans = Math.max(this.disp / (0.12 * this.cfg.overlap), Math.abs(s.odo - this.last.odo) / (0.09 * this.cfg.overlap));
    }
    let n = Math.max(rot, trans);
    // Don't let a slowly drifting user go too long without a photo.
    if (s.t - this.last.t > 3.5 && n > 0.35) n = Math.max(n, 1);
    if (this.forced) n = Math.max(n, 1.05);
    return n;
  }

  /**
   * Feed one evaluated candidate frame while a keyframe is due.
   * @param c {t, relSharp, blurRisk (0..1), ok (exposure/texture acceptable), novelty, data}, in AR mode also
   *   smear (px), steady (higher = sharper) and drop (0 = as sharp as any moment just before), measured on the
   *   full-size photo (motion.js, SmearGauge)
   * @returns {null | {commit: candidate, rushed: boolean}} when a frame should be committed now.
   */
  offer(c) {
    // The user turned back towards the last photo: nothing new to capture after all.
    if (c.novelty < 0.45 && !c.manual) {
      if (c.data && c.data.release) c.data.release();
      this.cancel();
      return null;
    }
    if (!this.seeking) {
      this.seeking = true;
      this.seekStart = c.t;
      this.best = null;
    }
    const q = quality(c);
    const measured = c.steady != null && this.best && this.best.steady != null;
    if (c.ok && (!this.best || (measured ? c.steady > this.best.steady : q > this.best.q))) {
      if (this.best && this.best.data && this.best.data.release) this.best.data.release();
      this.best = { ...c, q };
    } else if (c.data && c.data.release) {
      c.data.release();
    }
    const waited = c.t - this.seekStart;
    const b = this.best;
    if (!b) return null;
    if (b.smear != null) {
      // A sharp one is taken at the usual spacing, if no moment just before was clearly sharper: a hand that shakes
      // has calm moments, and the next one is a few tenths of a second away. While all of them are smeared, it looks
      // further. If no calm one comes before the step gets too wide for good overlap, the best one has to do.
      const due = c.novelty >= 1 && (waited >= this.cfg.window || c.novelty >= 1.1);
      const calm = b.smear <= this.cfg.sharpPx && b.drop <= 0.1;
      if ((c.novelty >= 0.85 && calm) || (due && b.smear <= this.cfg.finePx)) return this._take(false);
      return c.novelty >= 1.5 || waited > 2 ? this._take(false) : null;
    }
    // "Good": sharp relative to recent frames, or taken while the camera was calm (then a low score
    // just means a plain surface, not blur).
    const good = b.relSharp >= this.cfg.minRelSharp || b.blurRisk < this.cfg.calmRisk;
    // Searching starts before a photo is due (novelty ~0.6), so the chosen frame lands close to the
    // intended spacing even while walking.
    if (c.novelty >= 0.85 && b.relSharp >= 0.85 && b.blurRisk < 0.5) return this._take(false);
    if (c.novelty >= 1 && good && (waited >= this.cfg.window || c.novelty >= 1.2)) return this._take(false);
    // The user is moving on: take the best we have so overlap has no hole. "Rushed" = it isn't sharp.
    if (c.novelty >= 1.5 || waited > 2) return this._take(!good);
    return null;
  }

  _take(rushed) {
    const commit = this.best;
    this.seeking = false;
    this.best = null;
    return { commit, rushed };
  }

  /** Abort a pending search (e.g. capture paused). */
  cancel() {
    if (this.best && this.best.data && this.best.data.release) this.best.data.release();
    this.seeking = false;
    this.best = null;
  }

  /** Mark a keyframe as captured at state s. */
  committed(s) {
    // A manual shutter press bypasses _take(). Retire any earlier automatic candidate.
    this.cancel();
    this.last = {
      t: s.t,
      fwd: poseForward(s.pose),
      pos: this.tracking === '6dof' ? posePosition(s.pose) : null,
      odo: s.odo || 0,
    };
    this.disp = 0;
    this.forced = false;
  }
}

function quality(c) {
  return Math.min(1.1, c.relSharp) - 0.35 * c.blurRisk;
}
