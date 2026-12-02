// A "lab" = an isolated, pristine copy of the target plus everything learned about it.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { twinHome, readJSON, writeJSON, cloneTree, run, log, now, rmrf } from './util.js';
import { detect } from './detect.js';
import { makeWrap, sandboxEnv, isolationMode, cacheDirs, dockerBin, STACK_IMAGES } from './sandbox.js';

const labsDir = () => path.join(twinHome(), 'labs');
const currentFile = () => path.join(twinHome(), 'current');

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Resolve a lab name to its folder, refusing anything that could point outside the labs folder. */
export function labPath(name) {
  if (typeof name !== 'string' || !NAME.test(name) || name.includes('..')) {
    throw new Error(`Invalid lab name "${name}". Use letters, digits, dot, dash and underscore (max 64).`);
  }
  const dir = path.resolve(labsDir(), name);
  if (path.dirname(dir) !== path.resolve(labsDir())) throw new Error(`Invalid lab name "${name}".`);
  return dir;
}

const RUN_ID = /^[a-z]-[a-z0-9]{4,24}$/;
export function checkRunId(id) {
  if (typeof id !== 'string' || !RUN_ID.test(id)) throw new Error(`Invalid run id "${id}".`);
  return id;
}

export function listLabs() {
  if (!fs.existsSync(labsDir())) return [];
  return fs.readdirSync(labsDir())
    .map((n) => readJSON(path.join(labsDir(), n, 'lab.json')))
    .filter(Boolean)
    .map((l) => ({ name: l.name, source: l.source, kind: l.kind, created: l.created, probes: l.probes.length }));
}

export function loadLab(name) {
  name ||= process.env.TWINLAB_LAB || (fs.existsSync(currentFile()) ? fs.readFileSync(currentFile(), 'utf8').trim() : '');
  if (!name) throw new Error('No lab selected. Run `twinlab init <source>` first, or pass --lab <name>.');
  const dir = labPath(name);
  const lab = readJSON(path.join(dir, 'lab.json'));
  if (!lab) throw new Error(`Lab "${name}" not found.`);
  lab.dir = dir;
  lab.base = path.join(dir, 'base');
  return lab;
}

export function saveLab(lab) {
  const { dir, base, ...rest } = lab;
  writeJSON(path.join(dir, 'lab.json'), rest);
}

export const useLab = (name) => {
  labPath(name);
  fs.mkdirSync(twinHome(), { recursive: true });
  fs.writeFileSync(currentFile(), name);
};

const isGitUrl = (s) => /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/.test(s) || /\.git$/.test(s);

function deriveName(source) {
  const s = source.replace(/^cmd:/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return (path.basename(s).replace(/\.app$/, '').replace(/[^\w.-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').replace(/\.{2,}/g, '.').toLowerCase().slice(0, 64)) || 'lab';
}

const SECRET_NAME = /^\.env(\..+)?$/;
const SECRET_OK = /^\.env\.(example|sample|template|defaults|dist)$/;
const SKIP_WALK = new Set(['node_modules', '.git', '.venv', 'venv', 'target', '.next']);

const KEY_NAME = /^(id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx|jks|keystore))$/i;
/** Private keys (SSH keys, .pem/.key files holding a PRIVATE KEY, PKCS#12 stores). Certificates alone are kept. */
function isPrivateKey(abs, name) {
  if (!KEY_NAME.test(name)) return false;
  if (/\.(p12|pfx|jks|keystore)$/i.test(name)) return true;
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > 1024 * 1024) return false;
    return /PRIVATE KEY-----/.test(fs.readFileSync(abs, 'latin1'));
  } catch { return false; }
}

/** Remove secret files (.env*) and user-requested paths from the copy. Returns what was removed. */
function stripCopy(base, { exclude = [], gitignoreFrom } = {}) {
  const removed = [];
  const walk = (rel) => {
    let ents;
    try { ents = fs.readdirSync(path.join(base, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        // Bytecode caches point at the original folder (which experiments can't read); Python rebuilds them.
        if (e.name === '__pycache__') { rmrf(path.join(base, r)); continue; }
        if (!SKIP_WALK.has(e.name)) walk(r);
        continue;
      }
      if ((SECRET_NAME.test(e.name) && !SECRET_OK.test(e.name)) || isPrivateKey(path.join(base, r), e.name)) { rmrf(path.join(base, r)); removed.push(r); }
    }
  };
  walk('');
  let ignored = [];
  if (gitignoreFrom) {
    const r = spawnSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'], { cwd: gitignoreFrom });
    if (r.status === 0) ignored = r.stdout.toString().split('\n').map((s) => s.replace(/\/$/, '')).filter(Boolean);
    else log('! --gitignore: the source is not a git repository; nothing extra excluded');
  }
  for (const p of [...exclude, ...ignored]) {
    const abs = path.resolve(base, p);
    if (!abs.startsWith(base + path.sep)) continue;
    if (fs.existsSync(abs) || fs.lstatSync(abs, { throwIfNoEntry: false })) { rmrf(abs); removed.push(p); }
  }
  return removed;
}

/**
 * A copied Python virtualenv still points at the original folder (script shebangs, editable installs),
 * so experiments would silently run the original code. Rewrite those absolute paths to the copy.
 */
function relocateVenvs(base, absSource) {
  let n = 0;
  const srcs = [...new Set([absSource, fs.realpathSync(absSource)])];
  const fix = (f) => {
    try {
      const st = fs.lstatSync(f);
      if (!st.isFile() || st.size > 512 * 1024) return;
      const txt = fs.readFileSync(f, 'utf8');
      if (txt.includes('\u0000')) return;
      let out = txt;
      for (const s of srcs) out = out.split(s).join(base);
      if (out !== txt) { fs.writeFileSync(f, out); n++; }
    } catch {}
  };
  // Find virtualenvs at the root and in subprojects (up to three levels down).
  const venvs = [];
  const find = (rel, depth) => {
    let ents;
    try { ents = fs.readdirSync(path.join(base, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
      const r = rel ? path.join(rel, e.name) : e.name;
      if (fs.existsSync(path.join(base, r, 'pyvenv.cfg'))) venvs.push(path.join(base, r));
      else if (depth < 3 && !['site-packages', 'lib', '__pycache__'].includes(e.name)) find(r, depth + 1);
    }
  };
  find('', 1);
  for (const vd of venvs) {
    fix(path.join(vd, 'pyvenv.cfg'));
    for (const f of fs.readdirSync(path.join(vd, 'bin'), { withFileTypes: true })) if (f.isFile()) fix(path.join(vd, 'bin', f.name));
    for (const lib of ['lib', 'Lib']) {
      const ld = path.join(vd, lib);
      if (!fs.existsSync(ld)) continue;
      for (const py of fs.readdirSync(ld)) {
        const sp = path.join(ld, py, 'site-packages');
        if (!fs.existsSync(sp)) continue;
        for (const f of fs.readdirSync(sp)) {
          if (/\.(pth|egg-link)$|^__editable__/.test(f)) fix(path.join(sp, f));
          if (f.endsWith('.dist-info')) fix(path.join(sp, f, 'direct_url.json'));
        }
      }
    }
  }
  return n;
}

/**
 * Create a lab from a git URL, a local folder, a macOS .app, or `cmd:<program>` (black-box CLI).
 * The real source is only ever read, never written.
 */
export async function initLab(source, opts = {}) {
  const name = opts.name || deriveName(source);
  const dir = labPath(name);
  if (fs.existsSync(dir)) {
    if (!opts.force) throw new Error(`Lab "${name}" already exists. Use --force to rebuild it or --name to pick another.`);
    if (!fs.existsSync(path.join(dir, 'lab.json'))) throw new Error(`Refusing to replace ${dir}: it is not a TwinLab lab.`);
    rmrf(dir);
  }
  const base = path.join(dir, 'base');
  fs.mkdirSync(dir, { recursive: true });
  let kind, absSource = source, app, removed = [];

  if (source.startsWith('cmd:')) {
    kind = 'command';
    fs.mkdirSync(base, { recursive: true });
  } else if (isGitUrl(source)) {
    kind = 'git';
    log(`↓ cloning ${source}`);
    const r = spawnSync('git', ['clone', '--quiet', ...(opts.ref ? ['--branch', opts.ref] : []), '--', source, base], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (r.status !== 0) { rmrf(dir); throw new Error(`git clone failed: ${r.stderr}`); }
    removed = stripCopy(base, { exclude: opts.exclude });
  } else {
    absSource = path.resolve(source);
    if (!fs.existsSync(absSource)) { rmrf(dir); throw new Error(`Source not found: ${absSource}`); }
    if (absSource.endsWith('.app') && fs.existsSync(path.join(absSource, 'Contents', 'Info.plist'))) {
      kind = 'app';
      fs.mkdirSync(base, { recursive: true });
      const plist = path.join(absSource, 'Contents', 'Info.plist');
      const read = (k) => spawnSync('/usr/libexec/PlistBuddy', ['-c', `Print :${k}`, plist]).stdout?.toString().trim();
      const exe = read('CFBundleExecutable');
      app = { exe: exe ? path.join(absSource, 'Contents', 'MacOS', exe) : null, bundleId: read('CFBundleIdentifier') };
    } else {
      kind = 'dir';
      log(`⎘ copying ${absSource} (copy-on-write where the filesystem allows)`);
      cloneTree(absSource, base);
      removed = stripCopy(base, { exclude: opts.exclude, gitignoreFrom: opts.gitignore ? absSource : null });
      const moved = relocateVenvs(base, absSource);
      if (moved) log(`↻ pointed ${moved} virtualenv file(s) at the copy instead of the original folder`);
    }
  }
  if (removed.length) log(`✂ left out of the copy: ${removed.slice(0, 12).join(', ')}${removed.length > 12 ? ` (+${removed.length - 12} more)` : ''}`);

  const docker = opts.isolation === 'docker';
  if (docker) {
    if (!dockerBin()) { rmrf(dir); throw new Error('Docker mode needs docker (or podman) installed and running.'); }
    // Dependencies installed on this machine are built for it, not for the Linux image: reinstall inside.
    if (process.platform !== 'linux') for (const d of ['node_modules', '.venv', 'venv', 'vendor/bundle']) if (fs.existsSync(path.join(base, d))) { rmrf(path.join(base, d)); log(`⌫ ${d} will be reinstalled inside the container`); }
  }
  const found = kind === 'dir' || kind === 'git' ? detect(base) : { stack: [kind], setup: [], probes: [] };
  if (kind === 'command') {
    const prog = source.slice(4);
    found.probes.push({ id: 'help', cmd: `${prog} --help`, timeout: 30 }, { id: 'version', cmd: `${prog} --version`, timeout: 30 });
  }
  if (found.subprojects) log(`⌂ no project at the top level; found ${found.subprojects.length} in subfolders: ${found.subprojects.join(', ')}`);
  if (found.fallback && found.probes.length) log('⌂ no tests or build found; watching syntax checks only. Add real probes with: twinlab probe add <id> "<command>"');
    if (kind === 'app' && app?.exe) found.probes.push({ id: 'version', cmd: `"${app.exe}" --version`, timeout: 15 });

  const image = docker ? resolveImage(base, found.stack, opts.image, name) : undefined;
  if (image) log(`🐳 toolchain image: ${image}`);
  const lab = {
    name, source: absSource, kind, created: now(), app,
    stack: found.stack,
    setup: opts.setup ? [opts.setup] : found.setup,
    probes: opts.onlyProbes ? (opts.probes || []) : [...found.probes.filter((p) => !(opts.probes || []).some((q) => q.id === p.id)), ...(opts.probes || [])],
    env: opts.env || {},
    passEnv: opts.passEnv || [],
    isolation: opts.isolation || 'auto',
    ...(image ? { image } : {}),
    offline: !opts.online,
    excluded: removed,
    dir, base,
  };
  saveLab(lab);
  useLab(name);

  if (lab.setup.length && !opts.noSetup) await runSetup(lab);
  return lab;
}

/**
 * Which container image to run a docker-mode lab in: an explicit --image, the project's devcontainer
 * (image or Dockerfile), or a standard toolchain image for its stack.
 */
function resolveImage(base, stack, explicit, name) {
  if (explicit) return explicit;
  for (const f of ['.devcontainer/devcontainer.json', '.devcontainer.json']) {
    const p = path.join(base, f);
    if (!fs.existsSync(p)) continue;
    let dc;
    try { dc = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1')); } catch { continue; }
    if (dc.image) return dc.image;
    const df = dc.build?.dockerfile || dc.dockerFile;
    if (df) {
      const dfPath = path.resolve(path.dirname(p), df);
      const ctx = path.resolve(path.dirname(p), dc.build?.context || '.');
      const tag = `twinlab-${name.toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}:latest`;
      log(`🐳 building the devcontainer image (${path.relative(base, dfPath)})`);
      const r = spawnSync(dockerBin(), ['build', '-q', '-t', tag, '-f', dfPath, ctx], { stdio: ['ignore', 'ignore', 'pipe'] });
      if (r.status === 0) return tag;
      log(`! devcontainer build failed; falling back to a standard image: ${r.stderr.toString().slice(-300)}`);
    }
  }
  return STACK_IMAGES[stack.find((s) => STACK_IMAGES[s])] || 'ubuntu:24.04';
}

/** Install dependencies inside the copy. The only step with network access and writable package caches. */
export async function runSetup(lab) {
  const setupDir = path.join(lab.dir, 'setup');
  const wrap = makeWrap(lab, { writable: [lab.base, setupDir, ...cacheDirs()], online: true });
  const env = sandboxEnv(setupDir, lab.env, { setup: true, passEnv: lab.passEnv || [] });
  for (const cmd of lab.setup) {
    log(`⚙ setup: ${cmd}`);
    const r = await run(cmd, { cwd: lab.base, env, wrap, timeoutMs: 30 * 60_000 });
    fs.writeFileSync(path.join(lab.dir, 'setup.log'), `$ ${cmd}\n${r.stdout}\n${r.stderr}\n`, { flag: 'a' });
    if (r.code !== 0) {
      lab.setupFailed = { cmd, code: r.code, stderr: r.stderr.slice(-2000) };
      saveLab(lab);
      throw new Error(`Setup step failed (exit ${r.code}): ${cmd}\n${r.stderr.slice(-1500)}\nFix with: twinlab setup --cmd "<command>"  (log: ${path.join(lab.dir, 'setup.log')})`);
    }
  }
  delete lab.setupFailed;
  saveLab(lab);
}

/** Delete a lab and everything in it. Never touches the source. */
export function removeLab(name) {
  const dir = labPath(name);
  if (!fs.existsSync(path.join(dir, 'lab.json'))) throw new Error(`Lab "${name}" not found.`);
  rmrf(dir);
  if (fs.existsSync(currentFile()) && fs.readFileSync(currentFile(), 'utf8').trim() === name) rmrf(currentFile());
  return { removed: name };
}

/** Free disk: drop kept experiment copies and scratch folders; keep results, diffs and the baseline. */
export function cleanLab(lab, { all = false } = {}) {
  let n = 0;
  const runs = path.join(lab.dir, 'runs');
  if (fs.existsSync(runs)) {
    for (const id of fs.readdirSync(runs)) {
      const target = all ? path.join(runs, id) : path.join(runs, id, 'tree');
      if (fs.existsSync(target)) { rmrf(target); n++; }
      if (!all) for (const sub of ['home', 'tmp']) rmrf(path.join(runs, id, sub));
    }
  }
  for (const d of ['scratch', 'setup']) if (fs.existsSync(path.join(lab.dir, d))) { rmrf(path.join(lab.dir, d)); }
  if (all) { rmrf(path.join(lab.dir, 'sweeps')); rmrf(path.join(lab.dir, 'patches')); }
  return { lab: lab.name, cleaned: n, kept: all ? 'baseline only' : 'run results, diffs, sweeps, baseline' };
}

export function labInfo(lab) {
  return {
    name: lab.name, source: lab.source, kind: lab.kind, stack: lab.stack,
    isolation: isolationMode(lab.isolation), ...(lab.image ? { image: lab.image } : {}), online: lab.offline === false,
    setup: lab.setup, probes: lab.probes, env: lab.env, dir: lab.dir, excluded: lab.excluded || [],
    learned: fs.existsSync(path.join(lab.dir, 'baseline.json')),
    ...(lab.app ? { app: lab.app } : {}),
  };
}
