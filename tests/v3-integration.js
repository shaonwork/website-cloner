'use strict';
/* V3 integration test: fixture site (WordPress + Shopify markers, JSON-LD,
   RSS, flawed audit page, known design tokens) cloned through the real
   cloneSite pipeline with streaming progress. Run: node tests/v3-integration.js */
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { cloneSite } = require('../lib/cloner');

let passed = 0;
function check(name, cond) {
  assert(cond, name);
  passed++;
  console.log('  ok -', name);
}

let aboutVersion = 1;
const CSS = `:root{--brand:#F4BE38;--ink:#587529}
body{font-family:"Inter",sans-serif;color:#587529;background:#EDDA5E}
h1{color:#F4BE38;font-family:"Inter",sans-serif}
.btn{background:#71951E;border-radius:12px;box-shadow:0 4px 16px rgba(88,117,41,.3)}
.card{border-radius:12px;color:#F4BE38}`;
function page(title, body, head) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>${title}</title><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="WordPress 6.7">
<link rel="https://api.w.org/" href="/wp-json/">
<link rel="alternate" type="application/rss+xml" title="Feed" href="/feed.xml">
<link rel="stylesheet" href="/wp-content/themes/grove/style.css">
<script src="https://cdn.shopify.com/s/files/1/theme.js"></script>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Grove Fixture","email":"hello@grove.example"}</script>
${head || ''}</head><body>
<header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header>
<main>${body}</main>
<footer>Contact hello@grove.example or +880 1712-345678</footer>
<script src="/wp-content/plugins/grovetools/app.js"></script>
</body></html>`;
}
const HOME = page('Grove Fixture — Home Page Title Here',
  `<h1>Welcome to Grove</h1><h2>Our story</h2>
   <p>${'Grove makes honest tools for small teams. '.repeat(12)}</p>
   <img src="/wp-content/uploads/hero.png" alt="Grove hero">
   <img src="/wp-content/uploads/missing-alt.png">
   <a href="https://example.org/partner">Partner</a>`,
  '<meta name="description" content="Grove Fixture is a test site with a proper meta description that is long enough to pass the audit length check easily.">' +
  '<meta property="og:title" content="Grove"><meta property="og:description" content="Grove desc">' +
  '<meta property="og:image" content="/og.png"><link rel="canonical" href="/">');
const about = () => page('About Grove',
  `<h1>About</h1><h3>Skipped heading level</h3><p>About version ${aboutVersion}. ${'More text here. '.repeat(10)}</p>`);
const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>Grove Feed</title>
<item><title>First post</title><link>http://fixture/first</link><pubDate>Mon, 01 Dec 2025 10:00:00 GMT</pubDate></item>
<item><title>Second post</title><link>http://fixture/second</link><pubDate>Tue, 02 Dec 2025 10:00:00 GMT</pubDate></item>
</channel></rss>`;

const routes = {
  '/': () => [200, 'text/html', HOME],
  '/about': () => [200, 'text/html', about()],
  '/wp-content/themes/grove/style.css': () => [200, 'text/css', CSS],
  '/wp-content/plugins/grovetools/app.js': () => [200, 'text/javascript', 'console.log("grove");'],
  '/wp-content/uploads/hero.png': () => [200, 'image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
  '/wp-content/uploads/missing-alt.png': () => [200, 'image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
  '/feed.xml': () => [200, 'application/rss+xml', FEED],
  '/wp-json/': () => [200, 'application/json', JSON.stringify({
    name: 'Grove Fixture', description: 'Tools for small teams', url: 'http://fixture',
    namespaces: ['wp/v2', 'oembed/1.0'] })],
  '/wp-json/wp/v2/posts': () => [200, 'application/json', JSON.stringify([
    { title: { rendered: 'First &amp; Post' }, slug: 'first-post', date: '2025-12-01T10:00:00',
      excerpt: { rendered: '<p>Hello excerpt</p>' }, link: 'http://fixture/first-post' },
    { title: { rendered: 'Second Post' }, slug: 'second-post', date: '2025-12-02T10:00:00',
      excerpt: { rendered: '<p>Second excerpt</p>' }, link: 'http://fixture/second-post' }])],
  '/wp-json/wp/v2/pages': () => [200, 'application/json', JSON.stringify([
    { title: { rendered: 'About' }, slug: 'about', link: 'http://fixture/about' }])],
  '/wp-json/wp/v2/categories': () => [200, 'application/json', JSON.stringify([
    { name: 'News', slug: 'news', count: 2 }, { name: 'Guides', slug: 'guides', count: 5 }])],
  '/wp-json/wp/v2/media': () => [200, 'application/json', JSON.stringify([{ id: 1 }, { id: 2 }, { id: 3 }])],
  '/products.json': () => [200, 'application/json', JSON.stringify({ products: [
    { title: 'Grove Mug', handle: 'grove-mug', variants: [{ price: '12.00' }, { price: '15.50' }],
      images: [{ src: 'x' }, { src: 'y' }] },
    { title: 'Grove Tee', handle: 'grove-tee', variants: [{ price: '25.00' }], images: [{ src: 'z' }] }] })],
  '/collections.json': () => [200, 'application/json', JSON.stringify({ collections: [
    { title: 'All', handle: 'all', products_count: 2 }] })],
  '/sitemap.xml': () => [404, 'text/plain', 'no'],
  '/favicon.ico': () => [404, 'text/plain', 'no'],
};

async function main() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture');
    const route = routes[u.pathname];
    if (!route) { res.writeHead(404); res.end('not found'); return; }
    const [status, type, body] = route();
    res.writeHead(status, { 'Content-Type': type });
    res.end(body);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // Point canonical/feed links at the real origin where it matters.
  try {
    const events = [];
    const project = await cloneSite(base + '/', { maxPages: 10, depth: 2 },
      { allowPrivate: true, onProgress: e => events.push(e) });
    const intel = project.intelligence;
    if (!intel) console.error('warnings:', JSON.stringify(project.report.warnings, null, 2));
    check('intelligence attached', !!intel);
    check('streaming intelligence phase emitted',
      events.some(e => e.type === 'phase' && e.phase === 'intelligence'));
    check('streaming audit phase emitted',
      events.some(e => e.type === 'phase' && e.phase === 'audit'));
    check('intel progress events emitted', events.some(e => e.type === 'intel'));

    const wp = intel.platforms.wordpress;
    check('wordpress detected', !!wp && wp.detected);
    check('wp site name', wp.site && wp.site.name === 'Grove Fixture');
    check('wp posts fetched', wp.posts.length === 2 && wp.posts[0].title === 'First & Post');
    check('wp pages fetched', wp.pages.length === 1);
    check('wp categories fetched', wp.categories.length === 2);
    check('wp media count', wp.counts.media === 3);
    check('wp theme hint', wp.themes.includes('grove'));
    check('wp plugin hint', wp.plugins.includes('grovetools'));

    const sh = intel.platforms.shopify;
    check('shopify detected', !!sh && sh.detected);
    check('shopify products', sh.products.length === 2);
    check('shopify price range', sh.products[0].priceMin === 12 && sh.products[0].priceMax === 15.5);
    check('shopify collections', sh.collections.length === 1);

    check('json-ld parsed', intel.generic.jsonLd.length >= 1 &&
      JSON.stringify(intel.generic.jsonLd).includes('Organization'));
    check('rss feed parsed', !!intel.generic.feed && intel.generic.feed.items.length === 2);
    check('og captured', intel.generic.og && intel.generic.og.title === 'Grove');

    const content = intel.content;
    check('content pages analysed', content.pages.length === 2);
    check('article text extracted', content.pages[0].articleText.includes('Grove makes honest tools'));
    check('headings outline', content.pages[0].headings.some(h => h.level === 1));
    check('emails found', content.emails.includes('hello@grove.example'));
    check('phones found', content.phones.length >= 1);
    check('images listed', content.pages[0].images.length === 2);
    check('external links listed',
      content.pages[0].links.external.some(l => l.href.includes('example.org')));

    const tokens = intel.tokens;
    check('token colour counted', tokens.colors.some(c => c.hex.toUpperCase() === '#F4BE38' && c.count >= 2));
    check('token font found', tokens.fonts.some(f => /inter/i.test(f.family)));
    check('custom props found', tokens.customProps.some(v => v.name === '--brand'));
    check('radius found', tokens.radii.some(r => r.value === '12px'));

    const audit = intel.audit;
    check('audit checks present', audit.checks.length >= 12);
    check('audit score math', audit.score <= audit.maxScore && audit.scorePct >= 0 && audit.scorePct <= 100);
    const altCheck = audit.checks.find(c => /alt/i.test(c.id + c.label));
    check('alt check warns/fails on missing alt', !!altCheck && altCheck.status !== 'pass');
    check('audit summary weight', audit.summary.pageWeight === project.stats.totalSize);
    check('largest assets listed', audit.summary.largestAssets.length >= 1);

    /* compare diff via the frontend pure functions */
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const pure = html.split('PURE-START (no DOM — unit-testable in Node) ================= */')[1]
      .split('/* ================= PURE-END')[0];
    const fn = new Function(pure + '; return { hashContent, projectHashes, computeCompare, buildZipBytes, parseZip };');
    const { projectHashes, computeCompare, buildZipBytes, parseZip } = fn();
    const prevEntry = { savedAt: new Date().toISOString(), hashes: projectHashes(project), project };
    aboutVersion = 2;
    const project2 = await cloneSite(base + '/', { maxPages: 10, depth: 2 }, { allowPrivate: true });
    const diff = computeCompare(prevEntry, project2);
    check('compare detects changed about page', diff.changed.some(p => p.includes('about')));
    check('compare no false adds', diff.added.length === 0 && diff.removed.length === 0);

    /* deploy package contents (same extra files the UI adds) */
    const extra = ['netlify.toml', 'vercel.json', '_redirects', 'DEPLOY.md']
      .map(p => ({ path: p, kind: 'other', encoding: 'utf8', content: 'x' }));
    const zip = buildZipBytes(project.files.concat(extra));
    const parsed = await parseZip(zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength));
    const names = parsed.map(f => f.path);
    check('deploy zip has 4 extra files',
      ['netlify.toml', 'vercel.json', '_redirects', 'DEPLOY.md'].every(n => names.includes(n)));

    /* SSRF still enforced without allowPrivate */
    let blocked = false;
    try { await cloneSite(base + '/', {}, {}); } catch (e) { blocked = true; }
    check('SSRF blocks localhost by default', blocked);

    console.log(`\nV3 integration: ${passed} checks passed`);
  } finally {
    server.close();
  }
}
main().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
