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
const { gatherIntelligence } = require('./intelligence');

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
  const redirects = [];
  for (let hop = 0; hop <= LIMITS.maxRedirects; hop++) {
    await assertPublicURL(current, allowPrivate); // re-checked on every redirect hop
    const res = await fetchOnce(current, maxBytes);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      const next = new URL(res.headers.location, current);
      redirects.push({ from: current.toString(), to: next.toString(), status: res.status });
      current = next;
      continue;
    }
    return { ...res, finalUrl: current.toString(), redirects };
  }
  throw new Error('Too many redirects.');
}

function friendlyFetchError(e) {
  if (!e) return 'Unknown error';
  if (e.message === 'TOO_LARGE') return 'Too large (exceeds size limit)';
  if (e.message === 'TIMEOUT') return 'Timed out';
  if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') return 'Could not resolve hostname';
  if (e.code === 'ECONNREFUSED') return 'Connection refused';
  if (e.code === 'ECONNRESET') return 'Connection reset';
  if (/blocked/i.test(e.message || '')) return 'Blocked: ' + e.message;
  return e.message || String(e);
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
    if (tag === 'link') {
      // Only fetchable link relations are assets. canonical/alternate/
      // preconnect/etc. must not be downloaded (canonical would pull
      // the page itself in as a bogus "stylesheet").
      const rel = (getAttr('rel') || '').toLowerCase();
      const fetchable = ['stylesheet', 'icon', 'apple-touch-icon',
        'apple-touch-startup-image', 'mask-icon', 'preload',
        'modulepreload', 'manifest'];
      if (rel && !fetchable.some((r) => rel.split(/\s+/).includes(r))) continue;
    }
    const hint = tag === 'link'
        ? (((getAttr('rel') || '').toLowerCase().includes('icon')) ? 'image' : 'stylesheet')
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
/* Meta / tech detection / tracker stripping / sitemap                 */
/* ------------------------------------------------------------------ */
function decodeEntities(s) {
  if (!s) return s;
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function getAttrFromTag(tagText, name) {
  const r = new RegExp('\\b' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const mm = tagText.match(r);
  return mm ? decodeEntities(mm[1] ?? mm[2] ?? mm[3] ?? '') : null;
}

function cleanMeta(v) {
  if (v == null) return null;
  const t = String(v).trim().replace(/\s+/g, ' ');
  return t ? t : null;
}

function extractMeta(html, baseUrl, title) {
  const meta = {
    title: cleanMeta(title), description: null, ogTitle: null,
    ogDescription: null, ogImage: null, canonical: null, lang: null,
    robots: null, themeColor: null,
  };
  const htmlTag = html.match(/<html\b[^>]*>/i);
  if (htmlTag) meta.lang = cleanMeta(getAttrFromTag(htmlTag[0], 'lang'));
  let m;
  const metaRe = /<meta\b[^>]*>/gi;
  while ((m = metaRe.exec(html)) !== null) {
    const name = (getAttrFromTag(m[0], 'name') || '').toLowerCase();
    const prop = (getAttrFromTag(m[0], 'property') || '').toLowerCase();
    const content = cleanMeta(getAttrFromTag(m[0], 'content'));
    if (!content) continue;
    if (name === 'description' && !meta.description) meta.description = content;
    else if (prop === 'og:title' && !meta.ogTitle) meta.ogTitle = content;
    else if (prop === 'og:description' && !meta.ogDescription) meta.ogDescription = content;
    else if (prop === 'og:image' && !meta.ogImage) {
      const u = resolveRef(content, baseUrl);
      meta.ogImage = u ? u.toString() : content;
    } else if (name === 'robots' && !meta.robots) meta.robots = content;
    else if (name === 'theme-color' && !meta.themeColor) meta.themeColor = content;
  }
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const rel = (getAttrFromTag(m[0], 'rel') || '').toLowerCase();
    if (rel.split(/\s+/).includes('canonical')) {
      const href = getAttrFromTag(m[0], 'href');
      if (href) {
        const u = resolveRef(href, baseUrl);
        meta.canonical = u ? u.toString() : cleanMeta(href);
      }
      break;
    }
  }
  return meta;
}

function findFaviconRef(html, baseUrl) {
  let m;
  let fallback = null;
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const rel = (getAttrFromTag(m[0], 'rel') || '').toLowerCase();
    const href = getAttrFromTag(m[0], 'href');
    if (!href) continue;
    const rels = rel.split(/\s+/);
    if (rels.includes('icon')) {
      const u = resolveRef(href, baseUrl);
      if (u) return u;
    }
    if (!fallback && (rel.includes('apple-touch-icon') || rel.includes('mask-icon'))) {
      fallback = resolveRef(href, baseUrl);
    }
  }
  return fallback;
}

const TRACKER_PATTERNS = [
  'googletagmanager.com', 'google-analytics.com', 'connect.facebook.net',
  'hotjar', 'clarity.ms', 'plausible', 'segment', 'mixpanel', 'fullstory',
];

function stripTrackersFromHtml(html) {
  let removed = 0;
  const out = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, (whole) => {
    const lower = whole.toLowerCase();
    if (TRACKER_PATTERNS.some((p) => lower.includes(p))) { removed++; return ''; }
    return whole;
  });
  // Self-closing / unclosed script tags with a tracker src.
  const out2 = out.replace(/<script\b[^>]*\/?>/gi, (whole) => {
    const lower = whole.toLowerCase();
    if (TRACKER_PATTERNS.some((p) => lower.includes(p))) { removed++; return ''; }
    return whole;
  });
  return { html: out2, removed };
}

function detectTech(htmlAll, headers) {
  const tech = [];
  const add = (name, evidence) => {
    if (evidence) tech.push({ name, evidence: String(evidence).trim().slice(0, 120) });
  };
  const find = (re) => { const m = htmlAll.match(re); return m ? m[0] : null; };
  add('WordPress', find(/wp-content\/[^\s"'<>]*/i) || find(/wp-includes\/[^\s"'<>]*/i) ||
    find(/<meta[^>]+name=["']generator["'][^>]+content=["'][^"']*WordPress[^"']*["']/i));
  add('Shopify', find(/cdn\.shopify\.com[^\s"'<>]*/i));
  add('Next.js', find(/__NEXT_DATA__/) || find(/\/_next\/static\/[^\s"'<>]*/));
  add('React', find(/data-reactroot/) || find(/react\.production[^\s"'<>]*/i));
  add('Vue', find(/data-v-[a-z0-9]+/i) || find(/vue\.global[^\s"'<>]*/i) || find(/__VUE__/));
  add('Nuxt', find(/__NUXT__/));
  add('Angular', find(/ng-version=["'][^"']*["']/i));
  add('jQuery', find(/<script[^>]+src=["'][^"']*jquery[^"']*["']/i));
  add('Bootstrap', find(/(?:href|src)=["'][^"']*bootstrap[^"']*\.(?:css|js)[^"']*["']/i));
  // Tailwind: explicit asset, else conservative utility-class density.
  let tailwind = find(/(?:href|src)=["'][^"']*tailwind[^"']*["']/i);
  if (!tailwind) {
    const utilityRe = /^(?:flex|grid|hidden|block|inline-block|relative|absolute|fixed|sticky|items-(?:center|start|end|stretch)|justify-(?:center|between|start|end|around)|text-(?:xs|sm|base|lg|xl|2xl|3xl|4xl|5xl|center|left|right|white|black)|font-(?:bold|semibold|medium|normal)|bg-[a-z]+-\d{2,3}|text-[a-z]+-\d{2,3}|[pm][xytrbl]?-\d+(?:\.\d+)?|w-(?:full|screen|\d+)|h-(?:full|screen|\d+)|max-w-[a-z0-9]+|rounded(?:-[a-z]+)?|shadow(?:-[a-z]+)?|gap-\d+|space-[xy]-\d+|border(?:-[a-z]+)?|mx-auto|overflow-hidden|object-cover|leading-[a-z0-9]+|tracking-[a-z]+)$/;
    let total = 0;
    const distinct = new Set();
    const classRe = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let cm;
    while ((cm = classRe.exec(htmlAll)) !== null) {
      for (const tok of (cm[1] ?? cm[2] ?? '').split(/\s+/)) {
        // Strip responsive/state prefixes like md: hover:
        const base = tok.replace(/^(?:[a-z]+:)+/, '');
        if (utilityRe.test(base)) { total++; distinct.add(base); }
      }
    }
    if (total >= 40 && distinct.size >= 15) {
      tailwind = 'utility classes (' + total + ' occurrences, ' + distinct.size + ' distinct)';
    }
  }
  add('Tailwind', tailwind);
  add('Webflow', find(/data-wf-[a-z-]+/i));
  add('Wix', find(/static\.wixstatic[^\s"'<>]*/i));
  add('Squarespace', find(/[^\s"'<>]*squarespace-cdn[^\s"'<>]*/i));
  add('Google Analytics',
    find(/googletagmanager\.com\/gtag[^\s"'<>]*/i) || find(/\bgtag\s*\(/) ||
    find(/\bG-[A-Z0-9]{6,}\b/) || find(/\bUA-\d{4,}-\d+\b/));
  const server = headers && headers.server;
  const cfRay = headers && headers['cf-ray'];
  add('Cloudflare', find(/cdn-cgi\/[^\s"'<>]*/i) ||
    (server && /cloudflare/i.test(server) ? 'server: ' + server : null) ||
    (cfRay ? 'cf-ray: ' + cfRay : null));
  return tech;
}

function parseSitemapLocs(xml) {
  const locs = [];
  const re = /<loc>\s*([^<]+?)\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) locs.push(decodeEntities(m[1].trim()));
  return locs;
}

/* ------------------------------------------------------------------ */
/* The cloner                                                          */
/* ------------------------------------------------------------------ */
async function cloneSite(startUrlStr, options, runtime) {
  const startedAt = Date.now();
  options = options || {};
  const allowPrivate = !!(runtime && runtime.allowPrivate);
  const onProgress = runtime && typeof runtime.onProgress === 'function' ? runtime.onProgress : null;
  let assetsDone = 0;
  let assetsFailed = 0;
  function emit(ev) {
    if (!onProgress) return;
    try { onProgress({ elapsedMs: Date.now() - startedAt, ...ev }); } catch (e) { /* never break the clone */ }
  }
  function emitTotals() {
    emit({ type: 'totals', pages: pages.size, assets: assetsDone, totalBytes, downloadedBytes: totalBytes });
  }
  const opts = {
    css: options.css !== false,
    js: options.js !== false,
    images: options.images !== false,
    externalAssets: options.externalAssets !== false,
    stripTrackers: options.stripTrackers === true,
    useSitemap: options.useSitemap !== false,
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
  // Effective site origin for the externalAssets check; updated to the
  // start page's final origin (handles www -> apex style redirects).
  let siteOrigin = origin;
  const warnings = [];
  function addWarning(type, url, message) {
    if (warnings.length >= 100) return;
    warnings.push({ type, url: String(url), message: String(message) });
    emit({ type: 'warning', kind: type, url: String(url), message: String(message) });
  }
  let trackersRemoved = 0;
  const sitemapInfo = { found: false, urls: 0 };
  let firstPageInfo = null; // {finalUrl, redirects, headers, rawHtml, title}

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

  const capWarnedAssets = new Set();
  function queueAsset(u, hint) {
    const key = u.toString();
    if (assets.has(key) || queuedAssets.has(key)) return;
    // externalAssets=false: cross-origin refs stay absolute, never queued.
    if (!opts.externalAssets && u.origin !== siteOrigin) return;
    const kindGuess = kindFor(key, '', hint);
    if (!assetWanted(kindGuess)) return;
    if (queuedAssets.size + assets.size >= LIMITS.maxAssets) {
      if (!capWarnedAssets.has(key)) {
        capWarnedAssets.add(key);
        addWarning('asset', key, 'Skipped: asset limit (' + LIMITS.maxAssets + ') reached');
      }
      return;
    }
    queuedAssets.add(key);
    assetQueue.push({ url: u, hint });
  }

  /* ---- crawl pages (BFS, same origin) ---- */
  const normalize = (u) => { const c = new URL(u.toString()); c.hash = ''; return c.toString(); };
  const queue = [{ url: start, depth: 0 }];
  const seenPages = new Set([normalize(start)]);
  const NON_PAGE_EXT = /\.(png|jpe?g|gif|webp|svg|ico|css|js|pdf|zip|mp4|mp3|woff2?|ttf|xml)$/i;

  // Sitemap discovery: failures are silent (no warnings). Same-origin
  // page URLs are appended to the crawl queue at depth 1, so BFS links
  // from the start page keep priority; maxPages/depth still apply.
  async function loadSitemap() {
    if (!opts.useSitemap) return;
    try {
      const res = await fetchURL(origin + '/sitemap.xml', LIMITS.pageBytes, allowPrivate);
      if (res.status >= 400) return;
      const xml = res.buffer.toString('utf8');
      if (!/<(urlset|sitemapindex)[\s>]/i.test(xml)) return;
      sitemapInfo.found = true;
      let locs = parseSitemapLocs(xml);
      if (/<sitemapindex[\s>]/i.test(xml)) {
        // One level of sitemap index: fetch up to 5 child sitemaps.
        const childLocs = [];
        for (const child of locs.slice(0, 5)) {
          try {
            const cu = new URL(child);
            if (cu.origin !== origin) continue;
            const cres = await fetchURL(cu.toString(), LIMITS.pageBytes, allowPrivate);
            if (cres.status >= 400) continue;
            childLocs.push(...parseSitemapLocs(cres.buffer.toString('utf8')));
          } catch (e) { /* silent */ }
        }
        locs = childLocs;
      }
      const unique = new Set();
      let enqueued = 0;
      for (const loc of locs) {
        let u;
        try { u = new URL(loc); } catch (e) { continue; }
        if (u.origin !== origin) continue;
        if (NON_PAGE_EXT.test(u.pathname)) continue;
        const key = normalize(u);
        if (unique.has(key)) continue;
        unique.add(key);
        if (!seenPages.has(key) && enqueued < 500) {
          seenPages.add(key);
          queue.push({ url: u, depth: 1 });
          enqueued++;
        }
      }
      sitemapInfo.urls = unique.size;
    } catch (e) { /* silent: sitemap is best-effort */ }
  }
  let sitemapLoaded = false;
  emit({ type: 'phase', phase: 'fetching', message: 'Fetching ' + start.toString() });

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
      addWarning('page', url.toString(), friendlyFetchError(e));
      continue;
    }
    if (res.status >= 400) {
      if (pages.size === 0) throw new Error('The site returned HTTP ' + res.status + ' for that URL.');
      addWarning('page', url.toString(), 'HTTP ' + res.status);
      continue;
    }
    const finalUrl = new URL(res.finalUrl);
    const ct = (res.headers['content-type'] || '').toLowerCase();
    if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml')) {
      if (pages.size === 0) throw new Error('That URL does not return an HTML page (content type: ' + ct.split(';')[0] + ').');
      addWarning('page', url.toString(), 'Not an HTML page (content type: ' + ct.split(';')[0] + ')');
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

    const rawHtml = res.buffer.toString('utf8');
    const pPath = uniquePath(candidatePath);
    const titleMatch = rawHtml.match(/<title[^>]*>([^<]*)<\/title>/i);
    const title = titleMatch ? decodeEntities(titleMatch[1].trim().replace(/\s+/g, ' ')) : '';
    let html = rawHtml;
    if (opts.stripTrackers) {
      const stripped = stripTrackersFromHtml(html);
      html = stripped.html;
      trackersRemoved += stripped.removed;
    }
    const isFirstPage = pages.size === 0;
    if (isFirstPage) {
      siteOrigin = finalUrl.origin;
      firstPageInfo = {
        finalUrl: finalUrl.toString(),
        redirects: res.redirects || [],
        headers: res.headers || {},
        rawHtml,
        title,
      };
    }
    const page = { url: finalUrl.toString(), path: pPath, html, rawHtml, title };
    pages.set(normalize(finalUrl), page);
    pagePathByUrl.set(normalize(url), pPath);
    pagePathByUrl.set(normalize(finalUrl), pPath);

    emit({ type: 'page', url: finalUrl.toString(), status: res.status, bytes: res.buffer.length,
           pagesDone: pages.size, pagesQueued: queue.length });
    emitTotals();
    // Refs come from the (possibly tracker-stripped) HTML so stripped
    // tracker scripts are neither emitted nor downloaded.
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
    if (isFirstPage && !sitemapLoaded) {
      sitemapLoaded = true;
      if (opts.useSitemap) emit({ type: 'phase', phase: 'sitemap', message: 'Checking sitemap.xml' });
      await loadSitemap();
      if (opts.useSitemap) emit({ type: 'sitemap', found: sitemapInfo.found, urls: sitemapInfo.urls });
      emit({ type: 'phase', phase: 'crawling', message: 'Crawling pages' });
    }
  }
  if (!pages.size) throw new Error('No pages could be downloaded from that URL.');

  /* ---- download assets (CSS may discover more) ---- */
  emit({ type: 'phase', phase: 'assets', message: 'Downloading assets' });
  let cursor = 0;
  async function downloadAsset(item) {
    const key = item.url.toString();
    let res;
    try {
      res = await fetchURL(key, LIMITS.assetBytes, allowPrivate);
    } catch (e) {
      // Broken/oversized asset: leave absolute URL in output, but warn.
      addWarning('asset', key, friendlyFetchError(e));
      assetsFailed++;
      return;
    }
    if (res.status >= 400) {
      addWarning('asset', key, 'HTTP ' + res.status);
      assetsFailed++;
      return;
    }
    if (totalBytes + res.buffer.length > LIMITS.totalBytes) {
      addWarning('asset', key, 'Skipped: total clone size limit reached');
      assetsFailed++;
      return;
    }
    totalBytes += res.buffer.length;
    const ct = res.headers['content-type'] || '';
    const kind = kindFor(res.finalUrl, ct, item.hint);
    if (!assetWanted(kind)) { assetsFailed++; return; }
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
    assetsDone++;
    emit({ type: 'asset', kind, url: key, filename: base, bytes: res.buffer.length,
           assetsDone, assetsQueued: Math.max(0, assetQueue.length - assetsDone - assetsFailed) });
    emitTotals();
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

  emit({ type: 'phase', phase: 'rewriting', message: 'Rewriting paths for offline use' });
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
    // canonical/alternate links keep their absolute URLs untouched.
    const preserved = [];
    html = html.replace(/<link\b[^>]*>/gi, (whole) => {
      const rel = (getAttrFromTag(whole, 'rel') || '').toLowerCase();
      if (rel.split(/\s+/).includes('canonical') || rel.split(/\s+/).includes('alternate')) {
        preserved.push(whole);
        return '<!--sitecloner-preserve-' + (preserved.length - 1) + '-->';
      }
      return whole;
    });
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
    html = html.replace(/<!--sitecloner-preserve-(\d+)-->/g,
      (whole, i) => preserved[Number(i)] || whole);
    return html;
  }

  emit({ type: 'phase', phase: 'packaging', message: 'Building project files' });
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

  for (const f of files) {
    f.size = f.encoding === 'base64'
      ? Buffer.from(f.content, 'base64').length
      : Buffer.byteLength(f.content);
  }
  const totalSize = files.reduce((sum, f) => sum + f.size, 0);
  const sizeByKind = { page: 0, stylesheet: 0, script: 0, image: 0, font: 0, media: 0, other: 0 };
  for (const f of files) {
    sizeByKind[Object.prototype.hasOwnProperty.call(sizeByKind, f.kind) ? f.kind : 'other'] += f.size;
  }

  /* ---- report: favicon (best-effort, silent, capped at 256KB) ---- */
  let favicon = null;
  try {
    const FAVICON_CAP = 256 * 1024;
    const candidates = [];
    const iconRef = firstPageInfo && findFaviconRef(firstPageInfo.rawHtml, firstPageInfo.finalUrl);
    if (iconRef) candidates.push(iconRef.toString());
    const icoUrl = new URL('/favicon.ico', firstPageInfo ? firstPageInfo.finalUrl : start.toString()).toString();
    if (!candidates.includes(icoUrl)) candidates.push(icoUrl);
    const mimeFor = (urlStr, ct) => {
      const c = (ct || '').split(';')[0].trim().toLowerCase();
      if (c.startsWith('image/')) return c;
      const ext = (new URL(urlStr).pathname.split('.').pop() || '').toLowerCase();
      return { ico: 'image/x-icon', png: 'image/png', svg: 'image/svg+xml',
        jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[ext] || null;
    };
    for (const cand of candidates) {
      const already = assets.get(cand);
      if (already && already.buffer.length > 0 && already.buffer.length <= FAVICON_CAP) {
        const mime = mimeFor(cand, already.contentType);
        if (mime) { favicon = 'data:' + mime + ';base64,' + already.buffer.toString('base64'); break; }
      }
      try {
        const res = await fetchURL(cand, FAVICON_CAP, allowPrivate);
        if (res.status >= 400 || !res.buffer.length) continue;
        const mime = mimeFor(res.finalUrl, res.headers['content-type']);
        if (!mime) continue;
        favicon = 'data:' + mime + ';base64,' + res.buffer.toString('base64');
        break;
      } catch (e) { /* silent: try next candidate */ }
    }
  } catch (e) { favicon = null; }

  const meta = firstPageInfo
    ? extractMeta(firstPageInfo.rawHtml, firstPageInfo.finalUrl, firstPageInfo.title)
    : { title: cleanMeta(title), description: null, ogTitle: null, ogDescription: null,
        ogImage: null, canonical: null, lang: null, robots: null, themeColor: null };
  // Tech detection scans the raw (pre-strip) HTML of every crawled page.
  const htmlAll = [...pages.values()].map((p) => p.rawHtml || p.html).join('\n');
  const tech = detectTech(htmlAll, firstPageInfo ? firstPageInfo.headers : {});

  /* ---- V3 intelligence: platform data, content, tokens, audit ---- */
  let intelligence = null;
  try {
    intelligence = await gatherIntelligence({
      startUrl: start.toString(),
      origin: siteOrigin,
      domain,
      pages: [...pages.values()].map((p) => ({
        url: p.url, path: p.path, rawHtml: p.rawHtml || p.html, title: p.title,
      })),
      files,
      meta,
      brokenCount: warnings.length,
      fetchText: async (url, maxBytes) => {
        const res = await fetchURL(url, maxBytes || 1024 * 1024, allowPrivate);
        return { status: res.status, text: res.buffer.toString('utf8'),
                 finalUrl: res.finalUrl, headers: res.headers };
      },
      fetchJSON: async (url, maxBytes) => {
        const res = await fetchURL(url, maxBytes || 2 * 1024 * 1024, allowPrivate);
        let json = null;
        try { json = JSON.parse(res.buffer.toString('utf8')); }
        catch (e) { throw new Error('Response was not valid JSON'); }
        return { status: res.status, json, finalUrl: res.finalUrl, headers: res.headers };
      },
      emit,
      addWarning,
    });
  } catch (e) {
    addWarning('intelligence', start.toString(),
      'Backend data extraction failed: ' + friendlyFetchError(e));
  }

  return {
    projectName: domain,
    domain,
    title,
    stats: { pages: pages.size, assets: emittedAssets.size, totalSize },
    files,
    intelligence,
    report: {
      finalUrl: firstPageInfo ? firstPageInfo.finalUrl : start.toString(),
      redirects: firstPageInfo ? firstPageInfo.redirects : [],
      crawlMs: Date.now() - startedAt,
      favicon,
      meta,
      tech,
      warnings,
      sizeByKind,
      sitemap: sitemapInfo,
      trackersRemoved,
    },
  };
}


module.exports = { cloneSite };
