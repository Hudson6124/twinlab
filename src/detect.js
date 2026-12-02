// Figure out how to set up and observe an unfamiliar project.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, which } from './util.js';
import { ciCommands } from './ci.js';

function detectOne(dir) {
  const has = (f) => fs.existsSync(path.join(dir, f));
  const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
  const out = { stack: [], setup: [], probes: [] };
  const probe = (id, cmd, timeout) => {
    if (!out.probes.find((p) => p.id === id)) out.probes.push({ id, cmd, ...(timeout ? { timeout } : {}) });
  };

  if (has('package.json')) {
    out.stack.push('node');
    const pkg = readJSON(path.join(dir, 'package.json'), {});
    const s = pkg.scripts || {};
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length;
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : (has('bun.lockb') || has('bun.lock')) ? 'bun' : 'npm';
    if (deps && !has('node_modules')) {
      out.setup.push({
        npm: has('package-lock.json') ? 'npm ci --no-audit --no-fund' : 'npm install --no-audit --no-fund',
        pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile', bun: 'bun install',
      }[pm]);
    }
    const runS = (name) => (pm === 'npm' ? `npm run --silent ${name}` : `${pm} run ${name}`);
    if (s.build) probe('build', runS('build'));
    if (s.typecheck) probe('typecheck', runS('typecheck'));
    if (s.lint) probe('lint', runS('lint'));
    // Only use tools the project really depends on: never let npx fetch something the project doesn't have.
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    const tool = (name, bin = name) => (allDeps[name] || has(`node_modules/.bin/${bin}`) ? `node_modules/.bin/${bin}` : null);
    const vitest = tool('vitest'), jest = tool('jest'), tsc = tool('typescript', 'tsc');
    // Ask runners for per-test lines so every test becomes its own tracked outcome.
    if (vitest && (!s.test || /^vitest(\s+run)?$/.test(s.test.trim()))) probe('test', `${vitest} run --reporter=verbose`);
    else if (jest && (!s.test || /^jest$/.test(s.test.trim()))) probe('test', `${jest} --verbose`);
    else if (s.test && !/no test specified/.test(s.test)) probe('test', pm === 'npm' ? 'npm test --silent' : `${pm} test`);
    if (tsc && has('tsconfig.json') && !s.typecheck) probe('typecheck', `${tsc} --noEmit`);
    const bins = typeof pkg.bin === 'string' ? { [pkg.name]: pkg.bin } : pkg.bin || {};
    const first = Object.values(bins)[0];
    if (first) probe('cli-help', `node ${first} --help`, 30);
  }

  const pyFiles = (d) => { try { return fs.readdirSync(path.join(dir, d)).some((f) => f.endsWith('.py')); } catch { return false; } };
  const rootTests = (() => { try { return fs.readdirSync(dir).some((f) => /^test_.*\.py$|_test\.py$/.test(f)); } catch { return false; } })();
  const packaging = has('pyproject.toml') || has('setup.py') || has('requirements.txt');
  if (packaging || has('.venv') || pyFiles('tests') || pyFiles('test') || rootTests) {
    out.stack.push('python');
    const reqs = read('requirements.txt') + read('requirements-dev.txt') + read('pyproject.toml');
    const hasTests = pyFiles('tests') || pyFiles('test') || rootTests || /pytest/.test(reqs);
    if (!has('.venv') && packaging) {
      const steps = ['python3 -m venv .venv'];
      if (has('requirements.txt')) steps.push('.venv/bin/pip install -q -r requirements.txt');
      else steps.push('.venv/bin/pip install -q -e .');
      if (has('requirements-dev.txt')) steps.push('.venv/bin/pip install -q -r requirements-dev.txt');
      if (hasTests && !/pytest/.test(reqs)) steps.push('.venv/bin/pip install -q pytest');
      out.setup.push(steps.join(' && '));
    }
    const py = has('.venv') || packaging ? '.venv/bin/python' : 'python3';
    // Without pytest config, plain `pytest` also crawls backups/, scripts/… Point it at the tests folder instead.
    const configured = has('pytest.ini') || /\[tool\.pytest/.test(read('pyproject.toml')) || /\[(tool:)?pytest\]/.test(read('setup.cfg') + read('tox.ini'));
    const target = configured ? '' : pyFiles('tests') ? ' tests' : pyFiles('test') ? ' test' : '';
    if (hasTests) probe('test', `${py} -m pytest -q -rA -p no:cacheprovider${target}`);
  }

  if (has('go.mod')) {
    out.stack.push('go');
    probe('build', 'go build ./...');
    probe('test', 'go test -v ./...');
  }

  if (has('Cargo.toml')) {
    out.stack.push('rust');
    probe('build', 'cargo build -q');
    probe('test', 'cargo test');
  }

  const ls = (() => { try { return fs.readdirSync(dir); } catch { return []; } })();
  const anyFile = (re) => ls.some((f) => re.test(f));
  const testy = (id) => /test|spec|check/.test(id);

  if (has('pom.xml')) {
    out.stack.push('java');
    const mvn = has('mvnw') ? './mvnw' : 'mvn';
    out.setup.push(`${mvn} -B -q dependency:go-offline`);
    probe('test', `${mvn} -B -o test`);
  } else if (has('build.gradle') || has('build.gradle.kts')) {
    out.stack.push('java');
    const g = has('gradlew') ? './gradlew' : 'gradle';
    out.setup.push(`${g} --no-daemon -q testClasses`);
    probe('test', `${g} --no-daemon --offline test`);
  }
  if (has('build.sbt')) { out.stack.push('scala'); probe('test', 'sbt -batch test'); }

  if (has('Gemfile')) {
    out.stack.push('ruby');
    if (!has('vendor/bundle')) out.setup.push('bundle config set --local path vendor/bundle && bundle install');
    if (has('spec')) probe('test', 'bundle exec rspec --format progress');
    else if (has('Rakefile') && /test/.test(read('Rakefile'))) probe('test', 'bundle exec rake test');
  }

  if (has('composer.json')) {
    out.stack.push('php');
    const c = readJSON(path.join(dir, 'composer.json'), {});
    if (!has('vendor')) out.setup.push('composer install --no-interaction --no-progress');
    if (c.scripts?.test) probe('test', 'composer test');
    else if (c['require-dev']?.['phpunit/phpunit']) probe('test', 'vendor/bin/phpunit --testdox');
  }

  if (anyFile(/\.(sln|csproj|fsproj)$/)) {
    out.stack.push('dotnet');
    out.setup.push('dotnet restore');
    probe('build', 'dotnet build --no-restore');
    probe('test', 'dotnet test --no-restore --logger "console;verbosity=normal"');
  }

  if (has('mix.exs')) { out.stack.push('elixir'); out.setup.push('mix deps.get'); probe('test', 'mix test --trace'); }

  if ((has('deno.json') || has('deno.jsonc')) && !has('package.json')) {
    out.stack.push('deno');
    const d = readJSON(path.join(dir, has('deno.json') ? 'deno.json' : 'deno.jsonc'), {});
    if (d.tasks?.test) probe('test', 'deno task test');
    else probe('test', 'deno test --allow-read --allow-env');
  }

  if (has('Package.swift')) { out.stack.push('swift'); probe('build', 'swift build'); probe('test', 'swift test'); }
  if (has('build.zig')) { out.stack.push('zig'); probe('test', 'zig build test'); }
  if (has('pubspec.yaml')) {
    out.stack.push('dart');
    const flutter = /flutter:/.test(read('pubspec.yaml'));
    out.setup.push(flutter ? 'flutter pub get' : 'dart pub get');
    if (has('test')) probe('test', flutter ? 'flutter test' : 'dart test');
  }
  if (has('stack.yaml')) { out.stack.push('haskell'); probe('test', 'stack test'); }
  else if (anyFile(/\.cabal$/)) { out.stack.push('haskell'); probe('test', 'cabal test'); }
  if (has('project.clj')) { out.stack.push('clojure'); probe('test', 'lein test'); }
  else if (has('deps.edn') && /:test/.test(read('deps.edn'))) { out.stack.push('clojure'); probe('test', 'clojure -X:test'); }

  if (has('DESCRIPTION') && /^Package:/m.test(read('DESCRIPTION'))) {
    out.stack.push('r');
    if (has('tests/testthat')) probe('test', `Rscript -e 'testthat::test_local(reporter = "summary", stop_on_failure = TRUE)'`);
  }

  if (has('CMakeLists.txt') && !out.probes.length) {
    out.stack.push('c/c++');
    probe('build', 'cmake -S . -B .twinlab-build -DCMAKE_BUILD_TYPE=Debug >/dev/null && cmake --build .twinlab-build -j 4');
    if (/enable_testing|add_test/.test(read('CMakeLists.txt'))) probe('test', 'ctest --test-dir .twinlab-build --output-on-failure');
  }

  // Analyses: render/execute documents so a change that alters a result shows up as a changed output file.
  const docs = ls.filter((f) => /\.(Rmd|qmd|ipynb)$/i.test(f) && !f.startsWith('.')).slice(0, 6);
  for (const f of docs) {
    const id = 'run-' + f.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
    if (/\.Rmd$/i.test(f) && which('Rscript')) {
      out.stack.push('r');
      // knitr runs every chunk and writes results to markdown; unlike rmarkdown::render it needs no pandoc.
      const md = `.twinlab-out/${f.replace(/\.Rmd$/i, '.md')}`;
      probe(id, `mkdir -p .twinlab-out && Rscript -e 'a <- commandArgs(TRUE); knitr::opts_knit$set(base.dir = ".twinlab-out"); knitr::knit(a[1], output = a[2], quiet = TRUE)' ${sq(f)} ${sq(md)}`, 600);
    } else if (/\.qmd$/i.test(f) && which('quarto')) {
      out.stack.push('quarto');
      probe(id, `quarto render ${sq(f)} --output-dir .twinlab-out`, 600);
    } else if (/\.ipynb$/i.test(f)) {
      out.stack.push('jupyter');
      const jup = has('.venv/bin/jupyter') ? '.venv/bin/jupyter' : 'jupyter';
      probe(id, `${jup} nbconvert --to notebook --execute --output-dir .twinlab-out ${sq(f)}`, 600);
    }
  }
  out.stack = [...new Set(out.stack)];

  for (const [f, runner] of [['justfile', 'just'], ['Justfile', 'just'], ['Taskfile.yml', 'task'], ['Taskfile.yaml', 'task']]) {
    if (has(f) && !out.probes.some((p) => testy(p.id)) && (runner === 'just' ? /^test\b.*:/m : /^ {2}test:/m).test(read(f))) probe('test', `${runner} test`);
  }

  if (has('Makefile')) {
    out.stack.push('make');
    const mk = read('Makefile');
    if (!out.probes.find((p) => p.id === 'test') && /^test:/m.test(mk)) probe('test', 'make test');
    if (!out.probes.find((p) => p.id === 'build') && /^(all|build):/m.test(mk)) probe('build', 'make');
  }

  return out;
}

const SKIP = new Set(['node_modules', '.git', '.venv', 'venv', 'env', '__pycache__', 'target', 'dist', 'build', '.next', 'vendor', 'site-packages']);
const sq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

function subdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)).map((e) => e.name).sort();
  } catch { return []; }
}

/**
 * Detect probes at the project root; if there are none, look for projects in subfolders (monorepos and
 * "folder of projects" layouts, up to two levels down); if still none, fall back to syntax checks.
 */
export function detect(dir) {
  const root = detectOne(dir);
  // The project's CI says how it is really checked. Use it when we found no test of our own.
  const ci = ciCommands(dir);
  if (ci.checks.length && !root.probes.some((p) => /test|spec|check/.test(p.id))) {
    for (const c of ci.checks) if (!root.probes.some((p) => p.cmd === c.cmd)) root.probes.push(c);
    if (!root.setup.length) root.setup.push(...ci.setup);
    root.fromCi = ci.files;
  }
  if (root.probes.length) return root;

  const found = [];
  const visit = (rel, depth) => {
    for (const name of subdirs(path.join(dir, rel))) {
      if (found.length >= 8) return;
      const r = rel ? `${rel}/${name}` : name;
      const d = detectOne(path.join(dir, r));
      if (d.probes.length || d.setup.length) found.push({ rel: r, ...d });
      else if (depth < 2) visit(r, depth + 1);
    }
  };
  visit('', 1);
  if (found.length) {
    const out = { stack: [...new Set(found.flatMap((f) => f.stack))], setup: [], probes: [], subprojects: found.map((f) => f.rel) };
    for (const f of found) {
      for (const cmd of f.setup) out.setup.push(`cd ${sq(f.rel)} && ${cmd}`);
      for (const p of f.probes) out.probes.push({ ...p, id: `${f.rel}:${p.id}`, cmd: `cd ${sq(f.rel)} && ${p.cmd}` });
    }
    return out;
  }

  // Nothing to run: at least check that the code parses, so a broken file is still noticed.
  const files = [];
  const walk = (rel, depth) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (files.length > 2000) return;
      if (e.isDirectory()) { if (depth < 4 && !e.name.startsWith('.') && !SKIP.has(e.name)) walk(rel ? `${rel}/${e.name}` : e.name, depth + 1); }
      else files.push(rel ? `${rel}/${e.name}` : e.name);
    }
  };
  try { walk('', 0); } catch {}
  const out = { ...root, fallback: true };
  if (files.some((f) => f.endsWith('.py'))) {
    out.stack.push('python');
    out.probes.push({ id: 'syntax-python', cmd: "python3 -m compileall -q -x '(^|/)(\\.?venv|env|node_modules|site-packages)/' .", tests: false });
  }
  const each = (id, stack, re, tool, check) => {
    const list = files.filter((f) => re.test(f));
    if (!list.length || !which(tool)) return;
    out.stack.push(stack);
    out.probes.push({ id, cmd: `for f in ${list.slice(0, 300).map(sq).join(' ')}; do ${check} || { echo "syntax error: $f"; exit 1; }; done`, tests: false });
  };
  each('syntax-shell', 'shell', /\.(sh|bash)$/, 'bash', 'bash -n "$f"');
  each('syntax-ruby', 'ruby', /\.rb$/, 'ruby', 'ruby -c "$f" >/dev/null');
  each('syntax-php', 'php', /\.php$/, 'php', 'php -l "$f" >/dev/null');
  each('syntax-r', 'r', /\.[rR]$/, 'Rscript', `Rscript -e 'invisible(parse(commandArgs(TRUE)[1]))' "$f" >/dev/null 2>&1`);
  each('syntax-json', 'json', /^(?!.*(^|\/)(tsconfig|jsconfig)[^/]*\.json$)(?!.*\.vscode\/).*\.json$/, 'node', `node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f"`);
  const js = files.filter((f) => /\.(m?js|cjs)$/.test(f) && !f.includes('.min.'));
  if (js.length) {
    out.stack.push('javascript');
    const list = js.slice(0, 300).map(sq).join(' ');
    out.probes.push({ id: 'syntax-js', cmd: `for f in ${list}; do node --check "$f" >/dev/null || { echo "syntax error: $f"; exit 1; }; done`, tests: false });
  }
  return out;
}


/**
 * Dependency installs needed after a change touched these files (manifests, lockfiles), run in the
 * folder of each changed manifest. Without this, a change that adds a package is tested without it.
 */
export function reinstallCommands(tree, files) {
  const cmds = [];
  const add = (dir, cmd) => { const c = dir && dir !== '.' ? `cd ${sq(dir)} && ${cmd}` : cmd; if (!cmds.includes(c)) cmds.push(c); };
  const has = (dir, f) => fs.existsSync(path.join(tree, dir, f));
  for (const f of files) {
    const dir = path.dirname(f), name = path.basename(f);
    if (/^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/.test(name)) {
      if (!has(dir, 'package.json')) continue;
      if (has(dir, 'pnpm-lock.yaml')) add(dir, 'pnpm install --frozen-lockfile');
      else if (has(dir, 'yarn.lock')) add(dir, 'yarn install --frozen-lockfile');
      else if (has(dir, 'bun.lockb') || has(dir, 'bun.lock')) add(dir, 'bun install');
      else if (has(dir, 'package-lock.json')) add(dir, 'npm ci --no-audit --no-fund');
      else add(dir, 'npm install --no-audit --no-fund');
    } else if (/^requirements.*\.txt$/.test(name) && has(dir, '.venv/bin/pip')) add(dir, `.venv/bin/pip install -q -r ${sq(name)}`);
    else if (name === 'pyproject.toml' && has(dir, '.venv/bin/pip')) add(dir, '.venv/bin/pip install -q -e .');
    else if (/^Gemfile(\.lock)?$/.test(name)) add(dir, 'bundle install');
    else if (/^composer\.(json|lock)$/.test(name)) add(dir, 'composer install --no-interaction --no-progress');
    else if (/^go\.(mod|sum)$/.test(name)) add(dir, 'go mod download');
    else if (/^Cargo\.(toml|lock)$/.test(name)) add(dir, 'cargo fetch');
    else if (name === 'mix.exs' || name === 'mix.lock') add(dir, 'mix deps.get');
  }
  return cmds;
}
