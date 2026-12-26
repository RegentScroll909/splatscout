// Keeps the AR camera lined up with the scan.
//
//  * Every frame's pose is moved into the scan's coordinates by `xf` (a turn about the vertical axis
//    plus a shift). It's the identity until something goes wrong. (While a new part is shown on the earlier
//    map at a best guess, `xf` goes to the part's own coordinates and `view` from there to the ones shown.)
//  * When the pose jumps from one frame to the next, the phone didn't: ARCore moved its coordinates. The
//    pose carries on from where the phone was heading, so nothing stops or shifts. ARCore puts its own
//    drift right that way too: the next check against the map finds out which of the two fits.
//  * After tracking was lost, photos wait while the view is matched with the map: first as if nothing had
//    moved, then around there, then as far as the phone can have got. Held still, about a second does it,
//    and capture carries straight on. ARCore often comes back from its last pose without the turn the
//    phone made in between, so both "it kept its place" and "the phone stayed put" can be off alike.
//    Nothing fits for GIVE_UP seconds: a new part starts by itself (session.js startNewPart), shown on the
//    earlier map if the view fits it somewhere. The parts are joined on the PC, from the photos.
//  * While a part hasn't been lined up with the earlier scan, it is searched for in the background
//    (watch), without holding photos. When it's found, the coverage map is put back together. If the part is
//    shown at a guess and the view turns out to look right through the map there, it's taken off again.
//  * While capturing, recent depth is compared with older parts of the map every few seconds, so
//    drift is corrected before it smears the coverage map.
//  * Searching while photos wait (begin) is left for the Align tool and "Find my place".
//  * Along a plain hallway depth can't tell one stretch from the next: the camera image is compared
//    with the photos taken there earlier (photomatch.js), which can.

import {
  XF_ID, xf as makeXf, xfPoints, xfInverse, xfPose, xfApply, xfApplyDir, xfDelta, xfCompose, xfFromPoses, xfIsIdentity,
  floorPlanSteps, solveSteps, checkSteps, fitsWell, sureOf, keepOpen, icp, blurOf, putRight, mapFloor, flatFloor, floorOf, isBelow, poolLive, poseHeading, photoScore, slideSteps, settleSteps, fitStats, SHOWN, SURELY,
} from '../core/align.js';
import { lookAlikes, filterSteps } from '../core/photomatch.js';
import { DEG, v3, posePosition, rotationDelta, carryOn } from '../core/math.js';

const SEARCH_INTERVAL = 0.8; // s between solves while searching
const DRIFT_INTERVAL = 2.5; // s between drift checks
const CONFIRM = 1; // s after an offset is first seen, it's measured again
const OLD_MAP = 6; // s: drift is checked against map parts at least this old
const TYPICAL = 0.004; // m: how rough a phone's depth is at 1 m (blurOf in align.js), until it's known for this one
const VAGUE = 2; // a view that places the phone this many times less exactly than usual (slackOf in align.js) has to be confirmed twice
const BLIND = 4; // and one this vague settles nothing by itself
const LOOSE = 1.5; // a place found this vaguely is measured again, from several spots (_settle)
const HUNCH = 2.5; // so is the place that a single view says is off, this clearly (a right one hardly ever seems to be)
const LOOKS_ALIKE = 0.75; // photo match that tells a place from another one with the same doors and walls
const MOMENT = 2; // s of lost tracking in which nobody gets far
const BLINK = 1; // s of it that ARCore usually bridges by itself
const GAIN = 0.12; // how much better the view has to fit elsewhere (shares of its points on the map) to be off here
const SURE = 4; // and how clearly its surfaces have to be off, next to the depth's own error (sureOf in align.js)
const CLEAR = 10; // so clearly that the same view a second later will do to confirm it
const HIGHER = 1.2; // m the phone may be higher or lower than it seems, after a loss with no floor in view
const MIN_MAP = 150; // solid voxels: below this there's nothing to match a view with
const GIVE_UP = 12; // s the view may take to match after a loss before a new part starts
const NEARLY = 4; // s more when the view fits somewhere by then, only not for sure yet
const BLIP = 0.3; // s without a pose that the phone's own motion bridges
const STALL = 1; // s without any frame (another app on screen, say): as good as lost
const TRACK = 0.3; // s of poses remembered, for how the phone was moving
const TOO_FAST = 2; // m/s: nobody scans at a run, so the pose is sliding away
const BG_INTERVAL = 2.5; // s between background solves
const BG_MIN = 6; // depth frames from different spots before a background solve is worth trying
// ms of a camera frame that checks and solves may take, while photos wait for them and while they don't. One solve is
// 100 to 300 ms of work on a PC and some three times that on a phone: in one go, the picture would stand still. Where
// even that share makes the phone miss the next frame (LATE ms from one to the next), it takes more than half of two.
export const SLICE = { waiting: 20, late: 36, scanning: 10 };
const LATE = 45;

/**
 * How far a phone in the hand can stray in `gap` seconds from the steady motion it had (v m/s, w degrees/s):
 * hands push it at up to about 8 m/s² and turn it at up to about 2000 degrees/s².
 */
const strayed = (gap, v, w) => ({ dist: 0.06 + 0.04 * v + 4 * gap * gap, turn: 3 + 0.045 * w + 1000 * gap * gap });

/** How well the photos single the place out: 0 when they don't, or when another spot along the wall matches as well. */
const singledOut = (m) => (m.photoPeak != null && m.photoPeak < 0.1 ? 0 : m.photo || 0);

export class Relocalizer {
  /** @param {import('./session.js').CaptureSession} session */
  constructor(session) {
    this.s = session;
    this.xf = { yaw: 0, t: [0, 0, 0] }; // the AR frame → the map's coordinates
    this.view = null; // the map's coordinates → the ones shown (a new part shown at a best guess), or null
    this.mode = null; // null | 'check' (after a loss: photos wait while the view is matched) | 'search'
    this.bg = null; // background search for an earlier map (see watch)
    this.state = null; // check or search state for the UI
    this.recent = []; // latest depth frames (AR frame) for drift checks
    this.images = []; // camera images since the check or search started (AR frame)
    this.clock = []; // [t, voxel frame id] at each map update
    this.track = []; // the latest poses {t, pose} (AR frame)
    this.lossT = null; // when tracking was lost
    this.work = null; // the check or solve that's under way: {steps, from} (_goOn)
    this.busy = 0; // s the last frame's share of it took: the frames missed meanwhile are no loss
    this.ticked = 0; // when that was (performance.now())
    this.long = 0; // frames that still get a longer share
    this.gen = 0; // counts changes of the AR frame itself
    this.before = []; // the alignments before the latest jumps, newest first
    this.jumps = []; // when those were
    this.sign = null; // an offset seen once: {xf}
    this.since = 0; // the map as it was (a voxel frame id) when the view first didn't fit it, or 0
    this.fine = 0; // the map was right up to here (a voxel frame id): the view last fitted it well then
    this.loose = null; // a place known only roughly: {frames, tries, need}, depth from different spots since then (_settle)
    this.guessed = null; // the height is a guess: no floor was in view where the phone was found after a loss (_heightGuess)
    this.lastDrift = 0;
    this.misses = 0;
    // How rough this phone's depth is (align.js blurOf): learned from how well it fits the map while tracking is fine.
    const known = session.capture && session.capture.device && session.capture.device.depthRough;
    this.rough = known ?? TYPICAL;
    this.roughs = [];
    this.log = []; // corrections, for the capture record
  }

  get active() {
    return this.mode !== null;
  }

  /** Photos and map updates wait while this is true. */
  get holding() {
    return this.mode !== null;
  }

  /** The map this part is tracked against: the one shown, or its own while it's shown on the earlier one. */
  get map() {
    return this.s.own || this.s.voxels;
  }

  /** The AR frame → the coordinates shown. */
  get shown() {
    return this.view ? xfCompose(this.view, this.xf) : this.xf;
  }

  /**
   * Called first thing per frame (6DoF sources). Moves the pose in place into scan coordinates, so
   * everything that shares the pose array (screen projection, depth points, overlay) follows.
   */
  apply(fi) {
    if (!fi.pose) return null;
    const raw = fi.pose.slice();
    this._hit = fi.hit || null;
    this._place(fi, raw);
    return raw;
  }

  _place(fi, raw) {
    const x = this.shown, h = this._hit;
    if (xfIsIdentity(x)) {
      fi.pose.set(raw);
      if (h) fi.hit = h;
      return;
    }
    fi.pose.set(xfPose(x, raw));
    if (h) fi.hit = { p: xfApply(x, h.p), n: h.n ? xfApplyDir(x, h.n) : h.n };
  }

  /** Per frame, after apply(). Watches for lost tracking and jumps. */
  frame(fi, raw, t) {
    if (fi.trackState !== 'ok' || !raw) {
      if (this.lossT == null) this.lossT = t;
      return;
    }
    const lost = this.lossT != null, last = this.track[this.track.length - 1];
    this.lossT = null;
    if (last) {
      const gap = t - last.t, p = this._predict(t);
      if (gap - this.busy > (lost ? BLIP : STALL)) this._lost(raw, t, last.pose, { gap, pred: gap < 2 ? p : null });
      else {
        const dist = v3.dist(posePosition(p.pose), posePosition(raw)), turn = rotationDelta(p.pose, raw) / DEG;
        const max = strayed(gap, p.v, p.w);
        // Bridging a few lost frames, ARCore may have moved more than the phone can: the motion decides sooner.
        if (lost) {
          max.dist = Math.min(max.dist, 0.12 + 0.04 * p.v);
          max.turn = Math.min(max.turn, 8 + 0.045 * p.w);
        }
        if (fi.reset || dist > max.dist || turn > max.turn) this._carry(fi, raw, t, p.pose, dist, turn);
        else if (!this.mode && this._sliding(raw, t)) this._lost(raw, t, this.track[0].pose, { gap: t - this.track[0].t });
      }
    }
    this.busy = 0;
    this.track.push({ t, pose: raw });
    while (this.track.length > 2 && t - this.track[1].t > TRACK) this.track.shift();
  }

  /** Where the motion of the last moment takes the phone by time t, and how fast that was. */
  _predict(t) {
    const tr = this.track, b = tr[tr.length - 1];
    const a = tr.find((p) => p.t < b.t && b.t - p.t <= 0.15);
    if (!a) return { pose: b.pose, v: 0, w: 0 };
    const dt = b.t - a.t;
    return {
      pose: carryOn(a.pose, b.pose, (t - b.t) / dt),
      v: v3.dist(posePosition(a.pose), posePosition(b.pose)) / dt, w: rotationDelta(a.pose, b.pose) / DEG / dt,
    };
  }

  /** The pose has been racing along for a quarter of a second: ARCore is about to lose it. */
  _sliding(raw, t) {
    const a = this.track[0];
    return t - a.t >= 0.25 && v3.dist(posePosition(a.pose), posePosition(raw)) > TOO_FAST * (t - a.t);
  }

  /** A depth grid was sampled (points in the coordinates shown). */
  addDepth(g, raw, intr, t) {
    if (!g || !g.xyz.length || !raw) return;
    const f = { pts: xfPoints(xfInverse(this.shown), g.xyz), pose: raw, intr, d: g.d, nx: g.nx, ny: g.ny, t };
    this.recent.push(f);
    if (this.recent.length > 8) this.recent.shift();
    const st = this.state;
    if (this.mode && st) {
      keepMoved(st.frames, f, 30);
      st.all.push(f);
      if (st.all.length > 8) st.all.shift();
    }
    if (!this.mode && this.loose) keepStep(this.loose.frames, f, 16, (x) => x.pose, 0.15, 10);
    // The background search works in this part's own coordinates: a check after another loss keeps those
    // steady, where the raw AR frame may jump.
    if (!this.mode && this.bg) keepMoved(this.bg.frames, { ...f, pts: this.view ? xfPoints(this.xf, f.pts) : g.xyz, pose: xfPose(this.xf, raw) }, 24);
  }

  /** Camera images help now: while photos wait, a search runs, or the view doesn't fit the map as it should. */
  get wantsImages() {
    return this.mode !== null || !!this.bg || this.before.length > 0 || this.since > 0;
  }

  /** A camera image (photomatch.liveImage, its pose in the AR frame), taken at t. */
  addImage(img, t = this.s.lastT || 0) {
    if (!img.raw) return;
    keepImage(this.images, { ...img, t });
    // The background search works in this part's own coordinates.
    if (!this.mode && this.bg) keepImage(this.bg.imgs, { ...img, raw: xfPose(this.xf, img.raw) });
  }

  /** Earlier photos' keys in a space's coordinates. */
  _keys(space) {
    return this.s.keysIn ? this.s.keysIn(space) : (this.s.photoKeys || []).filter((k) => k.space === space);
  }

  /**
   * Earlier photos on the map tracked against and the latest camera images, or null without enough of either.
   * With `t`: while tracking goes on, only images from the last moments and photos from well before them.
   */
  _photo(t = null) {
    let keys = this._keys(this.s.own || this.s.viewSpace == null ? this.s.space : this.s.viewSpace), imgs = this.images.slice();
    if (t != null) {
      keys = keys.filter((k) => k.t == null || k.t < t - OLD_MAP);
      imgs = imgs.filter((im) => im.t > t - 1.5);
    }
    return keys.length >= 3 && imgs.length ? { keys, imgs } : null;
  }

  /**
   * The alignments with which the phone stands where earlier photos look like what the camera sees now (for
   * solveAlignment). near: only where it can have got to, {p, r}: within r metres of p.
   */
  _looks(photo, near = null) {
    if (!photo) return [];
    const img = photo.imgs[photo.imgs.length - 1], at = posePosition(img.raw);
    const keys = near ? photo.keys.filter((k) => v3.dist(k.pos, near.p) < near.r + 1.2) : photo.keys;
    return lookAlikes(keys, img).map((l) => {
      const yaw = l.heading - poseHeading(img.raw);
      return { yaw, t: v3.sub(l.pos, xfApplyDir({ yaw }, at)) };
    });
  }

  /** The map was updated (for telling old map parts from new ones). */
  mapUpdated(t) {
    this.clock.push([t, this.map.frameId]);
    while (this.clock.length > 2 && this.clock[1][0] < t - OLD_MAP - 2) this.clock.shift();
  }

  /** Per frame: goes on with the checks and solves that are due, a slice at a time. Returns an event or null. */
  tick(t) {
    const t0 = performance.now();
    const ev = this._tick(t, t0 + this._share(t0));
    this.busy = (performance.now() - t0) / 1000;
    return ev;
  }

  /** How much of this frame (ms) checks and solves may take. */
  _share(t0) {
    const late = this.work && t0 - this.ticked > LATE;
    this.ticked = t0;
    if (!this.mode) return SLICE.scanning;
    // Every tenth is a short one again, to see whether the next frame still comes late after it.
    if (this.long > 0) this.long--;
    else if (late) this.long = 9;
    return this.long > 0 ? SLICE.late : SLICE.waiting;
  }

  _tick(t, until) {
    if (this.pending) {
      const ev = this.pending;
      this.pending = null;
      return ev;
    }
    const st = this.state;
    if (this.mode === 'check') {
      // The clock stops while the scan is paused: the phone may be lying on a table.
      if (this.s.paused) st.t0 += t - st.lastT;
      st.lastT = t;
    }
    const ev = this._goOn(t, until);
    // (What's under way when the time is up may still find the place.)
    if (ev || this.mode !== 'check' || this.work || t - st.t0 <= GIVE_UP) return ev;
    // Something fits already: a moment more to be sure of it.
    const guess = this._bestGuess();
    return !guess || t - st.t0 > GIVE_UP + NEARLY ? this._newPart(t, guess) : null;
  }

  /**
   * What's due goes on until it's done or the time is up (`until`, on performance.now()'s clock), and carries on there in
   * the next frame. When what it started from has changed since then (the AR frame jumped, say), it's dropped.
   */
  _goOn(t, until) {
    if (this.s.paused && !this.mode) return null;
    const from = [this.mode, this.state, this.bg, this.gen, this.xf];
    if (this.work && this.work.from.some((v, i) => v !== from[i])) this.work = null;
    if (!this.work) this.work = { steps: this._due(t), from };
    const { steps } = this.work;
    let r = steps.next();
    while (!r.done && performance.now() < until) r = steps.next();
    if (!r.done) return null;
    this.work = null;
    return r.value;
  }

  /** The checks and solves that are due at time t, as steps (align.js finish). */
  * _due(t) {
    if (this.mode === 'check') return (yield* this._tryGuesses(t)) || (yield* this._searchNear(t));
    if (this.mode === 'search') return yield* this._tickSearch(t);
    if (this.bg && this.s.recording) {
      const ev = yield* this._tickBg(t);
      if (ev) return ev;
    }
    if (t - this.lastDrift > DRIFT_INTERVAL && this.s.recording && !this.s.paused) {
      this.lastDrift = t;
      return yield* this._driftCheck(t);
    }
    return null;
  }

  _mapSize() {
    const st = this.map.stats();
    return st.solid + st.outside;
  }

  _scanFloor() {
    const b = this.s.own ? null : this.s.bounds;
    return b && b.poly ? b.floorY : mapFloor(this.map);
  }

  // ---------------------------------------------------------------- jumps
  /**
   * The AR frame moved between two frames: carry on from where the phone was heading (`pred`, in the AR frame
   * as it was). What's remembered in the AR frame moves along. ARCore may have been putting an earlier error
   * right, so the alignment before the jump is tried by the next drift check, which comes soon.
   */
  _carry(fi, raw, t, pred, dist, turn) {
    const at = posePosition(raw), kept = this.xf;
    let x = xfCompose(kept, xfFromPoses(pred, raw));
    // A hop and back: exactly where it was before, so the small errors of carrying on don't add up.
    const back = this.before.find((b) => near(b, x, at, 0.08, 3));
    if (back) x = back;
    const D = xfCompose(xfInverse(kept), x); // the AR frame now → as it was
    this._moved(D);
    this.xf = x;
    this.before = [kept, ...this.before.filter((b) => b !== back)].slice(0, 3);
    this.sign = null;
    this.jumps = [...this.jumps.filter((j) => t - j < 1), t];
    const l = this.log[this.log.length - 1];
    if (l && l.kind === 'carried' && t - l.t < 1) l.n = (l.n || 1) + 1;
    else this.log.push({ t, kind: 'carried', cm: Math.round(dist * 100), deg: +turn.toFixed(1) });
    this._place(fi, raw);
    const st = this.state;
    if (this.mode === 'check') {
      st.hyps = distinct([...st.hyps, ...st.hyps.map((h) => ({ xf: xfCompose(h.xf, D) }))], at);
      st.agree = false;
    } else if (this.mode === 'search') {
      st.priors = [...st.priors.map((p) => ({ ...p, xf: xfCompose(p.xf, D) })), ...st.priors].slice(0, 4);
      if (st.preview) st.preview = x;
    } else if (this.jumps.length >= 3) {
      // Hopping about: ARCore doesn't know where it is.
      this._lost(raw, t, raw, { gap: 1, sure: false });
    } else {
      this.lastDrift = t - DRIFT_INTERVAL + 0.3;
    }
  }

  /** What's remembered in the AR frame, in the one it has moved to (D: the new one → the old one). */
  _moved(D) {
    const B = xfInverse(D);
    const mv = (f) => ({ ...f, pts: xfPoints(B, f.pts), pose: xfPose(B, f.pose) });
    this.gen++;
    this.track = this.track.map((p) => ({ t: p.t, pose: xfPose(B, p.pose) }));
    this.recent = this.recent.map(mv);
    this.images = this.images.map((im) => ({ ...im, raw: xfPose(B, im.raw) }));
    if (this.loose) this.loose.frames = this.loose.frames.map(mv);
    const st = this.state;
    if (!st) return;
    st.frames = st.frames.map(mv);
    st.all = st.all.map(mv);
    if (st.lastOk) st.lastOk = xfCompose(st.lastOk, D);
  }

  // ---------------------------------------------------------------- after a loss
  /**
   * Tracking is back (or was never lost for good: the pose went wild): photos wait while the view is matched.
   * @param from the last pose before it (AR frame)
   * @param {number} o.gap how long it was gone (s)
   * @param {object} [o.pred] after a short one: where the phone was heading (see _predict)
   * @param {boolean} [o.sure] false when the poses since then can't be trusted at all
   */
  _lost(raw, t, from, { gap, pred = null, sure = true }) {
    const at = posePosition(raw);
    const D = xfFromPoses(from, raw); // the AR frame now → as it was, had the phone stayed put
    const C = pred && (pred.v * gap > 0.1 || pred.w * gap > 8) ? xfFromPoses(pred.pose, raw) : null; // had it moved on as it was
    // ARCore says the phone is where it was last seen, or where it was heading. The latter it can only have
    // from tracking all along: coming back from its last pose, it would have missed the way there. A phone that
    // points up or down now where it didn't (gravity tells) was moved, so "still there" means nothing then.
    const heading = sure && !!C && near(C, XF_ID, at, 0.05 + 0.3 * pred.v * gap, 3 + 0.3 * pred.w * gap);
    // After a blink, a small move that ARCore reports is one it followed: it isn't back at its last pose.
    const followed = sure && gap <= BLINK && near(D, XF_ID, at, 0.1 + 0.4 * gap, 8 + 40 * gap) && !near(D, XF_ID, at, 0.03, 3);
    const agree = heading || followed || (sure && !C && near(D, XF_ID, at, 0.2, 6) && rotationDelta(from, raw) < 15 * DEG);
    const before = this.before;
    this.gen++;
    this.recent = [];
    this.images = [];
    this.before = [];
    this.jumps = [];
    this.sign = null;
    if (this.mode === 'search') {
      const st = this.state;
      Object.assign(st, { frames: [], all: [], lastOk: null, priors: [...st.priors, ...st.priors.map((p) => ({ ...p, xf: xfCompose(p.xf, D) }))].slice(0, 4) });
      return;
    }
    const again = this.mode === 'check' ? this.state : null;
    if (!again && this._mapSize() < MIN_MAP) {
      // Nothing to match the view with (no depth, or the part has only just started). ARCore and the last
      // pose agreeing will do; if they don't, the next photos could land somewhere else entirely. A later part
      // starts over even before its first photo: the search for the earlier map goes by its coordinates.
      if (!agree && (this.s.partPhotos() > 0 || this.bg)) this.pending = this._newPart(t, this.view && gap < MOMENT ? xfCompose(this.xf, C || D) : null);
      return;
    }
    // Where the phone may be: ARCore kept its coordinates (first), or they moved and the phone stayed put.
    const was = again ? again.hyps : [this.xf, ...before.slice(0, sure ? 1 : 3)].map((x) => ({ xf: { yaw: x.yaw, t: x.t.slice() } }));
    const moved = [...(C ? [C] : []), D].flatMap((m) => was.map((h) => ({ xf: xfCompose(h.xf, m) })));
    this.mode = 'check';
    this.state = {
      reason: 'lost', t0: t, lostFor: gap + (again ? again.lostFor : 0), agree: agree && (!again || again.agree), heading: heading && !again,
      hyps: distinct([...was, ...moved], at),
      from: again ? again.from : xfApply(this.xf, posePosition(from)), back: at, // last seen (on the map), and back at (AR frame)
      frames: [], all: [], status: 'checking', confidence: 0, metrics: null, plan: null, planVer: -1,
      lastTry: 0, lastSolve: t, tries: 0, lastOk: null, near: null, lastT: t,
    };
  }

  /**
   * Did nothing move after all? The latest depth, from any view (held still is fine), against the map under each
   * guess. ARCore's own answer is taken when the view fits it: if the last pose agrees, close by is enough.
   */
  * _tryGuesses(t) {
    const st = this.state;
    if (st.all.length < 4 || t - st.lastTry < 0.5) return null;
    st.lastTry = t;
    const frames = st.all.slice(), at = posePosition(frames[frames.length - 1].pose);
    for (const h of st.hyps) {
      // ICP held near the guess: along a plain hallway the walls fit anywhere, so depth alone mustn't move it.
      const r = yield* checkSteps(this.map, frames, h.xf, null, h.xf, this.rough);
      h.fit = r.enough ? r : null;
      if (r.enough ? (r.through0 > 0.25 && r.through > 0.15) || r.inlierFrac < 0.45 : r.visN0 >= 40 && r.through0 > 0.5) h.bad = true;
    }
    const kept = st.hyps[0], r = kept.fit, photo = this._photo();
    if (r && photo) yield* filterSteps(photo);
    const ph = r && photo ? photoScore(photo, r.xf, 1) : null;
    if (!r || !fitsWell(r, ph)) return null;
    const d = r.delta, off = (st.agree ? 2 : 1) * Math.min(r.slack, VAGUE);
    if (d.dist > 0.05 * off || d.yaw > off) return null;
    const others = st.hyps.some((h) => h !== kept && h.fit && fitsWell(h.fit) && xfDelta(h.fit.xf, r.xf, at).dist > 0.15);
    if (ph != null) {
      if (ph < (st.agree ? 0.35 : 0.5)) return null; // the photos taken here look different
      // Coordinates a hand or two off still look about right: not when the photos agree clearly better next to them.
      const by = yield* settleSteps(photo, [r.xf], r.xf, null), e = xfDelta(r.xf, by.xf, at);
      if (by.score > ph + 0.06 && (e.dist > 0.12 || e.yaw > 4)) return null;
    }
    // Everything in view a long way off: that could as well be a hand's breadth or two from here.
    if (r.slack > VAGUE && !(ph >= 0.85) && !(st.agree && (st.heading || st.lostFor <= BLINK))) return null;
    if (ph == null || ph < 0.5) {
      // No word from the photos. What the surfaces leave open (the place along a wall or a hallway) is as good
      // as ARCore's word: enough after a moment, not after a loss long enough to walk off in.
      // A floor or a ceiling fits anywhere: without the walls and things in between, it says nothing either.
      if (!st.agree && (others || r.weak)) return null;
      if (!st.heading && st.lostFor > BLINK && (r.weakDir || r.upright < 0.5)) return null;
    } else if (r.weakDir && (!st.agree || (!st.heading && st.lostFor > BLINK))) {
      if (r.flat) return null; // ceilings and floors repeat both ways
      const sl = yield* slideSteps(photo, r.xf, r.weakDir, [-2, 2], { lift: r.weakHeight ? 0.2 : 0 });
      if (!(sl && sl.score >= 0.6 && sl.score - sl.second >= 0.15 && Math.abs(sl.s) < 0.06)) return null;
    }
    return this._found(d.dist > 0.05 || d.yaw > 1.2 ? r.xf : kept.xf, t, r.slack, r.weakHeight, { photo: ph == null ? undefined : +ph.toFixed(2) });
  }

  /**
   * Look around the guesses, then where earlier photos look like what the camera sees (people point the phone back at
   * those), then as far as the phone can have got. A place found settles it once it wins
   * against all of that twice in a row and the photos leave no doubt. A less clear photo match has to be about where the
   * phone was thought to be, or hold from quite another view: the next door down the hall looks much the same.
   * Otherwise it has to be closer still and hold from another view (a phone held still sees the same bit of wall every
   * time, wrong as it may be), three times over when everything in view is far off.
   */
  * _searchNear(t) {
    const st = this.state;
    if (st.all.length < 5 || t - st.lastSolve < SEARCH_INTERVAL) return null;
    st.lastSolve = t;
    const vm = this.map;
    if (!st.plan || st.planVer !== vm.version) {
      st.plan = yield* floorPlanSteps(vm, this._scanFloor());
      st.planVer = vm.version;
      yield;
    }
    const frames = st.frames.length >= 5 ? st.frames.slice(-12) : st.all.slice(), { pose } = st.all[st.all.length - 1], at = posePosition(pose);
    const reach = Math.min(10, 1.5 + 1.5 * st.lostFor); // m the phone can have gone meanwhile
    const all = { xf: st.hyps[st.hyps.length - 1].xf, radius: reach + 3, yawRange: 180 };
    const shots = this._photo(), can = { p: st.from, r: reach + v3.dist(at, st.back) }, looks = this._looks(shots, can);
    const priors = st.lastOk ? [{ xf: st.lastOk, radius: 0.6, yawRange: 10 }, all]
      : st.tries % 3 === 2 ? [all] : st.tries % 3 === 1 && looks.length ? [] : st.hyps.map((h) => ({ xf: h.xf, radius: 2, yawRange: 45 }));
    st.tries++;
    yield;
    const r = yield* solveSteps(vm, frames, {
      plan: st.plan, floorY: this._scanFloor(), priors, guesses: [st.lastOk, ...st.hyps.map((h) => h.xf)].filter(Boolean).slice(0, 4), looks, near: can, global: false, photo: shots, rough: this.rough,
    });
    st.status = r.status;
    st.confidence = r.confidence;
    st.metrics = r.metrics;
    st.slack = r.slack;
    const could = r.xf && v3.dist(xfApply(r.xf, st.back), st.from) < reach;
    if (could && r.confidence >= 0.45 && (!st.near || r.confidence > st.near.confidence)) st.near = { xf: r.xf, confidence: r.confidence, photo: r.metrics.photo };
    if (!r.ok || !could || this._doubtful(r, at)) {
      st.lastOk = null;
      return null;
    }
    const slack = Math.min(r.slack, VAGUE);
    const again = st.lastOk && near(st.lastOk, r.xf, at, 0.08 * slack, 2 * slack);
    const photo = Math.max(singledOut(r.metrics), (again && st.okPhoto) || 0);
    if (!again) st.okPose = pose;
    st.same = again ? st.same + 1 : 1;
    const other = (m, deg) => v3.dist(posePosition(pose), posePosition(st.okPose)) > m || rotationDelta(pose, st.okPose) > deg * DEG;
    const about = (m, deg) => st.hyps.some((h) => near(h.xf, r.xf, at, m, deg));
    // Photos were taken around here, but none of them shows this view: down a hallway that's as often wrong as right.
    const unseen = shots && r.metrics.photo == null;
    const enough = photo >= SURELY || (photo >= SHOWN && about(2, 80)) || (photo >= 0.85 && other(0.3, 15)) ||
      (!unseen && other(0.15, 8) && r.slack <= BLIND && st.same >= (r.slack > VAGUE ? 3 : 2) && (photo >= 0.7 ? about(2, 60) : about(1.5, 45)));
    if (again && enough) {
      return this._found(r.xf, t, r.slack, r.metrics.weak === 'height', { rms: r.metrics.rms, photo: r.metrics.photo });
    }
    st.lastOk = r.xf;
    st.okPhoto = photo;
    return null;
  }

  /**
   * The view fits somewhere, but where the phone should be it fits as well, or the place is a long way from there:
   * rooms and hallways repeat, so only a clear photo match settles that.
   */
  _doubtful(r, at) {
    const st = this.state, { photo, photoPeak } = r.metrics;
    if (singledOut(r.metrics) >= SURELY || (photo >= 0.8 && !(photoPeak < 0.3))) return false;
    if (!st.hyps.some((h) => near(h.xf, r.xf, at, 2, 60))) return true;
    return st.hyps.some((h) => !h.bad && h.fit && fitsWell(h.fit) && !near(h.fit.xf, r.xf, at, 0.4, 8));
  }

  /** The phone's place is known again: capture carries straight on. slack: how vaguely the view places it; guessed: it doesn't show how high. */
  _found(x, t, slack, guessed, how) {
    const st = this.state, at = this._liveCentre(st), kept = st.hyps[0].xf;
    // ARCore's own coordinates, when that's what it comes to: matching is only good to a few centimetres.
    if (near(x, kept, at, 0.05, 1.2)) x = kept;
    const cm = Math.round(xfDelta(x, kept, at).dist * 100);
    this.xf = x;
    this.log.push({ t, kind: st.reason, cm, deg: +xfDelta(x, kept, at).yaw.toFixed(1), took: +(t - st.t0).toFixed(1), lost: +st.lostFor.toFixed(1), ...how });
    this._end();
    this.guessed = guessed ? this._heightGuess(at) : null;
    if (x !== kept && slack > LOOSE) this._doubt(this.map.frameId, HUNCH);
    return cm <= 15 ? { type: 'trackingBack', reason: 'lost' } : { type: 'corrected', cm, reason: 'lost' };
  }

  /**
   * The most plausible place when nothing fits for sure (to show the earlier map there), or null: where the photos
   * clearly match, else a guess the view fits, else the best match the search saw.
   */
  _bestGuess() {
    const st = this.state, photo = this._photo();
    // A ceiling or one plain wall fits a guess anywhere along it: then it takes a photo match as well, unless
    // tracking was only gone for a moment.
    const tells = (f) => !f.weak || (f.weakHeight && !f.weakDir) || st.lostFor < MOMENT || (photo && photoScore(photo, f.xf, 2) >= 0.5);
    if (st.near && st.near.photo >= 0.8) return st.near.xf;
    const fits = st.hyps.filter((h) => !h.bad && h.fit && h.fit.inlierFrac >= 0.5 && h.fit.close >= 0.6 && h.fit.through <= 0.15 && h.fit.free <= 0.1 && tells(h.fit));
    if (fits.length) {
      const how = (h) => h.fit.inlierFrac - h.fit.through + (st.agree && h === st.hyps[0] ? 0.2 : 0);
      return fits.sort((x, y) => how(y) - how(x))[0].fit.xf;
    }
    if (st.near && st.near.photo >= LOOKS_ALIKE) return st.near.xf;
    // Nothing of the map in view. ARCore saying that the phone didn't move means little: coming back from its last
    // pose, it says that anyway. Only in a moment nobody gets far.
    return st.agree && st.lostFor < MOMENT && !st.hyps[0].bad ? st.hyps[0].xf : null;
  }

  /**
   * A new part is due: the session starts it (startNewPart), shown on the earlier map at `guess` if there is one.
   * `kept` is the alignment from before the loss.
   */
  _newPart(t, guess) {
    const st = this.state;
    this.log.push({ t, kind: 'newpart', reason: 'lost', guess: !!guess, status: st ? st.status : 'nomap', lost: st && st.lostFor ? +st.lostFor.toFixed(1) : undefined });
    return { type: 'gaveUp', reason: 'lost', guess, kept: st && st.hyps ? st.hyps[0].xf : { yaw: this.xf.yaw, t: this.xf.t.slice() } };
  }

  /** "New part now", instead of waiting for the view to match. */
  giveUp(t) {
    return this._newPart(t, this.mode === 'check' ? this._bestGuess() : this.state && this.state.preview ? this.state.preview : null);
  }

  /** Seconds before a new part starts by itself (while a check runs). */
  timeLeft(t) {
    return this.mode === 'check' ? Math.max(0, GIVE_UP - (t - this.state.t0)) : null;
  }

  // ---------------------------------------------------------------- drift
  /**
   * Does the latest depth still sit on the map as it was a while ago? A clear offset, measured the same way twice a
   * second apart, is taken out: matching is only good to about 3-4 cm, so smaller ones are left alone (photo positions
   * are refined on the PC anyway). What the view doesn't show, like the place along a plain wall, stays as it is.
   * After a jump, the alignment before it is tried as well. Tracking never stopped, so a view that fits nowhere (a
   * door that was shut is open now) doesn't stop the scan either.
   */
  * _driftCheck(t) {
    if (this.recent.length < 4 || this._mapSize() < 300) return null;
    // Only the map as it was a few seconds ago: the latest depth is already in it. While the view doesn't fit,
    // nothing newer counts either: it may have been added out of place.
    let cutoff = this.since;
    if (!cutoff) for (const [ct, id] of this.clock) if (ct <= t - OLD_MAP) cutoff = id;
    if (!cutoff) return null;
    const frames = this.recent.slice(-4), { pose } = frames[3], at = posePosition(pose), old = this.map.asOf(cutoff, xfApply(this.xf, at)), me = this;
    const check = function* (x) { return { x, ...(yield* checkSteps(old, frames, x, null, x, me.rough)) }; };
    yield;
    const level = this.guessed ? yield* this._byFloor(old, frames, t) : null;
    // What was mapped since the phone was found is as much too high or too low. (Before that, it was right.)
    const height = (x, sure, apart) => {
      const { id } = this.guessed;
      this.since = this.map.keepFrom = Math.min(cutoff, id);
      this.fine = id;
      return this._offset(x, pose, t, sure, apart);
    };
    if (level) return height(level.xf, level.sure, 0.5);
    let r = yield* check(this.xf);
    if (this._learn(r)) r = yield* check(this.xf);
    // How much better than the alignment as it is. ICP often wanders off a right one, as it fits as well there;
    // from a wrong one, the right place fits a lot better.
    const gain = (k) => (r.enough ? k.inlierFrac - r.inlierFrac0 + k.close - r.close0 : 1);
    const good = (k) => k.enough && fitsWell(k) && gain(k) >= GAIN && (k.close >= 0.65 || gain(k) >= 0.3);
    // Off by no more than matching gets wrong, or by nothing this view can tell: from 6 m away a phone's depth can't
    // tell 30 cm from none.
    const inPlace = (k) => k.delta.dist <= 0.08 && k.delta.yaw <= 2;
    const still = (k) => inPlace(k) || sureOf(k.info, k.x, k.xf) < SURE;
    const sure = (k, x) => sureOf(k.info, this.xf, x);
    const fits = (k) => good(k) && still(k) && sure(k, k.x) >= SURE;
    // Where it fitted a moment ago, if it still does.
    const again = function* () {
      const k = me.sign ? yield* check(me.sign.xf) : null;
      return k && fits(k) ? { x: yield* me._alongWall(me.sign.xf, k.weakDir, t), sure: sure(k, k.x) } : null;
    };
    // Nothing of the older map in view here (and it isn't being looked through either): nothing to tell.
    if (!r.enough && !(r.visN0 >= 40 && r.through0 > 0.3)) {
      const same = yield* again();
      return this._unfit(same && same.x, t, pose, same && same.sure);
    }
    if (r.enough && r.through0 <= 0.3 && (still(r) ? r.inlierFrac0 >= 0.5 || good(r) : r.inlierFrac0 >= 0.5 && gain(r) < GAIN)) {
      this.misses = 0;
      const G = this.guessed, x = G && !G.seen && !fitsWell(r) ? yield* this._otherHeight(old, frames) : null, k = x && (yield* check(x)), y = k && k.enough && fitsWell(k) ? yield* check(k.xf) : null;
      if (y && y.enough && !y.weakHeight && fitsWell(y) && still(y) && sure(y, y.x) >= SURE) return height(y.x, SURE);
      if (!this.loose && !inPlace(r) && fitsWell(r) && sure(r, r.xf) >= HUNCH) this._doubt(cutoff, SURE + 1);
      if (this.loose) return yield* this._settle(old, at, t);
      // What was mapped while it was off counts only once a view fits well with nothing left open: the place along a
      // wall may still be wrong.
      if (!r.weakDir && r.close0 >= 0.6 && r.through0 <= 0.1) {
        this.since = this.map.keepFrom = 0;
        this.fine = this.map.frameId;
      }
      // It fits. So may the alignment from before a jump, in front of a plain wall: the photos can tell, else later.
      const same = [];
      for (const b of this.before) {
        const q = yield* check(b);
        if (q.enough && fitsWell(q) && still(q)) same.push(b);
      }
      if (!same.length && !r.weakDir) this.before = [];
      return this._offset(same.length && !r.flat ? yield* this._byPhoto(same, t) : null, pose, t);
    }
    this.since = this.map.keepFrom = cutoff;
    // Along a plain wall or a hallway a view fits anywhere. Then the phone is about where it seems to be, unless it
    // fits less well there or the photos clearly say it's the other place.
    const settled = function* (x) {
      const k = yield* check(x), y = keepOpen(x, me.xf, pose, k);
      if (near(x, y, at, 0.05, 1)) return x;
      const b = yield* check(y);
      if (!b.enough || b.through > Math.max(0.12, k.through) || b.inlierFrac + b.close < k.inlierFrac + k.close - 0.05) return x;
      const photo = me._photo(t);
      if (photo) yield* filterSteps(photo);
      const there = photo ? photoScore(photo, x, 2) : null, here = photo ? photoScore(photo, b.xf, 2) : null;
      return there != null && there >= (here == null ? 0.8 : here + 0.25) ? x : b.xf;
    };
    // What fits instead: the alignment from before a jump, one close by, the one seen a moment ago, or further off.
    for (const b of this.before) {
      const q = yield* check(b);
      if (fits(q)) return this._offset(b, pose, t, sure(q, b));
    }
    if (good(r) && sure(r, r.xf) >= SURE && r.delta.dist < 0.6 && r.delta.yaw < 20) return this._offset(yield* this._alongWall(yield* settled(r.xf), r.weakDir, t), pose, t, sure(r, r.xf));
    const same = yield* again();
    if (same && same.x) return this._offset(same.x, pose, t, same.sure);
    const found = this.misses % 2 === 1 ? yield* this._searchDrift(old, at, t) : null, far = found && (yield* settled(found));
    const k = far && (yield* check(far));
    return this._unfit(k && good(k) && sure(k, far) >= SURE ? far : null, t, pose, k && sure(k, far));
  }

  /**
   * Walls fit at any height, so where the phone was found in front of one (`at`, AR frame) its height may be a guess.
   * What settles it later: the floor there, as it was mapped before, else the outline's (null without either).
   */
  _heightGuess(at) {
    const p = xfApply(this.xf, at), { frameId } = this.map, b = this.s.own ? null : this.s.bounds;
    const floor = flatFloor(this.map.asOf(frameId, p, 5)) ?? (b && b.poly ? b.floorY : null);
    return { floor, at: p, id: frameId, seen: 0 };
  }

  /**
   * The floor in view tells how high the phone is: it's as much too high or too low as the floor seems to be.
   * @returns {{xf, sure}|null} the alignment at the right height; null when it has that, or nothing tells
   */
  * _byFloor(old, frames, t) {
    const G = this.guessed, live = poolLive(frames, 0.1, 800), P = live.pts, { yaw, t: [tx, ty, tz] } = this.xf, ys = [];
    if (v3.dist(xfApply(this.xf, posePosition(frames[frames.length - 1].pose)), G.at) > 8) this.guessed = null; // the floor may be another one here
    // Further off, depth is too rough to tell.
    const close = (i) => live.far[i / 3] < 16;
    for (let i = 0; i < P.length; i += 3) if (close(i)) ys.push(P[i + 1]);
    const low = floorOf(ys);
    if (!this.guessed || G.floor == null || low == null || !isBelow(low, live.camY)) return null;
    // The lowest bit of a wall in view passes for one as well, but the wall goes on right above it.
    const on = [], over = new Set(), spot = (i) => `${Math.round(P[i] / 0.2)},${Math.round(P[i + 2] / 0.2)}`;
    let below = 0;
    for (let i = 0; i < P.length; i += 3) {
      const d = P[i + 1] - low;
      if (d < -0.15) below++;
      else if (d < 0.08 && close(i)) on.push(i);
      else if (d > 0.25 && d < 0.7) over.add(spot(i));
    }
    if (on.filter((i) => over.has(spot(i))).length > 0.5 * on.length) return null;
    const up = G.floor - low - ty;
    if (Math.abs(up) <= 0.15) {
      if (++G.seen >= 3) this.guessed = null; // it's right
      return null;
    }
    // A table top or a landing looks like a floor too. But there's more to see below it, or the map has it where it
    // is, or the floor was in view before.
    if (Math.abs(up) > HIGHER || below > 3 || (up < 0 && G.seen)) return null;
    const those = (a) => Float32Array.from(on.flatMap((i) => [a[i], a[i + 1], a[i + 2]]));
    if (fitStats(old, those(P), this.xf, null, those(live.dirs)).level > 0.3) return null;
    const xf = { yaw, t: [tx, ty + up, tz] }, photo = this._photo(t);
    if (photo) {
      yield* filterSteps(photo);
      const now = photoScore(photo, this.xf, 2), then = photoScore(photo, xf, 2);
      if (now >= 0.5 && !(then >= now - 0.05)) return null;
    }
    // Nothing passes for a floor lower than the floor is.
    return { xf, sure: up > 0 ? CLEAR : SURE };
  }

  /**
   * With no floor in view, what else lies level there may tell: shelves, a table, the ceiling. At which height does all
   * of it fit, that included? null: at none better than now. (Walls alone fit best at the height where most of them was
   * mapped.)
   */
  * _otherHeight(old, frames) {
    const live = poolLive(frames, 0.1, 300), { yaw, t } = this.xf;
    const worth = (x, level = 0) => {
      const f = fitStats(old, live.pts, x, null, live.dirs);
      return f.level < level ? 0 : f.close + f.inlierFrac * f.overlap - f.freeFrac;
    };
    let best = null, top = worth(this.xf) + GAIN;
    for (let s = 0.2; s <= HIGHER; s += 0.1) {
      for (const up of [s, -s]) {
        yield;
        const x = { yaw, t: [t[0], t[1] + up, t[2]] }, v = worth(x, 0.1);
        if (v > top) [best, top] = [x, v];
      }
    }
    return best;
  }

  /**
   * The place is only known roughly: found with everything in view a long way off, or that far off it looks a bit out.
   * Until it's settled, only the map from before (depth frame `id`) counts: what's mapped from the wrong place would
   * soon pass for right. `need`: how clearly several spots must say that it's off.
   */
  _doubt(id, need) {
    this.loose = { frames: [], tries: 0, need };
    this.since = this.map.keepFrom = id;
  }

  /** Views from several spots together place the phone a lot better than one, on the map from before the doubt (`old`). */
  * _settle(old, at, t) {
    const L = this.loose, many = Math.sqrt(L.frames.length / 4);
    if (L.frames.length < 6) return null;
    const r = yield* checkSteps(old, L.frames.slice(), this.xf, null, this.xf, this.rough), fits = r.enough && fitsWell(r);
    const known = fits && r.slack <= LOOSE * many, sure = sureOf(r.info, this.xf, r.xf) * many;
    const off = fits && (r.delta.dist > 0.08 || r.delta.yaw > 2) && sure >= (known ? L.need : SURE + 1);
    const ev = off ? this._take(r.xf, at, t, sure) : null;
    if (known || ++L.tries >= 12) {
      this.loose = null;
      this.since = this.map.keepFrom = 0;
      this.fine = this.map.frameId;
    }
    return ev;
  }

  /**
   * The view sits on the older map where it is: how well it fits there tells how rough this phone's depth is. True
   * when that's news.
   */
  _learn(r) {
    if (this.since || !r.enough || r.through0 > 0.1 || r.delta.dist > 0.15 || r.delta.yaw > 4) return false;
    this.roughs = [...this.roughs.slice(-8), r.rough0];
    const s = this.roughs.slice().sort((a, b) => a - b), was = this.rough;
    this.rough = s[s.length >> 1];
    return Math.abs(this.rough - was) > 0.001;
  }

  /** The view doesn't fit the older map. `x`: where a wider look around found it, if it did. */
  _unfit(x, t, pose, sure) {
    if (this.since) this.misses++;
    if (x) return this._offset(x, pose, t, sure);
    this.sign = null;
    // For good, it seems (the place looks different now): what was mapped since counts from here on.
    if (this.misses >= 8) {
      this.misses = this.since = this.map.keepFrom = 0;
      this.loose = null;
    }
    return null;
  }

  /**
   * `x` fits better than the alignment as it is (null: nothing does), seen from `pose` (AR frame). Seen twice, it's
   * taken: from a different view, unless it's very clear (`sure`), since from the same spot the depth is wrong the same
   * way again. (`apart`: how different, 1 for 30 cm or 15°.)
   */
  _offset(x, pose, t, sure = CLEAR, apart = 1) {
    const at = posePosition(pose), s = this.sign, same = !!x && !!s && near(s.xf, x, at, 0.08, 2);
    if (!same) this.sign = x ? { xf: x, pose } : null;
    if (x) this.lastDrift = t - DRIFT_INTERVAL + CONFIRM;
    if (!same || (sure < CLEAR && v3.dist(posePosition(pose), posePosition(s.pose)) < 0.3 * apart && rotationDelta(pose, s.pose) < 15 * DEG * apart)) return null;
    return this._take(x, at, t, sure);
  }

  /** The phone is at `x`: what was mapped while it was off moves along. */
  _take(x, at, t, sure) {
    const d = xfDelta(x, this.xf, at), cm = Math.round(d.dist * 100);
    this.log.push({ t, kind: 'drift', cm, deg: +d.yaw.toFixed(1), sure: Math.round(sure), kept: this.before.includes(x) || undefined });
    if (this.since) putRight(this.map, this.since, xfCompose(x, xfInverse(this.xf)), this.fine);
    this.xf = x;
    this.sign = null;
    this.before = [];
    this.misses = 0;
    this.lastDrift = t - DRIFT_INTERVAL + 1.5; // a big one is only right to some centimetres at first
    return cm > 15 ? { type: 'corrected', cm, reason: 'drift' } : null;
  }

  /** The one of these alignments that earlier photos say is right, against the current one, or null. */
  * _byPhoto(xs, t) {
    const photo = this._photo(t);
    if (photo) yield* filterSteps(photo);
    const now = photo ? photoScore(photo, this.xf, 2) : null;
    if (now == null) return null;
    let best = null;
    for (const x of xs) {
      const v = photoScore(photo, x, 2);
      if (v != null && (!best || v > best.v)) best = { x, v };
    }
    if (best && best.v >= 0.6 && best.v - now >= 0.25) return best.x;
    if (now >= 0.6 && (!best || now - best.v >= 0.25)) this.before = [];
    return null;
  }

  /**
   * Depth can't tell the place along a plain wall or a hallway: earlier photos of it can, if there are any.
   * Null when they say that where the phone is now was right after all.
   */
  * _alongWall(x, dir, t) {
    const photo = this._photo(t);
    if (photo) yield* filterSteps(photo);
    const now = photo ? photoScore(photo, this.xf, 2) : null;
    if (now == null) return x;
    const sl = dir ? yield* slideSteps(photo, x, dir, [-1, 1]) : null;
    if (sl && sl.score >= 0.6 && sl.score - sl.second >= 0.15) x = sl.xf;
    const then = photoScore(photo, x, 2);
    return now >= 0.7 && (then == null || now - then >= 0.25) ? null : x;
  }

  /** The view fits neither here nor close by: a wider look around, on the older map. */
  * _searchDrift(old, at, t) {
    const r = yield* solveSteps(old, this.recent.slice(), {
      floorY: this._scanFloor(), priors: [{ xf: this.xf, radius: 2, yawRange: 30 }], guesses: this.before, global: false, photo: this._photo(t), rough: this.rough,
    });
    // Without the floor in view only the height is open, and that stays as it is.
    const { photo, camOpen } = r.metrics || {}, placed = r.status === 'floor' && r.confidence >= 0.45 && (photo ?? 1) >= 0.65 && (camOpen ?? 1) >= 0.5;
    return (r.ok || placed) && !near(r.xf, this.xf, at, 0.08, 2) ? r.xf : null;
  }

  // ---------------------------------------------------------------- search
  /** Look for where the phone is in the scan. */
  begin(reason, t, { priors = [], global = true } = {}) {
    this.images = [];
    return this._startSearch(reason, priors, t, null, global);
  }

  _startSearch(reason, priors, t, _raw, global = true) {
    const prev = this.state;
    // Out of a check: around the places it had in mind.
    const from = prev && prev.hyps ? prev.hyps.map((h) => ({ xf: h.xf, radius: 2, yawRange: 45 })) : [];
    this.mode = 'search';
    this.state = {
      reason, t0: t, frames: prev && prev.frames ? prev.frames.slice(-12) : [], all: [], status: 'more', confidence: 0,
      priors: [...(priors || []), ...from], global, plan: null, planVer: -1, lastSolve: 0, lastOk: null, preview: null, metrics: null,
    };
    return { type: 'searching', reason };
  }

  * _tickSearch(t) {
    const st = this.state;
    if (!st.t0) st.t0 = t;
    const frames = (st.frames.length >= 5 ? st.frames : st.all).slice(), at = this._liveCentre(st);
    if (frames.length < 5 || t - st.lastSolve < SEARCH_INTERVAL) return null;
    st.lastSolve = t;
    const vm = this.map;
    if (!st.plan || st.planVer !== vm.version) {
      st.plan = yield* floorPlanSteps(vm, this._scanFloor());
      st.planVer = vm.version;
      yield;
    }
    const guesses = st.priors.filter((q) => q.yawRange <= 60).slice(0, 3).map((q) => q.xf), photo = this._photo();
    const r = yield* solveSteps(vm, frames, { plan: st.plan, floorY: this._scanFloor(), priors: st.priors, looks: this._looks(photo), guesses, global: st.global, photo, rough: this.rough });
    st.status = r.status;
    st.confidence = r.confidence;
    st.metrics = r.metrics;
    // Show the best guess while it's plausible, so the dots can be seen settling onto the walls.
    if (r.xf && r.confidence >= 0.3 && !st.manual) {
      st.preview = r.xf;
      this.xf = r.xf;
    }
    // Along a hallway, a place that no photo shows may be any of the ones with the same doors.
    if (!r.ok || (r.metrics.photo == null && r.metrics.photoPeak != null)) {
      st.lastOk = null;
      return null;
    }
    // Lock when two solves in a row agree.
    if (st.lastOk) {
      const d = xfDelta(st.lastOk, r.xf, at);
      if (d.dist < 0.08 && d.yaw < 2) return this._lock(r.xf, t, r.metrics);
    }
    st.lastOk = r.xf;
    return null;
  }

  _liveCentre(st) {
    const f = st.all[st.all.length - 1] || st.frames[st.frames.length - 1];
    return f ? posePosition(f.pose) : [0, 0, 0];
  }

  _lock(x, t, metrics) {
    const reason = this.state ? this.state.reason : 'manual';
    this.xf = x;
    const m = metrics || {};
    this.log.push({ t, kind: 'realigned', reason, rms: m.rms != null ? m.rms : null, photo: m.photo, peak: m.photoPeak, weak: m.weak, hint: !!(this.state && this.state.mapHint) });
    this._end();
    return { type: 'realigned', reason, rms: metrics ? metrics.rms : null };
  }

  _end() {
    this.mode = null;
    this.state = null;
    this.images = [];
    this.before = [];
    this.sign = null;
    this.since = this.map.keepFrom = 0;
    this.loose = null;
    this.guessed = null;
    this.misses = 0;
    // The drift check looks at the result soon: it can still be some centimetres off.
    this.lastDrift = (this.s.lastT || 0) - DRIFT_INTERVAL + CONFIRM;
  }

  /** "I'm standing where this photo was taken, facing the same way": a strong guess. */
  hintPhoto(photoPose, raw) {
    if (!this.state || !raw) return;
    this.state.priors = [{ xf: xfFromPoses(photoPose, raw), radius: 1.2, yawRange: 30 }, ...this.state.priors.slice(0, 2)];
    this.state.lastSolve = 0;
    this.work = null;
  }

  /**
   * "I'm standing here" (tapped on the map), optionally "facing this way": the search then looks
   * only around there, and the scan is shown at that spot until it locks.
   * @param {number[]} p [x, z] in scan coordinates
   * @param {number|null} heading poseHeading-style angle, or null when not given
   */
  hintMap(p, heading, raw) {
    const st = this.state;
    if (!st || !raw) return;
    const base = st.preview || this.xf;
    const h = heading != null ? heading : poseHeading(xfPose(base, raw));
    const yaw = wrapAngle(h - poseHeading(raw));
    const r = xfApplyDir({ yaw }, [raw[12], 0, raw[14]]);
    const x = { yaw, t: [p[0] - r[0], base.t[1], p[1] - r[2]] };
    // Without a heading the live points could lie any way round the spot: a wider window.
    st.priors = [{ xf: x, radius: heading != null ? 1.0 : 3.0, yawRange: heading != null ? 35 : 180 }];
    st.global = false;
    st.mapHint = { p, heading };
    st.preview = x;
    st.lastSolve = 0;
    st.lastOk = null;
    this.work = null;
    this.xf = x;
  }

  /** Manual adjustment while searching: slide (metres, relative to where the phone faces) and turn. */
  nudge(right, forward, turnDeg, rawPose) {
    const st = this.state;
    if (!st || !rawPose) return;
    st.manual = true;
    const base = st.preview || this.xf;
    const pose = xfPose(base, rawPose);
    const h = poseHeading(pose);
    const fx = Math.sin(h), fz = Math.cos(h);
    // Turning happens about the phone, so what's in front stays in front.
    const turned = turnDeg ? rotateAbout(base, turnDeg * DEG, posePosition(pose)) : base;
    // The phone's right on the floor is (-fz, fx).
    const t = turned.t.slice();
    t[0] += fx * forward - fz * right;
    t[2] += fz * forward + fx * right;
    st.preview = { yaw: turned.yaw, t };
    this.xf = st.preview;
  }

  /** Accept the current (manual or automatic) alignment, polished by ICP when that helps. */
  acceptPreview(t) {
    const st = this.state;
    if (!st) return null;
    const base = st.preview || this.xf;
    let x = base;
    // The depth seen while searching, or (phone held still) the latest few depth frames.
    const frames = st.frames.length >= 3 ? st.frames : this.recent;
    if (frames.length >= 3) {
      const live = poolLive(frames);
      // Held near the shown position where the surfaces leave it open (along a hallway).
      const fit = icp(this.map, live.pts, base, { iters: 8, maxDist: 0.3, minDist: 0.08, prior: base, dirs: live.dirs });
      if (fit.inlierFrac >= 0.5 * blurOf(this.rough, live.far).fit && xfDelta(fit.xf, base, posePosition(frames[frames.length - 1].pose)).dist < 0.4) x = fit.xf;
    }
    return this._lock(x, t, null);
  }

  /** Carry on as a new part: its coordinates are the AR frame as it is now, and its map starts empty. */
  newPart() {
    this.xf = { yaw: 0, t: [0, 0, 0] };
    this.view = null;
    this._end();
    this.pending = null;
    this.recent = [];
    this.clock = [];
    this.fine = 0;
  }

  /** The map tracked against is another one now, reached through `x` (coordinates so far → its own). */
  onMap(x) {
    this.xf = xfCompose(x, this.xf);
    this.view = null;
    this.clock = [];
    this.fine = 0;
    this.before = [];
    this.sign = null;
    this.since = this.map.keepFrom = 0;
    this.loose = null;
    this.guessed = null;
  }

  /** Shown on the earlier map at a guess (one not picked by hand): is the view looking right through that map? */
  * _misplaced(t) {
    const bg = this.bg;
    if (!this.view || bg.byHand || this.s.paused || this.recent.length < 4 || t - bg.lastCheck < BG_INTERVAL) return false;
    bg.lastCheck = t;
    const x = xfCompose(this.view, this.xf), r = yield* checkSteps(bg.voxels, this.recent.slice(-4), x, null, x, this.rough);
    if (r.visN0 >= 100 && r.through0 > 0.35 && !(r.enough && fitsWell(r))) bg.off++;
    else if (r.enough) bg.off = 0;
    return bg.off >= 3;
  }

  /**
   * Keep looking for where this part is in an earlier map, in the background: photos carry on, and
   * nothing is held. When it's found, tick() returns {type: 'partsLinked', xf} (this part's
   * coordinates → the map's), for the coverage map only.
   * @param {{voxels, space, floorY}} target the earlier map
   * @param {object} [o]
   * @param {{yaw, t}} [o.was] the alignment with it before tracking was lost: ARCore may still find its way back to
   *   those coordinates (it then jumps), which gives this part's place away
   */
  watch(target, t = 0, { was = null } = {}) {
    this.bg = {
      voxels: target.voxels, space: target.space, floorY: target.floorY, plan: null, frames: [], imgs: [], lastSolve: t, lastOk: null,
      status: 'more', confidence: 0, tries: 0, was, prior: null, off: 0, lastCheck: t + BG_INTERVAL / 2, byHand: false,
    };
  }

  /** Where this part may be in the map searched for in the background (its coordinates → the map's). */
  hint(x, radius = 2, yawRange = 40) {
    if (!this.bg) return;
    Object.assign(this.bg, { prior: { xf: x, radius, yawRange }, lastOk: null, lastSolve: 0 });
    this.work = null;
  }

  unwatch() {
    this.bg = null;
  }

  * _tickBg(t) {
    const bg = this.bg;
    if (yield* this._misplaced(t)) return { type: 'misplaced' };
    if (bg.frames.length < BG_MIN || t - bg.lastSolve < BG_INTERVAL || this.s.paused) return null;
    bg.lastSolve = t;
    if (!bg.plan) bg.plan = yield* floorPlanSteps(bg.voxels, bg.floorY);
    const keys = this._keys(bg.space), frames = bg.frames.slice(-12), at = posePosition(frames[frames.length - 1].pose);
    const photo = keys.length >= 3 && bg.imgs.length ? { keys, imgs: bg.imgs.slice() } : null;
    // Every other time only around the best guess, if there is one: another place that looks alike doesn't count then.
    const guesses = [bg.lastOk, bg.prior && bg.prior.yawRange <= 60 ? bg.prior.xf : null, bg.was ? xfCompose(bg.was, xfInverse(this.xf)) : null].filter(Boolean);
    const local = !!bg.prior && bg.tries % 2 === 0;
    const priors = local ? [bg.prior] : [];
    if (bg.lastOk) priors.push({ xf: bg.lastOk, radius: 0.6, yawRange: 10 });
    const r = yield* solveSteps(bg.voxels, frames, { plan: bg.plan, floorY: bg.floorY, global: !local, priors, looks: this._looks(photo), guesses, photo, rough: this.rough });
    bg.tries++;
    bg.status = r.status;
    bg.confidence = r.confidence;
    if (!r.ok) {
      bg.lastOk = null;
      return null;
    }
    // Found when two solves in a row, a few seconds apart, agree, and the photos do too: a hallway repeats itself.
    const match = Math.max(singledOut(r.metrics), (bg.lastOk && bg.okPhoto) || 0);
    if (bg.lastOk && (match >= LOOKS_ALIKE || keys.length < 3)) {
      const d = xfDelta(bg.lastOk, r.xf, at);
      const slack = Math.min(r.slack, VAGUE);
      if (d.dist < 0.08 * slack && d.yaw < 2 * slack) {
        const m = r.metrics || {};
        this.bg = null;
        this.log.push({ t, kind: 'linked', tries: bg.tries, rms: m.rms != null ? m.rms : null, photo: m.photo, weak: m.weak });
        return { type: 'partsLinked', xf: r.xf, metrics: r.metrics };
      }
    }
    bg.lastOk = r.xf;
    bg.okPhoto = match;
    return null;
  }

  /** Coordinates of the current alignment for the record. */
  toJSON() {
    return { yaw: +this.xf.yaw.toFixed(5), t: this.xf.t.map((v) => +v.toFixed(4)) };
  }
}

const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/** Whether two alignments put the point `at` within `dist` metres and `yaw` degrees of each other. */
function near(a, b, at, dist, yaw) {
  const d = xfDelta(a, b, at);
  return d.dist < dist && d.yaw < yaw;
}

/** The clearly different ones among a check's guesses (four at most), the first ones first. */
function distinct(hyps, at) {
  const out = [];
  for (const h of hyps) if (!out.some((o) => near(o.xf, h.xf, at, 0.05, 1.5))) out.push(h);
  return out.slice(0, 4);
}

/**
 * Keep views from different spots: each one kept is a step on (3 cm or 4°) from the one kept before it, and the
 * newest stands in at the end until the phone has moved that far. (Comparing with the latest sample instead, a
 * slow, steady sweep never got anywhere: two samples a fifth of a second apart are always closer than a step, so
 * checks and searches waited for frames that never came.)
 */
function keepStep(list, f, max, poseOf, dist, deg) {
  if (list.length && list[list.length - 1].standIn) list.pop();
  const base = list[list.length - 1];
  const step = !base || v3.dist(posePosition(poseOf(base)), posePosition(poseOf(f))) > dist || rotationDelta(poseOf(base), poseOf(f)) > deg * DEG;
  list.push(step ? f : { ...f, standIn: true });
  if (list.length > max) list.shift();
}

const keepMoved = (list, f, max) => keepStep(list, f, max, (x) => x.pose, 0.03, 4);

/** The same for camera images (the last three from different views). */
const keepImage = (list, img) => keepStep(list, img, 3, (x) => x.raw, 0.05, 6);

function rotateAbout(x, ang, p) {
  // Turn the whole scan frame by `ang` about the vertical line through p (scan coordinates).
  const r = xfApplyDir({ yaw: ang }, [x.t[0] - p[0], 0, x.t[2] - p[2]]);
  return { yaw: Math.atan2(Math.sin(x.yaw + ang), Math.cos(x.yaw + ang)), t: [r[0] + p[0], x.t[1], r[2] + p[2]] };
}

export { XF_ID, makeXf };
