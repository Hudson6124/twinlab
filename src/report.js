// Self-contained HTML report of everything a lab has learned.
import fs from 'node:fs';
import path from 'node:path';
import { readJSON } from './util.js';
import { loadBaseline, listRuns } from './experiment.js';
import { labInfo } from './lab.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const short = (v) => (/^[0-9a-f]{12}$/.test(v) ? `#${v.slice(0, 6)}` : v);

function effectRows(effects) {
  if (!effects?.length) return '<p class="muted">No observable change from the baseline.</p>';
  return `<table><thead><tr><th>Outcome</th><th>Change</th><th>Before</th><th>After</th></tr></thead><tbody>${effects.map((e) => `
    <tr><td><code>${esc(e.key)}</code>${e.detail?.length ? `<pre class="delta">${esc(e.detail.join('\n'))}</pre>` : ''}</td>
    <td><span class="tag ${esc(e.kind)}">${esc(e.kind)}</span></td><td>${esc(short(e.before))}</td><td>${esc(short(e.after))}</td></tr>`).join('')}</tbody></table>`;
}

export function buildReport(lab) {
  const info = labInfo(lab);
  const base = loadBaseline(lab);
  const runs = listRuns(lab);
  const sweepsDir = path.join(lab.dir, 'sweeps');
  const sweeps = fs.existsSync(sweepsDir) ? fs.readdirSync(sweepsDir).map((f) => readJSON(path.join(sweepsDir, f))).filter(Boolean).sort((a, b) => b.created.localeCompare(a.created)) : [];

  const sweepHtml = sweeps.map((s) => {
    const outcomes = [...new Set(s.causes.flatMap((c) => c.effects.map((e) => e.key)))].filter((k) => !k.endsWith('› output') && !k.endsWith('› time')).sort();
    const cell = (c, k) => {
      const e = c.effects.find((x) => x.key === k);
      return e ? `<td class="hit ${esc(e.kind)}" title="${esc(e.before)} → ${esc(e.after)}">${esc(short(e.after))}</td>` : '<td class="none">·</td>';
    };
    return `<section class="card"><h3>Sweep ${esc(s.id)} <span class="muted">· ${esc(s.created.slice(0, 16).replace('T', ' '))} · ${s.factors.length} factors${s.pairs ? ', all pairs' : ''}</span></h3>
      <p class="muted">Each row changes one thing. Each column is an outcome that moved. A filled cell means that change caused that outcome (hover for before → after).</p>
      ${outcomes.length ? `<div class="scroll"><table class="matrix"><thead><tr><th>Change</th>${outcomes.map((k) => `<th class="rot"><span>${esc(k.replace(' › test: ', ' › '))}</span></th>`).join('')}</tr></thead>
      <tbody>${s.causes.map((c) => `<tr><th>${esc(c.factor)}${c.status !== 'ok' ? ' <span class="tag unstable">did not apply</span>' : ''}</th>${outcomes.map((k) => cell(c, k)).join('')}</tr>`).join('')}</tbody></table></div>` : '<p>None of the factors changed an exit code, test, or written file.</p>'}
      ${s.interactions.length ? `<h4>Interactions</h4><ul>${s.interactions.map((i) => `<li><b>${esc(i.factors.join(' + '))}</b>: ${[...i.emergent.map((e) => `<code>${esc(e.key)}</code> → ${esc(short(e.after))} (${esc(e.note)})`), ...i.masked.map((e) => `<code>${esc(e.key)}</code> (${esc(e.note)})`)].join('; ')}</li>`).join('')}</ul>` : s.pairs ? '<p class="muted">No interactions: every pair behaved like the sum of its parts.</p>' : ''}
    </section>`;
  }).join('');

  const runHtml = runs.filter((r) => r.kind === 'experiment').reverse().map((r) => `
    <details class="card"><summary><b>${esc(r.name)}</b> <span class="muted">· ${esc(r.id)} · ${esc(r.created.slice(0, 16).replace('T', ' '))}</span>
    ${r.status !== 'ok' ? '<span class="tag unstable">did not apply</span>' : `<span class="tag ${r.effects.length ? 'changed' : 'same'}">${r.effects.length} effect${r.effects.length === 1 ? '' : 's'}</span>`}</summary>
    ${r.status !== 'ok' ? `<pre>${esc(r.error)}</pre>` : effectRows(r.effects)}
    ${r.filesChanged?.length ? `<p class="muted">Files changed: ${r.filesChanged.map((f) => `<code>${esc(f)}</code>`).join(' ')}</p>` : ''}</details>`).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>TwinLab · ${esc(lab.name)}</title><style>
:root{--bg:#fbfaf7;--fg:#1d1d1b;--muted:#6b6a65;--line:#e4e1d9;--card:#fff;--accent:#2f5d50;--bad:#b3402e;--good:#2f7a4a;--warn:#a46a00}
@media(prefers-color-scheme:dark){:root{--bg:#151614;--fg:#ecebe6;--muted:#9b9a93;--line:#2c2d2a;--card:#1c1d1b;--accent:#7fb8a4;--bad:#e2725f;--good:#6cc48a;--warn:#e0aa4a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,sans-serif}
main{max-width:1100px;margin:0 auto;padding:40px 24px 80px}h1{font-size:28px;margin:0 0 4px}h2{font-size:18px;margin:40px 0 12px}h3{font-size:16px;margin:0 0 8px}
.muted{color:var(--muted);font-weight:400}code,pre{font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}pre{white-space:pre-wrap;margin:8px 0;padding:10px;background:var(--bg);border:1px solid var(--line);border-radius:6px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin:12px 0}summary{cursor:pointer}
.meta{display:flex;flex-wrap:wrap;gap:8px 24px;color:var(--muted);font-size:13px;margin-top:8px}.meta b{color:var(--fg);font-weight:600}
table{border-collapse:collapse;width:100%;margin-top:10px;font-size:13.5px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
.tag{display:inline-block;font-size:11.5px;padding:1px 7px;border-radius:99px;border:1px solid currentColor;margin-left:6px}
.tag.changed,.tag.appeared{color:var(--accent)}.tag.disappeared,.tag.unstable,.tag.slower{color:var(--bad)}.tag.faster,.tag.same{color:var(--good)}
.scroll{overflow-x:auto}.matrix th.rot{height:150px;white-space:nowrap;vertical-align:bottom;padding:0 2px}.matrix th.rot span{display:inline-block;writing-mode:vertical-rl;transform:rotate(180deg);font-weight:500;font-size:12px}
.matrix td{text-align:center;font:12px ui-monospace,monospace;min-width:34px}.matrix td.hit{background:color-mix(in srgb,var(--accent) 22%,transparent);color:var(--fg)}
.matrix td.hit.disappeared,.matrix td.hit.unstable{background:color-mix(in srgb,var(--bad) 22%,transparent)}.matrix td.none{color:var(--line)}
pre.delta{font-size:11.5px;max-height:160px;overflow:auto}
</style></head><body><main>
<h1>${esc(lab.name)}</h1><div class="muted">TwinLab experiment report</div>
<div class="meta"><span>Source <b>${esc(info.source)}</b></span><span>Kind <b>${esc(info.kind)}</b></span><span>Stack <b>${esc(info.stack.join(', ') || '—')}</b></span><span>Isolation <b>${esc(info.isolation)}${info.online ? ', network on' : ', offline'}</b></span><span>Experiments <b>${runs.filter((r) => r.kind === 'experiment').length}</b></span><span>Sweeps <b>${sweeps.length}</b></span></div>
<h2>How the system behaves (baseline)</h2>
<section class="card">${base ? `<pre>${esc(base.behavior)}</pre><p class="muted">Learned from ${base.repeats} identical runs. Anything that differed between them is treated as noise.</p>` : '<p>Not learned yet. Run <code>twinlab learn</code>.</p>'}</section>
${sweeps.length ? `<h2>What causes what</h2>${sweepHtml}` : ''}
${runHtml ? `<h2>Experiments</h2>${runHtml}` : ''}
</main></body></html>`;
}

export function writeReport(lab) {
  const p = path.join(lab.dir, 'report.html');
  fs.writeFileSync(p, buildReport(lab));
  return p;
}
