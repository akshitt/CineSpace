# CineSpace

Online movie & series companion (ratings, critic reviews, watchlist, subtitles, and Gemini frame analysis) built with vanilla HTML/CSS/JS on GitHub Pages + a Cloudflare Worker proxy backed by a GitHub `data` branch.

## File Map
- `docs/index.html` — Single-page shell (Home, Title Detail, Frame Analyzer, Watchlist drawer, Subtitles drawer, Settings modal).
- `docs/app.js` — Routing, theme (`dark`/`light` + extracted hues), search, two-phase title metadata/enrich, per-season reviews, watchlist & history state.
- `docs/subtitles.js` — Online subtitle search (NDJSON stream with fallback), preview, and direct browser blob download (zero local-folder code).
- `docs/frames.js`, `docs/frames.css` — Two-step Gemini visual + grounded narrative frame analyzer, `thinkingLevel` (`low`/`medium`/`high`), Spoiler Shield, synced history rail.
- `docs/styles.css` — Calm cinematic theme (dark default + `html[data-theme="light"]` overrides) + watchlist/shelf/popover styles.
- `docs/config.js` — Default `window.CINESPACE_API_BASE` pointing to the deployed Cloudflare Worker.
- `worker/index.js`, `worker/wrangler.toml` — Cloudflare Worker router (`nodejs_compat`), CORS (`Access-Control-Expose-Headers: Content-Disposition`), per-IP rate limiting, Gemini proxy.
- `worker/lib/github_db.js` — GitHub Contents API JSON client targeting the orphan `data` branch (in-isolate TTL cache + SHA conflict retry).
- `worker/lib/metadata.js` — IMDb Suggest, Cinemeta, TVMaze, Rotten Tomatoes, Letterboxd, Wikipedia, Guardian/RogerEbert critic reviews, and image proxy.
- `worker/subtitles/` — Zero-key subtitle aggregator (7 providers: OpenSubtitles v3, Gestdown, Subf2m, TVsubtitles, YIFY, YTS-Subs, MovieSubtitles) + ZIP extraction.

## GitHub `data` Branch Schema
Stored in `akshitt/CineSpace` on branch `data` (managed via `worker/lib/github_db.js`):
- `watchlist.json` — `{ "version": 1, "updatedAt": "...", "items": { "<imdbId>": { "imdbId", "type", "title", "year", "poster", "addedAt" } } }`
- `history.json` — `{ "version": 1, "updatedAt": "...", "items": [ { "imdbId", "type", "title", "year", "poster", "viewedAt" } ] }` (max 20, newest first)
- `frames.json` — `{ "version": 1, "updatedAt": "...", "items": [ { "id", "imdbId", "title", "year", "type", "thumbnail", "visual", "narrative", "createdAt" } ] }` (max 40)

## Worker API Routes
- `GET /api/health`
- `GET /api/image?url=...`
- `GET /api/search?q=...`
- `GET /api/title/:type/:imdbId` (series include TVMaze episode ratings + `pulse` summary)
- `GET /api/title/:type/:imdbId/enrich?title=...&year=...`
- `POST /api/title/:type/:imdbId/vibecheck` — Deterministic Critic vs. Crowd & Pedigree badges + 3 vertically stacked cockpit Watch Dials (`pacing`, `weight`, `endingPayoff`) & Tasting Notes (`palette` top-3, `finish`, `bestServed`) via `gemini-decision-2` Decisions API (6h isolate cache, graceful fallback)
- `GET /api/title/series/:imdbId/reviews?title=...&season=...`
- `GET /api/watchlist` | `POST /api/watchlist/toggle` | `DELETE /api/watchlist/:imdbId`
- `GET /api/history` | `POST /api/history` | `DELETE /api/history` | `DELETE /api/history/:imdbId`
- `GET /api/frames/config`
- `GET /api/frames` | `POST /api/frames` | `DELETE /api/frames/:id`
- `POST /api/frames/analyze/triage` — Fast zero-output-token Gemini Decisions API (`gemini-decision-2`) MCQ/binary/rubric triage
- `POST /api/frames/analyze/visual` | `POST /api/frames/analyze/narrative` (supports `thinkingLevel`: `low|medium|high`; both run `gemini-decision-2` Decisions API triage in parallel via `Promise.allSettled` with graceful fallback)
- `GET /api/subs/languages`
- `POST /api/subs/search` | `POST /api/subs/search-stream` (NDJSON)
- `POST /api/subs/preview` | `POST /api/subs/download` (raw bytes + `Content-Disposition`)

## Deploy Commands
```powershell
cd worker
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GITHUB_TOKEN
npx wrangler deploy
```
Update `docs/config.js` with the deployed `*.workers.dev` URL if it changes.

## Browser `localStorage` Keys
- `cs_api_base` — User override for Cloudflare Worker proxy URL.
- `cs_theme` — `dark` (default) or `light`.
- `cs_gemini_model` — Selected Gemini model ID.
- `cs_sub_lang` — Default subtitle language code (default `en`).
- `sf_frame_thinking_level` — `low` | `medium` | `high`.

## Gotchas
- **No shortcut labels in UI:** Never display keyboard shortcuts verbatim anywhere in visible text, badges, placeholders, tips, or tooltips.
- **`data` branch isolation:** Writing `watchlist.json`, `history.json`, and `frames.json` to the `data` branch avoids triggering GitHub Pages rebuilds on `main`.
- **Zero-key subtitle providers only:** Do not add `opensubtitlesOfficial.js` or `subdl.js` to `worker/subtitles/providers/`.
- **No local/diary features:** Keep `docs/` free of local folder scanning, Explorer reveal, Diary/Letterboxd RSS import, `/api/open-chrome`, and `/api/events`.
- **Syntax check (Windows PowerShell):** `node --check docs/app.js; node --check docs/subtitles.js; node --check docs/frames.js; node --check docs/config.js`.

## PWA Setup (Online-Only)
- `docs/manifest.webmanifest`, `docs/sw.js`, `docs/icon-{192,256,512}.png`, `docs/icon-maskable-512.png`, `docs/apple-touch-icon.png`, and `docs/screenshots/{wide,narrow}.png` enable mobile + desktop standalone install with Chrome Richer Install UI (`orientation: "any"`, `id: "/CineSpace/"`, shortcuts `#home` / `#frames`).
- `docs/sw.js` is strictly **network-only** (zero CacheStorage data on device), purges any legacy caches on `activate`, and powers the Settings → **Install App** row, iOS Add-to-Home-Screen modal, dynamic `theme-color` sync, and **Update ready → Reload** toast.
