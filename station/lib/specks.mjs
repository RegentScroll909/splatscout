// Dark specks: clears a splat of faint, black, paper-thin splats hanging in mid-air, without training again.
//
// The phone's exposure drifts from photo to photo, and Brush has no other way to make one photo darker than the next:
// it hangs sheets of 3-6% black in the air in front of the cameras, like tinted glass. Seen from where the photos were
// taken they only dim the picture; from anywhere else they are seen edge-on, as faint black hairlines and smudges.
//
// The photos say where the air is empty: each point COLMAP triangulated was seen from its photos, so nothing solid
// stands in between. A splat goes only when all of this holds: many of those sight lines pass through where it is, no
// triangulated point is near it, and it is faint, black, and flat (or a thread). What's cleared is kept beside the
// splat (scene.specks.ply), so it can be put back.

import { existsSync } from 'node:fs';
import { splitPly } from './crop.mjs';
import { readModel } from './colmapmodel.mjs';

const CELL = 0.04; // m: the empty-space map's cells (bigger in a huge space, see MAX_CELLS)
const MAX_CELLS = 60e6;
const AROUND = 4; // m mapped around where the photos were taken
const MAX_LINES = 3e6; // sight lines used
export const SPECK = {
  sheet: { seen: 20, away: 0.08, opacity: 0.15, light: 0.15 }, // paper-thin sheets
  thread: { seen: 10, away: 0.05, opacity: 0.3, light: 0.3, width: 0.01 }, // specks and threads under 1 cm wide
};
const FLAT = 0.05; // a sheet: its thickness is under this much of its width

const tick = () => new Promise((r) => setImmediate(r));

/**
 * Where the photos show empty air.
 * @param {string} modelDir the COLMAP model the splat was trained on (metres)
 * @returns {Promise<{seen: (x, y, z) => number, near: (x, y, z, r: number) => boolean, lines: number}>} seen: how many
 *   sight lines pass through there; near: whether a triangulated point is within r (up to 10 cm)
 */
export async function emptyAir(modelDir) {
  const { images, points: P } = await readModel(modelDir, { tracks: true });
  if (!images.length || !P || !P.n) throw new Error('The camera solve has no points to tell empty air by');
  const eye = new Map(images.map((m) => [m.id, m.C]));
  // Points seen in few photos, or a little differently in each, can be anywhere along their sight lines.
  const good = (i) => P.track[i] >= 4 && P.err[i] < 1.5;
  const lo = [0, 1, 2].map((k) => images.reduce((v, m) => Math.min(v, m.C[k]), Infinity) - AROUND);
  const hi = [0, 1, 2].map((k) => images.reduce((v, m) => Math.max(v, m.C[k]), -Infinity) + AROUND);
  const vol = (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]);
  const h = Math.max(CELL, Math.cbrt(vol / MAX_CELLS));
  const [nx, ny, nz] = [0, 1, 2].map((k) => Math.ceil((hi[k] - lo[k]) / h));
  const grid = new Uint16Array(nx * ny * nz);

  const R = 0.1, cells = new Map(); // the good points, by 10 cm cell
  const key = (x, y, z) => (Math.floor(x / R) + 4096) * 67108864 + (Math.floor(y / R) + 4096) * 8192 + Math.floor(z / R) + 4096;
  let total = 0;
  for (let i = 0; i < P.n; i++) if (good(i)) total += P.track[i];
  const every = Math.max(1, Math.ceil(total / MAX_LINES));
  let lines = 0, n = 0;
  for (let i = 0, t = 0; i < P.n; t += P.track[i++]) {
    if (i % 20000 === 19999) await tick();
    if (!good(i)) continue;
    const x = P.xyz[i * 3], y = P.xyz[i * 3 + 1], z = P.xyz[i * 3 + 2], k = key(x, y, z), at = cells.get(k);
    if (at) at.push(x, y, z);
    else cells.set(k, [x, y, z]);
    for (let j = 0; j < P.track[i]; j++) {
      const c = eye.get(P.seenBy[t + j]);
      if (!c || n++ % every) continue;
      const len = Math.hypot(x - c[0], y - c[1], z - c[2]);
      const steps = Math.floor((len * 0.97 - Math.max(0.08, 2 * h)) / h); // stops short of the surface itself
      const dx = ((x - c[0]) / len), dy = ((y - c[1]) / len), dz = ((z - c[2]) / len);
      let last = -1;
      for (let s = 0; s < steps; s++) {
        const a = Math.floor((c[0] + dx * s * h - lo[0]) / h), b = Math.floor((c[1] + dy * s * h - lo[1]) / h), d = Math.floor((c[2] + dz * s * h - lo[2]) / h);
        if (a < 0 || b < 0 || d < 0 || a >= nx || b >= ny || d >= nz) break; // it started inside: it won't come back
        const g = (a * ny + b) * nz + d;
        if (g !== last && grid[g] < 65535) grid[g]++;
        last = g;
      }
      lines++;
    }
  }
  return {
    lines,
    seen(x, y, z) {
      const a = Math.floor((x - lo[0]) / h), b = Math.floor((y - lo[1]) / h), d = Math.floor((z - lo[2]) / h);
      return a < 0 || b < 0 || d < 0 || a >= nx || b >= ny || d >= nz ? 0 : grid[(a * ny + b) * nz + d] * every;
    },
    near(x, y, z, r) {
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let d = -1; d <= 1; d++) {
        const at = cells.get(key(x + a * R, y + b * R, z + d * R));
        if (at) for (let i = 0; i < at.length; i += 3) if (Math.hypot(at[i] - x, at[i + 1] - y, at[i + 2] - z) <= r) return true;
      }
      return false;
    },
  };
}

/** Whether a splat is a dark speck: {x, y, z, opacity (0-1), light (0-1), size: [3], any order (m)}. */
export function isSpeck(s, air) {
  const [thin, width] = s.size.slice().sort((a, b) => a - b);
  const is = (r) => s.opacity < r.opacity && s.light < r.light && air.seen(s.x, s.y, s.z) >= r.seen && !air.near(s.x, s.y, s.z, r.away);
  return (width < SPECK.thread.width && is(SPECK.thread)) || (thin < FLAT * width && is(SPECK.sheet));
}

/**
 * Clear a splat's dark specks into a file beside it.
 * @param {string} scene the splat (.ply), changed in place
 * @param {string} specks where the cleared splats go; what an earlier run put there is judged again with the rest
 * @param {string} modelDir the COLMAP model it was trained on
 * @returns {Promise<{kept: number, removed: number}>}
 */
export async function clearSpecks(scene, specks, modelDir) {
  const air = await emptyAir(modelDir);
  return splitPly(existsSync(specks) ? [scene, specks] : scene, scene, (off) => {
    for (const p of ['opacity', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'scale_0', 'scale_1', 'scale_2']) if (!(p in off)) throw new Error(`The splat has no ${p} values`);
    return (c, o) => {
      const f = (p) => c.readFloatLE(o + off[p]);
      const opacity = 1 / (1 + Math.exp(-f('opacity')));
      if (opacity >= SPECK.thread.opacity) return true;
      const col = (p) => Math.min(1, Math.max(0, 0.5 + 0.2820948 * f(p)));
      return !isSpeck({
        x: f('x'), y: f('y'), z: f('z'), opacity, light: (col('f_dc_0') + col('f_dc_1') + col('f_dc_2')) / 3,
        size: [Math.exp(f('scale_0')), Math.exp(f('scale_1')), Math.exp(f('scale_2'))],
      }, air);
    };
  }, { outside: specks });
}
