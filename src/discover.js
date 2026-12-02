// Causal discovery: which change causes which outcome.
//  sweep  – try each factor alone, then pairs, and attribute effects + interactions.
//  bisect – shrink a large patch to the smallest set of hunks that still causes an outcome (delta debugging).
import path from 'node:path';
import { writeJSON, readJSON, rid, now, log, pool, defaultConcurrency } from './util.js';
import { runExperiment } from './experiment.js';

const sig = (e) => `${e.key}⇒${e.after}`;

export async function sweep(lab, { factors, pairs = 'auto', repeats = 1, concurrency = defaultConcurrency() }) {
  if (!factors?.length) throw new Error('sweep needs at least one factor: [{name, changes:[...]}]');
  const names = new Set();
  for (const f of factors) {
    if (!f.name || !Array.isArray(f.changes)) throw new Error('Each factor needs {name, changes:[...]}');
    if (names.has(f.name)) throw new Error(`Duplicate factor name: ${f.name}`);
    names.add(f.name);
  }
  const doPairs = pairs === 'auto' ? factors.length >= 2 && factors.length <= 6 : !!pairs && factors.length >= 2;
  const jobs = factors.map((f) => ({ label: f.name, members: [f.name], changes: f.changes }));
  if (doPairs) {
    for (let i = 0; i < factors.length; i++) for (let j = i + 1; j < factors.length; j++) {
      jobs.push({ label: `${factors[i].name} + ${factors[j].name}`, members: [factors[i].name, factors[j].name], changes: [...factors[i].changes, ...factors[j].changes] });
    }
  }
  log(`⚗ sweep: ${jobs.length} experiments (${factors.length} single${doPairs ? ` + ${jobs.length - factors.length} pairs` : ''}), ${concurrency} at a time`);
  let done = 0;
  const results = await pool(jobs, concurrency, async (j) => {
    const r = await runExperiment(lab, { name: j.label, changes: j.changes, repeats, keepTree: false, timing: concurrency === 1, kind: 'sweep' });
    log(`  [${++done}/${jobs.length}] ${j.label}: ${r.status === 'ok' ? `${r.effects.length} effect(s)` : 'FAILED to apply: ' + r.error.split('\n')[0]}`);
    return { ...j, run: r.id, status: r.status, error: r.error, effects: r.effects };
  });

  const single = Object.fromEntries(results.filter((r) => r.members.length === 1).map((r) => [r.members[0], r]));
  const causes = factors.map((f) => ({
    factor: f.name, run: single[f.name].run, status: single[f.name].status, error: single[f.name].error,
    effects: single[f.name].effects,
  }));
  const interactions = [];
  for (const r of results.filter((r) => r.members.length === 2 && r.status === 'ok')) {
    const [a, b] = r.members.map((m) => single[m]);
    if (a.status !== 'ok' || b.status !== 'ok') continue;
    const expected = new Map([...a.effects, ...b.effects].map((e) => [sig(e), e]));
    const expectedKeys = new Set([...a.effects, ...b.effects].map((e) => e.key));
    const observed = new Map(r.effects.map((e) => [sig(e), e]));
    const isHash = (v) => /^[0-9a-f]{12}$/.test(v) || /^size:/.test(v);
    const emergent = r.effects.filter((e) => !expected.has(sig(e)) && !e.key.endsWith('› output') && !e.key.endsWith('› time')
      // two edits to the same file's content always give a third content: only report hash outcomes neither factor touched
      && !(isHash(e.after) && expectedKeys.has(e.key)));
    const masked = [...expected.values()].filter((e) => !observed.has(sig(e)) && !r.effects.some((o) => o.key === e.key) && !e.key.endsWith('› output') && !e.key.endsWith('› time'));
    if (emergent.length || masked.length) {
      interactions.push({
        factors: r.members, run: r.run,
        emergent: emergent.map((e) => ({ ...e, note: expectedKeys.has(e.key) ? 'different result than either factor alone' : 'only happens when combined' })),
        masked: masked.map((e) => ({ ...e, note: 'effect of one factor disappears when combined' })),
      });
    }
  }
  const report = { id: rid('s'), created: now(), factors: factors.map((f) => f.name), pairs: doPairs, repeats, causes, interactions, runs: results.map((r) => ({ label: r.label, run: r.run, status: r.status, effects: r.effects.length })) };
  writeJSON(path.join(lab.dir, 'sweeps', `${report.id}.json`), report);
  return report;
}

// ---------- bisect ----------

export function splitDiff(text) {
  const files = [];
  let cur = null, hunk = null;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const gitStart = l.startsWith('diff --git ');
    const plainStart = l.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ') && (!cur || hunk);
    if (gitStart || plainStart) {
      cur = { header: [l], hunks: [] }; files.push(cur); hunk = null; continue;
    }
    if (!cur) continue;
    if (l.startsWith('@@')) { hunk = [l]; cur.hunks.push(hunk); continue; }
    if (hunk) {
      if (l === '' && i === lines.length - 1) continue;
      hunk.push(l);
    } else cur.header.push(l);
  }
  const units = [];
  const fileName = (f) => {
    const plus = f.header.find((x) => x.startsWith('+++ '));
    const minus = f.header.find((x) => x.startsWith('--- '));
    const pick = plus && !/^\+\+\+ \/dev\/null/.test(plus) ? plus.slice(4) : minus && !/^--- \/dev\/null/.test(minus) ? minus.slice(4) : f.header[0].replace(/^diff --git a\/\S+ b\//, '');
    return pick.replace(/^[ab]\//, '').replace(/\t.*$/, '');
  };
  files.forEach((f, fi) => {
    const deleted = f.header.some((x) => x.startsWith('deleted file') || x === '+++ /dev/null');
    const created = f.header.some((x) => x.startsWith('new file') || x === '--- /dev/null');
    f.hunks.forEach((h, hi) => units.push({ fi, hi, file: fileName(f), change: deleted ? 'deletes file' : created ? 'creates file' : 'edits', first: h[0] }));
  });
  return { files, units };
}

export function buildPatch(parsed, units) {
  let out = '';
  parsed.files.forEach((f, fi) => {
    const hs = units.filter((u) => u.fi === fi);
    if (!hs.length) return;
    out += f.header.join('\n') + '\n';
    for (const u of hs) out += f.hunks[u.hi].join('\n') + '\n';
  });
  return out;
}

/**
 * Find the minimal subset of a patch's hunks that still produces the target outcome.
 * `outcome` is a substring matched against effect keys (e.g. "test: adds tax"); omitted = any test/exit effect.
 */
export async function bisect(lab, { diff, outcome, repeats = 1 }) {
  const parsed = splitDiff(diff);
  const all = parsed.units;
  if (!all.length) throw new Error('No hunks found in that diff.');
  const matches = (effects) => effects.some((e) => (outcome ? e.key.includes(outcome) : /› (exit|test: )/.test(e.key)) && e.kind !== 'unstable');
  const cache = new Map();
  let tries = 0;
  const test = async (units) => {
    const key = units.map((u) => `${u.fi}:${u.hi}`).join(',');
    if (cache.has(key)) return cache.get(key);
    tries++;
    const r = await runExperiment(lab, { name: `bisect ${units.length}/${all.length} hunks`, changes: [{ type: 'patch', diff: buildPatch(parsed, units) }], repeats, keepTree: false, timing: false, kind: 'bisect' });
    const res = r.status === 'ok' && matches(r.effects);
    log(`  try #${tries}: ${units.length} hunk(s) → ${r.status !== 'ok' ? 'did not apply' : res ? 'REPRODUCES' : 'clean'}`);
    const out = { hit: res, run: r.id, effects: r.effects };
    cache.set(key, out);
    return out;
  };
  log(`⌕ bisect: ${all.length} hunks across ${parsed.files.length} file(s)`);
  const full = await test(all);
  if (!full.hit) {
    return { found: false, message: outcome ? `The full patch does not produce an effect matching "${outcome}".` : 'The full patch does not change any exit code or test result.', fullEffects: full.effects, tries };
  }
  // ddmin
  let c = all, n = 2;
  while (c.length >= 2) {
    const size = Math.ceil(c.length / n);
    const chunks = [];
    for (let i = 0; i < c.length; i += size) chunks.push(c.slice(i, i + size));
    let reduced = false;
    for (const ch of chunks) {
      if ((await test(ch)).hit) { c = ch; n = 2; reduced = true; break; }
    }
    if (!reduced && chunks.length > 2) {
      for (const ch of chunks) {
        const comp = c.filter((u) => !ch.includes(u));
        if ((await test(comp)).hit) { c = comp; n = Math.max(n - 1, 2); reduced = true; break; }
      }
    }
    if (!reduced) {
      if (n >= c.length) break;
      n = Math.min(c.length, n * 2);
    }
  }
  const final = await test(c);
  const patch = buildPatch(parsed, c);
  // ddmin finds *a* smallest cause. Test the rest once to see whether it holds a second, separate cause.
  const rest = all.filter((u) => !c.includes(u));
  let restAlso = null;
  if (rest.length) restAlso = (await test(rest)).hit;
  return {
    found: true, tries, totalHunks: all.length,
    culprit: c.map((u) => ({ file: u.file, change: u.change, hunk: u.first })),
    patch, effects: final.effects.filter((e) => (outcome ? e.key.includes(outcome) : /› (exit|test: )/.test(e.key))),
    notNeeded: rest.length,
    otherCause: restAlso,
    note: !rest.length ? 'Every piece of the patch is needed to reproduce this outcome.'
      : restAlso ? `The other ${rest.length} piece(s) ALSO cause this outcome without the culprit: there is more than one cause. Bisect them separately (restPatch).`
      : `The other ${rest.length} piece(s) are not needed to reproduce this outcome, and do not cause it on their own. They may still change other things.`,
    ...(restAlso ? { restPatch: buildPatch(parsed, rest) } : {}),
  };
}

export const loadSweep = (lab, id) => readJSON(path.join(lab.dir, 'sweeps', `${id}.json`));
