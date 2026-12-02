// Watching a system behave: run probes, capture exit codes, test results, output and file writes,
// then turn observations into comparable "outcomes".
import fs from 'node:fs';
import path from 'node:path';
import { run, sha, tail, stripAnsi, real } from './util.js';
import { runContext } from './sandbox.js';

const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', 'target',
  '.next', '.cache', '.mypy_cache', '.tox', '.gradle', '.turbo', '.parcel-cache']);
const MAX_ENTRIES = 60_000;

export function snapshot(dir) {
  const m = new Map();
  const walk = (rel) => {
    let ents;
    try { ents = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (m.size >= MAX_ENTRIES) return;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(r); continue; }
      try {
        const full = path.join(dir, r);
        const st = fs.lstatSync(full);
        if (st.isSymbolicLink()) m.set(r, `link:${fs.readlinkSync(full)}`);
        else if (st.isFile()) m.set(r, `${st.size}:${st.mtimeMs}`);
      } catch {}
    }
  };
  walk('');
  return m;
}

export function fileHash(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
    if (!st.isFile()) return 'not-a-file';
    if (st.size > 2 * 1024 * 1024) return `size:${st.size}`;
    return sha(fs.readFileSync(file));
  } catch { return 'unreadable'; }
}

/** Files created/modified/deleted between two snapshots → {path: hash | 'deleted'} */
// Tool caches that get rewritten whenever any source changes: never meaningful as outcomes.
const CACHE_FILE = /(\.tsbuildinfo|\.eslintcache|\.DS_Store|\.stylelintcache)$|(^|\/)[^/]*cache[^/]*\//i;

export function fileChanges(before, after, dir) {
  const out = {};
  for (const [p, sig] of after) if (before.get(p) !== sig && !CACHE_FILE.test(p)) out[p] = fileHash(path.join(dir, p));
  for (const p of before.keys()) if (!after.has(p) && !CACHE_FILE.test(p)) out[p] = 'deleted';
  return out;
}

/** Pull per-test pass/fail out of common runner formats (TAP, node:test, jest/vitest, mocha, pytest, go, cargo). */
export function parseTests(text) {
  const t = {};
  const add = (name, status) => {
    // drop timings ("(1.2ms)", " 3ms", "in 11.9s") so the same test keeps the same name across runs
    name = normalize(name.trim()).replace(/\s*\(?<DUR>\)?$/, '').replace(/\s+(in|took)$/, '').trim();
    if (!name || name.length > 200) return;
    if (t[name] === 'fail') return;
    t[name] = status;
  };
  let m;
  for (const raw of stripAnsi(text).split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (/^(ok|FAIL|\?)\s+\S+\t/.test(line)) continue; // go test package summary ("ok  \tpkg\t0.01s"), not a test
    if ((m = line.match(/^\s*(not ok|ok)\s+(?:\d+\s+)?(?:-\s+)?(?!\|)(.+?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/i))) {
      add(m[2], m[3] ? 'skip' : m[1].toLowerCase() === 'ok' ? 'pass' : 'fail');
    } else if ((m = line.match(/^\s*(✓|✔|√)\s+(.+)$/))) add(m[2], 'pass');
    else if ((m = line.match(/^\s*(✕|✗|×|✖)\s+(.+)$/))) {
      // skip summary lines like "✖ failing tests:" (node) and "✖ 15 problems (15 errors, 0 warnings)" (eslint)
      if (!/failing tests?:?$/.test(m[2]) && !/^\d+ problems?\b/.test(m[2])) add(m[2], 'fail');
    } else if ((m = line.match(/^\s*(○|↓|﹣|-)\s+(?:skipped\s+)?(.+?)\s+#\s*SKIP/))) add(m[2], 'skip');
    else if ((m = line.match(/^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(\S+)/))) {
      add(m[2], m[1] === 'PASSED' || m[1] === 'XFAIL' ? 'pass' : m[1] === 'SKIPPED' ? 'skip' : 'fail');
    } else if ((m = line.match(/^(\S+::\S+)\s+(PASSED|FAILED|SKIPPED|ERROR)\b/))) {
      add(m[1], m[2] === 'PASSED' ? 'pass' : m[2] === 'SKIPPED' ? 'skip' : 'fail');
    } else if ((m = line.match(/^\s*--- (PASS|FAIL|SKIP): (\S+)/))) {
      add(m[2], m[1] === 'PASS' ? 'pass' : m[1] === 'SKIP' ? 'skip' : 'fail');
    } else if ((m = line.match(/^test (\S+) \.\.\. (ok|FAILED|ignored)/))) {
      add(m[1], m[2] === 'ok' ? 'pass' : m[2] === 'ignored' ? 'skip' : 'fail');
    } else if ((m = line.match(/^\s*(Passed|Failed|Skipped)\s+(\S.*?)\s*\[[^\]]*\]\s*$/))) {
      // dotnet test (console logger, normal verbosity)
      add(m[2], m[1] === 'Passed' ? 'pass' : m[1] === 'Skipped' ? 'skip' : 'fail');
    } else if ((m = line.match(/^Test Case '(.+?)' (passed|failed|skipped)/))) {
      add(m[1], m[2] === 'passed' ? 'pass' : m[2] === 'skipped' ? 'skip' : 'fail'); // XCTest (swift test)
    } else if ((m = line.match(/^\s*\d+\/\d+ Test\s+#\d+: (\S+) \.+\s*(\*\*\*)?\s*(Passed|Failed|Not Run|Timeout|Exception)/))) {
      add(m[1], m[3] === 'Passed' ? 'pass' : m[3] === 'Not Run' ? 'skip' : 'fail'); // ctest
    } else if ((m = line.match(/^(.+?) \.\.\. (ok|FAILED|ignored)\b/))) {
      add(m[1], m[2] === 'ok' ? 'pass' : m[2] === 'ignored' ? 'skip' : 'fail'); // deno test
    } else if ((m = line.match(/^\s*(✘|☓)\s+(.+)$/))) add(m[2], 'fail'); // phpunit --testdox
    else if ((m = line.match(/^\s*\* test (.+?) \(\d+(\.\d+)?ms\)/))) add(m[1], 'pass'); // ExUnit --trace
  }
  return t;
}

/** Strip things that change run-to-run without meaning anything. */
export function normalize(s, paths = []) {
  let x = stripAnsi(s);
  for (const p of paths) if (p) x = x.split(p).join('<TREE>');
  return x
    .replace(/\d{4}-\d\d-\d\d[T ][\d:.]+(Z|[+-]\d\d:?\d\d)?/g, '<TS>')
    .replace(/duration_ms:?\s*[\d.]+/g, 'duration_ms <DUR>')
    .replace(/\b\d+(\.\d+)?\s?(ms|s|sec|secs|seconds|µs|us)\b/g, '<DUR>')
    .replace(/0x[0-9a-f]{6,}/gi, '<ADDR>')
    .replace(/\bpid[ =:]\s*\d+/gi, 'pid <PID>')
    .replace(/\((node|deno|bun):\d+\)/g, '($1:<PID>)');
}

const TESTY = /test|spec|check|jest|vitest|pytest|mocha|\bava\b|\btap\b|cargo test|go test|phpunit|rspec|testthat/i;

const HTTP_HELPER = path.join(path.dirname(new URL(import.meta.url).pathname), 'httpprobe.js');
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A probe is a shell command, or an HTTP probe ({serve, requests}) that runs through the HTTP helper. */
export function probeCommand(p) {
  if (!p.serve) return p.cmd;
  const spec = { serve: p.serve, requests: p.requests || ['/'], ...(p.port ? { port: p.port } : {}), ...(p.ready ? { ready: p.ready } : {}), ...(p.readyTimeout ? { readyTimeout: p.readyTimeout } : {}) };
  return `${p.cwd ? `cd ${shq(p.cwd)} && ` : ''}node ${shq(HTTP_HELPER)} ${shq(JSON.stringify(spec))}`;
}

/** Run every probe in `tree` and record what happened. */
export async function observe(lab, tree, runDir, { env = {}, probes } = {}) {
  const { wrap, env: e } = runContext(lab, runDir, env);
  const paths = [...new Set([tree, real(tree), runDir, real(runDir)])].sort((a, b) => b.length - a.length);
  let snap = snapshot(tree);
  const results = [];
  for (const p of probes || lab.probes) {
    const cmd = probeCommand(p);
    const r = await run(cmd, { cwd: tree, env: e, timeoutMs: (p.timeout || 300) * 1000, wrap });
    const after = snapshot(tree);
    const files = fileChanges(snap, after, tree);
    snap = after;
    const so = normalize(r.stdout, paths), se = normalize(r.stderr, paths);
    results.push({
      id: p.id, cmd: p.serve ? `serve: ${p.serve} · ${(p.requests || ['/']).join(', ')}` : p.cmd, code: r.code, timedOut: r.timedOut, ms: r.ms,
      outHash: sha(so + '\n--stderr--\n' + se),
      // Per-test results only from probes that run tests; build tools print ✓ lines too.
      tests: p.tests ?? (p.serve || TESTY.test(`${p.id} ${p.cmd}`)) ? parseTests(r.stdout + '\n' + r.stderr) : {},
      files,
      stdout: tail(so), stderr: tail(se, 3000),
    });
  }
  return { probes: results };
}

// ---------- outcomes ----------

export function flatten(obs) {
  const v = {}, t = {};
  for (const p of obs.probes) {
    v[`${p.id} › exit`] = p.timedOut ? 'timeout' : String(p.code);
    v[`${p.id} › output`] = p.outHash;
    for (const [n, s] of Object.entries(p.tests)) v[`${p.id} › test: ${n}`] = s;
    for (const [f, h] of Object.entries(p.files)) v[`${p.id} › writes ${f}`] = h;
    t[p.id] = p.ms;
  }
  return { v, t };
}

const NONE = '∅';
const mode = (arr) => {
  const c = new Map();
  for (const x of arr) c.set(x, (c.get(x) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1])[0][0];
};

/** Combine repeated baseline observations into expected values + a noise model. */
export function summarize(obsList) {
  const flats = obsList.map(flatten);
  const keys = new Set(flats.flatMap((f) => Object.keys(f.v)));
  const values = {}, noisy = {}, times = {};
  for (const k of keys) {
    const vals = flats.map((f) => f.v[k] ?? NONE);
    values[k] = mode(vals);
    const seen = [...new Set(vals)];
    if (seen.length > 1) noisy[k] = seen;
  }
  for (const f of flats) for (const [id, ms] of Object.entries(f.t)) (times[id] ||= []).push(ms);
  const sample = {};
  for (const p of obsList[0].probes) sample[p.id] = { stdout: p.stdout, stderr: p.stderr };
  return { values, noisy, times, sample, repeats: obsList.length };
}

function textDelta(before = '', after = '', max = 6) {
  const a = before.split('\n').map((l) => l.trim()).filter(Boolean);
  const b = after.split('\n').map((l) => l.trim()).filter(Boolean);
  const sa = new Set(a), sb = new Set(b);
  return [
    ...a.filter((l) => !sb.has(l)).slice(0, max).map((l) => `- ${l.slice(0, 200)}`),
    ...b.filter((l) => !sa.has(l)).slice(0, max).map((l) => `+ ${l.slice(0, 200)}`),
  ];
}

const ORDER = (k) => (k.endsWith('› exit') ? 0 : k.includes('› test: ') ? 1 : k.includes('› writes ') ? 2 : k.endsWith('› output') ? 3 : 4);

/** Which outcomes differ from the baseline, accounting for baseline noise. */
export function compare(base, obsList, { timing = true } = {}) {
  const flats = obsList.map(flatten);
  const keys = new Set([...Object.keys(base.values), ...flats.flatMap((f) => Object.keys(f.v))]);
  const effects = [];
  for (const k of keys) {
    const expVals = flats.map((f) => f.v[k] ?? NONE);
    const before = base.values[k] ?? NONE;
    const noise = base.noisy[k];
    const distinct = [...new Set(expVals)];
    if (distinct.length > 1) {
      if (!noise) effects.push({ key: k, kind: 'unstable', before, after: distinct.join(' | ') });
      continue;
    }
    const after = distinct[0];
    // A value that was different on every baseline run (random ids, timestamps…) can't signal anything.
    if (noise && noise.length >= base.repeats && !noise.includes(NONE) && after !== NONE) continue;
    const changed = noise ? !noise.includes(after) : after !== before;
    if (!changed) continue;
    const kind = before === NONE ? 'appeared' : after === NONE ? 'disappeared' : 'changed';
    const eff = { key: k, kind, before, after };
    if (k.endsWith('› output')) {
      const id = k.split(' › ')[0];
      const p = obsList[0].probes.find((x) => x.id === id);
      const s = base.sample?.[id];
      if (p && s) {
        eff.detail = textDelta(s.stdout + '\n' + s.stderr, p.stdout + '\n' + p.stderr);
        if (!eff.detail.length) eff.detail = ['(output differs earlier than the captured tail, or only in line order)'];
      }
    }
    effects.push(eff);
  }
  if (timing) {
    for (const [id, bt] of Object.entries(base.times)) {
      const et = flats.map((f) => f.t[id]).filter((x) => x != null).sort((a, b) => a - b);
      if (!et.length) continue;
      const med = et[Math.floor(et.length / 2)];
      const hi = Math.max(...bt), lo = Math.min(...bt);
      if (med > hi * 1.5 && med - hi > 250) effects.push({ key: `${id} › time`, kind: 'slower', before: `${hi}ms`, after: `${med}ms` });
      else if (med < lo / 1.5 && lo - med > 250) effects.push({ key: `${id} › time`, kind: 'faster', before: `${lo}ms`, after: `${med}ms` });
    }
  }
  return effects.sort((a, b) => ORDER(a.key) - ORDER(b.key) || a.key.localeCompare(b.key));
}

/** Plain-language description of what the baseline does. */
export function describe(lab, base) {
  const lines = [];
  for (const p of lab.probes) {
    const exit = base.values[`${p.id} › exit`];
    const tests = Object.entries(base.values).filter(([k]) => k.startsWith(`${p.id} › test: `));
    const files = Object.keys(base.values).filter((k) => k.startsWith(`${p.id} › writes `)).map((k) => k.split(' › writes ')[1]);
    const noisy = Object.keys(base.noisy).filter((k) => k.startsWith(`${p.id} › `));
    const ms = base.times[p.id] || [];
    const avg = ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : 0;
    let s = `• ${p.id} (\`${p.serve ? `serve ${p.serve} → ${(p.requests || ['/']).join(', ')}` : p.cmd}\`): exits ${exit}${base.noisy[`${p.id} › exit`] ? ' (UNSTABLE: ' + base.noisy[`${p.id} › exit`].join('/') + ')' : ''}, ~${avg}ms`;
    if (tests.length) {
      const c = { pass: 0, fail: 0, skip: 0 };
      for (const [, v] of tests) c[v] = (c[v] || 0) + 1;
      s += `; ${tests.length} tests (${c.pass} pass, ${c.fail} fail, ${c.skip} skip)`;
      const failing = tests.filter(([, v]) => v === 'fail').map(([k]) => k.split(' › test: ')[1]);
      if (failing.length) s += `\n    already failing: ${failing.slice(0, 8).join('; ')}`;
    }
    if (files.length) s += `\n    writes: ${files.slice(0, 10).join(', ')}${files.length > 10 ? ` (+${files.length - 10})` : ''}`;
    if (noisy.length) s += `\n    noisy across ${base.repeats} runs (ignored unless an experiment pushes them outside their range): ${noisy.slice(0, 6).map((k) => k.split(' › ')[1]).join('; ')}`;
    lines.push(s);
  }
  return lines.join('\n');
}
