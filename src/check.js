// `twinlab check`: what does this change (your working tree, or a pull request) do to the system?
// Builds a lab from the base commit, learns its normal behavior, applies the change in a sandboxed copy
// and reports regressions, fixes and everything else that moved. Used locally and by the GitHub Action.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { initLab, loadLab, saveLab } from './lab.js';
import { learn, runExperiment, loadBaseline } from './experiment.js';
import { twinHome, rmrf, log, cloneTree } from './util.js';

const git = (cwd, args, opts = {}) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...opts });
const ok = (r) => r.status === 0;
const SECRET = /(^|\/)\.env(\.(?!example$|sample$|template$|defaults$|dist$)[^/]*)?$|(^|\/)id_(rsa|dsa|ecdsa|ed25519)$|\.(pem|key|p12|pfx)$/;

/** Pick the commit to compare against: explicit, else HEAD for uncommitted work, else the merge-base with the main branch. */
function pickBase(top, base) {
  if (base) return base;
  if (git(top, ['status', '--porcelain', '--untracked-files=normal']).stdout.trim()) return 'HEAD';
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    const mb = git(top, ['merge-base', 'HEAD', ref]);
    if (ok(mb) && mb.stdout.trim() !== git(top, ['rev-parse', 'HEAD']).stdout.trim()) return mb.stdout.trim();
  }
  return 'HEAD~1';
}

/** The change as one binary-safe patch: tracked edits since base + untracked files (never secrets). */
function changePatch(dir, prefix, baseSha, head) {
  // In a subfolder (monorepo), only that folder's changes, with paths relative to it.
  const rel = prefix ? [`--relative=${prefix}`] : [];
  if (head) return git(dir, ['diff', '--binary', '--no-color', '--no-ext-diff', ...rel, baseSha, head, '--', '.']).stdout;
  let diff = git(dir, ['diff', '--binary', '--no-color', '--no-ext-diff', ...rel, baseSha, '--', '.']).stdout;
  const top = dir;
  const untracked = git(dir, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']).stdout.split('\0').filter(Boolean);
  const skipped = [];
  for (const f of untracked) {
    if (SECRET.test(f)) { skipped.push(f); continue; }
    diff += git(top, ['diff', '--binary', '--no-color', '--no-index', '--', '/dev/null', f]).stdout;
  }
  if (skipped.length) log(`✂ not included (secrets): ${skipped.join(', ')}`);
  return diff;
}

/** Sort effects into what got worse, what got better, and everything else. */
export function classify(effects) {
  const regressions = [], fixes = [], slower = [], other = [];
  for (const e of effects) {
    const k = e.key;
    if (k.endsWith('› output')) { other.push(e); continue; }
    if (/› test: /.test(k)) {
      if (e.before === 'pass' && e.after !== 'pass') regressions.push(e);
      else if (e.before === 'fail' && e.after === 'pass') fixes.push(e);
      else if (e.kind === 'unstable') regressions.push(e);
      else other.push(e);
    } else if (k.endsWith('› exit')) {
      if (e.before === '0' && e.after !== '0') regressions.push(e);
      else if (e.before !== '0' && e.after === '0') fixes.push(e);
      else other.push(e);
    } else if (e.kind === 'unstable') regressions.push(e);
    // Slowdowns are reported but don't fail the check: CI runners are too noisy for timing to gate a merge.
    else if (e.kind === 'slower') slower.push(e);
    else other.push(e);
  }
  return { regressions, fixes, slower, other };
}

const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 160);
const val = (v) => (/^[0-9a-f]{12}$/.test(v) ? `\`#${v.slice(0, 6)}\`` : `\`${cell(v)}\``);

export function markdown(res) {
  const { regressions, fixes, other } = res.classified;
  const L = ['<!-- twinlab-check -->', '## 🧪 TwinLab check', ''];
  const head = res.head ? `\`${res.head.slice(0, 7)}\`` : 'working tree';
  if (res.status === 'no-change') L.push(`No changes between \`${res.baseSha.slice(0, 7)}\` and ${head}.`);
  else if (res.status === 'error') L.push(`⚠️ The change could not be applied or run: ${cell(res.error || '')}`);
  else {
    const verdict = regressions.length ? `❌ **${regressions.length} regression${regressions.length > 1 ? 's' : ''}**` : '✅ **No regressions**';
    L.push(`${verdict} · ${fixes.length} fixed${res.classified.slower?.length ? ` · ${res.classified.slower.length} slower` : ''} · ${other.length} other change${other.length === 1 ? '' : 's'}  —  \`${res.baseSha.slice(0, 7)}\` → ${head}, ${res.files.length} file${res.files.length === 1 ? '' : 's'} changed`);
  }
  const table = (title, list, open) => {
    if (!list.length) return;
    L.push('', open ? `### ${title}` : `<details><summary>${title} (${list.length})</summary>\n`, '', '| Outcome | Before | After |', '|---|---|---|');
    for (const e of list.slice(0, 60)) L.push(`| ${cell(e.key)} | ${val(e.before)} | ${val(e.after)} |`);
    if (list.length > 60) L.push(`| … and ${list.length - 60} more | | |`);
    if (!open) L.push('', '</details>');
  };
  if (res.reinstalled?.length) L.push('', `<sub>📦 The change edits dependencies, so they were reinstalled for it: ${res.reinstalled.map((c) => `\`${c}\``).join(', ')}</sub>`);
  table('Regressions', res.classified.regressions, true);
  table('Fixed', fixes, true);
  table('Slower', res.classified.slower || [], false);
  table('Other changes', other, false);
  if (res.hints?.length) L.push('', ...res.hints.map((h) => `> ⚠️ ${h}`));
  L.push('', `<details><summary>Baseline: what was observed on \`${res.baseSha.slice(0, 7)}\`</summary>\n`, '```', res.behavior || '', '```', '</details>');
  L.push('', `<sub>Every outcome was compared against ${res.repeats} sandboxed run${res.repeats > 1 ? 's' : ''} of the base commit, so results that vary on their own are ignored. [TwinLab](https://github.com/Hudson6124/twinlab)</sub>`);
  return L.join('\n') + '\n';
}

export async function check({ repo = '.', base, head, name, repeats = 2, online = false, isolation, image, relearn = false, probes, env } = {}) {
  const r0 = git(path.resolve(repo), ['rev-parse', '--show-toplevel']);
  if (!ok(r0)) throw new Error(`Not a git repository: ${path.resolve(repo)}`);
  const top = r0.stdout.trim();
  const dir = path.resolve(repo);
  const prefix = git(dir, ['rev-parse', '--show-prefix']).stdout.trim(); // "" at the repo root, "apps/web/" in a subfolder
  const baseRef = pickBase(top, base);
  const rs = git(top, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
  if (!ok(rs) && !base && baseRef === 'HEAD~1') throw new Error('Nothing to check: the working tree is clean and there is no earlier commit to compare with. Make a change, or pass --base <ref>.');
  if (!ok(rs)) throw new Error(`Unknown base "${baseRef}". In CI, check out with fetch-depth: 0 (or fetch the base commit).`);
  const baseSha = rs.stdout.trim();
  const headSha = head ? git(top, ['rev-parse', '--verify', `${head}^{commit}`]).stdout.trim() : null;
  if (head && !headSha) throw new Error(`Unknown head "${head}"`);
  // Lab variables: --env NAME=value, or TWINLAB_LAB_ENV_NAME=value (how the GitHub Action passes them)
  env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('TWINLAB_LAB_ENV_')).map(([k, v]) => [k.slice(16), v])), ...(env || {}) };
  const labName = name || `check-${path.basename(prefix ? dir : top).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'repo'}`.slice(0, 64);

  // Reuse the lab when it was learned from the same base commit (repeat checks take seconds).
  let lab = null;
  try { lab = loadLab(labName); } catch {}
  const fresh = !lab || lab.baseSha !== baseSha || relearn || !loadBaseline(lab) || (isolation && lab.isolation !== isolation) || JSON.stringify(lab.env || {}) !== JSON.stringify(env);
  if (fresh) {
    log(`◎ building a lab from ${baseRef === baseSha ? baseSha.slice(0, 7) : `${baseRef} (${baseSha.slice(0, 7)})`}`);
    const src = path.join(twinHome(), 'checkouts', `${labName}-${baseSha.slice(0, 12)}`);
    rmrf(src);
    fs.mkdirSync(src, { recursive: true });
    const tree = prefix ? `${baseSha}:${prefix.replace(/\/$/, '')}` : baseSha;
    const arch = spawnSync('/bin/sh', ['-c', `git archive --format=tar "${tree}" | tar -x -C "${src}"`], { cwd: top, encoding: 'utf8' });
    if (arch.status !== 0) throw new Error(`git archive failed: ${arch.stderr}`);
    // Installed dependencies from the working copy save a reinstall when the lockfile didn't change.
    for (const [dep, locks] of [['node_modules', ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock']], ['vendor', ['composer.lock', 'Gemfile.lock']]]) {
      if (!fs.existsSync(path.join(dir, dep)) || fs.existsSync(path.join(src, dep))) continue;
      const lock = locks.find((l) => fs.existsSync(path.join(dir, l)));
      if (lock && git(dir, ['diff', '--quiet', baseSha, '--', lock]).status === 0 && isolation !== 'docker') cloneTree(path.join(dir, dep), path.join(src, dep));
    }
    lab = await initLab(src, { name: labName, force: true, online, isolation, image, probes, env });
    rmrf(src);
    lab.baseSha = baseSha;
    lab.source = dir;
    lab.check = true; // kind stays 'dir': the real repo is hidden from experiments like any source folder
    saveLab(lab);
    await learn(lab, { repeats });
  } else log(`◎ reusing the baseline learned from ${baseSha.slice(0, 7)}`);

  const baseline = loadBaseline(lab);
  const diff = changePatch(dir, prefix, baseSha, headSha);
  const files = [...new Set([...diff.matchAll(/^diff --git a\/(.+?) b\//gm)].map((m) => m[1]))];
  const res = { lab: labName, baseSha, head: headSha, files, repeats: baseline.repeats || repeats, behavior: baseline.behavior, hints: baseline.hints || [] };
  if (!diff.trim()) return { ...res, status: 'no-change', classified: classify([]) };
  const run = await runExperiment(lab, { name: `check ${baseSha.slice(0, 7)} → ${headSha ? headSha.slice(0, 7) : 'working tree'}`, changes: [{ type: 'patch', diff }] });
  return { ...res, run: run.id, reinstalled: run.reinstalled || [], status: run.status === 'ok' ? 'ok' : 'error', error: run.error, effects: run.effects, classified: classify(run.effects || []) };
}

