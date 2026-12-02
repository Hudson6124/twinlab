#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ops, CHANGE_DOC } from '../src/api.js';
import { startMcp } from '../src/mcp.js';
import { startServer } from '../src/server.js';

const BOOL = new Set(['no-setup', 'online', 'offline', 'pairs', 'no-pairs', 'apply', 'open', 'json', 'force', 'only-probes', 'gitignore', 'all', 'yes', 'help', 'version', 'docker', 'relearn', 'from-example']);

function parse(argv) {
  const pos = [], f = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { (f.help ||= []).push(true); continue; }
    if (!a.startsWith('--')) { pos.push(a); continue; }
    let k = a.slice(2), v;
    const eq = k.indexOf('=');
    if (eq > 0) { v = k.slice(eq + 1); k = k.slice(0, eq); }
    else if (BOOL.has(k)) v = true;
    else v = argv[++i];
    (f[k] ||= []).push(v);
  }
  return { pos, f, one: (k) => f[k]?.at(-1), all: (k) => f[k] || [] };
}

const HELP = `TwinLab — see what a change does before it touches the real thing.

CHECK A CHANGE  (your uncommitted work, a branch, or a pull request)
  twinlab check [folder] [--base REF] [--head REF]   regressions, fixes and everything else that moved, vs. the base commit
        [--markdown report.md] [--fail-on regressions|any|never] [--env NAME=value] [--docker] [--online] [--relearn]

CONNECT AN AI
  twinlab connect [claude|cursor|vscode|codex|gemini|windsurf|claude-desktop]   MCP setup to copy-paste
  twinlab mcp                                        MCP server over stdio (what those configs run)
  twinlab serve [--port 7357]                        local HTTP API with the same tools (bearer token)
  twinlab agents                                     a paragraph for AGENTS.md / CLAUDE.md telling agents to check their work

EXPERIMENT ON ANY SYSTEM
  twinlab doctor [folder]                            what will get in the way (tools, env vars, network, services) + fixes
  twinlab init <folder | git-url | App.app | cmd:program>  copy it into a sandboxed lab and detect how to observe it
        [--name N] [--probe id="cmd"]... [--setup "cmd"] [--exclude path]... [--gitignore] [--docker] [--image IMG]
        [--online] [--pass-env NAME]... [--env NAME=value]... [--no-setup] [--force] [--only-probes]
  twinlab suggest                                    commands the project uses (scripts, Makefile, CI, README) to add as probes
  twinlab probe add <id> "<command>" [--timeout S]  |  probe rm <id>  |  probe ls
  twinlab probe add <id> --serve "npm start" --http / --http "POST /api/items {\"a\":1}" [--port N]
                                                     HTTP probe: start the app (PORT is set), track each response
  twinlab learn [--repeats 3]                        run the untouched system several times: normal behavior + noise
  twinlab exec "<command>" [--run <id>]              run anything in a fresh sandboxed copy; output + files written
  twinlab try <changes...> [--name N] [--repeats N]  one experiment; every outcome that moved
        --env K=V   --set path:dotted.key=JSON   --replace path::find::replacement
        --patch file.diff   --write path::content   --delete path   --run "cmd"   --change '<json>'
  twinlab sweep <factors.json> [--no-pairs] [--repeats N] [--concurrency N]
                                                     each factor alone + every pair: cause → effect map + interactions
  twinlab bisect <patch.diff> [--outcome "test: name"]   the smallest part of a patch that causes the outcome
  twinlab runs | show <run> | diff <run>
  twinlab promote <run> [--out file.diff] [--apply]  the winning change as a patch; --apply edits the real folder
  twinlab report [--open]                            HTML report of everything learned

LAB SETTINGS & HOUSEKEEPING
  twinlab env NAME=value... [--unset NAME] [--from-example]   test variables (.env files are never copied)
  twinlab network on|off                             let experiments reach the network (off by default)
  twinlab setup [--cmd "install command"]            re-run (or replace) the install step
  twinlab labs | use <lab> | info | clean [--all] | rm <lab>

  Global: --lab <name> (default: the last lab used) · --json for machine-readable output

${CHANGE_DOC}`;

const NPX = ['-y', 'github:Hudson6124/twinlab', 'mcp'];
const CONNECT = [
  { id: 'claude', name: 'Claude Code', where: 'run once', text: 'claude mcp add twinlab -- npx -y github:Hudson6124/twinlab mcp' },
  { id: 'cursor', name: 'Cursor', where: '~/.cursor/mcp.json (or .cursor/mcp.json in a project)', text: JSON.stringify({ mcpServers: { twinlab: { command: 'npx', args: NPX } } }, null, 2) },
  { id: 'vscode', name: 'VS Code (Copilot agent mode)', where: '.vscode/mcp.json', text: JSON.stringify({ servers: { twinlab: { type: 'stdio', command: 'npx', args: NPX } } }, null, 2) },
  { id: 'codex', name: 'OpenAI Codex CLI', where: '~/.codex/config.toml', text: '[mcp_servers.twinlab]\ncommand = "npx"\nargs = ["-y", "github:Hudson6124/twinlab", "mcp"]' },
  { id: 'gemini', name: 'Gemini CLI', where: '~/.gemini/settings.json', text: JSON.stringify({ mcpServers: { twinlab: { command: 'npx', args: NPX } } }, null, 2) },
  { id: 'windsurf', name: 'Windsurf', where: '~/.codeium/windsurf/mcp_config.json', text: JSON.stringify({ mcpServers: { twinlab: { command: 'npx', args: NPX } } }, null, 2) },
  { id: 'claude-desktop', name: 'Claude Desktop', where: 'Settings → Developer → Edit Config (claude_desktop_config.json)', text: JSON.stringify({ mcpServers: { twinlab: { command: 'npx', args: NPX } } }, null, 2) },
];

export const AGENTS_SNIPPET = `## Checking changes with TwinLab

This repository uses TwinLab to see what a change does before it is handed in.

- After editing code, run \`npx -y github:Hudson6124/twinlab check\` (or call the \`lab_check\` MCP tool).
  It compares your working tree against sandboxed runs of the base commit and lists regressions,
  fixes and everything else that moved. Fix every regression it reports, or explain why it is intended.
- To try an idea without touching the repo, use a lab: \`twinlab init .\`, \`twinlab learn\`,
  then \`twinlab try --replace path::old::new\` (or \`lab_experiment\`).
- Never run \`twinlab promote --apply\` or \`twinlab network on\`; leave those to a person.`;

const C = process.stdout.isTTY ? { b: (s) => `\x1b[1m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m` } : { b: (s) => s, d: (s) => s, g: (s) => s, r: (s) => s, y: (s) => s };
const short = (v) => (/^[0-9a-f]{12}$/.test(v) ? `#${v.slice(0, 6)}` : v);

function printEffects(effects) {
  if (!effects.length) return console.log(C.g('  No observable change from the baseline.'));
  // Collapse long runs of the same kind of change (e.g. 80 tests disappearing) into one line.
  const groups = new Map();
  for (const e of effects) {
    const g = `${e.key.split(' › ')[0]}|${e.key.includes('› test: ') ? 'test' : e.key.includes('› writes ') ? 'file' : e.key}|${e.before}→${e.after}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(e);
  }
  const shown = [];
  for (const list of groups.values()) {
    if (list.length > 6) { shown.push(...list.slice(0, 3), { summary: true, n: list.length - 3, e: list[0] }); }
    else shown.push(...list);
  }
  for (const e of shown) {
    if (e.summary) { console.log(C.d(`    … and ${e.n} more ${e.e.key.includes('› test: ') ? 'tests' : 'outcomes'} ${short(e.e.before)} → ${short(e.e.after)} (--json for all)`)); continue; }
    const col = ['disappeared', 'unstable', 'slower'].includes(e.kind) || e.after === 'fail' || (e.key.endsWith('› exit') && e.after !== '0') ? C.r : C.y;
    console.log(`  ${col('●')} ${e.key}  ${C.d(short(e.before))} → ${col(short(e.after))}  ${C.d(e.kind)}`);
    for (const d of (e.detail || []).slice(0, 6)) console.log(C.d(`      ${d}`));
  }
}

function parseChanges(a) {
  const changes = [];
  for (const kv of a.all('env')) { const i = kv.indexOf('='); changes.push({ type: 'env', vars: { [kv.slice(0, i)]: kv.slice(i + 1) } }); }
  for (const s of a.all('set')) {
    const m = s.match(/^([^:]+):([^=]+)=(.*)$/s);
    if (!m) throw new Error(`--set expects path:dotted.key=value, got ${s}`);
    let v; try { v = JSON.parse(m[3]); } catch { v = m[3]; }
    changes.push({ type: 'json', path: m[1], set: { [m[2]]: v } });
  }
  for (const s of a.all('replace')) {
    const [p, find, rep] = s.split('::');
    if (rep === undefined) throw new Error('--replace expects path::find::replacement');
    changes.push({ type: 'replace', path: p, find, replace: rep });
  }
  for (const s of a.all('write')) { const i = s.indexOf('::'); changes.push({ type: 'write', path: s.slice(0, i), content: s.slice(i + 2) }); }
  for (const p of a.all('delete')) changes.push({ type: 'delete', path: p });
  for (const p of a.all('patch')) changes.push({ type: 'patch', diff: fs.readFileSync(path.resolve(p), 'utf8'), file: p });
  for (const c of a.all('run')) changes.push({ type: 'run', cmd: c });
  for (const j of a.all('change')) { const v = JSON.parse(j); changes.push(...(Array.isArray(v) ? v : [v])); }
  return changes;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = parse(rest);
  const lab = a.one('lab');
  const json = !!a.one('json');
  const out = (o) => console.log(JSON.stringify(o, null, 2));

  if (!cmd || cmd === 'help' || a.one('help')) return console.log(HELP);

  switch (cmd) {
    case 'mcp': return startMcp();
    case 'serve': {
      const { port, token } = await startServer({ port: Number(a.one('port') ?? 7357) });
      console.log(`${C.g('✓')} TwinLab API on http://127.0.0.1:${port}`);
      console.log(`  token: ${token}   ${C.d('(set TWINLAB_TOKEN to choose your own)')}`);
      console.log(C.d(`  curl -H "Authorization: Bearer ${token}" http://127.0.0.1:${port}/tools`));
      console.log(C.d(`  curl -H "Authorization: Bearer ${token}" -d '{"repo":"."}' http://127.0.0.1:${port}/tools/lab_check`));
      return new Promise(() => {});
    }
    case 'agents': return console.log(AGENTS_SNIPPET);
    case 'connect': {
      const want = (a.pos[0] || '').toLowerCase();
      const pick = CONNECT.filter((c) => !want || c.id === want || c.name.toLowerCase().includes(want));
      if (!pick.length) throw new Error(`Unknown client "${want}". Known: ${CONNECT.map((c) => c.id).join(', ')}`);
      for (const c of pick) console.log(`${C.b(c.name)}  ${C.d(c.where)}\n${c.text}\n`);
      if (!want) console.log(C.d('Anything else: run `twinlab serve` for a local HTTP API, or call `twinlab <command> --json` from a shell tool.'));
      return;
    }
    case 'version': case '--version': return console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version);
    case 'rm': {
      if (!a.pos[0]) throw new Error('rm needs a lab name: twinlab rm <lab>');
      const r = ops.rm({ lab: a.pos[0] });
      return json ? out(r) : console.log(`${C.g('✓')} removed lab ${r.removed}`);
    }
    case 'network': {
      const v = a.pos[0];
      if (v !== 'on' && v !== 'off') throw new Error('Usage: twinlab network on|off');
      const r = ops.network({ lab, on: v === 'on' });
      return json ? out(r) : console.log(`${C.g('✓')} ${r.lab}: network ${r.network} for experiments. ${C.d(r.note)}`);
    }
    case 'check': {
      const r = await ops.check({ repo: a.pos[0] || '.', base: a.one('base'), head: a.one('head'), name: a.one('name'), repeats: Number(a.one('repeats') || 2), online: !!a.one('online'), isolation: a.one('docker') ? 'docker' : a.one('isolation'), image: a.one('image'), relearn: !!a.one('relearn'), env: Object.fromEntries(a.all('env').map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])) });
      if (a.one('markdown')) fs.writeFileSync(path.resolve(a.one('markdown')), r.markdown);
      if (json) out(r);
      else {
        const { regressions, fixes, slower = [], other } = r.classified;
        const head = r.head ? r.head.slice(0, 7) : 'working tree';
        console.log(`\n${C.b('TwinLab check')}  ${C.d(`${r.baseSha.slice(0, 7)} → ${head} · ${r.files.length} file(s) changed`)}`);
        if (r.status === 'no-change') console.log(C.g('  Nothing changed.'));
        else if (r.status === 'error') console.log(C.r(`  ✗ The change could not be applied or run: ${r.error}`));
        else {
          console.log(regressions.length ? C.r(`  ✗ ${regressions.length} regression(s)`) : C.g('  ✓ No regressions'), C.d(`· ${fixes.length} fixed${slower.length ? ` · ${slower.length} slower` : ''} · ${other.length} other`));
          if (regressions.length) { console.log(C.b('\nRegressions')); printEffects(regressions); }
          if (fixes.length) { console.log(C.b('\nFixed')); printEffects(fixes); }
          if (slower.length) { console.log(C.b('\nSlower') + C.d(' (reported, never fails the check)')); printEffects(slower); }
          if (other.length) { console.log(C.b('\nOther changes')); printEffects(other); }
        }
        if (r.reinstalled?.length) console.log(C.d(`\n  dependencies reinstalled for this change: ${r.reinstalled.join('; ')}`));
        for (const h of r.hints || []) console.log(C.y(`\n! ${h}`));
        if (r.run) console.log(C.d(`\n  twinlab show ${r.run} --lab ${r.lab} · twinlab diff ${r.run} --lab ${r.lab}`));
      }
      const failOn = a.one('fail-on') || 'regressions';
      if ((failOn === 'regressions' && (r.classified.regressions.length || r.status === 'error')) || (failOn === 'any' && r.effects?.length)) process.exitCode = 1;
      return;
    }
    case 'doctor': {
      const r = ops.doctor({ lab, path: a.pos[0] });
      if (json) return out(r);
      console.log(C.b(`TwinLab doctor · ${r.path || r.lab}`));
      const icon = { ok: C.g('✓'), warn: C.y('!'), fail: C.r('✗') };
      for (const i of r.items) {
        console.log(`  ${icon[i.level]} ${C.d(i.topic.padEnd(8))} ${i.message}`);
        if (i.fix) console.log(`    ${C.d('→')} ${i.fix}`);
      }
      const bad = r.items.filter((i) => i.level === 'fail').length;
      console.log(bad ? C.r(`\n  ${bad} thing(s) will stop experiments from running.`) : C.g('\n  Ready.'));
      return;
    }
    case 'suggest': {
      const r = ops.suggest({ lab });
      if (json) return out(r);
      if (!r.candidates.length) return console.log(C.d('No further commands found in package scripts, Makefile/justfile/Taskfile, CI configs or the README.'));
      console.log(C.b('Commands this project seems to use') + C.d(' (add with: twinlab probe add <id> "<command>")'));
      for (const c of r.candidates) console.log(`  ${c.cmd}  ${C.d(`← ${c.source}: ${c.why}`)}`);
      return;
    }
    case 'env': {
      const set = {}; const unset = a.all('unset');
      for (const kv of a.pos) { const i = kv.indexOf('='); if (i < 1) throw new Error('Usage: twinlab env NAME=value ... [--unset NAME]'); set[kv.slice(0, i)] = kv.slice(i + 1); }
      const r = ops.env({ lab, set, unset, fromExample: !!a.one('from-example') });
      if (json) return out(r);
      const keys = Object.keys(r.env);
      console.log(keys.length ? keys.map((k) => `  ${k}=${r.env[k]}`).join('\n') : C.d('  (no lab variables set)'));
      if (r.note) console.log(C.d(`  ${r.note}`));
      return;
    }
    case 'clean': {
      const r = ops.clean({ lab, all: !!a.one('all') });
      return json ? out(r) : console.log(`${C.g('✓')} ${r.lab}: removed ${r.cleaned} run cop${r.cleaned === 1 ? 'y' : 'ies'}; kept ${r.kept}`);
    }

    case 'init': {
      const source = a.pos[0];
      if (!source) throw new Error('init needs a source: a git URL, a folder, an .app, or cmd:<program>');
      const probes = a.all('probe').map((s) => { const i = s.indexOf('='); return { id: s.slice(0, i), cmd: s.slice(i + 1) }; });
      const env = Object.fromEntries(a.all('env').map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
      const r = await ops.init({ source, name: a.one('name'), probes, setup: a.one('setup'), online: !!a.one('online'), force: !!a.one('force'), noSetup: !!a.one('no-setup'), isolation: a.one('docker') || a.one('image') ? 'docker' : a.one('isolation'), image: a.one('image'), env, passEnv: a.all('pass-env'), exclude: a.all('exclude'), gitignore: !!a.one('gitignore'), onlyProbes: !!a.one('only-probes'), ref: a.one('ref') });
      if (json) return out(r);
      console.log(`${C.g('✓')} Lab ${C.b(r.name)} ready ${C.d(`(${r.kind}, ${r.stack.join('+') || 'unknown stack'}, isolation: ${r.isolation}, ${r.online ? 'network on' : 'offline'})`)}`);
      if (r.isolation === 'none') console.log(C.y('  ! No sandbox available on this system: experiments run unconfined (private HOME and scrubbed env only).'));
      console.log(C.d(`  copy: ${r.dir}/base`));
      if (r.probes.length) { console.log('  Probes (what gets observed):'); for (const p of r.probes) console.log(`    ${C.b(p.id)}  ${p.cmd}`); }
      console.log(`\n  Next: ${r.probes.length ? 'twinlab learn' : 'twinlab probe add <id> "<command>"  then  twinlab learn'}`);
      return;
    }

    case 'labs': {
      const ls = ops.list();
      if (json) return out(ls);
      if (!ls.length) return console.log('No labs yet. Start with: twinlab init <git-url | folder>');
      for (const l of ls) console.log(`${C.b(l.name)}  ${C.d(`${l.kind} · ${l.probes} probes · ${l.source}`)}`);
      return;
    }
    case 'use': return out(ops.use({ lab: a.pos[0] }));
    case 'info': {
      const i = ops.info({ lab });
      if (json) return out(i);
      console.log(`${C.b(i.name)} ${C.d(`${i.kind} · ${i.source} · isolation ${i.isolation}`)}`);
      console.log('Probes:'); for (const p of i.probes) console.log(`  ${C.b(p.id)}  ${p.cmd}`);
      console.log(i.behavior ? `\nBaseline behavior:\n${i.behavior}` : '\nNot learned yet: twinlab learn');
      return;
    }

    case 'probe': {
      const [sub, id, ...cmdParts] = a.pos;
      if (sub === 'add') {
        if (!id) throw new Error('Usage: twinlab probe add <id> "<command>"   or   twinlab probe add <id> --serve "npm start" --http / --http "POST /api {}"');
        const probe = a.one('serve')
          ? { id, serve: a.one('serve'), requests: a.all('http').length ? a.all('http') : ['/'], ...(a.one('port') ? { port: Number(a.one('port')) } : {}), ...(a.one('ready') ? { ready: a.one('ready') } : {}) }
          : { id, cmd: cmdParts.join(' ') };
        if (!probe.serve && !probe.cmd) throw new Error('probe add needs a command (or --serve)');
        const r = await ops.setProbes({ lab, add: [{ ...probe, ...(a.one('timeout') ? { timeout: Number(a.one('timeout')) } : {}) }] });
        return json ? out(r) : console.log(`${C.g('✓')} probe ${id} added. ${C.d(r.note)}`);
      }
      if (sub === 'rm') { const r = await ops.setProbes({ lab, remove: [id] }); return json ? out(r) : console.log(`${C.g('✓')} probe ${id} removed.`); }
      const i = ops.info({ lab });
      for (const p of i.probes) console.log(`${C.b(p.id)}  ${p.serve ? `serve "${p.serve}" → ${(p.requests || ['/']).join(', ')}` : p.cmd}`);
      return;
    }

    case 'setup': { const r = await ops.setup({ lab, cmd: a.one('cmd') }); return json ? out(r) : console.log(`${C.g('✓')} setup done`); }

    case 'learn': {
      const r = await ops.learn({ lab, repeats: Number(a.one('repeats') || 3) });
      if (json) return out(r);
      console.log(`\n${C.b('Baseline behavior')} ${C.d(`(${r.outcomes} outcomes tracked, ${r.noisy.length} noisy)`)}\n${r.behavior}`);
      for (const h of r.hints || []) console.log(C.y(`\n! ${h}`));
      return;
    }

    case 'exec': {
      const r = await ops.exec({ lab, cmd: a.pos.join(' '), run: a.one('run'), timeout: Number(a.one('timeout') || 300) });
      if (json) return out(r);
      if (r.stdout) process.stdout.write(r.stdout.endsWith('\n') ? r.stdout : r.stdout + '\n');
      if (r.stderr) process.stdout.write(C.d(r.stderr));
      console.log(C.d(`\n[exit ${r.code}${r.timedOut ? ', timed out' : ''} · ${r.ms}ms]`));
      const files = Object.entries(r.filesWritten);
      if (files.length) { console.log(C.d('Files written (in the sandbox copy):')); for (const [f, h] of files.slice(0, 40)) console.log(C.d(`  ${h === 'deleted' ? '−' : '+'} ${f}`)); }
      return;
    }

    case 'try': {
      const changes = parseChanges(a);
      const r = await ops.experiment({ lab, name: a.one('name'), changes, repeats: Number(a.one('repeats') || 1) });
      if (json) return out(r);
      console.log(`\n${C.b(r.name)} ${C.d(`· run ${r.run}`)}`);
      if (r.status !== 'ok') return console.log(C.r(`  Could not apply the change: ${r.error}`));
      if (r.filesChanged?.length) console.log(C.d(`  files changed: ${r.filesChanged.slice(0, 12).join(', ')}${r.filesChanged.length > 12 ? ` (+${r.filesChanged.length - 12} more)` : ''}`));
      if (r.reinstalled?.length) console.log(C.d(`  dependencies reinstalled for this change: ${r.reinstalled.join('; ')}`));
      printEffects(r.effects);
      console.log(C.d(`\n  twinlab diff ${r.run} · twinlab promote ${r.run}`));
      return;
    }

    case 'sweep': {
      const spec = JSON.parse(fs.readFileSync(path.resolve(a.pos[0]), 'utf8'));
      const factors = (Array.isArray(spec) ? spec : spec.factors).map((f) => ({
        ...f, changes: f.changes.map((c) => (c.type === 'patch' && c.file && !c.diff ? { ...c, diff: fs.readFileSync(path.resolve(path.dirname(a.pos[0]), c.file), 'utf8') } : c)),
      }));
      const r = await ops.sweep({ lab, factors, pairs: a.one('no-pairs') ? false : a.one('pairs') ? true : (spec.pairs ?? 'auto'), repeats: Number(a.one('repeats') || spec.repeats || 1), concurrency: a.one('concurrency') ? Number(a.one('concurrency')) : undefined });
      if (json) return out(r);
      console.log(`\n${C.b('What each change causes')}`);
      for (const c of r.causes) {
        console.log(`\n  ${C.b(c.factor)}`);
        if (c.status !== 'ok') { console.log(C.r(`    did not apply: ${c.error?.split('\n')[0]}`)); continue; }
        if (!c.effects.length) console.log(C.g('    no observable effect'));
        for (const e of c.effects) console.log(`    → ${e}`);
      }
      if (r.interactions.length) {
        console.log(`\n${C.b('Interactions')} ${C.d('(combined behavior ≠ sum of parts)')}`);
        for (const i of r.interactions) {
          console.log(`\n  ${C.y(i.factors.join(' + '))}`);
          for (const e of i.emergent) console.log(`    ✦ ${e}`);
          for (const e of i.masked) console.log(`    ◌ ${e}`);
        }
      } else console.log(C.d('\nNo interactions between pairs.'));
      console.log(C.d(`\nSaved as sweep ${r.sweep}. twinlab report --open for the matrix.`));
      return;
    }

    case 'bisect': {
      const r = await ops.bisect({ lab, file: a.pos[0], outcome: a.one('outcome') });
      if (json) return out(r);
      if (!r.found) return console.log(C.y(r.message));
      console.log(`\n${C.b('Smallest cause')} ${C.d(`(${r.culprit.length} of ${r.totalHunks} pieces, found in ${r.tries} experiments)`)}`);
      for (const c of r.culprit) console.log(`  ${c.file}  ${C.d(`${c.change} · ${c.hunk}`)}`);
      console.log(`\n${r.patch}`);
      printEffects(r.effects);
      console.log(`\n${r.otherCause ? C.y(r.note) : C.d(r.note)}`);
      return;
    }

    case 'runs': {
      const rs = ops.runs({ lab });
      if (json) return out(rs);
      for (const r of rs) console.log(`${r.run}  ${C.d(r.kind.padEnd(10))} ${r.status === 'ok' ? `${String(r.effects).padStart(3)} effects` : C.r('  failed   ')}  ${r.name}`);
      return;
    }
    case 'show': {
      const r = ops.show({ lab, run: a.pos[0] });
      if (json) return out(r);
      console.log(`${C.b(r.name)} ${C.d(r.run)}`);
      if (r.status !== 'ok') return console.log(C.r(r.error));
      printEffects(r.effects);
      for (const o of r.observations || []) console.log(C.d(`\n── ${o.id} (exit ${o.exit}, ${o.ms}ms)\n${o.stdoutTail}`));
      return;
    }
    case 'diff': { const r = ops.diff({ lab, run: a.pos[0] }); return json ? out(r) : process.stdout.write(r.diff || '(no file changes)\n'); }

    case 'promote': {
      const r = ops.promote({ lab, run: a.pos[0], out: a.one('out'), apply: !!a.one('apply') });
      if (json) return out(r);
      if (r.patch) console.log(`${C.g('✓')} patch written: ${r.patch}`);
      else console.log('This experiment changed no files.');
      if (r.envNote) console.log(C.y(r.envNote));
      console.log(r.applied ? `${C.g('✓')} applied to ${ops.info({ lab }).source}` : C.d('Not applied to the real source. Review it, then: git apply <patch>  (or rerun with --apply)'));
      return;
    }

    case 'report': {
      const r = ops.report({ lab });
      console.log(r.report);
      if (a.one('open')) spawnSync(process.platform === 'darwin' ? 'open' : 'xdg-open', [r.report]);
      return;
    }

    default:
      throw new Error(`Unknown command: ${cmd}. Run twinlab help.`);
  }
}

main().catch((e) => { console.error(`\x1b[31m✗\x1b[0m ${e.message || e}`); process.exit(1); });
