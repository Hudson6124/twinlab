// End-to-end tests: drive the real CLI and MCP server against fixture projects.
// Stacks whose toolchain is missing (go, cargo, pytest, bwrap…) are skipped, so CI covers what laptops can't.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'twinlab.js');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'twinlab-e2e-')));
const LABS = path.join(TMP, 'home');
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const sh = (cmd, opts = {}) => spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf8', ...opts });
const has = (cmd) => sh(`command -v ${cmd}`).status === 0;
const SANDBOX = (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) || (process.platform === 'linux' && has('bwrap'));
const PYTEST = has('python3') && sh('python3 -c "import pytest"').status === 0;

function raw(args, { env = {}, input, timeout = 240_000 } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, TWINLAB_HOME: LABS, ...env }, encoding: 'utf8', input, timeout });
}
function tl(args, opts) {
  const r = raw([...args, '--json'], opts);
  if (r.status !== 0) throw new Error(`twinlab ${args.join(' ')} exited ${r.status}\n${r.stderr}\n${r.stdout}`);
  return JSON.parse(r.stdout);
}
function fixture(name, files) {
  const d = path.join(TMP, 'src', name);
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), c);
  }
  return d;
}
const eff = (r, s) => r.effects.find((e) => e.key.includes(s));

// ---------------------------------------------------------------- core workflow (pricing example)
const pricing = path.join(TMP, 'src', 'pricing');
fs.mkdirSync(path.dirname(pricing), { recursive: true });
fs.cpSync(path.join(ROOT, 'examples', 'pricing-service'), pricing, { recursive: true });
fs.writeFileSync(path.join(pricing, '.env.local'), 'API_KEY=real-secret\n');
fs.writeFileSync(path.join(pricing, '.env.example'), 'API_KEY=\n');

test('init detects a Node project, leaves .env out of the copy, and is offline', () => {
  const r = tl(['init', pricing, '--name', 'pricing']);
  assert.equal(r.kind, 'dir');
  assert.deepEqual(r.stack, ['node']);
  assert.deepEqual(r.probes.map((p) => p.id).sort(), ['build', 'test']);
  assert.equal(r.online, false);
  assert.deepEqual(r.excluded, ['.env.local']);
  assert.ok(fs.existsSync(path.join(r.dir, 'base', '.env.example')));
  assert.ok(!fs.existsSync(path.join(r.dir, 'base', '.env.local')));
});

test('learn records tests, file writes and noise', () => {
  const r = tl(['learn', '--repeats', '3']);
  assert.match(r.behavior, /8 tests \(8 pass, 0 fail, 0 skip\)/);
  assert.match(r.behavior, /writes: dist\/catalog\.json/);
  assert.deepEqual(r.noisy, ['build › output']); // random request id in build output
});

test('every change type works and reports the right effects', () => {
  const json = tl(['try', '--set', 'config.json:discountThreshold=50']);
  assert.equal(eff(json, 'medium order').after, 'fail');
  assert.equal(eff(json, 'test › exit').after, '1');
  assert.deepEqual(json.filesChanged, ['config.json']);

  const rep = tl(['try', '--replace', "src/price.js::Math.round(x * 100)::Math.floor(x * 100)"]);
  assert.equal(eff(rep, 'round to cents').after, 'fail');

  const env = tl(['try', '--env=PRICE_MODE=legacy']);
  assert.equal(eff(env, 'large order').after, 'fail');
  assert.deepEqual(env.filesChanged, []);

  const write = tl(['try', '--write', 'test/extra.test.js::import t from "node:test"; t("added test", () => {});']);
  assert.equal(eff(write, 'test: added test').kind, 'appeared');

  const del = tl(['try', '--delete', 'build.js']);
  assert.equal(eff(del, 'build › exit').after, '1');
  assert.equal(eff(del, 'writes dist/catalog.json').kind, 'disappeared');

  const run = tl(['try', '--run', 'node -e "require(\'fs\').writeFileSync(\'config.json\', JSON.stringify({...require(\'./config.json\'), taxRate: 0.1}))"']);
  assert.ok(run.effects.length > 0);
  assert.deepEqual(run.filesChanged, ['config.json']);

  const patch = tl(['try', '--patch', path.join(ROOT, 'examples', 'pricing-service-refactor.diff')]);
  assert.equal(eff(patch, 'round to cents').after, 'fail');

  const change = tl(['try', '--change', JSON.stringify([{ type: 'json', path: 'config.json', set: { rounding: 'none' } }])]);
  assert.equal(eff(change, 'round to cents').after, 'fail');
});

test('a harmless change is reported as no effect (no false positives)', () => {
  const r = tl(['try', '--write', 'NOTES.md::just notes', '--repeats', '2']);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.effects, []);
});

test('a change that cannot apply is reported, not crashed', () => {
  const r = tl(['try', '--replace', 'src/price.js::text that is not there::x']);
  assert.equal(r.status, 'apply-failed');
  assert.match(r.error, /not found/);
});

test('exec runs a command in a fresh copy and reports files written', () => {
  const r = tl(['exec', 'node build.js && echo done']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /done/);
  assert.ok(r.filesWritten['dist/catalog.json']);
});

test('sweep finds single causes and the planted interaction', () => {
  const r = tl(['sweep', path.join(pricing, 'factors.json')]);
  const cause = (n) => r.causes.find((c) => c.factor === n).effects.join('\n');
  assert.match(cause('threshold $50'), /free shipping for an \$80 cart: pass → fail/);
  assert.match(cause('no rounding'), /totals round to cents: pass → fail/);
  assert.equal(r.interactions.length, 1);
  assert.deepEqual(r.interactions[0].factors, ['threshold $50', '20% discount']);
  assert.match(r.interactions[0].emergent[0], /free shipping for a \$90 cart/);
});

test('bisect finds the culprit hunk', () => {
  const r = tl(['bisect', path.join(ROOT, 'examples', 'pricing-service-refactor.diff')]);
  assert.equal(r.found, true);
  assert.equal(r.culprit.length, 1);
  assert.equal(r.culprit[0].file, 'src/price.js');
  assert.match(r.patch, /Math\.floor/);
  assert.equal(r.otherCause, false);
});

test('bisect notices a second, independent cause', () => {
  const diff = `diff --git a/config.json b/config.json
--- a/config.json
+++ b/config.json
@@ -4,3 +4,3 @@
   "discountPct": 10,
-  "rounding": "cents",
+  "rounding": "none",
   "freeShippingAt": 75
diff --git a/src/price.js b/src/price.js
--- a/src/price.js
+++ b/src/price.js
@@ -6,3 +6,3 @@
 export function round(x) {
-  return cfg.rounding === 'cents' ? Math.round(x * 100) / 100 : x;
+  return cfg.rounding === 'cents' ? Math.floor(x * 100) / 100 : x;
 }
`;
  const f = path.join(TMP, 'two-causes.diff');
  fs.writeFileSync(f, diff);
  const r = tl(['bisect', f, '--outcome', 'round to cents']);
  assert.equal(r.found, true);
  assert.equal(r.culprit.length, 1);
  assert.equal(r.otherCause, true);
  assert.ok(r.restPatch);
});

test('bisect says so when the patch does not cause the outcome', () => {
  const r = tl(['bisect', path.join(ROOT, 'examples', 'pricing-service-refactor.diff'), '--outcome', 'no such test']);
  assert.equal(r.found, false);
});

test('runs, show, diff, promote, report', () => {
  const runs = tl(['runs']);
  assert.ok(runs.length > 10);
  const last = runs.filter((r) => r.kind === 'experiment' && r.status === 'ok').at(-1);
  assert.equal(tl(['show', last.run]).run, last.run);
  const exp = runs.find((r) => r.name.includes('discountThreshold=50'));
  const d = tl(['diff', exp.run]);
  assert.match(d.diff, /-  "discountThreshold": 100,\n\+  "discountThreshold": 50/);
  const p = tl(['promote', exp.run]);
  assert.equal(p.applied, false);
  assert.ok(p.patch.startsWith(LABS));
  const rep = raw(['report']);
  assert.equal(rep.status, 0);
  const html = fs.readFileSync(rep.stdout.trim(), 'utf8');
  assert.match(html, /What causes what/);
  assert.match(html, /free shipping for a \$90 cart/);
});

test('promote --apply edits the real folder only when asked, and refuses when it has drifted', () => {
  const src = path.join(TMP, 'src', 'promote-me');
  fs.cpSync(pricing, src, { recursive: true });
  tl(['init', src, '--name', 'promo']);
  const r = tl(['try', '--set', 'config.json:taxRate=0.09']);
  assert.match(fs.readFileSync(path.join(src, 'config.json'), 'utf8'), /"taxRate": 0.08/); // untouched by try
  tl(['promote', r.run, '--apply']);
  assert.match(fs.readFileSync(path.join(src, 'config.json'), 'utf8'), /"taxRate": 0.09/);
  const again = raw(['promote', r.run, '--apply']);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /drifted/);
});

// ---------------------------------------------------------------- noise, flakiness, timing, timeouts, outputs
const behave = fixture('behave', {
  'package.json': JSON.stringify({ name: 'behave', type: 'module', scripts: { test: 'node --test' } }),
  'test/a.test.js': `import t from 'node:test'; import assert from 'node:assert';
t('stable', () => assert.ok(process.env.BREAK !== '1'));
t('coin flip', () => assert.ok(Math.random() < 0.5));`,
  'work.js': `import fs from 'node:fs';
const ms = Number(process.env.DELAY || 0); const end = Date.now() + ms; while (Date.now() < end) {}
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/data.bin', Buffer.from([0, 1, 2, 255, Number(process.env.BYTE || 7)]));
if (!process.env.SKIP_UNICODE) fs.writeFileSync('out/résumé ✓.txt', 'ünïcode');
console.log('worked');`,
});

test('noise model: a flaky test is learned as noise and not blamed on changes', () => {
  tl(['init', behave, '--name', 'behave', '--probe', 'work=node work.js', '--probe', 'slow=sleep 3', '--no-setup']);
  tl(['probe', 'add', 'slow', 'sleep 3', '--timeout', '1']);
  const b = tl(['learn', '--repeats', '8']);
  assert.ok(b.noisy.includes('test › test: coin flip'), `expected coin flip to be noisy, got ${b.noisy}`);
  const r = tl(['try', '--write', 'unrelated.txt::x']);
  assert.ok(!eff(r, 'coin flip'));
});

test('a change that makes a stable test flaky is reported as unstable', () => {
  const r = tl(['try', '--replace', "test/a.test.js::process.env.BREAK !== '1'::Math.random() < 0.5", '--repeats', '12']); // all 12 runs agreeing by chance: ~1 in 2000
  assert.equal(eff(r, 'test: stable').kind, 'unstable');
});

test('timeouts, binary and unicode outputs, disappearing files, slowdowns', () => {
  const info = tl(['info']);
  assert.match(info.behavior, /slow .*exits timeout/);
  assert.match(info.behavior, /out\/data\.bin/);
  assert.match(info.behavior, /résumé ✓\.txt/);
  const bin = tl(['try', '--env', 'BYTE=9']);
  assert.equal(eff(bin, 'writes out/data.bin').kind, 'changed');
  const gone = tl(['try', '--env', 'SKIP_UNICODE=1']);
  assert.equal(eff(gone, 'résumé').kind, 'disappeared');
  const slow = tl(['try', '--env', 'DELAY=1500']);
  assert.equal(eff(slow, 'work › time').kind, 'slower');
});

// ---------------------------------------------------------------- other stacks and sources
test('Makefile project with unnumbered ok lines', () => {
  const d = fixture('make', { Makefile: 'test:\n\t@echo "ok  addition works"\n\t@echo "not ok subtraction is wrong"\n\t@echo "2 checks, 1 failed"\n' });
  const r = tl(['init', d, '--name', 'make']);
  assert.deepEqual(r.stack, ['make']);
  const b = tl(['learn', '--repeats', '1']);
  assert.match(b.behavior, /2 tests \(1 pass, 1 fail, 0 skip\)/);
});

test('Python project with only a tests folder (no packaging)', { skip: !PYTEST && 'pytest not installed' }, () => {
  const d = fixture('py', {
    'calc.py': 'def add(a, b):\n    return a + b\n',
    'tests/test_calc.py': 'import sys, os\nsys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))\nfrom calc import add\n\ndef test_add():\n    assert add(2, 2) == 4\n\ndef test_add_neg():\n    assert add(-1, 1) == 0\n',
  });
  const r = tl(['init', d, '--name', 'py']);
  assert.deepEqual(r.stack, ['python']);
  assert.equal(r.probes[0].cmd, 'python3 -m pytest -q -rA -p no:cacheprovider tests');
  const b = tl(['learn', '--repeats', '1']);
  assert.match(b.behavior, /2 tests \(2 pass/);
  const x = tl(['try', '--replace', 'calc.py::a + b::a - b']);
  assert.equal(eff(x, 'test_add').after, 'fail');
});

test('Python virtualenv copied with the project points at the copy', { skip: !has('python3') && 'python3 missing' }, () => {
  const d = fixture('venvproj', { 'tests/test_x.py': 'def test_x():\n    assert True\n' });
  const v = sh(`python3 -m venv "${path.join(d, '.venv')}" --without-pip`);
  if (v.status !== 0) return;
  const r = tl(['init', d, '--name', 'venvproj', '--no-setup']);
  const cfg = fs.readFileSync(path.join(r.dir, 'base', '.venv', 'pyvenv.cfg'), 'utf8');
  if (cfg.includes(d)) assert.fail('pyvenv.cfg still points at the original folder');
  const act = fs.readFileSync(path.join(r.dir, 'base', '.venv', 'bin', 'activate'), 'utf8');
  assert.ok(!act.includes(d + '/.venv'), 'activate script still points at the original folder');
});

test('Go project', { skip: !has('go') && 'go not installed' }, () => {
  const d = fixture('go', {
    'go.mod': 'module example.com/calc\n\ngo 1.20\n',
    'calc.go': 'package calc\n\nfunc Add(a, b int) int { return a + b }\n',
    'calc_test.go': 'package calc\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) { if Add(2, 2) != 4 { t.Fatal("bad") } }\n',
  });
  tl(['init', d, '--name', 'go']);
  assert.match(tl(['learn', '--repeats', '1']).behavior, /1 tests \(1 pass/);
  assert.equal(eff(tl(['try', '--replace', 'calc.go::a + b::a - b']), 'TestAdd').after, 'fail');
});

test('Rust project', { skip: !has('cargo') && 'cargo not installed' }, () => {
  const d = fixture('rust', {
    'Cargo.toml': '[package]\nname = "calc"\nversion = "0.1.0"\nedition = "2021"\n',
    'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() { assert_eq!(super::add(2, 2), 4); }\n}\n',
  });
  tl(['init', d, '--name', 'rust']);
  assert.match(tl(['learn', '--repeats', '1']).behavior, /1 tests \(1 pass/);
  assert.equal(eff(tl(['try', '--replace', 'src/lib.rs::a + b::a - b']), 'tests::adds').after, 'fail');
});

test('git URL source (local bare repo)', () => {
  const work = fixture('gitwork', { 'package.json': JSON.stringify({ name: 'g', scripts: { test: 'node --test' } }), 'a.test.js': "require('node:test')('works', () => {});" });
  const bare = path.join(TMP, 'src', 'repo.git');
  const g = sh(`cd "${work}" && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init && git clone -q --bare . "${bare}"`);
  assert.equal(g.status, 0, g.stderr);
  const r = tl(['init', bare, '--name', 'fromgit']);
  assert.equal(r.kind, 'git');
  assert.match(tl(['learn', '--repeats', '1']).behavior, /1 tests \(1 pass/);
});

test('--gitignore and --exclude leave files out of the copy', () => {
  const d = fixture('ign', { 'package.json': '{"name":"i"}', '.gitignore': 'big/\n', 'big/blob.bin': 'x', 'data/db.sqlite': 'x', 'keep.txt': 'x' });
  assert.equal(sh(`cd "${d}" && git init -q`).status, 0);
  const r = tl(['init', d, '--name', 'ign', '--gitignore', '--exclude', 'data', '--no-setup']);
  const base = path.join(r.dir, 'base');
  assert.ok(!fs.existsSync(path.join(base, 'big')));
  assert.ok(!fs.existsSync(path.join(base, 'data')));
  assert.ok(fs.existsSync(path.join(base, 'keep.txt')));
});

test('projects in subfolders are found (monorepo / folder of projects)', () => {
  const d = fixture('mono', {
    'README.md': '# two apps\n',
    'apps/api/package.json': JSON.stringify({ name: 'api', scripts: { test: 'node --test' } }),
    'apps/api/a.test.js': "import test from 'node:test'; test('api works', () => {});\n",
    'tools/cli/package.json': JSON.stringify({ name: 'cli', scripts: { test: 'node --test' } }),
    'tools/cli/c.test.js': "import test from 'node:test'; test('cli works', () => {});\n",
  });
  const r = tl(['init', d, '--name', 'mono']);
  assert.deepEqual(r.probes.map((p) => p.id).sort(), ['apps/api:test', 'tools/cli:test']);
  const b = tl(['learn', '--lab', 'mono', '--repeats', '1']);
  assert.match(b.behavior, /api works|1 tests/);
  const t = tl(['try', '--lab', 'mono', '--replace', "tools/cli/c.test.js::() => {}::() => { throw new Error('x'); }"]);
  assert.ok(eff(t, 'tools/cli:test › test: cli works'), JSON.stringify(t.effects));
  assert.ok(!t.effects.some((e) => e.key.startsWith('apps/api')));
});

test('plain scripts with no tests still get a syntax check', () => {
  const d = fixture('scripts', { 'tool.py': 'print("hi")\n', 'lib/helper.js': 'module.exports = 1;\n' });
  const r = tl(['init', d, '--name', 'scripts']);
  const ids = r.probes.map((p) => p.id).sort();
  assert.ok(ids.includes('syntax-js'));
  if (has('python3')) assert.ok(ids.includes('syntax-python'));
  tl(['learn', '--lab', 'scripts', '--repeats', '1']);
  const t = tl(['try', '--lab', 'scripts', '--write', 'lib/helper.js::module.exports = (;']);
  assert.ok(eff(t, 'syntax-js › exit'), JSON.stringify(t.effects));
  if (has('python3')) {
    const u = tl(['try', '--lab', 'scripts', '--write', 'tool.py::print("hi"']);
    assert.ok(eff(u, 'syntax-python › exit'), JSON.stringify(u.effects));
  }
});

test('private keys and bytecode caches are left out; certificates stay', () => {
  const d = fixture('keys', {
    'deploy.pem': '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n',
    'ca.pem': '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n',
    'id_ed25519': '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n',
    '__pycache__/x.cpython-312.pyc': 'stale',
    'run.sh': 'echo ok\n',
  });
  const r = tl(['init', d, '--name', 'keys', '--probe', 'run=sh run.sh']);
  assert.deepEqual(r.excluded.sort(), ['deploy.pem', 'id_ed25519']);
  assert.ok(fs.existsSync(path.join(r.dir, 'base', 'ca.pem')));
  assert.ok(!fs.existsSync(path.join(r.dir, 'base', '__pycache__')));
});

test('missing environment variables get a hint, and lab variables fix it', () => {
  const d = fixture('needsenv', { 'check.js': "if (!process.env.API_KEY) { console.error('Missing required environment variable: API_KEY'); process.exit(1); }\nconsole.log('ok');\n" });
  tl(['init', d, '--name', 'needsenv', '--probe', 'check=node check.js']);
  const b = tl(['learn', '--lab', 'needsenv', '--repeats', '1']);
  assert.ok(b.hints.some((h) => /twinlab env/.test(h)), JSON.stringify(b.hints));
  const e = tl(['env', 'API_KEY=test-value', '--lab', 'needsenv']);
  assert.equal(e.env.API_KEY, 'test-value');
  const b2 = tl(['learn', '--lab', 'needsenv', '--repeats', '1']);
  assert.match(b2.behavior, /check.*exits 0/);
  assert.equal(b2.hints.length, 0);
  assert.equal(tl(['env', '--unset', 'API_KEY', '--lab', 'needsenv']).env.API_KEY, undefined);
});

test('a change that adds a dependency gets it installed before testing', { skip: !has('npm') && 'npm missing' }, () => {
  const d = fixture('adddep', {
    'package.json': JSON.stringify({ name: 'adddep', version: '1.0.0', private: true, scripts: { test: 'node check.js' } }),
    'check.js': "try { require('leftpadx'); console.log('ok 1 - dep loads'); } catch { console.log('not ok 1 - dep loads'); process.exit(1); }\n",
    'vendor/leftpadx/package.json': JSON.stringify({ name: 'leftpadx', version: '1.0.0', main: 'index.js' }),
    'vendor/leftpadx/index.js': 'module.exports = (s) => s;\n',
  });
  tl(['init', d, '--name', 'adddep']);
  tl(['learn', '--lab', 'adddep', '--repeats', '1']);
  const pkg = JSON.stringify({ name: 'adddep', version: '1.0.0', private: true, scripts: { test: 'node check.js' }, dependencies: { leftpadx: 'file:./vendor/leftpadx' } });
  const r = tl(['try', '--lab', 'adddep', '--write', `package.json::${pkg}`]);
  assert.ok(r.reinstalled?.some((c) => c.startsWith('npm install')), JSON.stringify(r.reinstalled));
  assert.ok(r.effects.some((e) => /dep loads/.test(e.key) || /test/.test(e.key)), JSON.stringify(r.effects.map((e) => e.key)));
  assert.ok(!r.effects.some((e) => e.regression), 'adding the dependency should fix, not break');
});

test('a probe whose tool is not installed gets a hint', () => {
  const d = fixture('notool', { 'a.txt': 'x\n' });
  tl(['init', d, '--name', 'notool', '--probe', 'b=twinlab-no-such-tool-xyz build']);
  const b = tl(['learn', '--lab', 'notool', '--repeats', '1']);
  assert.ok(b.hints.some((h) => h.includes('twinlab-no-such-tool-xyz') && h.includes('not installed')), JSON.stringify(b.hints));
});

test('black-box command (cmd:)', () => {
  const r = tl(['init', 'cmd:node', '--name', 'nodecli']);
  assert.equal(r.kind, 'command');
  tl(['learn', '--repeats', '1']);
  const x = tl(['try', '--env', 'NODE_OPTIONS=--definitely-not-a-flag']);
  assert.notEqual(eff(x, 'version › exit').after, '0');
});

test('macOS .app bundle', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const app = path.join(TMP, 'src', 'Fake.app');
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>fake</string><key>CFBundleIdentifier</key><string>com.example.fake</string></dict></plist>`);
  fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'fake'), '#!/bin/sh\necho "Fake 1.2.3 mode=${FAKE_MODE:-normal}"\n', { mode: 0o755 });
  const r = tl(['init', app, '--name', 'fakeapp']);
  assert.equal(r.kind, 'app');
  assert.equal(r.app.bundleId, 'com.example.fake');
  tl(['learn', '--repeats', '1']);
  const x = tl(['try', '--env', 'FAKE_MODE=debug']);
  assert.match(eff(x, 'version › output').detail.join('\n'), /mode=debug/);
});

// ---------------------------------------------------------------- safety
const S = { skip: !SANDBOX && 'no sandbox on this platform' };
const probeLab = fixture('probe-lab', { 'package.json': '{"name":"p"}' });

test('lab names and run ids cannot escape', () => {
  const victim = path.join(TMP, 'victim');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, 'f'), 'keep');
  const r = raw(['init', pricing, '--name', '../victim', '--force']);
  assert.notEqual(r.status, 0);
  assert.ok(fs.existsSync(path.join(victim, 'f')));
  assert.notEqual(raw(['show', '../../etc']).status, 0);
});

test('changes cannot land outside the copy through symlinks', () => {
  const outside = path.join(TMP, 'outside');
  fs.mkdirSync(outside);
  const d = fixture('linky', { 'package.json': JSON.stringify({ name: 'l', scripts: { test: 'node -e 1' } }) });
  fs.symlinkSync(outside, path.join(d, 'link'));
  tl(['init', d, '--name', 'linky']);
  tl(['learn', '--repeats', '1']);
  const r = tl(['try', '--write', 'link/escaped.txt::pwned']);
  assert.equal(r.status, 'apply-failed');
  assert.match(r.error, /symlink/);
  assert.deepEqual(fs.readdirSync(outside), []);
  const ok = tl(['try', '--write', 'fine.txt::x']); // a folder symlink in the project must not break experiments
  assert.equal(ok.status, 'ok');
});

test('sandbox: writes outside the run folder are denied', S, () => {
  tl(['init', probeLab, '--name', 'probe-lab', '--no-setup']);
  const target = path.join(TMP, 'escape.txt');
  const r = tl(['exec', `echo x > "${target}"; echo x > /tmp/twinlab-e2e-escape; echo x > "$TMPDIR/own" && echo own-ok`]);
  assert.ok(!fs.existsSync(target));
  assert.ok(!fs.existsSync('/tmp/twinlab-e2e-escape'));
  assert.match(r.stdout, /own-ok/);
});

test('sandbox: the original folder and .env files are unreadable', S, () => {
  tl(['use', 'pricing']);
  const r = tl(['exec', `cat "${path.join(pricing, 'config.json')}" > /dev/null 2>&1 && echo SRC || echo no-src; cat "${path.join(pricing, '.env.local')}" 2>/dev/null || echo no-env; cat .env.example > /dev/null && echo example-ok`]);
  assert.match(r.stdout, /no-src/);
  assert.match(r.stdout, /no-env/);
  assert.match(r.stdout, /example-ok/);
});

test('sandbox: secrets in the home folder are unreadable', { skip: (!SANDBOX || !fs.existsSync(path.join(os.homedir(), '.ssh'))) && 'needs a sandbox and ~/.ssh' }, () => {
  const r = tl(['exec', `ls "${path.join(os.homedir(), '.ssh')}" > /dev/null 2>&1 && echo READABLE || echo blocked`]);
  assert.match(r.stdout, /blocked/);
});

test('sandbox: network is off by default and can be turned on', S, () => {
  const probe = `node -e "require('net').connect({host:'1.1.1.1',port:443,timeout:4000}).on('connect',()=>{console.log('NET');process.exit(0)}).on('error',e=>{console.log('blocked '+e.code);process.exit(0)}).on('timeout',()=>{console.log('blocked timeout');process.exit(0)})"`;
  assert.match(tl(['exec', probe]).stdout, /blocked/);
  tl(['network', 'on']);
  if (process.env.TWINLAB_TEST_NETWORK === '1') assert.match(tl(['exec', probe]).stdout, /NET/);
  tl(['network', 'off']);
});

test('environment: only allowlisted variables reach experiments', () => {
  const r = tl(['exec', 'echo "secret=${MY_SECRET_TOKEN:-none} home=$HOME"'], { env: { MY_SECRET_TOKEN: 'leak' } });
  assert.match(r.stdout, /secret=none/);
  assert.ok(!r.stdout.includes(os.homedir() + ' '));
  tl(['init', probeLab, '--name', 'passenv', '--no-setup', '--force', '--pass-env', 'MY_OK_VAR']);
  assert.match(tl(['exec', 'echo "v=$MY_OK_VAR"'], { env: { MY_OK_VAR: 'yes' } }).stdout, /v=yes/);
});

// ---------------------------------------------------------------- MCP
test('MCP: every tool answers, and agents cannot apply, escape or turn on the network', () => {
  tl(['use', 'pricing']);
  const runs = tl(['runs']);
  const exp = runs.find((r) => r.name.includes('discountThreshold=50')).run;
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ];
  const calls = [
    ['lab_list', {}], ['lab_info', {}], ['lab_runs', {}], ['lab_read', { path: 'config.json' }], ['lab_read', { path: '.' }],
    ['lab_exec', { cmd: 'echo hello' }], ['lab_experiment', { changes: [{ type: 'json', path: 'config.json', set: { discountPct: 20 } }] }],
    ['lab_show', { run: exp }], ['lab_diff', { run: exp }], ['lab_promote', { run: exp, apply: true, out: path.join(TMP, 'evil.diff') }],
    ['lab_report', {}], ['lab_probes', { add: [{ id: 'extra', cmd: 'echo extra' }] }], ['lab_probes', { remove: ['extra'] }],
    ['lab_sweep', { factors: [{ name: 'a', changes: [{ type: 'env', vars: { PRICE_MODE: 'legacy' } }] }] }],
    ['lab_bisect', { diff: fs.readFileSync(path.join(ROOT, 'examples', 'pricing-service-refactor.diff'), 'utf8') }],
    ['lab_learn', { repeats: 1 }],
    ['lab_init', { source: pricing, name: '../escape', force: true }],
    ['lab_init', { source: probeLab, name: 'mcp-made', online: true }],
    ['lab_read', { path: '../../../../etc/hosts' }],
    ['no_such_tool', {}],
    ['lab_env', { set: { FEATURE_X: 'on' } }],
  ];
  calls.forEach(([name, args], i) => msgs.push({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name, arguments: args } }));
  const r = raw(['mcp'], { input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n', timeout: 400_000 });
  const res = Object.fromEntries(r.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.equal(res[1].result.serverInfo.name, 'twinlab');
  assert.equal(res[2].result.tools.length, 18);
  const text = (i) => res[100 + i].result?.content?.[0]?.text;
  const isErr = (i) => !!res[100 + i].result?.isError || !!res[100 + i].error;
  for (let i = 0; i <= 15; i++) assert.ok(!isErr(i), `${calls[i][0]} failed: ${text(i)}`);
  const promo = JSON.parse(text(9));
  assert.equal(promo.applied, false);
  assert.ok(!fs.existsSync(path.join(TMP, 'evil.diff')));
  assert.ok(promo.patch.startsWith(LABS));
  assert.match(fs.readFileSync(path.join(pricing, 'config.json'), 'utf8'), /"discountThreshold": 100/);
  assert.ok(isErr(16) && /Invalid lab name/.test(text(16)));
  assert.equal(JSON.parse(text(17)).online, false, 'agent must not be able to create an online lab');
  assert.ok(isErr(18));
  assert.ok(!isErr(20) && JSON.parse(text(20)).env.FEATURE_X === 'on', text(20));
  assert.ok(res[100 + 19].error);
});


// ---------------------------------------------------------------- check (local + what the GitHub Action runs)
const git = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };

test('check: compares the working tree with the base commit and sorts regressions from fixes', () => {
  const repo = path.join(TMP, 'src', 'checkrepo');
  fs.cpSync(path.join(ROOT, 'examples', 'pricing-service'), repo, { recursive: true });
  git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
  const clean = raw(['check', repo, '--json']);
  assert.notEqual(clean.status, 0);
  assert.match(clean.stderr, /working tree is clean/);

  fs.writeFileSync(path.join(repo, 'src', 'price.js'), fs.readFileSync(path.join(repo, 'src', 'price.js'), 'utf8').replace('Math.round(x * 100)', 'Math.floor(x * 100)'));
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'untracked file\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
  const md = path.join(TMP, 'check.md');
  const r = raw(['check', repo, '--json', '--markdown', md]);
  assert.equal(r.status, 1, 'regressions fail the command');
  const j = JSON.parse(r.stdout);
  assert.ok(j.classified.regressions.some((e) => e.key === 'test › test: totals round to cents'));
  assert.ok(j.files.includes('notes.txt'), 'untracked files are part of the change');
  assert.ok(!j.files.includes('.env'), 'secrets never are');
  const text = fs.readFileSync(md, 'utf8');
  assert.match(text, /^<!-- twinlab-check -->/);
  assert.match(text, /❌ \*\*\d+ regressions?\*\*/);

  // The next check reuses the learned baseline; --fail-on never keeps the exit code 0.
  git(repo, 'commit', '-qam', 'broken rounding');
  fs.writeFileSync(path.join(repo, 'src', 'price.js'), fs.readFileSync(path.join(repo, 'src', 'price.js'), 'utf8').replace('Math.floor(x * 100)', 'Math.round(x * 100)'));
  const fixed = raw(['check', repo, '--json', '--fail-on', 'never']);
  assert.equal(fixed.status, 0);
  const f = JSON.parse(fixed.stdout);
  assert.ok(f.classified.fixes.some((e) => e.key === 'test › test: totals round to cents'), JSON.stringify(f.classified));
  assert.equal(f.classified.regressions.length, 0);

  // base..head, like a pull request
  const head = git(repo, 'rev-parse', 'HEAD');
  const pr = JSON.parse(raw(['check', repo, '--json', '--base', 'HEAD~1', '--head', head, '--fail-on', 'never']).stdout);
  assert.ok(pr.classified.regressions.length >= 1);
});

// ---------------------------------------------------------------- HTTP probes
test('HTTP probe: starts the app, tracks each response, ignores timestamps', () => {
  const d = fixture('web', {
    'server.js': `const http = require('http');
const LIMIT = Number(process.env.LIMIT || 3);
http.createServer((req, res) => {
  if (req.url === '/api/items') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ items: [1,2,3,4].slice(0, LIMIT), at: new Date().toISOString() })); }
  if (req.url === '/') return res.end('<h1>Shop</h1>');
  res.statusCode = 404; res.end('nope');
}).listen(process.env.PORT, '127.0.0.1');
`,
  });
  tl(['init', d, '--name', 'web', '--probe', 'x=true', '--only-probes']);
  tl(['probe', 'rm', 'x', '--lab', 'web']);
  tl(['probe', 'add', 'api', '--serve', 'node server.js', '--http', '/', '--http', '/api/items', '--http', '/missing', '--lab', 'web']);
  const b = tl(['learn', '--lab', 'web', '--repeats', '2']);
  assert.equal(b.noisy.length, 0, 'timestamps in bodies are not noise-worthy');
  assert.match(b.behavior, /already failing: GET \/missing/);
  const t = tl(['try', '--lab', 'web', '--env', 'LIMIT=2']);
  assert.ok(eff(t, 'writes .twinlab-http/GET_api_items.txt'), JSON.stringify(t.effects));
  assert.ok(!eff(t, 'GET_.txt'));
  const broken = tl(['try', '--lab', 'web', '--write', 'server.js::syntax error(']);
  assert.ok(eff(broken, 'test: server started'));
});

// ---------------------------------------------------------------- understanding unfamiliar projects
test('CI config supplies checks when the project has no test script', () => {
  const d = fixture('cionly', {
    'check.sh': 'echo "ok - totals add up"\n',
    '.github/workflows/ci.yml': 'jobs:\n  t:\n    steps:\n      - uses: actions/checkout@v4\n      - run: sh check.sh\n      - run: ./deploy.sh ${{ secrets.KEY }}\n',
  });
  const r = tl(['init', d, '--name', 'cionly']);
  assert.deepEqual(r.probes.map((p) => p.cmd), ['sh check.sh']);
  const b = tl(['learn', '--lab', 'cionly', '--repeats', '1']);
  assert.match(b.behavior, /exits 0/);
});

test('suggest and doctor explain an unfamiliar project', () => {
  const d = fixture('explain', {
    'package.json': JSON.stringify({ name: 'x', scripts: { 'check:types': 'echo types', start: 'node server.js' } }),
    'Makefile': 'smoke:\n\techo smoke\n',
    'README.md': '# x\n\n```sh\n$ npm run check:types\nmake smoke\n```\n',
    '.env.example': 'API_URL=http://localhost:1234\nAPI_KEY=\n',
  });
  tl(['init', d, '--name', 'explain', '--no-setup']);
  const s = tl(['suggest', '--lab', 'explain']);
  const cmds = s.candidates.map((c) => c.cmd);
  assert.ok(cmds.includes('npm run --silent check:types'));
  assert.ok(cmds.includes('make smoke'));
  assert.ok(!cmds.some((c) => /start/.test(c)), 'long-running scripts are not suggested as checks');
  const doc = tl(['doctor', d]);
  assert.ok(doc.items.some((i) => i.topic === 'env' && /API_URL/.test(i.message)));
  const e = tl(['env', '--from-example', '--lab', 'explain']);
  assert.deepEqual(e.env, { API_URL: 'http://localhost:1234', API_KEY: 'test' });
  const missing = tl(['doctor', fixture('needs-tool', { 'justfile': 'test:\n\tsome-missing-tool-xyz\n', 'Taskfile.yml': '' })]);
  assert.ok(missing.items.some((i) => i.level !== 'ok' || i.topic === 'checks'));
});

test('Ruby project (rake test)', { skip: !(has('ruby') && has('bundle')) && 'ruby/bundler not installed' }, () => {
  const d = fixture('rb', {
    'Rakefile': "task :test do\n  load 'test/calc_test.rb'\nend\n",
    'lib/calc.rb': 'def add(a, b) = a + b\n',
    'test/calc_test.rb': "require_relative '../lib/calc'\nputs(add(2, 2) == 4 ? 'ok - adds' : 'not ok - adds')\n",
  });
  const r = tl(['init', d, '--name', 'rb', '--probe', 'test=rake test']);
  assert.ok(r.probes.some((p) => p.cmd === 'rake test'));
  tl(['learn', '--lab', 'rb', '--repeats', '1']);
  const t = tl(['try', '--lab', 'rb', '--replace', 'lib/calc.rb::a + b::a - b']);
  assert.ok(eff(t, 'test › test: adds'), JSON.stringify(t.effects));
});

test('Deno project', { skip: !has('deno') && 'deno not installed' }, () => {
  const d = fixture('deno', {
    'deno.json': '{}',
    'math.ts': 'export const add = (a: number, b: number) => a + b;\n',
    'math_test.ts': "import { add } from './math.ts';\nDeno.test('adds', () => { if (add(2, 2) !== 4) throw new Error('bad'); });\n",
  });
  const r = tl(['init', d, '--name', 'deno']);
  assert.deepEqual(r.stack, ['deno']);
  const b = tl(['learn', '--lab', 'deno', '--repeats', '1']);
  assert.match(b.behavior, /1 tests \(1 pass/);
  const t = tl(['try', '--lab', 'deno', '--replace', 'math.ts::a + b::a - b']);
  assert.ok(eff(t, 'test: adds'), JSON.stringify(t.effects));
});

test('R Markdown analysis and shell scripts', { skip: !has('Rscript') && 'R not installed' }, () => {
  const ok = sh(`Rscript -e 'cat(requireNamespace("knitr", quietly=TRUE))'`).stdout.trim() === 'TRUE';
  const d = fixture('rmd', { 'analysis.Rmd': '```{r}\nx <- c(1, 2, 3)\nmean(x)\n```\n', 'tools/run.sh': 'echo hi\n' });
  const r = tl(['init', d, '--name', 'rmd']);
  assert.ok(r.probes.some((p) => p.id === 'run-analysis'));
  if (!ok) return;
  tl(['learn', '--lab', 'rmd', '--repeats', '1']);
  const t = tl(['try', '--lab', 'rmd', '--replace', 'analysis.Rmd::c(1, 2, 3)::c(1, 2, 30)']);
  assert.ok(eff(t, 'writes .twinlab-out/analysis.md'), JSON.stringify(t.effects));
});

test('syntax fallback covers shell scripts', () => {
  const d = fixture('shonly', { 'deploy.sh': 'echo hi\n', 'lib/util.sh': 'f() { echo ok; }\n' });
  const r = tl(['init', d, '--name', 'shonly']);
  assert.ok(r.probes.some((p) => p.id === 'syntax-shell'));
  tl(['learn', '--lab', 'shonly', '--repeats', '1']);
  const t = tl(['try', '--lab', 'shonly', '--write', 'lib/util.sh::f() { echo ok;']);
  assert.ok(eff(t, 'syntax-shell › exit'));
});

const DOCKER = (has('docker') && sh('docker info >/dev/null 2>&1').status === 0) ? 'docker' : (has('podman') && sh('podman info >/dev/null 2>&1').status === 0) ? 'podman' : null;
test('docker isolation: runs in a container with only the run folder mounted', { skip: !DOCKER && 'docker not running' }, () => {
  const r = tl(['init', pricing, '--name', 'dock', '--docker', '--image', 'node:22-slim'], { timeout: 900_000 });
  assert.equal(r.isolation, 'docker');
  assert.equal(r.image, 'node:22-slim');
  const b = tl(['learn', '--lab', 'dock', '--repeats', '1'], { timeout: 900_000 });
  assert.match(b.behavior, /8 tests \(8 pass/);
  const t = tl(['try', '--lab', 'dock', '--set', 'config.json:discountThreshold=50'], { timeout: 900_000 });
  assert.ok(eff(t, 'test: free shipping'), JSON.stringify(t.effects));
  // A file outside every mount (TMP is only a parent of the lab folder) must not be visible in the container.
  const planted = path.join(TMP, 'outside-the-mounts.txt');
  fs.writeFileSync(planted, 'host secret\n');
  const peek = tl(['exec', '--lab', 'dock', `cat ${planted} 2>&1 | head -1; cat /etc/os-release | head -1; node -e "require('net').connect({host:'1.1.1.1',port:443}).on('error',e=>console.log('net '+e.code))"`]);
  assert.doesNotMatch(peek.stdout, /host secret/, 'files outside the run folder are not visible');
  assert.match(peek.stdout, /No such file/);
  assert.match(peek.stdout, /Debian|Ubuntu|Alpine/i);
  assert.match(peek.stdout, /net E/);
});

// ---------------------------------------------------------------- HTTP API
test('serve: local HTTP API needs the token and refuses browsers', async () => {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [CLI, 'serve', '--port', '0'], { env: { ...process.env, TWINLAB_HOME: LABS, TWINLAB_TOKEN: 'test-token-123' } });
  let out = '';
  await new Promise((res) => child.stdout.on('data', (d) => { out += d; if (/token:/.test(out)) res(); }));
  const port = out.match(/127\.0\.0\.1:(\d+)/)[1];
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/tools`)).status, 401);
    assert.equal((await fetch(`${base}/tools`, { headers: { authorization: 'Bearer test-token-123', origin: 'https://evil.example' } })).status, 403);
    const list = await (await fetch(`${base}/tools`, { headers: { authorization: 'Bearer test-token-123' } })).json();
    assert.equal(list.tools.length, 18);
    const r = await (await fetch(`${base}/tools/lab_list`, { method: 'POST', headers: { authorization: 'Bearer test-token-123' }, body: '{}' })).json();
    assert.equal(r.ok, true);
    assert.ok(Array.isArray(r.result));
    const bad = await fetch(`${base}/tools/lab_info`, { method: 'POST', headers: { authorization: 'Bearer test-token-123' }, body: JSON.stringify({ lab: '../../etc' }) });
    assert.equal(bad.status, 400);
  } finally { child.kill(); }
});

// ---------------------------------------------------------------- housekeeping
test('labs, info, network, clean, rm', () => {
  const labs = tl(['labs']).map((l) => l.name);
  assert.ok(labs.includes('pricing') && labs.includes('behave'));
  assert.equal(tl(['network', 'on', '--lab', 'behave']).network, 'on');
  assert.equal(tl(['info', '--lab', 'behave']).online, true);
  const c = tl(['clean', '--lab', 'pricing']);
  assert.ok(c.cleaned > 0);
  assert.ok(tl(['runs', '--lab', 'pricing']).length > 0, 'clean keeps results');
  tl(['rm', 'behave']);
  assert.ok(!tl(['labs']).some((l) => l.name === 'behave'));
  assert.ok(fs.existsSync(path.join(behave, 'work.js')), 'rm never touches the source');
  assert.notEqual(raw(['rm', '../x']).status, 0);
});
