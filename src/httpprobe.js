#!/usr/bin/env node
// HTTP probe, run inside the sandbox: start the app, wait until it answers, request each URL, record each
// response (status + normalized body) as a file under .twinlab-http/, print one TAP line per request, stop the app.
// Usage: node httpprobe.js '<json spec>'   spec: {serve, requests:["/", "POST /api {\"a\":1}"], port?, ready?, readyTimeout?}
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { normalize } from './observe.js';

const spec = JSON.parse(process.argv[2] || '{}');
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const port = spec.port || await freePort();
const origin = `http://127.0.0.1:${port}`;
const logs = [];
const server = spawn('/bin/sh', ['-c', spec.serve], { env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
server.stdout.on('data', (d) => logs.push(d));
server.stderr.on('data', (d) => logs.push(d));
let exited = null;
server.on('exit', (code) => { exited = code; });
const stop = () => { try { process.kill(-server.pid, 'SIGKILL'); } catch {} };
process.on('exit', stop);

// Wait until anything answers on the port.
const deadline = Date.now() + (spec.readyTimeout || 60) * 1000;
let up = false;
while (Date.now() < deadline && exited === null) {
  try { await fetch(origin + (spec.ready || '/'), { signal: AbortSignal.timeout(2000), redirect: 'manual' }); up = true; break; } catch { await sleep(250); }
}
if (!up) {
  console.log('not ok - server started');
  console.log(`#   ${exited !== null ? `the server exited with code ${exited}` : `nothing answered on port ${port}`}`);
  console.log(Buffer.concat(logs).toString('utf8').slice(-3000));
  process.exit(1);
}
console.log('ok - server started');

const outDir = path.join(process.cwd(), '.twinlab-http');
fs.mkdirSync(outDir, { recursive: true });
let failed = 0;
for (const req of spec.requests || ['/']) {
  const m = String(req).match(/^(?:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(\S+)(?:\s+([\s\S]+))?$/i);
  const method = (m?.[1] || 'GET').toUpperCase(), url = m?.[2] || '/', body = m?.[3];
  const name = `${method} ${url}`;
  let status, text = '', type = '';
  try {
    const r = await fetch(url.startsWith('http') ? url : origin + url, {
      method, redirect: 'manual', signal: AbortSignal.timeout((spec.requestTimeout || 30) * 1000),
      ...(body ? { body, headers: { 'content-type': /^[[{]/.test(body.trim()) ? 'application/json' : 'text/plain' } } : {}),
    });
    status = r.status;
    type = (r.headers.get('content-type') || '').split(';')[0];
    text = method === 'HEAD' ? '' : await r.text();
  } catch (e) { status = `error ${e.cause?.code || e.name}`; }
  // Normalize the body so per-request ids, timestamps and build hashes don't look like changes.
  const norm = normalize(text).replace(/\b[0-9a-f]{16,}\b/gi, '<HEX>').replace(/\b(nonce|csrf[-_]?token|buildId)(["']?\s*[:=]\s*["'])[^"']+/gi, '$1$2<ID>');
  const file = name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) + '.txt';
  fs.writeFileSync(path.join(outDir, file), `${name}\nstatus: ${status}\ncontent-type: ${type}\n\n${norm}`);
  const good = typeof status === 'number' && status < 400;
  if (!good) failed++;
  console.log(`${good ? 'ok' : 'not ok'} - ${name}`);
  console.log(`#   ${status} ${type} ${text.length}B`);
  const excerpt = norm.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (excerpt) console.log(`#   ${excerpt}`);
}
stop();
process.exit(failed ? 1 : 0);
