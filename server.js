#!/usr/bin/env node
'use strict';
/*
 * SiteCloner local / VPS server — zero npm dependencies.
 * Run:  node server.js        (then open http://localhost:3000)
 *
 * Env:
 *   PORT           port to listen on (default 3000)
 *   ALLOW_PRIVATE  set to "1" ONLY for local testing against localhost /
 *                  private-network fixture sites. NEVER in production:
 *                  it disables the SSRF protection. (The Vercel function
 *                  in api/clone.js never enables this.)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { cloneSite } = require('./lib/cloner');

const PORT = parseInt(process.env.PORT || '3000', 10);
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.md': 'text/markdown',
  '.webmanifest': 'application/manifest+json',
};

function sendJSON(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (req.method === 'POST' && u.pathname === '/api/clone') {
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 100 * 1024) req.destroy();
    });
    req.on('end', async () => {
      let payload;
      try { payload = JSON.parse(body || '{}'); }
      catch (e) { return sendJSON(res, 400, { error: 'Invalid request.' }); }
      if (!payload.url || typeof payload.url !== 'string') {
        return sendJSON(res, 400, { error: 'Please enter a website URL.' });
      }
      const wantStream =
        /application\/x-ndjson/.test(req.headers.accept || '') ||
        u.searchParams.get('stream') === '1';
      if (wantStream) {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
        });
        const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch (e) {} };
        try {
          const project = await cloneSite(payload.url.trim(), payload.options || {}, {
            allowPrivate: ALLOW_PRIVATE,
            onProgress: send,
          });
          send({ type: 'result', project });
        } catch (e) {
          send({ type: 'error', error: e.message || 'Cloning failed.' });
        }
        return res.end();
      }
      try {
        const result = await cloneSite(payload.url.trim(), payload.options || {}, { allowPrivate: ALLOW_PRIVATE });
        sendJSON(res, 200, result);
      } catch (e) {
        sendJSON(res, 400, { error: e.message || 'Cloning failed.' });
      }
    });
    return;
  }

  if (req.method === 'GET' && u.pathname === '/api/health') {
    return sendJSON(res, 200, { ok: true });
  }

  if (req.method === 'GET') {
    const filePath = path.join(PUBLIC_DIR, u.pathname === '/' ? 'index.html' : u.pathname);
    if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      res.end(data);
    });
    return;
  }

  res.writeHead(405); res.end('Method not allowed');
});

server.listen(PORT, () => {
  console.log('SiteCloner running at http://localhost:' + PORT +
    (ALLOW_PRIVATE ? '  (ALLOW_PRIVATE=1 — local testing only!)' : ''));
});
