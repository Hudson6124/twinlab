// Read the commands a project's own CI already runs. Every project with CI documents how to install and
// test itself there, in any language, so this is the most general way to learn what to observe.
import fs from 'node:fs';
import path from 'node:path';

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const indent = (l) => l.match(/^\s*/)[0].length;

/** `run:` / `command:` values from GitHub Actions / CircleCI style YAML, with each step's working-directory. */
function runBlocks(text, keys = ['run', 'command']) {
  const lines = text.split('\n');
  const out = [];
  const keyRe = new RegExp(`^(\\s*)(?:-\\s+)?(${keys.join('|')}):\\s*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(keyRe);
    if (!m) continue;
    const ind = m[1].length, i0 = i;
    let val = m[3].trim();
    if (/^[|>][-+]?$/.test(val) || val === '') {
      const body = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        if (lines[j].trim() === '') { body.push(''); continue; }
        if (indent(lines[j]) <= ind + (lines[i].trimStart().startsWith('-') ? 2 : 0)) break;
        body.push(lines[j]);
      }
      const min = Math.min(...body.filter((b) => b.trim()).map(indent));
      val = body.map((b) => b.slice(min)).join('\n');
      i = j - 1;
    } else val = val.replace(/^(['"])(.*)\1$/, '$2');
    if (/^\s*-\s/.test(val)) continue; // a YAML list (GitLab-style script:), handled by scriptLists
    // working-directory may sit before or after run: within the same step (bounded by the step's "- ")
    let start = i0, end = i + 1;
    while (start > 0 && !(/^\s*-\s/.test(lines[start]) && indent(lines[start]) <= ind)) start--;
    const stepInd = indent(lines[start]);
    while (end < lines.length && !(lines[end].trim() && (indent(lines[end]) < stepInd || (indent(lines[end]) === stepInd && /^\s*-\s/.test(lines[end]))))) end++;
    let wd = '';
    for (let k = start; k < end; k++) {
      const w = lines[k].match(/^\s*(?:-\s+)?working-directory:\s*['"]?([^'"#\n]+?)['"]?\s*$/);
      if (w) wd = w[1].trim();
    }
    out.push({ script: val, wd });
  }
  return out;
}

/** `script:` lists (GitLab, Bitbucket, Travis, Azure) */
function scriptLists(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(?:-\s+)?(script|before_script|install|before_install|test):\s*(.*)$/);
    if (!m) continue;
    const ind = m[1].length;
    if (m[3].trim() && !/^[|>]/.test(m[3].trim())) { out.push({ script: m[3].trim().replace(/^(['"])(.*)\1$/, '$2'), wd: '', key: m[2] }); continue; }
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      if (indent(lines[j]) < ind || (indent(lines[j]) === ind && !lines[j].trimStart().startsWith('-'))) break;
      const it = lines[j].match(/^\s*-\s+(.+)$/);
      if (it) out.push({ script: it[1].trim().replace(/^(['"])(.*)\1$/, '$2'), wd: '', key: m[2] });
    }
  }
  return out;
}

const SKIP = /\$\{\{|\bsecrets\b|^(sudo|apt(-get)?|brew|choco|winget|yum|dnf|apk|echo|printf|cat|ls|pwd|mkdir|rm|cp|mv|chmod|chown|ln|touch|export|set|source|\.|cd|nvm|pyenv|conda|rustup|corepack|git|gh|curl|wget|docker|kubectl|helm|aws|gcloud|az|vercel|netlify|firebase|codecov|coveralls|sonar|ssh|scp|rsync|tar|zip|unzip|sleep|which|type|env|true|exit|if|fi|then|else|for|done|do)\b|publish|deploy|release|upload|GITHUB_|\bnpx\s+(semantic-release|changeset)|>>\s*\$/i;
const SETUP = /^(npm (ci|install|i)\b|yarn( install)?(\s+--[\w-]+)*$|pnpm (install|i)\b|bun install|(python3? -m )?pip3? install|poetry install|uv (sync|pip install)|pipenv install|bundle( install)?$|bundle install|composer install|go mod download|cargo fetch|dotnet restore|mix deps\.get|dart pub get|flutter pub get|deno (cache|install)|swift package resolve|(\.\/)?(mvnw|mvn) .*dependency|(\.\/)?gradlew? .*dependencies)/i;
const CHECK = /test|spec|lint|check|build|rubocop|golangci|prettier|stylelint|shellcheck|typecheck|tsc\b|pytest|vet\b|clippy|fmt\b|mypy|pyright|ruff|eslint|flake8|black|rspec|rake|phpunit|phpstan|ctest|cmake|make\b|gradle|mvn|dotnet|mix |cargo|go |deno|swift|zig|just |task |tox|nox|stack |cabal|sbt|lein|Rscript|R CMD/i;

/** Split a multi-line script into individual commands (joining `\` continuations, dropping comments). */
function commands(script) {
  // Loops and conditionals only make sense as a whole: keep such a script as one command.
  if (/^\s*(for|while|until|if|case)\b|\b(do|then)\s*$|\(\)\s*\{/m.test(script)) return [script.trim()];
  const out = [];
  let cur = '';
  for (const raw of script.split('\n')) {
    const l = raw.replace(/\s+#.*$/, '').trimEnd();
    if (!l.trim() || l.trim().startsWith('#')) { if (cur) { out.push(cur); cur = ''; } continue; }
    if (l.endsWith('\\')) { cur += l.slice(0, -1) + ' '; continue; }
    out.push((cur + l).trim()); cur = '';
  }
  if (cur) out.push(cur.trim());
  return out;
}

const slug = (s) => s.toLowerCase().replace(/^(\.\/|npx |bunx |python3? -m )/, '').replace(/--?[\w-]+(=\S+)?/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'step';
const sq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Which CI files exist and what they run: {files, setup: [cmd], checks: [{id, cmd}]} */
export function ciCommands(dir) {
  const items = [];
  const files = [];
  const wf = path.join(dir, '.github', 'workflows');
  try {
    for (const f of fs.readdirSync(wf).filter((f) => /\.ya?ml$/.test(f)).sort()) {
      const text = read(path.join(wf, f));
      // release / deploy / publish workflows aren't checks
      if (/release|deploy|publish|pages|docker|stale|label|codeql|dependabot/i.test(f)) continue;
      files.push(`.github/workflows/${f}`);
      items.push(...runBlocks(text));
    }
  } catch {}
  for (const [f, how] of [['.circleci/config.yml', 'run'], ['.gitlab-ci.yml', 'list'], ['bitbucket-pipelines.yml', 'list'], ['.travis.yml', 'list'], ['azure-pipelines.yml', 'list']]) {
    const text = read(path.join(dir, f));
    if (!text) continue;
    files.push(f);
    items.push(...(how === 'run' ? runBlocks(text) : [...scriptLists(text), ...runBlocks(text, ['script', 'bash'])]));
  }
  const jf = read(path.join(dir, 'Jenkinsfile'));
  if (jf) { files.push('Jenkinsfile'); for (const m of jf.matchAll(/\bsh\s*\(?\s*['"]([^'"]+)['"]/g)) items.push({ script: m[1], wd: '' }); }

  const setup = [], checks = [];
  const seen = new Set();
  for (const it of items) {
    for (const c of commands(it.script)) {
      if (seen.has(it.wd + '|' + c)) continue;
      seen.add(it.wd + '|' + c);
      const cmd = it.wd && it.wd !== '.' ? `cd ${sq(it.wd)} && ${c}` : c;
      if (/(^|\s)(--version|-v|version)(\s*($|&&))/.test(c) && !/test|lint|build/.test(c)) continue;
      if (SETUP.test(c)) setup.push(cmd);
      else if (!SKIP.test(c) && CHECK.test(c)) checks.push(cmd);
    }
  }
  const ids = new Set();
  return {
    files,
    setup: setup.slice(0, 6),
    checks: checks.slice(0, 8).map((cmd) => {
      let id = cmd.includes('\n') ? 'ci-script' : 'ci-' + slug(cmd.replace(/^cd '[^']*' && /, ''));
      while (ids.has(id)) id += '-2';
      ids.add(id);
      return { id, cmd };
    }),
  };
}

/**
 * Candidate commands an agent (or person) could turn into probes, with where each came from:
 * package scripts, Makefile/justfile/Taskfile targets, CI steps and shell snippets in the README.
 */
export function suggestCommands(dir) {
  const out = [];
  const add = (cmd, source, why) => { if (!out.some((o) => o.cmd === cmd)) out.push({ cmd, source, why }); };
  try {
    const pkg = JSON.parse(read(path.join(dir, 'package.json')) || '{}');
    for (const [k, v] of Object.entries(pkg.scripts || {})) {
      if (/^(pre|post)|^(start|dev|serve|watch|deploy|release|publish|prepare)$/.test(k)) continue;
      add(`npm run --silent ${k}`, 'package.json', `script "${k}": ${String(v).slice(0, 80)}`);
    }
  } catch {}
  for (const [f, runner] of [['Makefile', 'make'], ['makefile', 'make'], ['justfile', 'just'], ['Justfile', 'just']]) {
    for (const m of read(path.join(dir, f)).matchAll(/^([A-Za-z][\w-]*):(?!=)/gm)) {
      if (/^(install|deploy|release|publish|clean|dev|run|serve|watch|help|all)$/.test(m[1]) && m[1] !== 'all') continue;
      add(`${runner} ${m[1]}`, f, `target "${m[1]}"`);
    }
  }
  const tf = read(path.join(dir, 'Taskfile.yml')) || read(path.join(dir, 'Taskfile.yaml'));
  for (const m of tf.matchAll(/^ {2}([\w-]+):\s*$/gm)) if (!/^(deploy|release|publish|clean|dev)$/.test(m[1])) add(`task ${m[1]}`, 'Taskfile.yml', `task "${m[1]}"`);
  const ci = ciCommands(dir);
  for (const c of ci.checks) add(c.cmd, ci.files.join(', '), 'run by CI');
  for (const f of ['README.md', 'readme.md', 'README.rst', 'CONTRIBUTING.md', 'docs/development.md']) {
    const text = read(path.join(dir, f));
    for (const block of text.matchAll(/```([\w-]*)\n([\s\S]*?)```/g)) {
      const shell = /^(sh|bash|shell|console|zsh|shell-session)$/.test(block[1]);
      if (block[1] && !shell) continue;
      for (let c of block[2].split('\n').map((l) => l.trim())) {
        // In untagged blocks only `$ command` lines are commands; the rest is usually output.
        if (!shell && !c.startsWith('$ ')) continue;
        c = c.replace(/^\$\s+/, '').replace(/\s+#.*$/, '');
        if (!/^[\w./-]+(\s|$)/.test(c)) continue;
        if (CHECK.test(c) && !SKIP.test(c) && !SETUP.test(c) && c.length < 160) add(c, f, 'documented in the README');
      }
    }
  }
  return out.slice(0, 40);
}
