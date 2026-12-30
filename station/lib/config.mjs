// Station configuration: tool locations (auto-detected), folders and defaults.
// Saved as <workDir>/station.config.json so you can edit it by hand.

import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { homedir } from 'node:os';

const win = process.platform === 'win32';
const exe = (n) => (win ? n + '.exe' : n);

function onPath(name) {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, exe(name));
    if (existsSync(p)) return p;
  }
  return null;
}

function firstExisting(paths) {
  return paths.find((p) => p && existsSync(p)) || null;
}

function wingetPackage(prefix, ...rest) {
  const base = join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  try {
    const dir = readdirSync(base).find((d) => d.startsWith(prefix));
    return dir ? join(base, dir, ...rest) : null;
  } catch {
    return null;
  }
}

export function detectTools() {
  const la = process.env.LOCALAPPDATA || '';
  const pf = process.env.ProgramFiles || 'C:\\Program Files', pf86 = process.env['ProgramFiles(x86)'];
  return {
    // git, for sharing splats (publish.mjs). Its install folder too: on the club PC, programs started from the desktop
    // get a PATH without it (the saved system PATH lost Git's folder), and only a terminal opened since has it.
    git: firstExisting([onPath('git'), win && join(pf, 'Git', 'cmd', 'git.exe'), win && pf86 && join(pf86, 'Git', 'cmd', 'git.exe'), win && la && join(la, 'Programs', 'Git', 'cmd', 'git.exe')]),
    colmap: firstExisting([onPath('colmap'), 'C:\\Tools\\COLMAP\\bin\\colmap.exe', 'C:\\Program Files\\COLMAP\\bin\\colmap.exe']),
    brush: firstExisting([onPath('brush_app'), 'C:\\Tools\\Brush\\brush_app.exe']),
    ffmpeg: firstExisting([onPath('ffmpeg'), join(la, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe')]),
    ffprobe: firstExisting([onPath('ffprobe'), join(la, 'Microsoft', 'WinGet', 'Links', 'ffprobe.exe')]),
    adb: firstExisting([onPath('adb'), wingetPackage('Google.PlatformTools', 'platform-tools', 'adb.exe'), join(la, 'Android', 'Sdk', 'platform-tools', 'adb.exe')]),
  };
}

export const PRESETS = {
  quick: { label: 'Quick preview (~5 min)', steps: 7000, maxResolution: 1280, maxSplats: 2_000_000 },
  standard: { label: 'Standard (~15–25 min)', steps: 30000, maxResolution: 1920, maxSplats: 6_000_000 },
  high: { label: 'High quality (~40+ min)', steps: 50000, maxResolution: 2560, maxSplats: 10_000_000 },
};

const DEFAULTS = {
  port: 8787,
  workDir: join(homedir(), 'SplatStation'),
  preset: 'standard',
  usePoses: true, // use SplatScout's AR poses when available: a scan's size and level, and a check on its camera solve
  cropToBounds: true, // crop splats to the scan area marked in SplatScout 2.0
  adbAutoImport: true, // watch for a phone plugged in over USB and list the SplatScout ZIPs on it
  phoneAutoImport: false, // copy every new export from the phone by itself (otherwise you pick them)
  autoProcess: false, // start processing new captures by themselves (otherwise they wait for "Process")
  measureQuality: false, // hold every 12th photo back from training and score the splat on them (PSNR/SSIM)
  matcher: 'auto', // auto | exhaustive | sequential
  tools: {},
};

export function loadConfig(overrides = {}) {
  const workDir = overrides.workDir || process.env.SPLATSTATION_DIR || DEFAULTS.workDir;
  const file = join(workDir, 'station.config.json');
  let saved = {};
  if (existsSync(file)) {
    try {
      saved = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      console.warn('Could not read', file, e.message);
    }
  }
  const detected = detectTools();
  const tools = { ...detected };
  for (const [k, v] of Object.entries(saved.tools || {})) if (v && existsSync(v)) tools[k] = v;
  const cfg = { ...DEFAULTS, ...saved, ...overrides, workDir, tools };
  // Every capture is kept in the scan archive for good (archive.mjs): on this PC's own SplatStation C:\splats, a
  // folder to back up; one started with another work folder (--dir, for trying things out) keeps its own inside it.
  if (!cfg.archiveDir) cfg.archiveDir = win && workDir === DEFAULTS.workDir ? 'C:\\splats' : join(workDir, 'archive');
  cfg.dirs = {
    inbox: join(workDir, 'inbox'),
    jobs: join(workDir, 'jobs'),
    library: join(workDir, 'library'),
    imported: join(workDir, 'inbox', 'imported'),
    archive: cfg.archiveDir,
  };
  for (const d of Object.values(cfg.dirs)) mkdirSync(d, { recursive: true });
  cfg.file = file;
  saveConfig(cfg);
  return cfg;
}

export function saveConfig(cfg) {
  const { dirs, file, ...rest } = cfg;
  writeFileSync(cfg.file, JSON.stringify(rest, null, 2));
}
