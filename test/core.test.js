import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTests, normalize, summarize, compare } from '../src/observe.js';
import { splitDiff, buildPatch } from '../src/discover.js';

test('parses node:test spec, TAP, jest, pytest, go and cargo output', () => {
  const t = parseTests([
    '✔ adds numbers (0.4ms)', '✖ handles nulls (1.2ms)', '✖ failing tests:', '✖ handles nulls (1.2ms)',
    'ok 1 - tap passes', 'not ok 2 - tap fails', 'ok 3 - tap skipped # SKIP no db',
    'PASSED tests/test_a.py::test_one', 'FAILED tests/test_a.py::test_two - AssertionError',
    '--- PASS: TestGo (0.00s)', '--- FAIL: TestGoBad (0.01s)', 'ok  \texample.com/calc\t(cached)', 'FAIL\texample.com/bad\t0.01s',
    'test parser::works ... ok', 'test parser::breaks ... FAILED',
    ' ✓ src/a.test.ts > suite > vitest case 3ms', '✖ 15 problems (15 errors, 0 warnings)',
  ].join('\n'));
  assert.deepEqual(t, {
    'adds numbers': 'pass', 'handles nulls': 'fail', 'tap passes': 'pass', 'tap fails': 'fail', 'tap skipped': 'skip',
    'tests/test_a.py::test_one': 'pass', 'tests/test_a.py::test_two': 'fail', TestGo: 'pass', TestGoBad: 'fail',
    'parser::works': 'pass', 'parser::breaks': 'fail', 'src/a.test.ts > suite > vitest case': 'pass',
  });
});

test('normalize hides durations, timestamps, paths and addresses', () => {
  const n = normalize('ran in 12.5ms at 2026-01-02T03:04:05Z from /tmp/x/tree/a.js 0xdeadbeef00', ['/tmp/x/tree']);
  assert.equal(n, 'ran in <DUR> at <TS> from <TREE>/a.js <ADDR>');
});

const obs = (code, tests, out = 'same') => ({ probes: [{ id: 'test', code, timedOut: false, ms: 100, outHash: out, tests, files: {}, stdout: '', stderr: '' }] });

test('compare reports real effects and ignores baseline noise', () => {
  const base = summarize([obs(0, { a: 'pass', b: 'pass' }, 'h1'), obs(0, { a: 'pass', b: 'pass' }, 'h2'), obs(0, { a: 'pass', b: 'pass' }, 'h3')]);
  assert.deepEqual(Object.keys(base.noisy), ['test › output']);
  const effects = compare(base, [obs(1, { a: 'pass', b: 'fail' }, 'h9')]);
  assert.deepEqual(effects.map((e) => [e.key, e.after]), [['test › exit', '1'], ['test › test: b', 'fail']]);
});

test('compare flags changes that make a result unstable', () => {
  const base = summarize([obs(0, { a: 'pass' }), obs(0, { a: 'pass' })]);
  const effects = compare(base, [obs(0, { a: 'pass' }), obs(1, { a: 'fail' })]);
  assert.ok(effects.some((e) => e.key === 'test › test: a' && e.kind === 'unstable'));
});

test('splitDiff/buildPatch round-trip hunks', () => {
  const diff = `diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -1,2 +1,2 @@
-a
+A
 b
@@ -10,2 +10,2 @@
 c
-d
+D
diff --git a/y.js b/y.js
new file mode 100644
--- /dev/null
+++ b/y.js
@@ -0,0 +1 @@
+new
`;
  const p = splitDiff(diff);
  assert.equal(p.units.length, 3);
  assert.deepEqual(p.units.map((u) => u.file), ['x.js', 'x.js', 'y.js']);
  assert.equal(buildPatch(p, p.units), diff);
  const only2 = buildPatch(p, [p.units[1]]);
  assert.ok(only2.includes('+D') && !only2.includes('+A') && !only2.includes('y.js'));
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safePath } from '../src/experiment.js';
import { labPath } from '../src/lab.js';

test('lab names cannot leave the labs folder', () => {
  for (const bad of ['../x', '..', 'a/b', '/etc', '', '.hidden', 'a..b']) assert.throws(() => labPath(bad), /Invalid lab name/);
  assert.ok(labPath('my-lab_1.0').endsWith(path.join('labs', 'my-lab_1.0')));
});

test('changes cannot escape the copy through paths or symlinks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-out-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.symlinkSync(outside, path.join(root, 'link'));
  assert.ok(safePath(root, 'src/new.js').endsWith('src/new.js'));
  assert.throws(() => safePath(root, '../evil'), /escapes/);
  assert.throws(() => safePath(root, '/etc/passwd'), /relative/);
  assert.throws(() => safePath(root, 'link/escaped.txt'), /symlink/);
  fs.rmSync(root, { recursive: true }); fs.rmSync(outside, { recursive: true });
});

test('unnumbered ok / not ok lines from custom check scripts count as tests', () => {
  assert.deepEqual(parseTests('ok  banner minimum base\nnot ok privacy floor merges small groups\n86 passed, 0 failed'), {
    'banner minimum base': 'pass', 'privacy floor merges small groups': 'fail',
  });
});

test('parses dotnet, XCTest, ctest, deno, phpunit testdox and ExUnit output', () => {
  const t = parseTests([
    '  Passed Shop.Tests.Cart_adds_items [12 ms]', '  Failed Shop.Tests.Cart_totals [3 ms]',
    "Test Case '-[ShopTests.CartTests testAdd]' passed (0.001 seconds).", "Test Case '-[ShopTests.CartTests testTotal]' failed (0.002 seconds).",
    '1/2 Test #1: unit_math ........................   Passed    0.01 sec', '2/2 Test #2: unit_io ..........................***Failed    0.02 sec',
    'adds two numbers ... ok (3ms)', 'parses dates ... FAILED (1ms)',
    ' ✔ Cart can add', ' ✘ Cart can total',
    '  * test sums a list (0.02ms) [L#5]',
  ].join('\n'));
  assert.equal(t['Shop.Tests.Cart_adds_items'], 'pass');
  assert.equal(t['Shop.Tests.Cart_totals'], 'fail');
  assert.equal(t['-[ShopTests.CartTests testAdd]'], 'pass');
  assert.equal(t['-[ShopTests.CartTests testTotal]'], 'fail');
  assert.equal(t.unit_math, 'pass');
  assert.equal(t.unit_io, 'fail');
  assert.equal(t['adds two numbers'], 'pass');
  assert.equal(t['parses dates'], 'fail');
  assert.equal(t['Cart can add'], 'pass');
  assert.equal(t['Cart can total'], 'fail');
  assert.equal(t['sums a list'], 'pass');
});

test('reads checks and installs from CI configs, skipping deploys and secrets', async () => {
  const { ciCommands } = await import('../src/ci.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'twinlab-ci-'));
  fs.mkdirSync(path.join(d, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(d, '.github', 'workflows', 'ci.yml'), [
    'jobs:', '  test:', '    steps:', '      - uses: actions/checkout@v4',
    '      - run: bundle install', '      - name: Tests', '        run: |', '          bundle exec rake test', '          bundle exec rubocop',
    '      - run: ./deploy.sh ${{ secrets.TOKEN }}', '      - run: echo done',
    '      - name: Web', '        working-directory: web', '        run: npm test',
  ].join('\n'));
  fs.writeFileSync(path.join(d, '.github', 'workflows', 'release.yml'), 'jobs:\n  r:\n    steps:\n      - run: npm publish\n');
  fs.writeFileSync(path.join(d, '.gitlab-ci.yml'), 'test:\n  script:\n    - mix test\n    - curl -X POST https://example.com\n');
  const ci = ciCommands(d);
  assert.deepEqual(ci.setup, ['bundle install']);
  assert.deepEqual(ci.checks.map((c) => c.cmd), ['bundle exec rake test', 'bundle exec rubocop', "cd 'web' && npm test", 'mix test']);
  fs.rmSync(d, { recursive: true, force: true });
});

test('docker mode mounts only the run folder, keeps the network off and forwards only lab variables', async () => {
  const { dockerArgs } = await import('../src/sandbox.js');
  const args = dockerArgs({ image: 'python:3.12' }, 'pytest -q', {
    cwd: '/labs/x/runs/e-1/tree', writable: ['/labs/x/runs/e-1'], online: false, uid: 501, gid: 20,
    env: { HOME: '/labs/x/runs/e-1/home', API_KEY: 'test', PATH: '/usr/bin', npm_config_cache: '/Users/me/.npm', DOCKER_HOST: 'unix:///x' },
  });
  assert.deepEqual(args.slice(0, 7), ['run', '--rm', '--init', '--network', 'none', '--entrypoint', '/bin/sh']);
  assert.ok(args.includes('/labs/x/runs/e-1:/labs/x/runs/e-1'));
  assert.ok(!args.some((a) => a.startsWith('/Users/me')), 'host-only paths are not mounted or forwarded');
  const envs = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []));
  assert.deepEqual(envs.sort(), ['API_KEY', 'HOME']);
  assert.deepEqual(args.slice(-3), ['python:3.12', '-c', 'pytest -q']);
  assert.equal(args[args.indexOf('--user') + 1], '501:20');
  assert.equal(dockerArgs({ image: 'x' }, 'true', { online: true })[4], 'bridge');
});
