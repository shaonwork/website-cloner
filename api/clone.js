'use strict';
/*
 * Vercel serverless function: POST /api/clone
 * Body: { url, options: { css, js, images, maxPages, depth } }
 * SSRF protection is always ON here (allowPrivate is never enabled).
 */
const { cloneSite } = require('../lib/cloner');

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
  try {
    const result = await cloneSite(payload.url.trim(), payload.options || {}, { allowPrivate: false });
    res.status(200).json(result);
  } catch (e) {
    res.status(400).json({ error: e.message || 'Cloning failed.' });
  }
};

module.exports.config = { maxDuration: 60 };
