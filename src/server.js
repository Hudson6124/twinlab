// Local HTTP API: the same tools agents get over MCP, for anything that can make an HTTP request
// (custom agents, scripts, LangChain/LlamaIndex tools, other languages).
//   GET  /tools            → tool list with JSON schemas
//   POST /tools/<name>     → {"ok":true,"result":…} | {"ok":false,"error":"…"}   (body: the tool's arguments)
// Bound to 127.0.0.1 and protected by a bearer token, so web pages you visit can't drive it.
import http from 'node:http';
import crypto from 'node:crypto';
import { toolList, callTool, INSTRUCTIONS } from './mcp.js';
import { setQuiet } from './util.js';

export function startServer({ port = 7357, host = '127.0.0.1', token = process.env.TWINLAB_TOKEN } = {}) {
  setQuiet(true);
  token ||= crypto.randomBytes(18).toString('base64url');
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj, null, 2)); };
  const server = http.createServer(async (req, res) => {
    // DNS-rebinding and cross-site protection: only local Host headers, never browser-originated requests.
    const hostHeader = (req.headers.host || '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostHeader)) return send(res, 403, { ok: false, error: 'Forbidden host' });
    if (req.headers.origin) return send(res, 403, { ok: false, error: 'Browser requests are not allowed' });
    const auth = req.headers.authorization || '';
    const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return send(res, 401, { ok: false, error: 'Missing or wrong bearer token' });

    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && (url.pathname === '/tools' || url.pathname === '/')) return send(res, 200, { instructions: INSTRUCTIONS, tools: toolList() });
    const m = url.pathname.match(/^\/tools\/([a-z_]+)$/);
    if (req.method !== 'POST' || !m) return send(res, 404, { ok: false, error: 'Use GET /tools or POST /tools/<name>' });
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > 20 * 1024 * 1024) return send(res, 413, { ok: false, error: 'Body too large' }); }
    let args = {};
    try { args = body.trim() ? JSON.parse(body) : {}; } catch { return send(res, 400, { ok: false, error: 'Body must be JSON' }); }
    try { send(res, 200, { ok: true, result: await callTool(m[1], args) }); }
    catch (e) { send(res, e.unknown ? 404 : 400, { ok: false, error: String(e.message || e) }); }
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => resolve({ server, port: server.address().port, token }));
  });
}
