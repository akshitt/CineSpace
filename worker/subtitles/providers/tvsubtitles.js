import { normalizeLanguage } from '../languages.js';

const BASE_URL = 'https://www.tvsubtitles.net';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CACHE_MAX = 200;
const showCache = new Map();

function setShowCache(key, value) {
  if (showCache.size >= CACHE_MAX) {
    const oldest = showCache.keys().next().value;
    if (oldest !== undefined) showCache.delete(oldest);
  }
  showCache.set(key, value);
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

async function resolveShowId(title, signal) {
  const key = normStr(title);
  if (!key) return null;
  if (showCache.has(key)) return showCache.get(key);

  const res = await fetch(`${BASE_URL}/search2.php`, {
    method: 'POST',
    signal,
    headers: {
      'User-Agent': BROWSER_UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
    },
    body: `qs=${encodeURIComponent(title)}`,
  });
  if (!res.ok) throw new Error(`TVsubtitles search HTTP ${res.status}`);
  const html = await res.text();

  const matches = [...html.matchAll(/<a[^>]+href="(\/tvshow-(\d+)(?:-\d+)?\.html)"[^>]*>([\s\S]*?)<\/a>/gi)];
  const targetWords = new Set(key.split(' ').filter(Boolean));
  let best = null;

  for (const [, , showId, rawText] of matches) {
    const clean = stripTags(rawText).replace(/\(\d{4}(?:-\d{4})?\)\s*$/, '').trim();
    const candNorm = normStr(clean);
    if (!candNorm) continue;

    const candWords = candNorm.split(' ').filter(Boolean);
    let overlap = 0;
    for (const w of candWords) {
      if (targetWords.has(w)) overlap++;
    }
    if (candNorm !== key && overlap < targetWords.size) continue;

    const score = candNorm === key ? 100 : 60 - Math.abs(candWords.length - targetWords.size) * 10;
    if (!best || score > best.score) {
      best = { showId, score };
    }
  }

  const resolvedId = best?.showId || null;
  setShowCache(key, resolvedId);
  return resolvedId;
}

export async function searchTvSubtitles({ videoInfo, media, signal }) {
  if (videoInfo.type !== 'series' || videoInfo.season == null || videoInfo.episode == null) {
    return [];
  }

  const queryTitle = media?.title || videoInfo.title;
  const showId = await resolveShowId(queryTitle, signal);
  if (!showId) return [];

  const seasonRes = await fetch(`${BASE_URL}/tvshow-${showId}-${videoInfo.season}.html`, {
    signal,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
  });
  if (seasonRes.status === 404) return [];
  if (!seasonRes.ok) throw new Error(`TVsubtitles season HTTP ${seasonRes.status}`);
  const seasonHtml = await seasonRes.text();

  const epCode = `${videoInfo.season}x${String(videoInfo.episode).padStart(2, '0')}`;
  const rowMatch = [...seasonHtml.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].find((r) =>
    new RegExp(`>\\s*${epCode}\\s*<`, 'i').test(r[1])
  );
  if (!rowMatch) return [];

  const epHref = rowMatch[1].match(/href="([^"]*episode-\d+(?:-[a-z-]+)?\.html)"/i)?.[1];
  if (!epHref) return [];

  // Normalize episode URL without language filter so all languages are retrieved
  const epBaseHref = epHref.replace(/^(episode-\d+)-[a-z-]+\.html$/i, '$1.html');
  const epUrl = new URL(epBaseHref, `${BASE_URL}/`).href;

  const epRes = await fetch(epUrl, {
    signal,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
  });
  if (!epRes.ok) throw new Error(`TVsubtitles episode HTTP ${epRes.status}`);
  const epHtml = await epRes.text();

  const subMatches = [...epHtml.matchAll(/<a[^>]+href="([^"]*subtitle-(\d+)\.html)"[^>]*>([\s\S]*?)<\/a>/gi)];
  const results = [];

  for (const [, subHref, subId, innerHtml] of subMatches) {
    const flagCode = innerHtml.match(/images\/flags\/([a-z-]+)\.gif/i)?.[1]?.toLowerCase() || 'en';
    const lang = normalizeLanguage(FLAG_TO_LANG[flagCode] || flagCode);
    const releaseRaw = innerHtml.match(/<h5[^>]*>([\s\S]*?)<\/h5>/i)?.[1] || '';
    const releaseName = stripTags(releaseRaw) || `${queryTitle} ${epCode}`;
    const voteMatch = innerHtml.match(/color:red[^>]*>(\d+)<\/span>\/<span[^>]*color:green[^>]*>(\d+)<\/span>/i);
    const rating = voteMatch ? Number(voteMatch[2]) - Number(voteMatch[1]) : null;
    const dlMatch = innerHtml.match(/download\.png[^>]*>\s*(\d+)/i);

    results.push({
      id: `tvsubs:${subId}`,
      provider: 'tvsubtitles',
      providerLabel: 'TVsubtitles',
      language: lang.code2,
      languageName: lang.name,
      releaseName,
      fileName: `tvsubtitles_${subId}.zip`,
      rating,
      downloads: dlMatch ? Number(dlMatch[1]) : null,
      hearingImpaired: false,
      fps: null,
      isHashMatch: false,
      uploader: null,
      format: 'zip',
      downloadUrl: `${BASE_URL}/download-${subId}.html`,
      downloadMeta: {
        kind: 'tvsubtitles-js',
        referer: new URL(subHref, `${BASE_URL}/`).href,
      },
    });
  }

  return results;
}
