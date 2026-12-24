# Permanent Reading List UI

A zero-dependency, static reading list and bibliographic archive built for GitHub Pages (`main` branch) and custom `CNAME` subdomains.

## Files

- `index.html` — Semantic document shell with strict `<meta http-equiv="Content-Security-Policy">`
- `styles.css` — Responsive light/dark editorial stylesheet with native `<dialog>` drawer transitions
- `app.js` — RFC-4180 CSV parser, URL/XSS safety validators, search/filter/sort engine, `#book/<item_id>` deep linking, and native Chrome sharing
- `data/fallback.json` — Offline fallback snapshot mirroring the 24-column `Public_List` schema
- `favicon.svg` — Local SVG favicon (`img-src 'self' https:`)
- `.nojekyll` — Disables Jekyll processing on GitHub Pages

## Connecting Your Google Sheet (`Public_List`)

1. In Google Sheets, open **File → Share → Publish to web**.
2. Select only the **`Public_List`** tab (Columns `A`–`X` with exact `snake_case` headers in Row 1) and choose **Comma-separated values (.csv)**.
3. Copy the read-only published URL (`https://docs.google.com/spreadsheets/d/e/2PACX-.../pub?gid=...&single=true&output=csv`) — never an editable spreadsheet URL or API key.
4. Paste it into `CONFIG.PUBLISHED_CSV_URL` at the top of `app.js`.
5. If offline or unreachable, the app automatically falls back to `data/fallback.json`.

## GitHub Pages & Custom Domain Hardening Checklist

1. **Publish from `main` without PR-triggered Actions**: In repository **Settings → Pages**, set Source to **Deploy from a branch** (`main` / `/ (root)`). Avoid adding GitHub Actions workflows triggered by external pull requests.
2. **Verify your root domain first**: Under **GitHub Account Settings → Pages → Verified domains**, complete DNS TXT verification for your apex domain *before* adding a custom subdomain `CNAME` record (prevents subdomain takeover).
3. **Add `CNAME` & Enforce HTTPS**: Configure your subdomain in **Settings → Pages** and check **Enforce HTTPS**.
4. **Protect `main`**: Enable a branch protection rule / ruleset on `main` blocking force-pushes and branch deletion.
