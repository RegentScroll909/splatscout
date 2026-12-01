// The capture engine: consumes frames from a source (AR, camera or practice), analyses quality,
// tracks coverage, picks sharp keyframes, guides and coaches the user, and saves photos.

import { analyzeImage, downsample2, FlowTracker, SharpnessReference } from '../core/analyzer.js';
import { DirectionSphere, VoxelMap } from '../core/coverage.js';
import { Keyframer } from '../core/keyframer.js';
import { Coach } from '../core/coach.js';
import { MotionWindow, Parallax3DoF, blurRisk } from '../core/motion.js';
import { heightHint } from '../core/plans.js';
import { Bounds, polyArea, polyCentroid } from '../core/bounds.js';
import { Guide } from '../core/guide.js';
import { CloseUp } from '../core/closeup.js';
import { Relocalizer } from './relocalizer.js';
import { spaceOf, boundsFor, mainSpace, framesIn } from '../core/spaces.js';
import { integrateFrames } from '../core/score.js';
import { xfPose, xfPoints, xfInverse, xfCompose } from '../core/align.js';
import { makeKey, liveImage, grayFromBlob } from '../core/photomatch.js';
import { boundsGeometry, chevronTrail, standMarker, ghostPhone, cursorGeometry } from './guideDraw.js';
import { crc32 } from '../core/zip.js';
import {
  DEG, v3, angularVelocity, dirToAzEl, fovFromIntrinsics, posePosition, poseForward, rotationDelta, clamp, transformDir, percentile,
} from '../core/math.js';
import * as store from '../data/store.js';
import { uid } from '../data/store.js';

const ANALYSIS_INTERVAL = 0.1; // s
const DEPTH_SEEN_INTERVAL = 0.25; // s
const GUIDE_INTERVAL = 0.5; // s
const AREA_DONE = 0.85; // weighted surface coverage that counts as a complete scan area
const OVERLAP_PHOTOS = 8; // a new part starts with this many photos of what was already covered

export class CaptureSession {
  /**
   * @param {object} o
   * @param {object} o.capture capture record (from the store)
   * @param {object} o.template capture plan template
   * @param {object} o.source capture source (XRSource | CameraSource | DemoSource)
   * @param {object} o.settings user settings
   * @param {Array} o.existingFrames frames already saved for this capture
   * @param {function} [o.speak] voice output
   * @param {function} [o.onKeyframe] (meta, thumbBlob) per saved photo
   */
  constructor({ capture, template, source, settings, existingFrames = [], speak, onKeyframe, onSourceEnd }) {
    this.capture = capture;
    this.template = template;
    this.source = source;
    this.settings = settings;
    this.tracking = source.tracking;
    this.sixdof = source.tracking === '6dof';
    this.onKeyframe = onKeyframe;
    this.onSourceEnd = onSourceEnd;

    this.frames = existingFrames.map(stripBlobs);
    this.seq = this.frames.reduce((m, f) => Math.max(m, f.seq), 0);
    // Photo keys for re-alignment (photomatch.js): made as photos are taken, and from the saved
    // thumbnails when an earlier scan is continued.
    this.photoKeys = [];
    this._thumbs = new Map(existingFrames.filter((f) => f.thumb).map((f) => [f.id, f.thumb]));
    this.segment = (capture.segments || 0) + 1;
    this.space = this.segment * 100; // this session's own coordinates until it's lined up with an earlier one
    this.splits = 0;
    // Parts (spaces.js): photos are recorded in this part's own coordinates (this.space). The coverage
    // map may be shown in an earlier part's (viewSpace) once the background search lines them up;
    // recXf then takes the shown coordinates back to this part's.
    this.viewSpace = this.space;
    this.recXf = null;
    this.frameGen = 0; // counts changes of the coordinates shown: a photo framed before one is dropped
    this.home = null; // the earlier map being searched for in the background: {voxels, space, bounds, floorY}
    this.overlap = null; // a new part's first photos, of what was already covered: {need, got, refs}
    this.partNo = new Set(this.frames.filter((f) => f.tracked && f.pose).map((f) => spaceOf(f, capture))).size + 1;
    this.passIndex = 0;

    this.sphere = new DirectionSphere();
    this.passSpheres = new Map();
    this.voxels = new VoxelMap(template.voxel, template.maxObsDist);
    this.keyframer = new Keyframer({ tracking: this.tracking, strictness: settings.strictness });
    this.coach = new Coach({ strictness: settings.strictness, speak: settings.voice ? speak : null });
    this.flow = new FlowTracker();
    this.sharpRef = new SharpnessReference();
    this.motionWin = new MotionWindow(3);
    this.par3 = null;

    // Scan area. A new AR session has its own coordinates: the earlier area comes back once the
    // session has been lined up with the scan (resume()).
    this.bounds = null;
    this.reloc = this.sixdof ? new Relocalizer(this) : null;
    this.guide = this.sixdof ? new Guide({ template, bounds: this.bounds, voxels: this.voxels }) : null;
    this.guidePending = true;
    this.boundsDraft = null; // {corners: [[x, z], ...]} while the user marks the scan area
    this.boundsCursor = null;
    this.floorHits = [];
    this.events = []; // {type, ...} for the UI: pass complete, next pass, area complete
    this.passCompleteAt = 0;
    this.areaDone = false;

    this.recording = false;
    this.paused = false;
    this.manualPending = false;
    this.analysisPending = false;
    this.candidatePending = false;
    this.saveChain = Promise.resolve();
    this.saving = 0;

    this.t0 = 0;
    this.lastT = 0;
    this.prevPose = null;
    this.lastPose = null;
    this.displayIntr = null;
    this.lastHit = null;
    this.rotSpeed = 0;
    this.linSpeed = this.sixdof ? 0 : null;
    this.lastAnalysis = null;
    this.lastDepthSeen = 0;
    this.lastGuide = 0;
    this.lastOverlay = 0;
    this.lastMed = 0;
    this.depthMed = 0;
    this.floorY = null;
    this.startY = null;
    this.orientation = null;
    this.orientationChanged = false;
    this.expJumps = [];
    this.gapUntil = 0;
    this.lensUntil = 0;
    this.prevMean = null;
    this.target = null; // {point | dir, title, detail, kind}
    // Close-ups of signs and labels (closeup.js): the one being taken, a tap that waits for the next frame's
    // centre point, and the finished ones, kept with the capture.
    this.closeup = null;
    this.closeupWanted = false;
    this.closeups = (capture.closeups || []).slice();
    this.stats = {
      activeSec: (capture.stats && capture.stats.activeSec) || 0,
      lostSec: (capture.stats && capture.stats.lostSec) || 0,
      gaps: (capture.stats && capture.stats.gaps) || 0,
      exposureJumps: (capture.stats && capture.stats.exposureJumps) || 0,
      warnings: {},
    };
    this.baseWarnings = { ...((capture.stats && capture.stats.warnings) || {}) };
    this.live = {
      t: 0, trackState: 'n/a', chips: {}, primary: null, passProgress: 0, coverage: 0, guide: null,
      targetScreen: null, height: null, camRes: '', depth: false, frames: this.frames.length,
    };
  }

  get pass() {
    return this.template.passes[this.passIndex];
  }

  async start() {
    this.capture.segments = this.segment;
    await this.source.start({
      onFrame: (fi) => this._onFrame(fi),
      onEnd: () => {
        this.recording = false;
        if (this.onSourceEnd) this.onSourceEnd();
      },
    });
    this.live.depth = !!this.source.info.depth;
    this.recording = true;
    this.paused = false;
    this._boundsDirty = true;
  }

  /**
   * What an earlier AR session left to continue: the main space of the saved photos, if it has depth.
   * @returns {{space, count, frames: Array}|null}
   */
  resumable() {
    if (!this.sixdof) return null;
    const withDepth = (f) => f.tracked && f.pose && f.pts && f.pts.length;
    const main = mainSpace(this.frames, this.capture, withDepth);
    if (!main || main.count < 8) return null;
    const frames = this.frames.filter((f) => withDepth(f) && spaceOf(f, this.capture) === main.space);
    return { space: main.space, count: main.count, frames };
  }

  /**
   * Continue an earlier scan as a new part: photos start at once, in this AR session's own
   * coordinates, while the earlier map (with its scan area) is searched for in the background. Once
   * it's found, its coverage, scan area and path come back on screen. SplatStation joins the parts.
   */
  resume() {
    const r = this.resumable();
    if (!r) return false;
    const vm = new VoxelMap(this.template.voxel, this.template.maxObsDist);
    integrateFrames(vm, r.frames);
    const b = boundsFor(this.capture, r.space);
    const bounds = b ? Bounds.from({ ...b, space: r.space }) : null;
    if (bounds) vm.setBounds(bounds);
    if (this.capture.passIndex != null) this.passIndex = clamp(this.capture.passIndex, 0, this.template.passes.length - 1);
    this.resumed = r;
    this._resetPassGuide();
    this._watchHome({ voxels: vm, space: r.space, bounds, guide: null });
    this.overlap = { need: OVERLAP_PHOTOS, got: 0, refs: [], reason: 'resume' };
    this._emit('newPart', { reason: 'resume', part: this.partNo });
    this._keysFromThumbs(r.frames, r.space);
    return true;
  }

  /** Search for an earlier map in the background (relocalizer.watch); found, it's shown again (_linkHome). */
  _watchHome(home) {
    this.home = { ...home, floorY: home.bounds && home.bounds.poly ? home.bounds.floorY : home.voxels.floorY() };
    if (this.reloc) this.reloc.watch(this.home, this.lastT || 0);
  }

  /** Tracked photos taken in this part so far. */
  partPhotos() {
    let n = 0;
    for (const f of this.frames) if (f.tracked && spaceOf(f, this.capture) === this.space) n++;
    return n;
  }

  /** Tracked photos that belong on the map shown, with their poses in its coordinates (cached). */
  shownFrames() {
    const key = `${this.frames.length}|${this.viewSpace}|${(this.capture.links || []).length}`;
    if (this._shownKey !== key) {
      this._shownKey = key;
      this._shownList = framesIn(this.frames, this.capture, this.viewSpace, undefined, { points: false });
    }
    return this._shownList;
  }

  /** Photo keys from saved thumbnails, a few at a time so the AR view keeps running. */
  async _keysFromThumbs(frames, space) {
    const todo = frames.filter((f) => f.dimg && f.dnx && this._thumbs.has(f.id) && !this.photoKeys.some((k) => k.id === f.id));
    for (let i = 0; i < todo.length; i++) {
      const f = todo[i];
      try {
        const g = await grayFromBlob(this._thumbs.get(f.id));
        const d = Float32Array.from(f.dimg, (v) => v / 1000);
        const key = makeKey(g.gray, g.w, g.h, f.pose, f.intr, { d, nx: f.dnx, ny: f.dny });
        if (key) this.photoKeys.push({ ...key, id: f.id, space });
      } catch {}
      if (i % 6 === 5) await new Promise((r) => setTimeout(r, 0));
    }
  }

  /**
   * Keep scanning as a new part (tracking was lost and the view didn't line up again): a new segment
   * in the AR frame as it is now, with its own coordinates and an empty coverage map. Its first photos
   * should overlap what was already covered: SplatStation joins the parts from those. The map so far
   * keeps its scan area (the crop outline stays in its coordinates) and is searched for in the
   * background; once it's found, the coverage map is put back together on screen.
   * @param {boolean} [o.watch] search for the earlier map in the background (default true)
   */
  startNewPart({ watch = true } = {}) {
    if (!this.reloc) return;
    if (this.closeup) this._endCloseUp(true); // its point is in the coordinates that are about to go
    const shown = { voxels: this.voxels, space: this.viewSpace, bounds: this.bounds, guide: this.guide };
    // The map to search for: the one shown, or the earlier one this part was still looking for when
    // that's bigger (a short part that never lined up is left to SplatStation).
    const solid = (m) => m.voxels.stats().solid;
    const home = this.home && this.home.space !== shown.space && solid(this.home) > solid(shown) ? this.home : shown;
    const refs = this.frames.filter((f) => f.tracked && spaceOf(f, this.capture) === this.space).slice(-3).map((f) => f.id);
    this.reloc.newPart();
    this.reloc.unwatch();
    this.home = null;
    this.segment++;
    this.capture.segments = Math.max(this.capture.segments || 0, this.segment);
    this.space = this.segment * 100;
    while (this.frames.some((fr) => spaceOf(fr, this.capture) === this.space)) this.space++;
    this.viewSpace = this.space;
    this.recXf = null;
    this.partNo++;
    this.resumed = null;
    this.voxels = new VoxelMap(this.template.voxel, this.template.maxObsDist);
    this.bounds = null;
    this.guide = this.sixdof ? new Guide({ template: this.template, bounds: null, voxels: this.voxels }) : null;
    this._newFrame();
    if (watch && solid(home) >= 50) this._watchHome(home);
    this.overlap = { need: OVERLAP_PHOTOS, got: 0, refs, reason: 'lost' };
    this._emit('newPart', { reason: 'lost', part: this.partNo, refs });
  }

  /** What depends on the coordinates shown starts again (they just changed). */
  _newFrame() {
    this.frameGen++;
    this.floorHits = [];
    this.floorY = null;
    this.startY = null;
    this.prevPose = null;
    this.lastAnalysis = null;
    this._center = null;
    this._voxVersion = -1;
    this._boundsDirty = true;
    this._overlayKeyframesDirty = true;
    this._shownKey = null;
    this.areaDone = false;
    this.sphere.reset();
    this.passSpheres.clear();
    for (const f of this.shownFrames()) this.sphere.addView(f.pose, f.intr, { pos: posePosition(f.pose), odo: 0 }, 0);
    this.flow.reset();
    this.keyframer.cancel();
    this._resetPassGuide();
  }

  /**
   * The background search found this part in the earlier map: show that map again, with this part's
   * coverage added. Photos keep being recorded in this part's own coordinates (recXf); the link is
   * kept with the capture for the coverage map only (spaces.js).
   * @param {{yaw, t}} x this part's coordinates → the earlier map's
   */
  _linkHome(x) {
    const home = this.home;
    if (!home || !this.reloc) return;
    if (this.closeup) this._endCloseUp(true); // the view moves to the earlier part's coordinates
    const link = { from: this.space, to: home.space, xf: { yaw: +x.yaw.toFixed(5), t: x.t.map((v) => +v.toFixed(4)) }, at: Date.now() };
    this.capture.links = [...(this.capture.links || []).filter((l) => l.from !== this.space), link];
    const mine = this.frames.filter((f) => f.tracked && f.pose && spaceOf(f, this.capture) === this.space);
    integrateFrames(home.voxels, mine.map((f) => ({ ...f, pose: xfPose(x, f.pose), pts: f.pts && f.pts.length ? xfPoints(x, f.pts) : null })));
    this.reloc.xf = xfCompose(x, this.reloc.xf);
    this.reloc.lastGood = null;
    this.reloc.clock = [];
    this.reloc.pendingDrift = null;
    this.recXf = xfInverse(x);
    this.viewSpace = home.space;
    this.voxels = home.voxels;
    this.bounds = home.bounds || null;
    this.voxels.setBounds(this.bounds);
    this.guide = home.guide || new Guide({ template: this.template, bounds: this.bounds, voxels: this.voxels });
    this.guide.bounds = this.bounds;
    this.home = null;
    this._newFrame();
    this._emit('partsLinked', { part: this.partNo, area: !!(this.bounds && this.bounds.poly) });
  }

  pause() {
    this.paused = true;
    this.keyframer.cancel();
  }

  unpause() {
    this.paused = false;
    this.flow.reset();
  }

  setPass(i) {
    this.passIndex = clamp(i, 0, this.template.passes.length - 1);
    this._resetPassGuide();
  }

  nextPass() {
    if (this.passIndex < this.template.passes.length - 1) {
      this.passIndex++;
      this._resetPassGuide();
    }
  }

  _resetPassGuide() {
    this.guidePending = true;
    this.passCompleteAt = 0;
    this.lastGuide = 0;
  }

  shoot() {
    this.manualPending = true;
  }

  async stop() {
    if (this.closeup) this._endCloseUp(true);
    this.recording = false;
    this.keyframer.cancel();
    try {
      this.source.stop();
    } catch {}
    await this.saveChain;
    await this.saveCaptureRecord();
  }

  async saveCaptureRecord() {
    this.stats.warnings = mergeCounts(this.baseWarnings, this.coach.counts);
    this.capture.frameCount = this.frames.length;
    this.capture.stats = { ...this.stats };
    this.capture.passIndex = this.passIndex;
    this.capture.closeups = this.closeups;
    if (this.reloc && this.reloc.log.length) this.capture.alignLog = [...(this.capture.alignLog || []), ...this.reloc.log.splice(0)].slice(-50);
    this.capture.device = {
      ua: navigator.userAgent,
      camera: this.source.info.label,
      camW: this.source.info.camW,
      camH: this.source.info.camH,
      depth: !!this.source.info.depth,
    };
    await store.putCapture(this.capture);
  }

  // ------------------------------------------------------------------ scan area

  /** Start marking the scan area. Photos pause until it's done or skipped. */
  beginBounds() {
    this.boundsDraft = { corners: [] };
    this.pause();
  }

  /** The floor point under a screen point (CSS pixels), or null. */
  floorPoint(sx, sy) {
    const pose = this.lastPose, di = this.displayIntr;
    if (!pose || !di) return null;
    const fy = this.floorHeight();
    const d = v3.norm(transformDir(pose, [(sx - di.cx) / di.fx, -(sy - di.cy) / di.fy, -1]));
    const o = posePosition(pose);
    if (d[1] > -0.03) return null;
    const t = (fy - o[1]) / d[1];
    if (!(t > 0.2 && t < 20)) return null;
    return [o[0] + d[0] * t, fy, o[2] + d[2] * t];
  }

  /** True once there's evidence where the floor is (AR floor hits, mapped floor, or a scan area). */
  floorKnown() {
    return !!(this.bounds && this.bounds.poly) || this.floorHits.length >= 3 || this.voxels.floorY() != null;
  }

  /** The floor point under the centre dot (AR hit test when it lands on the floor). */
  centerFloorPoint() {
    const di = this.displayIntr;
    if (!di || !this.floorKnown()) return null;
    const fy = this.floorHeight();
    const h = this.lastHit;
    if (h && Math.abs(h.p[1] - fy) < 0.15) return [h.p[0], fy, h.p[2]];
    return this.floorPoint(di.w / 2, di.h / 2);
  }

  /** The surface under a screen point (from the coverage map), or null. */
  surfacePoint(sx, sy) {
    const pose = this.lastPose, di = this.displayIntr;
    if (!pose || !di) return null;
    const d = v3.norm(transformDir(pose, [(sx - di.cx) / di.fx, -(sy - di.cy) / di.fy, -1]));
    const hit = this.voxels.raycast(posePosition(pose), d, 10, 0.2);
    return hit ? hit.point : null;
  }

  addCorner(p) {
    if (!this.boundsDraft || !p) return false;
    this.boundsDraft.corners.push([p[0], p[2]]);
    return true;
  }

  undoCorner() {
    if (this.boundsDraft) this.boundsDraft.corners.pop();
  }

  draftArea() {
    const c = this.boundsDraft ? this.boundsDraft.corners : [];
    return c.length >= 3 ? Math.abs(polyArea(c)) : 0;
  }

  finishBounds() {
    const c = this.boundsDraft && this.boundsDraft.corners;
    if (!c || c.length < 3) return false;
    const skips = this.bounds ? this.bounds.skips : [];
    this.setBounds(new Bounds({ poly: c, floorY: this.floorHeight(), margin: this.template.boundsMargin || 0.35, skips, segment: this.segment, space: this.viewSpace }));
    this.boundsDraft = null;
    this.boundsCursor = null;
    this.unpause();
    return true;
  }

  cancelBounds() {
    this.boundsDraft = null;
    this.boundsCursor = null;
    this._boundsDirty = true;
    this.unpause();
  }

  setBounds(b) {
    this.bounds = b;
    this.voxels.setBounds(b);
    if (this.guide) this.guide.setBounds(b);
    this._saveBounds();
    this._boundsDirty = true;
    this.areaDone = false;
    this._resetPassGuide();
  }

  /** Stop counting the surface around p (windows, mirrors, places you can't reach). */
  skipSpot(p, r = 0.5) {
    if (!p) return false;
    if (!this.bounds) {
      this.bounds = new Bounds({ poly: null, floorY: null, segment: this.segment, space: this.viewSpace });
      this.voxels.setBounds(this.bounds);
      if (this.guide) this.guide.bounds = this.bounds;
    }
    this.bounds.addSkip(p, r);
    this.voxels.boundsChanged();
    this._saveBounds();
    if (this.guide) this.guide.gap = null;
    return true;
  }

  undoSkip() {
    if (!this.bounds || !this.bounds.skips.length) return false;
    this.bounds.removeLastSkip();
    this.voxels.boundsChanged();
    this._saveBounds();
    return true;
  }

  /** Remember the scan area with the capture, per coordinate space (the one it's shown in). */
  _saveBounds() {
    const json = this.bounds ? this.bounds.toJSON() : null;
    this.capture.bounds = json;
    this.capture.boundsBySpace = { ...(this.capture.boundsBySpace || {}), [this.viewSpace]: json };
  }

  /** Skip the spot the guide is currently pointing at (a close-up's: that view of it). */
  skipGuideSpot() {
    if (this.closeup) this.closeup.skip(this.lastT);
    else if (this.guide) this.guide.skip(this.lastT);
    this.lastGuide = 0;
  }

  // ------------------------------------------------------------------ close-ups

  /** A close-up of what the centre cross is on (AR only), found from the next frame. False when it can't be. */
  requestCloseUp() {
    if (!this.sixdof || this.boundsDraft || this.closeup) return false;
    this.closeupWanted = true;
    return true;
  }

  /** Stop the close-up being taken: the photos it already has stay close-ups. */
  cancelCloseUp() {
    this.closeupWanted = false;
    if (this.closeup) this._endCloseUp(true);
  }

  /** What the centre cross is on in this frame: the AR hit test, else depth, else the coverage map. */
  _centreSurface(fi, pos, fwd) {
    const ok = (p) => {
      const to = v3.sub(p, pos), d = v3.len(to);
      return d > 0.25 && d < 6 && v3.dot(v3.scale(to, 1 / d), fwd) > Math.cos(10 * DEG);
    };
    if (fi.hit && ok(fi.hit.p)) return { point: fi.hit.p.slice(), normal: fi.hit.n ? fi.hit.n.slice() : null };
    const g = fi.depth ? fi.depth.grid(5, 5, 0.25, 6) : null;
    if (g) {
      let best = null;
      for (let i = 0; i * 2 < g.uv.length; i++) {
        const e = (g.uv[2 * i] - 0.5) ** 2 + (g.uv[2 * i + 1] - 0.5) ** 2;
        if (!best || e < best.e) best = { e, p: [g.xyz[3 * i], g.xyz[3 * i + 1], g.xyz[3 * i + 2]] };
      }
      if (best && best.e < 0.05 && ok(best.p)) return { point: best.p, normal: null };
    }
    const hit = this.voxels.raycast(pos, fwd, 6, 0.25);
    return hit && ok(hit.point) ? { point: hit.point, normal: null } : null;
  }

  _startCloseUp(fi, pos, fwd, t) {
    const s = this._centreSurface(fi, pos, fwd);
    if (!s) {
      this._emit('closeupFailed', { reason: 'nothing' });
      return;
    }
    this.closeup = new CloseUp({ id: uid(), point: s.point, normal: s.normal, from: pos, floorY: this.floorHeight(), t });
    this.keyframer.cancel();
    this.lastGuide = 0;
    this._emit('closeupStarted', { views: this.closeup.views.length, dist: v3.dist(pos, s.point) });
  }

  /** The close-up is done or stopped: its record goes with the capture, in this part's own coordinates. */
  _endCloseUp(cancelled) {
    const cu = this.closeup;
    this.closeup = null;
    this.lastGuide = 0;
    const r = cu.record();
    const rec = this.recXf;
    if (rec) {
      const c = Math.cos(rec.yaw), s = Math.sin(rec.yaw), [x, , z] = r.facing;
      r.point = Array.from(xfPoints(rec, new Float32Array(r.point)), (v) => Math.round(v * 1000) / 1000);
      r.facing = [c * x + s * z, 0, -s * x + c * z].map((v) => Math.round(v * 1000) / 1000);
    }
    r.space = this.space;
    r.segment = this.segment;
    if (r.photos.length) this.closeups.push(r);
    this._emit('closeupDone', { photos: r.photos.length, done: r.done, views: r.views, cancelled });
  }

  /** Best floor height estimate: the scan area's, else AR floor hits, else the coverage map. */
  floorHeight() {
    if (this.bounds && this.bounds.poly) return this.bounds.floorY;
    if (this.floorHits.length >= 3) return percentile(this.floorHits, 0.2);
    const fy = this.voxels.floorY();
    if (fy != null) return fy;
    if (this.startY != null) return this.startY - 1.35;
    return this.lastPose ? this.lastPose[13] - 1.35 : 0;
  }

  /** Where the practice room's autopilot should walk and aim next. */
  autopilotTarget() {
    // While re-aligning there's no guide target: the practice tour just looks around.
    if (!this.guide || !this.lastPose || this.boundsDraft || (this.reloc && this.reloc.holding)) return null;
    if (this.closeup) {
      const v = this.closeup.next;
      return v ? { pos: v.pos, aim: v.aim } : null;
    }
    return this.guide.autopilot(posePosition(this.lastPose));
  }

  // ------------------------------------------------------------------ per frame
  _onFrame(fi) {
    const t = fi.t;
    if (!this.t0) this.t0 = t;
    const dt = this.lastT ? clamp(t - this.lastT, 0, 0.25) : 0;
    this.lastT = t;
    // Line the pose up with the scan. In place: the screen projection, depth points and overlay all
    // share this array, so they follow.
    const raw = this.reloc && fi.pose ? this.reloc.apply(fi) : null;
    if (this.reloc) this.reloc.frame(fi, raw, t, dt);
    const holding = !!(this.reloc && this.reloc.holding);
    if (this.recording && !this.paused) this.stats.activeSec += dt;
    const L = this.live;
    L.t = t;
    L.trackState = fi.trackState;
    if (fi.intr) L.camRes = `${fi.intr.w}×${fi.intr.h}`;
    if (fi.displayIntr) this.displayIntr = fi.displayIntr;
    this.lastHit = fi.hit || null;

    // Photo spacing when turning follows the real field of view (the Pixel's AR camera is 70° x 35°).
    if (fi.intr && !this.fovSet) {
      const fov = fovFromIntrinsics(fi.intr);
      this.keyframer.setFov((fov.h + fov.v) / 2);
      this.fovSet = true;
    }
    // Orientation lock: portrait/landscape must not change mid-capture.
    if (fi.intr) {
      const portrait = fi.intr.h > fi.intr.w;
      if (this.orientation === null) this.orientation = portrait;
      this.orientationChanged = portrait !== this.orientation;
    }
    if (fi.trackState === 'lost' && this.recording && !this.paused) this.stats.lostSec += dt;
    if (!fi.pose) {
      this.prevPose = null;
      L.primary = { id: 'lost', level: 'bad', title: 'Tracking lost', detail: 'Hold still and aim at a detailed, well-lit area until tracking comes back.' };
      L.targetScreen = null;
      return;
    }
    const pose = fi.pose;
    this.lastPose = pose;
    const pos = posePosition(pose);
    const fwd = poseForward(pose);
    const tracked6 = this.sixdof && fi.trackState === 'ok';

    // Speeds (smoothed).
    if (this.prevPose && dt > 0) {
      const rs = rotationDelta(this.prevPose, pose) / DEG / dt;
      this.rotSpeed += (Math.min(rs, 400) - this.rotSpeed) * 0.25;
      if (this.sixdof) {
        const ls = v3.dist(posePosition(this.prevPose), pos) / dt;
        this.linSpeed += (Math.min(ls, 5) - this.linSpeed) * 0.25;
      }
    }
    this.prevPose = pose;
    if (this.startY === null && tracked6) this.startY = pos[1];

    // Floor: horizontal AR hits well below the phone (the lowest ones, so tabletops don't count).
    if (fi.hit && !holding && fi.hit.n && fi.hit.n[1] > 0.9 && fi.hit.p[1] < pos[1] - 0.5 && fi.hit.p[1] > pos[1] - 2.3) {
      this.floorHits.push(fi.hit.p[1]);
      if (this.floorHits.length > 60) this.floorHits.shift();
    }

    // Depth: median distance, and the coverage map (surfaces seen, empty space carved).
    if (fi.depth && tracked6) {
      if (t - this.lastMed > 0.25) {
        this.lastMed = t;
        this.depthMed = fi.depth.median() || this.depthMed;
      }
      // While the position is being checked, depth only feeds the alignment (more of it, and
      // nothing goes into the map until it's lined up).
      if (t - this.lastDepthSeen > (holding ? 0.2 : DEPTH_SEEN_INTERVAL) && this.recording) {
        this.lastDepthSeen = t;
        const g = holding ? fi.depth.grid(32, 24) : fi.depth.grid(24, 18);
        if (!holding && g.xyz.length) {
          this.voxels.integrate(g.xyz, pos);
          if (this.reloc) this.reloc.mapUpdated(t);
        }
        if (this.reloc) this.reloc.addDepth(g, raw, fi.intr, t);
      }
    }
    if (this.reloc && this.recording) {
      const ev = this.reloc.tick(t);
      if (ev) this._onRelocEvent(ev);
      // The coordinates just changed: this frame's pose is still in the old ones, so it frames no photo.
      if (ev && /^(partsLinked|realigned|corrected|trackingBack)$/.test(ev.type)) {
        this.live.reloc = null;
        return;
      }
    }
    this.live.reloc = this.reloc && this.reloc.mode ? this._relocState() : null;
    const bg = this.reloc && this.reloc.bg;
    this.live.part = this.sixdof ? {
      no: this.partNo, linked: this.viewSpace !== this.space, searching: !!bg, confidence: bg ? bg.confidence : 0,
      overlap: this.overlap && !this.overlap.done ? { got: this.overlap.got, need: this.overlap.need, reason: this.overlap.reason } : null,
    } : null;

    // Marking the scan area: the floor cursor follows the centre dot.
    if (this.boundsDraft) {
      this.boundsCursor = this.centerFloorPoint();
      this._drawBoundsDraft();
    }

    // Close-up asked for: what the centre cross is on now (it waits while tracking isn't sure where it is).
    if (this.closeupWanted && tracked6 && !holding) {
      this.closeupWanted = false;
      this._startCloseUp(fi, pos, fwd, t);
    }

    // Image analysis at ~10 Hz.
    if (fi.requestAnalysis && !this.analysisPending && t - (this.lastAnalysis ? this.lastAnalysis.t : 0) >= ANALYSIS_INTERVAL) {
      this.analysisPending = true;
      const snap = { t, pose: pose.slice(), intr: fi.intr, raw: raw ? raw.slice() : null };
      fi.requestAnalysis()
        .then((a) => this._onAnalysis(a, snap))
        .catch((e) => console.warn('analysis', e))
        .finally(() => (this.analysisPending = false));
    }

    // Keyframe selection. Candidates are evaluated whenever a photo is (nearly) due, also while
    // moving: the keyframer keeps the sharpest one instead of waiting for the user to stop.
    // Not while AR tracking is lost or slipping ('limited'): those photos' positions are guesses.
    // An overhead or low pass with the phone at the wrong height: photos wait until it's raised or lowered (the
    // arrow says which). Otherwise they are eye-level photos again, which that pass doesn't count. The shutter
    // button still takes one.
    const gs = this.live.guide;
    const heightWait = !!(gs && gs.heightOff) && !this.manualPending;
    const canShoot = this.recording && !this.paused && !holding && !this.orientationChanged && fi.requestCandidate && !heightWait &&
      !(this.sixdof && (fi.trackState === 'lost' || fi.trackState === 'limited'));
    // Standing on a gap marker, aimed at the ring: that's the photo the guide asked for.
    if (canShoot && gs && gs.mode === 'gaps' && gs.wantPhoto && this.guide.gap === gs.next && !this.keyframer.forced) {
      const last = this.frames.length ? this.frames[this.frames.length - 1] : null;
      const recent = last && last.segment === this.segment && this.t0 + last.t > t - 1;
      if (!recent && this.rotSpeed < 25) this.keyframer.request();
    }
    // A close-up's view: on it, close enough and aimed at the thing.
    if (canShoot && gs && gs.mode === 'closeup' && gs.wantPhoto && !this.keyframer.forced) {
      const last = this.frames.length ? this.frames[this.frames.length - 1] : null;
      const recent = last && last.segment === this.segment && this.t0 + last.t > t - 0.8;
      if (!recent && this.rotSpeed < 20) this.keyframer.request();
    }
    // Same on a path: standing on the next spot, aimed, a photo is due even without moving on.
    if (canShoot && gs && gs.mode === 'path' && gs.wantPhoto && !this.keyframer.forced) {
      const last = this.frames.length ? this.frames[this.frames.length - 1] : null;
      const recent = last && last.segment === this.segment && this.t0 + last.t > t - 1.2;
      if (!recent && this.rotSpeed < 25) this.keyframer.request();
    }
    if (canShoot && !this.candidatePending && this.saving < 4) {
      const kstate = { t, pose, odo: this.par3 ? this.par3.odo : 0, depthMed: this.depthMed };
      const novelty = this.keyframer.novelty(kstate);
      const want = this.manualPending || novelty >= 0.6 || this.keyframer.seeking;
      if (want && t - (this.lastCand || 0) >= 0.12) {
        const risk = blurRisk(this.rotSpeed, this.linSpeed, this.depthMed || 2.5, fi.intr);
        const snap = {
          t, pose: pose.slice(), intr: { ...fi.intr }, novelty, risk, tracked: tracked6,
          rotSpeed: this.rotSpeed, linSpeed: this.linSpeed, depthMed: this.depthMed,
          odo: this.par3 ? this.par3.odo : 0, height: this.live.height,
          depth: fi.depth && tracked6 ? fi.depth.grid(40, 30) : null,
          manual: this.manualPending, pass: this.pass.id, gen: this.frameGen,
        };
        this.manualPending = false;
        this.candidatePending = true;
        this.lastCand = t;
        fi.requestCandidate()
          .then((c) => this._onCandidate(c, snap))
          .catch((e) => console.warn('candidate', e))
          .finally(() => (this.candidatePending = false));
      }
      // Nothing usable for a long time while a photo is due: that's an overlap gap.
      if (this.keyframer.seeking && !this.keyframer.best && t - this.keyframer.seekStart > 3) {
        this.keyframer.cancel();
        this.stats.gaps++;
        this.gapUntil = t + 3;
      }
    }

    // Guidance target and overlay data.
    if (t - this.lastGuide > GUIDE_INTERVAL) {
      this.lastGuide = t;
      this._updateGuidance(pos, fwd, tracked6, t);
    }
    if (t - this.lastOverlay > 0.2) {
      this.lastOverlay = t;
      this._updateOverlay(pos, fwd);
    }
    const tp = this.target && (this.target.point || this.target.dir);
    L.targetScreen = tp && fi.toScreen ? fi.toScreen(tp, !this.target.point) : null;
    L.aimOk = !!(this.target && this.target.point && v3.dot(fwd, v3.norm(v3.sub(this.target.point, pos))) > Math.cos(12 * DEG));
    L.cue = this._cue(pos, pose, t);
    L.stuck = !!(this.live.guide && this.live.guide.stuck && !this.paused);
    L.pose = pose;
  }

  _onRelocEvent(ev) {
    if (ev.type === 'searching' || ev.type === 'newPartOffer') this.keyframer.cancel();
    if (ev.type === 'partsLinked') {
      this._linkHome(ev.xf);
      return;
    }
    if (ev.type === 'realigned' || ev.type === 'trackingBack' || ev.type === 'corrected') {
      this._boundsDirty = true;
      this._overlayKeyframesDirty = true;
      this.flow.reset();
      this.lastGuide = 0;
      if (ev.type === 'realigned' && this.resumed) this.resumed = null;
    }
    this._emit(ev.type, ev);
  }

  /** Alignment status for the HUD. */
  _relocState() {
    const r = this.reloc, st = r.state || {};
    return {
      mode: r.mode, reason: st.reason, status: st.status, confidence: st.confidence || 0, preview: !!st.preview,
      manual: !!st.manual, hint: st.mapHint || null, since: this.lastT - (st.t0 || this.lastT), frames: st.frames ? st.frames.length : 0,
      metrics: st.metrics || null, photos: this.photoKeys.filter((k) => k.space === this.viewSpace).length,
    };
  }

  /** "I'm here" on the map while searching: [x, z] in scan coordinates, heading or null. */
  hintMapPosition(p, heading) {
    if (this.reloc && this.reloc.mode === 'search') this.reloc.hintMap(p, heading, this.reloc.prevRaw || this._rawNow());
  }

  /** Line up by hand while searching (drag on screen). */
  nudgeAlignment(right, forward, turnDeg) {
    if (this.reloc && this.reloc.mode === 'search') this.reloc.nudge(right, forward, turnDeg, this.reloc.prevRaw || this._rawNow());
  }

  /** Accept the alignment shown on screen. */
  acceptAlignment() {
    if (!this.reloc || this.reloc.mode !== 'search') return;
    const ev = this.reloc.acceptPreview(this.lastT);
    if (ev) this._onRelocEvent(ev);
  }

  /** Instead of the new part on offer: search the scan for where the phone is (photos wait meanwhile). */
  findPlace() {
    if (!this.reloc || this.reloc.mode !== 'offer') return;
    const st = this.reloc.state || {};
    this._onRelocEvent(this.reloc.begin(st.reason || 'lost', this.lastT, { priors: st.priors || [] }));
  }

  /** "I'm standing where this photo was taken." */
  hintAlignment(frame) {
    if (this.reloc && this.reloc.mode && frame && frame.pose) this.reloc.hintPhoto(frame.pose, this._rawNow());
  }

  /** Check the alignment now (the user thinks the dots are off). */
  realignNow() {
    if (!this.reloc || this.reloc.mode) return;
    const ev = this.reloc.begin('manual', this.lastT, { priors: [{ xf: { ...this.reloc.xf, t: this.reloc.xf.t.slice() }, radius: 1.5, yawRange: 30 }] });
    this._onRelocEvent(ev);
  }

  _rawNow() {
    const r = this.reloc;
    return r && r.recent.length ? r.recent[r.recent.length - 1].pose : null;
  }

  /**
   * One clear instruction for the middle of the screen: turn or tilt the phone, walk or sidestep, or
   * hold still. Turning is measured from the phone's heading, so "right" is always screen-right.
   * The kind of instruction only changes once a new one has held for a moment (no flicker between
   * directions); the numbers update live.
   * @returns {{kind: 'turn'|'tilt'|'around'|'walk'|'hold', arrow: number, label: string, dist?: number}|null}
   *   arrow: screen direction in degrees (0 = up, 90 = right)
   */
  _cue(pos, pose, t) {
    const gs = this.live.guide;
    if (!gs || !gs.next || !gs.phase || this.paused || this.boundsDraft || this.settings.guide === false) return this._settle(null, t);
    const fwd = poseForward(pose);
    // Heading = where the phone points, or the top of the screen when it points straight down.
    const f = Math.abs(fwd[1]) > 0.95 ? [pose[4], 0, pose[6]] : fwd;
    const hd = Math.atan2(f[0], f[2]);
    const wrapDeg = (a) => ((a / DEG + 540) % 360) - 180;
    let cue;
    if (gs.phase === 'height') {
      // Up or down, straight to the point (the coach card underneath says why).
      const up = gs.heightOff === 'up';
      cue = { kind: 'height', key: 'height' + (up ? 'u' : 'd'), arrow: up ? 0 : 180, label: up ? 'Raise the phone above your head' : 'Lower the phone to waist height', sub: gs.height != null ? `${gs.height.toFixed(1)} m now` : '' };
    } else if (gs.phase === 'walk' || gs.phase === 'go') {
      const c = gs.carrot;
      const vx = c[0] - pos[0], vz = c[2] - pos[2];
      const dist = Math.hypot(vx, vz);
      // Positive = to the right of the heading.
      const ang = wrapDeg(hd - Math.atan2(vx, vz));
      const a = Math.abs(ang);
      const side = ang > 0 ? 'right' : 'left';
      if (gs.phase === 'walk') {
        const label = a < 35 ? 'Walk ahead' : a > 145 ? 'Turn around' : `Walk to your ${side}`;
        cue = { kind: 'walk', key: 'walk' + (a < 35 ? 'f' : a > 145 ? 'b' : side), arrow: ang, label, dist };
      } else {
        const label = a < 35 ? 'Walk forward slowly' : a > 145 ? 'Step back slowly' : `Sidestep ${side}`;
        cue = { kind: 'walk', key: 'go' + (a < 35 ? 'f' : a > 145 ? 'b' : side), arrow: ang, label };
      }
    } else {
      const aim = gs.aimDir || gs.next.aim;
      const yaw = Math.abs(fwd[1]) > 0.95 ? 0 : wrapDeg(hd - Math.atan2(aim[0], aim[2]));
      const pitch = (Math.asin(clamp(aim[1], -1, 1)) - Math.asin(clamp(fwd[1], -1, 1))) / DEG;
      const round5 = (x) => Math.max(5, Math.round(Math.abs(x) / 5) * 5);
      if (gs.phase === 'hold' || (Math.abs(yaw) < 12 && Math.abs(pitch) < 12)) {
        cue = { kind: 'hold', key: 'hold', arrow: 0, label: gs.mode === 'gaps' || gs.phase === 'hold' ? 'Hold steady' : 'On target' };
      } else if (Math.abs(yaw) > 135) {
        cue = { kind: 'around', key: 'around', arrow: yaw > 0 ? 90 : -90, label: 'Turn around' };
      } else if (Math.abs(yaw) >= Math.abs(pitch) * 0.8) {
        cue = { kind: 'turn', key: 'turn' + (yaw > 0 ? 'r' : 'l'), arrow: yaw > 0 ? 90 : -90, label: `Turn ${yaw > 0 ? 'right' : 'left'} ${round5(yaw)}°` };
      } else {
        cue = { kind: 'tilt', key: 'tilt' + (pitch > 0 ? 'u' : 'd'), arrow: pitch > 0 ? 0 : 180, label: `Tilt ${pitch > 0 ? 'up' : 'down'} ${round5(pitch)}°` };
      }
    }
    return this._settle(cue, t);
  }

  _settle(cue, t) {
    const key = cue ? cue.key : '';
    if (key === this.cueKey) {
      this.cueCand = null;
      this.cueShown = cue;
      return cue;
    }
    if (!this.cueCand || this.cueCand.key !== key) this.cueCand = { key, t };
    // A first instruction shows at once; a change waits a moment, a disappearance a little longer.
    if (this.cueKey == null || t - this.cueCand.t >= (cue ? 0.45 : 0.6)) {
      this.cueKey = key;
      this.cueShown = cue;
      this.cueCand = null;
      return cue;
    }
    return this.cueShown || null;
  }

  // ------------------------------------------------------------------ analysis tick
  _onAnalysis(a, snap) {
    // While the position is checked or searched for, the camera image is compared with earlier photos
    // (the background search works in this part's coordinates, as shown).
    if (this.reloc && this.reloc.mode && snap.raw && snap.intr) this.reloc.addImage(liveImage(a.gray, a.w, a.h, snap.intr, snap.raw));
    else if (this.reloc && this.reloc.bg && snap.intr) this.reloc.addBgImage(liveImage(a.gray, a.w, a.h, snap.intr, snap.pose));
    const A = analyzeImage(a.gray, a.w, a.h);
    const relSharp = this.sharpRef.update(A.sharp, snap.t);
    const q = downsample2(a.gray, a.w, a.h);
    const s = downsample2(q.data, q.w, q.h);
    const flow = this.flow.update(s.data, s.w, s.h);
    const prev = this.lastAnalysis;
    this.lastAnalysis = { t: snap.t, pose: snap.pose };
    const dtA = prev ? snap.t - prev.t : 0;
    const rotDeg = prev ? rotationDelta(prev.pose, snap.pose) / DEG : 0;

    let flowSpeed = 0;
    if (flow && dtA > 0) {
      const disp = (Math.hypot(flow.tx, flow.ty) + Math.abs(flow.scale - 1) * (s.w / 2)) / s.w;
      flowSpeed = Math.hypot(flow.tx, flow.ty) / s.w / dtA;
      if (!this.sixdof) this.keyframer.addDisplacement(disp);
    }
    if (this.sixdof) {
      const trans = prev ? v3.dist(posePosition(prev.pose), posePosition(snap.pose)) : 0;
      this.motionWin.push(snap.t, rotDeg, trans);
    } else if (prev && dtA > 0) {
      if (!this.par3) this.par3 = new Parallax3DoF(s.w, snap.intr ? fovFromIntrinsics(snap.intr).h : 68);
      const omega = angularVelocity(prev.pose, snap.pose, dtA);
      const r = this.par3.update(flow, omega, dtA);
      flowSpeed = r.flowSpeed;
      this.motionWin.push(snap.t, rotDeg, r.transWidths);
      // A sudden zoom without movement = the phone switched lenses.
      if (flow && Math.abs(Math.log(flow.scale)) > 0.18 && this.rotSpeed < 10) this.lensUntil = snap.t + 4;
    }

    // Exposure jumps: big brightness change while the view is steady.
    if (this.prevMean != null && Math.abs(A.mean - this.prevMean) / Math.max(25, this.prevMean) > 0.15 && this.rotSpeed < 6 &&
      (this.linSpeed || 0) < 0.15 && flowSpeed < 0.06) {
      this.expJumps.push(snap.t);
      this.stats.exposureJumps++;
    }
    this.prevMean = A.mean;
    this.expJumps = this.expJumps.filter((x) => snap.t - x < 10);

    // Camera height above the floor (AR).
    let height = null;
    if (this.sixdof) {
      const y = snap.pose[13];
      const fy = this.bounds && this.bounds.poly ? this.bounds.floorY : this.floorY;
      if (fy !== null && y - fy > 0.15 && y - fy < 3) height = y - fy;
      else if (this.startY !== null) height = 1.35 + (y - this.startY);
    }
    this.live.height = height;

    const marking = !!this.boundsDraft;
    const signals = {
      t: snap.t,
      trackState: this.live.trackState,
      rotSpeed: this.rotSpeed,
      linSpeed: this.sixdof ? this.linSpeed : null,
      flowSpeed,
      relSharp,
      blurRisk: blurRisk(this.rotSpeed, this.linSpeed, this.depthMed || 2.5, snap.intr),
      mean: A.mean,
      clipHi: A.clipHi,
      clipLo: A.clipLo,
      texture: A.texture,
      spread: A.textureSpread,
      rotInPlace: this.recording && !this.paused && this.motionWin.rotatingInPlace(this.sixdof),
      depthMed: this.depthMed,
      orientationChanged: this.orientationChanged,
      recentGap: snap.t < this.gapUntil,
      lensSwitch: snap.t < this.lensUntil,
      exposureJumps: this.expJumps.length,
      heightHint: this.recording && !this.paused ? heightHint(this.pass, height) : null,
      guidance: marking
        ? this._boundsGuidance()
        : this.paused
          ? { title: 'Paused', detail: 'Tap ▶ to continue capturing.' }
          : this.target
            ? { title: this.target.title, detail: this.target.detail }
            : null,
      goodTitle: 'Looking good — keep going',
      goodDetail: this.pass.short,
    };
    const res = this.coach.update(signals);
    // While marking the scan area, the instructions matter more than capture tips.
    if (marking && res.primary && res.primary.level !== 'bad') res.primary = { id: 'bounds', level: 'info', ...signals.guidance };
    Object.assign(this.live, {
      primary: res.primary,
      active: res.active,
      chips: res.chips,
      metrics: { ...A, relSharp, flowSpeed, rotSpeed: this.rotSpeed, linSpeed: this.linSpeed, depthMed: this.depthMed },
    });
  }

  _boundsGuidance() {
    const n = this.boundsDraft.corners.length;
    if (!this.floorKnown()) return { title: 'Finding the floor…', detail: 'Point the phone at the floor and move it slowly from side to side.' };
    if (!this.boundsCursor) return { title: 'Aim lower, at the floor', detail: 'Point the centre cross at the floor where a corner of the area is.' };
    if (n === 0) return { title: 'Mark the scan area', detail: this.template.boundsHint || 'Aim the centre cross at the floor in each corner and tap Corner.' };
    if (n < 3) return { title: `Corner ${n + 1}`, detail: 'Aim at the next corner on the floor and tap Corner (or tap the spot on screen).' };
    return { title: `${n} corners · ${this.draftArea().toFixed(0)} m²`, detail: 'Add more corners, or tap Done when the outline matches the area.' };
  }

  // ------------------------------------------------------------------ candidates & keyframes
  _onCandidate(c, snap) {
    const A = analyzeImage(c.gray, c.w, c.h);
    const relSharp = this.sharpRef.update(A.sharp, snap.t);
    const data = { c, snap, A, relSharp, release: () => c.image.release() };
    // Framed before the coordinates changed (a new part, or lined up with the earlier map): its pose
    // would be recorded in the wrong part.
    if (!this.recording || this.paused || snap.gen !== this.frameGen) {
      data.release();
      return;
    }
    if (snap.manual) {
      this._commit(data, false, 'manual');
      return;
    }
    const ok = A.mean > 20 && A.texture > 0.004 && relSharp > 0.25;
    const decision = this.keyframer.offer({ t: snap.t, relSharp, blurRisk: snap.risk, ok, novelty: snap.novelty, data });
    if (decision) this._commit(decision.commit.data, decision.rushed);
  }

  _commit(data, rushed, forcedTrigger) {
    const { c, snap, A, relSharp } = data;
    this.keyframer.committed({ t: snap.t, pose: snap.pose, odo: snap.odo });
    const pos = posePosition(snap.pose); // in the coordinates shown
    // Recorded in this part's own coordinates: the map shown may be an earlier part's (recXf).
    const rec = this.recXf;
    const recPose = rec ? xfPose(rec, snap.pose) : snap.pose;
    const prev = lastOfSegment(this.frames, this.segment);
    const baseline = this.sixdof && prev && prev.tracked && snap.tracked ? v3.dist(posePosition(prev.pose), posePosition(recPose)) : null;
    const rotFromPrev = prev ? rotationDelta(prev.pose, recPose) / DEG : 0;
    const odoFromPrev = prev ? Math.abs((snap.odo || 0) - (prev.odo || 0)) : 0;

    const flags = [];
    if (rushed) flags.push('rushed');
    if (relSharp < 0.5) flags.push('blurry');
    if (A.mean < 45) flags.push('dark');
    if (A.clipHi > 0.1) flags.push('highlights');
    if (A.texture < 0.02) flags.push('lowtex');
    if (this.sixdof && !snap.tracked) flags.push('untracked');
    if (prev && rotFromPrev > 3 && (this.sixdof ? baseline != null && baseline < 0.04 : odoFromPrev < 0.02)) flags.push('rotonly');

    const trigger = forcedTrigger || (!prev ? 'first' : this.sixdof ? (baseline != null && baseline >= 0.08 ? 'trans' : 'rot') : odoFromPrev > 0.04 ? 'trans' : 'rot');
    // A close-up's photo (close enough, aimed at the thing, from one of its views): recorded as one, and kept
    // out of the pass's own progress.
    const cu = this.closeup && snap.gen === this.frameGen && this.closeup.viewFor(pos, poseForward(snap.pose)) ? this.closeup : null;
    const passId = cu ? 'closeup' : snap.pass;
    this.seq++;
    const [az, el] = dirToAzEl(poseForward(recPose));
    const meta = {
      id: uid(),
      captureId: this.capture.id,
      seq: this.seq,
      segment: this.segment,
      pass: passId,
      ...(cu ? { closeup: cu.id } : {}),
      t: Math.round((snap.t - this.t0) * 1000) / 1000,
      createdAt: Date.now(),
      tracking: this.tracking,
      tracked: this.sixdof ? snap.tracked : false,
      pose: Array.from(recPose),
      intr: snap.intr,
      odo: snap.odo || 0,
      az, el,
      height: snap.height,
      m: {
        relSharp: round3(relSharp), sharp: round3(A.sharp), mean: round3(A.mean), clipHi: round3(A.clipHi),
        clipLo: round3(A.clipLo), texture: round3(A.texture), rotSpeed: round3(snap.rotSpeed),
        linSpeed: snap.linSpeed == null ? null : round3(snap.linSpeed), depthMed: round3(snap.depthMed), blurRisk: round3(snap.risk),
      },
      flags,
      trigger,
      space: this.sixdof ? this.space : null,
      baseline: baseline == null ? null : round3(baseline),
      rotFromPrev: round3(rotFromPrev),
    };

    // Depth points (flying pixels already removed) with their colours, and the photo's coarse depth
    // image, which lets coverage be rebuilt later exactly as it was measured live.
    const dg = snap.depth;
    const pts = dg && dg.xyz.length ? dg.xyz : null; // in the coordinates shown
    meta.pts = pts && rec ? xfPoints(rec, pts) : pts;
    meta.rgb = pts ? c.image.sampleColors(dg.uv) : null;
    meta.dimg = dg ? Uint16Array.from(dg.d, (v) => Math.round(v * 1000)) : null;
    meta.dnx = dg ? dg.nx : 0;
    meta.dny = dg ? dg.ny : 0;

    // Coverage.
    const vp = { pos: this.sixdof && snap.tracked ? pos : null, odo: snap.odo || 0 };
    this.sphere.addView(snap.pose, snap.intr, vp, this.frames.length);
    let ps = this.passSpheres.get(passId);
    if (!ps) this.passSpheres.set(passId, (ps = { sphere: new DirectionSphere(), sectors: new Set() }));
    ps.sphere.addView(snap.pose, snap.intr, vp, this.frames.length);
    if (vp.pos) {
      const center = this._roomCenter();
      if (center) ps.sectors.add(Math.floor(((Math.atan2(pos[0] - center[0], -(pos[2] - center[2])) / DEG + 360) % 360) / 30));
      if (pts) this.voxels.integrate(pts, pos);
      if (dg) this.voxels.observeView(snap.pose, snap.intr, dg);
      if (this.guide) this.guide.onPhoto(snap.pose);
      if (dg) {
        const key = makeKey(c.gray, c.w, c.h, snap.pose, snap.intr, dg);
        if (key) this.photoKeys.push({ ...key, id: meta.id, space: this.viewSpace });
      }
      // A new part's first photos: of what was already covered, so the parts can be joined.
      const ov = this.overlap;
      if (ov && !ov.done && ++ov.got >= ov.need) {
        ov.done = true;
        this._emit('overlapDone', { part: this.partNo });
      }
    }
    this.frames.push(meta);
    if (cu) cu.onPhoto(snap.pose, meta.id);
    this.live.frames = this.frames.length;
    this._overlayKeyframesDirty = true;

    // Encode and save in the background, one at a time.
    this.saving++;
    this.saveChain = this.saveChain
      .then(async () => {
        const { jpeg, thumb } = await c.image.encodeBoth(this.settings.jpegQuality || 0.92, 320);
        c.image.release();
        const crc = crc32(new Uint8Array(await jpeg.arrayBuffer()));
        await store.putFrame({ ...meta, jpeg, thumb, crc, size: jpeg.size });
        if (this.onKeyframe) this.onKeyframe(meta, thumb);
        if (this.frames.length % 10 === 0) await this.saveCaptureRecord();
      })
      .catch((e) => {
        console.error('save failed', e);
        this.live.saveError = e.message || String(e);
      })
      .finally(() => this.saving--);
  }

  _roomCenter() {
    if (this.bounds && this.bounds.poly) {
      const [x, z] = polyCentroid(this.bounds.poly);
      return [x, 0, z];
    }
    if (this._center && this.lastT - this._centerT < 2) return this._center;
    let sx = 0, sz = 0, n = 0;
    for (const v of this.voxels.vox.values()) {
      if (!VoxelMap.isSolid(v)) continue;
      sx += v.sx / v.n; sz += v.sz / v.n; n++;
    }
    let c = null;
    if (n > 50) c = [sx / n, 0, sz / n];
    else {
      const ps = this.shownFrames().map((f) => posePosition(f.pose));
      if (ps.length > 5) c = [ps.reduce((s, p) => s + p[0], 0) / ps.length, 0, ps.reduce((s, p) => s + p[2], 0) / ps.length];
    }
    this._center = c;
    this._centerT = this.lastT;
    return c;
  }

  /** Progress of the current pass (0..1). */
  passProgress() {
    if (this.guide && this.guide.hasPath) return this.guide.progress();
    const pass = this.pass;
    const ps = this.passSpheres.get(pass.id);
    if (!ps) return 0;
    const bands = ps.sphere.bandCoverage(pass.bands, 1).fraction;
    if (this.sixdof && pass.loop) return 0.5 * (ps.sectors.size / 12) + 0.5 * bands;
    return bands;
  }

  /** Live coverage figure (0..1) for the HUD. */
  coverage() {
    const vs = this.voxels.stats();
    if (this.sixdof && vs.solid > 50) return { value: vs.coverage, kind: 'surfaces', stats: vs };
    const bc = this.sphere.bandCoverage(['low', 'mid', 'high'], 2);
    return { value: bc.fraction, kind: 'directions', stats: bc };
  }

  _emit(type, data = {}) {
    this.events.push({ type, ...data });
  }

  _updateGuidance(pos, fwd, tracked6, t) {
    if (this.reloc && this.reloc.holding) {
      this.target = null;
      this.live.guide = null;
      return;
    }
    if (this.sixdof && tracked6) {
      const fy = this.voxels.floorY();
      if (fy !== null) this.floorY = fy;
    }
    this.target = null;
    this.live.guide = null;
    this.live.coverage = this.coverage();
    if (this.boundsDraft) {
      this.live.passProgress = 0;
      return;
    }
    // A new part's first photos are of what was already covered (the overlap card says where): no path yet.
    if (this.overlap && !this.overlap.done) {
      this.live.passProgress = this.passProgress();
      return;
    }
    // A close-up being taken: its guidance instead of the pass's, which carries on where it was afterwards.
    this.live.closeup = null;
    if (this.closeup) {
      this.live.passProgress = this.passProgress();
      if (!tracked6) return;
      const cs = this.closeup.update({ pos, fwd, t });
      if (cs.complete) this._endCloseUp(false);
      else {
        this.live.guide = cs;
        this.live.closeup = { done: cs.done, total: cs.total };
        if (!this.paused) this.target = { point: cs.aimPoint, title: cs.instruction.title, detail: cs.instruction.detail, kind: 'closeup' };
        return;
      }
    }
    const vs = this.voxels.stats();
    const g = this.guide;
    if (g && tracked6) {
      if (this.guidePending) {
        g.setPass(this.pass, pos);
        // Spots already photographed (earlier passes, earlier sessions and parts on this map) count.
        for (const fr of this.shownFrames()) g.onPhoto(fr.pose);
        this.guidePending = false;
      }
      let gs = null;
      if (g.hasPath) {
        gs = g.update({ pos, fwd, t });
        this.live.passProgress = gs.progress;
      } else {
        this.live.passProgress = this.passProgress();
        // Without a path, point at gaps in the free-form passes, or once a lap is nearly done
        // (during a lap everything is still red, so the lap instruction stays the main message).
        const hintGaps = !this.pass.loop || this.live.passProgress >= 0.85;
        if (hintGaps && vs.solid > 30) gs = g.update({ pos, fwd, t });
      }
      this.live.guide = gs;
      if (gs && gs.skipped) this._emit('spotSkipped');
      if (gs && gs.next && gs.instruction && !this.paused) {
        this.target = { point: gs.aimPoint, title: gs.instruction.title, detail: gs.instruction.detail, kind: gs.mode };
      }
      // Gaps: nothing left within reach that would add angles. Say so once.
      if (gs && gs.complete && !g.hasPath && !this.passCompleteAt) {
        this.passCompleteAt = t;
        this._emit('passComplete', { pass: this.pass, last: this.passIndex >= this.template.passes.length - 1 });
      }
      // A walked path is done: say so, then move on to the next pass by itself.
      if (gs && gs.complete && g.hasPath) {
        if (!this.passCompleteAt) {
          this.passCompleteAt = t;
          this._emit('passComplete', { pass: this.pass, last: this.passIndex >= this.template.passes.length - 1, partial: !!gs.partial, progress: gs.progress });
        } else if (t - this.passCompleteAt > 2.5 && this.passIndex < this.template.passes.length - 1 && this.settings.autoAdvance !== false) {
          this.nextPass();
          this._emit('passStart', { pass: this.pass, index: this.passIndex });
        }
      }
    } else if (this.sixdof) {
      this.live.passProgress = this.passProgress();
    } else {
      this.live.passProgress = this.passProgress();
      const hintGaps = !this.pass.loop || this.live.passProgress >= 0.85;
      const tgt = hintGaps ? this.sphere.nextTarget(fwd, this.pass.bands, 2) : null;
      if (tgt) {
        this.target = { dir: tgt.bin.dir, binIndex: tgt.index, title: `Next: aim ${describeDir(fwd, tgt.bin.dir, false)}`, detail: 'Fill the white dots. Move a step between photos so each dot is seen from two spots.' };
      }
    }
    // The whole scan area is covered well enough to train.
    if (this.sixdof && this.bounds && this.bounds.poly && vs.solid > 50) {
      if (!this.areaDone && vs.coverage >= AREA_DONE) {
        this.areaDone = true;
        this._emit('areaComplete', { coverage: vs.coverage });
      } else if (this.areaDone && vs.coverage < AREA_DONE - 0.08) {
        this.areaDone = false;
      }
    }
  }

  _drawBoundsDraft() {
    const ov = this.source.overlay;
    if (!ov) return;
    const c = this.boundsDraft.corners;
    ov.setTris('bounds', new Float32Array(boundsGeometry(c, this.floorHeight(), { closed: false, cursor: this.boundsCursor, posts: true })));
    ov.setTris('cursor', this.boundsCursor ? new Float32Array(cursorGeometry(this.boundsCursor, true)) : null);
  }

  _updateOverlay(pos) {
    const ov = this.source.overlay;
    if (!ov) return;
    if (this.sixdof && this.voxels.version !== this._voxVersion) {
      this._voxVersion = this.voxels.version;
      const r = this.voxels.renderArrays();
      ov.setVoxels(r.pos, r.qual, this.voxels.size);
    }
    // While searching for the scan, only show it once there's a plausible guess (it then settles in place).
    // While a new part is offered the view no longer lines up with it: hidden too.
    const searching = !!(this.reloc && (this.reloc.mode === 'search' || this.reloc.mode === 'offer'));
    const showMap = !searching || !!(this.reloc.state && this.reloc.state.preview);
    ov.visible.voxels = this.settings.overlayVoxels !== false && showMap;
    ov.visible.guide = showMap;
    ov.visible.markers = !searching;
    if (this._overlayKeyframesDirty) {
      this._overlayKeyframesDirty = false;
      if (this.sixdof) {
        ov.setKeyframes(this.shownFrames().map((f) => ({ pos: posePosition(f.pose), fwd: poseForward(f.pose), flagged: f.flags.includes('blurry') || f.flags.includes('rushed') })));
      }
    }
    if (!this.sixdof || (this.voxels.stats().solid <= 50 && !(this.bounds && this.bounds.poly))) {
      const counts = this.sphere.counts();
      ov.setDirectionDots(this.sphere.bins.map((b) => b.dir), counts, pos, this.target && this.target.binIndex != null ? this.target.binIndex : -1, 2);
    } else {
      ov.clearDirectionDots();
    }
    if (!this.sixdof) return;

    // Scan-area outline.
    if (!this.boundsDraft && this._boundsDirty) {
      this._boundsDirty = false;
      const b = this.bounds;
      ov.setTris('bounds', b && b.poly ? new Float32Array(boundsGeometry(b.poly, b.floorY)) : null);
      ov.setTris('cursor', null);
    }
    // Guide: floor trail, "stand here" ring and ghost phone.
    const gs = this.live.guide;
    const fy = this.floorHeight();
    if (gs && gs.next && !this.paused && this.settings.guide !== false) {
      const out = gs.trail.length ? chevronTrail([[pos[0], fy, pos[2]], ...gs.trail.slice(1)]) : [];
      if (gs.stand) standMarker(out, gs.stand);
      if (gs.ghost) ghostPhone(out, gs.ghost.pos, gs.ghost.aim, fy, this.orientation !== false);
      ov.setTris('guide', new Float32Array(out));
    } else {
      ov.setTris('guide', null);
    }
    // Beacon on the surface to fill (gap mode); paths use the on-screen ring only.
    ov.setTarget(this.target && this.target.point && this.target.kind !== 'path' ? this.target.point : null);
  }
}

/** "to your left, higher up (2.3 m away)" — where `to` is relative to the camera. */
function describeDir(fwd, to, isPoint) {
  const [fa, fe] = dirToAzEl(fwd);
  const [ta, te] = dirToAzEl(v3.norm(to));
  const d = ((ta - fa + 540) % 360) - 180;
  const h = Math.abs(d) < 25 ? 'ahead' : Math.abs(d) > 135 ? 'behind you' : d > 0 ? 'to your right' : 'to your left';
  const v = te - fe > 30 ? ', higher up' : te - fe < -30 ? ', lower down' : '';
  return isPoint ? `${h}${v} (${v3.len(to).toFixed(1)} m away)` : `${h}${v}`;
}

function lastOfSegment(frames, seg) {
  for (let i = frames.length - 1; i >= 0; i--) if (frames[i].segment === seg) return frames[i];
  return null;
}

function stripBlobs(f) {
  const { jpeg, thumb, ...rest } = f;
  return rest;
}

function mergeCounts(a = {}, b = {}) {
  const out = { ...a };
  for (const k in b) out[k] = (out[k] || 0) + b[k];
  return out;
}

const round3 = (x) => (x == null || !isFinite(x) ? x : Math.round(x * 1000) / 1000);
