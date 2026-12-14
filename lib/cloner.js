'use strict';
/*
 * SiteCloner core crawler — shared by api/clone.js (Vercel serverless)
 * and server.js (local / VPS). Zero npm dependencies.
 *
 * SSRF protection is ON by default. The allowPrivate runtime option
 * exists ONLY for local fixture testing via server.js and must never
 * be enabled in the deployed (Vercel) function.
 */
const http = require('http');
const https = require('https');
const path = require('path');
const dns = require('dns').promises;
const net = require('net');

const LIMITS = {
  pageBytes: 2 * 1024 * 1024,      // per HTML page
  assetBytes: 4 * 1024 * 1024,     // per asset file
  totalBytes: 25 * 1024 * 1024,    // whole project
  maxAssets: 400,
  fetchTimeoutMs: 15000,
  maxRedirects: 5,
  concurrency: 8,
};
const USER_AGENT = 'Mozilla/5.0 (compatible; SiteCloner/1.0; +https://example.invalid/cloner)';

/* ------------------------------------------------------------------ */
/* SSRF protection                                                     */
/* ------------------------------------------------------------------ */
function isPrivateIP(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10) return true;
    if (p[0] === 127) return true;
    if (p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;          // link-local / cloud metadata
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 192 && p[1] === 0) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] >= 224) return true;                            // multicast / reserved
    return false;
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fe80') || s.startsWith('fc') || s.startsWith('fd')) return true;
    if (s.startsWith('::ffff:')) return isPrivateIP(s.slice(7));
    return false;
  }
  return true; // unknown format: treat as unsafe
}

async function assertPublicURL(u, allowPrivate) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs can be cloned.');
  }
  if (allowPrivate) return;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host === 'metadata.google.internal') {
    throw new Error('That address is blocked: private, localhost and internal addresses cannot be cloned.');
  }
  if (net.isIP(host)) {
    if (isPrivateIP(host)) {
      throw new Error('That address is blocked: private and reserved IP addresses cannot be cloned.');
    }
    return;
  }
  let records;
  try {
    records = await dns.lookup(host, { all: true });
  } catch (e) {
    throw new Error('Could not resolve the hostname "' + host + '". Check the URL and try again.');
  }
  for (const r of records) {
    if (isPrivateIP(r.address)) {
      throw new Error('That address is blocked: it resolves to a private or reserved IP address.');
    }
  }
}

/* ------------------------------------------------------------------ */
/* Fetching                                                            */
/* ------------------------------------------------------------------ */
function fetchOnce(u, maxBytes) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,text/css,*/*;q=0.8',
        'Accept-Encoding': 'identity',
      },
      timeout: LIMITS.fetchTimeoutMs,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy();
          reject(new Error('TOO_LARGE'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        buffer: Buffer.concat(chunks),
      }));
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('TIMEOUT')); });
    req.on('error', reject);
    req.end();
  });
}

async function fetchURL(urlStr, maxBytes, allowPrivate) {
  let current = new URL(urlStr);
  for (let hop = 0; hop <= LIMITS.maxRedirects; hop++) {
    await assertPublicURL(current, allowPrivate); // re-checked on every redirect hop
    const res = await fetchOnce(current, maxBytes);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      current = new URL(res.headers.location, current);
      continue;
    }
    return { ...res, finalUrl: current.toString() };
  }
  throw new Error('Too many redirects.');
}

/* ------------------------------------------------------------------ */
/* Path mapping helpers                                                */
/* ------------------------------------------------------------------ */
function sanitizeSegment(s) {
  let out;
  try { out = decodeURIComponent(s); } catch (e) { out = s; }
  out = out.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+/, '').replace(/-+$/, '');
  return out || 'file';
}

function pagePathFor(u) {
  let p = u.pathname;
  if (p.endsWith('/')) p += 'index.html';
  const parts = p.split('/').filter(Boolean).map(sanitizeSegment);
  if (!parts.length) parts.push('index.html');
  let last = parts[parts.length - 1];
  if (!/\.[A-Za-z0-9]{1,8}$/.test(last)) {
    last += '.html';
    parts[parts.length - 1] = last;
  } else if (!/\.html?$/i.test(last)) {
    parts[parts.length - 1] = last.replace(/\.[^.]+$/, '') + '.html';
  }
  if (u.search) {
    // Keep query variants distinct: page.html?x=1 -> page-x-1.html
    const q = sanitizeSegment(u.search.slice(1)).slice(0, 40);
    parts[parts.length - 1] = parts[parts.length - 1].replace(/\.html$/i, '') + '-' + q + '.html';
  }
  return parts.join('/');
}

const EXT_KIND = {
  css: 'stylesheet', js: 'script', mjs: 'script',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  svg: 'image', ico: 'image', avif: 'image', bmp: 'image',
  mp4: 'media', webm: 'media', mp3: 'media', wav: 'media', ogg: 'media',
  woff: 'font', woff2: 'font', ttf: 'font', otf: 'font', eot: 'font',
};
const KIND_DIR = {
  stylesheet: 'css', script: 'js', image: 'images', media: 'media',
  font: 'fonts', other: 'assets',
};

function kindFor(urlStr, contentType, hint) {
  const ext = (new URL(urlStr).pathname.split('.').pop() || '').toLowerCase();
  if (EXT_KIND[ext]) return EXT_KIND[ext];
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('text/css')) return 'stylesheet';
  if (ct.includes('javascript') || ct.includes('ecmascript')) return 'script';
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/') || ct.startsWith('audio/')) return 'media';
  if (ct.includes('font')) return 'font';
  return hint || 'other';
}

function isTextKind(kind, urlStr, contentType) {
  if (['stylesheet', 'script'].includes(kind)) return true;
  const ext = (new URL(urlStr).pathname.split('.').pop() || '').toLowerCase();
  if (['svg', 'json', 'txt', 'md', 'xml', 'map'].includes(ext)) return true;
  const ct = (contentType || '').toLowerCase();
  return ct.startsWith('text/') || ct.includes('json') || ct.includes('svg');
}

function relPath(fromFile, toFile) {
  const fromDir = path.posix.dirname(fromFile);
  let rel = path.posix.relative(fromDir === '.' ? '' : fromDir, toFile);
  if (!rel.startsWith('.')) rel = './' + rel;
  return rel;
}

/* ------------------------------------------------------------------ */
/* HTML / CSS reference extraction                                     */
/* ------------------------------------------------------------------ */
const SKIP_SCHEME = /^(mailto:|tel:|sms:|javascript:|data:|blob:|#)/i;

function resolveRef(ref, base) {
  if (!ref || SKIP_SCHEME.test(ref.trim())) return null;
  try {
    const u = new URL(ref.trim(), base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u;
  } catch (e) { return null; }
}

function parseSrcset(value) {
  // Returns [{url, descriptor}] — good enough for typical srcset values.
  return value.split(',').map((part) => {
    const bits = part.trim().split(/\s+/);
    return { url: bits[0] || '', descriptor: bits.slice(1).join(' ') };
  }).filter((e) => e.url);
}

function extractRefs(html, baseUrl) {
  const pageLinks = [];   // <a href>
  const assets = [];      // {url, hint}
  const attrRe = /<(a|link|script|img|source|video|audio|embed|input|track)\b[^>]*>/gi;
  let m;
  while ((m = attrRe.exec(html)) !== null) {
    const tag = m[1].toLowerCase();
    const tagText = m[0];
    const getAttr = (name) => {
      const r = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
      const mm = tagText.match(r);
      return mm ? (mm[1] ?? mm[2] ?? mm[3] ?? '') : null;
    };
    if (tag === 'a') {
      const href = getAttr('href');
      const u = href && resolveRef(href, baseUrl);
      if (u) pageLinks.push(u);
      continue;
    }
    const hint = tag === 'link' ? 'stylesheet'
      : tag === 'script' ? 'script'
      : (tag === 'img' || tag === 'input') ? 'image'
      : (tag === 'video' || tag === 'audio' || tag === 'source' || tag === 'track') ? 'media'
      : 'other';
    for (const name of ['src', 'href', 'poster', 'data-src']) {
      const v = getAttr(name);
      if (!v) continue;
      if (tag === 'link' && name === 'src') continue;
      const u = resolveRef(v, baseUrl);
      if (u) assets.push({ url: u, hint });
    }
    const srcset = getAttr('srcset');
    if (srcset) {
      for (const e of parseSrcset(srcset)) {
        const u = resolveRef(e.url, baseUrl);
        if (u) assets.push({ url: u, hint: 'image' });
      }
    }
  }
  // Inline <style> blocks and style="" attributes: url(...)
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi;
  while ((m = urlRe.exec(html)) !== null) {
    const v = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const u = resolveRef(v, baseUrl);
    if (u) assets.push({ url: u, hint: 'image' });
  }
  return { pageLinks, assets };
}

function extractCssRefs(css, baseUrl) {
  const out = [];
  let m;
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi;
  while ((m = urlRe.exec(css)) !== null) {
    const v = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const u = resolveRef(v, baseUrl);
    if (u) out.push({ url: u, hint: 'image' });
  }
  const importRe = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;
  while ((m = importRe.exec(css)) !== null) {
    const v = (m[1] ?? m[2] ?? '').trim();
    const u = resolveRef(v, baseUrl);
    if (u) out.push({ url: u, hint: 'stylesheet' });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* The cloner                                                          */
/* ------------------------------------------------------------------ */
async function cloneSite(startUrlStr, options, runtime) {
  const allowPrivate = !!(runtime && runtime.allowPrivate);
  const opts = {
    css: options.css !== false,
    js: options.js !== false,
    images: options.images !== false,
    maxPages: Math.min(Math.max(parseInt(options.maxPages, 10) || 25, 1), 50),
    depth: Math.min(Math.max(parseInt(options.depth, 10) || 3, 1), 4),
  };
  let start;
  try { start = new URL(startUrlStr); }
  catch (e) { throw new Error('That does not look like a valid URL. Example: https://example.com'); }
  await assertPublicURL(start, allowPrivate);

  const origin = start.origin;
  const domain = start.hostname;
  let totalBytes = 0;

  const pages = new Map();       // normalizedUrl -> {url, path, html, title}
  const pagePathByUrl = new Map();
  const usedPaths = new Set();
  const assets = new Map();      // url -> {url, path, kind, buffer, contentType, text}
  const assetQueue = [];         // {url, hint}
  const queuedAssets = new Set();

  function uniquePath(p) {
    if (!usedPaths.has(p)) { usedPaths.add(p); return p; }
    const ext = path.posix.extname(p);
    const stem = p.slice(0, p.length - ext.length);
    for (let i = 1; ; i++) {
      const cand = stem + '-' + i + ext;
      if (!usedPaths.has(cand)) { usedPaths.add(cand); return cand; }
    }
  }

  function assetWanted(kind) {
    if (kind === 'stylesheet') return opts.css;
    if (kind === 'script') return opts.js;
    if (kind === 'image' || kind === 'media' || kind === 'font') return opts.images;
    return true;
  }

  function queueAsset(u, hint) {
    const key = u.toString();
    if (assets.has(key) || queuedAssets.has(key)) return;
    const kindGuess = kindFor(key, '', hint);
    if (!assetWanted(kindGuess)) return;
    if (queuedAssets.size + assets.size >= LIMITS.maxAssets) return;
    queuedAssets.add(key);
    assetQueue.push({ url: u, hint });
  }

  /* ---- crawl pages (BFS, same origin) ---- */
  const normalize = (u) => { const c = new URL(u.toString()); c.hash = ''; return c.toString(); };
  const queue = [{ url: start, depth: 0 }];
  const seenPages = new Set([normalize(start)]);

  while (queue.length && pages.size < opts.maxPages) {
    const { url, depth } = queue.shift();
    let res;
    try {
      res = await fetchURL(url.toString(), LIMITS.pageBytes, allowPrivate);
    } catch (e) {
      if (pages.size === 0) {
        if (e.message === 'TOO_LARGE') throw new Error('The starting page is larger than the size limit (' + Math.round(LIMITS.pageBytes / 1048576) + ' MB).');
        if (e.message === 'TIMEOUT') throw new Error('The site took too long to respond. Try again, or check the URL.');
        throw new Error('Could not reach that site: ' + e.message);
      }
      continue;
    }
    if (res.status >= 400) {
      if (pages.size === 0) throw new Error('The site returned HTTP ' + res.status + ' for that URL.');
      continue;
    }
    const finalUrl = new URL(res.finalUrl);
    const ct = (res.headers['content-type'] || '').toLowerCase();
    if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml')) {
      if (pages.size === 0) throw new Error('That URL does not return an HTML page (content type: ' + ct.split(';')[0] + ').');
      continue;
    }
    // "/" and "/index.html" (etc.) are the same page: dedupe by output path
    const candidatePath = pagePathFor(finalUrl);
    const existing = [...pages.values()].find((p) => p.path === candidatePath);
    if (existing) {
      pagePathByUrl.set(normalize(url), existing.path);
      pagePathByUrl.set(normalize(finalUrl), existing.path);
      continue;
    }
    totalBytes += res.buffer.length;
    if (totalBytes > LIMITS.totalBytes) throw new Error('This site is larger than the total clone size limit. Try fewer pages.');

    const html = res.buffer.toString('utf8');
    const pPath = uniquePath(candidatePath);
    const titleMatch = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim().replace(/\s+/g, ' ') : '';
    const page = { url: finalUrl.toString(), path: pPath, html, title };
    pages.set(normalize(finalUrl), page);
    pagePathByUrl.set(normalize(url), pPath);
    pagePathByUrl.set(normalize(finalUrl), pPath);

    const { pageLinks, assets: found } = extractRefs(html, finalUrl.toString());
    for (const a of found) queueAsset(a.url, a.hint);
    if (depth < opts.depth) {
      for (const link of pageLinks) {
        if (link.origin !== origin) continue;
        const key = normalize(link);
        if (seenPages.has(key)) continue;
        // Skip obvious non-page links
        if (/\.(png|jpe?g|gif|webp|svg|ico|css|js|pdf|zip|mp4|mp3|woff2?|ttf)$/i.test(link.pathname)) continue;
        seenPages.add(key);
        queue.push({ url: link, depth: depth + 1 });
      }
    }
  }
  if (!pages.size) throw new Error('No pages could be downloaded from that URL.');

  /* ---- download assets (CSS may discover more) ---- */
  let cursor = 0;
  async function downloadAsset(item) {
    const key = item.url.toString();
    let res;
    try {
      res = await fetchURL(key, LIMITS.assetBytes, allowPrivate);
    } catch (e) { return; } // broken/oversized asset: leave absolute URL in output
    if (res.status >= 400) return;
    totalBytes += res.buffer.length;
    if (totalBytes > LIMITS.totalBytes) return;
    const ct = res.headers['content-type'] || '';
    const kind = kindFor(res.finalUrl, ct, item.hint);
    if (!assetWanted(kind)) return;
    const base = sanitizeSegment(new URL(res.finalUrl).pathname.split('/').filter(Boolean).pop() || 'asset');
    const dir = KIND_DIR[kind] || 'assets';
    const aPath = uniquePath(dir + '/' + base);
    const text = isTextKind(kind, res.finalUrl, ct);
    const record = {
      url: key, finalUrl: res.finalUrl, path: aPath, kind,
      buffer: res.buffer, contentType: ct, text,
    };
    assets.set(key, record);
    if (res.finalUrl !== key) assets.set(res.finalUrl, record);
    if (kind === 'stylesheet' && text) {
      for (const ref of extractCssRefs(res.buffer.toString('utf8'), res.finalUrl)) {
        queueAsset(ref.url, ref.hint);
      }
    }
  }
  while (cursor < assetQueue.length) {
    const batch = assetQueue.slice(cursor, cursor + LIMITS.concurrency);
    cursor += batch.length;
    await Promise.all(batch.map(downloadAsset));
  }

  /* ---- rewrite references ---- */
  function rewriteRef(ref, baseUrl, fromFile) {
    if (!ref || SKIP_SCHEME.test(ref.trim())) return ref;
    const u = resolveRef(ref, baseUrl);
    if (!u) return ref;
    const hash = u.hash || '';
    const pagePath = pagePathByUrl.get(normalize(u));
    if (pagePath) return relPath(fromFile, pagePath) + hash;
    const asset = assets.get(u.toString());
    if (asset) return relPath(fromFile, asset.path);
    return u.toString(); // not downloaded: keep working absolute URL
  }

  function rewriteSrcset(value, baseUrl, fromFile) {
    return parseSrcset(value)
      .map((e) => rewriteRef(e.url, baseUrl, fromFile) + (e.descriptor ? ' ' + e.descriptor : ''))
      .join(', ');
  }

  function rewriteCss(css, baseUrl, fromFile) {
    css = css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi, (whole, a, b, c) => {
      const v = (a ?? b ?? c ?? '').trim();
      if (!v || SKIP_SCHEME.test(v)) return whole;
      return 'url("' + rewriteRef(v, baseUrl, fromFile) + '")';
    });
    css = css.replace(/@import\s+(?:"([^"]*)"|'([^']*)')/gi, (whole, a, b) => {
      const v = (a ?? b ?? '').trim();
      return '@import "' + rewriteRef(v, baseUrl, fromFile) + '"';
    });
    return css;
  }

  function rewriteHtml(html, baseUrl, fromFile) {
    // Remove <base> so relative paths resolve against the file itself
    html = html.replace(/<base\b[^>]*>/gi, '');
    html = html.replace(/\b(href|src|poster|action|data-src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (whole, attr, a, b) => {
        const v = a ?? b ?? '';
        return attr + '="' + rewriteRef(v, baseUrl, fromFile) + '"';
      });
    html = html.replace(/\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
      (whole, a, b) => 'srcset="' + rewriteSrcset(a ?? b ?? '', baseUrl, fromFile) + '"');
    // Inline styles
    html = html.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi, (whole, a, b, c) => {
      const v = (a ?? b ?? c ?? '').trim();
      if (!v || SKIP_SCHEME.test(v)) return whole;
      return 'url("' + rewriteRef(v, baseUrl, fromFile) + '")';
    });
    return html;
  }

  /* ---- assemble project files ---- */
  const files = [];
  const firstPage = pages.values().next().value;
  for (const page of pages.values()) {
    files.push({
      path: page.path, kind: 'page', encoding: 'utf8',
      content: rewriteHtml(page.html, page.url, page.path),
    });
  }
  const emittedAssets = new Set();
  for (const asset of assets.values()) {
    if (emittedAssets.has(asset.path)) continue;
    emittedAssets.add(asset.path);
    if (asset.text) {
      let content = asset.buffer.toString('utf8');
      if (asset.kind === 'stylesheet') content = rewriteCss(content, asset.finalUrl, asset.path);
      files.push({ path: asset.path, kind: asset.kind, encoding: 'utf8', content });
    } else {
      files.push({ path: asset.path, kind: asset.kind, encoding: 'base64', content: asset.buffer.toString('base64') });
    }
  }

  const title = firstPage.title || domain;
  const readme = [
    '# ' + title,
    '',
    'Cloned from ' + start.toString() + ' with SiteCloner.',
    '',
    '## Run locally',
    '',
    'Open `index.html` in your browser, or serve the folder:',
    '',
    '```',
    'npx serve .',
    '# or',
    'python3 -m http.server 8000',
    '```',
    '',
    '## Notes',
    '',
    '- ' + pages.size + ' page(s), ' + emittedAssets.size + ' asset file(s).',
    '- Internal links and asset paths were rewritten to local relative paths.',
    '- Anything that needed a server on the original site (forms, login,',
    '  search, checkout) will not work from these static files alone.',
    '- Only use this copy if you own the site or have permission to copy it.',
    '',
  ].join('\n');
  files.push({ path: 'README.md', kind: 'other', encoding: 'utf8', content: readme });

  const totalSize = files.reduce((sum, f) =>
    sum + (f.encoding === 'base64' ? Buffer.from(f.content, 'base64').length : Buffer.byteLength(f.content)), 0);

  return {
    projectName: domain,
    domain,
    title,
    stats: { pages: pages.size, assets: emittedAssets.size, totalSize },
    files,
  };
}


module.exports = { cloneSite };
