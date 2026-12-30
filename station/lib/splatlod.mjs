// Lighter copies of finished splats: the splats that count most, at most `max` of them.
//
// For the building view, where several are shown at once: the opaque and big ones inside the capture's own box, in
// the .splat format (32 bytes a splat: centre and size as floats, colour with opacity, then the turn as bytes).
// Turned like the capture's levelled model (y up), so the building view moves them exactly as it moves the capture's
// points. A cropped splat's copies keep only its scan area (placement.mjs cropOf).
//
// For the club site (publish.mjs): the ones that look biggest from where the photos were taken (`eyes`), so the copy
// spends its splats on what was walked past rather than on the big blurry background, written as SPZ (an .spz `out`):
// Niantic's compressed format, which Spark reads, at about 16 bytes a splat, so twice as many fit under GitHub's
// file limits. On Outside stairs (5.0 M splats) the 1.3 M biggest lost the lettering on a sign and the bins; 2.6 M
// picked from the photos, in the same 40 MB, kept it (Dec 2026).

import { openSync, readSync, closeSync, writeFileSync, renameSync } from 'node:fs';
import { gzip, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import { readHeader } from './crop.mjs';

const C0 = 0.28209479177387814; // spherical harmonics, degree 0: the colour seen from every side
export const ROW = 32;
const tick = () => new Promise((r) => setImmediate(r));
const gzipAsync = promisify(gzip);

// SPZ, version 2 (github.com/nianticlabs/spz): a 16-byte header, then the splats column by column, gzipped. Centres
// are 24-bit fixed point (12 bits after the point: a quarter of a millimetre, out to 2 km); opacity, colour (the
// degree-0 harmonic), log size and the turn's x, y and z (its w made positive) are a byte each: 19 bytes a splat
// before gzip. No view-dependent colour: all of it would take a 2.6 M copy past GitHub's 50 MB warning.
const SPZ_MAGIC = 0x5053474e, SPZ_VERSION = 2, SPZ_FRACTION = 12, SPZ_COLOR = 0.15 * 255;
export const SPZ_ROW = 19; // bytes a splat before gzip: what a copy can come to at most
const GREY = (200 / 255 - 0.5) / C0; // a splat without colour: the grey the .splat copies give it

/**
 * The distance from a point to the nearest of `points` ([[x, y, z], ...]), as a function: a k-d tree, so millions of
 * splats against a few thousand photos take a second or two. Infinity when there are no points.
 */
export function nearestDistance(points) {
  const n = points.length, P = new Float64Array(n * 3);
  points.forEach((p, i) => P.set([+p[0], +p[1], +p[2]], i * 3));
  const swap = (a, b) => {
    for (let k = 0; k < 3; k++) {
      const t = P[a * 3 + k];
      P[a * 3 + k] = P[b * 3 + k];
      P[b * 3 + k] = t;
    }
  };
  // Each range's middle point splits it on one axis (x, then y, then z): smaller ones before it, larger after.
  const build = (lo, hi, axis) => {
    if (hi - lo < 2) return;
    const mid = (lo + hi) >> 1;
    for (let l = lo, r = hi - 1; l < r;) {
      const pivot = P[((l + r) >> 1) * 3 + axis];
      let i = l, j = r;
      while (i <= j) {
        while (P[i * 3 + axis] < pivot) i++;
        while (P[j * 3 + axis] > pivot) j--;
        if (i <= j) swap(i++, j--);
      }
      if (mid <= j) r = j;
      else if (mid >= i) l = i;
      else break;
    }
    build(lo, mid, (axis + 1) % 3);
    build(mid + 1, hi, (axis + 1) % 3);
  };
  build(0, n, 0);
  let best = Infinity, qx = 0, qy = 0, qz = 0;
  const search = (lo, hi, axis) => {
    if (lo >= hi) return;
    const mid = (lo + hi) >> 1, o = mid * 3, dx = qx - P[o], dy = qy - P[o + 1], dz = qz - P[o + 2];
    const d2 = dx * dx + dy * dy + dz * dz, side = axis === 0 ? dx : axis === 1 ? dy : dz, next = (axis + 1) % 3;
    if (d2 < best) best = d2;
    if (side < 0) {
      search(lo, mid, next);
      if (side * side < best) search(mid + 1, hi, next);
    } else {
      search(mid + 1, hi, next);
      if (side * side < best) search(lo, mid, next);
    }
  };
  return (x, y, z) => {
    best = Infinity;
    qx = x;
    qy = y;
    qz = z;
    search(0, n, 0);
    return Math.sqrt(best);
  };
}

const isIdentity = (R) => !R || R.every((v, i) => Math.abs(v - (i % 4 === 0 ? 1 : 0)) < 1e-9);
const rot3 = (R, [x, y, z]) => [R[0] * x + R[1] * y + R[2] * z, R[3] * x + R[4] * y + R[5] * z, R[6] * x + R[7] * y + R[8] * z];

/** The quaternion [w, x, y, z] of a row-major rotation matrix. */
export function quatOf(R) {
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = R, tr = m00 + m11 + m22;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    return [0.25 * s, (m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s];
  }
  if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    return [(m21 - m12) / s, 0.25 * s, (m01 + m10) / s, (m02 + m20) / s];
  }
  if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    return [(m02 - m20) / s, (m01 + m10) / s, 0.25 * s, (m12 + m21) / s];
  }
  const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
  return [(m10 - m01) / s, (m02 + m20) / s, (m12 + m21) / s, 0.25 * s];
}
const qmul = ([aw, ax, ay, az], [bw, bx, by, bz]) => [aw * bw - ax * bx - ay * by - az * bz, aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw];

// SPZ v2 stores only x, y and z. Rounding those three bytes can change the reconstructed
// w = sqrt(1 - x² - y² - z²) a lot near w = 0. Turning an ellipsoid by 180° around any of
// its own axes flips two axis signs and leaves its covariance unchanged. Choose the turn
// that puts the largest component in w, so |w| is at least 0.5 before rounding.
function spzRotation(q) {
  const [w, x, y, z] = q;
  const largest = Math.max(Math.abs(w), Math.abs(x), Math.abs(y), Math.abs(z));
  if (Math.abs(w) === largest) return q;
  if (Math.abs(x) === largest) return [-x, w, z, -y];
  if (Math.abs(y) === largest) return [-y, -z, w, x];
  return [-z, y, -x, w];
}

/** Zero all but the n highest scores in place, for 0 < n < the number of positive scores. */
function keepTop(imp, n) {
  // Positive Float32 scores sort in the same order as their unsigned bits. Find the nth largest
  // one byte at a time, with a 1 KiB histogram and no second copy of the millions of scores.
  const bits = new Uint32Array(imp.buffer, imp.byteOffset, imp.length);
  const hist = new Uint32Array(256);
  let cut = 0, mask = 0, take = n, ties = 0;
  for (let shift = 24; shift >= 0; shift -= 8) {
    hist.fill(0);
    for (let i = 0; i < bits.length; i++) {
      const v = bits[i];
      if ((v & mask) === cut) hist[(v >>> shift) & 255]++;
    }
    let b = 255;
    while (hist[b] < take) take -= hist[b--];
    cut |= b << shift;
    mask |= 255 << shift;
    ties = hist[b];
  }
  // Keep every higher score, plus exactly 'take' of the 'ties' at the cut. Space them evenly in
  // file order so a run of equal scores sorted by position doesn't lose one end of the scene.
  let credit = Math.floor(ties / 2);
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] > cut) continue;
    if (bits[i] === cut) {
      credit += take;
      if (credit >= ties) {
        credit -= ties;
        continue;
      }
    }
    bits[i] = 0;
  }
}

/**
 * Write a lighter copy of a trained splat (.ply, 3DGS layout): a .splat file, or SPZ when `out` ends in .spz.
 * @param {object} o
 * @param {string} o.ply the splat
 * @param {string} o.out the .splat or .spz file to write
 * @param {number} o.max at most this many splats
 * @param {number[]|null} [o.box] [x0, y0, z0, x1, y1, z1]: leave out what's outside (levelled coordinates)
 * @param {number[]|null} [o.rot] row-major 3×3 that levels the model (the capture's), or null
 * @param {((x: number, y: number, z: number) => boolean)|null} [o.inside] leave out what this says no to (levelled
 *   coordinates): a cropped splat's scan area, big splats included
 * @param {number[][]|null} [o.eyes] where the photos were taken ([x, y, z], levelled coordinates): splats count by
 *   how big they look from the nearest one. Without them, by how big they are.
 * @param {number} [o.near] how close to a photo counts as that close at most (0.5 m, in the splat's units): what's
 *   nearer still counts no more than it would there
 * @returns {Promise<{count: number, kept: number}>} splats in the .ply, and written
 */
export async function splatLod({ ply, out, max = Infinity, box = null, rot = null, inside = null, minOpacity = 0.03, eyes = null, near = 0.5 }) {
  const spz = /\.spz$/i.test(out);
  const fd = openSync(ply, 'r');
  try {
    const { dataStart, count, stride, off } = readHeader(fd);
    for (const p of ['opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']) if (!(p in off)) throw new Error(`The splat has no ${p} values`);
    const R = isIdentity(rot) ? null : rot, qR = R ? quatOf(R) : null, color = 'f_dc_0' in off;
    const per = Math.max(1, Math.floor((8 << 20) / stride)), chunk = Buffer.alloc(per * stride);
    const f = (o, k) => chunk.readFloatLE(o + off[k]);
    const centre = (o) => (R ? rot3(R, [f(o, 'x'), f(o, 'y'), f(o, 'z')]) : [f(o, 'x'), f(o, 'y'), f(o, 'z')]);
    const dist = eyes && eyes.length ? nearestDistance(eyes) : null;
    // First pass: how much each splat counts, 0 when left out. Its opacity times the area of its broad side, and with
    // photos, that over the square of its distance from the nearest one: about the area it covers in that photo.
    const imp = new Float32Array(count);
    let kept = 0;
    for (let i = 0; i < count; i += per) {
      const m = Math.min(per, count - i);
      readSync(fd, chunk, 0, m * stride, dataStart + i * stride);
      for (let j = 0; j < m; j++) {
        const o = j * stride, a = 1 / (1 + Math.exp(-f(o, 'opacity')));
        if (a < minOpacity) continue;
        const [x, y, z] = centre(o);
        if (box && (x < box[0] || y < box[1] || z < box[2] || x > box[3] || y > box[4] || z > box[5])) continue;
        if (inside && !inside(x, y, z)) continue;
        const s = [f(o, 'scale_0'), f(o, 'scale_1'), f(o, 'scale_2')].map(Math.exp).sort((p, q) => q - p);
        imp[i + j] = Math.max(1e-30, (a * s[0] * s[1]) / (dist ? Math.max(dist(x, y, z), near) ** 2 : 1));
        if (Number.isFinite(imp[i + j])) kept++;
        else imp[i + j] = 0;
      }
      await tick();
    }
    const n = Math.min(kept, Math.max(0, Math.floor(max)));
    if (n > 0 && n < kept) keepTop(imp, n);
    // Second pass: write the selected splats in file order.
    const buf = spz ? null : Buffer.alloc(n * ROW);
    const col = spz ? { pos: Buffer.alloc(n * 9), alpha: Buffer.alloc(n), rgb: Buffer.alloc(n * 3), scale: Buffer.alloc(n * 3), rot: Buffer.alloc(n * 3) } : null;
    let w = 0;
    const byte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    for (let i = 0; i < count && w < n; i += per) {
      const m = Math.min(per, count - i);
      readSync(fd, chunk, 0, m * stride, dataStart + i * stride);
      for (let j = 0; j < m && w < n; j++) {
        if (!imp[i + j]) continue;
        const o = j * stride, [x, y, z] = centre(o), alpha = byte(255 / (1 + Math.exp(-f(o, 'opacity'))));
        let q = [f(o, 'rot_0'), f(o, 'rot_1'), f(o, 'rot_2'), f(o, 'rot_3')];
        const qn = Math.hypot(...q) || 1;
        q = q.map((v) => v / qn);
        if (qR) q = qmul(qR, q);
        if (spz) {
          [x, y, z].forEach((v, k) => col.pos.writeIntLE(Math.max(-0x800000, Math.min(0x7fffff, Math.round(v * (1 << SPZ_FRACTION)))), w * 9 + k * 3, 3));
          col.alpha[w] = alpha;
          for (let k = 0; k < 3; k++) col.rgb[w * 3 + k] = byte((color ? f(o, 'f_dc_' + k) : GREY) * SPZ_COLOR + 127.5);
          for (let k = 0; k < 3; k++) col.scale[w * 3 + k] = byte((f(o, 'scale_' + k) + 10) * 16);
          q = spzRotation(q);
          const sign = q[0] < 0 ? -127.5 : 127.5; // q and -q are the same turn: the one with w >= 0, so w needn't be kept
          for (let k = 0; k < 3; k++) col.rot[w * 3 + k] = byte(q[k + 1] * sign + 127.5);
        } else {
          const b = w * ROW;
          buf.writeFloatLE(x, b);
          buf.writeFloatLE(y, b + 4);
          buf.writeFloatLE(z, b + 8);
          for (let k = 0; k < 3; k++) buf.writeFloatLE(Math.exp(f(o, 'scale_' + k)), b + 12 + 4 * k);
          for (let k = 0; k < 3; k++) buf[b + 24 + k] = color ? byte((0.5 + C0 * f(o, 'f_dc_' + k)) * 255) : 200;
          buf[b + 27] = alpha;
          for (let k = 0; k < 4; k++) buf[b + 28 + k] = byte(q[k] * 128 + 128);
        }
        w++;
      }
      await tick();
    }
    if (spz) {
      const head = Buffer.alloc(16); // then SH degree 0, and no flags
      head.writeUInt32LE(SPZ_MAGIC, 0);
      head.writeUInt32LE(SPZ_VERSION, 4);
      head.writeUInt32LE(w, 8);
      head[13] = SPZ_FRACTION;
      writeFileSync(out + '.tmp', await gzipAsync(Buffer.concat([head, col.pos, col.alpha, col.rgb, col.scale, col.rot]), { level: 9 }));
    } else writeFileSync(out + '.tmp', buf);
    renameSync(out + '.tmp', out);
    return { count, kept: w };
  } finally {
    closeSync(fd);
  }
}

/**
 * Read an SPZ file that splatLod wrote (version 2, no view-dependent colour), for the self-checks:
 * {count, fractionBits, shDegree, splats: [{x, y, z, scale: [3] (metres), rgb: [3] (0 to 1), alpha, rot: [w, x, y, z]}]}.
 */
export function readSpz(file) {
  const b = gunzipSync(file);
  if (b.readUInt32LE(0) !== SPZ_MAGIC || b.readUInt32LE(4) !== SPZ_VERSION) throw new Error('Not an SPZ file of version 2');
  const n = b.readUInt32LE(8), fractionBits = b[13], P = 16, A = P + n * 9, C = A + n, S = C + n * 3, Q = S + n * 3;
  const splats = [];
  for (let i = 0; i < n; i++) {
    const v = [0, 1, 2].map((k) => b[Q + i * 3 + k] / 127.5 - 1);
    splats.push({
      ...Object.fromEntries(['x', 'y', 'z'].map((axis, k) => [axis, b.readIntLE(P + i * 9 + k * 3, 3) / (1 << fractionBits)])),
      scale: [0, 1, 2].map((k) => Math.exp(b[S + i * 3 + k] / 16 - 10)),
      rgb: [0, 1, 2].map((k) => 0.5 + (C0 * (b[C + i * 3 + k] - 127.5)) / SPZ_COLOR),
      alpha: b[A + i] / 255,
      rot: [Math.sqrt(Math.max(0, 1 - v[0] * v[0] - v[1] * v[1] - v[2] * v[2])), ...v],
    });
  }
  return { count: n, fractionBits, shDegree: b[12], splats };
}

/** Read a .splat file back: [{x, y, z, scale: [3], rgba: [4], rot: [w, x, y, z]}] (for the self-checks). */
export function readSplat(buf) {
  const out = [];
  for (let b = 0; b + ROW <= buf.length; b += ROW) {
    out.push({
      x: buf.readFloatLE(b), y: buf.readFloatLE(b + 4), z: buf.readFloatLE(b + 8),
      scale: [0, 1, 2].map((k) => buf.readFloatLE(b + 12 + 4 * k)),
      rgba: [...buf.subarray(b + 24, b + 28)], rot: [...buf.subarray(b + 28, b + 32)].map((v) => (v - 128) / 128),
    });
  }
  return out;
}
