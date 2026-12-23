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

async function fetchWikipediaReception(title, year, type) {
  try {
    const q = `${title} ${year} ${type === 'series' ? 'TV series' : 'film'}`;
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=3&format=json`;
    const sRes = await fetchWithTimeout(searchUrl, { Accept: 'application/json' }, 5000);
    if (!sRes.ok) return null;
    const sData = await sRes.json();
    const hits = sData?.query?.search || [];
    if (!hits.length) return null;
    const pageTitle = hits[0].title;
    const pUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&rvslots=main&titles=${encodeURIComponent(pageTitle)}&format=json`;
    const pRes = await fetchWithTimeout(pUrl, { Accept: 'application/json' }, 5000);
    if (!pRes.ok) return null;
    const pData = await pRes.json();
    const pages = Object.values(pData?.query?.pages || {});
    const wikitext = pages[0]?.revisions?.[0]?.slots?.main?.['*'] || '';
    if (!wikitext) return null;

    const rtMatch = wikitext.match(/Rotten Tomatoes[^.\n]{0,180}?(\d{1,3})\s*%/i);
    const mcMatch = wikitext.match(/Metacritic[^.\n]{0,180}?(\d{1,3})\s*(?:out of|\/)\s*100/i);
    return {
      rtPercent: rtMatch ? Number(rtMatch[1]) : null,
      metacritic: mcMatch ? Number(mcMatch[1]) : null
    };
  } catch {
    return null;
  }
}

async function fetchRssQuery(query) {
  try {
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetchWithTimeout(rssUrl, {}, 5000);
    if (!res.ok) return [];
    const xml = await res.text();
    const out = [];
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const b = m[1];
      const rawTitle = decodeXml((b.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '');
      const link = decodeXml((b.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '');
      const pubDate = decodeXml((b.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || '');
      const source = decodeXml((b.match(/<source[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || '');
      if (!rawTitle || !link) continue;
      const dateIso = pubDate ? (() => {
        const d = new Date(pubDate);
        return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
      })() : '';
      out.push({ rawTitle, link, dateIso, source });
      if (out.length >= 10) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchCriticReviews(title, year, type) {
  const outletDefs = [
    { name: 'The Guardian', host: 'theguardian.com', accent: '#fbbf24', match: /guardian/i },
    { name: 'RogerEbert.com', host: 'rogerebert.com', accent: '#ef4444', match: /roger\s*ebert/i },
    { name: 'The Hollywood Reporter', host: 'hollywoodreporter.com', accent: '#f87171', match: /hollywood\s*reporter/i },
    { name: 'Variety', host: 'variety.com', accent: '#60a5fa', match: /variety/i },
    { name: 'IndieWire', host: 'indiewire.com', accent: '#34d399', match: /indiewire/i },
    { name: 'Collider', host: 'collider.com', accent: '#a78bfa', match: /collider/i },
    { name: 'IGN', host: 'ign.com', accent: '#fb7185', match: /\bign\b/i },
    { name: 'Empire', host: 'empireonline.com', accent: '#f59e0b', match: /empire/i }
  ];

  const kindWord = type === 'series' ? 'TV' : 'movie';
  const [guardianItems, ebertItems, broadItems] = await Promise.all([
    fetchRssQuery(`site:theguardian.com "${title}" review`),
    fetchRssQuery(`site:rogerebert.com "${title}" review`),
    fetchRssQuery(`intitle:"${title}" ${kindWord} review ${year || ''}`.trim())
  ]);

  const titleToken = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w.length > 2)[0] || title.toLowerCase();
  const byOutlet = new Map();

  const ingest = (items, forcedDef = null) => {
    for (const item of items) {
      const cleanHeadline = item.rawTitle.replace(/\s*[-–|]\s*[^-–|]+$/, '').trim();
      if (!cleanHeadline.toLowerCase().includes(titleToken)) continue;
      if (!/review|season|episode|film|movie|series|recap|verdict/i.test(cleanHeadline)) continue;

      const def = forcedDef || outletDefs.find((o) => o.match.test(item.source) || o.match.test(item.rawTitle));
      if (!def) continue;

      if (!byOutlet.has(def.name)) {
        byOutlet.set(def.name, {
          outlet: def.name,
          accent: def.accent,
          searchUrl: `https://www.google.com/search?q=${encodeURIComponent(`site:${def.host} "${title}" review`)}`,
          primary: { title: cleanHeadline, url: item.link, date: item.dateIso },
          alternates: []
        });
      } else if (byOutlet.get(def.name).alternates.length < 1 && byOutlet.get(def.name).primary.title !== cleanHeadline) {
        byOutlet.get(def.name).alternates.push({ title: cleanHeadline, url: item.link, date: item.dateIso });
      }
    }
  };

  ingest(guardianItems, outletDefs[0]);
  ingest(ebertItems, outletDefs[1]);
  ingest(broadItems, null);

  return [...byOutlet.values()].slice(0, 2);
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

  const [wikiRes, reviewsRes] = await Promise.allSettled([
    fetchWikipediaReception(title, year, normType),
    fetchCriticReviews(title, year, normType)
  ]);
  const wiki = wikiRes.status === 'fulfilled' ? wikiRes.value : null;
  const reviewItems = reviewsRes.status === 'fulfilled' ? reviewsRes.value : [];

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

      if (request.method === 'GET' && pathname === '/api/search') {
        const q = reqUrl.searchParams.get('q') || '';
        const results = await handleSearch(q);
        return jsonResponse({ query: q, results }, 200, cors);
      }

      const titleMatch = pathname.match(/^\/api\/title\/(movie|series)\/(tt\d+)$/);
      if (request.method === 'GET' && titleMatch) {
        const cache = caches.default;
        const cacheKey = new Request(reqUrl.toString(), { method: 'GET' });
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
          generationConfig: { temperature: 0.2, maxOutputTokens: 900, responseMimeType: 'application/json', responseSchema: VISUAL_SCHEMA }
        }, 'minimal');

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
          'Return ONLY valid JSON with: identifiedTitle, identifiedYear, identifiedType, episodeOrTimestamp, sceneContext (2-3 crisp sentences), spoilerText, narrativeSignificance, plainEnglishTakeaway, pacingLabel, emotionalTone, currentFramePositionPct (0-100), characters ([{name, actor, roleInScene, arcNote, isSpoiler}]), storyBeats (5-7 ordered [{label, positionPct, tension, description, isCurrentFrame, isSpoiler}]), tensionCurve (10-12 points [{positionPct, tension, phase, label}]).',
          'Keep every text value crisp, beginner-friendly, and scannable. Do NOT invent URLs inside JSON.'
        ].filter(Boolean).join('\n');

        const { candidate, model } = await callGemini(env, body.modelOverride, {
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 1200 }
        }, 'low');

        const text = extractText(candidate);
        const parsed = extractJsonObject(text) || {};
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
