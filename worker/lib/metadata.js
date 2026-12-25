// ShowSelector metadata, ratings, critic-review pipeline & CORS-safe image proxy
// Ported for Cloudflare Workers (module-level TTL Map cache, zero node:fs).

const USER_AGENT = 'CineSpace/1.0 (https://github.com/akshitt/CineSpace)';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const IMAGE_HOST_ALLOWLIST = new Set([
  'm.media-amazon.com',
  'images.metahub.space',
  'episodes.metahub.space',
  'static.tvmaze.com',
  'a.ltrbxd.com',
  'image.tmdb.org'
]);

const SEARCH_TTL_MS = 5 * 60 * 1000;
const TITLE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;

const cache = new Map();

function getCache(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function setCache(key, value, ttlMs) {
  const now = Date.now();
  if (cache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of cache) {
      if (now > v.expiresAt) cache.delete(k);
    }
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
  }
  cache.set(key, { value, expiresAt: now + ttlMs });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const headers = {
    'User-Agent': USER_AGENT,
    ...(options.headers || {})
  };
  return fetch(url, {
    ...options,
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
}

function decodeHtml(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&hellip;/g, '…')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) ? String.fromCharCode(n) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : _;
    })
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripDiacritics(s = '') {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalizeText(str = '') {
  return stripDiacritics(decodeHtml(str))
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function escapeRegExp(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractSequelMarker(str = '') {
  const norm = normalizeText(str);
  const partMatch = norm.match(/\bpart\s+(two|three|four|five|ii|iii|iv|v|2|3|4|5)\b/);
  if (partMatch) {
    const map = { two: '2', ii: '2', three: '3', iii: '3', four: '4', iv: '4', five: '5', v: '5' };
    return `part_${map[partMatch[1]] || partMatch[1]}`;
  }
  const numMatch = norm.match(/\b(ii|iii|iv|2|3|4)\b$/);
  if (numMatch) {
    const map = { ii: '2', iii: '3', iv: '4' };
    return `num_${map[numMatch[1]] || numMatch[1]}`;
  }
  return null;
}

function detectAllSequelMarkers(str = '') {
  const norm = normalizeText(str);
  const markers = new Set();
  const map = { two: '2', ii: '2', three: '3', iii: '3', four: '4', iv: '4', five: '5', v: '5' };
  const partMatches = norm.matchAll(/\bpart\s+(two|three|four|five|ii|iii|iv|v|2|3|4|5)\b/g);
  for (const m of partMatches) {
    markers.add(`part_${map[m[1]] || m[1]}`);
  }
  const endNumMatches = norm.matchAll(/\b(ii|iii|iv|2|3|4)\b/g);
  for (const m of endNumMatches) {
    markers.add(`num_${map[m[1]] || m[1]}`);
  }
  return markers;
}

// 1. IMDb Suggestion Search
export async function searchTitles(query) {
  const clean = String(query || '').trim();
  if (!clean) return [];
  const cacheKey = `search:${clean.toLowerCase()}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  const firstChar = clean[0].toLowerCase().replace(/[^a-z0-9]/g, '') || 'x';
  const url = `https://v3.sg.media-imdb.com/suggestion/${encodeURIComponent(firstChar)}/${encodeURIComponent(clean)}.json`;
  const res = await fetchWithTimeout(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' }
  }, 7000);
  if (!res.ok) throw new Error(`Search upstream status ${res.status}`);
  const data = await res.json();
  const list = Array.isArray(data.d) ? data.d : [];

  const excludedQids = new Set(['videoGame', 'podcastEpisode', 'podcastSeries', 'musicVideo']);
  const results = [];
  for (const item of list) {
    if (!item || typeof item.id !== 'string' || !item.id.startsWith('tt')) continue;
    if (excludedQids.has(item.qid)) continue;
    const isSeries =
      item.qid === 'tvSeries' ||
      item.qid === 'tvMiniSeries' ||
      /series/i.test(item.q || '') ||
      /series/i.test(item.tl || '');
    results.push({
      id: item.id,
      title: item.l || 'Untitled',
      year: item.y || (item.yr ? String(item.yr).slice(0, 4) : ''),
      yearRange: item.yr || (item.y ? String(item.y) : ''),
      type: isSeries ? 'series' : 'movie',
      rawType: item.q || item.qid || (isSeries ? 'TV series' : 'feature'),
      cast: item.s || '',
      poster: item.i && item.i.imageUrl ? item.i.imageUrl : ''
    });
    if (results.length >= 8) break;
  }

  setCache(cacheKey, results, SEARCH_TTL_MS);
  return results;
}

// 2. Cinemeta Metadata (with single automatic retry)
async function fetchCinemeta(type, imdbId) {
  const url = `https://v3-cinemeta.strem.io/meta/${type}/${encodeURIComponent(imdbId)}.json`;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 10000);
      if (!res.ok) throw new Error(`Cinemeta ${res.status}`);
      const data = await res.json();
      return data && data.meta ? data.meta : null;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

// 3. TVMaze Enrichment
async function fetchTVMaze(imdbId) {
  const url = `https://api.tvmaze.com/lookup/shows?imdb=${encodeURIComponent(imdbId)}`;
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 7000);
  if (!res.ok) return null;
  return res.json();
}

async function fetchTVMazeEpisodes(tvmazeId) {
  if (!tvmazeId) return [];
  try {
    const url = `https://api.tvmaze.com/shows/${encodeURIComponent(tvmazeId)}/episodes`;
    const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } }, 7000);
    if (!res.ok) return [];
    const list = await res.json();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// 4. Rotten Tomatoes Search + Direct HTML Parse (strict scorecard JSON only)
function buildRtSlugs(title, year) {
  const base = stripDiacritics(title)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  if (!base) return [];
  const slugs = [];
  if (year) slugs.push(`${base}_${year}`);
  slugs.push(base);
  if (base.startsWith('the_')) {
    const noThe = base.slice(4);
    if (year) slugs.push(`${noThe}_${year}`);
    slugs.push(noThe);
  }
  return [...new Set(slugs)];
}

function parseRtSearchMatch(html, title, year, type) {
  const resultType = type === 'series' ? 'tvSeries' : 'movie';
  const sectionRegex = new RegExp(
    `<search-page-result[^>]*type="${resultType}"[^>]*>([\\s\\S]*?)<\\/search-page-result>`,
    'i'
  );
  const sectionMatch = html.match(sectionRegex);
  if (!sectionMatch) return null;

  const normTarget = normalizeText(title);
  const targetTokens = normTarget.split(' ').filter(Boolean);
  const targetSet = new Set(targetTokens);
  const targetYear = Number(String(year || '').slice(0, 4));
  const hasTargetYear = Number.isFinite(targetYear) && targetYear > 1900;

  const candidates = [];
  const rowMatches = sectionMatch[1].matchAll(
    /<search-page-media-row\s+([^>]*)>([\s\S]*?)<\/search-page-media-row>/gi
  );

  for (const row of rowMatches) {
    const attrs = row[1] || '';
    const body = row[2] || '';

    const anchorMatch =
      body.match(
        /<a[^>]*href="(https:\/\/www\.rottentomatoes\.com\/(?:m|tv)\/[^"]+)"[^>]*slot="title"[^>]*>([\s\S]*?)<\/a>/i
      ) ||
      body.match(
        /<a[^>]*slot="title"[^>]*href="(https:\/\/www\.rottentomatoes\.com\/(?:m|tv)\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i
      );
    if (!anchorMatch) continue;

    const url = anchorMatch[1];
    const rowTitle = decodeHtml(anchorMatch[2]);
    const normRowTitle = normalizeText(rowTitle);
    if (!normRowTitle) continue;

    const yearStr = (
      attrs.match(/\brelease-?year="(\d{4})"/i) ||
      attrs.match(/\bstart-?year="(\d{4})"/i) ||
      []
    )[1];
    const rowYear = yearStr ? Number(yearStr) : null;

    if (hasTargetYear) {
      if (rowYear === null || Math.abs(rowYear - targetYear) > 1) continue;
    }

    const isExact = Boolean(normTarget && normRowTitle === normTarget);
    let overlap = 0;
    if (isExact) {
      overlap = 1;
    } else if (targetSet.size > 0) {
      const rowTokens = normRowTitle.split(' ').filter(Boolean);
      const rowSet = new Set(rowTokens);
      let hits = 0;
      for (const tok of targetSet) {
        if (rowSet.has(tok)) hits++;
      }
      overlap = hits / Math.max(targetSet.size, rowSet.size);
    }

    if (!isExact && overlap < 0.7) continue;

    const scoreMatch = attrs.match(/\btomatometer-?score="(\d+)"/i);
    const tomatometer = scoreMatch ? `${scoreMatch[1]}%` : null;
    const certified = /\btomatometer-?(?:is-?)?certified="true"/i.test(attrs);
    const yearDiff = hasTargetYear && rowYear !== null ? Math.abs(rowYear - targetYear) : 0;

    candidates.push({
      url,
      title: rowTitle,
      rowYear,
      tomatometer,
      certified,
      isExact,
      overlap,
      yearDiff
    });
  }

  if (!candidates.length) return null;

  candidates.sort((a, b) => {
    if (a.isExact !== b.isExact) return a.isExact ? -1 : 1;
    if (a.yearDiff !== b.yearDiff) return a.yearDiff - b.yearDiff;
    if (b.overlap !== a.overlap) return b.overlap - a.overlap;
    if (Boolean(a.tomatometer) !== Boolean(b.tomatometer)) return a.tomatometer ? -1 : 1;
    return 0;
  });

  return candidates[0];
}

function parseRtDetailPage(html) {
  let tomatometer = null;
  let audienceScore = null;
  let reviewCount = null;
  let averageRating = null;
  let certified = false;

  const criticsBlock = html.match(/"criticsScore"\s*:\s*\{([^}]+)\}/i);
  if (criticsBlock) {
    const b = criticsBlock[1];
    const pct = b.match(/"scorePercent"\s*:\s*"(\d+%)"/i);
    if (pct) tomatometer = pct[1];
    const rc = b.match(/"reviewCount"\s*:\s*(\d+)/i);
    if (rc) reviewCount = Number(rc[1]);
    const avg = b.match(/"averageRating"\s*:\s*"([^"]+)"/i);
    if (avg) averageRating = avg[1];
    certified = /"certified"\s*:\s*true/i.test(b);
  }

  const audBlock = html.match(/"audienceScore"\s*:\s*\{([^}]+)\}/i);
  if (audBlock) {
    const b = audBlock[1];
    const pct = b.match(/"scorePercent"\s*:\s*"(\d+%)"/i);
    if (pct) audienceScore = pct[1];
  }

  return { tomatometer, audienceScore, reviewCount, averageRating, certified };
}

async function fetchRottenTomatoes(title, year, type) {
  const prefix = type === 'series' ? 'tv' : 'm';
  const searchFallbackUrl = `https://www.rottentomatoes.com/search?search=${encodeURIComponent(title)}`;
  const slugs = buildRtSlugs(title, year);
  const coreTokens = normalizeText(title)
    .split(' ')
    .filter((w) => w.length > 2 && !['the', 'and', 'for'].includes(w));

  let searchMatch = null;
  try {
    const searchRes = await fetchWithTimeout(searchFallbackUrl, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' }
    }, 7500);
    if (searchRes.ok) {
      const searchHtml = await searchRes.text();
      searchMatch = parseRtSearchMatch(searchHtml, title, year, type);
    }
  } catch {
    // proceed with guessed slug URLs
  }

  const candidateUrls = [];
  if (searchMatch && searchMatch.url) candidateUrls.push(searchMatch.url);
  for (const slug of slugs) {
    const u = `https://www.rottentomatoes.com/${prefix}/${slug}`;
    if (!candidateUrls.includes(u)) candidateUrls.push(u);
  }

  let matchedUnrated = null;

  for (const url of candidateUrls) {
    const isMatchedSearchUrl = Boolean(searchMatch && url === searchMatch.url);
    try {
      const res = await fetchWithTimeout(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' }
      }, 7500);
      if (!res.ok) continue;
      const html = await res.text();
      const pageTitle = ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').toLowerCase();
      const normPageTitle = normalizeText(pageTitle);
      const tokenMatches = coreTokens.filter((t) => normPageTitle.includes(t)).length;
      if (coreTokens.length > 0 && tokenMatches < Math.max(1, Math.ceil(coreTokens.length * 0.6))) {
        continue;
      }

      const parsed = parseRtDetailPage(html);
      let tomatometer = parsed.tomatometer;
      let certified = parsed.certified;
      if (!tomatometer && isMatchedSearchUrl && searchMatch.tomatometer) {
        tomatometer = searchMatch.tomatometer;
        certified = certified || searchMatch.certified;
      }

      const candidate = {
        tomatometer,
        audienceScore: parsed.audienceScore,
        reviewCount: parsed.reviewCount,
        averageRating: parsed.averageRating,
        certified,
        pageMatched: true,
        url: res.url || url,
        source: 'rotten_tomatoes'
      };

      if (candidate.tomatometer || candidate.audienceScore) return candidate;
      if (!matchedUnrated) matchedUnrated = candidate;
    } catch {
      // try next url
    }
  }

  if (matchedUnrated) return matchedUnrated;

  if (searchMatch && searchMatch.tomatometer) {
    return {
      tomatometer: searchMatch.tomatometer,
      audienceScore: null,
      reviewCount: null,
      averageRating: null,
      certified: searchMatch.certified,
      pageMatched: true,
      url: searchMatch.url,
      source: 'rotten_tomatoes'
    };
  }

  return {
    tomatometer: null,
    audienceScore: null,
    reviewCount: null,
    averageRating: null,
    certified: false,
    pageMatched: false,
    url: searchFallbackUrl,
    source: 'search_fallback'
  };
}

// 4b. Letterboxd Live Film Rating (strict IMDb ID verification)
function buildLetterboxdSlugs(title, year) {
  const base = stripDiacritics(title)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (!base) return [];
  const slugs = [];
  if (year) slugs.push(`${base}-${year}`);
  slugs.push(base);
  if (base.startsWith('the-')) {
    const noThe = base.slice(4);
    if (year) slugs.push(`${noThe}-${year}`);
    slugs.push(noThe);
  }
  return [...new Set(slugs)];
}

async function fetchLetterboxdRating(title, year, imdbId) {
  const slugs = buildLetterboxdSlugs(title, year);
  for (const slug of slugs) {
    const url = `https://letterboxd.com/film/${slug}/`;
    try {
      const res = await fetchWithTimeout(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' }
      }, 7500);
      if (!res.ok) continue;
      const html = await res.text();
      if (!html.includes(imdbId)) continue;

      let score = null;
      let count = null;
      const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i);
      if (ldMatch) {
        try {
          const parsed = JSON.parse(ldMatch[1].replace(/\/\*[\s\S]*?\*\//g, '').trim());
          if (parsed?.aggregateRating?.ratingValue != null) {
            score = Number(parsed.aggregateRating.ratingValue);
          }
          if (parsed?.aggregateRating?.ratingCount != null) {
            count = Number(parsed.aggregateRating.ratingCount);
          }
        } catch {
          // fallback to twitter meta tag below
        }
      }
      if (score == null) {
        const meta2 = (html.match(/name="twitter:data2"[^>]+content="([\d.]+)\s+out of 5"/i) ||
          html.match(/content="([\d.]+)\s+out of 5"[^>]+name="twitter:data2"/i) || [])[1];
        if (meta2) score = Number(meta2);
      }

      return {
        score: Number.isFinite(score) ? score : null,
        count: Number.isFinite(count) ? count : null,
        url: res.url || url
      };
    } catch {
      // try next slug
    }
  }
  return null;
}

// 5. Wikipedia Reception Fallback (RT % + Metacritic + Description)
async function fetchWikipediaReception(title, year, type) {
  const kind = type === 'series' ? 'TV series' : 'film';
  const searchQuery = `${title} ${year || ''} ${kind}`.trim();
  const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
    searchQuery
  )}&format=json&srlimit=3`;
  const searchRes = await fetchWithTimeout(searchUrl, {}, 7000);
  if (!searchRes.ok) return null;
  const searchJson = await searchRes.json();
  const hits = searchJson?.query?.search || [];
  if (!hits.length) return null;

  const normTitle = normalizeText(title);
  const picked = hits.find((h) => normalizeText(h.title).includes(normTitle)) || hits[0];

  const extractUrl = `https://en.wikipedia.org/w/api.php?action=query&prop=extracts|revisions&explaintext=1&rvprop=content&rvslots=main&titles=${encodeURIComponent(
    picked.title
  )}&format=json&redirects=1`;
  const extRes = await fetchWithTimeout(extractUrl, {}, 8000);
  if (!extRes.ok) return null;
  const extJson = await extRes.json();
  const page = Object.values(extJson?.query?.pages || {})[0];
  const text = page?.extract || '';
  const wikitext = page?.revisions?.[0]?.slots?.main?.['*'] || '';
  if (!text) return null;

  const yearMatches = !year || text.slice(0, 1200).includes(String(year));

  let rtPercent = null;
  let metacritic = null;
  if (yearMatches) {
    const rtMatch =
      text.match(/Rotten Tomatoes[^.\n]{0,180}?\b(\d{1,3}%)/i) ||
      text.match(/approval rating of (\d{1,3}%)[^.\n]{0,120}?Rotten Tomatoes/i);
    if (rtMatch) rtPercent = rtMatch[1];

    const mcMatch =
      text.match(/Metacritic[^.\n]{0,180}?\b(\d{1,3})\s*(?:out of 100|\/100)/i) ||
      text.match(/weighted average score of (\d{1,3}) out of 100/i);
    if (mcMatch) metacritic = Number(mcMatch[1]);
  }

  const firstPara = (text.split('\n').find((p) => p.trim().length > 60) || '')
    .replace(/\[\d+\]|\[[a-z]\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    pageTitle: picked.title,
    rtPercent,
    metacritic: Number.isFinite(metacritic) && metacritic <= 100 ? metacritic : null,
    description: firstPara,
    wikitext
  };
}

// 6. Guardian, RogerEbert & Top-Site Fallback Critic Reviews via RSS
const TOP_REVIEW_OUTLETS = new Map([
  ['the guardian', { boost: 45, accent: '#fbbf24' }],
  ['rogerebert.com', { boost: 45, accent: '#ef4444' }],
  ['roger ebert', { boost: 45, accent: '#ef4444' }],
  ['variety', { boost: 45, accent: '#38bdf8' }],
  ['the hollywood reporter', { boost: 45, accent: '#f43f5e' }],
  ['the new york times', { boost: 45, accent: '#e2e8f0' }],
  ['the telegraph', { boost: 45, accent: '#60a5fa' }],
  ['indiewire', { boost: 45, accent: '#a78bfa' }],
  ['empire', { boost: 45, accent: '#f59e0b' }],
  ['ign', { boost: 45, accent: '#f87171' }],
  ['vulture', { boost: 45, accent: '#c084fc' }],
  ['rolling stone', { boost: 45, accent: '#fb7185' }],
  ['bbc', { boost: 45, accent: '#94a3b8' }],
  ['los angeles times', { boost: 45, accent: '#38bdf8' }],
  ['the washington post', { boost: 45, accent: '#cbd5e1' }],
  ['vanity fair', { boost: 45, accent: '#f472b6' }],
  ['the new yorker', { boost: 45, accent: '#e2e8f0' }],
  ['the atlantic', { boost: 45, accent: '#f59e0b' }],
  ['a.v. club', { boost: 32, accent: '#34d399' }],
  ['the av club', { boost: 32, accent: '#34d399' }],
  ['the independent', { boost: 32, accent: '#f87171' }],
  ['radio times', { boost: 32, accent: '#60a5fa' }],
  ['den of geek', { boost: 32, accent: '#a78bfa' }],
  ['collider', { boost: 32, accent: '#38bdf8' }],
  ['decider', { boost: 32, accent: '#2dd4bf' }],
  ['usa today', { boost: 32, accent: '#60a5fa' }],
  ['entertainment weekly', { boost: 32, accent: '#f472b6' }],
  ['screenrant', { boost: 30, accent: '#fb923c' }],
  ['screen rant', { boost: 30, accent: '#fb923c' }],
  ['polygon', { boost: 30, accent: '#e879f9' }],
  ['nme', { boost: 30, accent: '#f87171' }],
  ['financial times', { boost: 32, accent: '#fcd34d' }],
  ['evening standard', { boost: 30, accent: '#94a3b8' }],
  ['gamesradar+', { boost: 30, accent: '#fb923c' }],
  ['slant magazine', { boost: 30, accent: '#a78bfa' }],
  ['thewrap', { boost: 30, accent: '#38bdf8' }],
  ['deadline', { boost: 30, accent: '#f87171' }],
  ['npr', { boost: 32, accent: '#60a5fa' }]
]);

const EXCLUDED_REVIEW_HOSTS = new Set([
  'imdb.com',
  'www.imdb.com',
  'rottentomatoes.com',
  'www.rottentomatoes.com',
  'metacritic.com',
  'www.metacritic.com',
  'letterboxd.com',
  'serializd.com',
  'www.serializd.com',
  'youtube.com',
  'www.youtube.com',
  'reddit.com',
  'www.reddit.com',
  'en.wikipedia.org',
  'wikipedia.org'
]);

const SEASON_NUMBER_WORDS = {
  1: 'one',
  2: 'two',
  3: 'three',
  4: 'four',
  5: 'five',
  6: 'six',
  7: 'seven',
  8: 'eight',
  9: 'nine',
  10: 'ten'
};
const WORD_TO_SEASON_NUM = Object.fromEntries(
  Object.entries(SEASON_NUMBER_WORDS).map(([n, w]) => [w, Number(n)])
);

const MIN_REVIEW_SCORE = 60;

function parseSeasonToken(token) {
  const clean = String(token || '').toLowerCase().trim();
  if (/^\d+$/.test(clean)) return Number(clean);
  return WORD_TO_SEASON_NUM[clean] || null;
}

function parseRssItems(xmlText) {
  const items = [];
  const matches = xmlText.matchAll(/<item>([\s\S]*?)<\/item>/g);
  for (const m of matches) {
    const block = m[1];
    const titleRaw = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
    const linkRaw = (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '';
    const pubRaw = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || '';
    const descRaw = (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '';
    const sourceMatch = block.match(/<source(?:\s+url="([^"]*)")?[^>]*>([\s\S]*?)<\/source>/i);
    const title = decodeHtml(titleRaw);
    const link = decodeHtml(linkRaw);
    const source = sourceMatch ? decodeHtml(sourceMatch[2]) : '';
    const sourceUrl = sourceMatch && sourceMatch[1] ? decodeHtml(sourceMatch[1]) : '';
    const pubDate = pubRaw ? new Date(pubRaw.trim()) : null;
    items.push({
      rawTitle: title,
      url: link,
      source,
      sourceUrl,
      pubDate: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString().slice(0, 10) : '',
      pubYear: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.getFullYear() : null,
      snippet: decodeHtml(descRaw)
    });
  }
  return items;
}

function scoreReviewCandidate(item, queryTitle, releaseYear, outletSuffixRegex, options = {}) {
  const { type = 'movie', season = null, context = {}, isReviewSite = false } = options;
  const cleanHeadline = item.rawTitle.replace(outletSuffixRegex, '').trim();
  const normHeadline = normalizeText(cleanHeadline);
  const normQuery = normalizeText(queryTitle);
  const normSnippet = normalizeText(item.snippet || '');
  const combinedRaw = `${cleanHeadline} ${item.snippet || ''}`;
  const combinedNorm = `${normHeadline} ${normSnippet}`.trim();
  const queryTokens = normQuery.split(' ').filter((w) => w.length > 1);
  const targetMarker = extractSequelMarker(queryTitle);
  const candidateMarkers = detectAllSequelMarkers(cleanHeadline);

  const reject = () => ({
    title: cleanHeadline,
    url: item.url,
    publishedAt: item.pubDate,
    starSnippet: (cleanHeadline.match(/(★+½?|\d+(?:\.\d+)?\/5\s*stars?)/i) || [])[1] || null,
    score: -100
  });

  let score = 0;

  // Word-bounded exact normalized title phrase check
  const phraseRe = normQuery ? new RegExp(`(?:^|\\s)${escapeRegExp(normQuery)}(?:\\s|$)`) : null;
  if (phraseRe && phraseRe.test(normHeadline)) {
    score += 70;
  } else if (queryTokens.length > 1) {
    const hits = queryTokens.filter((t) =>
      new RegExp(`(?:^|\\s)${escapeRegExp(t)}(?:\\s|$)`).test(normHeadline)
    ).length;
    const ratio = hits / queryTokens.length;
    if (hits === queryTokens.length) {
      score += 45;
    } else if (ratio >= 0.75) {
      score += 20;
    } else {
      return reject();
    }
  } else {
    return reject();
  }

  // Title-leading / structured review headline bonus
  if (
    normQuery &&
    (normHeadline.startsWith(normQuery) ||
      new RegExp(`^['"‘“]?${escapeRegExp(normQuery)}['"’”]?\\b`).test(normHeadline))
  ) {
    score += 15;
  }

  // Sequel mismatch guard
  if (candidateMarkers.size > 0) {
    if (!targetMarker) {
      score -= 80;
    } else if (!candidateMarkers.has(targetMarker)) {
      score -= 110;
    } else {
      score += 25;
    }
  }

  // Season-specific matching & mismatch guard
  if (season != null && Number.isFinite(Number(season))) {
    const targetSeason = Number(season);
    const word = SEASON_NUMBER_WORDS[targetSeason];
    const targetSeasonRe = word
      ? new RegExp(`\\b(?:season|series)\\s*(?:0?${targetSeason}|${word})\\b|\\bs0?${targetSeason}\\b`, 'i')
      : new RegExp(`\\b(?:season|series)\\s*0?${targetSeason}\\b|\\bs0?${targetSeason}\\b`, 'i');

    const mentionedSeasons = new Set();
    for (const m of cleanHeadline.matchAll(/\b(?:season|series)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/gi)) {
      const parsed = parseSeasonToken(m[1]);
      if (parsed) mentionedSeasons.add(parsed);
    }
    for (const m of cleanHeadline.matchAll(/\bs(\d{1,2})(?:e\d{1,2})?\b/gi)) {
      const parsed = Number(m[1]);
      if (parsed) mentionedSeasons.add(parsed);
    }

    if (mentionedSeasons.size > 0 && !mentionedSeasons.has(targetSeason)) {
      score -= 95;
    } else if (targetSeasonRe.test(combinedRaw)) {
      score += 45;
    } else {
      score -= 35;
    }
  }

  // Non-film/TV media rejection
  if (/\b(ps5|ps4|xbox|nintendo|switch|steam|pc\s+gamer|gameplay|video\s+game\s+review|game\s+review)\b/i.test(combinedRaw)) {
    score -= 85;
  }
  if (/\b(book\s+review|novel\s+review|memoir|hardcover|paperback|audiobook|album\s+review|single\s+review|concert\s+review|broadway|west\s+end|stage\s+review|theatre\s+review|theater\s+review|opera\s+review|restaurant\s+review|cookbook|smartphone|laptop)\b/i.test(combinedRaw)) {
    score -= 85;
  }

  // Media-type alignment
  if (type === 'movie') {
    if (
      /\b(season\s+\d+|series\s+\d+\s+review|series\s+premiere|episode\s+\d+\s+recap|tv\s+review|television\s+review|miniseries)\b/i.test(combinedRaw) &&
      !/\b(season|series|episode)\b/i.test(normQuery)
    ) {
      score -= 60;
    }
  } else if (type === 'series') {
    if (/\b(season\s+\d+|series\s+\d+|tv\s+review|television|episodes?|miniseries|limited\s+series|showrunner|series\s+premiere|season\s+finale)\b/i.test(combinedRaw)) {
      score += 20;
    }
  }

  // Review signal
  if (/\breview\b|★|stars\b|film summary|verdict/i.test(cleanHeadline)) {
    score += 30;
  } else if (isReviewSite) {
    score += 10;
  }

  // Non-review fluff penalties
  if (/\b(red carpet|fashion|best dressed|method dressing|trailer|teaser|box office|quiz|memes?|interview|podcast|oscar predictions|look at|ending explained|post[- ]credits|where to watch|how to watch|release date|cast and character|movies like|shows like|ranked|ranking|easter eggs)\b/i.test(cleanHeadline)) {
    score -= 55;
  }

  // Context confirmation
  const contextTerms = [
    ...(Array.isArray(context.director) ? context.director.slice(0, 2) : []),
    ...(Array.isArray(context.cast) ? context.cast.slice(0, 4) : []),
    ...(context.network ? [context.network] : [])
  ]
    .map((t) => normalizeText(t))
    .filter((t) => t.length >= 4);

  if (contextTerms.some((term) => combinedNorm.includes(term))) {
    score += 25;
  }

  // Explicit year mismatch in headline
  const rYear = Number(releaseYear);
  if (Number.isFinite(rYear) && rYear > 1900) {
    for (const ym of cleanHeadline.matchAll(/\b(19\d\d|20\d\d)\b/g)) {
      const mentionedYear = Number(ym[1]);
      if (!normQuery.includes(String(mentionedYear)) && Math.abs(mentionedYear - rYear) > 1) {
        score -= 55;
        break;
      }
    }
    if (item.pubYear) {
      if (Math.abs(item.pubYear - rYear) <= 1) score += 20;
      else if (item.pubYear < rYear - 1) score -= 55;
      else if (type === 'movie' && item.pubYear > rYear + 2) score -= 25;
    }
  }

  return {
    title: cleanHeadline,
    url: item.url,
    publishedAt: item.pubDate,
    starSnippet: (cleanHeadline.match(/(★+½?|\d+(?:\.\d+)?\/5\s*stars?)/i) || [])[1] || null,
    score
  };
}

const WIKI_DOMAIN_OUTLETS = new Map([
  ['theguardian.com', { name: 'The Guardian', role: 'guardian', accent: '#fbbf24' }],
  ['guardian.co.uk', { name: 'The Guardian', role: 'guardian', accent: '#fbbf24' }],
  ['rogerebert.com', { name: 'RogerEbert.com', role: 'ebert', accent: '#ef4444' }],
  ['variety.com', { name: 'Variety', accent: '#38bdf8' }],
  ['hollywoodreporter.com', { name: 'The Hollywood Reporter', accent: '#f43f5e' }],
  ['nytimes.com', { name: 'The New York Times', accent: '#e2e8f0' }],
  ['telegraph.co.uk', { name: 'The Telegraph', accent: '#60a5fa' }],
  ['indiewire.com', { name: 'IndieWire', accent: '#a78bfa' }],
  ['empireonline.com', { name: 'Empire', accent: '#f59e0b' }],
  ['ign.com', { name: 'IGN', accent: '#f87171' }],
  ['vulture.com', { name: 'Vulture', accent: '#c084fc' }],
  ['rollingstone.com', { name: 'Rolling Stone', accent: '#fb7185' }],
  ['bbc.com', { name: 'BBC', accent: '#94a3b8' }],
  ['bbc.co.uk', { name: 'BBC', accent: '#94a3b8' }],
  ['latimes.com', { name: 'Los Angeles Times', accent: '#38bdf8' }],
  ['washingtonpost.com', { name: 'The Washington Post', accent: '#cbd5e1' }],
  ['vanityfair.com', { name: 'Vanity Fair', accent: '#f472b6' }],
  ['newyorker.com', { name: 'The New Yorker', accent: '#e2e8f0' }],
  ['theatlantic.com', { name: 'The Atlantic', accent: '#f59e0b' }],
  ['avclub.com', { name: 'A.V. Club', accent: '#34d399' }],
  ['independent.co.uk', { name: 'The Independent', accent: '#f87171' }],
  ['radiotimes.com', { name: 'Radio Times', accent: '#60a5fa' }],
  ['denofgeek.com', { name: 'Den of Geek', accent: '#a78bfa' }],
  ['collider.com', { name: 'Collider', accent: '#38bdf8' }],
  ['decider.com', { name: 'Decider', accent: '#2dd4bf' }],
  ['usatoday.com', { name: 'USA Today', accent: '#60a5fa' }],
  ['ew.com', { name: 'Entertainment Weekly', accent: '#f472b6' }],
  ['screenrant.com', { name: 'Screen Rant', accent: '#fb923c' }],
  ['polygon.com', { name: 'Polygon', accent: '#e879f9' }],
  ['nme.com', { name: 'NME', accent: '#f87171' }],
  ['ft.com', { name: 'Financial Times', accent: '#fcd34d' }],
  ['standard.co.uk', { name: 'Evening Standard', accent: '#94a3b8' }],
  ['gamesradar.com', { name: 'GamesRadar+', accent: '#fb923c' }],
  ['slantmagazine.com', { name: 'Slant Magazine', accent: '#a78bfa' }],
  ['thewrap.com', { name: 'TheWrap', accent: '#38bdf8' }],
  ['deadline.com', { name: 'Deadline', accent: '#f87171' }],
  ['npr.org', { name: 'NPR', accent: '#60a5fa' }],
  ['time.com', { name: 'TIME', accent: '#f87171' }],
  ['salon.com', { name: 'Salon', accent: '#60a5fa' }],
  ['slate.com', { name: 'Slate', accent: '#c084fc' }],
  ['chicagotribune.com', { name: 'Chicago Tribune', accent: '#60a5fa' }],
  ['bostonglobe.com', { name: 'The Boston Globe', accent: '#94a3b8' }],
  ['sfgate.com', { name: 'SFGate', accent: '#38bdf8' }],
  ['timeout.com', { name: 'Time Out', accent: '#f472b6' }],
  ['esquire.com', { name: 'Esquire', accent: '#fbbf24' }],
  ['gq.com', { name: 'GQ', accent: '#cbd5e1' }],
  ['vox.com', { name: 'Vox', accent: '#fbbf24' }],
  ['theplaylist.net', { name: 'The Playlist', accent: '#a78bfa' }],
  ['slashfilm.com', { name: '/Film', accent: '#fb923c' }],
  ['bfi.org.uk', { name: 'Sight and Sound', accent: '#38bdf8' }]
]);

const RSS_HEADERS = {
  'User-Agent': BROWSER_UA,
  Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
};

function cleanWikiField(val = '') {
  return decodeHtml(String(val || ''))
    .replace(/\[\[([^\]|]+\|)?([^\]]+)\]\]/g, '$2')
    .replace(/'{2,}/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatWikiDate(raw = '') {
  const s = cleanWikiField(raw);
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return s;
}

function parseBingRssItems(xmlText) {
  const items = [];
  const matches = xmlText.matchAll(/<item>([\s\S]*?)<\/item>/g);
  for (const m of matches) {
    const block = m[1];
    const titleRaw = (block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '';
    const linkRaw = (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1] || '';
    const pubRaw = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1] || '';
    const descRaw = (block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '';
    const sourceRaw = (block.match(/<News:Source>([\s\S]*?)<\/News:Source>/i) || [])[1] || '';
    let url = decodeHtml(linkRaw).trim();
    try {
      const u = new URL(url);
      if (u.hostname.includes('bing.com') && u.searchParams.get('url')) {
        url = u.searchParams.get('url');
      }
    } catch {
      // keep raw
    }
    const pubDate = pubRaw ? new Date(pubRaw.trim()) : null;
    items.push({
      rawTitle: decodeHtml(titleRaw).trim(),
      url,
      source: decodeHtml(sourceRaw).trim(),
      sourceUrl: url,
      pubDate: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString().slice(0, 10) : '',
      pubYear: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.getFullYear() : null,
      snippet: decodeHtml(descRaw).trim()
    });
  }
  return items;
}

function extractCriticReviewsFromWikitext(wikitext, title, year, type = 'movie', season = null) {
  if (!wikitext) return [];

  const sections = [];
  if (season != null && Number.isFinite(Number(season))) {
    const sRe = new RegExp(`={2,4}\\s*(?:Season|Series)\\s*0?${Number(season)}\\b[^=]*={2,4}([\\s\\S]*?)(?:\\n={2,3}[^=]|$)`, 'i');
    const sm = wikitext.match(sRe);
    if (sm) sections.push({ text: sm[1], boost: 35 });
  }
  const critRe = /={2,4}\s*(?:Critical\s+(?:response|reception|reviews?|acclaim)|Critical\s+evaluation|Reviews?)\s*={2,4}([\s\S]*?)(?:\n={2,3}[^=]|$)/gi;
  for (const m of wikitext.matchAll(critRe)) {
    sections.push({ text: m[1], boost: 25 });
  }
  const recRe = /==\s*Reception\s*==([\s\S]*?)(?:\n==[^=]|$)/i;
  const rm = wikitext.match(recRe);
  if (rm) sections.push({ text: rm[1], boost: 5 });

  if (!sections.length) return [];

  const seenUrls = new Set();
  const candidates = [];
  const normTitle = normalizeText(title);
  const titleTokens = normTitle.split(' ').filter((w) => w.length > 2);

  for (const sec of sections) {
    const cites = sec.text.matchAll(/\{\{cite\s+(?:web|news|magazine|journal|AV media)\s*\|([^}]*)\}\}/gi);
    for (const c of cites) {
      const body = c[1];
      const urlMatch = body.match(/(?:^|\|)\s*url\s*=\s*([^|\n]+)/i);
      const rawUrl = urlMatch ? cleanWikiField(urlMatch[1]) : '';
      if (!rawUrl || !/^https?:\/\//i.test(rawUrl) || seenUrls.has(rawUrl)) continue;

      let host = '';
      try {
        host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        continue;
      }
      if (!host || EXCLUDED_REVIEW_HOSTS.has(host) || EXCLUDED_REVIEW_HOSTS.has(`www.${host}`)) continue;

      const headline = cleanWikiField((body.match(/(?:^|\|)\s*title\s*=\s*([^|\n]+)/i) || [])[1] || '');
      if (!headline || headline.length < 4) continue;

      const pubField = cleanWikiField(
        (body.match(/(?:^|\|)\s*(?:work|website|newspaper|magazine|publisher)\s*=\s*([^|\n]+)/i) || [])[1] || ''
      );
      const dateRaw = cleanWikiField((body.match(/(?:^|\|)\s*date\s*=\s*([^|\n]+)/i) || [])[1] || '');
      const publishedAt = formatWikiDate(dateRaw);

      // Skip clearly non-review citations (box office, awards, nominations, trailers, ratings aggregators)
      if (/\b(box office|opening weekend|grosses?|highest[- ]grossing|surpass(?:es|ed)?|overtakes?|billion|million\s+debut|cinemascore|rotten tomatoes|metacritic|oscars?|academy awards?|golden globes?|emmy|bafta|nomination|nominations|winners?|shortlist|renewed|canceled|cancelled|season\s+order|release date|premiere date|trailer|teaser|casting|joins cast|cast\s+as|merchandise|soundtrack|blu-ray|dvd|streaming\s+chart|viewership|nielsen)\b/i.test(headline) &&
        !/\breview\b/i.test(headline)) {
        continue;
      }
      if (/\b(?:box-office|boxoffice|news|awards?|interview)\b/i.test(rawUrl) && !/\breview\b/i.test(headline) && !/\breview/i.test(rawUrl)) {
        continue;
      }

      // Check domain lookup
      let known = WIKI_DOMAIN_OUTLETS.get(host);
      if (!known) {
        const parts = host.split('.');
        if (parts.length > 2) {
          known = WIKI_DOMAIN_OUTLETS.get(parts.slice(-2).join('.')) || WIKI_DOMAIN_OUTLETS.get(parts.slice(-3).join('.'));
        }
      }

      const outlet = known?.name || pubField || host;
      const normOutlet = outlet.toLowerCase().trim();
      const topMeta = TOP_REVIEW_OUTLETS.get(normOutlet);

      let score = sec.boost;
      if (known?.role === 'guardian' || known?.role === 'ebert') score += 55;
      else if (known) score += 30;
      else if (topMeta) score += topMeta.boost;

      if (/\breview\b/i.test(headline)) score += 40;
      if (/\/reviews?(\/|$|-)/i.test(rawUrl)) score += 30;

      const normHeadline = normalizeText(headline);
      if (normTitle && normHeadline.includes(normTitle)) score += 20;
      else if (titleTokens.length && titleTokens.some((tok) => normHeadline.includes(tok))) score += 8;

      if (season != null && Number.isFinite(Number(season))) {
        const sRe = new RegExp(`\\b(?:season|series)\\s*0?${Number(season)}\\b`, 'i');
        if (sRe.test(headline) || sRe.test(rawUrl)) score += 25;
      }

      if (score < 20) continue;

      seenUrls.add(rawUrl);
      candidates.push({
        role: known?.role || null,
        outlet,
        normOutlet,
        sourceHost: host,
        accent: known?.accent || topMeta?.accent || '#38bdf8',
        primary: {
          title: headline,
          url: rawUrl,
          publishedAt,
          starSnippet: (headline.match(/(★+½?|\d+(?:\.\d+)?\/5\s*stars?)/i) || [])[1] || null,
          score
        }
      });
    }
  }

  candidates.sort((a, b) => b.primary.score - a.primary.score);
  return candidates;
}

async function fetchBingNewsFallbackReviews(title, year, type, excludeOutlets, neededCount, scoreOptions = {}) {
  if (neededCount <= 0) return [];
  const cleanTitle = stripDiacritics(title).trim();
  const season = scoreOptions.season ?? null;
  const seasonPart = season != null ? `season ${season}` : '';
  const kindWord = type === 'series' ? 'TV review' : 'movie review';
  const queries = [
    `"${cleanTitle}" ${seasonPart} ${kindWord} ${year || ''}`.replace(/\s+/g, ' ').trim(),
    `"${cleanTitle}" ${seasonPart} review`.replace(/\s+/g, ' ').trim()
  ];

  const byOutlet = new Map();
  const seenUrls = new Set();

  for (const q of queries) {
    try {
      const rssUrl = `https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss`;
      const res = await fetchWithTimeout(rssUrl, { headers: RSS_HEADERS }, 5000);
      if (!res.ok) continue;
      const items = parseBingRssItems(await res.text());
      for (const item of items) {
        if (!item.url || seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);

        let outletName = item.source;
        if (!outletName) {
          try {
            outletName = new URL(item.url).hostname.replace(/^www\./, '');
          } catch {
            continue;
          }
        }
        const normOutlet = outletName.toLowerCase().trim();
        if (excludeOutlets.has(normOutlet)) continue;

        let sourceHost = '';
        try {
          sourceHost = new URL(item.url).hostname.toLowerCase();
        } catch {
          // ignore
        }
        if (sourceHost && (EXCLUDED_REVIEW_HOSTS.has(sourceHost) || EXCLUDED_REVIEW_HOSTS.has(sourceHost.replace(/^www\./, '')))) {
          continue;
        }

        const suffixRe = new RegExp(`\\s*[-–|]\\s*${escapeRegExp(outletName)}$`, 'i');
        const scored = scoreReviewCandidate(item, cleanTitle, year, suffixRe, { ...scoreOptions, type });
        if (scored.score < 25) continue;

        // Guard against spin-off/unrelated titles like "'Stealing Pulp Fiction' Review"
        const normCleanTitle = normalizeText(cleanTitle);
        const quotedTitleMatch = item.rawTitle.match(/['‘“"]([^'’”"]{3,80})['’”"]/);
        if (quotedTitleMatch && normCleanTitle) {
          const normQuoted = normalizeText(quotedTitleMatch[1]);
          if (normQuoted.includes(normCleanTitle) && normQuoted !== normCleanTitle) {
            const stripped = normQuoted.replace(new RegExp(`\\b(?:season|series)\\s*\\d+\\b`, 'g'), '').trim();
            if (stripped !== normCleanTitle && !stripped.startsWith(`${normCleanTitle} `)) {
              continue;
            }
          }
        }

        const prestige = TOP_REVIEW_OUTLETS.get(normOutlet);
        const finalScore = scored.score + (prestige ? prestige.boost : 0);

        if (!byOutlet.has(normOutlet)) {
          byOutlet.set(normOutlet, {
            outlet: outletName,
            accent: prestige ? prestige.accent : '#38bdf8',
            sourceHost,
            candidates: []
          });
        }
        byOutlet.get(normOutlet).candidates.push({ ...scored, finalScore });
      }
      if (byOutlet.size >= neededCount) break;
    } catch {
      // continue to next query
    }
  }

  return [...byOutlet.values()]
    .map((group) => {
      group.candidates.sort((a, b) => b.finalScore - a.finalScore);
      return { ...group, bestScore: group.candidates[0].finalScore };
    })
    .sort((a, b) => b.bestScore - a.bestScore)
    .slice(0, neededCount)
    .map((group, idx) => {
      const seasonSearch = season != null ? ` season ${season}` : '';
      const searchUrl = group.sourceHost
        ? `https://www.google.com/search?q=${encodeURIComponent(`site:${group.sourceHost} "${title}"${seasonSearch} review`)}`
        : `https://www.google.com/search?q=${encodeURIComponent(`"${group.outlet}" "${title}"${seasonSearch} review`)}`;
      return {
        id: `bing-${idx}-${group.outlet.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
        outlet: group.outlet,
        accent: group.accent,
        primary: group.candidates[0],
        alternates: group.candidates.slice(1, 2),
        searchUrl
      };
    });
}

async function fetchGoogleNewsOutlet(
  siteDomain,
  title,
  year,
  outletSuffixRegex,
  extraKeywords = 'review',
  scoreOptions = {}
) {
  const season = scoreOptions.season ?? null;
  const seasonPart = season != null ? `"season ${season}"` : '';
  const queries = [];
  if (year) {
    queries.push(`site:${siteDomain} "${title}" ${seasonPart} ${extraKeywords} ${year}`.replace(/\s+/g, ' ').trim());
  }
  queries.push(`site:${siteDomain} "${title}" ${seasonPart} ${extraKeywords}`.replace(/\s+/g, ' ').trim());

  const seenUrls = new Set();
  const scored = [];

  for (const q of queries.slice(0, 2)) {
    try {
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
      const res = await fetchWithTimeout(rssUrl, { headers: RSS_HEADERS }, 2500);
      if (!res.ok) break;
      const items = parseRssItems(await res.text());
      for (const item of items) {
        if (!item.url || seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);
        const s = scoreReviewCandidate(item, title, year, outletSuffixRegex, scoreOptions);
        if (s.score >= MIN_REVIEW_SCORE) scored.push(s);
      }
      if (scored.length > 0 || items.length === 0) break;
    } catch {
      break;
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return {
    primary: scored[0] || null,
    alternates: scored.slice(1, 3)
  };
}

async function fetchGuardianReview(title, year, type, scoreOptions = {}) {
  const season = scoreOptions.season ?? null;
  const searchQuery = season != null ? `${title} season ${season} review` : `${title} review`;
  const searchUrl = `https://www.theguardian.com/search?q=${encodeURIComponent(searchQuery)}`;
  const rssResult = await fetchGoogleNewsOutlet(
    'theguardian.com',
    title,
    year,
    /\s*[-–|]\s*The Guardian$/i,
    'review',
    { ...scoreOptions, type }
  );
  return {
    outlet: 'The Guardian',
    primary: rssResult.primary,
    alternates: rssResult.alternates,
    searchUrl
  };
}

async function fetchRogerEbertReview(title, year, type = 'movie', scoreOptions = {}) {
  const season = scoreOptions.season ?? null;
  const searchQuery = season != null ? `${title} season ${season}` : title;
  const searchUrl = `https://www.rogerebert.com/search?utf8=%E2%9C%93&q=${encodeURIComponent(searchQuery)}`;
  const rssResult = await fetchGoogleNewsOutlet(
    'rogerebert.com',
    title,
    year,
    /\s*[-–|]\s*Roger Ebert$/i,
    'review',
    { ...scoreOptions, type, isReviewSite: true }
  );
  return {
    outlet: 'RogerEbert.com',
    primary: rssResult.primary,
    alternates: rssResult.alternates,
    searchUrl
  };
}

async function fetchFallbackTopReviews(title, year, type, excludeOutlets, neededCount, scoreOptions = {}) {
  if (neededCount <= 0) return [];
  const cleanTitle = stripDiacritics(title).trim();
  const kindWord = type === 'series' ? 'TV' : 'movie';
  const season = scoreOptions.season ?? null;
  const seasonPart = season != null ? `"season ${season}"` : '';
  const queries = [
    `intitle:"${cleanTitle}" ${seasonPart} review`.replace(/\s+/g, ' ').trim(),
    `"${cleanTitle}" ${seasonPart} ${kindWord} review ${year || ''}`.replace(/\s+/g, ' ').trim()
  ];

  const byOutlet = new Map();
  const relaxedByOutlet = new Map();
  const seenUrls = new Set();

  for (const q of queries) {
    try {
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
      const res = await fetchWithTimeout(rssUrl, { headers: RSS_HEADERS }, 2500);
      if (!res.ok) break;
      const items = parseRssItems(await res.text());
      for (const item of items) {
        if (!item.url || seenUrls.has(item.url)) continue;
        seenUrls.add(item.url);

        let outletName = item.source;
        if (!outletName) {
          const tail = item.rawTitle.match(/\s+[-–|]\s+([^-–|]+)$/);
          if (tail) outletName = tail[1].trim();
        }
        if (!outletName) continue;

        const normOutlet = outletName.toLowerCase().trim();
        if (excludeOutlets.has(normOutlet)) continue;

        let sourceHost = '';
        if (item.sourceUrl) {
          try {
            sourceHost = new URL(item.sourceUrl).hostname.toLowerCase();
          } catch {
            // ignore
          }
        }
        if (sourceHost && EXCLUDED_REVIEW_HOSTS.has(sourceHost)) continue;

        const suffixRe = new RegExp(`\\s*[-–|]\\s*${escapeRegExp(outletName)}$`, 'i');
        const scored = scoreReviewCandidate(item, cleanTitle, year, suffixRe, { ...scoreOptions, type });
        if (scored.score < 35) continue;

        const prestige = TOP_REVIEW_OUTLETS.get(normOutlet);
        const finalScore = scored.score + (prestige ? prestige.boost : 0);
        const targetMap = scored.score >= MIN_REVIEW_SCORE ? byOutlet : relaxedByOutlet;

        if (!targetMap.has(normOutlet)) {
          targetMap.set(normOutlet, {
            outlet: outletName,
            accent: prestige ? prestige.accent : '#38bdf8',
            sourceHost,
            candidates: []
          });
        }
        targetMap.get(normOutlet).candidates.push({ ...scored, finalScore });
      }
      if (byOutlet.size >= neededCount || items.length === 0) break;
    } catch {
      break;
    }
  }

  const chosenMap = byOutlet.size > 0 ? byOutlet : relaxedByOutlet;
  const rankedOutlets = [...chosenMap.values()]
    .map((group) => {
      group.candidates.sort((a, b) => b.finalScore - a.finalScore);
      return {
        ...group,
        bestScore: group.candidates[0].finalScore
      };
    })
    .sort((a, b) => b.bestScore - a.bestScore)
    .slice(0, neededCount);

  return rankedOutlets.map((group, idx) => {
    const primary = group.candidates[0];
    const alternates = group.candidates.slice(1, 2);
    const seasonSearch = season != null ? ` season ${season}` : '';
    const searchUrl = group.sourceHost
      ? `https://www.google.com/search?q=${encodeURIComponent(`site:${group.sourceHost} "${title}"${seasonSearch} review`)}`
      : `https://www.google.com/search?q=${encodeURIComponent(`"${group.outlet}" "${title}"${seasonSearch} review`)}`;
    return {
      id: `fallback-${idx}-${group.outlet.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      outlet: group.outlet,
      accent: group.accent,
      primary,
      alternates,
      searchUrl
    };
  });
}

function mergeReviewSources({ title, year, type, season = null, guardian, rogerEbert, rssFallbacks = [], wikiCandidates = [], bingFallbacks = [] }) {
  const usedOutlets = new Set();
  const reviewItems = [];

  const pushItem = (item) => {
    if (!item || !item.primary || reviewItems.length >= 2) return;
    const key = String(item.outlet || '').toLowerCase().trim();
    if (!key || usedOutlets.has(key)) return;
    usedOutlets.add(key);
    reviewItems.push(item);
  };

  // 1. Prefer Guardian & RogerEbert from RSS first, then Wikipedia citations
  let resolvedGuardian = guardian;
  if (!resolvedGuardian?.primary) {
    const wikiG = wikiCandidates.find((c) => c.role === 'guardian');
    if (wikiG) {
      resolvedGuardian = {
        outlet: 'The Guardian',
        primary: wikiG.primary,
        alternates: [],
        searchUrl: guardian?.searchUrl || `https://www.theguardian.com/search?q=${encodeURIComponent(`${title} review`)}`
      };
    }
  }

  let resolvedEbert = rogerEbert;
  if (!resolvedEbert?.primary) {
    const wikiE = wikiCandidates.find((c) => c.role === 'ebert');
    if (wikiE) {
      resolvedEbert = {
        outlet: 'RogerEbert.com',
        primary: wikiE.primary,
        alternates: [],
        searchUrl: rogerEbert?.searchUrl || `https://www.rogerebert.com/search?utf8=%E2%9C%93&q=${encodeURIComponent(title)}`
      };
    }
  }

  if (resolvedGuardian?.primary) {
    pushItem({ ...resolvedGuardian, id: 'guardian', accent: '#fbbf24' });
  }
  if (resolvedEbert?.primary) {
    pushItem({ ...resolvedEbert, id: 'ebert', accent: '#ef4444' });
  }

  // 2. Fill remaining slots with popular/available RSS fallbacks
  for (const fb of rssFallbacks) {
    if (reviewItems.length >= 2) break;
    pushItem(fb);
  }

  // 3. Fill remaining slots with Wikipedia Critical Response citations (direct publisher URLs)
  const seasonSearch = season != null ? ` season ${season}` : '';
  for (let i = 0; i < wikiCandidates.length && reviewItems.length < 2; i++) {
    const wc = wikiCandidates[i];
    if (usedOutlets.has(wc.normOutlet)) continue;
    const searchUrl = wc.sourceHost
      ? `https://www.google.com/search?q=${encodeURIComponent(`site:${wc.sourceHost} "${title}"${seasonSearch} review`)}`
      : `https://www.google.com/search?q=${encodeURIComponent(`"${wc.outlet}" "${title}"${seasonSearch} review`)}`;
    pushItem({
      id: `wiki-${i}-${wc.normOutlet.replace(/[^a-z0-9]+/g, '-')}`,
      outlet: wc.outlet,
      accent: wc.accent,
      primary: wc.primary,
      alternates: [],
      searchUrl
    });
  }

  // 4. Fill remaining slots with Bing News RSS fallbacks
  for (const bf of bingFallbacks) {
    if (reviewItems.length >= 2) break;
    pushItem(bf);
  }

  return {
    items: reviewItems,
    guardian: resolvedGuardian,
    rogerEbert: resolvedEbert,
    season: season != null ? Number(season) : null
  };
}

async function fetchReviewsForTitle({ title, year, type, season = null, context = {} }) {
  const scoreOptions = { type, season, context };
  const excludeOutlets = new Set(['the guardian', 'guardian', 'rogerebert.com', 'roger ebert']);

  const [guardianRes, ebertRes, fallbackRes] = await Promise.allSettled([
    fetchGuardianReview(title, year, type, scoreOptions),
    fetchRogerEbertReview(title, year, type, scoreOptions),
    fetchFallbackTopReviews(title, year, type, excludeOutlets, 2, scoreOptions)
  ]);

  const guardian = guardianRes.status === 'fulfilled' ? guardianRes.value : {
    outlet: 'The Guardian',
    primary: null,
    alternates: [],
    searchUrl: `https://www.theguardian.com/search?q=${encodeURIComponent(`${title} review`)}`
  };
  const rogerEbert = ebertRes.status === 'fulfilled' ? ebertRes.value : {
    outlet: 'RogerEbert.com',
    primary: null,
    alternates: [],
    searchUrl: `https://www.rogerebert.com/search?utf8=%E2%9C%93&q=${encodeURIComponent(title)}`
  };
  const rssFallbacks = fallbackRes.status === 'fulfilled' ? fallbackRes.value : [];

  const merged = mergeReviewSources({
    title,
    year,
    type,
    season,
    guardian,
    rogerEbert,
    rssFallbacks
  });

  return merged;
}

function buildSerializdShowUrl(title, tmdbId) {
  if (!tmdbId) {
    return `https://www.serializd.com/search?q=${encodeURIComponent(title)}`;
  }
  const slug = stripDiacritics(title)
    .replace(/&/g, 'and')
    .replace(/[’']/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return slug
    ? `https://www.serializd.com/show/${slug}-${tmdbId}`
    : `https://www.serializd.com/show/${tmdbId}`;
}

function buildSeasons(videos = [], tvEpisodes = []) {
  const tvByKey = new Map();
  if (Array.isArray(tvEpisodes)) {
    for (const ep of tvEpisodes) {
      const s = Number(ep?.season) || 0;
      const e = Number(ep?.number) || 0;
      if (s > 0 && e > 0) tvByKey.set(`${s}:${e}`, ep);
    }
  }

  const map = new Map();
  const hasCinemeta = Array.isArray(videos) && videos.length > 0;
  if (hasCinemeta) {
    const regular = videos.filter((v) => Number(v.season) > 0);
    const pool = regular.length ? regular : videos;
    for (const ep of pool) {
      const seasonNum = Number(ep.season) || 0;
      const epNum = Number(ep.episode || ep.number) || 0;
      const tv = tvByKey.get(`${seasonNum}:${epNum}`) || null;
      const tvRating = tv?.rating?.average != null ? Number(tv.rating.average) : null;
      const tvSummary = tv?.summary ? decodeHtml(tv.summary).trim() : '';
      if (!map.has(seasonNum)) map.set(seasonNum, []);
      map.get(seasonNum).push({
        id: ep.id || `${seasonNum}:${epNum}`,
        season: seasonNum,
        episode: epNum,
        name: ep.name || ep.title || tv?.name || `Episode ${epNum || ''}`,
        overview: (ep.overview || ep.description || tvSummary || '').trim(),
        thumbnail: ep.thumbnail || tv?.image?.medium || tv?.image?.original || '',
        released: ep.released || ep.firstAired || tv?.airdate || '',
        runtime: Number(tv?.runtime) || null,
        rating: Number.isFinite(tvRating) ? Number(tvRating.toFixed(1)) : null
      });
    }
  } else if (Array.isArray(tvEpisodes) && tvEpisodes.length) {
    for (const ep of tvEpisodes) {
      const seasonNum = Number(ep?.season) || 0;
      const epNum = Number(ep?.number) || 0;
      if (seasonNum <= 0 || epNum <= 0) continue;
      const tvRating = ep?.rating?.average != null ? Number(ep.rating.average) : null;
      if (!map.has(seasonNum)) map.set(seasonNum, []);
      map.get(seasonNum).push({
        id: `${seasonNum}:${epNum}`,
        season: seasonNum,
        episode: epNum,
        name: ep.name || `Episode ${epNum}`,
        overview: ep.summary ? decodeHtml(ep.summary).trim() : '',
        thumbnail: ep.image?.medium || ep.image?.original || '',
        released: ep.airdate || '',
        runtime: Number(ep.runtime) || null,
        rating: Number.isFinite(tvRating) ? Number(tvRating.toFixed(1)) : null
      });
    }
  }

  return [...map.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season, episodes]) => ({
      season,
      episodes: episodes.sort((a, b) => a.episode - b.episode)
    }));
}

function buildPulseMap(seasons = [], avgRuntimeStr = '') {
  if (!Array.isArray(seasons) || !seasons.length) return null;
  const flat = [];
  const seasonAverages = [];
  let totalMinutes = 0;
  const fallbackMinMatch = String(avgRuntimeStr || '').match(/(\d+)/);
  const fallbackMin = fallbackMinMatch ? Number(fallbackMinMatch[1]) : 0;

  for (const s of seasons) {
    if (Number(s.season) <= 0) continue;
    const eps = Array.isArray(s.episodes) ? s.episodes : [];
    const rated = [];
    for (const ep of eps) {
      const r = ep?.rating != null && Number.isFinite(Number(ep.rating)) ? Number(ep.rating) : null;
      if (r != null) rated.push(r);
      totalMinutes += Number(ep.runtime) || fallbackMin || 0;
      flat.push({
        season: Number(ep.season),
        episode: Number(ep.episode),
        name: ep.name || `Episode ${ep.episode}`,
        rating: r,
        overview: ep.overview || '',
        released: ep.released || '',
        runtime: ep.runtime || null
      });
    }
    seasonAverages.push({
      season: Number(s.season),
      count: eps.length,
      ratedCount: rated.length,
      average: rated.length ? Number((rated.reduce((a, b) => a + b, 0) / rated.length).toFixed(2)) : null
    });
  }

  const totalEpisodes = flat.length;
  if (!totalEpisodes) return null;

  const bingeHours = totalMinutes > 0 ? Math.round((totalMinutes / 60) * 10) / 10 : null;
  const bingeLabel = bingeHours != null
    ? `${totalEpisodes} eps · ~${bingeHours % 1 === 0 ? bingeHours : bingeHours.toFixed(1)}h total`
    : `${totalEpisodes} eps · ${seasonAverages.length} season${seasonAverages.length === 1 ? '' : 's'}`;

  const ratedEps = flat.filter((e) => e.rating != null);
  if (!ratedEps.length) {
    return {
      hasRatings: false,
      totalEpisodes,
      ratedCount: 0,
      averageRating: null,
      minRating: null,
      maxRating: null,
      peak: null,
      lowest: null,
      hook: null,
      trend: null,
      seasonAverages,
      bingeLabel,
      episodes: flat
    };
  }

  const avg = ratedEps.reduce((sum, e) => sum + e.rating, 0) / ratedEps.length;
  let peak = ratedEps[0];
  let lowest = ratedEps[0];
  for (const e of ratedEps) {
    if (e.rating > peak.rating) peak = e;
    if (e.rating < lowest.rating) lowest = e;
  }

  // "The Hook": first episode jumping noticeably above opening baseline
  let hook = null;
  if (ratedEps.length >= 3) {
    const startBaseline = ratedEps.length >= 4
      ? (ratedEps[0].rating + ratedEps[1].rating) / 2
      : ratedEps[0].rating;
    const candidate = ratedEps.slice(1, Math.min(ratedEps.length, 10)).find(
      (e) => e.rating - startBaseline >= 0.4 && e.rating >= Math.max(7.2, avg - 0.1)
    );
    if (candidate) {
      hook = {
        season: candidate.season,
        episode: candidate.episode,
        name: candidate.name,
        rating: candidate.rating,
        jumpFromStart: Number((candidate.rating - startBaseline).toFixed(1))
      };
    }
  }

  // Season / trajectory trend label
  let trend = { label: 'Consistent', tone: 'good', detail: 'Steady quality across its run' };
  const spread = peak.rating - lowest.rating;
  const ratedSeasons = seasonAverages.filter((s) => s.average != null);
  if (ratedSeasons.length >= 2) {
    const first = ratedSeasons[0].average;
    const last = ratedSeasons[ratedSeasons.length - 1].average;
    const bestS = ratedSeasons.reduce((a, b) => (b.average > a.average ? b : a));
    const worstS = ratedSeasons.reduce((a, b) => (b.average < a.average ? b : a));
    if (last - first >= 0.5) {
      trend = { label: 'Gets better', tone: 'peak', detail: `S${last > first ? ratedSeasons[ratedSeasons.length - 1].season : 1} averages ${(last - first).toFixed(1)} higher than S${ratedSeasons[0].season}` };
    } else if (first - last >= 0.55) {
      trend = { label: 'Peaks early', tone: 'warn', detail: `Strongest in S${bestS.season} (${bestS.average.toFixed(1)} avg)` };
    } else if (bestS.average - worstS.average >= 0.65 && worstS.season !== ratedSeasons[0].season) {
      trend = { label: `Dip in S${worstS.season}`, tone: 'warn', detail: `S${worstS.season} drops to ${worstS.average.toFixed(1)} avg before/after S${bestS.season}` };
    } else if (spread >= 2.0) {
      trend = { label: 'Highs & lows', tone: 'neutral', detail: `${spread.toFixed(1)}-point spread between lowest and peak` };
    } else if (avg >= 8.2 && spread <= 1.2) {
      trend = { label: 'All-timer run', tone: 'peak', detail: 'Rarely misses across episodes' };
    }
  } else if (ratedEps.length >= 4) {
    const half = Math.floor(ratedEps.length / 2);
    const firstHalf = ratedEps.slice(0, half).reduce((s, e) => s + e.rating, 0) / half;
    const secondHalf = ratedEps.slice(half).reduce((s, e) => s + e.rating, 0) / (ratedEps.length - half);
    if (secondHalf - firstHalf >= 0.45) {
      trend = { label: 'Builds momentum', tone: 'peak', detail: 'Second half climbs strongly' };
    } else if (firstHalf - secondHalf >= 0.55) {
      trend = { label: 'Front-loaded', tone: 'warn', detail: 'Stronger opening half than finish' };
    }
  }

  return {
    hasRatings: true,
    totalEpisodes,
    ratedCount: ratedEps.length,
    averageRating: Number(avg.toFixed(2)),
    minRating: lowest.rating,
    maxRating: peak.rating,
    peak,
    lowest,
    hook,
    trend,
    seasonAverages,
    bingeLabel,
    episodes: flat
  };
}

export async function getTitleCore(type, imdbId) {
  const normType = type === 'series' ? 'series' : 'movie';
  const fullCacheKey = `title:${normType}:${imdbId}`;
  const fullCached = getCache(fullCacheKey);
  if (fullCached) {
    return {
      ...fullCached,
      enrichmentPending: false
    };
  }

  const coreCacheKey = `title-core:${normType}:${imdbId}`;
  const coreCached = getCache(coreCacheKey);
  if (coreCached) {
    return {
      ...coreCached,
      enrichmentPending: true
    };
  }

  const [cinemetaRes, tvmazeRes] = await Promise.allSettled([
    fetchCinemeta(normType, imdbId),
    normType === 'series' ? fetchTVMaze(imdbId) : Promise.resolve(null)
  ]);

  const meta = cinemetaRes.status === 'fulfilled' ? cinemetaRes.value : null;
  const tvmaze = tvmazeRes.status === 'fulfilled' ? tvmazeRes.value : null;

  if (!meta && !tvmaze) {
    const err = new Error('Title metadata not found from upstream providers');
    err.statusCode = 404;
    throw err;
  }

  const tvEpisodes = normType === 'series' && tvmaze?.id
    ? await fetchTVMazeEpisodes(tvmaze.id)
    : [];

  const title = meta?.name || tvmaze?.name || imdbId;
  const year = String(
    meta?.year || meta?.releaseInfo || (tvmaze?.premiered ? tvmaze.premiered.slice(0, 4) : '')
  ).slice(0, 4);
  const tmdbId = meta?.moviedb_id || null;

  const imdbScore =
    (meta?.imdbRating ? String(meta.imdbRating) : null) ||
    (tvmaze?.rating?.average ? String(tvmaze.rating.average) : null);
  const metaDesc = (meta?.description || '').trim();
  const tvDesc = tvmaze?.summary ? decodeHtml(tvmaze.summary) : '';
  const isTruncated = /\.\.\.$|…$/.test(metaDesc);
  const description =
    (!isTruncated && metaDesc) ||
    (tvDesc && tvDesc.length > metaDesc.length ? tvDesc : '') ||
    metaDesc ||
    'No synopsis available.';

  const genres =
    (Array.isArray(meta?.genres) && meta.genres.length && meta.genres) ||
    (Array.isArray(meta?.genre) && meta.genre.length && meta.genre) ||
    (Array.isArray(tvmaze?.genres) && tvmaze.genres) ||
    [];

  const socialPlatform = normType === 'series' ? 'Serializd' : 'Letterboxd';
  const socialUrl =
    normType === 'series'
      ? buildSerializdShowUrl(title, tmdbId)
      : `https://letterboxd.com/imdb/${imdbId}/`;

  const corePayload = {
    imdbId,
    tmdbId,
    type: normType,
    title,
    year,
    releaseInfo: meta?.releaseInfo || year,
    runtime: meta?.runtime || (tvmaze?.averageRuntime ? `${tvmaze.averageRuntime} min` : ''),
    status: meta?.status || tvmaze?.status || '',
    network: tvmaze?.webChannel?.name || tvmaze?.network?.name || '',
    country: meta?.country || '',
    description,
    awards: meta?.awards || '',
    genres,
    director: Array.isArray(meta?.director) ? meta.director : [],
    writer: Array.isArray(meta?.writer) ? meta.writer : [],
    cast: Array.isArray(meta?.cast) ? meta.cast : [],
    artwork: {
      poster: meta?.poster || tvmaze?.image?.original || tvmaze?.image?.medium || `https://images.metahub.space/poster/medium/${imdbId}/img`,
      background: meta?.background || `https://images.metahub.space/background/medium/${imdbId}/img`,
      logo: meta?.logo || `https://images.metahub.space/logo/medium/${imdbId}/img`
    },
    ratings: {
      social: {
        platform: socialPlatform,
        communityScore: null,
        communityCount: null,
        url: socialUrl
      },
      imdb: {
        score: imdbScore,
        url: `https://www.imdb.com/title/${imdbId}/`
      },
      rottenTomatoes: {
        tomatometer: null,
        audienceScore: null,
        reviewCount: null,
        averageRating: null,
        certified: false,
        url: `https://www.rottentomatoes.com/search?search=${encodeURIComponent(title)}`
      },
      metacritic: {
        score: null
      },
      tvmaze: {
        score: tvmaze?.rating?.average ? String(tvmaze.rating.average) : null,
        url: tvmaze?.url || null
      }
    },
    reviews: {
      items: [],
      guardian: { outlet: 'The Guardian', primary: null, alternates: [] },
      rogerEbert: { outlet: 'RogerEbert.com', primary: null, alternates: [] },
      season: null
    },
    seasons: normType === 'series' ? buildSeasons(meta?.videos || [], tvEpisodes) : [],
    pulse: null
  };
  if (normType === 'series') {
    corePayload.pulse = buildPulseMap(corePayload.seasons, corePayload.runtime);
  }

  setCache(coreCacheKey, corePayload, TITLE_TTL_MS);
  return {
    ...corePayload,
    enrichmentPending: true
  };
}

export async function enrichTitleDetails(type, imdbId, titleHint = '', yearHint = '') {
  const normType = type === 'series' ? 'series' : 'movie';
  const cacheKey = `title:${normType}:${imdbId}`;
  const cached = getCache(cacheKey);
  if (cached) {
    return {
      ...cached,
      enrichmentPending: false
    };
  }

  let core = null;
  try {
    core = await getTitleCore(normType, imdbId);
  } catch (err) {
    if (!titleHint) throw err;
  }

  const title = core?.title || String(titleHint || imdbId).trim();
  const year = core?.year || String(yearHint || '').slice(0, 4);
  const context = {
    director: core?.director || [],
    cast: core?.cast || [],
    network: core?.network || ''
  };

  const [rtRes, wikiRes, lbRes, reviewsRes] = await Promise.allSettled([
    fetchRottenTomatoes(title, year, normType),
    fetchWikipediaReception(title, year, normType),
    normType === 'movie' ? fetchLetterboxdRating(title, year, imdbId) : Promise.resolve(null),
    fetchReviewsForTitle({ title, year, type: normType, context })
  ]);

  const rt = rtRes.status === 'fulfilled' && rtRes.value ? rtRes.value : {
    tomatometer: null,
    audienceScore: null,
    reviewCount: null,
    averageRating: null,
    certified: false,
    pageMatched: false,
    url: `https://www.rottentomatoes.com/search?search=${encodeURIComponent(title)}`,
    source: 'fallback'
  };
  const wiki = wikiRes.status === 'fulfilled' ? wikiRes.value : null;
  const lb = lbRes.status === 'fulfilled' ? lbRes.value : null;
  let reviews = reviewsRes.status === 'fulfilled'
    ? reviewsRes.value
    : (core?.reviews || {
      items: [],
      guardian: { outlet: 'The Guardian', primary: null, alternates: [] },
      rogerEbert: { outlet: 'RogerEbert.com', primary: null, alternates: [] },
      season: null
    });

  // Backfill missing reviews from Wikipedia Critical Response citations (works reliably on Workers)
  // and Bing News RSS if still < 2 items.
  if (!Array.isArray(reviews.items) || reviews.items.length < 2) {
    const wikiCandidates = wiki?.wikitext
      ? extractCriticReviewsFromWikitext(wiki.wikitext, title, year, normType, null)
      : [];
    const existingOutlets = new Set(
      (reviews.items || []).map((i) => String(i.outlet || '').toLowerCase().trim())
    );
    let bingFallbacks = [];
    const projectedCount = new Set([
      ...existingOutlets,
      ...wikiCandidates.slice(0, 4).map((c) => c.normOutlet)
    ]).size;
    if (projectedCount < 2) {
      bingFallbacks = await fetchBingNewsFallbackReviews(
        title,
        year,
        normType,
        existingOutlets,
        2,
        { type: normType, season: null, context }
      );
    }
    const rssFallbacks = (reviews.items || []).filter((i) => i.id !== 'guardian' && i.id !== 'ebert');
    reviews = mergeReviewSources({
      title,
      year,
      type: normType,
      season: null,
      guardian: reviews.guardian,
      rogerEbert: reviews.rogerEbert,
      rssFallbacks,
      wikiCandidates,
      bingFallbacks
    });
  }

  const tomatometer = core?.ratings?.rottenTomatoes?.tomatometer || rt.tomatometer || (!rt.pageMatched ? wiki?.rtPercent : null) || null;
  const metacritic = core?.ratings?.metacritic?.score || wiki?.metacritic || null;

  const wikiDesc = (wiki?.description || '').trim();
  const coreDesc = !core || core.description === 'No synopsis available.' ? '' : core.description;
  const isTruncated = /\.\.\.$|…$/.test(coreDesc);
  const description =
    (!isTruncated && coreDesc) ||
    (wikiDesc && wikiDesc.length > coreDesc.length ? wikiDesc : '') ||
    coreDesc ||
    wikiDesc ||
    'No synopsis available.';

  const socialUrl =
    normType === 'series'
      ? (core?.ratings?.social?.url || buildSerializdShowUrl(title, core?.tmdbId || null))
      : (lb?.url || core?.ratings?.social?.url || `https://letterboxd.com/imdb/${imdbId}/`);
  const communityScore =
    normType === 'movie'
      ? (lb?.score ?? core?.ratings?.social?.communityScore ?? null)
      : null;
  const communityCount = normType === 'movie' ? (lb?.count ?? null) : null;

  const payload = {
    ...(core || { imdbId, type: normType, title, year, seasons: [] }),
    description,
    ratings: {
      ...(core?.ratings || {}),
      social: {
        ...(core?.ratings?.social || { platform: normType === 'series' ? 'Serializd' : 'Letterboxd' }),
        communityScore,
        communityCount,
        url: socialUrl
      },
      rottenTomatoes: {
        tomatometer,
        audienceScore: rt.audienceScore || null,
        reviewCount: rt.reviewCount || null,
        averageRating: rt.averageRating || null,
        certified: Boolean(rt.certified),
        url: rt.url
      },
      metacritic: {
        score: metacritic
      }
    },
    reviews
  };
  delete payload.enrichmentPending;

  if (core) {
    setCache(cacheKey, payload, TITLE_TTL_MS);
  }
  return {
    ...payload,
    enrichmentPending: false
  };
}

export async function getSeriesSeasonReviews(imdbId, titleHint = '', seasonParam = null) {
  const seasonNum = seasonParam != null && seasonParam !== '' && seasonParam !== 'all'
    ? Number(seasonParam)
    : null;

  if (seasonNum == null || !Number.isInteger(seasonNum) || seasonNum <= 0) {
    const full = await enrichTitleDetails('series', imdbId, titleHint);
    return full.reviews;
  }

  const cacheKey = `reviews:series:${imdbId}:s${seasonNum}`;
  const cached = getCache(cacheKey);
  if (cached) return cached;

  let core = null;
  try {
    core = await getTitleCore('series', imdbId);
  } catch (err) {
    if (!titleHint) throw err;
  }

  const title = core?.title || String(titleHint || imdbId).trim();
  const seasonObj = (core?.seasons || []).find((s) => s.season === seasonNum);
  const firstRelease = seasonObj?.episodes?.find((e) => e.released)?.released || '';
  const seasonYear = firstRelease ? String(firstRelease).slice(0, 4) : (core?.year || '');

  let reviews = await fetchReviewsForTitle({
    title,
    year: seasonYear || core?.year || '',
    type: 'series',
    season: seasonNum,
    context: {
      director: core?.director || [],
      cast: core?.cast || [],
      network: core?.network || ''
    }
  });

  if (!Array.isArray(reviews.items) || reviews.items.length < 2) {
    const wiki = await fetchWikipediaReception(title, core?.year || seasonYear || '', 'series').catch(() => null);
    const wikiCandidates = wiki?.wikitext
      ? extractCriticReviewsFromWikitext(wiki.wikitext, title, seasonYear || core?.year || '', 'series', seasonNum)
      : [];
    const existingOutlets = new Set(
      (reviews.items || []).map((i) => String(i.outlet || '').toLowerCase().trim())
    );
    let bingFallbacks = [];
    const projectedCount = new Set([
      ...existingOutlets,
      ...wikiCandidates.slice(0, 4).map((c) => c.normOutlet)
    ]).size;
    if (projectedCount < 2) {
      bingFallbacks = await fetchBingNewsFallbackReviews(
        title,
        seasonYear || core?.year || '',
        'series',
        existingOutlets,
        2,
        {
          type: 'series',
          season: seasonNum,
          context: {
            director: core?.director || [],
            cast: core?.cast || [],
            network: core?.network || ''
          }
        }
      );
    }
    const rssFallbacks = (reviews.items || []).filter((i) => i.id !== 'guardian' && i.id !== 'ebert');
    reviews = mergeReviewSources({
      title,
      year: seasonYear || core?.year || '',
      type: 'series',
      season: seasonNum,
      guardian: reviews.guardian,
      rogerEbert: reviews.rogerEbert,
      rssFallbacks,
      wikiCandidates,
      bingFallbacks
    });
  }

  setCache(cacheKey, reviews, TITLE_TTL_MS);
  return reviews;
}

// 7. CORS-safe Image Proxy
export async function handleImageProxy(targetUrl) {
  if (!targetUrl) {
    return new Response(JSON.stringify({ error: 'Missing url parameter' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  let parsed;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid URL' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  if (parsed.protocol !== 'https:' || !IMAGE_HOST_ALLOWLIST.has(parsed.hostname)) {
    return new Response(JSON.stringify({ error: 'Host not allowlisted' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  try {
    const upstream = await fetchWithTimeout(parsed.toString(), {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'image/*,*/*' }
    }, 8000);
    if (!upstream.ok) {
      return new Response(null, { status: upstream.status });
    }
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    if (!contentType.startsWith('image/')) {
      return new Response(JSON.stringify({ error: 'Upstream resource is not an image' }), {
        status: 415,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }
    return new Response(upstream.body, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=86400'
      }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: err?.message || 'Image fetch failed' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
}
