// `twinlab doctor`: before (or after) creating a lab, say what will get in the way and how to fix it.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { detect } from './detect.js';
import { ciCommands } from './ci.js';
import { isolationMode, dockerBin } from './sandbox.js';
import { which, readJSON } from './util.js';

const SHELL_WORDS = new Set(['cd', 'for', 'do', 'done', 'if', 'then', 'fi', 'else', 'while', 'case', 'esac', 'export', 'set', 'echo', 'true', 'false', 'test', '[', 'exit', 'timeout', 'env', 'fail=0', 'node_modules']);

/** Programs a shell command needs: the first word of each simple command. */
export function programsIn(cmd) {
  const out = new Set();
  for (const part of cmd.split(/&&|\|\||;|\||\n|\bdo\b|\bthen\b/)) {
    const w = part.trim().replace(/^([A-Z_][A-Z0-9_]*=\S*\s+)+/, '').split(/\s+/)[0];
    if (!w || SHELL_WORDS.has(w) || /^[[$({"'-]|=/.test(w)) continue;
    out.add(w);
  }
  return [...out];
}

function parseEnvFile(text) {
  const vars = {};
  for (const l of text.split('\n')) {
    const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) vars[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2').replace(/\s+#.*$/, '');
  }
  return vars;
}

/** Variables an example env file documents (.env.example/.sample/.template), with their example values. */
export function exampleEnv(dir) {
  for (const f of ['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.defaults']) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) return { file: f, vars: parseEnvFile(fs.readFileSync(p, 'utf8')) };
  }
  return null;
}

/** Diagnose a folder (or a lab's copy). Returns [{level: ok|warn|fail, topic, message, fix?}] */
export function doctor(dir, lab = null) {
  const items = [];
  const add = (level, topic, message, fix) => items.push({ level, topic, message, ...(fix ? { fix } : {}) });
  const has = (f) => fs.existsSync(path.join(dir, f));

  // Sandbox
  const mode = lab ? isolationMode(lab.isolation) : isolationMode();
  const docker = dockerBin();
  if (mode === 'seatbelt') add('ok', 'sandbox', 'macOS Seatbelt: experiments can only write their own folder; keys and .env files are unreadable; network off.');
  else if (mode === 'bwrap') add('ok', 'sandbox', 'bubblewrap: read-only system, private run folder, secrets hidden, network off.');
  else if (mode === 'docker') add(docker ? 'ok' : 'fail', 'sandbox', docker ? `container (${lab?.image || 'image chosen at init'}): only the run folder is visible.` : 'Docker mode, but docker/podman is not installed.');
  else add('warn', 'sandbox', 'No sandbox on this system: commands would run unconfined (private HOME and scrubbed env only).', docker ? 'Use containers: twinlab init <src> --docker' : process.platform === 'linux' ? 'Install bubblewrap (apt install bubblewrap) or Docker.' : 'Install Docker and use --docker.');

  // What would be observed
  const found = lab ? { stack: lab.stack, setup: lab.setup, probes: lab.probes } : detect(dir);
  const ci = ciCommands(dir);
  if (found.probes.length) {
    const kinds = found.fallback ? 'syntax checks only' : found.probes.map((p) => p.id).join(', ');
    add(found.fallback ? 'warn' : 'ok', 'checks', `${found.stack.join(' + ') || 'unknown stack'}: ${kinds}${found.fromCi ? ` (from ${found.fromCi.join(', ')})` : ''}${found.subprojects ? ` in ${found.subprojects.join(', ')}` : ''}`,
      found.fallback ? 'Add a real check: twinlab suggest, then twinlab probe add <id> "<command>" (an HTTP check: --serve "npm start" --http /)' : undefined);
  } else add('fail', 'checks', 'Nothing to observe was found (no tests, build, CI config or known project files).', 'Add one: twinlab probe add <id> "<command>"');
  if (ci.files.length && !found.fromCi) add('ok', 'ci', `CI config found (${ci.files.join(', ')}); its steps are available via twinlab suggest.`);

  // Tools
  const missing = new Map();
  for (const cmd of [...found.setup, ...found.probes.map((p) => p.serve || p.cmd || '')]) {
    for (const prog of programsIn(cmd)) {
      if (prog.includes('/')) continue; // project-relative (./gradlew, .venv/bin/python, node_modules/.bin/x): created by setup
      if (!which(prog)) missing.set(prog, cmd);
    }
  }
  if (mode !== 'docker') {
    for (const [prog, cmd] of missing) add('fail', 'tools', `\`${prog}\` is not installed (needed for: ${cmd.split('\n')[0].slice(0, 70)})`, docker ? `Install it, or run in the project's toolchain image: --docker` : `Install ${prog}`);
    if (!missing.size && found.probes.length) add('ok', 'tools', 'Every command the checks need is installed.');
  }

  // Versions
  const pkg = readJSON(path.join(dir, 'package.json'), null);
  const want = pkg?.engines?.node;
  if (want) {
    const major = Number(process.versions.node.split('.')[0]);
    const min = Number((want.match(/(\d+)/) || [])[1]);
    if (min && major < min) add('warn', 'versions', `package.json wants Node ${want}; this machine has ${process.versions.node}.`);
  }
  const pyv = has('.python-version') ? fs.readFileSync(path.join(dir, '.python-version'), 'utf8').trim() : '';
  if (pyv && which('python3')) {
    const have = spawnSync('python3', ['-c', 'import sys;print("%d.%d"%sys.version_info[:2])'], { encoding: 'utf8' }).stdout.trim();
    if (have && !pyv.startsWith(have)) add('warn', 'versions', `.python-version asks for ${pyv}; python3 here is ${have}.`);
  }

  // Environment variables
  const ex = exampleEnv(dir);
  const realEnv = ['.env', '.env.local', '.env.development'].filter(has);
  if (ex) {
    const keys = Object.keys(ex.vars);
    const set = Object.keys(lab?.env || {});
    const unset = keys.filter((k) => !set.includes(k));
    if (unset.length) add('warn', 'env', `${ex.file} lists ${keys.length} variable(s) the app may need: ${unset.slice(0, 8).join(', ')}${unset.length > 8 ? '…' : ''}. .env files are never copied into a lab.`, 'Use the example values: twinlab env --from-example (or set test values: twinlab env NAME=value)');
    else add('ok', 'env', `Every variable in ${ex.file} has a lab value.`);
  } else if (realEnv.length) add('warn', 'env', `${realEnv.join(', ')} won't be copied. If the app needs those variables, give it test values.`, 'twinlab env NAME=value');

  // Network
  const netHints = [];
  const grep = (re, files) => files.some((f) => { try { return re.test(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return false; } });
  if (pkg && grep(/next\/font\/google/, ['app/layout.tsx', 'app/layout.js', 'src/app/layout.tsx', 'src/app/layout.js', 'pages/_app.tsx', 'pages/_app.js'])) netHints.push('Next.js downloads Google Fonts during build');
  if (pkg?.dependencies?.prisma || pkg?.devDependencies?.prisma) netHints.push('Prisma may download engines');
  if (pkg?.devDependencies?.['@playwright/test'] || pkg?.devDependencies?.puppeteer) netHints.push('browser tests may need downloaded browsers');
  if (netHints.length && !(lab && lab.offline === false)) add('warn', 'network', `${netHints.join('; ')}. Experiments are offline by default.`, 'If the build fails offline: twinlab network on');

  // Services
  const services = [];
  if (has('docker-compose.yml') || has('docker-compose.yaml') || has('compose.yml') || has('compose.yaml')) services.push('docker compose services');
  if (ex && Object.keys(ex.vars).some((k) => /DATABASE_URL|POSTGRES|MYSQL|MONGO|REDIS/i.test(k))) services.push('a database');
  if (services.length) add('warn', 'services', `The app seems to use ${services.join(' and ')}. Labs don't start those; tests that need them will fail the same way in every run.`, 'Point the variables at a throwaway local instance (twinlab env DATABASE_URL=…) or a file-based stand-in.');

  return items;
}
