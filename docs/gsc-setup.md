# Google Search Console (GSC) Setup & Operations Runbook

This runbook explains how Google Search Console integration works across HearthCade's codebase and Cloudflare edge, which parts are automated by `wrangler deploy`, and which manual steps an operator must complete in Cloudflare and Google Search Console.

See also `docs/worldwide-access.md` for background on Cloudflare Security Level, Browser Integrity Check (BIC), and `/api/`, `/mcp`, `/oauth/`, `/.well-known/` recommendations.

---

## 1. Automated in Code vs. Manual in Cloudflare / GSC

| Area | Automated in Repo (`wrangler deploy`) | Manual Operator Action Required |
|---|---|---|
| **Preview / `workers.dev` lockout** | `wrangler.jsonc` sets `"workers_dev": false` and `"preview_urls": false`. | None. |
| **GSC verification endpoint & `<meta>`** | Worker route `/google<16-hex>.html`, Service Worker `NEVER` bypass (`web/public/sw.js`), and `/` `<meta name="google-site-verification">` injection driven by `GOOGLE_SITE_VERIFICATION`. | Choose Option A (DNS TXT record) and/or Option B (set `GOOGLE_SITE_VERIFICATION` secret/var and redeploy). |
| **Metadata, canonicals, `robots.txt`, `sitemap.xml`, `noindex`** | `src/seo.ts`, `src/index.ts`, `web/index.html`, `web/public/_headers`, and `*.hearthcade.app` / `plugin-ui.hearthcade.app` `X-Robots-Tag: noindex, nofollow`. `robots.txt` explicitly allows public read-only SPA rendering APIs (`/api/config$`, `/api/me$`, `/api/home`, `/api/games`, `/api/categories`, `/api/jams`, `/api/collections`, `/api/bundles`, `/api/creators`, `/api/coming-soon`, `/api/challenges`, `/api/creator-store`, `/api/media/`) so Googlebot WRS renders real page content while `/api/*` still returns `X-Robots-Tag: noindex, nofollow` and private/mutation `/api/*` routes remain disallowed. | None after deploy. |
| **`www` -> apex redirect** | Worker `canonicalRedirect()` issues `308` from `www.hearthcade.com` -> `https://hearthcade.com`. | *(Optional edge 301)* Apply `deploy/cloudflare-www-redirect.json` in Cloudflare Dashboard (`Rules -> Redirect Rules`) so `www` redirects at the edge with `301` before reaching the Worker. |
| **WAF / Bot settings** | Templates provided in `deploy/cloudflare-gsc-waf.json`. **`deploy/*.json` files are NOT applied by `wrangler deploy`.** | Apply `deploy/cloudflare-gsc-waf.json` in Cloudflare Dashboard (`Security -> WAF -> Custom rules`) and verify Bot Fight Mode / Managed `robots.txt` settings below. |
| **GSC Property, Sitemap submission, Indexing** | — | Add property, click **Verify**, submit sitemaps, and inspect key URLs in Google Search Console. |

> [!IMPORTANT]
> **`deploy/*.json` files are NOT applied automatically by `wrangler deploy`.** They are reference ruleset payloads for manual import/creation in the Cloudflare Dashboard or via the Cloudflare Rulesets API.

---

## 2. Cloudflare Dashboard Configuration (`hearthcade.com` Zone)

### 2.1 Apply WAF Custom Rule (`deploy/cloudflare-gsc-waf.json`)

As noted in `docs/worldwide-access.md`, `hearthcade.com` runs Security Level *Medium* with Browser Integrity Check (BIC) enabled by default, which can challenge automated crawlers on shared/low-reputation IPs. Add a Custom WAF Rule to skip `bic` and `securityLevel` for Google verification, crawler endpoints, and public routes:

1. Open **Cloudflare Dashboard** → select zone **`hearthcade.com`** → **Security → WAF → Custom rules → Create rule**.
2. Name the rule `gsc-crawlers-and-public-routes-skip`.
3. Switch to **Edit expression** and paste the `expression` from `deploy/cloudflare-gsc-waf.json`:
   ```text
   (http.host in {"hearthcade.com" "creator.hearthcade.com"}) and (http.request.method in {"GET" "HEAD"}) and ((http.request.uri.path in {"/" "/robots.txt" "/sitemap.xml" "/llms.txt" "/llms-full.txt" "/browse" "/categories" "/jams" "/collections" "/download" "/support" "/create" "/creator-store" "/docs"}) or (starts_with(http.request.uri.path, "/google") and ends_with(http.request.uri.path, ".html")) or starts_with(http.request.uri.path, "/c/") or starts_with(http.request.uri.path, "/g/") or starts_with(http.request.uri.path, "/creator/") or starts_with(http.request.uri.path, "/jams/") or starts_with(http.request.uri.path, "/collections/") or starts_with(http.request.uri.path, "/bundles/") or starts_with(http.request.uri.path, "/legal/") or starts_with(http.request.uri.path, "/creator-store/") or starts_with(http.request.uri.path, "/docs/") or starts_with(http.request.uri.path, "/guides/") or starts_with(http.request.uri.path, "/assets/") or starts_with(http.request.uri.path, "/icons/") or starts_with(http.request.uri.path, "/fonts/"))
   ```
   *(Note: On Cloudflare Business/Enterprise plans, `(starts_with(http.request.uri.path, "/google") and ends_with(http.request.uri.path, ".html"))` can optionally be tightened to `http.request.uri.path matches "^/google[0-9a-f]{16}\\.html$"`.)*
4. Under **Then take action**, select **Skip**:
   - Check **More components to skip**:
     - **Browser Integrity Check** (`bic`)
     - **Security Level** (`securityLevel`)
5. Deploy the rule and place it **before** any stricter custom WAF rules.

### 2.2 *(Optional)* Apply `www` → Apex `301` Edge Redirect (`deploy/cloudflare-www-redirect.json`)

The Worker already permanently redirects `www.hearthcade.com` to `https://hearthcade.com` (`308`). If you prefer an edge `301` ahead of the Worker:

1. Open **Cloudflare Dashboard** → **`hearthcade.com`** → **Rules → Redirect Rules → Create rule**.
2. Name: `www-hearthcade-to-apex-301`.
3. **When incoming requests match…** → Custom filter expression:
   ```text
   (http.host eq "www.hearthcade.com")
   ```
4. **Then…** → Type: **Dynamic**, Expression:
   ```text
   concat("https://hearthcade.com", http.request.uri.path)
   ```
   - Status code: **301**
   - Check **Preserve query string**.
5. Deploy the rule.

### 2.3 Disable Interfering Bot & Managed `robots.txt` Features

Verify the following settings on **`hearthcade.com`** (and **`hearthcade.app`**):

1. **Bot Fight Mode**:
   - Go to **Security → Bots**.
   - Ensure **Bot Fight Mode** is **OFF** (free Bot Fight Mode cannot be bypassed by WAF Skip rules and can challenge crawlers).
   - If using **Super Bot Fight Mode**, set **Verified bots** to **Allow** and avoid challenging automated traffic on public paths.
2. **Disable Cloudflare Managed `robots.txt` / AI Bot Policies**:
   - Go to **Security → Settings → Bot traffic** (or **AI Crawl Control**) → **Configure AI bot policies**.
   - Ensure **Bot Preference Sync** / **Managed `robots.txt`** / **Block AI bots** are **OFF** so Cloudflare does not prepend `Disallow: /` above HearthCade's Worker-served `/robots.txt`.
   - Check **AI Crawl Control → Crawlers** to verify no unintended `Block` rules exist for Google crawlers.

---

## 3. Ownership Verification Setup

Choose **Option A** (recommended for Domain Property), **Option B** (URL-Prefix Property via Worker), or configure both.

> [!CAUTION]
> **Never delete the verification DNS TXT record, `GOOGLE_SITE_VERIFICATION` secret/var, or verification file after passing.** Google periodically re-checks ownership and revokes access if the token disappears.

### Option A: Domain Property via DNS TXT Record *(Recommended)*

Covers `http`/`https`, `hearthcade.com`, `www.hearthcade.com`, `creator.hearthcade.com`, and all subdomains in one GSC property, bypassing HTTP/WAF edge issues completely.

1. In Google Search Console, choose **Domain** property type and enter `hearthcade.com`.
2. Copy the TXT token (`google-site-verification=<token>`).
3. In **Cloudflare Dashboard → `hearthcade.com` → DNS → Records**, add:
   - **Type**: `TXT`
   - **Name**: `@`
   - **Content**: `google-site-verification=<token>`
   - **TTL**: `Auto`
4. Wait 1–5 minutes for DNS propagation, verify with `dig`, then click **Verify** in GSC.

### Option B: URL-Prefix Property via `GOOGLE_SITE_VERIFICATION` *(Pre-wired in Worker)*

Use this if verifying `https://hearthcade.com` and/or `https://creator.hearthcade.com` via HTML file (`google<16-hex>.html`) or `<meta name="google-site-verification">` tag.

1. In GSC, download the HTML verification filename (`google<16-hex>.html`) and/or copy the `<meta>` `content` token.
2. Store one or more comma-separated tokens in the `GOOGLE_SITE_VERIFICATION` Wrangler secret (or `vars` in `wrangler.jsonc`):
   ```powershell
   # Single HTML file token (recommended over <meta> when verifying URL-prefix):
   npx wrangler secret put GOOGLE_SITE_VERIFICATION
   # Paste e.g.: google0123456789abcdef.html

   # Multiple tokens (comma-separated file token and/or meta token):
   # google0123456789abcdef.html,<meta-verification-token>
   ```
   *(If adding as a non-secret var, re-run `npm run deploy` so the Worker picks it up. `wrangler secret put` takes effect immediately on the deployed Worker.)*
3. Confirm with `curl -sI` (without `-L`) that `/google<16-hex>.html` returns direct `200 OK` with exact body `google-site-verification: google<16-hex>.html` and zero redirects.

---

## 4. Google Search Console Console Steps

1. Open [Google Search Console](https://search.google.com/search-console) → **Add property**.
   - **Option A**: Select **Domain**, enter `hearthcade.com` → **Verify**.
   - **Option B**: Select **URL prefix**, add `https://hearthcade.com` (and optionally `https://creator.hearthcade.com`) → **Verify**.
2. Go to **Indexing → Sitemaps** and submit:
   - `https://hearthcade.com/sitemap.xml`
   - `https://creator.hearthcade.com/sitemap.xml`
   *(Note: If you verified the `hearthcade.com` Domain Property, both sitemaps can be submitted inside that single property.)*
3. Run **URL Inspection** on key entrypoints (`https://hearthcade.com/`, `https://creator.hearthcade.com/`, `https://hearthcade.com/browse`, and flagship `/g/<slug>` pages):
   - Click **Test Live URL** → confirm *URL is available to Google* and inspect the rendered HTML/screenshot.
   - Click **Request Indexing** to expedite initial crawling.
4. Check **Indexing → Pages** after 3–7 days for any anomalies (`Excluded by 'noindex' tag`, `Page with redirect`, `Duplicate, Google chose different canonical than user`, or `Blocked by robots.txt`).

---

## 5. Post-Deploy Smoke Verification Commands

Run these checks from a shell after `npm run deploy` (and before clicking **Verify** in GSC). **Do not pass `-L`** on the verification or redirect checks so redirects are never masked.

### 5.1 DNS TXT (if using Option A)

```bash
dig +short TXT hearthcade.com | grep google-site-verification
```

### 5.2 `hearthcade.com` (Play Storefront — Canonical Apex)

```bash
# 1. HTML verification file (if using Option B; replace <16hex>): must be direct 200 OK, NO 301/307/308/403
curl -sI https://hearthcade.com/google<16hex>.html
curl -s https://hearthcade.com/google<16hex>.html
# Expected body: google-site-verification: google<16hex>.html

# 2. www -> apex redirect: must be 301 (with edge rule) or 308 (Worker) to https://hearthcade.com/...
curl -sI "https://www.hearthcade.com/browse?sort=top" | grep -iE '^HTTP/|^location:'

# 3. robots.txt: 200 OK, text/plain; charset=utf-8, Sitemap: present, no Cloudflare-injected Disallow: /
curl -sI https://hearthcade.com/robots.txt | grep -iE '^HTTP/|^content-type:'
curl -s https://hearthcade.com/robots.txt | head -n 30

# 4. sitemap.xml: 200 OK, application/xml; charset=utf-8, valid XML, no hidden/private/noindex URLs
curl -sI https://hearthcade.com/sitemap.xml | grep -iE '^HTTP/|^content-type:'
curl -s https://hearthcade.com/sitemap.xml | head -n 40

# 5. Public pages as Googlebot: 200 OK, unique <title>, canonical, index/follow, <h1>
curl -sA "Googlebot" https://hearthcade.com/ | grep -oE '<title>[^<]*</title>|<meta name="robots"[^>]*>|<link rel="canonical"[^>]*>|<h1[^>]*>[^<]*'
curl -sA "Googlebot" https://hearthcade.com/browse | grep -oE '<title>[^<]*</title>|<meta name="robots"[^>]*>|<link rel="canonical"[^>]*>|<h1[^>]*>[^<]*'

# 6. Private & utility routes: must carry X-Robots-Tag: noindex, nofollow
curl -sI https://hearthcade.com/account | grep -iE '^HTTP/|x-robots-tag'
curl -sI https://hearthcade.com/clip/clp_test | grep -iE '^HTTP/|x-robots-tag'
```

### 5.3 `creator.hearthcade.com` (Creator Site)

```bash
# 1. Home, robots.txt, sitemap.xml, and guide HTML route
curl -sI https://creator.hearthcade.com/ | grep -iE '^HTTP/|^x-robots-tag'
curl -sI https://creator.hearthcade.com/robots.txt | grep -iE '^HTTP/|^content-type:'
curl -s https://creator.hearthcade.com/robots.txt
curl -sI https://creator.hearthcade.com/sitemap.xml | grep -iE '^HTTP/|^content-type:'
curl -s https://creator.hearthcade.com/sitemap.xml | head -n 30
curl -sA "Googlebot" https://creator.hearthcade.com/docs/guide/github-action | grep -oE '<title>[^<]*</title>|<meta name="robots"[^>]*>|<link rel="canonical"[^>]*>|<h1[^>]*>[^<]*'
```

### 5.4 `admin.hearthcade.com` (Admin Site — Anti-Discovery)

```bash
# Must return X-Robots-Tag: noindex, nofollow, Disallow: /, and 404 for sitemap.xml
curl -sI https://admin.hearthcade.com/ | grep -iE '^HTTP/|x-robots-tag'
curl -s https://admin.hearthcade.com/robots.txt
curl -sI https://admin.hearthcade.com/sitemap.xml | grep -iE '^HTTP/|x-robots-tag'
```

### 5.5 `*.hearthcade.app` & `plugin-ui.hearthcade.app` (Game Runtime & Plugin UI Isolation)

```bash
# Both hosts must disallow crawling in robots.txt and emit x-robots-tag: noindex, nofollow
curl -sI https://plugin-ui.hearthcade.app/robots.txt | grep -iE '^HTTP/|x-robots-tag|content-type'
curl -s https://plugin-ui.hearthcade.app/robots.txt

# Replace <game-slug> with any live game slug (e.g. from sitemap.xml)
curl -sI https://<game-slug>.hearthcade.app/robots.txt | grep -iE '^HTTP/|x-robots-tag|content-type'
curl -s https://<game-slug>.hearthcade.app/robots.txt
```
