// The scan archive: every capture SplatStation receives (a SplatScout ZIP, or a video) is kept in one folder, by
// building, for good. On this PC that's C:\splats (archiveDir in station.config.json), a folder to back up (Google
// Drive for desktop can keep a copy of it by itself). With the scans safe there, a member's scan can be freed from
// the club's cloud storage once it's been reviewed, and a job can be deleted from History: the photos stay.
//
// On the same drive as the jobs, the archive's copy is a hard link to the job's file: it takes no extra room, and
// deleting the job (or the archive's entry) leaves the other in place. On another drive it's a copy. SplatStation
// never deletes anything from the archive.

import { existsSync, mkdirSync, linkSync, copyFileSync, statSync, readdirSync, openSync, readSync, closeSync, renameSync, rmSync } from 'node:fs';
import { join, basename, extname } from 'node:path';

const KINDS = /\.(zip|mp4|mov|m4v|mkv|webm|avi)$/i;

/** A building's folder name in the archive: what the scan was filed under, without characters Windows refuses. */
export const archiveFolder = (building) => (String(building || 'Unsorted').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/[. ]+$/, '').trim().slice(0, 60) || 'Unsorted');

/** Whether two files hold the same bytes (first a size check, then the contents, a megabyte at a time). */
export function sameFile(a, b) {
  let sa, sb;
  try {
    sa = statSync(a);
    sb = statSync(b);
  } catch {
    return false;
  }
  if (sa.size !== sb.size) return false;
  if (sa.ino && sa.ino === sb.ino && sa.dev === sb.dev) return true; // the same file (a hard link)
  const fa = openSync(a, 'r'), fb = openSync(b, 'r');
  try {
    const A = Buffer.alloc(1 << 20), B = Buffer.alloc(1 << 20);
    for (let pos = 0; pos < sa.size; pos += A.length) {
      const n = readSync(fa, A, 0, A.length, pos);
      if (readSync(fb, B, 0, n, pos) !== n || !A.subarray(0, n).equals(B.subarray(0, n))) return false;
    }
    return true;
  } finally {
    closeSync(fa);
    closeSync(fb);
  }
}

/**
 * Keep a capture in the archive: <archive>/<building>/<file name>. Already there (the same bytes): nothing to do.
 * A different file of the same name gets a number. A copy is written under a temporary name first and checked
 * against the original before it takes its name, so a half-written copy never passes for a backup.
 * @returns {{path: string, how: 'linked'|'copied'|'there'}}
 */
export function archiveFile(archiveDir, file, building, name = basename(file)) {
  if (!archiveDir) throw new Error('No archive folder');
  if (!KINDS.test(file)) throw new Error(`Not a capture: ${basename(file)}`);
  const dir = join(archiveDir, archiveFolder(building));
  mkdirSync(dir, { recursive: true });
  const ext = extname(name), stem = basename(name, ext);
  for (let k = 1; ; k++) {
    const dest = join(dir, k === 1 ? name : `${stem}_${k}${ext}`);
    if (existsSync(dest)) {
      if (sameFile(file, dest)) return { path: dest, how: 'there' };
      continue;
    }
    try {
      linkSync(file, dest);
      return { path: dest, how: 'linked' };
    } catch {}
    const tmp = join(dir, `.${basename(dest)}.part`);
    try {
      copyFileSync(file, tmp);
      if (!sameFile(file, tmp)) throw new Error(`The copy of ${basename(file)} in the archive doesn't match the original`);
      renameSync(tmp, dest);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return { path: dest, how: 'copied' };
  }
}

/** Every capture in the archive: [{path, name, building, bytes}] (temporary copies left out). */
export function archiveList(archiveDir) {
  const out = [];
  let buildings = [];
  try {
    buildings = readdirSync(archiveDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  for (const b of buildings) {
    for (const f of readdirSync(join(archiveDir, b.name), { withFileTypes: true })) {
      if (!f.isFile() || f.name.startsWith('.') || !KINDS.test(f.name)) continue;
      const path = join(archiveDir, b.name, f.name);
      out.push({ path, name: f.name, building: b.name, bytes: statSync(path).size });
    }
  }
  return out;
}

/** {dir, count, bytes} of the archive, for the dashboard. */
export function archiveStats(archiveDir) {
  const list = archiveList(archiveDir);
  return { dir: archiveDir, count: list.length, bytes: list.reduce((s, f) => s + f.bytes, 0) };
}

/**
 * Put every job's capture in the archive (the ones received before there was one): jobs whose capture is a ZIP or
 * a video still in their folder. A merge holds its own copies of the captures it was made from, which may be the
 * last ones left once those jobs are deleted: they go in too (as "there" when the original is in already).
 * @param {(job) => string} buildingOf the building a job is filed under
 * @returns {{linked: number, copied: number, there: number, failed: Array<{job, error}>}}
 */
export function archiveJobs(archiveDir, jobs, buildingOf = (j) => j.building) {
  const out = { linked: 0, copied: 0, there: 0, failed: [] };
  for (const j of jobs) {
    const s = j.source;
    // A merge's own copies are named 1_<capture>, 2_<capture>…: archived under the capture's name, so the copy of a
    // capture that's in already is found there rather than kept twice.
    const files = !s ? [] : s.kind === 'merge' ? (s.parts || []).map((p) => [p.file, basename(p.file || '').replace(/^\d+_/, '')]) : [[s.file, basename(s.file || '')]];
    for (const [file, name] of files) {
      if (!file || !existsSync(file) || !KINDS.test(file)) continue;
      try {
        out[archiveFile(archiveDir, file, buildingOf(j), name).how]++;
      } catch (e) {
        out.failed.push({ job: j.id, error: e.message });
      }
    }
  }
  return out;
}
