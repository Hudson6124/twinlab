// One set of operations shared by the CLI and the MCP server.
import fs from 'node:fs';
import path from 'node:path';
import { initLab, loadLab, saveLab, listLabs, labInfo, runSetup, useLab, removeLab, cleanLab, checkRunId } from './lab.js';
import { learn, runExperiment, execIn, listRuns, loadRun, promote, loadBaseline } from './experiment.js';
import { sweep, bisect } from './discover.js';
import { writeReport } from './report.js';
import { check, markdown } from './check.js';
import { suggestCommands } from './ci.js';
import { doctor, exampleEnv } from './doctor.js';

export const CHANGE_DOC = `A change is one of:
  {"type":"replace","path":"src/a.js","find":"old text","replace":"new text","all":false,"regex":false}
  {"type":"json","path":"config.json","set":{"limits.max":5}}
  {"type":"write","path":"file","content":"..."}
  {"type":"delete","path":"file-or-dir"}
  {"type":"patch","diff":"<unified diff>"}            (or "file": "path/to.diff" on the CLI)
  {"type":"env","vars":{"KEY":"value"}}               (probes run with these env vars)
  {"type":"run","cmd":"shell command"}               (run in the copy before probing)
Paths are relative to the project root. Nothing touches the real source.`;

const slimRun = (r) => ({
  run: r.id, name: r.name, status: r.status, error: r.error,
  filesChanged: r.filesChanged, reinstalled: r.reinstalled?.length ? r.reinstalled : undefined, effects: r.effects,
  observations: r.observations?.map((o) => ({ id: o.id, exit: o.code, ms: o.ms, timedOut: o.timedOut, stdoutTail: o.stdout?.slice(-1500), stderrTail: o.stderr?.slice(-800) })),
});

export const ops = {
  async init({ source, name, probes, setup, online, force, isolation, image, noSetup, env, passEnv, onlyProbes, ref, exclude, gitignore }) {
    if (typeof source !== 'string' || !source) throw new Error('source is required');
    const lab = await initLab(source, { name, probes, setup, online, force, isolation, image, noSetup, env, passEnv, onlyProbes, ref, exclude, gitignore });
    const info = labInfo(lab);
    return { ...info, next: info.probes.length ? 'Run learn to record baseline behavior.' : 'No probes were detected. Add some (e.g. a test command, a CLI invocation) before learning.' };
  },
  list() { return listLabs(); },
  use({ lab }) { loadLab(lab); useLab(lab); return { using: lab }; },
  info({ lab }) {
    const l = loadLab(lab);
    const b = loadBaseline(l);
    return { ...labInfo(l), behavior: b?.behavior, experiments: listRuns(l).filter((r) => r.kind === 'experiment').length };
  },
  async setProbes({ lab, add = [], remove = [], replace = false }) {
    const l = loadLab(lab);
    if (replace) l.probes = [];
    l.probes = l.probes.filter((p) => !remove.includes(p.id) && !add.some((a) => a.id === p.id));
    l.probes.push(...add);
    saveLab(l);
    return { probes: l.probes, note: 'Probes changed: run learn again so experiments compare against the right baseline.' };
  },
  async setup({ lab, cmd }) {
    const l = loadLab(lab);
    if (cmd) l.setup = Array.isArray(cmd) ? cmd : [cmd];
    saveLab(l);
    await runSetup(l);
    return { ok: true, setup: l.setup };
  },
  async learn({ lab, repeats = 3 }) {
    const l = loadLab(lab);
    const b = await learn(l, { repeats });
    return { behavior: b.behavior, outcomes: Object.keys(b.values).length, noisy: Object.keys(b.noisy), hints: b.hints };
  },
  async experiment({ lab, name, changes, repeats = 1 }) {
    const l = loadLab(lab);
    if (!Array.isArray(changes)) throw new Error('changes must be an array.\n' + CHANGE_DOC);
    return slimRun(await runExperiment(l, { name, changes, repeats }));
  },
  async sweep({ lab, factors, pairs = 'auto', repeats = 1, concurrency }) {
    const l = loadLab(lab);
    const s = await sweep(l, { factors, pairs, repeats, ...(concurrency ? { concurrency } : {}) });
    return {
      sweep: s.id,
      causes: s.causes.map((c) => ({ factor: c.factor, status: c.status, error: c.error, effects: c.effects.filter((e) => !e.key.endsWith('› output')).map((e) => `${e.key}: ${e.before} → ${e.after}`) })),
      interactions: s.interactions.map((i) => ({ factors: i.factors, emergent: i.emergent.map((e) => `${e.key}: ${e.before} → ${e.after} (${e.note})`), masked: i.masked.map((e) => `${e.key} (${e.note})`) })),
    };
  },
  async bisect({ lab, diff, file, outcome, repeats = 1 }) {
    const l = loadLab(lab);
    const text = diff ?? fs.readFileSync(path.resolve(file), 'utf8');
    return bisect(l, { diff: text, outcome, repeats });
  },
  async exec({ lab, cmd, run, timeout }) {
    const l = loadLab(lab);
    return execIn(l, cmd, { runId: run, timeoutSec: timeout || 300 });
  },
  read({ lab, path: p = '.', run }) {
    const l = loadLab(lab);
    const root = fs.realpathSync(run ? path.join(l.dir, 'runs', checkRunId(run), 'tree') : l.base);
    const abs = fs.realpathSync(path.resolve(root, p));
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('Path escapes the lab (symlinks are not followed out of the copy).');
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      return { dir: p, entries: fs.readdirSync(abs, { withFileTypes: true }).filter((e) => !['.git', 'node_modules', '.venv'].includes(e.name)).map((e) => e.name + (e.isDirectory() ? '/' : '')).sort() };
    }
    const buf = fs.readFileSync(abs);
    return { path: p, bytes: st.size, content: buf.subarray(0, 200_000).toString('utf8') };
  },
  runs({ lab }) {
    return listRuns(loadLab(lab)).map((r) => ({ run: r.id, kind: r.kind, name: r.name, status: r.status, effects: r.effects?.length ?? 0, created: r.created }));
  },
  show({ lab, run }) { return slimRun(loadRun(loadLab(lab), run)); },
  diff({ lab, run }) {
    const r = loadRun(loadLab(lab), run);
    return { run, files: r.filesChanged, env: r.env, diff: fs.existsSync(r.diffPath) ? fs.readFileSync(r.diffPath, 'utf8') : '' };
  },
  promote({ lab, run, out, apply = false }) { return promote(loadLab(lab), run, { out, apply }); },
  network({ lab, on }) {
    const l = loadLab(lab);
    l.offline = !on;
    saveLab(l);
    return { lab: l.name, network: on ? 'on' : 'off', note: 'Run learn again so the baseline matches.' };
  },
  doctor({ lab, path: p }) {
    if (p) return { path: path.resolve(p), items: doctor(path.resolve(p)) };
    const l = loadLab(lab);
    return { lab: l.name, items: doctor(l.base, l) };
  },
  env({ lab, set = {}, unset = [], fromExample = false }) {
    const l = loadLab(lab);
    if (fromExample) {
      const ex = exampleEnv(l.base);
      if (!ex) throw new Error('No .env.example (or .env.sample/.env.template) in this project.');
      for (const [k, v] of Object.entries(ex.vars)) if (!(k in (l.env || {})) && !(k in set)) set[k] = v === '' ? 'test' : v;
    }
    for (const k of Object.keys(set)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Not a valid variable name: ${k}`);
    l.env = { ...(l.env || {}), ...Object.fromEntries(Object.entries(set).map(([k, v]) => [k, String(v)])) };
    for (const k of unset) delete l.env[k];
    saveLab(l);
    return { lab: l.name, env: l.env, note: Object.keys(set).length || unset.length ? 'Run learn again so the baseline matches.' : '' };
  },
  async check({ repo = '.', base, head, name, repeats = 2, online, isolation, image, relearn, env }) {
    const r = await check({ repo, base, head, name, repeats, online, isolation, image, relearn, env });
    return { ...r, summary: { regressions: r.classified.regressions.length, fixed: r.classified.fixes.length, slower: r.classified.slower.length, other: r.classified.other.length }, markdown: markdown(r) };
  },
  suggest({ lab }) {
    const l = loadLab(lab);
    const have = new Set(l.probes.map((p) => p.cmd));
    return { probes: l.probes.map((p) => p.id), candidates: suggestCommands(l.base).filter((c) => !have.has(c.cmd)), note: 'Add the useful ones with lab_probes (or: twinlab probe add <id> "<command>"), then lab_learn.' };
  },
  rm({ lab }) { return removeLab(lab); },
  clean({ lab, all = false }) { return cleanLab(loadLab(lab), { all }); },
  report({ lab }) { return { report: writeReport(loadLab(lab)) }; },
};
