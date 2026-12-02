import fs from 'node:fs';
// MCP server over stdio (newline-delimited JSON-RPC 2.0), so any AI agent can drive TwinLab.
import { createInterface } from 'node:readline';
import { ops, CHANGE_DOC } from './api.js';
import { setQuiet } from './util.js';

const lab = { type: 'string', description: 'Lab name. Omit to use the most recent lab.' };
const changes = {
  type: 'array', description: CHANGE_DOC,
  items: { type: 'object', properties: { type: { type: 'string', enum: ['replace', 'json', 'write', 'delete', 'patch', 'env', 'run'] } }, required: ['type'] },
};
const probe = {
  type: 'object',
  description: 'Either a shell command (cmd), or an HTTP probe: serve starts the app (PORT is set for it) and each request ("/path" or "POST /path {json}") becomes a tracked outcome with its status and body.',
  properties: { id: { type: 'string' }, cmd: { type: 'string' }, serve: { type: 'string' }, requests: { type: 'array', items: { type: 'string' } }, port: { type: 'number' }, timeout: { type: 'number', description: 'seconds' } },
  required: ['id'],
};

const TOOLS = [
  ['lab_init', 'Create an isolated experimental copy of a system: a git URL, a local folder, a macOS .app, or "cmd:<program>" for a black-box CLI. Detects how to install and observe it (tests, build, CLI). The real source is never modified.',
    { source: { type: 'string' }, name: { type: 'string', description: 'Letters, digits, dot, dash, underscore' }, probes: { type: 'array', items: probe, description: 'Extra observations to make, e.g. {"id":"smoke","cmd":"node cli.js run sample.txt"}' }, setup: { type: 'string', description: 'Override the install command' }, exclude: { type: 'array', items: { type: 'string' }, description: 'Paths to leave out of the copy (e.g. "data", ".git"). .env files are always left out.' }, force: { type: 'boolean', description: 'Rebuild an existing lab of the same name' } }, ['source'], 'init'],
  ['lab_list', 'List existing labs.', {}, [], 'list'],
  ['lab_info', 'Show a lab: source, isolation, probes, and the learned baseline behavior.', { lab }, [], 'info'],
  ['lab_probes', 'Add, replace or remove probes (commands whose behavior is observed). Re-run lab_learn afterwards.', { lab, add: { type: 'array', items: probe }, remove: { type: 'array', items: { type: 'string' } }, replace: { type: 'boolean' } }, [], 'setProbes'],
  ['lab_env', 'Set or remove environment variables every probe and experiment in this lab gets. Use made-up test values: .env files are never copied into a lab. Re-run lab_learn afterwards.', { lab, set: { type: 'object', additionalProperties: { type: 'string' } }, unset: { type: 'array', items: { type: 'string' } } }, [], 'env'],
  ['lab_check', 'Check a change before you hand it in: compares the working tree of a git repo (or base..head) against sandboxed runs of the base commit, and returns regressions, fixes and everything else that moved. Call this after editing code. Reuses the learned baseline, so repeat checks are fast.', { repo: { type: 'string', description: 'Path to the git repository (default: current directory)' }, base: { type: 'string' }, head: { type: 'string' } }, [], 'check'],
  ['lab_suggest', 'List candidate commands for observing this lab (package scripts, Makefile/justfile/Taskfile targets, CI steps, README snippets) with where each came from. Use it when a lab has no or weak probes, then add the right ones with lab_probes.', { lab }, [], 'suggest'],
  ['lab_learn', 'Run every probe several times on the untouched copy to learn normal behavior (exit codes, per-test results, files written, output, timing) and which outcomes are just noise.', { lab, repeats: { type: 'number', default: 3 } }, [], 'learn'],
  ['lab_experiment', 'Apply changes to a fresh copy, run all probes, and report every outcome that differs from the baseline (noise-aware).', { lab, name: { type: 'string' }, changes, repeats: { type: 'number', default: 1, description: 'Use 2-3 to catch changes that cause flakiness' } }, ['changes'], 'experiment'],
  ['lab_sweep', 'Causal discovery: try each factor alone and (for up to 6 factors) every pair, in parallel. Returns which factor causes which outcome and which pairs interact.', { lab, factors: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, changes }, required: ['name', 'changes'] } }, pairs: { type: 'boolean' }, repeats: { type: 'number' } }, ['factors'], 'sweep'],
  ['lab_bisect', 'Given a multi-hunk patch that causes some outcome, find the smallest set of hunks responsible (delta debugging).', { lab, diff: { type: 'string' }, outcome: { type: 'string', description: 'Substring of the outcome key, e.g. "test: applies discount". Omit for any exit/test change.' } }, ['diff'], 'bisect'],
  ['lab_exec', 'Run any shell command inside a fresh sandboxed copy (or inside a kept experiment copy via run) and see its output and the files it wrote. Use this to explore an unfamiliar system.', { lab, cmd: { type: 'string' }, run: { type: 'string' }, timeout: { type: 'number' } }, ['cmd'], 'exec'],
  ['lab_read', 'Read a file or list a directory in the lab copy (or in an experiment copy via run).', { lab, path: { type: 'string' }, run: { type: 'string' } }, [], 'read'],
  ['lab_runs', 'List past experiments.', { lab }, [], 'runs'],
  ['lab_show', 'Show one experiment\'s effects and output.', { lab, run: { type: 'string' } }, ['run'], 'show'],
  ['lab_diff', 'Show the file diff an experiment made.', { lab, run: { type: 'string' } }, ['run'], 'diff'],
  ['lab_promote', 'Write an experiment\'s changes as a patch file (inside the lab folder) for the real system. Never applies it: a human applies it with `twinlab promote <run> --apply` or git apply.', { lab, run: { type: 'string' } }, ['run'], 'promote'],
  ['lab_report', 'Write an HTML report of the baseline, experiments and cause→effect map. Returns its path.', { lab }, [], 'report'],
];

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const INSTRUCTIONS = 'TwinLab lets you experiment on a disposable, sandboxed copy of a system before changing the real one. After you edit code in a git repo, call lab_check to see what your change did (regressions, fixes, everything else that moved) before handing it in. To study a system: lab_init → lab_learn → lab_exec/lab_read to explore → lab_experiment or lab_sweep to find which changes cause which outcomes → lab_bisect to isolate a culprit → lab_promote to hand a patch to the human. If a lab has weak probes, lab_suggest lists commands the project uses; if learn reports missing variables, set test values with lab_env.';

export function toolList() {
  return TOOLS.map(([name, description, properties, required]) => ({ name, description, inputSchema: { type: 'object', properties, required } }));
}

/** Run one tool with schema-filtered arguments. Agents never get apply/out/online, whatever they send. */
export async function callTool(name, given) {
  const t = TOOLS.find((x) => x[0] === name);
  if (!t) { const e = new Error(`Unknown tool: ${name}`); e.unknown = true; throw e; }
  given = given && typeof given === 'object' ? given : {};
  const args = Object.fromEntries(Object.keys(t[2]).filter((k) => k in given).map((k) => [k, given[k]]));
  if (t[4] === 'promote') { args.apply = false; delete args.out; }
  const out = await ops[t[4]](args);
  if (t[4] === 'check' && out) delete out.markdown;
  return out;
}

export function startMcp() {
  setQuiet(true);
  const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    const { id, method, params } = msg;
    const reply = (result) => id !== undefined && send({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => id !== undefined && send({ jsonrpc: '2.0', id, error: { code, message } });
    try {
      if (method === 'initialize') {
        return reply({
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'twinlab', version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      if (method === 'ping') return reply({});
      if (method?.startsWith('notifications/')) return;
      if (method === 'tools/list') {
        return reply({ tools: toolList() });
      }
      if (method === 'tools/call') {
        try {
          const out = await callTool(params?.name, params?.arguments);
          return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
        } catch (e) {
          if (e.unknown) return fail(-32602, e.message);
          return reply({ content: [{ type: 'text', text: String(e.message || e) }], isError: true });
        }
      }
      fail(-32601, `Method not found: ${method}`);
    } catch (e) {
      fail(-32603, String(e.message || e));
    }
  });
}
