// SplatStation: turns SplatScout captures (or phone videos) into Gaussian splats on this PC.
//
//   node station/station.mjs            (or double-click start-station.cmd)
//
// Then open http://localhost:8787. Drop captures in the inbox folder, upload them from the
// dashboard (also from a phone on the same Wi-Fi), or plug the phone in over USB and pick them.
// New captures wait until you press Process (unless automatic processing is switched on).

import { createServer } from 'node:http';
import { createReadStream, createWriteStream, existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, renameSync, rmSync, linkSync, copyFileSync, appendFile } from 'node:fs';
import { join, extname, normalize, basename, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { loadConfig, saveConfig, PRESETS } from './lib/config.mjs';
import { processJob, STAGES, sourceKind, guessNames } from './lib/pipeline.mjs';
import { killTree, capture } from './lib/run.mjs';
import { PhoneImporter } from './lib/adb.mjs';
import { readZipText } from './lib/zipread.mjs';
import { walkInputs, walkMapFor } from './lib/walkmap.mjs';
import { cropPly, topDown, CROP_MARGIN } from './lib/crop.mjs';
import { clearSpecks } from './lib/specks.mjs';
import { isModel } from './lib/colmapmodel.mjs';
import * as crowd from './lib/crowd.mjs';
import { handleClub, isLocal, buildings as asuBuildings } from './lib/clubapi.mjs';
import { campusData, saveFloors, saveSize, setSince, publishSummary, savePublished, loadPublished } from './lib/campus.mjs';
import { buildingView, savePlacement, viewPoints, libraryFolderOf, keepCameras, splatPreview } from './lib/placement.mjs';
import { keepAwake, heldAwake } from './lib/awake.mjs';
import { writeFileAtomic, readList } from './lib/files.mjs';
import { writeShare, removeShare, commitAndPush, restorePaths, repoState, siteUsage, estimate, readIndex, SITE_BUDGET, useGit } from './lib/publish.mjs';
import { archiveFile, archiveJobs, archiveStats } from './lib/archive.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// SplatStation runs from the SplatScout repository, whose app/ folder is the GitHub Pages site splats are shared on.
const REPO = process.env.SPLATSTATION_REPO || join(HERE, '..');
let PKG_VERSION = '0';
try {
  PKG_VERSION = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8')).version;
} catch {}
const WEB = join(HERE, 'web');
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const cfg = loadConfig(args.dir ? { workDir: args.dir } : {});
if (args.port) cfg.port = +args.port;
useGit(cfg.tools.git); // sharing runs the git found where it's installed, whatever this process's PATH says

// ------------------------------------------------------------------------------------ jobs
const JOBS_FILE = join(cfg.workDir, 'jobs.json');
const startNotes = []; // said once the dashboard is up
let jobs = readList(JOBS_FILE, (e, kept) => startNotes.push(`The job list (jobs.json) couldn't be read (${e.message}), so it starts empty${kept ? `; the unreadable file is kept as ${basename(kept)}` : ''}. Finished splats are still in the library, and the old jobs' working files are still in ${cfg.dirs.jobs}.`));
// A job that was running when SplatStation last stopped (it was closed, or the PC stopped) didn't finish.
for (const j of jobs) {
  if (j.status !== 'running') continue;
  j.status = 'interrupted';
  const solved = j.dir && existsSync(join(j.dir, 'colmap', 'solve.json'));
  startNotes.push(`${j.building || 'Unknown'} / ${j.room || j.id} was being processed when SplatStation last stopped. Retry it from History${solved ? ': its camera solve is kept, so it starts again at training' : ''}.`);
}
const clients = new Set();
const log = [];
let current = null; // {job, token}
let queuePaused = false; // finish the running job, then start nothing new

function saveJobs() {
  writeFileAtomic(JOBS_FILE, JSON.stringify(jobs, null, 1));
}

function publicJob(j) {
  const { dir, token, ...rest } = j;
  return rest;
}

function broadcast(type, data) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

let saveTimer = null;
function changed(job) {
  broadcast('job', publicJob(job));
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveJobs, 500);
}

function say(text, job) {
  const entry = { t: Date.now(), text, job: job ? job.id : null };
  log.push(entry);
  if (log.length > 300) log.shift();
  if (job) {
    job.messages = job.messages || [];
    job.messages.push({ t: entry.t, text });
    if (job.messages.length > 80) job.messages.shift();
    changed(job);
  }
  broadcast('log', entry);
  console.log(`[${new Date().toLocaleTimeString()}] ${job ? `(${job.room || job.id}) ` : ''}${text}`);
}

/**
 * Register a capture. It waits for "Process" unless asked to start (opts.process) or automatic
 * processing is on.
 */
function newJob(file, opts = {}) {
  const kind = sourceKind(file);
  if (!kind) return null;
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const dir = join(cfg.dirs.jobs, id);
  mkdirSync(join(dir, 'source'), { recursive: true });
  const dest = join(dir, 'source', basename(file));
  renameSync(file, dest);
  const names = guessNames(file);
  const start = opts.process != null ? opts.process : !!cfg.autoProcess;
  const job = {
    id, dir, created: Date.now(), status: start ? 'queued' : 'waiting', order: Date.now(), preset: opts.preset || cfg.preset,
    source: { kind, file: dest, name: basename(file), size: statSync(dest).size },
    building: names.building, room: names.room,
    stages: Object.fromEntries(STAGES.map((s) => [s.id, { p: 0, note: '' }])), messages: [],
  };
  jobs.unshift(job);
  changed(job);
  say(start ? `Queued ${basename(file)} (${PRESETS[job.preset].label}).` : `Received ${basename(file)}. It waits until you press Process.`, job);
  // Into the scan archive once its building is known (from its manifest): kept there whatever happens to the job.
  inspectSource(job).finally(() => keepInArchive(job));
  pump();
  return job;
}

/**
 * What a splat's walk map is built from (walkmap.mjs): its job's photos and scan area while the job is there, else
 * its start view. `up`: the viewer's up when it's been flipped (none: the start view's).
 */
function walkInputsOf({ job = null, info = null, up = null }) {
  const mode = (info && info.colmap && info.colmap.mode) || (job && job.colmap && job.colmap.mode) || null;
  const pano = !!((info && info.pano) || (job && job.pano));
  return walkInputs({ jobDir: job && job.dir, mode, view: info && info.view, up, pano, areas: info && info.crop && info.crop.areas });
}

/** Keep a job's capture in the scan archive (archive.mjs), saying where; a failure is said too, and nothing stops. */
function keepInArchive(job) {
  if (!job.source || job.source.kind === 'merge' || !existsSync(job.source.file)) return;
  try {
    const r = archiveFile(cfg.dirs.archive, job.source.file, job.building);
    job.archived = r.path;
    changed(job);
    if (r.how !== 'there') say(`Kept in the scan archive: ${r.path}`, job);
  } catch (e) {
    say(`Couldn't keep ${job.source.name} in the scan archive (${cfg.dirs.archive}): ${e.message}`, job);
  }
}

/** What's in a SplatScout ZIP (photos, grade, scan area), shown before processing. */
async function inspectSource(job) {
  if (job.source.kind !== 'zip') return;
  try {
    const txt = await readZipText(job.source.file, 'splatscout.json');
    if (!txt) return;
    const m = JSON.parse(txt);
    const c = m.capture || {};
    const frames = m.frames || [];
    job.building = c.building || job.building;
    job.room = c.room || job.room;
    const left = m.selection && m.selection.left ? Object.values(m.selection.left).reduce((a, b) => a + b, 0) : 0;
    job.summary = {
      photos: frames.length,
      posed: frames.filter((f) => f.tracked && f.pose).length,
      sessions: new Set(frames.map((f) => f.segment)).size,
      maps: new Set(frames.filter((f) => f.tracked).map((f) => (f.space != null ? f.space : f.segment))).size,
      grade: m.score ? m.score.grade : null,
      score: m.score ? m.score.score : null,
      area: !!(m.bounds && m.bounds.poly),
      engine: c.engine || null,
      author: c.author || null,
      capturedAt: c.createdAt || null,
      app: m.version || null,
      left,
    };
    changed(job);
  } catch {}
}

async function pump() {
  if (current) return;
  const job = queuePaused ? null : jobs.filter((j) => j.status === 'queued').sort((a, b) => (a.order ?? a.created) - (b.order ?? b.created))[0];
  // Nothing to run: the PC may sleep again. With work to do it's kept awake (awake.mjs), or Windows would put
  // it to sleep on its idle timer part way through a job.
  if (!job) return void keepAwake(false);
  if (!heldAwake()) {
    keepAwake(true).then((ok) => {
      if (ok) say('Keeping this PC awake until the queue is done (the screen may still turn off).');
      else if (process.platform === 'win32') say('Couldn’t ask Windows to keep this PC awake: if it goes to sleep, the job waits until it wakes.');
    });
  }
  const token = { cancelled: false, child: null };
  current = { job, token };
  job.status = 'running';
  job.started = Date.now();
  job.error = null;
  job.gpu = null; // the GPU at its busiest during this run (pollGpu)
  job.preview = null; // an earlier run's snapshot isn't this run's preview
  for (const s of STAGES) job.stages[s.id] = { p: 0, note: '' };
  changed(job);
  const ctx = {
    cfg, token,
    update: (patch) => {
      Object.assign(job, patch);
      changed(job);
    },
    stage: (id, p, note) => {
      job.stage = id;
      job.stages[id] = { p: Math.max(0, Math.min(1, p)), note: note != null ? note : (job.stages[id] && job.stages[id].note) || '' };
      // Earlier stages count as done once a later one starts.
      for (const s of STAGES) {
        if (s.id === id) break;
        if (job.stages[s.id].p < 1) job.stages[s.id].p = 1;
      }
      changed(job);
    },
    say: (text) => say(text, job),
  };
  try {
    const result = await processJob(job, ctx);
    job.status = 'done';
    job.result = result;
    job.finished = Date.now();
    say(`Done in ${fmtDur(result.totalSec)}: ${result.info.training.splats ? result.info.training.splats.toLocaleString() + ' splats, ' : ''}${result.info.sizeMB} MB → ${result.folder}`, job);
    if (job.gpu && job.gpu.memTotal) say(`The GPU at its busiest in this job: ${(job.gpu.mem / 1024).toFixed(1)} of ${(job.gpu.memTotal / 1024).toFixed(1)} GB of its memory in use, ${Math.round(job.gpu.temp)} °C.`, job);
    // Where its photos were taken, kept beside the splat for the building view (outlives the job folder).
    keepCameras({ library: library(), libraryDir: cfg.dirs.library, jobId: job.id, jobDir: job.dir }).catch(() => {});
  } catch (e) {
    job.finished = Date.now();
    if (e.cancelled) {
      job.status = 'cancelled';
      say('Cancelled.', job);
    } else {
      job.status = 'failed';
      job.error = String(e.message || e);
      say('Failed: ' + job.error.split('\n')[0], job);
      console.error(e);
    }
  } finally {
    changed(job);
    saveJobs();
    current = null;
    setTimeout(pump, 200);
  }
}

function fmtDur(s) {
  const m = Math.floor(s / 60);
  return m ? `${m} min ${s % 60} s` : `${s} s`;
}

// ------------------------------------------------------------------------------------ inbox watcher
const sizes = new Map();
function scanInbox() {
  let names = [];
  try {
    names = readdirSync(cfg.dirs.inbox);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith('.') || !sourceKind(name)) continue;
    const file = join(cfg.dirs.inbox, name);
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    // Wait until the file stops growing (still being copied).
    if (sizes.get(file) !== st.size) {
      sizes.set(file, st.size);
      continue;
    }
    sizes.delete(file);
    try {
      newJob(file);
    } catch (e) {
      say(`Could not queue ${name}: ${e.message}`);
    }
  }
}
setInterval(scanInbox, 2500);

const phone = new PhoneImporter(cfg, () => scanInbox(), (t) => say(t), () => broadcast('phone', phone.status));
phone.start();

// ------------------------------------------------------------------------------------ GPU monitor
let gpu = { name: null };
let gpuNoted = 0;
async function pollGpu() {
  const smi = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\nvidia-smi.exe`;
  if (!existsSync(smi)) return;
  try {
    const { stdout } = await capture(smi, ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw', '--format=csv,noheader,nounits']);
    const [name, util, used, total, temp, power] = stdout.trim().split(/\r?\n/)[0].split(',').map((s) => s.trim());
    gpu = { name, util: +util, memUsed: +used, memTotal: +total, temp: +temp, power: Number.isFinite(+power) ? +power : null };
    broadcast('gpu', gpu);
    noteGpu();
  } catch {}
}

/**
 * While a job runs: the GPU's state goes into the job's log every 15 s, and its busiest moment is kept with the
 * job. A PC that stops mid-training (a graphics driver error takes the whole PC down) leaves no other trace of
 * whether its memory was full or it was running hot.
 */
function noteGpu() {
  if (!current || !Number.isFinite(gpu.memUsed)) return;
  const job = current.job, was = job.gpu || { mem: 0, temp: 0 };
  job.gpu = { mem: Math.max(was.mem, gpu.memUsed), temp: Math.max(was.temp, gpu.temp || 0), memTotal: gpu.memTotal };
  if (Date.now() - gpuNoted < 15000) return;
  gpuNoted = Date.now();
  appendFile(join(job.dir, 'job.log'), `\n[gpu ${new Date().toISOString()}] ${gpu.util}% busy · ${gpu.memUsed} of ${gpu.memTotal} MiB · ${gpu.temp} °C${gpu.power != null ? ` · ${Math.round(gpu.power)} W` : ''}\n`, () => {});
}
pollGpu();
setInterval(pollGpu, 3000);

// ------------------------------------------------------------------------------------ HTTP
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ply': 'application/octet-stream', '.ico': 'image/x-icon',
};

function lanUrls() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${cfg.port}`);
  }
  return out;
}

function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function sendFile(res, file, req) {
  let st;
  try {
    st = statSync(file);
  } catch {
    res.writeHead(404).end('Not found');
    return;
  }
  if (!st.isFile()) {
    res.writeHead(404).end('Not found');
    return;
  }
  const type = TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range && /bytes=(\d+)-(\d*)/.exec(req.headers.range);
  if (range) {
    const start = +range[1], end = range[2] ? +range[2] : st.size - 1;
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
    createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' });
    createReadStream(file).pipe(res);
  }
}

/** Resolve a URL path under a root folder, refusing anything that escapes it. */
function under(root, rel) {
  const p = normalize(join(root, decodeURIComponent(rel)));
  return p === root || p.startsWith(root + sep) ? p : null;
}

function library() {
  const out = [];
  const root = cfg.dirs.library;
  for (const b of safeDirs(root)) {
    for (const r of safeDirs(join(root, b))) {
      for (const s of safeDirs(join(root, b, r))) {
        const folder = join(root, b, r, s);
        if (!existsSync(join(folder, 'scene.ply'))) continue;
        let info = {};
        try {
          info = JSON.parse(readFileSync(join(folder, 'info.json'), 'utf8'));
        } catch {}
        out.push({ building: b, room: r, stamp: s, path: `${b}/${r}/${s}`, info, hasThumb: existsSync(join(folder, 'thumb.jpg')) });
      }
    }
  }
  return out.sort((a, b) => (a.stamp < b.stamp ? 1 : -1));
}

const crowdBusy = new Set(); // club uploads being imported or deleted

// ------------------------------------------------------------------------------------ campus summary for members
// The phones' Campus map shows a summary of the Campus page (counts and sizes per space, no names or
// locations), published to the club database with the secret key: from the Campus page's button, and by
// itself a few seconds after a scan is reviewed on the Club page. One publish at a time.
const campusNow = (c) => campusData({
  club: c, library: library(), jobs: jobs.filter((j) => ['waiting', 'queued', 'running'].includes(j.status)),
  buildings: asuBuildings(), workDir: cfg.workDir, jobsDir: cfg.dirs.jobs,
});
let publishChain = Promise.resolve(), publishTimer = null, publishError = null;
function publishCampus(by) {
  const run = publishChain.then(async () => {
    const c = crowd.crowdConfig(cfg.workDir);
    if (c.error) throw new Error(c.error);
    const r = await publishSummary(c, await campusNow(c));
    savePublished(cfg.workDir, { ...r, by });
    publishError = null;
    return r;
  }).catch((e) => {
    const repeat = publishError && publishError.message === e.message;
    publishError = { at: new Date().toISOString(), message: e.message };
    if (by !== 'button' && !repeat) say(`Campus map: couldn’t publish for members (${e.message})`);
    throw e;
  });
  publishChain = run.catch(() => {});
  return run;
}
/** After a review or a change of settings: publish once things settle (several in a row make one publish). */
function schedulePublish(by = 'review') {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = null;
    publishCampus(by).catch(() => {});
  }, 5000);
}
// New scans from phones: once the members' map is in use, publish again within a minute of one arriving, so
// phones show it as waiting for review (one one-row request a minute while SplatStation runs).
async function watchUploads() {
  const p = loadPublished(cfg.workDir);
  if (!p) return;
  const c = crowd.crowdConfig(cfg.workDir);
  if (c.error) return;
  try {
    const rows = await crowd.call(c, '/rest/v1/captures?select=created_at&status=neq.uploading&order=created_at.desc&limit=1');
    const newest = rows.reduce((t, r) => Math.max(t, Date.parse(r.created_at) || 0), 0);
    if (newest > Date.parse(p.at)) schedulePublish('upload');
  } catch {}
}
setInterval(watchUploads, 60e3).unref();

// ------------------------------------------------------------------------------------ crops
let cropBusy = false;
let publishBusy = false; // a splat being published to the club site (one at a time: it commits and pushes)
const cropMaps = new Map(); // folder -> {key, map}

/** Where a library splat's crop stands: what to crop from, the outline in use and the capture's own. */
function cropState(folder) {
  let info = {};
  try {
    info = JSON.parse(readFileSync(join(folder, 'info.json'), 'utf8'));
  } catch {}
  const scene = join(folder, 'scene.ply'), outside = join(folder, 'scene.outside.ply');
  const c = info.crop || null;
  // Everything the splat had: the scene plus what a crop removed (kept beside it, or still in the job).
  let sources = [scene];
  if (existsSync(outside)) sources.push(outside);
  else if (c && !c.off && c.uncropped && existsSync(c.uncropped)) sources = [c.uncropped];
  const whole = sources.length > 1 || sources[0] !== scene || !c || !!c.off;
  // The capture's own outline(s): from its job (merged captures: every phone's, in splat coordinates).
  let original = [];
  const job = jobs.find((j) => j.id === info.jobId);
  const ar = /^(ar-poses|sfm-ar)$/.test((info.colmap && info.colmap.mode) || '');
  if (job && ar) {
    try {
      const mm = join(job.dir, 'dataset', 'merge.json'), mf = join(job.dir, 'dataset', 'splatscout.json');
      if (existsSync(mm)) original = JSON.parse(readFileSync(mm, 'utf8')).areas;
      else if (existsSync(mf)) {
        const bd = JSON.parse(readFileSync(mf, 'utf8')).bounds;
        if (bd && bd.poly && bd.poly.length >= 3) original = [bd];
      }
    } catch {}
  }
  original = original.map((a) => ({ poly: a.poly, floorY: a.floorY, top: a.top ?? null }));
  const areas = c && c.areas && c.areas.length ? c.areas : original;
  const margin = c && c.margin != null ? c.margin : CROP_MARGIN;
  return {
    info, sources, areas,
    public: { on: !!(c && !c.off), margin, areas, original, whole, removed: c && c.removed, splats: info.training && info.training.splats },
  };
}

/** A library splat's dark specks: whether they're cleared, and the camera solve that says where the air is empty. */
function speckState(folder, info) {
  const job = jobs.find((j) => j.id === info.jobId);
  const model = job && join(job.dir, 'train', 'sparse', '0');
  // The rule is in metres, so the splat has to be in the phone's AR coordinates.
  const metric = /^(ar-poses|sfm-ar)$/.test((info.colmap && info.colmap.mode) || '');
  const why = !metric ? 'This splat has no real-world scale (it was made without AR positions), so specks can\'t be told apart.'
    : !model || !isModel(model) ? 'This scan\'s job is no longer on this PC, and its camera solve is what shows where the air is empty.' : null;
  return { on: !!(info.specks && info.specks.on), removed: (info.specks && info.specks.removed) || 0, model, why, file: join(folder, 'scene.specks.ply') };
}

/** The splat in a library folder changed: its counts and size in info.json. */
function saveSplatInfo(file, info, splats) {
  if (info.training) info.training.splats = splats;
  info.sizeMB = +(statSync(file).size / 1048576).toFixed(1);
  writeFileSync(join(dirname(file), 'info.json'), JSON.stringify(info, null, 2));
}

/** Top-down picture of the whole splat around its outline(s), cached until the files change. */
function cropMap(st) {
  const key = st.sources.map((f) => `${f}:${statSync(f).size}:${statSync(f).mtimeMs}`).join('|');
  const folder = dirname(st.sources[0]);
  const hit = cropMaps.get(folder);
  if (hit && hit.key === key) return hit.map;
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const a of st.areas) for (const [x, z] of a.poly) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  const pad = 2; // room to drag the outline outwards
  const m = topDown(st.sources, Math.min(...st.areas.map((a) => a.floorY)), [x0 - pad, x1 + pad, z0 - pad, z1 + pad]);
  const map = { ...m, data: Buffer.from(m.data).toString('base64') };
  cropMaps.set(folder, { key, map });
  return map;
}

function safeDirs(d) {
  try {
    return readdirSync(d, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name);
  } catch {
    return [];
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => (s += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(s || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  try {
    // ---------- API
    if (path === '/api/status') {
      return sendJson(res, {
        tools: Object.fromEntries(Object.entries(cfg.tools).map(([k, v]) => [k, v ? basename(v) : null])),
        workDir: cfg.workDir, inbox: cfg.dirs.inbox, library: cfg.dirs.library, archive: archiveStats(cfg.dirs.archive),
        preset: cfg.preset, presets: PRESETS, usePoses: cfg.usePoses, cropToBounds: cfg.cropToBounds !== false, adbAutoImport: cfg.adbAutoImport,
        phoneAutoImport: !!cfg.phoneAutoImport, autoProcess: !!cfg.autoProcess, measureQuality: !!cfg.measureQuality, queuePaused,
        lan: lanUrls(), gpu, phone: phone.status, running: current ? current.job.id : null,
      });
    }
    if (path === '/api/jobs') return sendJson(res, jobs.map(publicJob));
    if (path === '/api/library') return sendJson(res, library());
    // The club tools use the database's secret key: only this PC may ask (not a phone on the Wi-Fi).
    if (path.startsWith('/api/club')) {
      return handleClub({
        req, res, path, url, cfg, readBody, sendJson, say, scanInbox, version: PKG_VERSION,
        library, jobs: () => jobs, campus: campusNow, onCampusChanged: schedulePublish,
      });
    }
    if (path.startsWith('/api/campus')) {
      // The campus view: coverage per building and space, and expected splat quality. It shows where members
      // took photos, so like the club tools it only answers this PC.
      if (!isLocal(req)) return sendJson(res, { error: 'The campus view only works on the PC running SplatStation.' }, 403);
      if (path === '/api/campus/floors' && req.method === 'POST') {
        // The club's own floor count for a building (null: OpenStreetMap's, or 2).
        const b = await readBody(req);
        if (!asuBuildings().has(b.code)) return sendJson(res, { error: 'Unknown building' }, 400);
        const n = b.floors == null || b.floors === '' ? null : Number(b.floors);
        if (n != null && !(Number.isFinite(n) && n >= 1)) return sendJson(res, { error: 'Give a number of floors, 1 or more' }, 400);
        saveFloors(cfg.workDir, b.code, n);
        if (loadPublished(cfg.workDir)) schedulePublish('settings');
        return sendJson(res, { ok: true });
      }
      if (path === '/api/campus/size' && req.method === 'POST') {
        // A space's size (null: guessed from its name, or measured by a scan).
        const b = await readBody(req);
        if (typeof b.key !== 'string' || !b.key.includes('|')) return sendJson(res, { error: 'Unknown space' }, 400);
        try {
          saveSize(cfg.workDir, b.key.slice(0, 200), b.size || null);
        } catch (e) {
          return sendJson(res, { error: e.message }, 400);
        }
        if (loadPublished(cfg.workDir)) schedulePublish('settings');
        return sendJson(res, { ok: true });
      }
      if (path === '/api/campus/since' && req.method === 'POST') {
        // A fresh start (since: 'now'), or count everything again (since: null). Nothing is deleted.
        const b = await readBody(req);
        let since;
        try {
          since = setSince(cfg.workDir, b.since == null ? null : String(b.since));
        } catch (e) {
          return sendJson(res, { error: e.message }, 400);
        }
        say(since ? `Campus map: fresh start, counting what arrives from ${new Date(since).toLocaleString()} on.` : 'Campus map: counting everything again.');
        // Members' phones follow straight away, when the club database is set up.
        let published = null, publishFailed = null;
        if (!crowd.crowdConfig(cfg.workDir).error) {
          try {
            published = await publishCampus('fresh start');
          } catch (e) {
            publishFailed = e.message;
          }
        }
        return sendJson(res, { ok: true, since, published, publishFailed });
      }
      if (path === '/api/campus/publish' && req.method === 'POST') {
        // Send the summary to members' phones now (the same thing happens by itself after a review).
        try {
          const r = await publishCampus('button');
          say(`Campus map: published ${r.spaces} space${r.spaces === 1 ? '' : 's'} for members.`);
          return sendJson(res, { ok: true, ...r });
        } catch (e) {
          return sendJson(res, { error: e.message }, 500);
        }
      }
      if (path === '/api/campus/building') {
        // One building's captures on its footprint (floor plans and the 3D view): where each photo was taken,
        // from its splat's COLMAP model, and where the club placed each capture. ?code=<ASU building code>
        const code = url.searchParams.get('code') || '';
        if (!asuBuildings().has(code)) return sendJson(res, { error: 'Unknown building' }, 404);
        return sendJson(res, await buildingView({ code, buildings: asuBuildings(), library: library(), libraryDir: cfg.dirs.library, jobsDir: cfg.dirs.jobs, workDir: cfg.workDir }));
      }
      if (path === '/api/campus/building/points') {
        // A capture's points, thinned for the browser (binary: count, x y z floats, r g b bytes; for a cropped splat,
        // then a byte a point saying whether it's in the scan area). ?key=<library path>
        const buf = viewPoints(cfg.dirs.library, url.searchParams.get('key') || '');
        if (!buf) return sendJson(res, { error: 'No points for that capture yet: open its building first.' }, 404);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length, 'Cache-Control': 'no-store' });
        return res.end(buf);
      }
      if (path === '/api/campus/building/splat') {
        // A lighter copy of a capture's splat for the building view (.splat format, made once and kept beside it).
        // ?key=<library path>&detail=near (the one being reviewed) | far (its neighbours)
        try {
          const f = await splatPreview({ libraryDir: cfg.dirs.library, jobsDir: cfg.dirs.jobs, key: url.searchParams.get('key') || '', detail: url.searchParams.get('detail') === 'near' ? 'near' : 'far' });
          return sendFile(res, f, req);
        } catch (e) {
          return sendJson(res, { error: e.message }, 404);
        }
      }
      if (path === '/api/campus/building/place' && req.method === 'POST') {
        // Where a capture sits on its building's footprint: {key, placement: {s, theta, e, n, floor}}, or placement null to forget it.
        const b = await readBody(req);
        if (!libraryFolderOf(cfg.dirs.library, b.key)) return sendJson(res, { error: 'No such splat in the library' }, 404);
        try {
          return sendJson(res, { ok: true, placement: savePlacement(cfg.workDir, b.key, b.placement ?? null) });
        } catch (e) {
          return sendJson(res, { error: e.message }, 400);
        }
      }
      if (path === '/api/campus') {
        const c = crowd.crowdConfig(cfg.workDir);
        const data = await campusNow(c.error ? null : c);
        return sendJson(res, { ...data, publishError });
      }
    }
    if (path.startsWith('/api/crowd') && !isLocal(req)) return sendJson(res, { error: 'Club uploads can only be managed on the PC running SplatStation.' }, 403);
    if (path === '/api/crowd') {
      // Club uploads from phones (Supabase): list, import into the inbox, or delete.
      const c = crowd.crowdConfig(cfg.workDir);
      if (c.error) return sendJson(res, { configured: false, error: c.error });
      try {
        return sendJson(res, { configured: true, uploads: await crowd.listUploads(c), importing: [...crowdBusy] });
      } catch (e) {
        return sendJson(res, { configured: true, error: 'Could not reach the club database: ' + e.message });
      }
    }
    if ((path === '/api/crowd/import' || path === '/api/crowd/delete') && req.method === 'POST') {
      const c = crowd.crowdConfig(cfg.workDir);
      if (c.error) return sendJson(res, { error: c.error }, 400);
      const { id } = await readBody(req);
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) return sendJson(res, { error: 'Bad upload id' }, 400);
      if (crowdBusy.has(id)) return sendJson(res, { error: 'Already working on that upload' }, 409);
      crowdBusy.add(id);
      try {
        if (path.endsWith('/delete')) {
          await crowd.deleteUpload(c, id);
          say('Deleted a club upload from the database.');
          return sendJson(res, { ok: true });
        }
        // Importing doesn't award points: they come when the club approves the splat (Club page).
        let last = 0;
        const file = await crowd.importUpload(c, id, cfg.dirs.inbox, (p) => {
          if (p - last >= 0.25) say(`Club upload: downloading ${Math.round((last = p) * 100)}%`);
        });
        say(`Club upload imported: ${basename(file)}. Review its splat on the Club page once it's built.`);
        setTimeout(scanInbox, 100);
        return sendJson(res, { ok: true, file: basename(file) });
      } catch (e) {
        // A scan whose cloud copy was freed (Club page) can't be imported again: gone, not a fault.
        return sendJson(res, { error: e.message }, e.code === 'no-cloud-copy' ? 410 : 500);
      } finally {
        crowdBusy.delete(id);
      }
    }
    if (path.startsWith('/api/publish')) {
      // Sharing a library splat on the GitHub Pages site (publish.mjs). It commits and pushes from this PC's copy of
      // the repository, so like the club tools it only answers this PC.
      if (!isLocal(req)) return sendJson(res, { error: 'Splats can only be published from the PC running SplatStation.' }, 403);
      const b = req.method === 'POST' ? await readBody(req) : null;
      const ply = (b ? b.ply : url.searchParams.get('ply')) || '';
      const file = ply.startsWith('/files/library/') && under(cfg.dirs.library, ply.slice('/files/library/'.length));
      if (!file || basename(file) !== 'scene.ply' || !existsSync(file)) return sendJson(res, { error: 'Only splats in the library can be published.' }, 404);
      const folder = dirname(file);
      let info = {};
      try {
        info = JSON.parse(readFileSync(join(folder, 'info.json'), 'utf8'));
      } catch {}
      const linkOf = (repo, name) => (repo.url ? `${repo.url}view.html?s=${encodeURIComponent(name)}` : null);
      // Still listed on the site? (It may have been taken off by hand, or from another PC.)
      const listed = (name) => readIndex(REPO).splats.some((s) => s.name === name);
      if (!b) {
        const repo = await repoState(REPO);
        const pub = info.published && listed(info.published.name) ? { ...info.published, url: linkOf(repo, info.published.name) } : null;
        return sendJson(res, { published: pub, estimate: estimate(file), repo, usage: siteUsage(REPO), busy: publishBusy });
      }
      if (publishBusy) return sendJson(res, { error: 'Another splat is being published. Try again in a minute.' }, 409);
      publishBusy = true;
      try {
        const repo = await repoState(REPO);
        if (!repo.ok) return sendJson(res, { error: repo.problem }, 409);
        const saveInfo = (patch) => {
          const fresh = JSON.parse(readFileSync(join(folder, 'info.json'), 'utf8'));
          Object.assign(fresh, patch);
          for (const k of Object.keys(patch)) if (patch[k] === undefined) delete fresh[k];
          writeFileSync(join(folder, 'info.json'), JSON.stringify(fresh, null, 2));
        };
        if (path === '/api/publish/remove') {
          const name = info.published && info.published.name;
          if (!name || !listed(name)) {
            saveInfo({ published: undefined });
            return sendJson(res, { ok: true, removed: false });
          }
          const paths = removeShare(REPO, name);
          let r;
          try {
            r = await commitAndPush(REPO, paths, `Unpublish splat: ${info.building || ''} · ${info.room || ''}`.trim());
          } catch (e) {
            await restorePaths(REPO, paths);
            return sendJson(res, { error: e.message }, 409);
          }
          saveInfo({ published: undefined });
          say(r.pushed ? `Took ${info.building} / ${info.room} off the club site (${name}); GitHub updates the site in a minute or two.` : `Took ${name} off the site in a commit (${r.commit}) that couldn't be pushed: ${r.error}`);
          return sendJson(res, { ok: true, removed: true, ...r });
        }
        // Publish (again): the copies, then exactly those files committed and pushed.
        const est = estimate(file), usage = siteUsage(REPO);
        const old = info.published && listed(info.published.name) ? (readIndex(REPO).splats.find((s) => s.name === info.published.name) || {}).bytes || 0 : 0;
        if (usage.bytes - old + est.bytes > SITE_BUDGET) {
          return sendJson(res, { error: `The club site has ${(usage.bytes / 1048576).toFixed(0)} MB of splats; this one (about ${(est.bytes / 1048576).toFixed(0)} MB) would take it past ${(SITE_BUDGET / 1048576).toFixed(0)} MB (GitHub Pages sites can be 1 GB). Unpublish one first.` }, 409);
        }
        say(`Publishing ${info.building} / ${info.room}: making a shareable copy (${est.full.toLocaleString()} of its ${est.splats.toLocaleString()} splats)…`);
        // Its walk map goes too (walk mode on the site), the one this PC's viewer walks it with from its start view. Its
        // photos say which splats the copy keeps, when the splat has no cameras kept beside it (publish.mjs photoSpots).
        let walk = null, cams = null;
        try {
          const inputs = walkInputsOf({ job: jobs.find((j) => j.id === info.jobId) || null, info });
          cams = inputs.cams;
          walk = await walkMapFor(file, inputs);
        } catch (e) {
          say(`${info.building} / ${info.room} goes on the site without walk mode: ${e.message || e}`);
        }
        let share;
        try {
          share = await writeShare({ root: REPO, folder, title: b.title, credit: b.credit, walk, cams });
        } catch (e) {
          return sendJson(res, { error: 'Could not make the shareable copy: ' + e.message }, 500);
        }
        let r;
        try {
          r = await commitAndPush(REPO, share.files, `Publish splat: ${share.entry.title}`);
        } catch (e) {
          await restorePaths(REPO, share.files);
          return sendJson(res, { error: e.message }, 409);
        }
        const url = linkOf(repo, share.name);
        saveInfo({ published: { name: share.name, at: share.entry.published, commit: r.commit, pushed: r.pushed, bytes: share.bytes } });
        say(r.pushed ? `Published ${share.entry.title} (${(share.bytes / 1048576).toFixed(0)} MB): ${url} (GitHub puts it live in a minute or two).`
          : `Committed ${share.entry.title} (${r.commit}) but couldn't push it: ${r.error}`);
        return sendJson(res, { ok: true, url, name: share.name, bytes: share.bytes, ...r });
      } finally {
        publishBusy = false;
      }
    }
    if (path === '/api/crop') {
      // A library splat's crop: GET shows it (outline, margin, a top-down map to draw on), POST
      // changes or undoes it. ?ply=<the viewer's /files/library/… URL>
      const b = req.method === 'POST' ? await readBody(req) : null;
      const ply = (b ? b.ply : url.searchParams.get('ply')) || '';
      const file = ply.startsWith('/files/library/') && under(cfg.dirs.library, ply.slice('/files/library/'.length));
      if (!file || basename(file) !== 'scene.ply' || !existsSync(file)) return sendJson(res, { error: 'Only splats in the library can be cropped here.' }, 404);
      const st = cropState(dirname(file));
      if (!b) {
        if (!st.areas.length) return sendJson(res, { error: 'This splat has no scan area to crop to (it was made without AR positions, or from a video).' }, 422);
        return sendJson(res, { ...st.public, map: cropMap(st) });
      }
      if (cropBusy) return sendJson(res, { error: 'Another crop is still running.' }, 409);
      const areas = Array.isArray(b.areas) ? b.areas.filter((a) => a && Array.isArray(a.poly) && a.poly.length >= 3 && a.poly.every((p) => p.length === 2 && p.every(Number.isFinite)) && Number.isFinite(a.floorY)) : [];
      const margin = Math.max(0, Math.min(5, +b.margin || 0));
      if (b.on && !areas.length) return sendJson(res, { error: 'No outline to crop to.' }, 400);
      cropBusy = true;
      try {
        const r = cropPly(st.sources, file, b.on ? areas : null, margin, { outside: join(dirname(file), 'scene.outside.ply') });
        const info = st.info;
        const keep = areas.map((a) => ({ poly: a.poly.map(([x, z]) => [+x.toFixed(3), +z.toFixed(3)]), floorY: a.floorY, top: a.top ?? null }));
        info.crop = { ...(b.on ? { removed: r.removed } : { off: true }), margin, areas: keep, uncropped: info.crop && info.crop.uncropped };
        saveSplatInfo(file, info, r.kept);
        // Splats the new crop let back in can be specks too. (Cropped from the job's whole splat again, all of them.)
        const sp = speckState(dirname(file), info);
        if (sp.on) {
          if (!st.sources.includes(file)) rmSync(sp.file, { force: true });
          if (!sp.why) {
            const c = await clearSpecks(file, sp.file, sp.model);
            info.specks = { on: true, removed: c.removed };
            saveSplatInfo(file, info, c.kept);
          } else if (!existsSync(sp.file)) {
            delete info.specks;
            saveSplatInfo(file, info, r.kept);
          }
        }
        return sendJson(res, { ok: true, kept: info.training ? info.training.splats : r.kept, removed: r.removed });
      } catch (e) {
        return sendJson(res, { error: String(e.message || e) }, 500);
      } finally {
        cropBusy = false;
      }
    }
    if (path === '/api/specks') {
      // A library splat's dark specks (specks.mjs): GET says whether they're cleared, POST {ply, on} clears them or
      // puts them back.
      const b = req.method === 'POST' ? await readBody(req) : null;
      const ply = (b ? b.ply : url.searchParams.get('ply')) || '';
      const file = ply.startsWith('/files/library/') && under(cfg.dirs.library, ply.slice('/files/library/'.length));
      if (!file || basename(file) !== 'scene.ply' || !existsSync(file)) return sendJson(res, { error: 'Only splats in the library can be cleared of specks.' }, 404);
      const crop = cropState(dirname(file)), info = crop.info, st = speckState(dirname(file), info);
      if (!b) return sendJson(res, { on: st.on, removed: st.removed, why: st.why });
      if (cropBusy) return sendJson(res, { error: 'This or another splat is still being changed.' }, 409);
      if (b.on && st.why) return sendJson(res, { error: st.why }, 422);
      cropBusy = true;
      try {
        let kept;
        if (b.on) {
          const r = await clearSpecks(file, st.file, st.model);
          kept = r.kept;
          info.specks = { on: true, removed: r.removed };
        } else if (existsSync(st.file)) {
          // Back in, under the crop as it is now (it may have changed since they were cleared).
          const outside = join(dirname(file), 'scene.outside.ply'), on = crop.public.on;
          const r = cropPly([file, st.file, ...(existsSync(outside) ? [outside] : [])], file, on ? crop.areas : null, crop.public.margin, { outside });
          rmSync(st.file, { force: true });
          kept = r.kept;
          if (on) info.crop.removed = r.removed;
          delete info.specks;
        } else {
          kept = info.training && info.training.splats;
          delete info.specks;
        }
        saveSplatInfo(file, info, kept);
        return sendJson(res, { ok: true, on: !!b.on, kept, removed: info.specks ? info.specks.removed : 0 });
      } catch (e) {
        return sendJson(res, { error: String(e.message || e) }, 500);
      } finally {
        cropBusy = false;
      }
    }
    if (path === '/api/walkmap') {
      // Where you can walk in a splat (viewer's walk mode). ?ply=<the viewer's /files/… URL>&up=x,y,z
      const ply = url.searchParams.get('ply') || '';
      const up = (url.searchParams.get('up') || '').split(',').map(Number);
      let file = null, job = null, info = null, jm;
      if ((jm = /^\/files\/jobs\/(\w+)\/(.+)$/.exec(ply))) {
        job = jobs.find((j) => j.id === jm[1]);
        file = job && under(job.dir, jm[2]);
      } else if (ply.startsWith('/files/library/')) {
        file = under(cfg.dirs.library, ply.slice('/files/library/'.length));
        try {
          info = JSON.parse(readFileSync(join(dirname(file), 'info.json'), 'utf8'));
        } catch {}
        job = info && jobs.find((j) => j.id === info.jobId);
      }
      if (!file || !/\.ply$/i.test(file) || !existsSync(file)) return sendJson(res, { error: 'Splat not found' }, 404);
      const inputs = walkInputsOf({ job, info, up: up.length === 3 && up.every(Number.isFinite) ? up : null });
      try {
        return sendJson(res, await walkMapFor(file, inputs));
      } catch (e) {
        return sendJson(res, { error: String(e.message || e) }, 422);
      }
    }
    if (path === '/api/log') return sendJson(res, log.slice(-100));
    if (path === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (path === '/api/settings' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.preset && PRESETS[b.preset]) cfg.preset = b.preset;
      if (typeof b.usePoses === 'boolean') cfg.usePoses = b.usePoses;
      if (typeof b.cropToBounds === 'boolean') cfg.cropToBounds = b.cropToBounds;
      if (typeof b.adbAutoImport === 'boolean') cfg.adbAutoImport = b.adbAutoImport;
      if (typeof b.phoneAutoImport === 'boolean') cfg.phoneAutoImport = b.phoneAutoImport;
      if (typeof b.autoProcess === 'boolean') cfg.autoProcess = b.autoProcess;
      if (typeof b.measureQuality === 'boolean') cfg.measureQuality = b.measureQuality;
      saveConfig(cfg);
      if (b.adbAutoImport || b.phoneAutoImport) phone.check().catch(() => {});
      return sendJson(res, { ok: true });
    }
    if (path === '/api/phone') return sendJson(res, phone.status);
    if (path === '/api/phone/refresh' && req.method === 'POST') {
      await phone.check().catch(() => {});
      return sendJson(res, phone.status);
    }
    if (path === '/api/phone/import' && req.method === 'POST') {
      const b = await readBody(req);
      const names = Array.isArray(b.names) ? b.names.filter((n) => typeof n === 'string') : [];
      try {
        const n = await phone.importFiles(names);
        return sendJson(res, { ok: true, imported: n });
      } catch (e) {
        return sendJson(res, { error: String(e.message || e) }, 409);
      }
    }
    if (path === '/api/queue' && req.method === 'POST') {
      const b = await readBody(req);
      if (typeof b.paused === 'boolean') queuePaused = b.paused;
      broadcast('queue', { paused: queuePaused });
      pump();
      return sendJson(res, { ok: true, paused: queuePaused });
    }
    if (path === '/api/process-all' && req.method === 'POST') {
      let n = 0;
      for (const j of jobs.slice().reverse()) {
        if (j.status !== 'waiting') continue;
        j.status = 'queued';
        j.order = Date.now() + n++;
        changed(j);
      }
      pump();
      return sendJson(res, { ok: true, queued: n });
    }
    if (path === '/api/merge' && req.method === 'POST') {
      // Several captures of the same place (other phones, other days) into one splat. The originals
      // stay as they are; their files are linked into the new job, so deleting one doesn't matter.
      const b = await readBody(req);
      const parts = (b.ids || []).map((id) => jobs.find((j) => j.id === id))
        .filter((j) => j && j.status !== 'running' && j.status !== 'queued' && j.source && (j.source.kind === 'zip' || j.source.kind === 'video') && existsSync(j.source.file));
      if (parts.length < 2) return sendJson(res, { error: 'Pick at least two captures (ZIPs or videos) to merge.' }, 400);
      // The one with the most AR positions first: it names the merge (and sets its coordinates).
      const posedOf = (j) => (j.summary && j.summary.posed) || 0;
      parts.sort((a, b) => posedOf(b) - posedOf(a));
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const dir = join(cfg.dirs.jobs, id);
      mkdirSync(join(dir, 'source'), { recursive: true });
      const sources = parts.map((p, i) => {
        const dest = join(dir, 'source', `${i + 1}_${basename(p.source.file)}`);
        try {
          linkSync(p.source.file, dest);
        } catch {
          copyFileSync(p.source.file, dest);
        }
        return { kind: p.source.kind, file: dest, name: p.source.name, size: p.source.size };
      });
      const photos = parts.reduce((a, p) => a + ((p.summary && p.summary.photos) || 0), 0);
      const job = {
        id, dir, created: Date.now(), status: 'waiting', order: Date.now(), preset: parts[0].preset || cfg.preset,
        source: { kind: 'merge', parts: sources, name: parts.map((p) => p.source.name).join(' + '), size: sources.reduce((a, s) => a + s.size, 0) },
        building: parts[0].building, room: `${parts[0].room} (merged)`,
        stages: Object.fromEntries(STAGES.map((s) => [s.id, { p: 0, note: '' }])), messages: [],
        summary: { photos, parts: parts.length, posed: parts.reduce((a, p) => a + ((p.summary && p.summary.posed) || 0), 0) },
      };
      jobs.unshift(job);
      changed(job);
      say(`Merged ${parts.length} captures into one job. It waits until you press Process.`, job);
      return sendJson(res, { ok: true, id });
    }
    if (path === '/api/upload' && req.method === 'POST') {
      const name = basename(url.searchParams.get('name') || 'upload.zip').replace(/[^\w.\- ()]/g, '_');
      if (!sourceKind(name)) return sendJson(res, { error: 'Send a SplatScout .zip or a video file.' }, 400);
      const tmp = join(cfg.dirs.inbox, '.upload-' + Date.now() + '-' + name);
      const out = createWriteStream(tmp);
      req.pipe(out);
      out.on('finish', () => {
        const final = join(cfg.dirs.inbox, '.ready-' + name);
        renameSync(tmp, final);
        const dest = join(cfg.dirs.inbox, name);
        const p = url.searchParams.get('process');
        const job = newJob(renameAndReturn(final, dest), { preset: url.searchParams.get('preset') || undefined, process: p == null ? undefined : p === '1' });
        sendJson(res, { ok: true, job: job && job.id });
      });
      out.on('error', (e) => sendJson(res, { error: String(e) }, 500));
      return;
    }
    let m;
    if ((m = /^\/api\/jobs\/(\w+)\/(cancel|retry|delete|preset|process|hold|next)$/.exec(path)) && req.method === 'POST') {
      const job = jobs.find((j) => j.id === m[1]);
      if (!job) return sendJson(res, { error: 'no such job' }, 404);
      if (m[2] === 'cancel') {
        if (current && current.job === job) {
          current.token.cancelled = true;
          killTree(current.token.child);
        } else if (job.status === 'queued') {
          job.status = 'waiting';
          changed(job);
        }
      } else if (m[2] === 'process') {
        // Start (or redo) with the options chosen on the card.
        if (job.status !== 'running' && job.status !== 'queued') {
          const b = await readBody(req);
          if (b.preset && PRESETS[b.preset]) job.preset = b.preset;
          if (typeof b.usePoses === 'boolean') job.usePoses = b.usePoses;
          if (typeof b.crop === 'boolean') job.crop = b.crop;
          if (typeof b.measure === 'boolean') job.measure = b.measure;
          job.resolve = b.resolve === true; // solve the cameras again, where the last run's solve would do
          job.status = 'queued';
          job.order = Date.now();
          job.error = null;
          changed(job);
          say(`Queued (${PRESETS[job.preset].label}).`, job);
          pump();
        }
      } else if (m[2] === 'hold') {
        if (job.status === 'queued') {
          job.status = 'waiting';
          changed(job);
        }
      } else if (m[2] === 'next') {
        if (job.status === 'queued') {
          job.order = Math.min(...jobs.filter((j) => j.status === 'queued').map((j) => j.order ?? j.created)) - 1;
          changed(job);
        }
      } else if (m[2] === 'retry') {
        if (job.status !== 'running') {
          const b = await readBody(req);
          if (b.preset && PRESETS[b.preset]) job.preset = b.preset;
          job.status = 'queued';
          job.error = null;
          changed(job);
          pump();
        }
      } else if (m[2] === 'delete') {
        if (job.status === 'running') return sendJson(res, { error: 'Cancel it first' }, 409);
        // Its splats keep where their photos were taken (the building view reads it from the job's COLMAP model).
        await keepCameras({ library: library(), libraryDir: cfg.dirs.library, jobId: job.id, jobDir: job.dir }).catch(() => {});
        jobs = jobs.filter((j) => j !== job);
        rmSync(job.dir, { recursive: true, force: true });
        broadcast('removed', { id: job.id });
        saveJobs();
      }
      return sendJson(res, { ok: true });
    }
    // ---------- files
    if ((m = /^\/files\/jobs\/(\w+)\/(.+)$/.exec(path))) {
      const job = jobs.find((j) => j.id === m[1]);
      const f = job && under(job.dir, m[2]);
      return f ? sendFile(res, f, req) : res.writeHead(404).end();
    }
    if (path.startsWith('/files/library/')) {
      const f = under(cfg.dirs.library, path.slice('/files/library/'.length));
      return f ? sendFile(res, f, req) : res.writeHead(404).end();
    }
    if (path === '/api/open' && req.method === 'POST') {
      // Open a library folder in Explorer (only from this PC).
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const b = await readBody(req);
      const f = b.path && under(cfg.dirs.library, b.path);
      if (local && f && existsSync(f)) {
        const { spawn } = await import('node:child_process');
        spawn('explorer.exe', [f], { detached: true, stdio: 'ignore' }).unref();
        return sendJson(res, { ok: true });
      }
      return sendJson(res, { error: 'not allowed' }, 403);
    }
    // ---------- web UI
    const file = under(WEB, path === '/' ? 'index.html' : path.slice(1));
    if (file && existsSync(file) && statSync(file).isFile()) return sendFile(res, file, req);
    res.writeHead(404).end('Not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJson(res, { error: String(e.message || e) }, 500);
  }
});

function renameAndReturn(from, to) {
  let dest = to;
  for (let i = 2; existsSync(dest); i++) dest = to.replace(/(\.\w+)$/, `_${i}$1`);
  renameSync(from, dest);
  return dest;
}

server.listen(cfg.port, () => {
  console.log('\n  SplatStation is running');
  console.log(`  Dashboard:  http://localhost:${cfg.port}`);
  for (const u of lanUrls()) console.log(`  From phone: ${u}   (same Wi-Fi)`);
  console.log(`  Inbox:      ${cfg.dirs.inbox}`);
  console.log(`  Library:    ${cfg.dirs.library}`);
  console.log(`  COLMAP:     ${cfg.tools.colmap || 'NOT FOUND'}`);
  console.log(`  Brush:      ${cfg.tools.brush || 'NOT FOUND'}`);
  console.log(`  adb:        ${cfg.tools.adb || 'not found (USB auto-import off)'}`);
  console.log(`  git:        ${cfg.tools.git || 'not found (sharing splats is off)'}\n`);
  console.log(`  Scans kept:  ${cfg.dirs.archive}\n`);
  for (const note of startNotes) say(note);
  // Captures received before the scan archive existed (or while it couldn't be written to) go in now.
  const kept = archiveJobs(cfg.dirs.archive, jobs);
  if (kept.linked || kept.copied) say(`Scan archive: kept ${kept.linked + kept.copied} earlier capture${kept.linked + kept.copied === 1 ? '' : 's'} in ${cfg.dirs.archive}.`);
  if (kept.failed.length) say(`Scan archive: ${kept.failed.length} capture${kept.failed.length === 1 ? '' : 's'} couldn't be kept in ${cfg.dirs.archive} (${kept.failed[0].error}).`);
  scanInbox();
  pump();
});
