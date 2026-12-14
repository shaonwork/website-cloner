'use strict';
/*
 * Vercel serverless function: POST /api/clone
 * Body: { url, options: { css, js, images, maxPages, depth,
 *         externalAssets, stripTrackers, useSitemap } }
 * SSRF protection is always ON here (allowPrivate is never enabled).
 * Streaming: send Accept: application/x-ndjson (or ?stream=1) to get
 * NDJSON progress events, ending with {type:'result', project}.
 */
const { cloneSite } = require('../lib/cloner');

/*
 * Best-effort per-IP rate limit: 10 clones per 10 minutes per IP.
 * In-memory only — on Vercel each warm instance keeps its own map,
 * so this is a soft guard against abuse, not a hard quota.
 */
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const hitsByIp = new Map(); // ip -> [timestamps]

function clientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (xff) {
    const first = String(xff).split(',')[0].trim();
    if (first) return first;
  }
  return (req.socket && req.socket.remoteAddress) ||
    (req.connection && req.connection.remoteAddress) || 'unknown';
}

function rateLimited(ip) {
  const now = Date.now();
  // Prune stale entries (all IPs occasionally, this IP every time).
  if (hitsByIp.size > 1000) {
    for (const [key, stamps] of hitsByIp) {
      const fresh = stamps.filter((t) => now - t < RATE_WINDOW_MS);
      if (fresh.length) hitsByIp.set(key, fresh);
      else hitsByIp.delete(key);
    }
  }
  const fresh = (hitsByIp.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (fresh.length >= RATE_LIMIT) {
    hitsByIp.set(ip, fresh);
    return true;
  }
  fresh.push(now);
  hitsByIp.set(ip, fresh);
  return false;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) return JSON.parse(req.body);
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (Buffer.concat(chunks).length > 100 * 1024) throw new Error('Request too large.');
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }
  let payload;
  try {
    payload = await readJsonBody(req);
  } catch (e) {
    res.status(400).json({ error: 'Invalid request.' });
    return;
  }
  if (!payload.url || typeof payload.url !== 'string') {
    res.status(400).json({ error: 'Please enter a website URL.' });
    return;
  }
  if (rateLimited(clientIp(req))) {
    res.status(429).json({
      error: 'Too many clones from your connection. Please wait a few minutes and try again.',
    });
    return;
  }
  const wantStream =
    /application\/x-ndjson/.test((req.headers && req.headers.accept) || '') ||
    /[?&]stream=1/.test(req.url || '');
  if (wantStream) {
    // NDJSON progress stream: one event per line, final line is
    // {type:'result', project} or {type:'error', error}.
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch (e) {} };
    try {
      const project = await cloneSite(payload.url.trim(), payload.options || {}, {
        allowPrivate: false,
        onProgress: send,
      });
      send({ type: 'result', project });
    } catch (e) {
      send({ type: 'error', error: e.message || 'Cloning failed.' });
    }
    res.end();
    return;
  }
  try {
    const result = await cloneSite(payload.url.trim(), payload.options || {}, { allowPrivate: false });
    res.status(200).json(result);
  } catch (e) {
    res.status(400).json({ error: e.message || 'Cloning failed.' });
  }
};

module.exports.config = { maxDuration: 60 };
