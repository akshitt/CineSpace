import { normalizeLanguage } from '../languages.js';

const BASE_URL = 'https://subf2m.co';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CACHE_MAX = 200;
const slugCache = new Map();

function setSlugCache(key, value) {
  if (slugCache.size >= CACHE_MAX) {
    const oldest = slugCache.keys().next().value;
    if (oldest !== undefined) slugCache.delete(oldest);
  }
  slugCache.set(key, value);
}

const SUBF2M_LANG_MAP = {
  en: 'english',
  hi: 'hindi',
  es: 'spanish',
  fr: 'french',
  de: 'german',
  ar: 'arabic',
  ja: 'japanese',
  ko: 'korean',
  pt: 'portuguese',
  pb: 'brazillian-portuguese',
  ru: 'russian',
  it: 'italian',
  nl: 'dutch',
  tr: 'turkish',
  pl: 'polish',
  zh: 'chinese-bg-code',
  sv: 'swedish',
  da: 'danish',
  no: 'norwegian',
  fi: 'finnish',
  cs: 'czech',
  el: 'greek',
  he: 'hebrew',
  id: 'indonesian',
  vi: 'vietnamese',
  ro: 'romanian',
  hu: 'hungarian',
};

const ORDINALS = ['zeroth', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];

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

function pickBestSlug(html, queryTitle, year, type, season) {
  const linkRx = /<a[^>]+href=['"](\/subtitles\/[^'"/?#]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
  const targetNorm = normStr(queryTitle);
  const targetWords = new Set(targetNorm.split(' ').filter(Boolean));
  const candidates = [];

  for (const [, href, rawText] of html.matchAll(linkRx)) {
    if (href === '/subtitles/searchbytitle') continue;
    const text = stripTags(rawText);
    if (!text) continue;

    const yearMatch = text.match(/\((\d{4})\)/);
    const candYear = yearMatch ? Number(yearMatch[1]) : null;
    const cleanTitle = text
      .replace(/\(\d{4}\)/g, '')
      .replace(/[-–—:]?\s*season\s*\d+/gi, '')
      .replace(/\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+season\b/gi, '')
      .trim();
    const candNorm = normStr(cleanTitle);
    if (!candNorm) continue;

    // Require strong title alignment
    const candWords = candNorm.split(' ').filter(Boolean);
    let overlap = 0;
    for (const w of candWords) {
      if (targetWords.has(w)) overlap++;
    }
    const minNeeded = Math.max(1, Math.ceil(targetWords.size * 0.6));
    if (candNorm !== targetNorm && overlap < minNeeded) continue;

    let score = candNorm === targetNorm ? 100 : overlap * 25 - Math.abs(candWords.length - targetWords.size) * 8;
    const lowerText = text.toLowerCase();
    const lowerHref = href.toLowerCase();
    const hasSeasonMention = /season/i.test(lowerText) || /season/i.test(lowerHref);

    if (type === 'series' && season != null) {
      const ord = ORDINALS[season] || '';
      const matchesSeason =
        new RegExp(`season[\\s-]*0?${season}\\b`, 'i').test(lowerHref) ||
        new RegExp(`season\\s*0?${season}\\b`, 'i').test(lowerText) ||
        (ord && lowerText.includes(`${ord} season`));
      if (matchesSeason) {
        score += 45;
      } else if (hasSeasonMention) {
        score -= 40;
      }
    } else if (type === 'movie') {
      if (hasSeasonMention) score -= 35;
      if (year && candYear) {
        if (candYear === Number(year)) score += 30;
        else if (Math.abs(candYear - Number(year)) <= 1) score += 12;
        else score -= 15;
      }
    }

    candidates.push({ href, score });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.score >= 40 ? candidates[0].href : null;
}

function matchesRequestedEpisode(releaseText, episode) {
  const epMatches = [
    ...[...releaseText.matchAll(/\bS\d{1,2}[._ x-]?E(\d{1,3})\b/gi)].map((m) => Number(m[1])),
    ...[...releaseText.matchAll(/\b\d{1,2}x(\d{2,3})\b/gi)].map((m) => Number(m[1])),
    ...[...releaseText.matchAll(/\bEpisode\s*0?(\d{1,3})\b/gi)].map((m) => Number(m[1])),
  ];
  if (epMatches.length === 0) return true; // Keep season packs / untagged releases
  return epMatches.includes(Number(episode));
}

export async function searchSubf2m({ videoInfo, media, language, signal }) {
  const queryTitle = media?.title || videoInfo.title;
  if (!queryTitle) return [];

  const cacheKey = `${normStr(queryTitle)}|${videoInfo.year || ''}|${videoInfo.type}|${videoInfo.season ?? ''}`;
  let slug = slugCache.get(cacheKey);

  if (slug === undefined) {
    const searchRes = await fetch(
      `${BASE_URL}/subtitles/searchbytitle?query=${encodeURIComponent(queryTitle)}`,
      { signal, headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' } }
    );
    if (!searchRes.ok) throw new Error(`Subf2m search HTTP ${searchRes.status}`);
    const searchHtml = await searchRes.text();
    slug = pickBestSlug(searchHtml, queryTitle, media?.year || videoInfo.year, videoInfo.type, videoInfo.season);
    setSlugCache(cacheKey, slug || null);
  }

  if (!slug) return [];

  const langSlug = SUBF2M_LANG_MAP[language] || 'english';
  const listRes = await fetch(`${BASE_URL}${slug}/${langSlug}`, {
    signal,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
  });
  if (listRes.status === 404) return [];
  if (!listRes.ok) throw new Error(`Subf2m HTTP ${listRes.status}`);

  const html = await listRes.text();
  const blocks = html.split(/<li\s+class=['"]item\b[^'"]*['"][^>]*>/i).slice(1);
  const results = [];

  for (const rawBlock of blocks) {
    const block = rawBlock.split(/<\/section>|<footer\b/i)[0];
    const hrefMatch = block.match(/href=['"](\/subtitles\/[^'"]+\/(\d+))['"]/i);
    if (!hrefMatch) continue;
    const detailHref = hrefMatch[1];
    const subId = hrefMatch[2];

    const langRaw = stripTags(block.match(/<span class=['"]language[^'"]*['"][^>]*>([\s\S]*?)<\/span>/i)?.[1] || langSlug);
    const lang = normalizeLanguage(langRaw);

    const scrollHtml = block.match(/<ul class=['"]scrolllist['"][^>]*>([\s\S]*?)<\/ul>/i)?.[1] || '';
    const relLines = [...scrollHtml.matchAll(/<li>([\s\S]*?)<\/li>/gi)]
      .map((m) => stripTags(m[1]))
      .filter(Boolean);
    const fullRelease = relLines.join(' / ') || `${queryTitle} (${lang.name})`;

    if (videoInfo.type === 'series' && videoInfo.episode != null) {
      if (!matchesRequestedEpisode(fullRelease, videoInfo.episode)) {
        continue;
      }
    }

    const releaseName = relLines.slice(0, 3).join(' / ') || fullRelease;
    const uploader = stripTags(block.match(/By\s*<a[^>]*>([\s\S]*?)<\/a>/i)?.[1] || '') || null;
    const comment = stripTags(block.match(/<div class=['"]comment-col['"][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '');
    const hearingImpaired = /\bHI\b|hearing impaired/i.test(comment);
    const isAss = /\.ass\b/i.test(comment);

    results.push({
      id: `subf2m:${subId}`,
      provider: 'subf2m',
      providerLabel: 'Subf2m',
      language: lang.code2,
      languageName: lang.name,
      releaseName,
      fileName: `${subId}.zip`,
      rating: null,
      downloads: null,
      hearingImpaired,
      fps: null,
      isHashMatch: false,
      uploader,
      format: isAss ? 'ass' : 'zip',
      downloadUrl: `${BASE_URL}${detailHref}/download`,
      downloadMeta: {
        kind: 'zip-with-referer',
        referer: `${BASE_URL}${detailHref}`,
        fallbackDetailUrl: `${BASE_URL}${detailHref}`,
      },
    });
  }

  return results;
}
