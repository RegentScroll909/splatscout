// Sharing a finished splat on the club's GitHub Pages site: a link anyone can open in a browser.
//
// SplatStation runs from the SplatScout repository, whose app/ folder GitHub Pages publishes on every push to main.
// Publishing a splat writes a lighter copy of it into app/splats/<name>/ (an SPZ file of the splats that look biggest
// from where its photos were taken, a lighter one for phones, its thumbnail and a little about it), lists it in
// app/splats/index.json, commits just those files and pushes. app/view.html?s=<name> shows it; app/splats.html lists
// them all. Splats shared before December 2026 are .splat files of the biggest splats; the site reads both.
//
// GitHub's limits decide the sizes: a file over 100 MB can't be pushed at all (50 MB draws a warning), and a Pages
// site can be 1 GB at most. So a published copy keeps at most FULL_MAX splats (about 16 bytes each in SPZ, 19 at
// most: about 40 MB, under 50 MB whatever the splat) and the whole folder is kept under SITE_BUDGET. What's pushed
// stays in the repository's history even after it's unpublished, so publish the splats worth sharing.
//
// Publishing never pushes anything else: it refuses when main has other commits not yet on GitHub, or GitHub has
// commits this PC doesn't, or the repository isn't on main.

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, statSync, readdirSync, copyFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { splatLod } from './splatlod.mjs';
import { plyVertexCount } from './trainer.mjs';
import { CAMERAS_FILE } from './placement.mjs';

export const FULL_MAX = 2_600_000; // splats in the published copy (≈ 42 MB)
export const LIGHT_MAX = 800_000; // splats in the copy phones load first (≈ 13 MB)
export const SITE_BUDGET = 800 * 1048576; // what app/splats may hold (GitHub Pages: 1 GB for the whole site)
const SPZ_BYTES = 17; // bytes a splat in an SPZ copy, roughly (16.2 for Outside stairs), for the size said beforehand
const NEAR = 0.5; // m: splats nearer a photo than this count as if they were this far (splatlod.mjs `near`)
const SPLATS = ['app', 'splats'];

/** The public address of a GitHub repository's Pages site, from its remote URL; null when it isn't on github.com. */
export function pagesUrl(remote) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(remote || '').trim());
  if (!m) return null;
  const owner = m[1].toLowerCase(), repo = m[2];
  return repo.toLowerCase() === `${owner}.github.io` ? `https://${owner}.github.io/` : `https://${owner}.github.io/${repo}/`;
}

/** A name for the link: building-room-date, lower-case letters, digits and dashes, not already taken. */
export function shareName(info, taken = new Set()) {
  const part = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const date = String(info.created || new Date().toISOString()).slice(0, 10);
  const base = [part(info.building) || 'splat', part(info.room), date].filter(Boolean).join('-');
  let name = base;
  for (let k = 2; taken.has(name); k++) name = `${base}-${k}`;
  return name;
}

/** The published list (app/splats/index.json) of a repository: {splats: [{name, title, ...}]}. */
export function readIndex(root) {
  try {
    const j = JSON.parse(readFileSync(join(root, ...SPLATS, 'index.json'), 'utf8'));
    return { splats: Array.isArray(j.splats) ? j.splats : [] };
  } catch {
    return { splats: [] };
  }
}

function writeJson(file, data) {
  writeFileSync(file + '.tmp', JSON.stringify(data, null, 1) + '\n');
  renameSync(file + '.tmp', file);
}

const folderBytes = (dir) => {
  let n = 0;
  if (!existsSync(dir)) return 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? folderBytes(join(dir, e.name)) : statSync(join(dir, e.name)).size;
  return n;
};

/** What the published splats take up now, and how much room is left under SITE_BUDGET. */
export function siteUsage(root) {
  const bytes = folderBytes(join(root, ...SPLATS));
  return { bytes, budget: SITE_BUDGET, count: readIndex(root).splats.length };
}

/** The splat count and size of the copies a library splat would get, before making them. */
export function estimate(ply) {
  const n = plyVertexCount(ply) || 0;
  const full = Math.min(n, FULL_MAX), light = n > LIGHT_MAX * 1.25 ? LIGHT_MAX : 0;
  return { splats: n, full, light, bytes: (full + light) * SPZ_BYTES };
}

/**
 * Where a library splat's photos were taken, in the splat's own coordinates: from the COLMAP cameras kept beside it
 * (placement.mjs's scene.cameras.json, levelled by its `rot`, so turned back here), else from `cams` (walkmap.mjs
 * walkInputs: the job's own model, while the job is kept). Empty when neither has any: then the shared copy keeps the
 * biggest splats, as copies did before.
 */
export function photoSpots(folder, cams = null) {
  try {
    const c = JSON.parse(readFileSync(join(folder, CAMERAS_FILE), 'utf8'));
    if (Array.isArray(c.cams) && c.cams.length) {
      const R = Array.isArray(c.rot) && c.rot.length === 9 ? c.rot : [1, 0, 0, 0, 1, 0, 0, 0, 1];
      // levelled = R · splat, so splat = Rᵀ · levelled
      return c.cams.map(([x, y, z]) => [R[0] * x + R[3] * y + R[6] * z, R[1] * x + R[4] * y + R[7] * z, R[2] * x + R[5] * y + R[8] * z]);
    }
  } catch {}
  // walkInputs stands in the start view for the photos when it has none: that's one spot, not where they were.
  return (cams || []).filter((c) => c && c.name !== 'start' && Array.isArray(c.C)).map((c) => c.C.slice(0, 3));
}

/**
 * Write the shareable copy of a library splat into the repository: app/splats/<name>/ with scene.spz (at most
 * FULL_MAX splats), scene.light.spz (LIGHT_MAX, only when that's much smaller), thumb.jpg, walk.json and splat.json,
 * and its entry in app/splats/index.json. Nothing is committed here.
 * @param {object} o
 * @param {string} o.root the repository
 * @param {string} o.folder the splat's library folder (scene.ply, info.json, thumb.jpg, scene.cameras.json)
 * @param {string} [o.title] what the link's page is called
 * @param {string} [o.credit] who to credit (shown under the title)
 * @param {object|null} [o.walk] its walk map (walkmap.mjs's walkMapFor), published as walk.json for walk mode on the
 *   site; without one the splat can't be walked there. Its scale (metres a unit) also says how near 0.5 m is.
 * @param {object[]|null} [o.cams] its photos (walkmap.mjs walkInputs's cams), when the folder has no cameras kept
 * @returns {Promise<{name: string, files: string[], bytes: number, entry: object}>} files relative to the repository
 */
export async function writeShare({ root, folder, title, credit = '', walk = null, cams = null }) {
  const info = JSON.parse(readFileSync(join(folder, 'info.json'), 'utf8'));
  const index = readIndex(root);
  const name = info.published && info.published.name && index.splats.some((s) => s.name === info.published.name)
    ? info.published.name // published before: the same link, new files
    : shareName(info, new Set(index.splats.map((s) => s.name)));
  const dir = join(root, ...SPLATS, name);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const ply = join(folder, 'scene.ply');
  const est = estimate(ply);
  // The splats that look biggest from where its photos were taken (walk.scale: metres a unit, 1 for AR captures).
  const eyes = photoSpots(folder, cams), near = NEAR / (walk && walk.scale > 0 ? walk.scale : 1);
  const full = await splatLod({ ply, out: join(dir, 'scene.spz'), max: FULL_MAX, eyes, near });
  let light = null;
  if (est.light) light = await splatLod({ ply, out: join(dir, 'scene.light.spz'), max: LIGHT_MAX, eyes, near });
  if (existsSync(join(folder, 'thumb.jpg'))) copyFileSync(join(folder, 'thumb.jpg'), join(dir, 'thumb.jpg'));
  // Where the floor is and what's in the way, a few kB (the cache key is this PC's business, so it stays here).
  if (walk && walk.cells) {
    const { key, ...map } = walk;
    writeFileSync(join(dir, 'walk.json'), JSON.stringify(map));
  }
  const size = (f) => statSync(join(dir, f)).size;
  const meta = {
    name, title: String(title || `${info.building || 'Splat'} · ${info.room || ''}`).trim().slice(0, 120),
    credit: String(credit || '').trim().slice(0, 120), building: info.building || '', room: info.room || '',
    level: info.level || '', captured: info.created || null, published: new Date().toISOString(),
    photos: info.photos || null, splats: full.kept, original: full.count,
    files: { full: { file: 'scene.spz', splats: full.kept, bytes: size('scene.spz') }, ...(light ? { light: { file: 'scene.light.spz', splats: light.kept, bytes: size('scene.light.spz') } } : {}) },
    thumb: existsSync(join(dir, 'thumb.jpg')) ? 'thumb.jpg' : null,
    walk: existsSync(join(dir, 'walk.json')) ? 'walk.json' : null, // walk mode (app/js/walk.js reads it)
    view: info.view || null, // start camera: position, lookAt, up (the splat's own coordinates)
  };
  writeJson(join(dir, 'splat.json'), meta);
  const entry = { name, title: meta.title, credit: meta.credit, building: meta.building, room: meta.room, published: meta.published, splats: meta.splats, bytes: folderBytes(dir), thumb: meta.thumb };
  const list = index.splats.filter((s) => s.name !== name);
  list.unshift(entry);
  writeJson(join(root, ...SPLATS, 'index.json'), { splats: list });
  const files = [relative(root, dir).replace(/\\/g, '/'), [...SPLATS, 'index.json'].join('/')];
  return { name, files, bytes: entry.bytes, entry };
}

/** Take a published splat out of app/splats (and its index entry). Returns the paths to commit. */
export function removeShare(root, name) {
  if (!/^[a-z0-9-]+$/.test(name || '')) throw new Error('Not a published splat');
  rmSync(join(root, ...SPLATS, name), { recursive: true, force: true });
  const index = readIndex(root);
  writeJson(join(root, ...SPLATS, 'index.json'), { splats: index.splats.filter((s) => s.name !== name) });
  return [[...SPLATS, name].join('/'), [...SPLATS, 'index.json'].join('/')];
}

// ------------------------------------------------------------------------------------ git
let GIT = 'git';
/**
 * Run this git (its full path, from config.mjs's detectTools) rather than whichever git is on PATH: started from the
 * desktop, SplatStation gets a PATH that may not have git though it's installed. None given: PATH's.
 */
export function useGit(file) {
  GIT = file || 'git';
}

const git = (root, args, { timeout = 120000 } = {}) => new Promise((resolve, reject) => {
  execFile(GIT, args, { cwd: root, windowsHide: true, timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
    if (err) {
      const why = (stderr || stdout || err.message).toString().trim().split('\n').filter(Boolean).slice(-2).join(' ');
      reject(Object.assign(new Error(why || err.message), { code: err.code === 'ENOENT' ? 'no-git' : err.code }));
    } else resolve(stdout.toString().trim());
  });
});

/**
 * Where the repository stands for publishing, without asking GitHub: its branch, its Pages address, and commits on
 * main that aren't on GitHub yet (as of the last fetch).
 * @returns {Promise<{ok: boolean, branch: string|null, url: string|null, ahead: number, problem: string|null}>}
 */
export async function repoState(root) {
  // (A missing folder would otherwise come back from git as "not found", like git itself.)
  if (!existsSync(root)) return { ok: false, branch: null, url: null, ahead: 0, problem: `SplatStation's copy of the repository isn't there (${root}).` };
  try {
    const branch = await git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    // The remote as configured (`remote get-url` would show it rewritten by any insteadOf setting).
    const url = pagesUrl(await git(root, ['config', '--get', 'remote.origin.url']).catch(() => ''));
    const ahead = +(await git(root, ['rev-list', '--count', 'origin/main..HEAD']).catch(() => '0')) || 0;
    const problem = !url ? 'This folder\'s git remote isn\'t a GitHub repository, so there\'s no Pages site to publish to.'
      : branch !== 'main' ? `The repository is on branch ${branch}, and only main is published. Switch back to main first.`
        : ahead ? `main has ${ahead} commit${ahead === 1 ? '' : 's'} not on GitHub yet, which publishing would push (and deploy) too. Push or undo ${ahead === 1 ? 'it' : 'them'} first.`
          : null;
    return { ok: !problem, branch, url, ahead, problem };
  } catch (e) {
    return { ok: false, branch: null, url: null, ahead: 0, problem: e.code === 'no-git' ? 'git wasn\'t found on this PC. Install Git for Windows (git-scm.com), or put the path of git.exe in station.config.json under tools.git, then restart SplatStation.' :`This folder isn't a git repository SplatStation can use (${e.message}).` };
  }
}

/**
 * Put `paths` back as they are in the last commit (a publish that stopped before its commit): tracked files come
 * back, files that were new go.
 */
export async function restorePaths(root, paths) {
  for (const p of paths) {
    const tracked = await git(root, ['ls-files', '--', p]).catch(() => '');
    if (tracked) {
      await git(root, ['restore', '--source=HEAD', '--staged', '--worktree', '--', p]).catch(() => {});
      await git(root, ['clean', '-fdq', '--', p]).catch(() => {});
    } else {
      await git(root, ['rm', '-rq', '--cached', '--ignore-unmatch', '--', p]).catch(() => {});
      rmSync(join(root, p), { recursive: true, force: true });
    }
  }
}

/**
 * Commit exactly `paths` (nothing else that's changed or staged in the folder) and push main, after checking with
 * GitHub that nothing else would go with it. If the push can't happen, the commit stays and the error says why.
 * @returns {Promise<{commit: string|null, pushed: boolean, error: string|null}>}
 */
export async function commitAndPush(root, paths, message, { push = true } = {}) {
  const st = await repoState(root);
  if (!st.ok) throw new Error(st.problem);
  // What's on GitHub now: publishing must not push other work, nor fail because GitHub moved on.
  await git(root, ['fetch', '--quiet', 'origin', 'main']);
  const behind = +(await git(root, ['rev-list', '--count', 'HEAD..origin/main'])) || 0;
  const ahead = +(await git(root, ['rev-list', '--count', 'origin/main..HEAD'])) || 0;
  if (behind) throw new Error(`GitHub has ${behind} commit${behind === 1 ? '' : 's'} this PC doesn't. Pull them first (git pull), then publish.`);
  if (ahead) throw new Error(`main has ${ahead} commit${ahead === 1 ? '' : 's'} not on GitHub yet, which publishing would push too. Push or undo ${ahead === 1 ? 'it' : 'them'} first.`);
  await git(root, ['add', '-A', '--', ...paths]);
  const staged = await git(root, ['diff', '--cached', '--name-only', '--', ...paths]);
  if (!staged) return { commit: null, pushed: false, error: null }; // nothing changed
  await git(root, ['commit', '--quiet', '-m', message, '--', ...paths]);
  const commit = await git(root, ['rev-parse', '--short', 'HEAD']);
  if (!push) return { commit, pushed: false, error: null };
  try {
    await git(root, ['push', '--quiet', 'origin', 'HEAD:main'], { timeout: 600000 });
    return { commit, pushed: true, error: null };
  } catch (e) {
    return { commit, pushed: false, error: e.message };
  }
}
