'use strict';

// CineSpace Cloudflare Worker Proxy
// Holds GEMINI_API_KEY strictly as a secret (`wrangler secret put GEMINI_API_KEY`).
// Never commit real API keys to git or wrangler.toml.

const AVAILABLE_MODELS = [
  { id: 'gemini-helium', label: 'Gemini Helium (Fast, default)' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Frontier balanced)' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Deepest reasoning)' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Workhorse)' }
];

const DEFAULT_MODEL = 'gemini-helium';
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_CALLS = 20;
const rateBuckets = new Map();

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const configured = (env.ALLOWED_ORIGIN || 'https://akshitt.github.io').trim();
  const allowed =
    !origin ||
    origin === configured ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

  return {
    'Access-Control-Allow-Origin': allowed ? (origin || configured) : configured,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin'
  };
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

function checkRateLimit(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'anon';
  const now = Date.now();
  const entry = rateBuckets.get(ip);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= RATE_MAX_CALLS) return false;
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

function clamp(n, min, max, fallback = 50) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function extractText(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.filter((p) => typeof p?.text === 'string' && !p.thought).map((p) => p.text).join('\n').trim();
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
  const apiKey = (env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY secret is not configured on the CineSpace proxy.');
    err.statusCode = 500;
    throw err;
  }
  const safeModel = AVAILABLE_MODELS.some((m) => m.id === model)
    ? model
    : (env.DEFAULT_MODEL || DEFAULT_MODEL);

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
  let res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildPayload(Boolean(thinkingLevel)))
  });
  let data = await res.json().catch(() => null);

  // Gracefully retry once without thinkingConfig if a model variant rejects it
  if (!res.ok && thinkingLevel && res.status === 400 && /thinking/i.test(data?.error?.message || '')) {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(false))
    });
    data = await res.json().catch(() => null);
  }

  if (!res.ok) {
    const rawMsg = data?.error?.message || `Gemini API returned ${res.status}`;
    const err = new Error(rawMsg.split(apiKey).join('[redacted]'));
    err.statusCode = res.status === 429 ? 429 : 502;
    throw err;
  }
  const candidate = data?.candidates?.[0];
  if (!candidate) {
    const err = new Error('Gemini returned no analysis candidate.');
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

async function handleSearch(q) {
  const clean = String(q || '').trim();
  if (!clean) return [];
  const firstChar = clean[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'x';
  const url = `https://v3.sg.media-imdb.com/suggestion/${encodeURIComponent(firstChar)}/${encodeURIComponent(clean)}.json`;
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) return [];
  const data = await res.json();
  const excluded = new Set(['videoGame', 'podcastEpisode', 'podcastSeries', 'musicVideo']);
  return (Array.isArray(data.d) ? data.d : [])
    .filter((i) => i && typeof i.id === 'string' && i.id.startsWith('tt') && !excluded.has(i.qid))
    .slice(0, 8)
    .map((i) => ({
      id: i.id,
      title: i.l || 'Untitled',
      year: i.y || (i.yr ? String(i.yr).slice(0, 4) : ''),
      type: (i.qid === 'tvSeries' || i.qid === 'tvMiniSeries' || /series/i.test(i.q || '')) ? 'series' : 'movie',
      cast: i.s || '',
      poster: i.i?.imageUrl || ''
    }));
}

function decodeXml(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDiacritics(s = '') {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function buildSerializdUrl(title, tmdbId) {
  if (!tmdbId) return `https://www.serializd.com/search?q=${encodeURIComponent(title)}`;
  const slug = stripDiacritics(title).replace(/&/g, 'and').replace(/[’']/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug ? `https://www.serializd.com/show/${slug}-${tmdbId}` : `https://www.serializd.com/show/${tmdbId}`;
}

async function fetchWithTimeout(url, headers = {}, timeoutMs = 6000) {
  return fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      ...headers
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
}

function cleanWikiText(str = '') {
  return String(str || '')
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, '$1')
    .replace(/\[\[|\[\[|\]\]/g, '')
    .replace(/\s*\((?:magazine|newspaper|website)\)/gi, '')
    .replace(/'{2,}/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatDateShort(raw = '') {
  const s = cleanWikiText(raw);
  if (!s) return '';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s.slice(0, 12) : d.toISOString().slice(0, 10);
}

function outletFromUrl(urlStr = '') {
  const hostMap = [
    [/theguardian\.com/i, 'The Guardian', '#fbbf24', 100],
    [/rogerebert\.com/i, 'RogerEbert.com', '#ef4444', 100],
    [/nytimes\.com/i, 'The New York Times', '#e5e7eb', 90],
    [/variety\.com/i, 'Variety', '#60a5fa', 88],
    [/hollywoodreporter\.com/i, 'The Hollywood Reporter', '#f87171', 86],
    [/indiewire\.com/i, 'IndieWire', '#34d399', 84],
    [/rollingstone\.com/i, 'Rolling Stone', '#fb7185', 82],
    [/avclub\.com/i, 'The A.V. Club', '#38bdf8', 80],
    [/vulture\.com/i, 'Vulture', '#facc15', 78],
    [/ew\.com/i, 'Entertainment Weekly', '#f472b6', 76],
    [/empireonline\.com/i, 'Empire', '#f59e0b', 74],
    [/collider\.com/i, 'Collider', '#a78bfa', 72],
    [/ign\.com/i, 'IGN', '#ef4444', 70],
    [/theatlantic\.com/i, 'The Atlantic', '#fbbf24', 68],
    [/newyorker\.com/i, 'The New Yorker', '#e2e8f0', 68],
    [/bbc\./i, 'BBC', '#e2e8f0', 66],
    [/latimes\.com/i, 'Los Angeles Times', '#cbd5e1', 64],
    [/washingtonpost\.com/i, 'The Washington Post', '#cbd5e1', 64],
    [/sfchronicle\.com/i, 'San Francisco Chronicle', '#93c5fd', 60]
  ];
  for (const [re, name, accent, score] of hostMap) {
    if (re.test(urlStr)) return { name, accent, score };
  }
  return null;
}

function extractWikipediaReviews(wikitext) {
  const refs = [...wikitext.matchAll(/\{\{cite (?:web|news|magazine)([\s\S]*?)\}\}/gi)].map((m) => m[1]);
  const candidates = [];
  const seenUrls = new Set();

  for (const rv of refs) {
    const url = (rv.match(/\|\s*url\s*=\s*([^\s|\n}]+)/i) || [])[1]?.trim();
    const rawTitle = (rv.match(/\|\s*title\s*=\s*([^|\n}]+)/i) || [])[1]?.trim();
    if (!url || !rawTitle || !/^https?:\/\//i.test(url)) continue;
    if (/metacritic\.com|rottentomatoes\.com|imdb\.com|wikipedia\.org|archive\.org/i.test(url)) continue;
    if (!/review/i.test(rawTitle)) continue;

    const mapped = outletFromUrl(url);
    if (!mapped) continue; // Only allow trusted major outlets (never random blogs like WckD Reviews)

    const key = url.toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);

    const titleClean = cleanWikiText(rawTitle);
    const dateRaw = (rv.match(/\|\s*date\s*=\s*([^|\n}]+)/i) || [])[1]?.trim() || '';

    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { host = ''; }

    candidates.push({
      score: mapped.score,
      outlet: mapped.name,
      accent: mapped.accent,
      searchUrl: host ? `https://www.google.com/search?q=${encodeURIComponent(`site:${host} review`)}` : url,
      primary: {
        title: titleClean,
        url,
        date: formatDateShort(dateRaw)
      },
      alternates: []
    });
  }

  // Strictly prefer RogerEbert.com & The Guardian first, then highest-popularity major critics
  candidates.sort((a, b) => b.score - a.score);
  const byOutlet = new Map();
  for (const c of candidates) {
    if (!byOutlet.has(c.outlet)) {
      byOutlet.set(c.outlet, c);
    } else if (byOutlet.get(c.outlet).alternates.length < 1 && byOutlet.get(c.outlet).primary.title !== c.primary.title) {
      byOutlet.get(c.outlet).alternates.push(c.primary);
    }
    if (byOutlet.size >= 2 && [...byOutlet.values()].every((g) => g.alternates.length >= 1)) break;
  }
  return [...byOutlet.values()].slice(0, 2);
}

async function fetchWikipediaData(title, year, type) {
  try {
    const q = `${title} ${year} ${type === 'series' ? 'TV series' : 'film'}`;
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=3&format=json`;
    const sRes = await fetchWithTimeout(searchUrl, { Accept: 'application/json', 'User-Agent': 'CineSpace/1.0' }, 5000);
    if (!sRes.ok) return null;
    const sData = await sRes.json();
    const hits = sData?.query?.search || [];
    if (!hits.length) return null;
    const pageTitle = hits[0].title;
    const pUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&titles=${encodeURIComponent(pageTitle)}&format=json`;
    const pRes = await fetchWithTimeout(pUrl, { Accept: 'application/json', 'User-Agent': 'CineSpace/1.0' }, 5000);
    if (!pRes.ok) return null;
    const pData = await pRes.json();
    const pages = Object.values(pData?.query?.pages || {});
    const wikitext = pages[0]?.revisions?.[0]?.slots?.main?.['*'] || '';
    if (!wikitext) return null;

    const rtMatch =
      wikitext.match(/Rotten Tomatoes[^.\n]{0,180}?(\d{1,3})\s*%/i) ||
      wikitext.match(/approval rating of\s*(\d{1,3})\s*%/i);
    const mcMatch =
      wikitext.match(/Metacritic[^.\n]{0,180}?(\d{1,3})\s*(?:out of|\/)\s*100/i) ||
      wikitext.match(/weighted average score of\s*(\d{1,3})\s*out of\s*100/i);

    return {
      rtPercent: rtMatch ? Number(rtMatch[1]) : null,
      metacritic: mcMatch ? Number(mcMatch[1]) : null,
      reviews: extractWikipediaReviews(wikitext)
    };
  } catch {
    return null;
  }
}

async function handleTitle(type, imdbId) {
  const normType = type === 'series' ? 'series' : 'movie';
  const url = `https://v3-cinemeta.strem.io/meta/${normType}/${encodeURIComponent(imdbId)}.json`;
  const res = await fetchWithTimeout(url, { Accept: 'application/json' }, 7000);
  if (!res.ok) throw new Error('Title metadata not found');
  const data = await res.json();
  const meta = data?.meta;
  if (!meta) throw new Error('Title metadata not found');

  const title = meta.name || imdbId;
  const year = String(meta.year || meta.releaseInfo || '').slice(0, 4);
  const tmdbId = meta.moviedb_id || null;

  const wiki = await fetchWikipediaData(title, year, normType);
  const reviewItems = wiki?.reviews || [];

  return {
    imdbId,
    tmdbId,
    type: normType,
    title,
    year,
    releaseInfo: meta.releaseInfo || year,
    runtime: meta.runtime || '',
    status: meta.status || '',
    country: meta.country || '',
    awards: meta.awards || '',
    description: (meta.description || '').trim() || 'No synopsis available.',
    genres: Array.isArray(meta.genres) ? meta.genres : [],
    director: Array.isArray(meta.director) ? meta.director : [],
    writer: Array.isArray(meta.writer) ? meta.writer : [],
    cast: Array.isArray(meta.cast) ? meta.cast : [],
    artwork: {
      poster: meta.poster || `https://images.metahub.space/poster/medium/${imdbId}/img`,
      background: meta.background || `https://images.metahub.space/background/medium/${imdbId}/img`,
      logo: meta.logo || `https://images.metahub.space/logo/medium/${imdbId}/img`
    },
    ratings: {
      social: {
        platform: normType === 'series' ? 'Serializd' : 'Letterboxd',
        communityScore: null,
        url: normType === 'series' ? buildSerializdUrl(title, tmdbId) : `https://letterboxd.com/imdb/${imdbId}/`
      },
      imdb: {
        score: meta.imdbRating ? String(meta.imdbRating) : null,
        url: `https://www.imdb.com/title/${imdbId}/`
      },
      rottenTomatoes: {
        tomatometer: wiki?.rtPercent || null,
        audienceScore: null,
        url: `https://www.rottentomatoes.com/search?search=${encodeURIComponent(title)}`
      },
      metacritic: {
        score: wiki?.metacritic || null,
        url: `https://www.metacritic.com/search/${encodeURIComponent(title)}/`
      }
    },
    reviews: {
      items: reviewItems
    }
  };
}

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const reqUrl = new URL(request.url);
    const pathname = reqUrl.pathname;

    try {
      if (request.method === 'GET' && pathname === '/api/health') {
        return jsonResponse({ ok: true, hasKey: Boolean(env.GEMINI_API_KEY) }, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/image') {
        const target = reqUrl.searchParams.get('url') || '';
        let parsed;
        try { parsed = new URL(target); } catch { return jsonResponse({ error: 'Invalid URL' }, 400, cors); }
        const allowedHosts = new Set(['images.metahub.space', 'episodes.metahub.space', 'm.media-amazon.com', 'image.tmdb.org', 'static.tvmaze.com', 'a.ltrbxd.com']);
        if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname)) {
          return jsonResponse({ error: 'Host not allowlisted' }, 403, cors);
        }
        const imgRes = await fetch(parsed.toString(), { headers: { Accept: 'image/*,*/*' } });
        if (!imgRes.ok) return new Response(null, { status: imgRes.status, headers: cors });
        return new Response(imgRes.body, {
          status: 200,
          headers: {
            'Content-Type': imgRes.headers.get('content-type') || 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
            ...cors
          }
        });
      }

      if (request.method === 'GET' && pathname === '/api/search') {
        const q = reqUrl.searchParams.get('q') || '';
        const results = await handleSearch(q);
        return jsonResponse({ query: q, results }, 200, cors);
      }

      const titleMatch = pathname.match(/^\/api\/title\/(movie|series)\/(tt\d+)$/);
      if (request.method === 'GET' && titleMatch) {
        const cache = caches.default;
        const cacheKey = new Request(`${reqUrl.origin}/v4${reqUrl.pathname}`, { method: 'GET' });
        const cached = await cache.match(cacheKey);
        if (cached) {
          const data = await cached.json();
          return jsonResponse(data, 200, cors);
        }
        const details = await handleTitle(titleMatch[1], titleMatch[2]);
        const resp = new Response(JSON.stringify(details), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }
        });
        await cache.put(cacheKey, resp.clone());
        return jsonResponse(details, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/frames/config') {
        return jsonResponse({
          hasKey: Boolean(env.GEMINI_API_KEY),
          keySource: 'worker',
          maskedKey: env.GEMINI_API_KEY ? 'Managed by CineSpace proxy' : '',
          hasConfigFileKey: false,
          model: env.DEFAULT_MODEL || DEFAULT_MODEL,
          models: AVAILABLE_MODELS
        }, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/frames') {
        return jsonResponse({ items: [] }, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/frames/analyze/visual') {
        if (!checkRateLimit(request)) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a few minutes and try again.' }, 429, cors);
        }
        const body = await request.json();
        const img = normalizeImage(body.imageBase64, body.mimeType);
        const hint = body.titleHint ? `User-provided title hint: "${body.titleHint}"` : 'No title provided; detect it if recognizable or use "Unknown".';
        const prompt = [
          'You are a friendly film analyst writing for a casual movie fan / beginner.',
          'Analyze this movie or TV show frame strictly from what is visible.',
          hint,
          'CRITICAL STYLE RULES: Short, scannable, beginner-friendly UI labels — NEVER paragraphs, NEVER think out loud.',
          '- colors: 5 to 6 prominent colors ordered by share. Short 2-word names, exact #RRGGBB hex WITH leading "#" matching the actual pixels (never repeat the same hex), integer percentage summing near 100, role ("dominant", "secondary", "accent", "shadow", "highlight").',
          '- colorHarmony: type + 1 short plain-English sentence (max 16 words).',
          '- composition: style (2-4 words), techniques (2-4 short pills), framing (max 10 words), aspectRatioEstimate, depthLayers (3 short chips FG/MG/BG), focalPoint (x, y, max 6 words), note (max 15 words).',
          '- lighting: style (2-4 words), mood (2 WORDS MAX), keyDirection (2-4 words), contrastRatio (e.g. "High (8:1)"), colorTemperature (e.g. "Warm 3200K + Cool 6500K"), quality (2-4 words), practicalSources (2-3 short tags), note (max 15 words).',
          '- lensSpecs: focalLengthEstimate (e.g. "35–50mm"), apertureEstimate (e.g. "f/2.0–2.8"), depthOfField (1-3 words), shotScale (1-3 words), cameraAngle (1-2 words), cameraMovementCues (2-3 words), filmLookEstimate (2-3 words), note (max 14 words).'
        ].join('\n');

        const { candidate, model } = await callGemini(env, body.modelOverride, {
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 2500, responseMimeType: 'application/json', responseSchema: VISUAL_SCHEMA }
        }, body.thinkingLevel === 'medium' ? 'medium' : 'minimal');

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
        if (!checkRateLimit(request)) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a few minutes and try again.' }, 429, cors);
        }
        const body = await request.json();
        const img = normalizeImage(body.imageBase64, body.mimeType);
        const targetLabel = [body.titleHint, body.yearHint ? `(${body.yearHint})` : ''].filter(Boolean).join(' ').trim();
        const prompt = [
          'You are a film historian and story analyst with Google Search access.',
          targetLabel ? `Target title: ${targetLabel}` : 'Identify the movie or TV show from the frame and verify with Google Search.',
          body.visualSummary ? `Visual description: ${body.visualSummary}` : '',
          'Return ONLY raw valid JSON (NO markdown code fences, NO prose outside JSON) with:',
          'identifiedTitle, identifiedYear, identifiedType, episodeOrTimestamp, sceneContext (2 short sentences), spoilerText (1 short sentence), narrativeSignificance (1 short sentence), plainEnglishTakeaway (1 short sentence), pacingLabel (2-3 words), emotionalTone (2-3 words), currentFramePositionPct (0-100 accurate to where this scene sits in the episode/movie), characters (max 4 [{name, actor, roleInScene, arcNote, isSpoiler}]), storyBeats (5 ordered [{label, positionPct, tension, description, isCurrentFrame, isSpoiler}]), tensionCurve (8 points [{positionPct, tension, phase, label}]).',
          'Keep every string concise and beginner-friendly. Do NOT invent URLs inside JSON.'
        ].filter(Boolean).join('\n');

        const { candidate, model } = await callGemini(env, body.modelOverride, {
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 4096 }
        }, body.thinkingLevel === 'medium' ? 'medium' : 'low');

        const text = extractText(candidate);
        const parsed = extractJsonObject(text);
        if (!parsed) {
          return jsonResponse({ error: 'Narrative response was incomplete — please click Retry.' }, 502, cors);
        }
        const citations = extractCitations(candidate);
        const searchQueries = Array.isArray(candidate?.groundingMetadata?.webSearchQueries)
          ? candidate.groundingMetadata.webSearchQueries.slice(0, 5)
          : [];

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
          currentFramePositionPct: Math.round(clamp(parsed.currentFramePositionPct, 0, 100, 50)),
          characters: (Array.isArray(parsed.characters) ? parsed.characters : []).slice(0, 8).map((c) => ({
            name: String(c?.name || 'Unknown').trim(),
            actor: String(c?.actor || '').trim(),
            roleInScene: String(c?.roleInScene || '').trim(),
            arcNote: String(c?.arcNote || '').trim(),
            isSpoiler: Boolean(c?.isSpoiler)
          })),
          storyBeats: (Array.isArray(parsed.storyBeats) ? parsed.storyBeats : []).map((b) => ({
            label: String(b?.label || 'Beat').trim(),
            positionPct: Math.round(clamp(b?.positionPct, 0, 100, 50)),
            tension: Math.round(clamp(b?.tension, 0, 100, 50)),
            description: String(b?.description || '').trim(),
            isCurrentFrame: Boolean(b?.isCurrentFrame),
            isSpoiler: Boolean(b?.isSpoiler)
          })).sort((a, b) => a.positionPct - b.positionPct),
          tensionCurve: (Array.isArray(parsed.tensionCurve) ? parsed.tensionCurve : []).map((p) => ({
            positionPct: Math.round(clamp(p?.positionPct, 0, 100, 0)),
            tension: Math.round(clamp(p?.tension, 0, 100, 50)),
            phase: String(p?.phase || '').trim(),
            label: String(p?.label || '').trim()
          })).sort((a, b) => a.positionPct - b.positionPct),
          citations,
          searchQueries
        };
        return jsonResponse({ narrative }, 200, cors);
      }

      return jsonResponse({ error: 'Not found' }, 404, cors);
    } catch (err) {
      return jsonResponse({ error: err?.message || 'Internal error' }, err?.statusCode || 500, cors);
    }
  }
};
