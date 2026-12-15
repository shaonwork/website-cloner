'use strict';
/* Plain-node tests for lib/intelligence.js — run: node tests/intelligence.test.js */
const assert = require('assert');
const I = require('../lib/intelligence');

let passed = 0;
const failures = [];
const queue = [];
function test(name, fn) { queue.push({ name, fn }); }

/* ---------------- fake fetch routing ---------------- */

function fakeFetchJSON(routes) {
  const sorted = [...routes].sort((a, b) => b[0].length - a[0].length);
  return async (url) => {
    for (const [match, response] of sorted) {
      if (url.includes(match)) {
        const value = typeof response === 'function' ? response(url) : response;
        if (value instanceof Error) throw value;
        if (value && typeof value.status === 'number') return { finalUrl: url, ...value };
        return { status: 200, json: value, finalUrl: url };
      }
    }
    throw new Error('no fake route for ' + url);
  };
}

function fakeFetchText(routes) {
  const sorted = [...routes].sort((a, b) => b[0].length - a[0].length);
  return async (url) => {
    for (const [match, response] of sorted) {
      if (url.includes(match)) {
        const value = typeof response === 'function' ? response(url) : response;
        if (value instanceof Error) throw value;
        if (value && typeof value.status === 'number') return { finalUrl: url, headers: {}, ...value };
        return { status: 200, text: value, finalUrl: url, headers: {} };
      }
    }
    throw new Error('no fake route for ' + url);
  };
}

function makeCtx(overrides) {
  const events = [];
  const warnings = [];
  const ctx = Object.assign({
    startUrl: 'https://example.com/',
    origin: 'https://example.com',
    domain: 'example.com',
    pages: [],
    files: [],
    meta: {},
    brokenCount: 0,
    fetchText: async () => { throw new Error('network disabled in test'); },
    fetchJSON: async () => { throw new Error('network disabled in test'); },
    emit: (e) => events.push(e),
    addWarning: (type, url, message) => warnings.push({ type, url, message }),
  }, overrides || {});
  ctx._events = events;
  ctx._warnings = warnings;
  return ctx;
}

/* ---------------- fixtures ---------------- */

const WP_HTML = `<!doctype html><html lang="en"><head>
<title>Acme Blog — Home</title>
<meta name="generator" content="WordPress 6.5.2">
<meta name="description" content="Acme blog about widgets, gadgets and other fine things for everyone.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="https://api.w.org/" href="https://blog.example.com/wp-json/">
<link rel="stylesheet" href="https://blog.example.com/wp-content/themes/acme-theme/style.css">
<script src="https://blog.example.com/wp-content/plugins/akismet/akismet.js"></script>
<style>.hero { color: #112233; font-family: Inter, sans-serif; }</style>
</head><body>
<header><nav>Home About</nav></header>
<main><article>
<h1>Welcome to Acme</h1>
<p>${'Acme makes wonderful widgets for people everywhere. '.repeat(8)}</p>
<p>Reach us at hello@acme.example.com or +1 (555) 123-4567.</p>
<img src="/wp-content/uploads/hero.png" alt="Hero image">
</article></main>
<footer>Copyright Acme</footer>
</body></html>`;

function wpRoutes(mediaCount) {
  return [
    ['/wp-json/wp/v2/posts', [
      { title: { rendered: 'First &amp; Foremost' }, slug: 'first', date: '2026-01-02T10:00:00', excerpt: { rendered: '<p>Hello <b>world</b> excerpt</p>' }, link: 'https://blog.example.com/first/' },
      { title: { rendered: 'Second Post' }, slug: 'second', date: '2026-01-03T10:00:00', excerpt: { rendered: '<p>Another excerpt</p>' }, link: 'https://blog.example.com/second/' },
    ]],
    ['/wp-json/wp/v2/pages', [
      { title: { rendered: 'About Us' }, slug: 'about', link: 'https://blog.example.com/about/' },
    ]],
    ['/wp-json/wp/v2/categories', [
      { name: 'News', slug: 'news', count: 5 },
      { name: 'Guides', slug: 'guides', count: 2 },
    ]],
    ['/wp-json/wp/v2/media', Array.from({ length: mediaCount == null ? 3 : mediaCount }, (_, i) => ({ id: i + 1 }))],
    ['/wp-json/', {
      name: 'Acme Blog', description: 'Widgets &amp; gadgets',
      url: 'https://blog.example.com', namespaces: ['oembed/1.0', 'wp/v2'],
    }],
  ];
}

const SHOPIFY_HTML = `<!doctype html><html lang="en"><head><title>Acme Store</title>
<script src="https://cdn.shopify.com/s/files/1/0001/theme.js"></script>
<script>window.Shopify = { shop: 'acme.myshopify.com' };</script>
</head><body><main><h1>Acme Store</h1><p>${'Great products for sale here today. '.repeat(10)}</p></main></body></html>`;

const GENERIC_HTML = `<!doctype html><html lang="en"><head>
<title>Generic Site Title</title>
<meta name="description" content="A generic site used for testing structured data extraction paths.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="https://example.com/">
<link rel="icon" href="/favicon.ico">
<link rel="alternate" type="application/rss+xml" title="Feed" href="/feed.xml">
<meta property="og:title" content="Generic OG Title">
<meta property="og:description" content="Generic OG description">
<meta property="og:image" content="/og.png">
<meta property="og:type" content="website">
<meta property="og:url" content="https://example.com/">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme"}</script>
<script type="application/ld+json">[{"@type":"WebSite","name":"Acme Site"},{"@type":"WebPage","name":"Home"}]</script>
<script type="application/ld+json">{not valid json</script>
<style>.x { color: #aabbcc; }</style>
</head><body>
<nav>Nav links here</nav>
<article>
<h1>Main Heading</h1>
<h2>Section Heading</h2>
<p>${'This is the main article body with plenty of useful text. '.repeat(8)}</p>
<p>Email team@example.com, call +880 1712-345678 or 555.123.4567. Posted 2026-12-15, price $49.99, order 12345678, server 192.168.1.1.</p>
<img src="/img/a.png" alt="A picture">
<img src="/img/b.png">
<a href="/about">About us</a>
<a href="/about">About again</a>
<a href="https://other.example.org/page">External</a>
<a href="mailto:contact@example.com">Mail</a>
<a href="tel:+442071234567">Call UK</a>
</article>
<footer>Footer text</footer>
</body></html>`;

const RSS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>Acme Feed</title><link>https://example.com/</link>
<item><title><![CDATA[First &amp; Post]]></title><link>https://example.com/first</link><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate></item>
<item><title>Second Post</title><link>https://example.com/second</link><pubDate>Tue, 02 Dec 2026 10:00:00 GMT</pubDate></item>
</channel></rss>`;

const CSS_FIXTURE = `
:root { --brand: #ff0000; --gap: 16px; }
body { color: #fff; background: #FFFFFF; font-family: 'Inter', sans-serif; }
h1 { color: rgb(255, 0, 0); font-family: Inter, Helvetica, sans-serif; border-radius: 8px; }
.card { border-radius: 8px; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5); color: transparent; }
.btn { border-radius: 999px; box-shadow: none; font-family: Georgia, serif; }
p { font-family: sans-serif; }
`;

const NOTION_PAYLOAD = {
  recordMap: {
    block: {
      'child-2': { value: { type: 'bulleted_list', properties: { title: [['Second item']] } } },
      root: {
        value: {
          type: 'page',
          properties: { title: [['My Notion Page']] },
          content: ['child-1', 'child-2', 'child-3', 'child-4'],
        },
      },
      'child-1': { value: { type: 'header', properties: { title: [['Intro ', ['b']], ['Section']] } } },
      'child-3': {
        value: {
          type: 'toggle', properties: { title: [['More details']] },
          content: ['child-3a'],
        },
      },
      'child-3a': { value: { type: 'text', properties: { title: [['Nested text']] } } },
      'child-4': { value: { type: 'divider' } },
    },
  },
};

/* ---------------- pure helpers ---------------- */

test('stripHtml removes tags/scripts and decodes entities', () => {
  assert.strictEqual(
    I.stripHtml('<p>Fish &amp; Chips</p><script>alert(1)</script> &#8212; tasty'),
    'Fish & Chips — tasty');
  assert.strictEqual(I.stripHtml(null), '');
});

test('extractContent prefers <article> and drops boilerplate', () => {
  const c = I.extractContent(GENERIC_HTML, 'https://example.com/');
  assert.strictEqual(c.title, 'Generic Site Title');
  assert.ok(c.articleText.includes('Main Heading'));
  assert.ok(c.articleText.includes('main article body'));
  assert.ok(!c.articleText.includes('Nav links here'));
  assert.ok(!c.articleText.includes('Footer text'));
  assert.ok(c.wordCount > 50);
});

test('extractContent headings, images and deduped internal/external links', () => {
  const c = I.extractContent(GENERIC_HTML, 'https://example.com/');
  assert.deepStrictEqual(c.headings, [
    { level: 1, text: 'Main Heading' },
    { level: 2, text: 'Section Heading' },
  ]);
  assert.deepStrictEqual(c.images, [
    { src: 'https://example.com/img/a.png', alt: 'A picture' },
    { src: 'https://example.com/img/b.png', alt: '' },
  ]);
  assert.deepStrictEqual(c.links.internal.map((l) => l.href), ['https://example.com/about']);
  assert.deepStrictEqual(c.links.external.map((l) => l.href), ['https://other.example.org/page']);
});

test('extractContent finds emails/phones, rejects dates, prices, IPs, bare numbers', () => {
  const c = I.extractContent(GENERIC_HTML, 'https://example.com/');
  assert.ok(c.emails.includes('team@example.com'));
  assert.ok(c.emails.includes('contact@example.com'));
  assert.ok(c.phones.includes('+880 1712-345678'), JSON.stringify(c.phones));
  assert.ok(c.phones.includes('555.123.4567'), JSON.stringify(c.phones));
  assert.ok(c.phones.some((p) => p.replace(/\D/g, '') === '442071234567'));
  for (const bad of ['2026-12-15', '49.99', '12345678', '192.168.1.1']) {
    assert.ok(!c.phones.some((p) => p.includes(bad)), 'phone list must not contain ' + bad);
  }
});

test('extractContent falls back to densest container without article/main', () => {
  const html = `<html><body>
    <nav><a href="/a">A</a><a href="/b">B</a><a href="/c">C</a></nav>
    <div class="sidebar"><a href="/x">Sidebar link one</a> <a href="/y">Sidebar link two</a></div>
    <div class="content">
      <p>${'The real story paragraph has substantial readable content inside it. '.repeat(4)}</p>
      <p>${'A second paragraph continues the story with even more detail here. '.repeat(4)}</p>
    </div>
    <footer>Footer boilerplate</footer></body></html>`;
  const c = I.extractContent(html, 'https://example.com/post');
  assert.ok(c.articleText.includes('real story paragraph'));
  assert.ok(!c.articleText.includes('Footer boilerplate'));
});

test('extractContent caps article text at 20000 chars', () => {
  const html = '<html><body><article><p>' + 'word '.repeat(10000) + '</p></article></body></html>';
  const c = I.extractContent(html, 'https://example.com/');
  assert.ok(c.articleText.length <= 20000, 'length ' + c.articleText.length);
});

test('extractTokens colours: hex variants and rgb/rgba normalised, counted', () => {
  const t = I.extractTokens([CSS_FIXTURE]);
  const byHex = Object.fromEntries(t.colors.map((c) => [c.hex, c.count]));
  assert.strictEqual(byHex['#ffffff'], 2);          // #fff + #FFFFFF
  assert.strictEqual(byHex['#ff0000'], 2);          // --brand + rgb(255,0,0)
  assert.strictEqual(byHex['#00000080'], 1);        // rgba(0,0,0,0.5)
});

test('extractTokens fonts, custom props, radii, shadows', () => {
  const t = I.extractTokens([CSS_FIXTURE]);
  const fonts = Object.fromEntries(t.fonts.map((f) => [f.family, f.count]));
  assert.strictEqual(fonts.Inter, 2);
  assert.strictEqual(fonts.Georgia, 1);
  assert.ok(!('sans-serif' in fonts), 'generic families excluded');
  assert.deepStrictEqual(t.customProps, [
    { name: '--brand', value: '#ff0000' },
    { name: '--gap', value: '16px' },
  ]);
  assert.deepStrictEqual(t.radii[0], { value: '8px', count: 2 });
  assert.strictEqual(t.shadows.length, 1);
  assert.ok(t.shadows[0].value.includes('0 2px 8px'));
});

test('parseNotionPayload follows root content order, includes nested blocks', () => {
  const blocks = I.parseNotionPayload(NOTION_PAYLOAD);
  assert.deepStrictEqual(blocks.map((b) => b.type),
    ['page', 'header', 'bulleted_list', 'toggle', 'text', 'divider']);
  assert.strictEqual(blocks[0].text, 'My Notion Page');
  assert.strictEqual(blocks[1].text, 'Intro Section');
  assert.strictEqual(blocks[4].text, 'Nested text');
  assert.deepStrictEqual(I.parseNotionPayload(null), []);
  assert.deepStrictEqual(I.parseNotionPayload({}), []);
});

test('notionBlocksToMarkdown maps types and resets numbering', () => {
  const md = I.notionBlocksToMarkdown([
    { type: 'page', text: 'Title' },
    { type: 'sub_header', text: 'Sub' },
    { type: 'numbered_list', text: 'One' },
    { type: 'numbered_list', text: 'Two' },
    { type: 'text', text: 'Break' },
    { type: 'numbered_list', text: 'Restart' },
    { type: 'to_do', text: 'Task' },
    { type: 'quote', text: 'Wise words' },
    { type: 'divider', text: '' },
    { type: 'code', text: 'x = 1' },
  ]);
  assert.ok(md.startsWith('# Title\n\n## Sub'));
  assert.ok(md.includes('1. One\n\n2. Two'));
  assert.ok(md.includes('1. Restart'));
  assert.ok(md.includes('- [ ] Task'));
  assert.ok(md.includes('> Wise words'));
  assert.ok(md.includes('---'));
  assert.ok(md.includes('```\nx = 1\n```'));
});

/* ---------------- audit ---------------- */

test('auditSite: flawed page fails the right checks and score math adds up', () => {
  const html = `<html><head><title>Hi</title>
    <link rel="stylesheet" href="/a.css"><link rel="stylesheet" href="/b.css">
    <link rel="stylesheet" href="/c.css">
    <script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script>
    <meta property="og:title" content="Only title">
    </head><body>
    <h1>One</h1><h1>Two</h1><h3>Skipped h2</h3>
    <img src="/1.png" alt="ok"><img src="/2.png"><img src="/3.png"><img src="/4.png">
    </body></html>`;
  const files = Array.from({ length: 60 }, (_, i) => ({
    path: 'assets/f' + i + '.bin', kind: 'other', encoding: 'base64', content: '', size: 70000,
  }));
  const audit = I.auditSite({
    startUrl: 'http://example.com/',
    pages: [{ url: 'http://example.com/', path: 'index.html', rawHtml: html, title: 'Hi' }],
    files, meta: {}, brokenCount: 5,
  });
  const byId = Object.fromEntries(audit.checks.map((c) => [c.id, c.status]));
  assert.strictEqual(byId.title, 'warn');            // present but too short
  assert.strictEqual(byId['meta-description'], 'fail');
  assert.strictEqual(byId['single-h1'], 'warn');     // two h1s
  assert.strictEqual(byId['heading-order'], 'warn'); // h1 -> h3
  assert.strictEqual(byId['image-alt'], 'fail');     // 25% coverage
  assert.strictEqual(byId.canonical, 'fail');
  assert.strictEqual(byId['open-graph'], 'warn');    // 1/3
  assert.strictEqual(byId.lang, 'fail');
  assert.strictEqual(byId.viewport, 'fail');
  assert.strictEqual(byId.favicon, 'fail');
  assert.strictEqual(byId.https, 'fail');
  assert.strictEqual(byId['page-weight'], 'fail');   // 4.2 MB
  assert.strictEqual(byId.requests, 'warn');         // 60 files
  assert.strictEqual(byId['broken-assets'], 'fail'); // 5 broken
  assert.strictEqual(byId['render-blocking'], 'fail'); // 6 blocking

  const expectedScore = audit.checks.reduce((s, c) =>
    s + (c.status === 'pass' ? c.weight : c.status === 'warn' ? c.weight / 2 : 0), 0);
  assert.strictEqual(audit.score, expectedScore);
  assert.strictEqual(audit.maxScore, audit.checks.reduce((s, c) => s + c.weight, 0));
  assert.strictEqual(audit.scorePct, Math.round(audit.score / audit.maxScore * 100));
  assert.strictEqual(audit.summary.pass + audit.summary.warn + audit.summary.fail, audit.checks.length);
  assert.strictEqual(audit.summary.pageWeight, 60 * 70000);
  assert.strictEqual(audit.summary.requests, 60);
  assert.strictEqual(audit.summary.brokenCount, 5);
  assert.strictEqual(audit.summary.largestAssets.length, 5);
  assert.strictEqual(audit.summary.largestAssets[0].size, 70000);
});

test('auditSite: well-built page passes everything', () => {
  const audit = I.auditSite({
    startUrl: 'https://example.com/',
    pages: [{ url: 'https://example.com/', path: 'index.html', rawHtml: GENERIC_HTML, title: 'Generic Site Title' }],
    files: [
      { path: 'index.html', kind: 'page', encoding: 'utf8', content: GENERIC_HTML },
      { path: 'css/main.css', kind: 'stylesheet', encoding: 'utf8', content: CSS_FIXTURE },
    ],
    meta: {}, brokenCount: 0,
  });
  const byId = Object.fromEntries(audit.checks.map((c) => [c.id, c.status]));
  assert.strictEqual(byId.title, 'pass');
  assert.strictEqual(byId['meta-description'], 'pass');
  assert.strictEqual(byId['single-h1'], 'pass');
  assert.strictEqual(byId['heading-order'], 'pass');
  assert.strictEqual(byId['image-alt'], 'warn'); // 1 of 2 images has alt = 50%
  assert.strictEqual(byId.canonical, 'pass');
  assert.strictEqual(byId['open-graph'], 'pass');
  assert.strictEqual(byId.lang, 'pass');
  assert.strictEqual(byId.viewport, 'pass');
  assert.strictEqual(byId.favicon, 'pass');
  assert.strictEqual(byId.https, 'pass');
  assert.strictEqual(byId['page-weight'], 'pass');
  assert.strictEqual(byId['render-blocking'], 'pass');
  assert.strictEqual(audit.summary.fail, 0);
  assert.ok(audit.scorePct >= 90, 'scorePct ' + audit.scorePct);
});

/* ---------------- gatherIntelligence integration ---------------- */

test('gatherIntelligence: WordPress site end to end', async () => {
  const ctx = makeCtx({
    startUrl: 'https://blog.example.com/',
    origin: 'https://blog.example.com',
    domain: 'blog.example.com',
    pages: [{ url: 'https://blog.example.com/', path: 'index.html', rawHtml: WP_HTML, title: 'Acme Blog — Home' }],
    files: [
      { path: 'index.html', kind: 'page', encoding: 'utf8', content: WP_HTML },
      { path: 'css/main.css', kind: 'stylesheet', encoding: 'utf8', content: CSS_FIXTURE },
    ],
    fetchJSON: fakeFetchJSON(wpRoutes()),
  });
  const r = await I.gatherIntelligence(ctx);
  const wp = r.platforms.wordpress;
  assert.ok(wp && wp.detected);
  assert.strictEqual(wp.error, null);
  assert.ok(wp.evidence.some((e) => e.includes('wp-content')));
  assert.ok(wp.evidence.some((e) => e.includes('WordPress 6.5.2')));
  assert.ok(wp.evidence.some((e) => e.includes('api.w.org')));
  assert.strictEqual(wp.site.name, 'Acme Blog');
  assert.strictEqual(wp.site.description, 'Widgets & gadgets');
  assert.deepStrictEqual(wp.namespaces, ['oembed/1.0', 'wp/v2']);
  assert.deepStrictEqual(wp.counts, { posts: 2, pages: 1, categories: 2, media: 3, mediaCapped: false });
  assert.strictEqual(wp.posts[0].title, 'First & Foremost');
  assert.strictEqual(wp.posts[0].excerpt, 'Hello world excerpt');
  assert.strictEqual(wp.pages[0].slug, 'about');
  assert.strictEqual(wp.categories[0].count, 5);
  assert.deepStrictEqual(wp.themes, ['acme-theme']);
  assert.deepStrictEqual(wp.plugins, ['akismet']);
  assert.strictEqual(r.platforms.shopify, null);
  assert.strictEqual(r.platforms.notion, null);
  // content + tokens + audit shape ride along
  assert.strictEqual(r.content.pages.length, 1);
  assert.ok(r.content.emails.includes('hello@acme.example.com'));
  assert.ok(r.tokens.colors.some((c) => c.hex === '#112233'));
  assert.ok(r.tokens.colors.some((c) => c.hex === '#ffffff'));
  assert.ok(r.audit && r.audit.checks.length === 15);
  // progress events: intelligence phase before audit phase
  const phases = ctx._events.filter((e) => e.type === 'phase').map((e) => e.phase);
  assert.deepStrictEqual(phases, ['intelligence', 'audit']);
  assert.ok(ctx._events.some((e) => e.type === 'intel' && e.platform === 'wordpress'));
  JSON.stringify(r); // must be JSON-serializable
});

test('gatherIntelligence: WordPress media count capped flag at 100', async () => {
  const ctx = makeCtx({
    startUrl: 'https://blog.example.com/',
    origin: 'https://blog.example.com',
    domain: 'blog.example.com',
    pages: [{ url: 'https://blog.example.com/', path: 'index.html', rawHtml: WP_HTML }],
    fetchJSON: fakeFetchJSON(wpRoutes(100)),
  });
  const r = await I.gatherIntelligence(ctx);
  assert.strictEqual(r.platforms.wordpress.counts.media, 100);
  assert.strictEqual(r.platforms.wordpress.counts.mediaCapped, true);
});

test('gatherIntelligence: WordPress REST unreachable records error, never throws', async () => {
  const ctx = makeCtx({
    startUrl: 'https://blog.example.com/',
    origin: 'https://blog.example.com',
    domain: 'blog.example.com',
    pages: [{ url: 'https://blog.example.com/', path: 'index.html', rawHtml: WP_HTML }],
    fetchJSON: async () => { throw new Error('connection refused'); },
  });
  const r = await I.gatherIntelligence(ctx);
  const wp = r.platforms.wordpress;
  assert.ok(wp && wp.detected);
  assert.ok(wp.error && wp.error.includes('not fully reachable'), wp.error);
  assert.ok(wp.error.includes('connection refused'));
  assert.deepStrictEqual(wp.posts, []);
  assert.deepStrictEqual(wp.themes, ['acme-theme']); // still from HTML paths
  assert.ok(ctx._warnings.some((w) => w.message.includes('WordPress')));
});

test('gatherIntelligence: Shopify products and collections with price range', async () => {
  const ctx = makeCtx({
    startUrl: 'https://acme.myshopify.com/',
    origin: 'https://acme.myshopify.com',
    domain: 'acme.myshopify.com',
    pages: [{ url: 'https://acme.myshopify.com/', path: 'index.html', rawHtml: SHOPIFY_HTML }],
    fetchJSON: fakeFetchJSON([
      ['/products.json', {
        products: [
          { title: 'Widget', handle: 'widget', variants: [{ price: '10.00' }, { price: '25.50' }], images: [{}, {}] },
          { title: 'Gadget', handle: 'gadget', variants: [], images: [] },
        ],
      }],
      ['/collections.json', {
        collections: [{ title: 'All Products', handle: 'all', products_count: 2 }],
      }],
    ]),
  });
  const r = await I.gatherIntelligence(ctx);
  const shop = r.platforms.shopify;
  assert.ok(shop && shop.detected);
  assert.strictEqual(shop.error, null);
  assert.strictEqual(shop.products.length, 2);
  assert.strictEqual(shop.products[0].priceMin, 10);
  assert.strictEqual(shop.products[0].priceMax, 25.5);
  assert.strictEqual(shop.products[0].variants, 2);
  assert.strictEqual(shop.products[0].images, 2);
  assert.strictEqual(shop.products[0].url, 'https://acme.myshopify.com/products/widget');
  assert.strictEqual(shop.products[1].priceMin, null);
  assert.deepStrictEqual(shop.collections,
    [{ title: 'All Products', handle: 'all', productsCount: 2 }]);
  assert.strictEqual(r.platforms.wordpress, null);
});

test('gatherIntelligence: Shopify JSON failure records error, never throws', async () => {
  const ctx = makeCtx({
    startUrl: 'https://acme.myshopify.com/',
    origin: 'https://acme.myshopify.com',
    domain: 'acme.myshopify.com',
    pages: [{ url: 'https://acme.myshopify.com/', path: 'index.html', rawHtml: SHOPIFY_HTML }],
    fetchJSON: fakeFetchJSON([
      ['/products.json', { status: 404, json: null }],
      ['/collections.json', { collections: [] }],
    ]),
  });
  const r = await I.gatherIntelligence(ctx);
  assert.ok(r.platforms.shopify.detected);
  assert.ok(r.platforms.shopify.error.includes('HTTP 404'), r.platforms.shopify.error);
  assert.deepStrictEqual(r.platforms.shopify.products, []);
  assert.ok(ctx._warnings.length >= 1);
});

test('gatherIntelligence: generic JSON-LD, RSS feed and Open Graph', async () => {
  const ctx = makeCtx({
    pages: [{ url: 'https://example.com/', path: 'index.html', rawHtml: GENERIC_HTML, title: 'Generic Site Title' }],
    files: [{ path: 'css/main.css', kind: 'stylesheet', encoding: 'utf8', content: CSS_FIXTURE }],
    fetchText: fakeFetchText([['/feed.xml', RSS_XML]]),
  });
  const r = await I.gatherIntelligence(ctx);
  assert.strictEqual(r.platforms.wordpress, null);
  assert.strictEqual(r.platforms.shopify, null);
  // 1 object + 2 from the array; the invalid block is skipped
  assert.strictEqual(r.generic.jsonLd.length, 3);
  assert.strictEqual(r.generic.jsonLd[0]['@type'], 'Organization');
  assert.ok(r.generic.feed);
  assert.strictEqual(r.generic.feed.type, 'rss');
  assert.strictEqual(r.generic.feed.title, 'Acme Feed');
  assert.strictEqual(r.generic.feed.items.length, 2);
  assert.strictEqual(r.generic.feed.items[0].title, 'First & Post');
  assert.strictEqual(r.generic.feed.items[0].link, 'https://example.com/first');
  assert.ok(r.generic.feed.items[0].date.includes('2026'));
  assert.deepStrictEqual(r.generic.og, {
    title: 'Generic OG Title',
    description: 'Generic OG description',
    image: 'https://example.com/og.png',
    type: 'website',
    url: 'https://example.com/',
  });
  assert.ok(r.content.emails.includes('team@example.com'));
  assert.ok(r.tokens.fonts.some((f) => f.family === 'Inter'));
  assert.ok(r.tokens.colors.some((c) => c.hex === '#aabbcc')); // inline <style>
});

test('gatherIntelligence: feed fetch failure yields null feed plus warning', async () => {
  const ctx = makeCtx({
    pages: [{ url: 'https://example.com/', path: 'index.html', rawHtml: GENERIC_HTML }],
    fetchText: async () => { throw new Error('blocked by SSRF guard'); },
  });
  const r = await I.gatherIntelligence(ctx);
  assert.strictEqual(r.generic.feed, null);
  assert.ok(ctx._warnings.some((w) => w.message.includes('Feed')));
});

test('gatherIntelligence: Notion page without embedded data gives honest error', async () => {
  const ctx = makeCtx({
    startUrl: 'https://acme.notion.site/My-Page-0123456789abcdef0123456789abcdef',
    origin: 'https://acme.notion.site',
    domain: 'acme.notion.site',
    pages: [{ url: 'https://acme.notion.site/My-Page-0123456789abcdef0123456789abcdef', path: 'index.html', rawHtml: '<html><body><div id="notion-app"></div></body></html>' }],
    fetchText: fakeFetchText([['notion.site', '<html><body><div id="notion-app"></div></body></html>']]),
  });
  const r = await I.gatherIntelligence(ctx);
  const notion = r.platforms.notion;
  assert.ok(notion && notion.detected);
  assert.strictEqual(notion.pageId, '0123456789abcdef0123456789abcdef');
  assert.deepStrictEqual(notion.blocks, []);
  assert.strictEqual(notion.markdown, '');
  assert.ok(notion.error && notion.error.includes('POST'), notion.error);
  assert.ok(ctx._warnings.some((w) => w.message.includes('Notion')));
});

test('gatherIntelligence: Notion __NEXT_DATA__ recordMap is extracted to markdown', async () => {
  const pageHtml = '<html><head><script id="__NEXT_DATA__" type="application/json">'
    + JSON.stringify({ props: { pageProps: { recordMap: NOTION_PAYLOAD.recordMap } } })
    + '</script></head><body></body></html>';
  const ctx = makeCtx({
    startUrl: 'https://www.notion.so/My-Page-01234567-89ab-cdef-0123-456789abcdef',
    origin: 'https://www.notion.so',
    domain: 'www.notion.so',
    pages: [{ url: 'https://www.notion.so/x', path: 'index.html', rawHtml: pageHtml }],
    fetchText: fakeFetchText([['notion.so', pageHtml]]),
  });
  const r = await I.gatherIntelligence(ctx);
  const notion = r.platforms.notion;
  assert.ok(notion && notion.detected);
  assert.strictEqual(notion.pageId, '0123456789abcdef0123456789abcdef');
  assert.strictEqual(notion.error, null);
  assert.strictEqual(notion.blocks.length, 6);
  assert.ok(notion.markdown.startsWith('# My Notion Page'));
  assert.ok(notion.markdown.includes('- Second item'));
});

test('gatherIntelligence: empty context returns complete shape, never throws', async () => {
  const r = await I.gatherIntelligence({});
  assert.deepStrictEqual(r.platforms, { wordpress: null, shopify: null, notion: null });
  assert.deepStrictEqual(r.generic.jsonLd, []);
  assert.strictEqual(r.generic.feed, null);
  assert.deepStrictEqual(r.content, { pages: [], emails: [], phones: [] });
  assert.deepStrictEqual(r.tokens.colors, []);
  assert.ok(r.audit && Array.isArray(r.audit.checks) && r.audit.checks.length === 15);
  JSON.stringify(r);
});

test('gatherIntelligence: throwing emit/addWarning callbacks cannot break it', async () => {
  const ctx = makeCtx({
    pages: [{ url: 'https://blog.example.com/', path: 'index.html', rawHtml: WP_HTML }],
    origin: 'https://blog.example.com',
    domain: 'blog.example.com',
    emit: () => { throw new Error('emit boom'); },
    addWarning: () => { throw new Error('warning boom'); },
  });
  const r = await I.gatherIntelligence(ctx);
  assert.ok(r.platforms.wordpress.detected);
  assert.ok(r.platforms.wordpress.error); // fetchJSON throws in makeCtx default
});

/* ---------------- runner ---------------- */

(async () => {
  for (const { name, fn } of queue) {
    try {
      await fn();
      passed++;
      console.log('ok - ' + name);
    } catch (e) {
      failures.push({ name, error: e });
      console.log('FAIL - ' + name);
      console.log('  ' + String(e && e.message ? e.message : e).split('\n').join('\n  '));
    }
  }
  console.log('\n' + passed + '/' + queue.length + ' tests passed'
    + (failures.length ? ', ' + failures.length + ' FAILED' : ''));
  process.exit(failures.length ? 1 : 0);
})();
