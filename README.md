# SiteCloner V3 — Website Cloner, Backend Data, Audit & Code Export

Paste a public website URL and get the whole site back as an editable project:
every linked page, stylesheet, script, image and font is downloaded, all paths
are rewritten to local relative paths, and you can preview it live, edit the
code, and export everything as a ZIP.

Zero npm dependencies — plain Node.js built-ins only. The same crawler core
(`lib/cloner.js`) powers both the Vercel serverless function and the local
server, so behaviour is identical everywhere.

## What's in V3

- **Backend Intelligence (Data tab)** — during every clone the tool checks
  what the site publishes about itself:
  - **WordPress**: public REST API (`/wp-json/`) — site info, posts, pages,
    categories, media count, theme/plugin hints from asset paths.
    Download as JSON / CSV / Markdown.
  - **Shopify**: public catalog (`/products.json`, `/collections.json`) —
    products with price ranges and variants. JSON / CSV download.
  - **Notion** public pages: best-effort block extraction to Markdown/JSON
    (honest error shown when Notion blocks extraction).
  - **Generic**: JSON-LD structured data, RSS/Atom feed items, OpenGraph.
  - Server-side backend code itself can never be extracted — only data the
    site publicly serves. Sites with the REST API disabled simply report
    that honestly in the Data tab.
- **Content Extractor** — per page: main article text, heading outline,
  image gallery (click to download), internal/external links, and every
  email address / phone number found. TXT / Markdown / CSV downloads.
- **Design Tokens** — colour palette counted from the real CSS (click to
  copy hex), fonts, CSS custom properties, radii/shadows. Export as a
  CSS-variables file or JSON.
- **SEO & Performance Audit (Audit tab)** — measured checklist (title/meta
  lengths, h1, heading order, alt coverage, canonical, OG, lang, viewport,
  favicon, HTTPS, page weight, request count, broken assets,
  render-blocking resources) with a transparent weighted score and the
  evidence for every check. No invented Lighthouse numbers.
- **Compare / Monitor** — re-cloning a domain already in Recent Clones
  shows a diff banner (files added/changed/removed by content hash, size
  and page deltas), details in the Clone Report, plus a **Re-clone**
  button on every recent card.
- **Animation pack** — animated aurora curtains, a firefly particle canvas
  with gentle cursor repulsion, cursor spotlight dot-grid, occasional
  shooting star, word-by-word headline reveal, scroll-reveal cards with
  spotlight border-glow, magnetic Clone button with ripple, animated
  bento motifs, and a circular-reveal theme transition (View Transitions
  API with fallback). All pure CSS/canvas in the gold/olive palette, zero
  libraries; `prefers-reduced-motion` disables non-essential motion and
  the workspace interior stays calm.
- **Deploy-ready export** — "Deploy package (ZIP)" adds `netlify.toml`,
  `vercel.json`, `_redirects` and a step-by-step `DEPLOY.md` (Netlify
  Drop, Vercel import, GitHub Pages).

## What's in V2 (still included)

- **Premium UI** in a gold/olive design system (dark "Galaxy Grove" + light
  "Snowfall"), command palette (Ctrl/Cmd+K), keyboard shortcuts (`?`).
- **Real streaming progress** — cloning streams NDJSON events from the
  crawler: phases, every page/asset with status and bytes, live counters,
  a scrolling log, and Cancel. (`POST /api/clone?stream=1` with
  `Accept: application/x-ndjson`; plain JSON still works without it.)
- **Clone Report** — favicon, redirect chain, crawl time, size-by-type
  breakdown, detected tech (WordPress/Shopify/Next.js/React/… only when
  actually present), warnings for failed pages/assets, SEO/meta viewer.
- **Smarter crawler** — sitemap.xml discovery, external-assets toggle,
  strip-trackers toggle, per-IP rate limit, SSRF protection always on.
- **Editor** — syntax highlighting, tabs, line numbers, find-in-file,
  format, wrap, font size; file explorer search + rename/duplicate/delete,
  new-file creation.
- **Preview** — device presets + custom width + zoom, console panel
  capturing the preview's console/errors, internal-link navigation.
- **Export/import** — ZIP, single-file HTML (everything inlined), project
  JSON copy/import, ZIP import (drag & drop).

## Deploy on Vercel (recommended)

1. Push this repo to GitHub (already done if you are reading this there).
2. Go to [vercel.com](https://vercel.com) → **Add New… → Project** → import
   this GitHub repository.
3. Change nothing: no build command, no output directory, **no environment
   variables** are needed. `vercel.json` already configures the clone
   function (`api/clone.js`) with a 60-second max duration.
4. Click **Deploy**. Vercel serves `public/index.html` as the site and
   `api/clone.js` as `POST /api/clone` automatically.
5. Optionally attach your own domain in the project's **Settings → Domains**.

Every future `git push` to the main branch redeploys automatically.

### Vercel limits to know

- The clone function has a **60-second** time limit (the maximum configured
  in `vercel.json`; on Vercel's Hobby plan the effective cap may be lower).
  Very large sites can hit it — lower **Max Pages** / **Crawl Depth** in the
  app's settings drawer for big sites.
- A single clone is capped at ~25 MB total (per-file caps: 2 MB per page,
  4 MB per asset, max 400 assets, max 50 pages).
- JavaScript-rendered sites (heavy SPAs) clone as their server-sent HTML;
  content that only appears after client-side rendering may be missing.
  Login-walled pages and sites that block bots cannot be cloned.

## Run locally

```bash
node server.js
# open http://localhost:3000
```

Requires Node.js 18+. No `npm install` needed (there are no dependencies).
Set `PORT=8080 node server.js` to use another port.

> **Testing only:** `ALLOW_PRIVATE=1 node server.js` disables the SSRF
> protection so you can clone a site running on your own machine
> (e.g. `http://localhost:8899`). **Never** enable this on a public server.
> The Vercel function never enables it.

## Run on a VPS (alternative to Vercel)

```bash
# install Node 20+ (example for Debian/Ubuntu)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

git clone <this-repo-url> website-cloner
cd website-cloner
node server.js   # listens on PORT (default 3000)
```

Keep it running with systemd:

```ini
# /etc/systemd/system/website-cloner.service
[Unit]
Description=SiteCloner
After=network.target

[Service]
WorkingDirectory=/opt/website-cloner
ExecStart=/usr/bin/node server.js
Environment=PORT=3000
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now website-cloner
```

Put Caddy in front for your domain + automatic SSL:

```
cloner.yourdomain.com {
    reverse_proxy localhost:3000
}
```

(or the equivalent Nginx `proxy_pass http://localhost:3000;` server block
with a Let's Encrypt certificate via certbot.)

## How it works

```
public/index.html   the whole frontend (UI, preview, editor, ZIP writer)
api/clone.js        Vercel serverless function: POST /api/clone
lib/cloner.js       shared crawler core (BFS crawl, asset download,
                    path rewriting, SSRF protection)
lib/intelligence.js backend data (WordPress/Shopify/Notion/generic),
                    content extraction, design tokens, audit
tests/              node tests/intelligence.test.js +
                    node tests/v3-integration.js
server.js           local / VPS server (static files + same /api/clone)
vercel.json         function duration config
```

- Crawl: same-origin internal pages up to Max Pages / Crawl Depth;
  CSS/JS/images/fonts (including cross-origin CDN assets) downloaded when
  their toggles are on; `srcset`, CSS `url()` and `@import` handled;
  references rewritten to `./css/…`, `./js/…`, `./images/…` etc.
  Anything that could not be downloaded keeps its absolute URL so the
  copy still works.
- Preview assembles pages in the browser with blob URLs; internal links
  switch pages; edits in the code editor refresh the preview live.
- ZIP export is generated in the browser (store-only ZIP writer, no libs).
- Recent clones are kept in `localStorage` (when they fit).
- Security: localhost, private/reserved IPs (DNS-resolved), cloud metadata
  addresses and non-http(s) URLs are blocked, including after redirects.

## Legal note

Only clone websites you own or have permission to copy. Cloning someone
else's site can infringe copyright and trademark and may violate their
terms of service. This tool is for backing up, migrating and learning from
your own sites.
