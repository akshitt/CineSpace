import { normalizeLanguage } from '../languages.js';

const BASE_URL = 'https://www.moviesubtitles.org';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CACHE_MAX = 200;
const movieCache = new Map();

function setMovieCache(key, value) {
  if (movieCache.size >= CACHE_MAX) {
    const oldest = movieCache.keys().next().value;
    if (oldest !== undefined) movieCache.delete(oldest);
  }
  movieCache.set(key, value);
}

const FLAG_TO_LANG = {
  en: 'en', uk: 'en', us: 'en', br: 'pb', pt: 'pt', es: 'es', fr: 'fr',
  de: 'de', it: 'it', ru: 'ru', ar: 'ar', gr: 'el', cz: 'cs', jp: 'ja',
  kr: 'ko', cn: 'zh', tw: 'zh', ua: 'uk', se: 'sv', dk: 'da', no: 'no',
  fi: 'fi', nl: 'nl', tr: 'tr', pl: 'pl', ro: 'ro', hu: 'hu', he: 'he',
  il: 'he', id: 'id', vn: 'vi', in: 'hi',
};

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
}

function normStr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function resolveMovieId(title, year, signal) {
  const key = `${normStr(title)}|${year || ''}`;
  if (!normStr(title)) return null;
  if (movieCache.has(key)) return movieCache.get(key);

  const res = await fetch(`${BASE_URL}/search.php`, {
    method: 'POST',
    signal,
    headers: {
      'User-Agent': BROWSER_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
    },
    body: `q=${encodeURIComponent(title)}`,
  });
  if (!res.ok) throw new Error(`MovieSubtitles search HTTP ${res.status}`);
  const html = await res.text();

  const targetNorm = normStr(title);
  const targetWords = new Set(targetNorm.split(' ').filter(Boolean));
  const matches = [...html.matchAll(/<a[^>]+href="(\/movie-(\d+)\.html)"[^>]*>([\s\S]*?)<\/a>/gi)];
  let best = null;

  for (const [, , movieId, rawText] of matches) {
    const text = stripTags(rawText);
    const yrMatch = text.match(/\((\d{4})\)/);
    const candYear = yrMatch ? Number(yrMatch[1]) : null;
    const cleanTitle = text.replace(/\(\d{4}\)/g, '').trim();
    const candNorm = normStr(cleanTitle);
    if (!candNorm) continue;

    const candWords = candNorm.split(' ').filter(Boolean);
    let overlap = 0;
    for (const w of candWords) {
      if (targetWords.has(w)) overlap++;
    }
    if (candNorm !== targetNorm && overlap < targetWords.size) continue;

    let score = candNorm === targetNorm ? 100 : 60 - Math.abs(candWords.length - targetWords.size) * 10;
    if (year && candYear) {
      if (candYear === Number(year)) score += 35;
      else if (Math.abs(candYear - Number(year)) <= 1) score += 12;
      else score -= 20;
    }

    if (!best || score > best.score) {
      best = { movieId, score };
    }
  }

  const resolvedId = best?.movieId || null;
  setMovieCache(key, resolvedId);
  return resolvedId;
}

export async function searchMovieSubtitles({ videoInfo, media, signal }) {
  if (videoInfo.type !== 'movie') return [];

  const queryTitle = media?.title || videoInfo.title;
  const year = media?.year || videoInfo.year;
  const movieId = await resolveMovieId(queryTitle, year, signal);
  if (!movieId) return [];

  const res = await fetch(`${BASE_URL}/movie-${movieId}.html`, {
    signal,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`MovieSubtitles HTTP ${res.status}`);

  const html = await res.text();
  const matches = [...html.matchAll(/<a[^>]+href="(\/subtitle-(\d+)\.html)"([^>]*)>([\s\S]*?)<\/a>/gi)];
  const results = [];

  for (const [, subHref, subId, attrStr, innerHtml] of matches) {
    const flagCode = innerHtml.match(/images\/flags\/([a-z-]+)\.gif/i)?.[1]?.toLowerCase() || '';
    const titleLang = attrStr.match(/Download\s+([a-z]+)\s+subtitles/i)?.[1] || '';
    const lang = normalizeLanguage(FLAG_TO_LANG[flagCode] || titleLang || flagCode || 'en');

    const boldTitle = stripTags(innerHtml.match(/<b>([\s\S]*?)<\/b>/i)?.[1] || '');
    const releaseName = boldTitle.replace(/\(\)\s*$/, '').trim() || `${queryTitle} (${lang.name})`;

    const voteMatch = innerHtml.match(/color:red[^>]*>(\d+)<\/span>\/<span[^>]*color:green[^>]*>(\d+)<\/span>/i);
    const rating = voteMatch ? Number(voteMatch[2]) - Number(voteMatch[1]) : null;
    const dlMatch = innerHtml.match(/download\.png[^>]*>[\s\S]*?<td[^>]*>\s*([\d\s,]+)\s*<\/td>/i) ||
      innerHtml.match(/download\.png[^>]*>\s*([\d\s,]+)/i);
    const downloads = dlMatch ? Number(dlMatch[1].replace(/[\s,]+/g, '')) : null;

    results.push({
      id: `msubs:${subId}`,
      provider: 'moviesubtitles',
      providerLabel: 'MovieSubtitles',
      language: lang.code2,
      languageName: lang.name,
      releaseName,
      fileName: `moviesubtitles_${subId}.zip`,
      rating,
      downloads: Number.isFinite(downloads) ? downloads : null,
      hearingImpaired: false,
      fps: null,
      isHashMatch: false,
      uploader: null,
      format: 'zip',
      downloadUrl: `${BASE_URL}/download-${subId}.html`,
      downloadMeta: {
        kind: 'zip-with-referer',
        referer: `${BASE_URL}${subHref}`,
      },
    });
  }

  return results;
}
