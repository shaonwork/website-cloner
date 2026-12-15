'use strict';
/*
 * SiteCloner V3 intelligence module — zero npm dependencies, Node >= 18.
 *
 * gatherIntelligence(ctx) inspects the already-cloned pages/files and,
 * when a known platform is detected, pulls public structured data from
 * that platform's own public endpoints (WordPress REST, Shopify JSON,
 * Notion embedded payload) using the caller-supplied SSRF-guarded
 * fetchText/fetchJSON. It never fabricates data: every fetch failure is
 * reported in an `error` field plus a warning, and the function itself
 * never throws.
 */

const ARTICLE_CAP = 20000;
const LIST_CAPS = {
  jsonLd: 20, feedItems: 50, links: 200, images: 200, headings: 200,
  emails: 200, phones: 200, contentPages: 100, namespaces: 50,
  wpPosts: 100, wpPages: 100, wpCategories: 100,
  shopifyProducts: 250, shopifyCollections: 100,
  notionBlocks: 500, customProps: 100,
};

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  middot: '·', bull: '•', deg: '°', plusmn: '±', times: '×', divide: '÷',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶',
  micro: 'µ', sup2: '²', sup3: '³', frac12: '½', iexcl: '¡', iquest: '¿',
  szlig: 'ß', agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä',
  aring: 'å', aelig: 'æ', ccedil: 'ç', egrave: 'è', eacute: 'é', ecirc: 'ê',
  euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï', ntilde: 'ñ',
  ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø',
  ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý', yuml: 'ÿ',
  check: '✓', cross: '✗', star: '★', heart: '♥', arrow: '→', rarr: '→',
  larr: '←', uarr: '↑', darr: '↓', minus: '−', infin: '∞', ne: '≠',
  le: '≤', ge: '≥', approx: '≈', alpha: 'α', beta: 'β', pi: 'π',
};

function decodeEntities(str) {
  if (str == null) return '';
  return String(str).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = (body[1] === 'x' || body[1] === 'X')
        ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch (e) { return whole; }
      }
      return whole;
    }
    const v = NAMED_ENTITIES[body] || NAMED_ENTITIES[body.toLowerCase()];
    return v != null ? v : whole;
  });
}

function collapseWs(str) {
  return String(str == null ? '' : str).replace(/[\s\u00a0]+/g, ' ').trim();
}

function capStr(str, max) {
  const s = String(str == null ? '' : str);
  return s.length > max ? s.slice(0, max) : s;
}

/* Strip all tags (script/style content dropped), decode entities. */
function stripHtml(html) {
  if (html == null) return '';
  let s = String(html);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\s*\/?>/gi, ' ');
  s = s.replace(/<\/(p|div|li|h[1-6]|tr|blockquote|section|article)\s*>/gi, ' ');
  s = s.replace(/<[^>]*>/g, ' ');
  return collapseWs(decodeEntities(s));
}

function resolveUrl(href, base) {
  if (!href) return null;
  const h = String(href).trim();
  if (!h || h[0] === '#') return null;
  if (/^(javascript|data|blob|about|vbscript):/i.test(h)) return null;
  try {
    const u = base ? new URL(h, base) : new URL(h);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch (e) { return null; }
}

function originOf(url) {
  try { return new URL(url).origin; } catch (e) { return null; }
}

function fileSize(file) {
  if (!file) return 0;
  if (typeof file.size === 'number' && Number.isFinite(file.size)) return file.size;
  const c = file.content;
  if (c == null) return 0;
  if (Buffer.isBuffer(c)) return c.length;
  const s = String(c);
  if (file.encoding === 'base64') {
    const pad = s.endsWith('==') ? 2 : (s.endsWith('=') ? 1 : 0);
    return Math.max(0, Math.floor(s.length * 3 / 4) - pad);
  }
  return Buffer.byteLength(s, 'utf8');
}

function dedupe(arr) {
  const seen = new Set(); const out = [];
  for (const v of arr) { if (!seen.has(v)) { seen.add(v); out.push(v); } }
  return out;
}

/* ------------------------------------------------------------------ */
/* Tiny tolerant HTML parser (tree of {tag, attrs, children, parent}) */
/* ------------------------------------------------------------------ */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img',
  'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT_TAGS = new Set(['script', 'style']);

function parseAttrs(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], parent: null };
  const stack = [root];
  const s = String(html == null ? '' : html);
  const lower = s.toLowerCase();
  let i = 0;
  const top = () => stack[stack.length - 1];
  const pushText = (t, raw) => {
    if (t) top().children.push(raw ? t : decodeEntities(t));
  };

  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1) { pushText(s.slice(i)); break; }
    if (lt > i) pushText(s.slice(i, lt));

    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      i = end === -1 ? s.length : end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      pushText(end === -1 ? s.slice(lt + 9) : s.slice(lt + 9, end), true);
      i = end === -1 ? s.length : end + 3;
      continue;
    }
    if (s.startsWith('<!', lt) || s.startsWith('<?', lt)) {
      const end = s.indexOf('>', lt + 2);
      i = end === -1 ? s.length : end + 1;
      continue;
    }
    const closeMatch = /^<\/\s*([a-zA-Z][a-zA-Z0-9-]*)\s*>/.exec(s.slice(lt, lt + 80));
    if (closeMatch) {
      const tag = closeMatch[1].toLowerCase();
      for (let d = stack.length - 1; d > 0; d--) {
        if (stack[d].tag === tag) { stack.length = d; break; }
      }
      i = lt + closeMatch[0].length;
      continue;
    }
    const openMatch = /^<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/
      .exec(s.slice(lt));
    if (!openMatch) { pushText('<'); i = lt + 1; continue; }

    const tag = openMatch[1].toLowerCase();
    const node = { tag, attrs: parseAttrs(openMatch[2] || ''), children: [], parent: top() };
    top().children.push(node);
    i = lt + openMatch[0].length;

    if (RAW_TEXT_TAGS.has(tag) && openMatch[3] !== '/') {
      const closeIdx = lower.indexOf('</' + tag, i);
      const raw = closeIdx === -1 ? s.slice(i) : s.slice(i, closeIdx);
      if (raw) node.children.push(raw);
      if (closeIdx === -1) { i = s.length; } else {
        const gt = s.indexOf('>', closeIdx);
        i = gt === -1 ? s.length : gt + 1;
      }
      continue;
    }
    if (VOID_TAGS.has(tag) || openMatch[3] === '/') continue;
    stack.push(node);
  }
  return root;
}

function walk(node, fn) {
  for (const child of node.children) {
    if (typeof child === 'string') continue;
    fn(child);
    walk(child, fn);
  }
}

function findAll(root, tag) {
  const out = [];
  walk(root, (n) => { if (n.tag === tag) out.push(n); });
  return out;
}

function findFirst(root, tag) {
  let found = null;
  walk(root, (n) => { if (!found && n.tag === tag) found = n; });
  return found;
}

const ALWAYS_SKIP = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe']);
const BOILERPLATE = new Set(['nav', 'header', 'footer', 'aside', 'form',
  'script', 'style', 'noscript', 'svg', 'template', 'iframe', 'button', 'select']);

function textOf(node, skipTags) {
  const skip = skipTags || ALWAYS_SKIP;
  const parts = [];
  (function rec(n) {
    for (const child of n.children) {
      if (typeof child === 'string') parts.push(child);
      else if (!skip.has(child.tag)) rec(child);
    }
  })(node);
  return collapseWs(parts.join(' '));
}

function linkTextLen(node) {
  let len = 0;
  walk(node, (n) => { if (n.tag === 'a') len += textOf(n).length; });
  return len;
}

const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'main', 'li', 'ul', 'ol',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'table', 'tr', 'figure',
  'figcaption', 'address', 'details', 'summary', 'dl', 'dt', 'dd', 'fieldset']);

/* Render a subtree to plain text with block-level line breaks. */
function renderText(node) {
  const lines = [];
  let buf = '';
  const flush = () => {
    const line = collapseWs(buf);
    buf = '';
    if (line) lines.push(line);
  };
  (function rec(n) {
    for (const child of n.children) {
      if (typeof child === 'string') { buf += child; continue; }
      if (BOILERPLATE.has(child.tag)) continue;
      if (child.tag === 'br') { flush(); continue; }
      if (child.tag === 'img') continue;
      const isBlock = BLOCK_TAGS.has(child.tag);
      if (isBlock) flush();
      if (child.tag === 'li') buf += '- ';
      rec(child);
      if (isBlock) flush();
      else buf += ' ';
    }
  })(node);
  flush();
  return lines.join('\n\n');
}

/* ------------------------------------------------------------------ */
/* Content extraction (readability-style heuristic)                    */
/* ------------------------------------------------------------------ */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const EMAIL_BAD_TLD = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg',
  'css', 'js', 'json', 'html', 'woff', 'woff2', 'ttf', 'ico', 'mp4', 'pdf']);

function extractEmails(text, mailtos) {
  const found = [];
  const consider = (raw) => {
    const email = String(raw || '').trim().toLowerCase().replace(/[.,;:]+$/, '');
    const tld = email.split('.').pop();
    if (email.includes('@') && !EMAIL_BAD_TLD.has(tld) && email.length <= 254) {
      found.push(email);
    }
  };
  for (const m of String(text || '').matchAll(EMAIL_RE)) consider(m[0]);
  for (const href of mailtos || []) {
    consider(decodeURIComponent(String(href).replace(/^mailto:/i, '').split('?')[0]));
  }
  return dedupe(found).slice(0, LIST_CAPS.emails);
}

function isDateLike(candidate) {
  const c = candidate.trim();
  if (/^\d{4}[-/. ]\d{1,2}[-/. ]\d{1,2}$/.test(c)) return true;       // 2026-12-15
  if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(c)) return true;        // 15/12/2026
  if (/^(19|20)\d{2}[-/. ]\d{1,2}([-/.\s]\d{1,2})?$/.test(c)) return true;
  return false;
}

function isIpLike(candidate) {
  // Dotted quads and version-like strings: 192.168.1.1, 10.20.30
  return /^\d{1,3}(\.\d{1,3}){2,}$/.test(candidate.trim());
}

/*
 * Phones: require a leading + or separator groups, 7-15 digits total.
 * Dates, prices, IPs and bare long numbers are rejected.
 */
function extractPhones(text, tels) {
  const found = [];
  const seenDigits = new Set();
  const consider = (raw) => {
    const display = collapseWs(String(raw || ''));
    const digits = display.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) return;
    if (isDateLike(display) || isIpLike(display)) return;
    if (/^(\d)\1+$/.test(digits)) return; // 0000000-style noise
    const key = digits.replace(/^00/, '');
    if (seenDigits.has(key)) return;
    seenDigits.add(key);
    found.push(display);
  };

  const src = String(text || '');
  const re = /\+\d{7,15}\b|(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,5}\)[\s.-]?|\d{1,5}[\s.-])\d{2,6}(?:[\s.-]\d{2,6}){0,2}/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const before = m.index > 0 ? src[m.index - 1] : '';
    const after = src[m.index + m[0].length] || '';
    if (/[\dA-Za-z$€£¥]/.test(before)) continue;   // part of a bigger token / price
    if (/[\dA-Za-z]/.test(after)) continue;
    // Part of a longer dotted sequence (IP address, version number).
    if (after === '.' && /\d/.test(src[m.index + m[0].length + 1] || '')) continue;
    if (before === '.' && /\d/.test(src[m.index - 2] || '')) continue;
    // A single dot with 2 trailing digits and no other separator is a price/decimal.
    if (/^\d+\.\d{2}$/.test(m[0].trim())) continue;
    consider(m[0]);
  }
  for (const href of tels || []) {
    const num = decodeURIComponent(String(href).replace(/^tel:/i, '').split(';')[0]);
    if (num.replace(/\D/g, '').length >= 7) consider(num);
  }
  return found.slice(0, LIST_CAPS.phones);
}

/* Pick the main-content container: <article>/<main> first, else the
 * ancestor scoring highest from paragraph density vs link density. */
function pickContentNode(root) {
  const body = findFirst(root, 'body') || root;
  const stats = (node) => {
    const textLen = textOf(node, BOILERPLATE).length;
    const linkLen = linkTextLen(node);
    const density = textLen ? Math.min(1, linkLen / textLen) : 1;
    return { textLen, score: textLen * (1 - density) };
  };

  const semantic = [...findAll(root, 'article'), ...findAll(root, 'main')]
    .map((node) => ({ node, ...stats(node), bonus: node.tag === 'article' ? 1.2 : 1.1 }))
    .filter((c) => c.textLen >= 100)
    .sort((a, b) => (b.score * b.bonus) - (a.score * a.bonus));
  if (semantic.length) return semantic[0].node;

  const scores = new Map();
  const addScore = (node, pts) => {
    if (node && node !== body && node.tag !== '#root' && node.tag !== 'html') {
      scores.set(node, (scores.get(node) || 0) + pts);
    }
  };
  walk(body, (n) => {
    if (!['p', 'li', 'blockquote', 'pre'].includes(n.tag)) return;
    if (BOILERPLATE.has(n.tag)) return;
    let anc = n.parent; let inBoilerplate = false;
    while (anc && anc !== body) { if (BOILERPLATE.has(anc.tag)) inBoilerplate = true; anc = anc.parent; }
    if (inBoilerplate) return;
    const len = textOf(n, BOILERPLATE).length;
    if (len < 40) return;
    const pts = Math.min(len, 400);
    let node = n.parent; let weight = 1;
    for (let depth = 0; depth < 3 && node; depth++) {
      addScore(node, pts * weight);
      node = node.parent; weight /= 2;
    }
  });

  let best = null;
  for (const [node, rawScore] of scores) {
    if (!['div', 'section', 'article', 'main'].includes(node.tag)) continue;
    const { textLen, score } = stats(node);
    if (textLen < 200) continue;
    const linkDensity = textLen ? 1 - score / textLen : 1;
    const final = rawScore * (1 - linkDensity);
    if (!best || final > best.final) best = { node, final };
  }
  return best ? best.node : body;
}

function extractContent(html, url) {
  const root = parseHtml(html || '');
  const pageOrigin = originOf(url || '');
  const titleNode = findFirst(root, 'title');
  const title = titleNode ? collapseWs(textOf(titleNode)) || null : null;

  const headings = [];
  walk(root, (n) => {
    const m = /^h([1-6])$/.exec(n.tag);
    if (!m) return;
    const text = collapseWs(textOf(n));
    if (text && headings.length < LIST_CAPS.headings) {
      headings.push({ level: Number(m[1]), text: capStr(text, 300) });
    }
  });

  const images = [];
  const seenImg = new Set();
  for (const img of findAll(root, 'img')) {
    let src = img.attrs.src || img.attrs['data-src'] || '';
    if (!src && img.attrs.srcset) src = img.attrs.srcset.split(',')[0].trim().split(/\s+/)[0];
    const abs = resolveUrl(src, url);
    if (!abs || seenImg.has(abs)) continue;
    seenImg.add(abs);
    if (images.length < LIST_CAPS.images) {
      images.push({ src: abs, alt: collapseWs(img.attrs.alt || '') });
    }
  }

  const internal = []; const external = [];
  const seenLink = new Set(); const mailtos = []; const tels = [];
  for (const a of findAll(root, 'a')) {
    const href = (a.attrs.href || '').trim();
    if (!href || href[0] === '#') continue;
    if (/^mailto:/i.test(href)) { mailtos.push(href); continue; }
    if (/^tel:/i.test(href)) { tels.push(href); continue; }
    const abs = resolveUrl(href, url);
    if (!abs || seenLink.has(abs)) continue;
    seenLink.add(abs);
    const entry = { href: abs, text: capStr(collapseWs(textOf(a)), 200) };
    if (pageOrigin && originOf(abs) === pageOrigin) {
      if (internal.length < LIST_CAPS.links) internal.push(entry);
    } else if (external.length < LIST_CAPS.links) external.push(entry);
  }

  const body = findFirst(root, 'body') || root;
  const visibleText = textOf(body, ALWAYS_SKIP);
  const articleText = capStr(renderText(pickContentNode(root)), ARTICLE_CAP);
  const wordCount = articleText ? articleText.split(/\s+/).filter(Boolean).length : 0;

  return {
    title,
    articleText,
    wordCount,
    headings,
    images,
    links: { internal, external },
    emails: extractEmails(visibleText, mailtos),
    phones: extractPhones(visibleText, tels),
  };
}

/* ------------------------------------------------------------------ */
/* Design tokens from CSS                                              */
/* ------------------------------------------------------------------ */

const GENERIC_FONTS = new Set(['serif', 'sans-serif', 'monospace', 'cursive',
  'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace',
  'ui-rounded', 'emoji', 'math', 'fangsong', 'inherit', 'initial', 'unset',
  'revert', '-apple-system', 'blinkmacsystemfont']);

function normalizeHex(digits) {
  const d = digits.toLowerCase();
  if (d.length === 3) return '#' + d.split('').map((c) => c + c).join('');
  if (d.length === 4) {
    const rgba = d.split('').map((c) => c + c).join('');
    return rgba.endsWith('ff') ? '#' + rgba.slice(0, 6) : '#' + rgba;
  }
  if (d.length === 6) return '#' + d;
  if (d.length === 8) return d.endsWith('ff') ? '#' + d.slice(0, 6) : '#' + d;
  return null;
}

function rgbToHex(r, g, b, a) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const hex = [r, g, b].map((v) => clamp(v).toString(16).padStart(2, '0')).join('');
  if (a != null && a < 1) {
    return '#' + hex + clamp(a * 255).toString(16).padStart(2, '0');
  }
  return '#' + hex;
}

function topCounts(map, limit, keyName) {
  return [...map.entries()]
    .sort((a, b) => (b[1] - a[1]) || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit)
    .map(([value, count]) => ({ [keyName]: value, count }));
}

function extractTokens(cssTexts) {
  const texts = (Array.isArray(cssTexts) ? cssTexts : [cssTexts])
    .filter((t) => typeof t === 'string' && t.length);
  const colors = new Map(); const fonts = new Map();
  const radii = new Map(); const shadows = new Map();
  const customProps = new Map(); // name -> value (last wins, first-seen order)
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);

  for (const rawCss of texts) {
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const noUrls = css.replace(/url\([^)]*\)/gi, 'url()');

    for (const m of noUrls.matchAll(/#([0-9a-fA-F]{3,8})\b/g)) {
      if (![3, 4, 6, 8].includes(m[1].length)) continue;
      const hex = normalizeHex(m[1]);
      if (hex) bump(colors, hex);
    }
    for (const m of noUrls.matchAll(/rgba?\(\s*([^)]+)\)/gi)) {
      const parts = m[1].split(/[\s,/]+/).filter(Boolean);
      if (parts.length < 3) continue;
      const channel = (v) => v.endsWith('%')
        ? parseFloat(v) * 255 / 100 : parseFloat(v);
      const [r, g, b] = parts.slice(0, 3).map(channel);
      if (![r, g, b].every(Number.isFinite)) continue;
      let a = null;
      if (parts[3] != null) {
        a = parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
        if (!Number.isFinite(a)) a = null;
        if (a === 0) continue; // fully transparent
      }
      bump(colors, rgbToHex(r, g, b, a));
    }

    const considerFontStack = (stack) => {
      for (const part of String(stack).split(',')) {
        const family = part.trim().replace(/^['"]|['"]$/g, '').trim();
        if (!family || family.startsWith('var(')) return;
        if (GENERIC_FONTS.has(family.toLowerCase())) continue;
        bump(fonts, family);
        return; // first non-generic family per declaration
      }
    };
    for (const m of css.matchAll(/font-family\s*:\s*([^;}]+)/gi)) considerFontStack(m[1]);
    // font shorthand: font: italic bold 16px/1.5 "Family Name", sans-serif
    for (const m of css.matchAll(/(?:^|[;{])\s*font\s*:\s*([^;}]+)/gi)) {
      const sizeMatch = /\d+(?:\.\d+)?(?:px|em|rem|pt|%|vw|vh)(?:\/\S+)?\s+(.+)$/.exec(m[1].trim());
      if (sizeMatch) considerFontStack(sizeMatch[1]);
    }

    for (const m of css.matchAll(/(--[a-zA-Z0-9-_]+)\s*:\s*([^;}]+)/g)) {
      customProps.set(m[1], capStr(collapseWs(m[2]), 200));
    }
    for (const m of css.matchAll(/border-radius\s*:\s*([^;}]+)/gi)) {
      const value = collapseWs(m[1].replace(/!important/gi, ''));
      if (value && !/^0(px|em|rem|%)?(\s+0(px|em|rem|%)?)*$/.test(value)) bump(radii, value);
    }
    for (const m of css.matchAll(/box-shadow\s*:\s*([^;}]+)/gi)) {
      const value = collapseWs(m[1].replace(/!important/gi, ''));
      if (value && value.toLowerCase() !== 'none') bump(shadows, capStr(value, 120));
    }
  }

  return {
    colors: topCounts(colors, 24, 'hex'),
    fonts: topCounts(fonts, 12, 'family'),
    customProps: [...customProps.entries()].slice(0, LIST_CAPS.customProps)
      .map(([name, value]) => ({ name, value })),
    radii: topCounts(radii, 8, 'value'),
    shadows: topCounts(shadows, 8, 'value'),
  };
}

/* ------------------------------------------------------------------ */
/* Audit                                                               */
/* ------------------------------------------------------------------ */

function pageHtml(page) {
  return (page && (page.rawHtml || page.html || page.content)) || '';
}

/* Head-level facts from one page's HTML. */
function headFacts(html) {
  const root = parseHtml(html || '');
  const facts = {
    title: null, description: null, canonical: null, lang: null,
    viewport: false, favicon: false, h1Count: 0, headings: [],
    og: { title: null, description: null, image: null, type: null, url: null },
    renderBlocking: 0,
  };
  const htmlNode = findFirst(root, 'html');
  if (htmlNode && htmlNode.attrs.lang) facts.lang = collapseWs(htmlNode.attrs.lang) || null;
  const titleNode = findFirst(root, 'title');
  if (titleNode) facts.title = collapseWs(textOf(titleNode)) || null;

  walk(root, (n) => {
    if (n.tag === 'meta') {
      const name = (n.attrs.name || '').toLowerCase();
      const prop = (n.attrs.property || '').toLowerCase();
      const content = collapseWs(n.attrs.content || '') || null;
      if (name === 'description' && !facts.description) facts.description = content;
      if (name === 'viewport') facts.viewport = true;
      if (prop === 'og:title' && !facts.og.title) facts.og.title = content;
      if (prop === 'og:description' && !facts.og.description) facts.og.description = content;
      if (prop === 'og:image' && !facts.og.image) facts.og.image = content;
      if (prop === 'og:type' && !facts.og.type) facts.og.type = content;
      if (prop === 'og:url' && !facts.og.url) facts.og.url = content;
    }
    if (n.tag === 'link') {
      const rels = (n.attrs.rel || '').toLowerCase().split(/\s+/);
      if (rels.includes('canonical') && n.attrs.href && !facts.canonical) {
        facts.canonical = n.attrs.href;
      }
      if (rels.includes('icon') || rels.includes('apple-touch-icon')
        || rels.includes('mask-icon')) facts.favicon = true;
    }
    const hm = /^h([1-6])$/.exec(n.tag);
    if (hm) {
      facts.headings.push(Number(hm[1]));
      if (hm[1] === '1') facts.h1Count++;
    }
  });

  const head = findFirst(root, 'head');
  if (head) {
    walk(head, (n) => {
      if (n.tag === 'link'
        && (n.attrs.rel || '').toLowerCase().split(/\s+/).includes('stylesheet')) {
        facts.renderBlocking++;
      }
      if (n.tag === 'script' && !('async' in n.attrs) && !('defer' in n.attrs)) {
        const type = (n.attrs.type || '').toLowerCase();
        // module scripts are deferred by default; data blocks don't execute.
        if (type && type !== 'text/javascript' && type !== 'application/javascript') return;
        facts.renderBlocking++;
      }
    });
  }
  return facts;
}

function auditSite(ctxLike) {
  const ctx = ctxLike || {};
  const pages = Array.isArray(ctx.pages) ? ctx.pages : [];
  const files = Array.isArray(ctx.files) ? ctx.files : [];
  const meta = ctx.meta || {};
  const first = pages[0] || {};
  const facts = headFacts(pageHtml(first));

  const title = collapseWs(meta.title || first.title || facts.title || '') || null;
  const description = collapseWs(meta.description || facts.description || '') || null;
  const canonical = meta.canonical || facts.canonical || null;
  const lang = meta.lang || facts.lang || null;
  const og = {
    title: meta.ogTitle || facts.og.title,
    description: meta.ogDescription || facts.og.description,
    image: meta.ogImage || facts.og.image,
  };
  const favicon = Boolean(meta.favicon || facts.favicon);
  const brokenCount = Number.isFinite(ctx.brokenCount) ? ctx.brokenCount : 0;

  let imgTotal = 0; let imgAlt = 0;
  for (const page of pages) {
    const root = parseHtml(pageHtml(page));
    for (const img of findAll(root, 'img')) {
      if (!img.attrs.src && !img.attrs['data-src'] && !img.attrs.srcset) continue;
      imgTotal++;
      if (collapseWs(img.attrs.alt || '')) imgAlt++;
    }
  }
  const altPct = imgTotal ? Math.round(imgAlt / imgTotal * 100) : 100;

  const pageWeight = files.reduce((sum, f) => sum + fileSize(f), 0);
  const requests = files.length;
  const largestAssets = files
    .map((f) => ({ path: f.path || '', size: fileSize(f) }))
    .sort((a, b) => b.size - a.size)
    .slice(0, 5);

  const skipped = [];
  for (let i = 1; i < facts.headings.length; i++) {
    if (facts.headings[i] > facts.headings[i - 1] + 1) {
      skipped.push('h' + facts.headings[i - 1] + ' → h' + facts.headings[i]);
    }
  }
  const ogCount = [og.title, og.description, og.image].filter(Boolean).length;
  const isHttps = /^https:/i.test(String(ctx.startUrl || ''));

  const checks = [];
  const add = (id, label, status, evidence, weight) =>
    checks.push({ id, label, status, evidence, weight });

  add('title', 'Page title present (10–60 chars)',
    !title ? 'fail' : (title.length >= 10 && title.length <= 60 ? 'pass' : 'warn'),
    title ? '"' + capStr(title, 80) + '" (' + title.length + ' chars)' : 'No <title> found', 10);
  add('meta-description', 'Meta description present (50–160 chars)',
    !description ? 'fail' : (description.length >= 50 && description.length <= 160 ? 'pass' : 'warn'),
    description ? description.length + ' chars' : 'No meta description found', 10);
  add('single-h1', 'Exactly one <h1> on the first page',
    facts.h1Count === 1 ? 'pass' : (facts.h1Count > 1 ? 'warn' : 'fail'),
    facts.h1Count + ' <h1> element(s) found', 8);
  add('heading-order', 'Heading levels do not skip',
    !facts.headings.length ? 'warn' : (skipped.length ? 'warn' : 'pass'),
    !facts.headings.length ? 'No headings found'
      : (skipped.length ? 'Skipped: ' + skipped.join(', ')
        : facts.headings.length + ' headings in order'), 5);
  add('image-alt', 'Images have alt text (≥90%)',
    altPct >= 90 ? 'pass' : (altPct >= 50 ? 'warn' : 'fail'),
    imgTotal ? imgAlt + '/' + imgTotal + ' images have alt text (' + altPct + '%)'
      : 'No images found', 10);
  add('canonical', 'Canonical URL present',
    canonical ? 'pass' : 'fail',
    canonical ? capStr(canonical, 120) : 'No canonical link found', 5);
  add('open-graph', 'Open Graph title, description and image',
    ogCount === 3 ? 'pass' : (ogCount > 0 ? 'warn' : 'fail'),
    ogCount + '/3 OG tags present', 8);
  add('lang', 'HTML lang attribute present',
    lang ? 'pass' : 'fail', lang ? 'lang="' + lang + '"' : 'No lang attribute', 4);
  add('viewport', 'Viewport meta present',
    facts.viewport ? 'pass' : 'fail',
    facts.viewport ? 'Viewport meta found' : 'No viewport meta found', 6);
  add('favicon', 'Favicon present',
    favicon ? 'pass' : 'fail',
    favicon ? 'Favicon link found' : 'No favicon link found', 4);
  add('https', 'Site served over HTTPS',
    isHttps ? 'pass' : 'fail',
    ctx.startUrl ? capStr(String(ctx.startUrl), 120) : 'Start URL unknown', 8);
  add('page-weight', 'Total cloned size under 1 MB',
    pageWeight < 1024 * 1024 ? 'pass' : (pageWeight < 3 * 1024 * 1024 ? 'warn' : 'fail'),
    pageWeight + ' bytes across ' + files.length + ' file(s)', 8);
  add('requests', 'File/request count ≤ 50',
    requests <= 50 ? 'pass' : (requests <= 100 ? 'warn' : 'fail'),
    requests + ' file(s)', 5);
  add('broken-assets', 'No broken pages or assets',
    brokenCount === 0 ? 'pass' : (brokenCount <= 3 ? 'warn' : 'fail'),
    brokenCount + ' broken item(s) reported', 6);
  add('render-blocking', 'Render-blocking resources in <head> ≤ 2',
    facts.renderBlocking <= 2 ? 'pass' : (facts.renderBlocking <= 5 ? 'warn' : 'fail'),
    facts.renderBlocking + ' blocking stylesheet/script tag(s) in <head>', 6);

  const maxScore = checks.reduce((s, c) => s + c.weight, 0);
  const score = checks.reduce((s, c) =>
    s + (c.status === 'pass' ? c.weight : c.status === 'warn' ? c.weight / 2 : 0), 0);
  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
    pageWeight,
    requests,
    largestAssets,
    brokenCount,
  };
  return {
    score,
    maxScore,
    scorePct: maxScore ? Math.round(score / maxScore * 100) : 0,
    checks,
    summary,
  };
}

/* ------------------------------------------------------------------ */
/* Notion payload parsing                                              */
/* ------------------------------------------------------------------ */

function notionBlockText(value) {
  const props = (value && value.properties) || {};
  const segments = props.title || props.caption || [];
  if (!Array.isArray(segments)) return '';
  return segments.map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : String(seg || '')))
    .join('').trim();
}

/*
 * Parse a Notion api/v3 loadPageChunk-style payload:
 * { recordMap: { block: { id: { value: { type, properties, content } } } } }
 * Returns blocks in document order following the root block's content.
 */
function parseNotionPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const blockMap = (payload.recordMap && payload.recordMap.block)
    || payload.block || null;
  if (!blockMap || typeof blockMap !== 'object') return [];

  const values = new Map();
  for (const [id, entry] of Object.entries(blockMap)) {
    let value = entry && entry.value;
    if (value && value.value && typeof value.value === 'object') value = value.value;
    if (value && typeof value === 'object') values.set(id, value);
  }
  if (!values.size) return [];

  const referenced = new Set();
  for (const value of values.values()) {
    for (const childId of value.content || []) referenced.add(childId);
  }
  let rootId = null;
  for (const [id, value] of values) {
    if (value.type === 'page' && !referenced.has(id)) { rootId = id; break; }
  }
  if (!rootId) {
    for (const id of values.keys()) if (!referenced.has(id)) { rootId = id; break; }
  }
  if (!rootId) rootId = values.keys().next().value;

  const blocks = [];
  const visited = new Set();
  (function visit(id) {
    if (visited.has(id) || blocks.length >= LIST_CAPS.notionBlocks) return;
    visited.add(id);
    const value = values.get(id);
    if (!value) return;
    const type = value.type || 'text';
    const text = notionBlockText(value);
    if (text || type === 'divider') blocks.push({ type, text: capStr(text, 5000) });
    for (const childId of value.content || []) visit(childId);
  })(rootId);
  return blocks;
}

function notionBlocksToMarkdown(blocks) {
  const lines = [];
  let numbered = 0;
  for (const block of blocks || []) {
    const text = String((block && block.text) || '').trim();
    const type = (block && block.type) || 'text';
    if (type !== 'numbered_list') numbered = 0;
    switch (type) {
      case 'page': case 'header': lines.push('# ' + text); break;
      case 'sub_header': lines.push('## ' + text); break;
      case 'sub_sub_header': lines.push('### ' + text); break;
      case 'bulleted_list': case 'toggle': lines.push('- ' + text); break;
      case 'numbered_list': numbered++; lines.push(numbered + '. ' + text); break;
      case 'to_do': lines.push('- [ ] ' + text); break;
      case 'quote': case 'callout': lines.push('> ' + text); break;
      case 'code': lines.push('```\n' + text + '\n```'); break;
      case 'divider': lines.push('---'); break;
      case 'image':
        lines.push(/^https?:\/\//.test(text) ? '![](' + text + ')' : text); break;
      default: if (text) lines.push(text); break;
    }
  }
  return lines.filter((l) => l.trim()).join('\n\n');
}

/* ------------------------------------------------------------------ */
/* Platform gatherers                                                  */
/* ------------------------------------------------------------------ */

function errMsg(e) {
  return e && e.message ? String(e.message) : String(e || 'unknown error');
}

async function fetchJsonSafe(ctx, url) {
  if (typeof ctx.fetchJSON !== 'function') {
    return { ok: false, error: 'fetchJSON not available' };
  }
  try {
    const res = await ctx.fetchJSON(url, 2 * 1024 * 1024);
    if (!res || typeof res.status !== 'number') return { ok: false, error: 'empty response' };
    if (res.status >= 400) return { ok: false, error: 'HTTP ' + res.status, status: res.status };
    return { ok: true, json: res.json, status: res.status };
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
}

async function fetchTextSafe(ctx, url, maxBytes) {
  if (typeof ctx.fetchText !== 'function') {
    return { ok: false, error: 'fetchText not available' };
  }
  try {
    const res = await ctx.fetchText(url, maxBytes || 2 * 1024 * 1024);
    if (!res || typeof res.status !== 'number') return { ok: false, error: 'empty response' };
    if (res.status >= 400) return { ok: false, error: 'HTTP ' + res.status, status: res.status };
    return { ok: true, text: String(res.text || ''), status: res.status, finalUrl: res.finalUrl };
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
}

function renderedField(obj, field) {
  const v = obj && obj[field];
  if (v && typeof v === 'object') return stripHtml(v.rendered || '');
  return stripHtml(v || '');
}

async function gatherWordPress(ctx, htmlAll, emit, addWarning) {
  const evidence = [];
  if (/\/wp-content\//i.test(htmlAll)) evidence.push('wp-content/ paths in page HTML');
  const gen = /<meta[^>]+name=["']generator["'][^>]+content=["']([^"']*WordPress[^"']*)["']/i
    .exec(htmlAll) || /<meta[^>]+content=["']([^"']*WordPress[^"']*)["'][^>]+name=["']generator["']/i
    .exec(htmlAll);
  if (gen) evidence.push('generator meta: ' + collapseWs(gen[1]));
  if (/rel=["']https:\/\/api\.w\.org\/["']/i.test(htmlAll)) {
    evidence.push('REST API link rel="https://api.w.org/"');
  }
  if (!evidence.length) return null;

  emit({ type: 'intel', platform: 'wordpress', message: 'WordPress detected (' + evidence.join('; ') + ')' });

  // Themes/plugins are visible in asset paths even if the REST API is down.
  const scanText = [htmlAll, ...(ctx.files || [])
    .filter((f) => f.encoding !== 'base64' && typeof f.content === 'string')
    .map((f) => f.content.slice(0, 512 * 1024))].join('\n');
  const slugs = (kind) => {
    const set = new Set();
    const re = new RegExp('wp-content/' + kind + '/([a-z0-9][a-z0-9-_]*)', 'gi');
    let m; while ((m = re.exec(scanText)) !== null) set.add(m[1].toLowerCase());
    return [...set].sort().slice(0, 50);
  };

  const result = {
    detected: true,
    evidence,
    site: { name: null, description: null, url: null },
    namespaces: [],
    counts: { posts: 0, pages: 0, categories: 0, media: 0, mediaCapped: false },
    posts: [], pages: [], categories: [],
    themes: slugs('themes'), plugins: slugs('plugins'),
    error: null,
  };

  const origin = ctx.origin;
  const endpoints = {
    index: origin + '/wp-json/',
    posts: origin + '/wp-json/wp/v2/posts?per_page=100&_fields=title,slug,date,excerpt,link',
    pages: origin + '/wp-json/wp/v2/pages?per_page=100&_fields=title,slug,link',
    categories: origin + '/wp-json/wp/v2/categories?per_page=100&_fields=name,slug,count',
    media: origin + '/wp-json/wp/v2/media?per_page=100&_fields=id',
  };
  const [index, posts, pages, categories, media] = await Promise.all([
    fetchJsonSafe(ctx, endpoints.index),
    fetchJsonSafe(ctx, endpoints.posts),
    fetchJsonSafe(ctx, endpoints.pages),
    fetchJsonSafe(ctx, endpoints.categories),
    fetchJsonSafe(ctx, endpoints.media),
  ]);

  const failures = [];
  if (index.ok && index.json && typeof index.json === 'object') {
    result.site = {
      name: stripHtml(index.json.name || '') || null,
      description: stripHtml(index.json.description || '') || null,
      url: index.json.url || index.json.home || null,
    };
    result.namespaces = Array.isArray(index.json.namespaces)
      ? index.json.namespaces.filter((n) => typeof n === 'string').slice(0, LIST_CAPS.namespaces)
      : [];
  } else failures.push('index (' + (index.error || 'unexpected response') + ')');

  if (posts.ok && Array.isArray(posts.json)) {
    result.posts = posts.json.slice(0, LIST_CAPS.wpPosts).map((p) => ({
      title: renderedField(p, 'title'),
      slug: p.slug || null,
      date: p.date || null,
      excerpt: capStr(renderedField(p, 'excerpt'), 300),
      link: p.link || null,
    }));
    result.counts.posts = result.posts.length;
  } else failures.push('posts (' + (posts.error || 'unexpected response') + ')');

  if (pages.ok && Array.isArray(pages.json)) {
    result.pages = pages.json.slice(0, LIST_CAPS.wpPages).map((p) => ({
      title: renderedField(p, 'title'),
      slug: p.slug || null,
      link: p.link || null,
    }));
    result.counts.pages = result.pages.length;
  } else failures.push('pages (' + (pages.error || 'unexpected response') + ')');

  if (categories.ok && Array.isArray(categories.json)) {
    result.categories = categories.json.slice(0, LIST_CAPS.wpCategories).map((c) => ({
      name: stripHtml(c.name || ''),
      slug: c.slug || null,
      count: typeof c.count === 'number' ? c.count : null,
    }));
    result.counts.categories = result.categories.length;
  } else failures.push('categories (' + (categories.error || 'unexpected response') + ')');

  if (media.ok && Array.isArray(media.json)) {
    result.counts.media = media.json.length;
    result.counts.mediaCapped = media.json.length >= 100;
  } else failures.push('media (' + (media.error || 'unexpected response') + ')');

  if (failures.length) {
    result.error = 'WordPress REST API not fully reachable: ' + failures.join(', ');
    addWarning('intelligence', endpoints.index, result.error);
    emit({ type: 'intel', platform: 'wordpress', message: result.error });
  } else {
    emit({
      type: 'intel', platform: 'wordpress',
      message: 'WordPress REST data fetched: ' + result.counts.posts + ' posts, '
        + result.counts.pages + ' pages, ' + result.counts.categories + ' categories',
    });
  }
  return result;
}

async function gatherShopify(ctx, htmlAll, emit, addWarning) {
  const evidence = [];
  if (/cdn\.shopify\.com/i.test(htmlAll)) evidence.push('cdn.shopify.com assets in page HTML');
  if (/myshopify\.com/i.test(htmlAll)) evidence.push('myshopify.com reference in page HTML');
  if (/Shopify\./.test(htmlAll)) evidence.push('Shopify. JavaScript object in page HTML');
  if (!evidence.length) return null;

  emit({ type: 'intel', platform: 'shopify', message: 'Shopify detected (' + evidence.join('; ') + ')' });
  const result = { detected: true, evidence, products: [], collections: [], error: null };
  const origin = ctx.origin;

  const [products, collections] = await Promise.all([
    fetchJsonSafe(ctx, origin + '/products.json?limit=250'),
    fetchJsonSafe(ctx, origin + '/collections.json'),
  ]);

  const failures = [];
  if (products.ok && products.json && Array.isArray(products.json.products)) {
    result.products = products.json.products.slice(0, LIST_CAPS.shopifyProducts).map((p) => {
      const variants = Array.isArray(p.variants) ? p.variants : [];
      const prices = variants.map((v) => parseFloat(v && v.price)).filter(Number.isFinite);
      return {
        title: stripHtml(p.title || ''),
        handle: p.handle || null,
        priceMin: prices.length ? Math.min(...prices) : null,
        priceMax: prices.length ? Math.max(...prices) : null,
        variants: variants.length,
        images: Array.isArray(p.images) ? p.images.length : 0,
        url: p.handle ? origin + '/products/' + p.handle : null,
      };
    });
  } else failures.push('products.json (' + (products.error || 'unexpected response') + ')');

  if (collections.ok && collections.json && Array.isArray(collections.json.collections)) {
    result.collections = collections.json.collections
      .slice(0, LIST_CAPS.shopifyCollections).map((c) => ({
        title: stripHtml(c.title || ''),
        handle: c.handle || null,
        productsCount: typeof c.products_count === 'number' ? c.products_count : null,
      }));
  } else failures.push('collections.json (' + (collections.error || 'unexpected response') + ')');

  if (failures.length) {
    result.error = 'Shopify storefront JSON not fully reachable: ' + failures.join(', ');
    addWarning('intelligence', origin + '/products.json', result.error);
    emit({ type: 'intel', platform: 'shopify', message: result.error });
  } else {
    emit({
      type: 'intel', platform: 'shopify',
      message: 'Shopify data fetched: ' + result.products.length + ' products, '
        + result.collections.length + ' collections',
    });
  }
  return result;
}

function findRecordMap(obj, depth) {
  if (!obj || typeof obj !== 'object' || depth > 8) return null;
  if (obj.recordMap && obj.recordMap.block) return obj;
  for (const value of Object.values(obj)) {
    const found = findRecordMap(value, depth + 1);
    if (found) return found;
  }
  return null;
}

async function gatherNotion(ctx, emit, addWarning) {
  const domain = String(ctx.domain || '').toLowerCase();
  if (!(domain === 'notion.so' || domain.endsWith('.notion.so')
    || domain === 'notion.site' || domain.endsWith('.notion.site'))) return null;

  const idMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})/i
    .exec(String(ctx.startUrl || ''));
  const pageId = idMatch ? idMatch[1].replace(/-/g, '').toLowerCase() : null;
  emit({ type: 'intel', platform: 'notion', message: 'Notion page detected' + (pageId ? ' (page ' + pageId + ')' : '') });

  const result = { detected: true, pageId, blocks: [], markdown: '', error: null };
  const fail = (message) => {
    result.error = message;
    addWarning('intelligence', ctx.startUrl, message);
    emit({ type: 'intel', platform: 'notion', message });
    return result;
  };

  // GET-only contract: the live page HTML is the only route available;
  // Notion's own content API needs a POST, which this module cannot make.
  const page = await fetchTextSafe(ctx, ctx.startUrl, 3 * 1024 * 1024);
  if (!page.ok) return fail('Could not fetch the Notion page HTML: ' + page.error);

  const nextData = /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(page.text);
  if (nextData) {
    try {
      const payload = findRecordMap(JSON.parse(nextData[1]), 0);
      if (payload) result.blocks = parseNotionPayload(payload);
    } catch (e) { /* fall through to the honest error below */ }
  }

  if (!result.blocks.length && /data-block-id|notion-page-content/i.test(page.text)) {
    // Server-rendered block markup: take the readable text as plain blocks.
    const { articleText } = extractContent(page.text, ctx.startUrl);
    result.blocks = articleText.split(/\n\n+/).filter(Boolean)
      .slice(0, LIST_CAPS.notionBlocks)
      .map((text) => ({ type: 'text', text: capStr(text, 5000) }));
  }

  if (!result.blocks.length) {
    return fail('Notion page detected, but no block data was present in the fetched HTML. '
      + 'Notion loads page content through its API (a POST request), which this module cannot make.');
  }
  result.markdown = notionBlocksToMarkdown(result.blocks);
  emit({ type: 'intel', platform: 'notion', message: 'Notion blocks extracted: ' + result.blocks.length });
  return result;
}

/* ------------------------------------------------------------------ */
/* Generic structured data: JSON-LD, feed, Open Graph                  */
/* ------------------------------------------------------------------ */

function gatherJsonLd(pages) {
  const out = [];
  for (const page of pages) {
    const root = parseHtml(pageHtml(page));
    for (const script of findAll(root, 'script')) {
      if ((script.attrs.type || '').toLowerCase() !== 'application/ld+json') continue;
      const raw = script.children.filter((c) => typeof c === 'string').join('').trim();
      if (!raw) continue;
      let parsed;
      try { parsed = JSON.parse(raw); } catch (e) { continue; }
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (JSON.stringify(item).length > 30000) continue; // keep payload bounded
        out.push(item);
        if (out.length >= LIST_CAPS.jsonLd) return out;
      }
    }
  }
  return out;
}

function xmlField(xml, tag) {
  const re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>', 'i');
  const m = re.exec(xml);
  if (!m) return null;
  const inner = m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return collapseWs(decodeEntities(inner.replace(/<[^>]*>/g, ' '))) || null;
}

function parseFeed(xml, url, declaredType) {
  const isAtom = declaredType === 'atom' || /<feed[\s>]/i.test(xml);
  const items = [];
  if (isAtom) {
    for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
      const entry = m[1];
      const linkTag = /<link\b[^>]*>/i.exec(entry);
      const href = linkTag ? parseAttrs(linkTag[0].replace(/^<link/i, '')).href : null;
      items.push({
        title: xmlField(entry, 'title'),
        link: resolveUrl(href, url) || href || null,
        date: xmlField(entry, 'updated') || xmlField(entry, 'published'),
      });
      if (items.length >= LIST_CAPS.feedItems) break;
    }
    const head = xml.split(/<entry\b/i)[0];
    return { url, type: 'atom', title: xmlField(head, 'title'), items };
  }
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const item = m[1];
    items.push({
      title: xmlField(item, 'title'),
      link: xmlField(item, 'link'),
      date: xmlField(item, 'pubDate') || xmlField(item, 'dc:date'),
    });
    if (items.length >= LIST_CAPS.feedItems) break;
  }
  const head = xml.split(/<item\b/i)[0];
  return { url, type: 'rss', title: xmlField(head, 'title'), items };
}

async function gatherFeed(ctx, firstPage, emit, addWarning) {
  if (!firstPage) return null;
  const root = parseHtml(pageHtml(firstPage));
  let feedUrl = null; let feedType = null;
  for (const link of findAll(root, 'link')) {
    const rels = (link.attrs.rel || '').toLowerCase().split(/\s+/);
    const type = (link.attrs.type || '').toLowerCase();
    if (!rels.includes('alternate') || !link.attrs.href) continue;
    if (type === 'application/rss+xml') { feedType = 'rss'; }
    else if (type === 'application/atom+xml') { feedType = 'atom'; }
    else continue;
    feedUrl = resolveUrl(link.attrs.href, firstPage.url || ctx.startUrl);
    if (feedUrl) break;
  }
  if (!feedUrl) return null;

  const res = await fetchTextSafe(ctx, feedUrl, 1024 * 1024);
  if (!res.ok) {
    addWarning('intelligence', feedUrl, 'Feed could not be fetched: ' + res.error);
    emit({ type: 'intel', platform: 'feed', message: 'Feed fetch failed: ' + res.error });
    return null;
  }
  const feed = parseFeed(res.text, feedUrl, feedType);
  emit({ type: 'intel', platform: 'feed', message: 'Feed parsed: ' + feed.items.length + ' item(s)' });
  return feed;
}

function gatherOg(ctx, firstPage) {
  const facts = headFacts(firstPage ? pageHtml(firstPage) : '');
  const meta = ctx.meta || {};
  const base = (firstPage && firstPage.url) || ctx.startUrl;
  const image = meta.ogImage || facts.og.image;
  return {
    title: meta.ogTitle || facts.og.title || null,
    description: meta.ogDescription || facts.og.description || null,
    image: image ? (resolveUrl(image, base) || image) : null,
    type: facts.og.type || null,
    url: facts.og.url || null,
  };
}

/* ------------------------------------------------------------------ */
/* Main entry point — never throws                                     */
/* ------------------------------------------------------------------ */

async function gatherIntelligence(rawCtx) {
  const ctx = Object.assign({}, rawCtx || {});
  ctx.pages = Array.isArray(ctx.pages) ? ctx.pages : [];
  ctx.files = Array.isArray(ctx.files) ? ctx.files : [];
  ctx.meta = ctx.meta || {};
  if (!ctx.origin) ctx.origin = originOf(ctx.startUrl || '') || '';
  if (!ctx.domain) {
    try { ctx.domain = new URL(ctx.startUrl).hostname; } catch (e) { ctx.domain = ''; }
  }

  const emit = (event) => {
    try { if (typeof ctx.emit === 'function') ctx.emit(event); } catch (e) { /* ignore */ }
  };
  const addWarning = (type, url, message) => {
    try {
      if (typeof ctx.addWarning === 'function') ctx.addWarning(type, url, message);
    } catch (e) { /* ignore */ }
  };

  const result = {
    platforms: { wordpress: null, shopify: null, notion: null },
    generic: { jsonLd: [], feed: null, og: { title: null, description: null, image: null, type: null, url: null } },
    content: { pages: [], emails: [], phones: [] },
    tokens: { colors: [], fonts: [], customProps: [], radii: [], shadows: [] },
    audit: null,
  };

  emit({ type: 'phase', phase: 'intelligence', message: 'Gathering site intelligence' });
  const htmlAll = ctx.pages.map(pageHtml).join('\n');
  const firstPage = ctx.pages[0] || null;

  const section = async (name, fn, apply) => {
    try { apply(await fn()); } catch (e) {
      addWarning('intelligence', ctx.startUrl, name + ' failed: ' + errMsg(e));
    }
  };

  await section('WordPress detection',
    () => gatherWordPress(ctx, htmlAll, emit, addWarning),
    (v) => { result.platforms.wordpress = v; });
  await section('Shopify detection',
    () => gatherShopify(ctx, htmlAll, emit, addWarning),
    (v) => { result.platforms.shopify = v; });
  await section('Notion detection',
    () => gatherNotion(ctx, emit, addWarning),
    (v) => { result.platforms.notion = v; });

  await section('Generic structured data', async () => ({
    jsonLd: gatherJsonLd(ctx.pages),
    feed: await gatherFeed(ctx, firstPage, emit, addWarning),
    og: gatherOg(ctx, firstPage),
  }), (v) => { result.generic = v; });

  await section('Content extraction', async () => {
    const pages = ctx.pages.slice(0, LIST_CAPS.contentPages).map((page) => {
      const extracted = extractContent(pageHtml(page), page.url || ctx.startUrl);
      return {
        path: page.path || null,
        url: page.url || null,
        title: page.title || extracted.title,
        articleText: extracted.articleText,
        wordCount: extracted.wordCount,
        headings: extracted.headings,
        images: extracted.images,
        links: extracted.links,
        emails: extracted.emails,
        phones: extracted.phones,
      };
    });
    return {
      pages,
      emails: dedupe(pages.flatMap((p) => p.emails)).slice(0, LIST_CAPS.emails),
      phones: dedupe(pages.flatMap((p) => p.phones)).slice(0, LIST_CAPS.phones),
    };
  }, (v) => { result.content = v; });

  await section('Design tokens', async () => {
    const cssTexts = [];
    for (const file of ctx.files) {
      const isCss = file.kind === 'stylesheet' || /\.css($|\?)/i.test(file.path || '');
      if (isCss && file.encoding !== 'base64' && typeof file.content === 'string') {
        cssTexts.push(file.content);
      }
    }
    for (const page of ctx.pages) {
      const root = parseHtml(pageHtml(page));
      for (const style of findAll(root, 'style')) {
        cssTexts.push(style.children.filter((c) => typeof c === 'string').join(''));
      }
    }
    return extractTokens(cssTexts);
  }, (v) => { result.tokens = v; });

  emit({ type: 'phase', phase: 'audit', message: 'Running site audit' });
  await section('Audit', async () => auditSite(ctx), (v) => { result.audit = v; });
  if (!result.audit) {
    result.audit = {
      score: 0, maxScore: 0, scorePct: 0, checks: [],
      summary: { pass: 0, warn: 0, fail: 0, pageWeight: 0, requests: ctx.files.length, largestAssets: [], brokenCount: ctx.brokenCount || 0 },
    };
  }

  return result;
}

module.exports = {
  gatherIntelligence,
  extractContent,
  extractTokens,
  auditSite,
  parseNotionPayload,
  notionBlocksToMarkdown,
  stripHtml,
};
