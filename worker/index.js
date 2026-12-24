// CineSpace Cloudflare Worker Proxy
// Holds GEMINI_API_KEY and GITHUB_TOKEN strictly as Worker secrets
// (`wrangler secret put GEMINI_API_KEY`, `wrangler secret put GITHUB_TOKEN`).
// Never commit real secrets to git or wrangler.toml, and never leak them in logs/responses.

import { hasGithubDb, readJsonFile, updateJsonFile } from './lib/github_db.js';
import {
  searchTitles,
  getTitleCore,
  enrichTitleDetails,
  getSeriesSeasonReviews,
  handleImageProxy
} from './lib/metadata.js';
import {
  getLanguages,
  searchSubtitles,
  searchSubtitlesStream,
  previewSubtitle,
  downloadSubtitlePayload
} from './subtitles/service.js';
import {
  PYQ_PROMPT_VERSION,
  SLOT_SPEC,
  buildSystemInstruction,
  buildPyqVaPrompt,
  normalizeSinglePill,
  parseNdjsonPills,
  normalizePyqVaResult
} from './lib/pyq_va.js';
import {
  normalizeQuery,
  makePillId,
  getExactTopicSet,
  retrieveRsiContext,
  persistGeneratedRun,
  recordPillFeedback,
  recordSessionCloseDislikes,
  distillTastePlaybook,
  inspectRsiState,
  exportRsiDataset
} from './lib/pyq_rsi_db.js';

const AVAILABLE_MODELS = [
  { id: 'gemini-helium', label: 'Gemini Helium (Fast, default)' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Frontier balanced)' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Deepest reasoning)' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Workhorse)' }
];

const DEFAULT_MODEL = 'gemini-helium';
const WATCHLIST_FILE = 'watchlist.json';
const HISTORY_FILE = 'history.json';
const FRAMES_FILE = 'frames.json';
const MAX_HISTORY_ITEMS = 20;
const MAX_SAVED_FRAMES = 40;
const MAX_THUMBNAIL_CHARS = 280000;

const RATE_LIMITS = {
  gemini: { windowMs: 10 * 60 * 1000, max: 20 },
  write: { windowMs: 10 * 60 * 1000, max: 60 },
  read: { windowMs: 10 * 60 * 1000, max: 180 }
};
const rateBuckets = new Map();

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const configured = String(env?.ALLOWED_ORIGIN || 'https://akshitt.github.io').trim();
  const allowed =
    !origin ||
    origin === configured ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

  return {
    'Access-Control-Allow-Origin': allowed ? (origin || configured) : configured,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    Vary: 'Origin'
  };
}

function redactSecrets(message, env) {
  let out = String(message || 'Internal error');
  for (const raw of [env?.GEMINI_API_KEY, env?.GITHUB_TOKEN]) {
    const secret = String(raw || '').trim();
    if (secret) out = out.split(secret).join('[redacted]');
  }
  return out;
}

function jsonResponse(payload, status, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders
    }
  });
}

async function readJsonBody(request) {
  const text = await request.text();
  if (!text || !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON request body.');
    err.statusCode = 400;
    throw err;
  }
}

function checkRateLimit(request, bucketName) {
  const cfg = RATE_LIMITS[bucketName] || RATE_LIMITS.read;
  const ip = request.headers.get('CF-Connecting-IP') || 'anon';
  const key = `${bucketName}:${ip}`;
  const now = Date.now();

  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets) {
      if (now > v.resetAt) rateBuckets.delete(k);
    }
  }

  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + cfg.windowMs });
    return true;
  }
  if (entry.count >= cfg.max) return false;
  entry.count += 1;
  return true;
}

function sanitizeHex(val) {
  const s = String(val || '').trim();
  const hex6 = s.match(/#?([0-9a-fA-F]{6})\b/);
  if (hex6) return `#${hex6[1]}`.toUpperCase();
  const hex3 = s.match(/^#?([0-9a-fA-F]{3})$/);
  if (hex3) {
    const h = hex3[1];
    return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toUpperCase();
  }
  const rgb = s.match(/rgb\s*\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)/i);
  if (rgb) {
    const toHex = (n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0');
    return `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}`.toUpperCase();
  }
  return '#8A7FA8';
}

function sanitizeDownloadFilename(name) {
  const raw = String(name || 'subtitle.srt')
    .replace(/[\r\n\t"]/g, '')
    .replace(/^.*[\\/]/, '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[<>:|?*\\/]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  const extMatch = raw.match(/\.(srt|vtt|ass|ssa)$/i);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.srt';
  let base = extMatch ? raw.slice(0, -extMatch[0].length) : raw;
  base = base.replace(/^\.+|\.+$/g, '').trim().slice(0, 140);
  if (!base) base = 'subtitle';
  return `${base}${ext}`;
}

function clamp(n, min, max, fallback = 50) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function randomHex(bytes = 3) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function normalizeWatchlist(raw) {
  const items = isPlainObject(raw?.items) ? raw.items : {};
  return {
    version: 1,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    items
  };
}

function normalizeHistory(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : (Array.isArray(raw) ? raw : []);
  return {
    version: 1,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    items
  };
}

function normalizeFramesStore(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : (Array.isArray(raw) ? raw : []);
  return {
    version: 1,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    items
  };
}

function resolveThinkingLevel(value, fallback = 'low') {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'high' || v === 'medium' || v === 'low' || v === 'minimal') return v;
  return fallback;
}

function extractText(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => typeof p?.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('\n')
    .trim();
}

function extractJsonObject(text) {
  if (!text) return null;
  const cleaned = text.trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (isPlainObject(parsed)) return parsed;
  } catch { /* fall through */ }
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1].trim());
      if (isPlainObject(parsed)) return parsed;
    } catch { /* fall through */ }
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const slice = cleaned.slice(start, end + 1);
    for (const candidate of [slice, slice.replace(/,\s*([}\]])/g, '$1')]) {
      try {
        const parsed = JSON.parse(candidate);
        if (isPlainObject(parsed)) return parsed;
      } catch { /* try next */ }
    }
  }
  return null;
}

function extractCitations(candidate) {
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set();
  const out = [];
  for (const chunk of chunks) {
    const web = chunk?.web;
    if (!web?.uri || !/^https?:\/\//i.test(web.uri)) continue;
    const key = web.uri.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let source = '';
    try { source = new URL(web.uri).hostname.replace(/^www\./, ''); } catch { source = ''; }
    out.push({ title: String(web.title || source || 'Source').trim(), url: web.uri, source });
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeImage(imageBase64, mimeType) {
  let raw = String(imageBase64 || '').trim();
  let mime = typeof mimeType === 'string' && mimeType.startsWith('image/') ? mimeType : 'image/jpeg';
  const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (match) {
    mime = match[1];
    raw = match[2];
  }
  raw = raw.replace(/\s+/g, '');
  if (raw.length < 64) {
    const err = new Error('Screenshot image data is required.');
    err.statusCode = 400;
    throw err;
  }
  return { data: raw, mimeType: mime };
}

async function callGemini(env, model, body, thinkingLevel = null) {
  const apiKey = String(env?.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY secret is not configured on the CineSpace proxy.');
    err.statusCode = 500;
    throw err;
  }
  const safeModel = AVAILABLE_MODELS.some((m) => m.id === model)
    ? model
    : (env?.DEFAULT_MODEL || DEFAULT_MODEL);

  const buildPayload = (withThinking) => {
    if (!withThinking || !thinkingLevel) return body;
    return {
      ...body,
      generationConfig: {
        ...(body.generationConfig || {}),
        thinkingConfig: { thinkingLevel }
      }
    };
  };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(Boolean(thinkingLevel))),
      signal: AbortSignal.timeout(55000)
    });
  } catch (err) {
    const outErr = new Error(
      err?.name === 'TimeoutError'
        ? 'Gemini request timed out. Try again or switch to Gemini Helium.'
        : `Network error calling Gemini API: ${redactSecrets(err?.message, env)}`
    );
    outErr.statusCode = 504;
    throw outErr;
  }
  let data = await res.json().catch(() => null);

  // Gracefully retry once without thinkingConfig if a model variant rejects it
  if (!res.ok && thinkingLevel && res.status === 400 && /thinking/i.test(data?.error?.message || '')) {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(false)),
      signal: AbortSignal.timeout(55000)
    });
    data = await res.json().catch(() => null);
  }

  if (!res.ok) {
    const rawMsg = data?.error?.message || `Gemini API returned ${res.status}`;
    const err = new Error(redactSecrets(rawMsg, env));
    err.statusCode = res.status === 429 ? 429 : (res.status === 401 || res.status === 403 ? 401 : 502);
    throw err;
  }
  const candidate = data?.candidates?.[0];
  if (!candidate) {
    const reason = data?.promptFeedback?.blockReason || 'No candidate returned';
    const err = new Error(`Gemini did not return an analysis (${reason}).`);
    err.statusCode = 502;
    throw err;
  }
  return { candidate, model: safeModel };
}

const VISUAL_SCHEMA = {
  type: 'OBJECT',
  properties: {
    detectedTitle: { type: 'STRING' },
    detectedYear: { type: 'STRING' },
    detectedType: { type: 'STRING' },
    confidence: { type: 'STRING' },
    sceneSummary: { type: 'STRING' },
    colors: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          hex: { type: 'STRING' },
          percentage: { type: 'NUMBER' },
          role: { type: 'STRING' }
        },
        required: ['name', 'hex', 'percentage', 'role']
      }
    },
    colorHarmony: {
      type: 'OBJECT',
      properties: { type: { type: 'STRING' }, explanation: { type: 'STRING' } },
      required: ['type', 'explanation']
    },
    composition: {
      type: 'OBJECT',
      properties: {
        style: { type: 'STRING' },
        techniques: { type: 'ARRAY', items: { type: 'STRING' } },
        framing: { type: 'STRING' },
        aspectRatioEstimate: { type: 'STRING' },
        depthLayers: { type: 'ARRAY', items: { type: 'STRING' } },
        focalPoint: {
          type: 'OBJECT',
          properties: { x: { type: 'NUMBER' }, y: { type: 'NUMBER' }, description: { type: 'STRING' } },
          required: ['x', 'y', 'description']
        },
        note: { type: 'STRING' }
      },
      required: ['style', 'techniques', 'framing', 'aspectRatioEstimate', 'depthLayers', 'focalPoint', 'note']
    },
    lighting: {
      type: 'OBJECT',
      properties: {
        style: { type: 'STRING' },
        mood: { type: 'STRING' },
        keyDirection: { type: 'STRING' },
        contrastRatio: { type: 'STRING' },
        colorTemperature: { type: 'STRING' },
        quality: { type: 'STRING' },
        practicalSources: { type: 'ARRAY', items: { type: 'STRING' } },
        note: { type: 'STRING' }
      },
      required: ['style', 'mood', 'keyDirection', 'contrastRatio', 'colorTemperature', 'quality', 'practicalSources', 'note']
    },
    lensSpecs: {
      type: 'OBJECT',
      properties: {
        focalLengthEstimate: { type: 'STRING' },
        apertureEstimate: { type: 'STRING' },
        depthOfField: { type: 'STRING' },
        shotScale: { type: 'STRING' },
        cameraAngle: { type: 'STRING' },
        cameraMovementCues: { type: 'STRING' },
        filmLookEstimate: { type: 'STRING' },
        note: { type: 'STRING' }
      },
      required: ['focalLengthEstimate', 'apertureEstimate', 'depthOfField', 'shotScale', 'cameraAngle', 'cameraMovementCues', 'filmLookEstimate', 'note']
    }
  },
  required: ['detectedTitle', 'detectedYear', 'detectedType', 'confidence', 'sceneSummary', 'colors', 'colorHarmony', 'composition', 'lighting', 'lensSpecs']
};

export default {
  async fetch(request, env, ctx) {
    const cors = getCorsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const reqUrl = new URL(request.url);
    const pathname = reqUrl.pathname;

    try {
      // --- Health ---
      if (request.method === 'GET' && pathname === '/api/health') {
        return jsonResponse({
          ok: true,
          service: 'cinespace-proxy',
          githubDb: hasGithubDb(env),
          hasGeminiKey: Boolean(String(env?.GEMINI_API_KEY || '').trim())
        }, 200, cors);
      }

      // --- Image proxy ---
      if (request.method === 'GET' && pathname === '/api/image') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const imgRes = await handleImageProxy(reqUrl.searchParams.get('url') || '');
        const headers = new Headers(imgRes.headers);
        for (const [k, v] of Object.entries(cors)) headers.set(k, v);
        return new Response(imgRes.body, { status: imgRes.status, headers });
      }

      // --- Search ---
      if (request.method === 'GET' && pathname === '/api/search') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const q = reqUrl.searchParams.get('q') || '';
        const results = await searchTitles(q);
        return jsonResponse({ query: q, results }, 200, cors);
      }

      // --- Title core / enrich / season reviews ---
      const titleMatch = pathname.match(/^\/api\/title\/(movie|series)\/(tt\d+)$/);
      if (request.method === 'GET' && titleMatch) {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const details = await getTitleCore(titleMatch[1], titleMatch[2]);
        return jsonResponse(details, 200, cors);
      }

      const enrichMatch = pathname.match(/^\/api\/title\/(movie|series)\/(tt\d+)\/enrich$/);
      if (request.method === 'GET' && enrichMatch) {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const titleHint = reqUrl.searchParams.get('title') || '';
        const yearHint = reqUrl.searchParams.get('year') || '';
        const details = await enrichTitleDetails(enrichMatch[1], enrichMatch[2], titleHint, yearHint);
        return jsonResponse(details, 200, cors);
      }

      const seasonReviewsMatch = pathname.match(/^\/api\/title\/series\/(tt\d+)\/reviews$/);
      if (request.method === 'GET' && seasonReviewsMatch) {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const titleHint = reqUrl.searchParams.get('title') || '';
        const season = reqUrl.searchParams.get('season');
        const reviews = await getSeriesSeasonReviews(seasonReviewsMatch[1], titleHint, season);
        return jsonResponse({ reviews }, 200, cors);
      }

      // --- Watchlist (GitHub DB) ---
      if (request.method === 'GET' && pathname === '/api/watchlist') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const raw = await readJsonFile(env, WATCHLIST_FILE, { version: 1, updatedAt: null, items: {} });
        return jsonResponse(normalizeWatchlist(raw), 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/watchlist/toggle') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const imdbId = String(body?.imdbId || '').trim();
        if (!imdbId) {
          return jsonResponse({ error: 'imdbId is required' }, 400, cors);
        }

        let inWatchlist = false;
        let toggledItem = null;
        const nextWatchlist = await updateJsonFile(
          env,
          WATCHLIST_FILE,
          { version: 1, updatedAt: null, items: {} },
          (curr) => {
            const store = normalizeWatchlist(curr);
            if (store.items[imdbId]) {
              toggledItem = store.items[imdbId];
              delete store.items[imdbId];
              inWatchlist = false;
            } else {
              const entry = {
                imdbId,
                type: body?.type === 'series' ? 'series' : 'movie',
                title: String(body?.title || imdbId).slice(0, 200),
                year: String(body?.year || '').slice(0, 12),
                poster: String(body?.poster || '').slice(0, 500),
                addedAt: new Date().toISOString()
              };
              store.items[imdbId] = entry;
              toggledItem = entry;
              inWatchlist = true;
            }
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `watchlist: toggle ${imdbId}`
        );

        return jsonResponse({
          inWatchlist,
          item: toggledItem,
          count: Object.keys(nextWatchlist.items).length,
          watchlist: nextWatchlist
        }, 200, cors);
      }

      const delWatchlistMatch = pathname.match(/^\/api\/watchlist\/([^/]+)$/);
      if (request.method === 'DELETE' && delWatchlistMatch) {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const imdbId = decodeURIComponent(delWatchlistMatch[1]);
        const nextWatchlist = await updateJsonFile(
          env,
          WATCHLIST_FILE,
          { version: 1, updatedAt: null, items: {} },
          (curr) => {
            const store = normalizeWatchlist(curr);
            delete store.items[imdbId];
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `watchlist: remove ${imdbId}`
        );
        return jsonResponse({
          ok: true,
          count: Object.keys(nextWatchlist.items).length,
          watchlist: nextWatchlist
        }, 200, cors);
      }

      // --- Recently viewed history (GitHub DB) ---
      if (request.method === 'GET' && pathname === '/api/history') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const raw = await readJsonFile(env, HISTORY_FILE, { version: 1, updatedAt: null, items: [] });
        return jsonResponse(normalizeHistory(raw), 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/history') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const imdbId = String(body?.imdbId || '').trim();
        const title = String(body?.title || '').trim();
        if (!imdbId || !title) {
          return jsonResponse({ error: 'imdbId and title are required' }, 400, cors);
        }
        const nextHistory = await updateJsonFile(
          env,
          HISTORY_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeHistory(curr);
            const entry = {
              imdbId,
              type: body?.type === 'series' ? 'series' : 'movie',
              title: title.slice(0, 200),
              year: String(body?.year || '').slice(0, 12),
              poster: String(body?.poster || '').slice(0, 500),
              viewedAt: new Date().toISOString()
            };
            store.items = [entry, ...store.items.filter((h) => h && h.imdbId !== imdbId)].slice(0, MAX_HISTORY_ITEMS);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `history: view ${imdbId}`
        );
        return jsonResponse({ items: nextHistory.items }, 200, cors);
      }

      if (request.method === 'DELETE' && pathname === '/api/history') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        await updateJsonFile(
          env,
          HISTORY_FILE,
          { version: 1, updatedAt: null, items: [] },
          () => ({ version: 1, updatedAt: new Date().toISOString(), items: [] }),
          'history: clear all'
        );
        return jsonResponse({ ok: true, items: [] }, 200, cors);
      }

      const delHistoryMatch = pathname.match(/^\/api\/history\/([^/]+)$/);
      if (request.method === 'DELETE' && delHistoryMatch) {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const imdbId = decodeURIComponent(delHistoryMatch[1]);
        const nextHistory = await updateJsonFile(
          env,
          HISTORY_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeHistory(curr);
            store.items = store.items.filter((h) => h && h.imdbId !== imdbId);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `history: remove ${imdbId}`
        );
        return jsonResponse({ ok: true, items: nextHistory.items }, 200, cors);
      }

      // --- Frames config & GitHub-backed saved frames ---
      if (request.method === 'GET' && pathname === '/api/frames/config') {
        return jsonResponse({
          hasKey: Boolean(String(env?.GEMINI_API_KEY || '').trim()),
          keySource: 'worker',
          model: env?.DEFAULT_MODEL || DEFAULT_MODEL,
          models: AVAILABLE_MODELS
        }, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/frames') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const raw = await readJsonFile(env, FRAMES_FILE, { version: 1, updatedAt: null, items: [] });
        return jsonResponse({ items: normalizeFramesStore(raw).items }, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/frames') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const rec = await readJsonBody(request);
        const id = rec?.id && typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim().slice(0, 80)
          : `fa_${Date.now()}_${randomHex(3)}`;

        const entry = {
          id,
          createdAt: new Date().toISOString(),
          imdbId: rec?.imdbId ? String(rec.imdbId).slice(0, 32) : null,
          title: String(rec?.title || rec?.narrative?.identifiedTitle || rec?.visual?.detectedTitle || 'Untitled Frame').slice(0, 200),
          year: String(rec?.year || rec?.narrative?.identifiedYear || rec?.visual?.detectedYear || '').slice(0, 12),
          type: String(rec?.type || rec?.narrative?.identifiedType || rec?.visual?.detectedType || '').slice(0, 20),
          thumbnail: typeof rec?.thumbnail === 'string' && rec.thumbnail.startsWith('data:image/')
            ? rec.thumbnail.slice(0, MAX_THUMBNAIL_CHARS)
            : '',
          visual: isPlainObject(rec?.visual) ? rec.visual : null,
          narrative: isPlainObject(rec?.narrative) ? rec.narrative : null
        };

        const nextFrames = await updateJsonFile(
          env,
          FRAMES_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeFramesStore(curr);
            store.items = [entry, ...store.items.filter((item) => item && item.id !== id)].slice(0, MAX_SAVED_FRAMES);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `frames: save ${id}`
        );

        return jsonResponse({ item: entry, count: nextFrames.items.length }, 200, cors);
      }

      const delFrameMatch = pathname.match(/^\/api\/frames\/([^/]+)$/);
      if (request.method === 'DELETE' && delFrameMatch) {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const id = decodeURIComponent(delFrameMatch[1]);
        const nextFrames = await updateJsonFile(
          env,
          FRAMES_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeFramesStore(curr);
            store.items = store.items.filter((item) => item && item.id !== id);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `frames: delete ${id}`
        );
        return jsonResponse({ ok: true, count: nextFrames.items.length }, 200, cors);
      }

      // --- Gemini frame analysis ---
      if (request.method === 'POST' && pathname === '/api/frames/analyze/visual') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a few minutes and try again.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const img = normalizeImage(body.imageBase64, body.mimeType);
        const hintLines = [];
        if (body.titleHint) hintLines.push(`User-provided title hint: "${body.titleHint}"`);
        if (body.yearHint) hintLines.push(`Year hint: ${body.yearHint}`);
        if (body.typeHint) hintLines.push(`Media type hint: ${body.typeHint}`);

        const prompt = [
          'You are a friendly film analyst writing for a casual movie fan / beginner.',
          'Analyze this movie or TV show frame strictly from what is visible.',
          hintLines.length ? hintLines.join('\n') : 'No title provided; detect it if recognizable or use "Unknown".',
          'CRITICAL STYLE RULES: Short, scannable, beginner-friendly UI labels — NEVER paragraphs, NEVER think out loud.',
          '- colors: 5 to 6 prominent colors ordered by share. Short 2-word names, exact #RRGGBB hex WITH leading "#" matching the actual pixels (never repeat the same hex), integer percentage summing near 100, role ("dominant", "secondary", "accent", "shadow", "highlight").',
          '- colorHarmony: type + 1 short plain-English sentence (max 16 words).',
          '- composition: style (2-4 words), techniques (2-4 short pills), framing (max 10 words), aspectRatioEstimate, depthLayers (3 short chips FG/MG/BG), focalPoint (x, y, max 6 words), note (max 15 words).',
          '- lighting: style (2-4 words), mood (2 WORDS MAX), keyDirection (2-4 words), contrastRatio (e.g. "High (8:1)"), colorTemperature (e.g. "Warm 3200K + Cool 6500K"), quality (2-4 words), practicalSources (2-3 short tags), note (max 15 words).',
          '- lensSpecs: focalLengthEstimate (e.g. "35–50mm"), apertureEstimate (e.g. "f/2.0–2.8"), depthOfField (1-3 words), shotScale (1-3 words), cameraAngle (1-2 words), cameraMovementCues (2-3 words), filmLookEstimate (2-3 words), note (max 14 words).'
        ].join('\n');

        const thinkingLevel = resolveThinkingLevel(body.thinkingLevel, 'minimal');
        const { candidate, model } = await callGemini(env, body.modelOverride, {
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 2500, responseMimeType: 'application/json', responseSchema: VISUAL_SCHEMA }
        }, thinkingLevel);

        const parsed = extractJsonObject(extractText(candidate));
        if (!parsed) return jsonResponse({ error: 'Could not parse visual analysis JSON.' }, 502, cors);

        const visual = {
          model,
          detectedTitle: String(parsed.detectedTitle || body.titleHint || 'Unknown').trim(),
          detectedYear: String(parsed.detectedYear || body.yearHint || '').trim(),
          detectedType: String(parsed.detectedType || body.typeHint || 'unknown').toLowerCase(),
          confidence: String(parsed.confidence || 'medium').toLowerCase(),
          sceneSummary: String(parsed.sceneSummary || '').trim(),
          colors: (Array.isArray(parsed.colors) ? parsed.colors : []).slice(0, 6).map((c) => ({
            name: String(c?.name || 'Color').trim(),
            hex: sanitizeHex(c?.hex),
            percentage: Math.round(clamp(c?.percentage, 1, 100, 15)),
            role: String(c?.role || 'accent').trim().toLowerCase()
          })),
          colorHarmony: {
            type: String(parsed.colorHarmony?.type || 'Neutral + Accent').trim(),
            explanation: String(parsed.colorHarmony?.explanation || '').trim()
          },
          composition: {
            style: String(parsed.composition?.style || '').trim(),
            techniques: Array.isArray(parsed.composition?.techniques) ? parsed.composition.techniques.map(String).slice(0, 5) : [],
            framing: String(parsed.composition?.framing || '').trim(),
            aspectRatioEstimate: String(parsed.composition?.aspectRatioEstimate || '').trim(),
            depthLayers: Array.isArray(parsed.composition?.depthLayers) ? parsed.composition.depthLayers.map(String).slice(0, 4) : [],
            focalPoint: {
              x: Math.round(clamp(parsed.composition?.focalPoint?.x, 4, 96, 50)),
              y: Math.round(clamp(parsed.composition?.focalPoint?.y, 4, 96, 50)),
              description: String(parsed.composition?.focalPoint?.description || '').trim()
            },
            note: String(parsed.composition?.note || '').trim()
          },
          lighting: {
            style: String(parsed.lighting?.style || '').trim(),
            mood: String(parsed.lighting?.mood || '').trim(),
            keyDirection: String(parsed.lighting?.keyDirection || '').trim(),
            contrastRatio: String(parsed.lighting?.contrastRatio || '').trim(),
            colorTemperature: String(parsed.lighting?.colorTemperature || '').trim(),
            quality: String(parsed.lighting?.quality || '').trim(),
            practicalSources: Array.isArray(parsed.lighting?.practicalSources) ? parsed.lighting.practicalSources.map(String).slice(0, 5) : [],
            note: String(parsed.lighting?.note || '').trim()
          },
          lensSpecs: {
            focalLengthEstimate: String(parsed.lensSpecs?.focalLengthEstimate || '').trim(),
            apertureEstimate: String(parsed.lensSpecs?.apertureEstimate || '').trim(),
            depthOfField: String(parsed.lensSpecs?.depthOfField || '').trim(),
            shotScale: String(parsed.lensSpecs?.shotScale || '').trim(),
            cameraAngle: String(parsed.lensSpecs?.cameraAngle || '').trim(),
            cameraMovementCues: String(parsed.lensSpecs?.cameraMovementCues || '').trim(),
            filmLookEstimate: String(parsed.lensSpecs?.filmLookEstimate || '').trim(),
            note: String(parsed.lensSpecs?.note || '').trim()
          }
        };
        return jsonResponse({ visual }, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/frames/analyze/narrative') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a few minutes and try again.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const img = normalizeImage(body.imageBase64, body.mimeType);
        const targetLabel = [body.titleHint, body.yearHint ? `(${body.yearHint})` : ''].filter(Boolean).join(' ').trim();
        const prompt = [
          'You are a film historian and story analyst with Google Search access.',
          'Use Google Search to ground your answer in real, verifiable information about the movie or TV show depicted in this frame.',
          targetLabel ? `Target title: ${targetLabel}${body.typeHint ? ` [${body.typeHint}]` : ''}` : 'Identify the movie or TV show from the frame and verify with Google Search.',
          body.directorHint ? `Director/creator hint: ${body.directorHint}` : '',
          body.visualSummary ? `Visual description of the frame: ${body.visualSummary}` : '',
          'Return ONLY raw valid JSON (NO markdown code fences, NO prose outside JSON) with:',
          'identifiedTitle, identifiedYear, identifiedType, episodeOrTimestamp, sceneContext (2-3 short sentences), spoilerText (1-2 short sentences), narrativeSignificance (1-2 short sentences), plainEnglishTakeaway (1 short sentence), pacingLabel (2-3 words), emotionalTone (2-3 words), currentFramePositionPct (0-100 accurate to where this scene sits in the episode/movie), characters (max 8 [{name, actor, roleInScene, arcNote, isSpoiler}]), storyBeats (5-7 ordered [{label, positionPct, tension, description, isCurrentFrame, isSpoiler}]), tensionCurve (10-12 points spanning 0-100 [{positionPct, tension, phase, label}]).',
          'Mark EXACTLY ONE storyBeat with "isCurrentFrame": true matching currentFramePositionPct.',
          'Keep every string concise and beginner-friendly. Do NOT invent URLs inside JSON.'
        ].filter(Boolean).join('\n');

        const thinkingLevel = resolveThinkingLevel(body.thinkingLevel, 'low');
        const { candidate, model } = await callGemini(env, body.modelOverride, {
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 4096 }
        }, thinkingLevel);

        const text = extractText(candidate);
        const parsed = extractJsonObject(text);
        const citations = extractCitations(candidate);
        const searchQueries = Array.isArray(candidate?.groundingMetadata?.webSearchQueries)
          ? candidate.groundingMetadata.webSearchQueries.slice(0, 5)
          : [];

        if (!parsed) {
          return jsonResponse({
            narrative: {
              model,
              identifiedTitle: String(body.titleHint || 'Unknown').trim(),
              identifiedYear: String(body.yearHint || '').trim(),
              identifiedType: String(body.typeHint || 'unknown').toLowerCase(),
              episodeOrTimestamp: '',
              sceneContext: text.slice(0, 600) || 'Unable to retrieve structured narrative context for this frame.',
              spoilerText: '',
              narrativeSignificance: '',
              plainEnglishTakeaway: '',
              pacingLabel: '',
              emotionalTone: '',
              currentFramePositionPct: 50,
              characters: [],
              storyBeats: [],
              tensionCurve: [],
              citations,
              searchQueries
            }
          }, 200, cors);
        }

        const beats = (Array.isArray(parsed.storyBeats) ? parsed.storyBeats : [])
          .map((b) => ({
            label: String(b?.label || 'Story Beat').trim(),
            positionPct: Math.round(clamp(b?.positionPct, 0, 100, 50)),
            tension: Math.round(clamp(b?.tension, 0, 100, 50)),
            description: String(b?.description || '').trim(),
            isCurrentFrame: Boolean(b?.isCurrentFrame),
            isSpoiler: Boolean(b?.isSpoiler)
          }))
          .sort((a, b) => a.positionPct - b.positionPct);

        const framePos = Math.round(clamp(
          parsed.currentFramePositionPct,
          0,
          100,
          beats.find((b) => b.isCurrentFrame)?.positionPct ?? 50
        ));

        if (beats.length && !beats.some((b) => b.isCurrentFrame)) {
          let closestIdx = 0;
          let bestDist = Infinity;
          beats.forEach((b, i) => {
            const d = Math.abs(b.positionPct - framePos);
            if (d < bestDist) {
              bestDist = d;
              closestIdx = i;
            }
          });
          beats[closestIdx].isCurrentFrame = true;
        }

        const narrative = {
          model,
          identifiedTitle: String(parsed.identifiedTitle || body.titleHint || 'Unknown').trim(),
          identifiedYear: String(parsed.identifiedYear || body.yearHint || '').trim(),
          identifiedType: String(parsed.identifiedType || body.typeHint || 'unknown').toLowerCase(),
          episodeOrTimestamp: String(parsed.episodeOrTimestamp || '').trim(),
          sceneContext: String(parsed.sceneContext || text.slice(0, 500)).trim(),
          spoilerText: String(parsed.spoilerText || '').trim(),
          narrativeSignificance: String(parsed.narrativeSignificance || '').trim(),
          plainEnglishTakeaway: String(parsed.plainEnglishTakeaway || '').trim(),
          pacingLabel: String(parsed.pacingLabel || '').trim(),
          emotionalTone: String(parsed.emotionalTone || '').trim(),
          currentFramePositionPct: framePos,
          characters: (Array.isArray(parsed.characters) ? parsed.characters : []).slice(0, 8).map((c) => ({
            name: String(c?.name || 'Unknown').trim(),
            actor: String(c?.actor || '').trim(),
            roleInScene: String(c?.roleInScene || '').trim(),
            arcNote: String(c?.arcNote || '').trim(),
            isSpoiler: Boolean(c?.isSpoiler)
          })),
          storyBeats: beats,
          tensionCurve: (Array.isArray(parsed.tensionCurve) ? parsed.tensionCurve : [])
            .map((p) => ({
              positionPct: Math.round(clamp(p?.positionPct, 0, 100, 0)),
              tension: Math.round(clamp(p?.tension, 0, 100, 50)),
              phase: String(p?.phase || '').trim(),
              label: String(p?.label || '').trim()
            }))
            .sort((a, b) => a.positionPct - b.positionPct),
          citations,
          searchQueries
        };
        return jsonResponse({ narrative }, 200, cors);
      }

      // --- Online zero-key Subtitles ---
      if (request.method === 'GET' && pathname === '/api/subs/languages') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        return jsonResponse({ languages: getLanguages() }, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/subs/search') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const result = await searchSubtitles({
          query: body?.query,
          override: body?.override,
          language: body?.language
        });
        return jsonResponse(result, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/subs/search-stream') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();

        const ctrl = new AbortController();
        if (request.signal) {
          request.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        }

        let writeChain = Promise.resolve();
        const writeEvent = (ev) => {
          if (ctrl.signal.aborted) return writeChain;
          writeChain = writeChain.then(async () => {
            if (ctrl.signal.aborted) return;
            try {
              await writer.write(encoder.encode(`${JSON.stringify(ev)}\n`));
            } catch {
              ctrl.abort();
            }
          });
          return writeChain;
        };

        (async () => {
          let sawDone = false;
          try {
            const finalResult = await searchSubtitlesStream({
              query: body?.query,
              override: body?.override,
              language: body?.language,
              signal: ctrl.signal,
              onEvent: (ev) => {
                if (ev && ev.type === 'done') sawDone = true;
                return writeEvent(ev);
              }
            });
            if (!sawDone && !ctrl.signal.aborted) {
              await writeEvent({ type: 'done', ...(finalResult || {}) });
            }
          } catch (err) {
            if (!ctrl.signal.aborted) {
              await writeEvent({
                type: 'error',
                error: redactSecrets(err?.message || 'Subtitle search failed', env)
              });
            }
          } finally {
            await writeChain;
            try { await writer.close(); } catch { /* already closed */ }
          }
        })();

        return new Response(readable, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            ...cors
          }
        });
      }

      if (request.method === 'POST' && pathname === '/api/subs/preview') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const result = await previewSubtitle({
          item: body?.item,
          season: body?.season,
          episode: body?.episode
        });
        return jsonResponse(result, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/subs/download') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const payload = await downloadSubtitlePayload({
          item: body?.item,
          title: body?.title,
          year: body?.year,
          season: body?.season,
          episode: body?.episode,
          language: body?.language
        });
        const cleanName = sanitizeDownloadFilename(payload?.filename);
        const content = payload?.bytes ?? '';
        return new Response(content, {
          status: 200,
          headers: {
            'Content-Type': payload?.contentType || 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="${cleanName}"`,
            'Cache-Control': 'no-store',
            ...cors
          }
        });
      }

      // --- PYQ Vault Gemini Value-Addition (VA) Pills + 3-Layer D1 RSI ---
      if (request.method === 'GET' && pathname === '/api/pyq/config') {
        return jsonResponse({
          ok: true,
          service: 'pyq-vault-gemini',
          hasGeminiKey: Boolean(String(env?.GEMINI_API_KEY || '').trim()),
          hasRsiDb: Boolean(env?.PYQ_DB),
          defaultModel: 'gemini-helium',
          defaultThinkingLevel: 'low',
          streaming: true,
          multimodalImage: true,
          availableModels: AVAILABLE_MODELS,
          promptVersion: PYQ_PROMPT_VERSION,
          pillCount: 6,
          instructionRules: [
            '6-pill toolkit: 2 Intro (I) · 2 Stat (S) · 2 Way Forward (W)',
            'Model: Gemini Helium (Low default / Med optional · live streaming)',
            '3-layer RSI: D1 FTS5 memory bank · dynamic liked few-shots · auto-distilled Taste Playbook',
            'Ephemeral image/screenshot input: never saved to D1 or disk'
          ]
        }, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/pyq/rsi/inspect') {
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const state = await inspectRsiState(env.PYQ_DB);
        return jsonResponse(state, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/pyq/rsi/export') {
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const dump = await exportRsiDataset(env.PYQ_DB);
        return new Response(JSON.stringify(dump, null, 2), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="pyq_vault_rsi_dataset.json"',
            'Cache-Control': 'no-store',
            ...cors
          }
        });
      }

      if (request.method === 'POST' && pathname === '/api/pyq/feedback') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const body = await readJsonBody(request);
        const pillId = String(body?.pillId || '').trim();
        const status = String(body?.status || 'neutral').trim().toLowerCase();
        if (!pillId || !['liked', 'neutral', 'disliked'].includes(status)) {
          return jsonResponse({ error: 'Valid pillId and status (liked|neutral|disliked) required.' }, 400, cors);
        }
        const res = await recordPillFeedback(env.PYQ_DB, pillId, status);
        if (res.notFound) {
          return jsonResponse({ ok: false, error: 'Pill not found.' }, 404, cors);
        }
        if (res.shouldDistill && ctx?.waitUntil) {
          ctx.waitUntil(
            distillTastePlaybook(env, env.PYQ_DB, callGemini).catch(() => {})
          );
        }
        return jsonResponse(res, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/pyq/session-close') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const body = await readJsonBody(request);
        const ids = Array.isArray(body?.unlikedPillIds) ? body.unlikedPillIds : [];
        const res = await recordSessionCloseDislikes(env.PYQ_DB, ids);
        return jsonResponse(res, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/pyq/va-pills-stream') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Gemini rate limit reached. Please wait a few minutes.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const query = String(body?.query || '').trim();
        const hasImage = Boolean(body?.imageBase64 && String(body.imageBase64).trim().length > 64);
        if (!hasImage && query.length < 2) {
          return jsonResponse({ error: 'Enter a topic/question or attach an image.' }, 400, cors);
        }

        let img = null;
        if (hasImage) {
          img = normalizeImage(body.imageBase64, body?.imageMimeType);
          if (img.data.length > 3500000) {
            return jsonResponse({ error: 'Image too large. Please attach a smaller screenshot.' }, 413, cors);
          }
        }

        const scope = String(body?.paperHint || 'AUTO').trim().toUpperCase();
        const mode = ['auto', 'levelup', 'fresh'].includes(String(body?.mode || 'auto').toLowerCase())
          ? String(body?.mode || 'auto').toLowerCase()
          : 'auto';
        const useWebSearch = Boolean(body?.useWebSearch);
        const normQuery = query.length >= 2 ? normalizeQuery(query, scope) : '';

        // 1. Exact-match instant D1 hit (<100ms) for text-only auto searches
        if (env?.PYQ_DB && mode === 'auto' && !useWebSearch && !hasImage && normQuery) {
          const hit = await getExactTopicSet(env.PYQ_DB, normQuery).catch(() => null);
          if (hit && hit.pills.length) {
            const payload = JSON.stringify({
              type: 'cache_hit',
              topic: {
                id: hit.topic.id,
                query: hit.topic.display_query,
                scope: hit.topic.scope,
                version: Number(hit.topic.version || 1),
                hitCount: Number(hit.topic.hit_count || 1)
              },
              pills: hit.pills,
              model: 'gemini-helium',
              promptVersion: PYQ_PROMPT_VERSION
            }) + '\n';
            return new Response(payload, {
              status: 200,
              headers: {
                'Content-Type': 'application/x-ndjson; charset=utf-8',
                'Cache-Control': 'no-store',
                ...cors
              }
            });
          }
        }

        const apiKey = String(env?.GEMINI_API_KEY || '').trim();
        if (!apiKey) {
          return jsonResponse({ error: 'GEMINI_API_KEY secret is not configured.' }, 500, cors);
        }

        // 2. Selective Level-Up resolution (keep liked pills locked, upgrade only unliked slots)
        let existingTopic = null;
        let lockedPills = [];
        let weakPills = [];
        let neededSlots = SLOT_SPEC;
        let nextVersion = 1;
        let isLevelUpRun = false;

        if (env?.PYQ_DB && mode === 'levelup' && normQuery) {
          const current = await getExactTopicSet(env.PYQ_DB, normQuery, { bumpHit: false }).catch(() => null);
          if (current && current.pills.length) {
            existingTopic = current.topic;
            nextVersion = Number(current.topic.version || 1) + 1;
            const reqLocked = new Set(
              (Array.isArray(body?.lockedPillIds) ? body.lockedPillIds : []).map((x) => String(x || '').trim())
            );
            lockedPills = current.pills.filter((p) => reqLocked.has(p.id) || p.status === 'liked');
            const lockedSlotSet = new Set(lockedPills.map((p) => Number(p.slot_idx)));
            weakPills = current.pills.filter((p) => !lockedSlotSet.has(Number(p.slot_idx)));
            neededSlots = SLOT_SPEC.filter((s) => !lockedSlotSet.has(s.slot));

            if (neededSlots.length === 0) {
              const payload = JSON.stringify({
                type: 'cache_hit',
                topic: {
                  id: current.topic.id,
                  query: current.topic.display_query,
                  scope: current.topic.scope,
                  version: Number(current.topic.version || 1),
                  hitCount: Number(current.topic.hit_count || 1)
                },
                pills: current.pills,
                model: 'gemini-helium',
                promptVersion: PYQ_PROMPT_VERSION
              }) + '\n';
              return new Response(payload, {
                status: 200,
                headers: {
                  'Content-Type': 'application/x-ndjson; charset=utf-8',
                  'Cache-Control': 'no-store',
                  ...cors
                }
              });
            }
            isLevelUpRun = true;
          }
        } else if (env?.PYQ_DB && normQuery) {
          const current = await getExactTopicSet(env.PYQ_DB, normQuery, { bumpHit: false }).catch(() => null);
          if (current) {
            existingTopic = current.topic;
            nextVersion = Number(current.topic.version || 1) + 1;
          }
        }

        // 3. Retrieve 3-layer RSI context (<5ms from D1 FTS5)
        const rsiContext = env?.PYQ_DB
          ? await retrieveRsiContext(env.PYQ_DB, query, existingTopic?.id || null).catch(() => null)
          : null;

        const thinkingLevel = resolveThinkingLevel(body?.thinkingLevel, 'low');
        const requestedModel = String(body?.modelOverride || 'gemini-helium').trim();
        const safeModel = AVAILABLE_MODELS.some((m) => m.id === requestedModel)
          ? requestedModel
          : 'gemini-helium';

        const levelUpSpec = isLevelUpRun ? { neededSlots, lockedPills, weakPills } : null;
        const userPrompt = buildPyqVaPrompt({
          query,
          paperHint: scope,
          infoBankExcerpts: body?.infoBankExcerpts,
          existingPills: body?.existingPills,
          useWebSearch,
          hasImage,
          rsiContext,
          levelUpSpec
        });

        const parts = img
          ? [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: userPrompt }]
          : [{ text: userPrompt }];

        const geminiPayload = {
          systemInstruction: { parts: [{ text: buildSystemInstruction(rsiContext?.playbookText || '') }] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: isLevelUpRun ? 0.42 : 0.3,
            maxOutputTokens: neededSlots.length <= 3 ? 1600 : 2400,
            thinkingConfig: { thinkingLevel }
          },
          ...(useWebSearch ? { tools: [{ google_search: {} }] } : {})
        };

        const streamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
        let upstream = await fetch(streamUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(geminiPayload),
          signal: AbortSignal.timeout(55000)
        });

        if (!upstream.ok && upstream.status === 400) {
          const errText = await upstream.text().catch(() => '');
          if (/thinking/i.test(errText)) {
            delete geminiPayload.generationConfig.thinkingConfig;
            upstream = await fetch(streamUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(geminiPayload),
              signal: AbortSignal.timeout(55000)
            });
          } else {
            return jsonResponse({ error: redactSecrets(errText || `Gemini error ${upstream.status}`, env) }, 502, cors);
          }
        }

        if (!upstream.ok || !upstream.body) {
          const errText = await upstream.text().catch(() => '');
          return jsonResponse({ error: redactSecrets(errText || `Gemini error ${upstream.status}`, env) }, 502, cors);
        }

        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const stream = new ReadableStream({
          async start(controller) {
            const send = (obj) => {
              controller.enqueue(encoder.encode(JSON.stringify(obj) + '\n'));
            };
            send({
              type: 'meta',
              version: nextVersion,
              isLevelUp: isLevelUpRun,
              neededCount: neededSlots.length,
              lockedPills: lockedPills.map((p) => ({ ...p, version: nextVersion, status: 'liked' })),
              playbookVersion: Number(rsiContext?.playbookVersion || 0)
            });

            const reader = upstream.body.getReader();
            let sseBuf = '';
            let textBuf = '';
            const newPills = [];
            let citations = [];
            let searchQueries = [];

            const flushCompleteLines = (final = false) => {
              const lines = textBuf.split(/\r?\n/);
              textBuf = final ? '' : (lines.pop() || '');
              for (const rawLine of lines) {
                const t = rawLine.trim().replace(/^```(?:json|ndjson)?/i, '').replace(/```$/, '').trim();
                if (!t || !t.startsWith('{') || !t.endsWith('}')) continue;
                try {
                  const obj = JSON.parse(t);
                  const targetSlot = neededSlots[newPills.length];
                  if (!targetSlot) continue;
                  const norm = normalizeSinglePill(obj, targetSlot.slot, targetSlot);
                  if (norm) {
                    const fullPill = {
                      id: makePillId(),
                      slot_idx: targetSlot.slot,
                      version: nextVersion,
                      status: 'neutral',
                      ...norm
                    };
                    newPills.push(fullPill);
                    send({ type: 'pill', slotIdx: targetSlot.slot, index: newPills.length - 1, pill: fullPill });
                  }
                } catch { /* wait for valid JSON line */ }
              }
            };

            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                sseBuf += decoder.decode(value, { stream: true });
                const events = sseBuf.split(/\r?\n\r?\n/);
                sseBuf = events.pop() || '';
                for (const ev of events) {
                  for (const line of ev.split(/\r?\n/)) {
                    if (!line.startsWith('data:')) continue;
                    const dataStr = line.slice(5).trim();
                    if (!dataStr || dataStr === '[DONE]') continue;
                    let chunk;
                    try { chunk = JSON.parse(dataStr); } catch { continue; }
                    const cand = chunk?.candidates?.[0];
                    const respParts = cand?.content?.parts;
                    if (Array.isArray(respParts)) {
                      for (const pt of respParts) {
                        if (typeof pt?.text === 'string' && !pt.thought) {
                          textBuf += pt.text;
                        }
                      }
                      flushCompleteLines(false);
                    }
                    if (cand?.groundingMetadata) {
                      const c = extractCitations(cand);
                      if (c.length) citations = c;
                      if (Array.isArray(cand.groundingMetadata.webSearchQueries)) {
                        searchQueries = cand.groundingMetadata.webSearchQueries.slice(0, 4);
                      }
                    }
                  }
                }
              }
              flushCompleteLines(true);

              if (newPills.length === 0) {
                send({ type: 'error', error: 'Gemini did not return valid pills. Please retry.' });
              } else {
                // Persist text pills in D1 in background (0ms added latency; zero image data saved)
                const persistDisplayQuery = query || (newPills[0]?.title ? `Image: ${newPills[0].title}` : 'Image Upgrade');
                const persistNormQuery = normQuery || normalizeQuery(persistDisplayQuery, scope);
                if (env?.PYQ_DB && persistNormQuery) {
                  const savePromise = persistGeneratedRun(env.PYQ_DB, {
                    normQuery: persistNormQuery,
                    displayQuery: persistDisplayQuery,
                    scope,
                    pills: newPills,
                    lockedPills,
                    isLevelUp: isLevelUpRun,
                    model: safeModel,
                    thinkingLevel
                  }).catch(() => {});
                  if (ctx?.waitUntil) ctx.waitUntil(savePromise);
                }

                send({
                  type: 'done',
                  model: safeModel,
                  promptVersion: PYQ_PROMPT_VERSION,
                  version: nextVersion,
                  query: persistDisplayQuery,
                  count: lockedPills.length + newPills.length,
                  citations,
                  searchQueries,
                  generatedAt: new Date().toISOString()
                });
              }
            } catch (err) {
              send({ type: 'error', error: redactSecrets(err?.message || 'Streaming failed', env) });
            } finally {
              controller.close();
            }
          }
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            ...cors
          }
        });
      }

      if (request.method === 'POST' && pathname === '/api/pyq/va-pills') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Gemini rate limit reached. Please wait a few minutes.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const query = String(body?.query || '').trim();
        const hasImage = Boolean(body?.imageBase64 && String(body.imageBase64).trim().length > 64);
        if (!hasImage && query.length < 2) {
          return jsonResponse({ error: 'Enter a topic/question or attach an image.' }, 400, cors);
        }

        let img = null;
        if (hasImage) {
          img = normalizeImage(body.imageBase64, body?.imageMimeType);
          if (img.data.length > 3500000) {
            return jsonResponse({ error: 'Image too large. Please attach a smaller screenshot.' }, 413, cors);
          }
        }

        const scope = String(body?.paperHint || 'AUTO').trim().toUpperCase();
        const mode = String(body?.mode || 'auto').toLowerCase();
        const useWebSearch = Boolean(body?.useWebSearch);
        const normQuery = query.length >= 2 ? normalizeQuery(query, scope) : '';

        if (env?.PYQ_DB && mode === 'auto' && !useWebSearch && !hasImage && normQuery) {
          const hit = await getExactTopicSet(env.PYQ_DB, normQuery).catch(() => null);
          if (hit && hit.pills.length) {
            return jsonResponse({
              ok: true,
              cached: true,
              version: Number(hit.topic.version || 1),
              model: 'gemini-helium',
              promptVersion: PYQ_PROMPT_VERSION,
              pills: hit.pills,
              citations: [],
              searchQueries: [],
              generatedAt: hit.topic.updated_at
            }, 200, cors);
          }
        }

        const rsiContext = env?.PYQ_DB
          ? await retrieveRsiContext(env.PYQ_DB, query, null).catch(() => null)
          : null;

        const thinkingLevel = resolveThinkingLevel(body?.thinkingLevel, 'low');
        const requestedModel = String(body?.modelOverride || 'gemini-helium').trim();
        const userPrompt = buildPyqVaPrompt({
          query,
          paperHint: scope,
          infoBankExcerpts: body?.infoBankExcerpts,
          existingPills: body?.existingPills,
          useWebSearch,
          hasImage,
          rsiContext
        });

        const parts = img
          ? [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: userPrompt }]
          : [{ text: userPrompt }];

        const geminiPayload = {
          systemInstruction: {
            parts: [{ text: buildSystemInstruction(rsiContext?.playbookText || '') }]
          },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 2400
          },
          ...(useWebSearch ? { tools: [{ google_search: {} }] } : {})
        };

        const { candidate, model } = await callGemini(env, requestedModel, geminiPayload, thinkingLevel);
        const text = extractText(candidate);
        const rawPills = parseNdjsonPills(text);
        if (!rawPills.length) {
          return jsonResponse({
            error: 'Gemini did not return valid structured VA pills. Please retry.',
            rawPreview: text.slice(0, 320)
          }, 502, cors);
        }

        const pills = rawPills.map((p, idx) => ({
          id: makePillId(),
          slot_idx: Number.isInteger(p.slot_idx) ? p.slot_idx : idx,
          version: 1,
          status: 'neutral',
          ...p
        }));

        const persistDisplayQuery = query || (pills[0]?.title ? `Image: ${pills[0].title}` : 'Image Upgrade');
        const persistNormQuery = normQuery || normalizeQuery(persistDisplayQuery, scope);
        if (env?.PYQ_DB && persistNormQuery && ctx?.waitUntil) {
          ctx.waitUntil(
            persistGeneratedRun(env.PYQ_DB, {
              normQuery: persistNormQuery,
              displayQuery: persistDisplayQuery,
              scope,
              pills,
              model,
              thinkingLevel
            }).catch(() => {})
          );
        }

        const citations = extractCitations(candidate);
        const searchQueries = Array.isArray(candidate?.groundingMetadata?.webSearchQueries)
          ? candidate.groundingMetadata.webSearchQueries.slice(0, 4)
          : [];
        const result = normalizePyqVaResult(pills, model, citations, searchQueries);
        return jsonResponse({ ok: true, version: 1, ...result }, 200, cors);
      }

      return jsonResponse({ error: 'Not found' }, 404, cors);
    } catch (err) {
      const msg = redactSecrets(err?.message || 'Internal error', env);
      return jsonResponse({ error: msg }, err?.statusCode || 500, cors);
    }
  }
};
