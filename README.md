# CineSpace — Search & Frame Analyzer (GitHub Pages + Cloudflare Worker)

Lightweight standalone edition of ShowSelector featuring **Title Search** and the **Gemini Frame Analyzer** — zero diary, zero local files, zero server-side storage.

Your Gemini API key stays **100% hidden** inside a free **Cloudflare Worker** secret — it is never committed to GitHub or sent to the browser.

## File Map
- `docs/` — Static frontend deployed directly to GitHub Pages (`index.html`, `app.js`, `frames.js`, `frames.css`, `styles.css`, `config.js`).
- `worker/` — Zero-dependency Cloudflare Worker proxy (`index.js`, `wrangler.toml`) holding `GEMINI_API_KEY` as an encrypted secret with CORS allowlist + basic per-IP rate limiting.

## Deploy Your Hidden Gemini Proxy (3 commands)
```bash
cd worker
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
npx wrangler deploy
```
Copy the printed `https://cinespace-proxy.<your-subdomain>.workers.dev` URL into `docs/config.js`:
```js
window.CINESPACE_API_BASE = 'https://cinespace-proxy.<your-subdomain>.workers.dev';
```
Commit & push — GitHub Pages automatically serves `https://akshitt.github.io/CineSpace/`. Visitors can also paste a proxy URL inside the Settings gear icon.

## Routes (Worker)
- `GET /api/health`
- `GET /api/search?q=...`
- `GET /api/title/:type/:imdbId`
- `GET /api/frames/config`
- `POST /api/frames/analyze/visual`
- `POST /api/frames/analyze/narrative`
