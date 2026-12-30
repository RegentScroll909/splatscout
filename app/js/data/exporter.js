// Builds the export ZIP for a capture:
//   images/0001.jpg ...           sharp keyframes in capture order (feed these to your splat pipeline)
//   splatscout.json               capture metadata, per-photo quality metrics and poses
//   poses/transforms.json         AR camera poses (Nerfstudio / Instant-NGP format)
//   poses/colmap/sparse/0/*.txt   the same poses as a COLMAP text model (PINHOLE)
//   poses/parts/<k>/colmap/sparse/0/*.txt  a scan in parts (tracking was lost): each other part's poses,
//                                 in its own AR coordinates (SplatStation joins the parts)
//   poses/points.ply              coloured AR depth points (splat initialisation), mid-air noise removed
//   coverage.png                  coverage map snapshot
//   README.txt

import { ZipWriter } from '../core/zip.js';
import { transformsJson, colmapText, mergePoints, plyBlob } from '../core/formats.js';
import { analyzeCapture } from '../core/score.js';
import { drawTopDown, drawPanorama } from '../capture/minimap.js';
import { spaceOf, boundsFor, partsOf } from '../core/spaces.js';
import { Bounds } from '../core/bounds.js';

export const APP_VERSION = '2.9.0';

export function slugify(s) {
  return (s || '').trim().replace(/[^\w\-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'capture';
}

export function exportName(capture) {
  const d = new Date(capture.createdAt);
  const date = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return `${slugify(capture.building)}_${slugify(capture.room)}_${date}`;
}

/**
 * Build the export ZIP.
 * @param capture capture record
 * @param frames full frame records (with jpeg blobs) in order: the photos chosen for export
 * @param o.includePoses write the AR poses
 * @param o.selection what was left out, recorded in the manifest ({total, left: {reason: count}})
 * @param onProgress (fraction, label)
 */
export async function buildExport(capture, frames, o = {}, onProgress = () => {}) {
  const { base, files } = await exportFiles(capture, frames, o, (p, l) => onProgress(p * 0.3, l));
  const zip = new ZipWriter();
  for (let i = 0; i < files.length; i++) {
    await zip.add(`${base}/${files[i].name}`, files[i].data, files[i].crc);
    if (i % 10 === 0) onProgress(0.3 + (i / files.length) * 0.7, `Adding files ${i + 1}/${files.length}`);
  }
  onProgress(1, 'Done');
  return { blob: zip.finish(), filename: `${base}.zip` };
}

/**
 * What goes into an export, as files (the ZIP's contents, also what a club upload sends).
 * Same arguments as buildExport.
 * @returns {Promise<{base: string, files: {name: string, data: Blob|Uint8Array|string, crc?: number, type: string}[]}>}
 */
export async function exportFiles(capture, frames, { includePoses = true, selection = null } = {}, onProgress = () => {}) {
  const base = exportName(capture);
  const names = frames.map((_, i) => `${String(i + 1).padStart(4, '0')}.jpg`);
  const files = frames.map((f, i) => ({ name: `images/${names[i]}`, data: f.jpeg, crc: f.crc, type: 'image/jpeg' }));
  const add = (name, data, type) => files.push({ name, data, type });

  onProgress(0.1, 'Writing metadata');
  const analysis = analyzeCapture(frames, capture);
  // A scan in parts (tracking was lost and it carried on as a new part, see spaces.js): each part keeps
  // its own AR coordinates, and the main part (the most photos) sets SplatStation's. What the phone
  // lined up for its coverage map (capture.links) isn't used for the poses.
  const sixdof = capture.tracking === '6dof';
  const posed = (f) => f.tracked && f.pose && f.intr;
  const parts = sixdof ? partsOf(frames, capture) : [];
  const main = parts.find((p) => p.main) || null;
  const partNo = new Map(parts.map((p) => [p.space, p.part]));
  const posedIn = (p) => p.frames.filter(posed).length;
  const withPoses = (p) => includePoses && !!main && posedIn(main) >= 3 && posedIn(p) >= 3;
  const ownBounds = (space) => {
    const b = Bounds.from(boundsFor(capture, space));
    return b ? b.toJSON() : null;
  };
  const mainBounds = main ? ownBounds(main.space) : null;
  const manifest = {
    app: 'SplatScout',
    version: APP_VERSION,
    exportedAt: new Date().toISOString(),
    capture: {
      id: capture.id,
      building: capture.building,
      buildingCode: capture.buildingCode || null, // from the ASU building list (app/data/asu-buildings.json)
      room: capture.room,
      floor: capture.floor,
      geo: capture.geo || null, // GPS where the capture was set up: {lat, lon, acc (m), t}
      notes: capture.notes,
      author: capture.author,
      template: capture.template,
      engine: capture.engine,
      tracking: capture.tracking,
      createdAt: new Date(capture.createdAt).toISOString(),
      segments: capture.segments,
      device: capture.device,
      alignLog: capture.alignLog || [],
      stats: capture.stats,
    },
    // Scan area in the AR session's coordinates (same frame as the poses below): a floor-plan
    // polygon [[x, z], ...] at floorY, plus skipped spots [x, y, z, radius]. Useful to crop splats.
    // In a scan in parts, the main part's own outline (an outline marked in another part is in that
    // part's entry below, in its coordinates).
    bounds: sixdof ? (mainBounds ? { ...mainBounds, poseFrame: 'poses/transforms.json' } : null)
      : analysis.bounds ? { ...analysis.bounds.toJSON(), poseFrame: 'poses/transforms.json' } : null,
    // The scan's parts: one per set of AR coordinates. Tracking was lost before each new part, and its
    // first photos overlap what was covered before; SplatStation joins the parts from the photos.
    parts: parts.length ? parts.map((p) => {
      const link = (capture.links || []).find((l) => l.from === p.space && partNo.has(l.to));
      return {
        part: p.part, space: p.space, segments: p.segments, main: p.main,
        photos: frames.filter((f) => spaceOf(f, capture) === p.space).length, posed: posedIn(p),
        poses: withPoses(p) ? (p.main ? 'poses/colmap/sparse/0' : `poses/parts/${p.part}/colmap/sparse/0`) : null,
        bounds: ownBounds(p.space),
        // Lined up on the phone (approximately, for its coverage map only): this part's coordinates → that part's.
        ...(link ? { phoneLink: { to: partNo.get(link.to), xf: link.xf } } : {}),
      };
    }) : undefined,
    // Close-ups (core/closeup.js): signs and labels photographed from about 60 cm so they're readable. point is
    // the thing, in its part's AR coordinates (like the poses); facing, the way it was seen from. SplatStation
    // pairs these photos with the others that see the same spot (colmap.mjs posePairs).
    closeups: closeupsOf(capture, frames, names, partNo),
    selection: selection || { total: frames.length, left: {} },
    score: { score: analysis.score, grade: analysis.grade, verdict: analysis.verdict, parts: analysis.parts.map(({ id, label, value, detail }) => ({ id, label, value: +value.toFixed(3), detail })), fixes: analysis.fixes },
    conventions: {
      pose: 'camera-to-world 4x4, column-major, OpenGL camera (x right, y up, looks down -z), world y-up, metres',
      intrinsics: 'pixels, top-left origin',
    },
    frames: frames.map((f, i) => ({
      file: `images/${names[i]}`,
      seq: f.seq,
      segment: f.segment,
      space: spaceOf(f, capture),
      part: partNo.get(spaceOf(f, capture)) ?? null,
      pass: f.pass,
      closeup: f.closeup || undefined,
      t: f.t,
      tracked: f.tracked,
      pose: f.pose,
      intrinsics: f.intr,
      metrics: f.m,
      flags: f.flags,
      trigger: f.trigger,
      baselineM: f.baseline,
    })),
  };
  add('splatscout.json', JSON.stringify(manifest, null, 1), 'application/json');

  // Poses, part by part: the main part's in poses/ (what other tools read), each other part's in
  // poses/parts/<k>/, in its own AR coordinates. AR sessions lined up with each other share a part.
  let posedNote = 'No AR poses (camera mode or tracking unavailable).';
  if (main && withPoses(main)) {
    onProgress(0.4, 'Writing poses');
    const named = new Map(frames.map((f, i) => [f, { ...f, name: names[i] }]));
    const inPart = (p) => p.frames.filter(posed).map((f) => named.get(f)).filter(Boolean);
    const mf = inPart(main);
    // Keep only points on confirmed surfaces (seen by several depth frames, never seen through)
    // and inside the scan area: no floaters to seed the splat with.
    const vm = analysis.voxels, b = Bounds.from(mainBounds);
    const pts = mergePoints(mf, 0.03, (x, y, z) => vm.isSolidAt(x, y, z) && (!b || b.contains(x, y, z)));
    const hasPts = pts.xyz.length > 0;
    // Paths in transforms.json are relative to poses/ while the manifest is at the archive root.
    add('poses/transforms.json', transformsJson(mf.map((f) => ({ name: `../images/${f.name}`, pose: f.pose, intr: f.intr, segment: f.segment })), hasPts ? 'points.ply' : null), 'application/json');
    const n = parts.length;
    const header = (p) => (n > 1 ? `# SplatScout part ${p.part} of ${n} (segment${p.segments.length > 1 ? 's' : ''} ${p.segments.join(', ')})${p.main ? ': the main part, which sets the coordinates' : ': in its own AR coordinates (tracking was lost before it); poses/colmap/sparse/0 is the main part'}\n` : '');
    const col = colmapText(mf.map((f) => ({ name: f.name, pose: f.pose, intr: f.intr })), hasPts ? pts : null);
    col.images = header(main) + col.images;
    for (const k of ['cameras', 'images', 'points3D', 'rigs', 'frames']) add(`poses/colmap/sparse/0/${k}.txt`, col[k], 'text/plain');
    if (hasPts) add('poses/points.ply', new Uint8Array(await plyBlob(pts).arrayBuffer()), 'application/octet-stream');
    let written = mf.length;
    for (const p of parts) {
      if (p.main || !withPoses(p)) continue;
      const pf = inPart(p);
      const pc = colmapText(pf.map((f) => ({ name: f.name, pose: f.pose, intr: f.intr })), null);
      pc.images = header(p) + pc.images;
      for (const k of ['cameras', 'images', 'points3D', 'rigs', 'frames']) add(`poses/parts/${p.part}/colmap/sparse/0/${k}.txt`, pc[k], 'text/plain');
      written += pf.length;
    }
    const sessions = main.segments.length;
    posedNote = n > 1
      ? `AR poses for ${written} of ${frames.length} photos, in ${n} parts (tracking was lost and the scan carried on as a new part): part ${main.part}, the main one, is in transforms.json and colmap/sparse/0; the others are in parts/<k>/colmap/sparse/0, each in its own AR coordinates. Join them from the photos where they overlap, as SplatStation does.`
      : `AR poses for ${mf.length} of ${frames.length} photos` + (sessions > 1 ? ` (${sessions} AR sessions lined up into one map).` : '.');
  }

  onProgress(0.8, 'Rendering coverage map');
  const png = await coveragePng(analysis, frames, capture);
  if (png) add('coverage.png', new Uint8Array(await png.arrayBuffer()), 'image/png');
  add('README.txt', readme(capture, frames.length, analysis, posedNote), 'text/plain');
  onProgress(1, 'Metadata ready');
  return { base, files };
}

/**
 * The capture's close-ups for the manifest, with their photos as file names (only the photos being exported:
 * one left out as blurry drops from its close-up, and a close-up left with none is left out). Undefined without any.
 */
export function closeupsOf(capture, frames, names, partNo = new Map()) {
  const nameOf = new Map(frames.map((f, i) => [f.id, `images/${names[i]}`]));
  const out = (capture.closeups || []).map((c) => ({
    id: c.id,
    part: c.space != null ? partNo.get(c.space) ?? null : null,
    space: c.space ?? null,
    point: c.point,
    facing: c.facing,
    views: c.views,
    photos: (c.photos || []).map((id) => nameOf.get(id)).filter(Boolean),
  })).filter((c) => c.photos.length);
  return out.length ? out : undefined;
}

async function coveragePng(analysis, frames, capture) {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 1024;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#101418';
    ctx.fillRect(0, 0, 1024, 1024);
    if (capture.tracking === '6dof' && analysis.vstats.solid > 50) {
      drawTopDown(c, { voxels: analysis.voxels, frames: analysis.shown || frames, pose: null, target: null, space: analysis.mainSpace, capture, bounds: analysis.bounds });
    } else {
      c.height = 512;
      ctx.fillStyle = '#101418';
      ctx.fillRect(0, 0, 1024, 512);
      drawPanorama(c, { sphere: analysis.sphere, pose: null });
    }
    return await new Promise((r) => c.toBlob(r, 'image/png'));
  } catch {
    return null;
  }
}

function readme(capture, n, a, posedNote) {
  return `SplatScout capture
==================
Building : ${capture.building}
Room     : ${capture.room}${capture.floor ? `  (floor ${capture.floor})` : ''}
Captured : ${new Date(capture.createdAt).toLocaleString()}
By       : ${capture.author || '-'}
Plan     : ${capture.template}   Mode: ${capture.engine}
Photos   : ${n}
Grade    : ${a.grade} (${a.score}/100), ${a.verdict}

images/
  Sharp keyframes in capture order. Use this folder as the image input of your
  Gaussian splat pipeline (COLMAP, Postshot, Nerfstudio, Brush, gsplat, LichtFeld ...).
  All photos come from one camera with fixed settings, so treat them as a single camera
  ("single_camera" in COLMAP).
  If your pipeline only accepts video:
    ffmpeg -framerate 4 -i images/%04d.jpg -c:v libx264 -crf 14 -pix_fmt yuv420p capture.mp4

poses/   (${posedNote})
  transforms.json        Nerfstudio/Instant-NGP format (OpenGL camera-to-world, metres)
  colmap/sparse/0/       COLMAP text model with the AR poses (PINHOLE cameras) + depth points
  points.ply             coloured AR depth points, for splat initialisation (only points on
                         confirmed surfaces inside the scan area)
  parts/<k>/colmap/sparse/0/
                         only in a scan in parts (tracking was lost and it carried on): each other
                         part's poses, in that part's own AR coordinates. splatscout.json lists the
                         parts and each photo's part; the parts overlap where each one starts.
  The AR poses are approximate (phone tracking drifts by centimetres). Use them as a starting
  point, e.g. COLMAP point_triangulator + bundle_adjuster, or simply ignore them and run
  normal structure-from-motion on images/.

splatscout.json
  "bounds" holds the scan area (floor polygon in the pose coordinates) if one was marked:
  crop the trained splat to it to drop anything seen through windows or past the area.
  Per-photo metrics (relative sharpness, brightness, clipped highlights, texture, speeds),
  quality flags and poses.

Fixes suggested at export:
${a.fixes.map((f) => '  - ' + f.text).join('\n')}
`;
}

/** Hand the file to the user: share sheet when available (iOS), otherwise a download. */
export async function deliver(blob, filename) {
  const file = new File([blob], filename, { type: 'application/zip' });
  if (navigator.canShare && /iPhone|iPad|iPod/.test(navigator.userAgent)) {
    try {
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      }
    } catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return 'downloaded';
}
