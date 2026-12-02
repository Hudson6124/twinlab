// Learning the baseline and running experiments in throwaway copies.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cloneTree, run, rid, writeJSON, readJSON, log, now, rmrf, pool, defaultConcurrency } from './util.js';
import { observe, summarize, compare, describe, snapshot, fileChanges } from './observe.js';
import { runContext, makeWrap, sandboxEnv, cacheDirs } from './sandbox.js';
import { reinstallCommands } from './detect.js';
import { checkRunId } from './lab.js';

const baselinePath = (lab) => path.join(lab.dir, 'baseline.json');
export const loadBaseline = (lab) => readJSON(baselinePath(lab));

/** Observe the untouched system several times to learn what it normally does and what is just noise. */
export async function learn(lab, { repeats = 3 } = {}) {
  if (!lab.probes.length) throw new Error('This lab has no probes. Add one: twinlab probe add <id> "<command>"');
  const obsList = [];
  for (let i = 0; i < repeats; i++) {
    const runDir = path.join(lab.dir, 'baseline', `r${i}`);
    rmrf(runDir);
    cloneTree(lab.base, path.join(runDir, 'tree'));
    log(`◎ baseline run ${i + 1}/${repeats}`);
    obsList.push(await observe(lab, path.join(runDir, 'tree'), runDir));
    if (i > 0) rmrf(runDir);
  }
  const base = { ...summarize(obsList), created: now(), probes: lab.probes.map((p) => p.id) };
  base.behavior = describe(lab, base);
  base.hints = [];
  if (lab.offline !== false) {
    const NET = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|getaddrinfo|fetch failed|Failed to fetch|socket hang up|EPERM[\s\S]{0,300}(connect|_http_client)|offline/i;
    for (const p of obsList[0].probes) {
      if (p.code !== 0 && NET.test(p.stdout + p.stderr)) base.hints.push(`"${p.id}" failed and its output mentions network access. Experiments are offline by default. If it needs the network, run: twinlab network on (then twinlab learn).`);
    }
  }
  const ENVY = /(missing|required|not set|undefined|must be set|is not defined)[^\n]{0,80}(environment variable|env var|\.env\b)|(environment variable|env var)[^\n]{0,80}(missing|required|not set|must be set)|KeyError: '[A-Z][A-Z0-9_]{2,}'/i;
  for (const p of obsList[0].probes) {
    const missing = p.code === 127 && /(?:^|[\s:])([\w.@/-]+): (?:command )?not found/m.exec(p.stdout + p.stderr);
    if (missing) base.hints.push(`"${p.id}" can't run: \`${missing[1]}\` is not installed on this machine. Install it, or change the probe with: twinlab probe add ${p.id} "<command>"`);
  }
  for (const p of obsList[0].probes) {
    if (p.code !== 0 && ENVY.test(p.stdout + p.stderr)) base.hints.push(`"${p.id}" failed and its output mentions a missing environment variable. .env files are never copied into a lab. Give it test values with: twinlab env NAME=value (then twinlab learn).`);
  }
  writeJSON(baselinePath(lab), base);
  return base;
}

async function ensureBaseline(lab) {
  const b = loadBaseline(lab);
  const ids = lab.probes.map((p) => p.id).join(',');
  if (b && (b.probes || []).join(',') === ids) return b;
  log('◎ no up-to-date baseline yet: learning it first');
  return learn(lab, { repeats: 2 });
}

/**
 * Change types:
 *  {type:'replace', path, find, replace, all?, regex?}   edit text in a file
 *  {type:'write', path, content}                        create/overwrite a file
 *  {type:'delete', path}                                remove a file or folder
 *  {type:'patch', diff | file}                          apply a unified diff
 *  {type:'env', vars:{K:V}}                             run probes with extra env vars
 *  {type:'run', cmd}                                    run a command in the copy before probing
 *  {type:'json', path, set:{"a.b": value}}              set keys in a JSON config file
 */
export async function applyChanges(lab, tree, runDir, changes) {
  const env = {};
  const inside = (p) => safePath(tree, p);
  let n = 0;
  for (const c of changes) {
    n++;
    switch (c.type) {
      case 'replace': {
        const f = inside(c.path);
        const src = fs.readFileSync(f, 'utf8');
        let out;
        if (c.regex) out = src.replace(new RegExp(c.find, c.all ? 'g' : ''), c.replace);
        else {
          if (!src.includes(c.find)) throw new Error(`replace: text not found in ${c.path}: ${JSON.stringify(c.find).slice(0, 120)}`);
          out = c.all ? src.split(c.find).join(c.replace) : src.replace(c.find, () => c.replace);
        }
        if (out === src) throw new Error(`replace: no change made in ${c.path}`);
        fs.writeFileSync(f, out);
        break;
      }
      case 'write': {
        const f = inside(c.path);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, c.content ?? '');
        break;
      }
      case 'delete': rmrf(inside(c.path)); break;
      case 'json': {
        const f = inside(c.path);
        const obj = JSON.parse(fs.readFileSync(f, 'utf8'));
        for (const [k, v] of Object.entries(c.set || {})) {
          const parts = k.split('.');
          let o = obj;
          for (const p of parts.slice(0, -1)) o = o[p] ??= {};
          o[parts.at(-1)] = v;
        }
        fs.writeFileSync(f, JSON.stringify(obj, null, 2) + '\n');
        break;
      }
      case 'patch': {
        const diff = c.diff ?? fs.readFileSync(path.resolve(c.file), 'utf8');
        const pf = path.join(runDir, `change-${n}.diff`);
        fs.writeFileSync(pf, diff.endsWith('\n') ? diff : diff + '\n');
        // Applied inside the sandbox: git apply also refuses to write through symlinks.
        // Container images often lack git, so docker labs apply patches with the host's sandbox instead.
        const { wrap, env: e } = runContext(lab.isolation === 'docker' ? { ...lab, isolation: 'auto' } : lab, runDir);
        const r = await run(`git apply --whitespace=nowarn "${pf}"`, { cwd: tree, env: e, wrap });
        if (r.code !== 0) throw new Error(`patch did not apply: ${r.stderr.slice(0, 600)}`);
        break;
      }
      case 'env': Object.assign(env, c.vars || {}); break;
      case 'run': {
        const { wrap, env: e } = runContext(lab, runDir, env);
        const r = await run(c.cmd, { cwd: tree, env: e, wrap });
        if (r.code !== 0) throw new Error(`run step exited ${r.code}: ${c.cmd}\n${r.stderr.slice(-800)}`);
        break;
      }
      default: throw new Error(`Unknown change type: ${c.type}`);
    }
  }
  return env;
}

/**
 * Resolve a change's path inside the copy. Refuses absolute paths, "..", and any path that passes
 * through a symlink, so a change can never land outside the copy.
 */
export function safePath(tree, p) {
  if (typeof p !== 'string' || !p || path.isAbsolute(p)) throw new Error(`Change paths must be relative to the project: ${p}`);
  const root = path.resolve(tree);
  const abs = path.resolve(root, p);
  if (!abs.startsWith(root + path.sep)) throw new Error(`Path escapes the sandbox copy: ${p}`);
  let cur = root;
  for (const part of path.relative(root, abs).split(path.sep)) {
    cur = path.join(cur, part);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) throw new Error(`Refusing to change ${p}: it goes through a symlink (${path.relative(root, cur)}).`);
  }
  return abs;
}

/** Unified diff of what the changes did to the files (git-apply compatible, -p1). */
export function treeDiff(baseDir, tree) {
  const a = snapshot(baseDir), b = snapshot(tree);
  const isLink = (m, p) => String(m.get(p) || '').startsWith('link:');
  const changed = Object.keys(fileChanges(a, b, tree)).filter((p) => {
    if (!a.has(p) || !b.has(p)) return true;
    if (isLink(a, p) || isLink(b, p)) return a.get(p) !== b.get(p);
    const x = fs.readFileSync(path.join(baseDir, p)), y = fs.readFileSync(path.join(tree, p));
    return !x.equals(y);
  }).sort();
  let out = '';
  for (const p of changed) {
    const inA = a.has(p), inB = b.has(p);
    if (isLink(a, p) || isLink(b, p)) { out += `# symlink changed (not included): ${p}\n`; continue; }
    const r = spawnSync('diff', ['-u',
      '--label', inA ? `a/${p}` : '/dev/null', '--label', inB ? `b/${p}` : '/dev/null',
      inA ? path.join(baseDir, p) : '/dev/null', inB ? path.join(tree, p) : '/dev/null']);
    const txt = r.stdout.toString();
    if (/^Binary files/m.test(txt)) { out += `# binary file changed (not included): ${p}\n`; continue; }
    out += `diff --git a/${p} b/${p}\n` + (inA ? '' : 'new file mode 100644\n') + (inB ? '' : 'deleted file mode 100644\n') + txt;
  }
  return { files: changed, diff: out };
}

/** The change touched dependency manifests: install them in this copy (network on, caches writable), like setup. */
async function reinstall(lab, tree, rd, cmds) {
  const wrap = makeWrap(lab, { writable: [rd, ...cacheDirs()], online: true });
  const env = sandboxEnv(path.join(rd, 'deps'), lab.env, { setup: true, passEnv: lab.passEnv || [] });
  for (const cmd of cmds) {
    log(`⚙ dependencies changed: ${cmd}`);
    const r = await run(cmd, { cwd: tree, env, wrap, timeoutMs: 30 * 60_000 });
    fs.writeFileSync(path.join(rd, 'deps.log'), `$ ${cmd}\n${r.stdout}\n${r.stderr}\n`, { flag: 'a' });
    if (r.code !== 0) throw new Error(`The change edits dependencies, and installing them failed (exit ${r.code}): ${cmd}\n${r.stderr.slice(-1200)}`);
  }
}

/** Apply changes to fresh copies, observe, and report every outcome that moved. */
export async function runExperiment(lab, { name, changes = [], repeats = 1, keepTree = true, timing = true, kind = 'experiment' } = {}) {
  const base = await ensureBaseline(lab);
  const id = rid('x');
  const runDir = path.join(lab.dir, 'runs', id);
  const record = { id, kind, name: name || describeChanges(changes), changes, created: now(), repeats };
  const obsList = [];
  try {
    for (let i = 0; i < repeats; i++) {
      const rd = i === 0 ? runDir : path.join(runDir, `repeat-${i}`);
      const tree = path.join(rd, 'tree');
      cloneTree(lab.base, tree);
      const env = await applyChanges(lab, tree, rd, changes);
      if (i === 0) {
        const d = treeDiff(lab.base, tree);
        record.filesChanged = d.files;
        fs.writeFileSync(path.join(runDir, 'change.diff'), d.diff);
        record.env = env;
        record.reinstalled = reinstallCommands(tree, d.files);
      }
      if (record.reinstalled.length) await reinstall(lab, tree, rd, record.reinstalled);
      obsList.push(await observe(lab, tree, rd, { env }));
      if (i > 0) rmrf(rd);
    }
    record.status = 'ok';
    record.effects = compare(base, obsList, { timing });
    record.observations = obsList[0].probes.map(({ id, cmd, code, ms, timedOut, stdout, stderr }) => ({ id, cmd, code, ms, timedOut, stdout, stderr }));
  } catch (e) {
    record.status = 'apply-failed';
    record.error = String(e.message || e);
    record.effects = [];
  }
  if (!keepTree) rmrf(path.join(runDir, 'tree'));
  writeJSON(path.join(runDir, 'run.json'), record);
  return record;
}

export function describeChanges(changes) {
  return changes.map((c) => {
    switch (c.type) {
      case 'env': return Object.entries(c.vars).map(([k, v]) => `${k}=${v}`).join(' ');
      case 'replace': return `${c.path}: ${String(c.find).slice(0, 30)} → ${String(c.replace).slice(0, 30)}`;
      case 'json': return `${c.path}: ${Object.entries(c.set).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}`;
      case 'write': return `write ${c.path}`;
      case 'delete': return `delete ${c.path}`;
      case 'patch': return c.file ? `patch ${path.basename(c.file)}` : 'patch';
      case 'run': return `run: ${c.cmd}`;
      default: return c.type;
    }
  }).join(' + ') || 'no change (control)';
}

/** Run an arbitrary command in a fresh copy (or an existing run's copy) and report output + file writes. */
export async function execIn(lab, cmd, { runId, timeoutSec = 300 } = {}) {
  let tree, runDir;
  if (runId) {
    runDir = path.join(lab.dir, 'runs', checkRunId(runId));
    tree = path.join(runDir, 'tree');
    if (!fs.existsSync(tree)) throw new Error(`Run ${runId} has no kept copy.`);
  } else {
    runDir = path.join(lab.dir, 'scratch', rid('e'));
    tree = path.join(runDir, 'tree');
    cloneTree(lab.base, tree);
  }
  const before = snapshot(tree);
  const { wrap, env } = runContext(lab, runDir);
  const r = await run(cmd, { cwd: tree, env, wrap, timeoutMs: timeoutSec * 1000 });
  const files = fileChanges(before, snapshot(tree), tree);
  if (!runId) rmrf(runDir);
  return { code: r.code, timedOut: r.timedOut, ms: r.ms, stdout: r.stdout.slice(-20000), stderr: r.stderr.slice(-8000), filesWritten: files };
}

export function listRuns(lab) {
  const d = path.join(lab.dir, 'runs');
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d).map((id) => readJSON(path.join(d, id, 'run.json'))).filter(Boolean)
    .sort((a, b) => a.created.localeCompare(b.created));
}

export function loadRun(lab, id) {
  const r = readJSON(path.join(lab.dir, 'runs', checkRunId(id), 'run.json'));
  if (!r) throw new Error(`No run "${id}" in lab ${lab.name}.`);
  r.diffPath = path.join(lab.dir, 'runs', id, 'change.diff');
  return r;
}

/** Make a winning experiment real: write its patch, and apply it to the source only when asked. */
export function promote(lab, id, { apply = false, out } = {}) {
  const r = loadRun(lab, id);
  const diff = fs.existsSync(r.diffPath) ? fs.readFileSync(r.diffPath, 'utf8') : '';
  const envNote = r.env && Object.keys(r.env).length ? `Environment settings are not files; set these yourself: ${Object.entries(r.env).map(([k, v]) => `${k}=${v}`).join(' ')}` : null;
  const outPath = path.resolve(out || path.join(lab.dir, 'patches', `${lab.name}-${id}.diff`));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  if (diff) fs.writeFileSync(outPath, diff);
  const result = { run: id, name: r.name, files: r.filesChanged || [], patch: diff ? outPath : null, envNote, applied: false };
  if (apply) {
    if (lab.kind !== 'dir') throw new Error(`--apply only works for labs made from a local folder (this one is "${lab.kind}"). Use the patch file.`);
    if (!diff) throw new Error('Nothing to apply: this experiment changed no files.');
    const check = spawnSync('git', ['apply', '--check', outPath], { cwd: lab.source });
    if (check.status !== 0) throw new Error(`The real source has drifted; the patch no longer applies cleanly:\n${check.stderr}`);
    const r2 = spawnSync('git', ['apply', outPath], { cwd: lab.source });
    if (r2.status !== 0) throw new Error(`git apply failed: ${r2.stderr}`);
    result.applied = true;
  }
  return result;
}

export { pool, defaultConcurrency };
