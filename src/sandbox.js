// Process isolation for everything TwinLab runs.
//  - macOS: Seatbelt (sandbox-exec). Writes only inside the run's own folder; reads of keys, credentials,
//    app data and .env files denied; outbound network blocked unless the lab is online.
//  - Linux: bubblewrap (bwrap). Read-only root, run folder writable, secret folders hidden, --unshare-net offline.
//  - Otherwise: runs unconfined (HOME/TMPDIR/env still scrubbed) and says so.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { which, real } from './util.js';

export function isolationMode(pref = 'auto') {
  if (pref === 'none') return 'none';
  if (pref === 'docker') return 'docker';
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) return 'seatbelt';
  if (process.platform === 'linux' && which('bwrap')) return 'bwrap';
  return 'none';
}

/** Folders and files under $HOME that experiments may never read. */
export const SECRET_DIRS = ['.ssh', '.aws', '.azure', '.gnupg', '.kube', '.docker', '.config/gcloud', '.config/gh',
  '.config/op', '.config/hub', '.password-store', '.claude', '.codex', 'Library/Keychains', 'Library/Application Support',
  'Library/Cookies', 'Library/Mail', 'Library/Messages', 'Library/Safari', 'Library/Group Containers'];
export const SECRET_FILES = ['.netrc', '.npmrc', '.pypirc', '.git-credentials', '.gitconfig', '.zsh_history',
  '.bash_history', '.python_history', '.node_repl_history', '.yarnrc', '.terraformrc', '.vault-token'];

/** Package caches: writable only while installing dependencies (setup), read-only during experiments. */
export function cacheDirs() {
  const h = os.homedir();
  return [
    path.join(h, '.npm'), path.join(h, '.cache'), path.join(h, 'Library', 'Caches'),
    process.env.CARGO_HOME || path.join(h, '.cargo'), process.env.RUSTUP_HOME || path.join(h, '.rustup'),
    process.env.GOPATH || path.join(h, 'go'), path.join(h, '.pnpm-store'), path.join(h, '.bun'), path.join(h, '.yarn'),
    path.join(h, '.m2'), path.join(h, '.gradle'), path.join(h, '.nuget'), path.join(h, '.hex'), path.join(h, '.mix'), path.join(h, '.gem'),
    path.join(h, '.pub-cache'), path.join(h, '.stack'), path.join(h, '.cabal'), path.join(h, '.ivy2'), path.join(h, '.sbt'), path.join(h, '.deno'),
  ];
}

const q = (p) => '"' + p.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';

/**
 * Returns wrap(cmd) => [file, args] for util.run.
 * writable: the only folders the command may write to (normally just the run's own folder).
 * online:   allow outbound network (setup installs; labs created with --online).
 */
export function makeWrap(lab, { writable = [], online = false } = {}) {
  const hidden = hiddenPaths(lab);
  const mode = isolationMode(lab.isolation);
  const h = os.homedir();
  const w = [...new Set(writable.filter((p) => fs.existsSync(p)).map(real))];
  const secretDirs = SECRET_DIRS.map((d) => path.join(h, d)).filter((p) => fs.existsSync(p)).map(real);
  const secretFiles = SECRET_FILES.map((f) => path.join(h, f)).filter((p) => fs.existsSync(p)).map(real);
  if (mode === 'docker') return dockerWrap(lab, { writable: w, online });
  if (mode === 'seatbelt') {
    const profile = [
      '(version 1)',
      '(allow default)',
      ...(secretDirs.length || secretFiles.length || hidden.length ? [`(deny file-read* ${[...secretDirs.map((p) => `(subpath ${q(p)})`), ...secretFiles.map((p) => `(literal ${q(p)})`), ...hidden.map((p) => `(subpath ${q(p)})`)].join(' ')})`] : []),
      '(deny file-read* (regex #"/\\.env(\\.[^/]*)?$"))',
      '(allow file-read* (regex #"/\\.env\\.(example|sample|template|defaults|dist)$"))',
      '(deny file-write*)',
      `(allow file-write* ${w.map((p) => `(subpath ${q(p)})`).join(' ')} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/(fd/|ttys)"))`,
      ...(online ? [] : [
        '(deny network-outbound (remote ip))',
        '(allow network-outbound (remote ip "localhost:*"))',
      ]),
    ].join('\n');
    return (cmd) => ['/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', cmd]];
  }
  if (mode === 'bwrap') {
    const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--die-with-parent'];
    for (const d of [...secretDirs, ...hidden]) args.push('--tmpfs', d);
    for (const f of secretFiles) args.push('--ro-bind', '/dev/null', f);
    for (const p of w) args.push('--bind', p, p);
    if (!online) args.push('--unshare-net');
    return (cmd) => ['bwrap', [...args, '/bin/sh', '-c', cmd]];
  }
  return (cmd) => ['/bin/sh', ['-c', cmd]];
}

// ---------------------------------------------------------------- Docker / Podman
// Every command runs in a throwaway container from the project's own toolchain image. Only the run folder
// (and, during setup, the lab copy) is mounted, at the same path as on the host, so nothing else on the
// machine is visible at all. Works on Windows and on Linux without bubblewrap.

export function dockerBin() { return which('docker') ? 'docker' : which('podman') ? 'podman' : null; }

/** Default toolchain image per stack, used when the project has no devcontainer or Dockerfile. */
export const STACK_IMAGES = {
  node: 'node:22', python: 'python:3.12', go: 'golang:1.23', rust: 'rust:1', java: 'maven:3-eclipse-temurin-21',
  scala: 'sbtscala/scala-sbt:eclipse-temurin-21.0.5_11_1.10.7_3.6.2', ruby: 'ruby:3.3', php: 'composer:2',
  dotnet: 'mcr.microsoft.com/dotnet/sdk:8.0', elixir: 'elixir:1.17', deno: 'denoland/deno:latest', dart: 'dart:stable',
  r: 'rocker/r-ver:4', swift: 'swift:6.0', haskell: 'haskell:9', clojure: 'clojure:latest', 'c/c++': 'gcc:14',
};

/** Env vars the docker CLI itself needs (they are not forwarded into the container). */
const DOCKER_CLI_ENV = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY', 'CONTAINER_HOST'];
const SELF_DIR = path.dirname(new URL(import.meta.url).pathname);

export function dockerArgs(lab, cmd, { cwd, env = {}, writable = [], online = false, uid, gid } = {}) {
  const args = ['run', '--rm', '--init', '--network', online ? 'bridge' : 'none', '--entrypoint', '/bin/sh'];
  if (uid !== undefined) args.push('--user', `${uid}:${gid}`);
  for (const p of writable) args.push('-v', `${p}:${p}`);
  args.push('-v', `${SELF_DIR}:${SELF_DIR}:ro`); // TwinLab's own helpers (http probes)
  if (cwd) args.push('-w', cwd);
  const inside = (v) => writable.some((p) => v === p || v.startsWith(p + '/'));
  for (const [k, v] of Object.entries(env)) {
    if (DOCKER_CLI_ENV.includes(k) || k === 'PATH' || k.startsWith('DOCKER_')) continue;
    if (typeof v === 'string' && v.startsWith('/') && !inside(v)) continue; // host paths (caches, JAVA_HOME…) mean nothing in the image
    args.push('-e', k); // value comes from the docker CLI's own environment, so it never shows up in `ps`
  }
  args.push(lab.image || 'node:22', '-c', cmd);
  return args;
}

function dockerWrap(lab, { writable, online }) {
  const bin = dockerBin() || 'docker';
  const uid = process.getuid?.(), gid = process.getgid?.();
  return (cmd, { cwd, env } = {}) => {
    const args = dockerArgs(lab, cmd, { cwd, env, writable, online, uid, gid });
    // The CLI needs the real docker config/socket; the container gets only the scrubbed env.
    if (env) {
      env.DOCKER_CONFIG ||= process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker');
      for (const k of DOCKER_CLI_ENV) if (process.env[k] && !env[k]) env[k] = process.env[k];
    }
    return [bin, args];
  };
}

/** The original project folder: experiments work on the copy and never need to read the real one. */
function hiddenPaths(lab) {
  if (lab.kind !== 'dir' || !lab.source || !fs.existsSync(lab.source)) return [];
  const src = real(lab.source), labDir = real(lab.dir);
  if (labDir === src || labDir.startsWith(src + path.sep) || src.startsWith(labDir + path.sep)) return [];
  return [src];
}

/** Variables passed through from the user's environment. Everything else (tokens, keys…) is dropped. */
const PASS_ENV = ['PATH', 'LANG', 'LANGUAGE', 'TERM', 'SHELL', 'USER', 'LOGNAME', 'TZ', 'COLORTERM', 'JAVA_HOME',
  'GOROOT', 'PYENV_ROOT', 'NVM_DIR', 'NVM_BIN', 'VOLTA_HOME', 'ASDF_DIR', 'ASDF_DATA_DIR', 'SDKROOT', 'DEVELOPER_DIR'];

/**
 * Environment for a sandboxed run: allowlisted variables only, private HOME/TMPDIR.
 * setup=true points package managers at the shared caches (installs); otherwise caches live in the run.
 */
export function sandboxEnv(runDir, extra = {}, { setup = false, passEnv = [] } = {}) {
  const h = os.homedir();
  const home = path.join(runDir, 'home');
  const tmp = path.join(runDir, 'tmp');
  for (const d of [home, tmp, path.join(home, '.config'), path.join(home, '.cache')]) fs.mkdirSync(d, { recursive: true });
  const base = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (PASS_ENV.includes(k) || k.startsWith('LC_') || passEnv.includes(k)) base[k] = v;
  }
  return {
    ...base,
    HOME: home,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    npm_config_cache: setup ? path.join(h, '.npm') : path.join(home, '.npm'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    PIP_CACHE_DIR: setup ? path.join(h, 'Library', 'Caches', 'pip') : path.join(home, '.cache', 'pip'),
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    CARGO_HOME: process.env.CARGO_HOME || path.join(h, '.cargo'),
    RUSTUP_HOME: process.env.RUSTUP_HOME || path.join(h, '.rustup'),
    GOPATH: process.env.GOPATH || path.join(h, 'go'),
    GOFLAGS: setup ? (process.env.GOFLAGS || '') : '-mod=mod',
    NEXT_TELEMETRY_DISABLED: '1',
    CI: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TWINLAB: '1',
    ...extra,
  };
}

/** What an experiment may write: its own run folder (plus cargo's lock files for Rust labs). */
export function runWritable(lab, runDir) {
  const extra = (lab.stack || []).includes('rust') ? [process.env.CARGO_HOME || path.join(os.homedir(), '.cargo')] : [];
  return [runDir, ...extra];
}

/** Commands run in a lab: wrap + env for one run folder. */
export function runContext(lab, runDir, extraEnv = {}) {
  const stackEnv = {};
  if ((lab.stack || []).includes('python')) {
    const ub = pythonUserBase();
    if (ub) stackEnv.PYTHONUSERBASE = ub; // keep `pip install --user` tools visible despite the private HOME (read-only)
  }
  if ((lab.stack || []).includes('rust')) stackEnv.CARGO_NET_OFFLINE = lab.offline === false ? 'false' : 'true';
  return {
    wrap: makeWrap(lab, { writable: runWritable(lab, runDir), online: lab.offline === false }),
    env: sandboxEnv(runDir, { ...stackEnv, ...(lab.env || {}), ...extraEnv }, { passEnv: lab.passEnv || [] }),
  };
}

let userBase;
function pythonUserBase() {
  if (userBase !== undefined) return userBase;
  if (process.env.PYTHONUSERBASE) return (userBase = process.env.PYTHONUSERBASE);
  const r = spawnSync('python3', ['-c', 'import site; print(site.getuserbase())'], { encoding: 'utf8', timeout: 10000 });
  return (userBase = r.status === 0 ? r.stdout.trim() : null);
}
