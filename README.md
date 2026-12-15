<div align="center">

# 🪐 SiteCloner

### Clone any website into editable code — with its backend data, design tokens and an SEO audit.

Paste a public URL and get the whole site back as a real project: every linked
page, stylesheet, script, image and font downloaded, all paths rewritten to
local relative paths, ready to preview live, edit in the built-in code editor,
and export as a ZIP, a single HTML file, or a deploy-ready package.

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-587529?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero dependencies](https://img.shields.io/badge/dependencies-0-F4BE38?style=flat-square)](package.json)
[![Vercel ready](https://img.shields.io/badge/Vercel-ready-000000?style=flat-square&logo=vercel&logoColor=white)](vercel.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-71951E?style=flat-square)](LICENSE)

**[Deploy on Vercel](#-deploy-on-vercel-recommended)** ·
**[Run locally](#-run-locally)** ·
**[Features](#-features)** ·
**[Screenshots](#-screenshots)**

![SiteCloner landing page](docs/screenshots/landing.jpg)

</div>

---

## ✨ Why SiteCloner?

Most website cloners stop at downloading HTML. SiteCloner goes further — while
it clones, it also reads everything the site **publicly publishes about
itself** and hands it to you as structured, downloadable data:

- 🧠 **Backend Intelligence** — WordPress posts/pages via the public REST
  API, Shopify product catalogs, Notion public-page content, JSON-LD and RSS
  feeds, in a dedicated **Data tab** (JSON / CSV / Markdown downloads)
- 🎨 **Design Tokens** — the site's real colour palette counted from its CSS,
  fonts and custom properties, exported as CSS variables or JSON
- 📊 **SEO & Performance Audit** — 15 measured checks with a transparent
  score and the evidence behind every check (no invented Lighthouse numbers)
- 🔁 **Compare / Monitor** — re-clone a site and see exactly what changed
- 🚀 **Deploy-ready export** — one ZIP that drops straight onto Netlify,
  Vercel or GitHub Pages

All of it in a premium gold/olive interface with a living galaxy background —
animated aurora curtains, firefly particles, a cursor spotlight — and **zero
npm dependencies**: plain Node.js built-ins only, so it runs anywhere.

## 📸 Screenshots

| Backend Intelligence — Data tab | SEO & Performance Audit |
| --- | --- |
| ![Data tab](docs/screenshots/data-tab.jpg) | ![Audit tab](docs/screenshots/audit.jpg) |

| Workspace — preview + code editor | Live cloning progress |
| --- | --- |
| ![Workspace](docs/screenshots/workspace.jpg) | ![Cloning progress](docs/screenshots/cloning-progress.jpg) |

## 🚀 Features

### Cloning engine
- BFS crawl of same-origin pages (configurable **Max Pages** 1–50 and
  **Crawl Depth** 1–4) with sitemap.xml discovery
- Downloads CSS, JS, images and fonts — including cross-origin CDN assets —
  handling `srcset`, CSS `url()` and `@import`
- Rewrites every reference to local relative paths so the copy works offline
- **Real streaming progress**: phases, every page/asset with status and bytes,
  live counters, a scrolling log, and Cancel (NDJSON from the crawler)
- Toggles for external assets and tracker stripping; per-IP rate limit;
  **SSRF protection always on** (localhost / private IPs / cloud metadata
  blocked, including after redirects)

### Backend Intelligence (Data tab)
- **WordPress** — public REST API (`/wp-json/`): site info, posts, pages,
  categories, media count, theme/plugin hints from asset paths
- **Shopify** — public catalog (`/products.json`, `/collections.json`):
  products with price ranges and variants
- **Notion** public pages — best-effort block extraction to Markdown/JSON,
  with an honest error when Notion blocks it
- **Generic** — JSON-LD structured data, RSS/Atom feed items, OpenGraph
- Everything downloadable as **JSON / CSV / Markdown**

> Server-side backend *code* can never be extracted from any website — only
> the data a site publicly serves. Sites with the REST API disabled simply
> report that honestly in the Data tab.

### Content, design & audit
- **Content Extractor** — main article text, heading outline, image gallery
  (click to download), internal/external links, emails & phone numbers
- **Design Tokens** — colour palette counted from the real CSS
  (click-to-copy swatches), fonts, custom properties, radii/shadows;
  export as a CSS-variables file or JSON
- **SEO & Performance Audit** — title/meta lengths, h1, heading order, alt
  coverage, canonical, OG, lang, viewport, favicon, HTTPS, page weight,
  request count, broken assets, render-blocking resources — weighted score
  with evidence for every check
- **Clone Report** — favicon, redirect chain, crawl time, size-by-type
  breakdown, detected tech (only when actually present), warnings

### Workspace
- Live preview with device presets, custom width, zoom, console panel and
  internal-link navigation — edits refresh the preview as you type
- Code editor with syntax highlighting, tabs, line numbers, find-in-file,
  formatting; file explorer with search, rename/duplicate/delete, new files
- Command palette (**Ctrl/Cmd + K**), keyboard shortcuts (**?**), recent
  clones with **Re-clone & compare** diffs
- Export as **ZIP**, **single-file HTML** (everything inlined), **project
  JSON**, or a **deploy package** (`netlify.toml` + `vercel.json` +
  `_redirects` + step-by-step `DEPLOY.md`); import ZIPs by drag & drop

### Design
- Gold/olive design system (`#F4BE38 · #EDDA5E · #71951E · #587529`) —
  dark "Galaxy Grove" and light "Snowfall" themes with a circular-reveal
  transition
- Animated aurora background, firefly particle canvas with cursor repulsion,
  spotlight dot-grid, shooting stars, word-by-word headline reveal,
  scroll-reveal cards, magnetic Clone button — all pure CSS/canvas,
  `prefers-reduced-motion` respected, workspace interior kept calm

## ☁️ Deploy on Vercel (recommended)

1. Fork or clone this repository to your GitHub account.
2. Go to [vercel.com](https://vercel.com) → **Add New… → Project** → import
   the repository.
3. Change nothing — no build command, no output directory, **no environment
   variables**. `vercel.json` already configures the clone function
   (`api/clone.js`) with a 60-second max duration.
4. Click **Deploy**. Vercel serves `public/index.html` as the site and
   `api/clone.js` as `POST /api/clone` automatically.
5. Optionally attach your own domain in **Settings → Domains**.

Every future push to the main branch redeploys automatically.

**Vercel limits to know**

- The clone function has a **60-second** time limit (on the Hobby plan the
  effective cap may be lower). Very large sites can hit it — lower
  **Max Pages** / **Crawl Depth** in the settings drawer for big sites.
- A single clone is capped at ~25 MB total (2 MB per page, 4 MB per asset,
  max 400 assets, max 50 pages).
- JavaScript-rendered sites (heavy SPAs) clone as their server-sent HTML;
  login-walled pages and sites that block bots cannot be cloned.

## 💻 Run locally

```bash
git clone https://github.com/shaonwork/website-cloner.git
cd website-cloner
node server.js
# open http://localhost:3000
```

Requires Node.js 18+. No `npm install` needed — there are no dependencies.
Use `PORT=8080 node server.js` for another port.

> **Testing only:** `ALLOW_PRIVATE=1 node server.js` disables the SSRF
> protection so you can clone a site running on your own machine
> (e.g. `http://localhost:8899`). **Never** enable this on a public server.
> The Vercel function never enables it.

## 🖥️ Run on a VPS

```bash
# install Node 20+ (example for Debian/Ubuntu)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

git clone https://github.com/shaonwork/website-cloner.git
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

## 🏗️ How it works

```
public/index.html   the whole frontend (UI, preview, editor, ZIP writer)
api/clone.js        Vercel serverless function: POST /api/clone
lib/cloner.js       shared crawler core (BFS crawl, asset download,
                    path rewriting, SSRF protection)
lib/intelligence.js backend data (WordPress/Shopify/Notion/generic),
                    content extraction, design tokens, audit
tests/              node tests/intelligence.test.js
                    node tests/v3-integration.js
server.js           local / VPS server (static files + same /api/clone)
vercel.json         function duration config
```

The same crawler core powers both the Vercel function and the local server,
so behaviour is identical everywhere. Preview assembles pages in the browser
with blob URLs; ZIP export is generated client-side with a small store-only
ZIP writer; recent clones live in `localStorage`.

## 🧪 Tests

```bash
node tests/intelligence.test.js   # 23 unit checks
node tests/v3-integration.js      # 39 end-to-end checks (fake WP/Shopify)
```

## ⚖️ Legal note

Only clone websites you own or have permission to copy. Cloning someone
else's site can infringe copyright and trademark and may violate their
terms of service. This tool is for backing up, migrating and learning from
your own sites.

## 📄 License

[MIT](LICENSE) © Shaon Rahman

---

<div align="center">

Built by **[Shaon Rahman](https://github.com/shaonwork)** · ⭐ Star the repo if it helps you

</div>
