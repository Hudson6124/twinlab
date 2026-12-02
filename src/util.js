import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
export const now = () => new Date().toISOString();
export const rid = (prefix) =>
  `${prefix}-${Date.now().toString(36).slice(-5)}${crypto.randomBytes(2).toString('hex')}`;

export function readJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}
export function writeJSON(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2));
}
export function twinHome() {
  return process.env.TWINLAB_HOME || path.join(os.homedir(), '.twinlab');
}
export function which(bin) {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${bin}`]);
  return r.status === 0 ? r.stdout.toString().trim() : null;
}
export function real(p) {
  try { return fs.realpathSync(p); } catch { return p; }
}
export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

// All progress output goes to stderr so stdout stays clean (and MCP stdio stays valid).
let quiet = false;
export const setQuiet = (q) => { quiet = q; };
export const log = (...a) => { if (!quiet) process.stderr.write(a.join(' ') + '\n'); };

/** Copy a tree cheaply: APFS clone on macOS, reflink on Linux, plain copy otherwise. */
export function cloneTree(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  rmrf(dst);
  const r = process.platform === 'darwin'
    ? spawnSync('cp', ['-cR', src, dst])
    : spawnSync('cp', ['-a', '--reflink=auto', src, dst]);
  if (r.status === 0) return;
  rmrf(dst);
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
}

const CAP = 4 * 1024 * 1024;
/** Run a shell command; never throws. */
export function run(cmd, { cwd, env, timeoutMs = 300_000, wrap } = {}) {
  return new Promise((resolve) => {
    const [file, args] = wrap ? wrap(cmd, { cwd, env }) : ['/bin/sh', ['-c', cmd]];
    const t0 = Date.now();
    let child;
    try {
      child = spawn(file, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ code: 127, stdout: '', stderr: String(e), ms: 0, timedOut: false });
    }
    const out = [], err = [];
    let outLen = 0, errLen = 0, timedOut = false;
    child.stdout.on('data', (d) => { if (outLen < CAP) { out.push(d); outLen += d.length; } });
    child.stderr.on('data', (d) => { if (errLen < CAP) { err.push(d); errLen += d.length; } });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: String(e), ms: Date.now() - t0, timedOut });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        code: code ?? (signal ? 128 : -1),
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        ms: Date.now() - t0,
        timedOut,
      });
    });
  });
}

export async function pool(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); }
  });
  await Promise.all(workers);
  return res;
}

export const tail = (s, n = 6000) => (s.length > n ? '…' + s.slice(-n) : s);
export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
export const defaultConcurrency = () => Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
