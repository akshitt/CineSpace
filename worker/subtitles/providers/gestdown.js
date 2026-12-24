import { getLanguageByCode, normalizeLanguage } from '../languages.js';

const BASE_URL = 'https://api.gestdown.info';
const UA = 'CineSpace/1.0 (Cloudflare Workers)';
const CACHE_MAX = 200;
const showCache = new Map();

function setShowCache(key, value) {
  if (showCache.size >= CACHE_MAX) {
    const oldest = showCache.keys().next().value;
    if (oldest !== undefined) showCache.delete(oldest);
  }
  showCache.set(key, value);
}

function normName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function resolveShowId(title, signal) {
  const key = normName(title);
  if (!key) return null;
  if (showCache.has(key)) return showCache.get(key);

  const res = await fetch(`${BASE_URL}/shows/search/${encodeURIComponent(title)}`, {
    signal,
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (!res.ok) return null;
  const data = await res.json();
  const shows = Array.isArray(data?.shows) ? data.shows : [];
  if (shows.length === 0) return null;

  shows.sort((a, b) => {
    const aExact = normName(a.name) === key ? 1 : 0;
    const bExact = normName(b.name) === key ? 1 : 0;
    return bExact - aExact;
  });

  const bestId = shows[0]?.id || null;
  if (bestId) setShowCache(key, bestId);
  return bestId;
}

export async function searchGestdown({ videoInfo, media, language, signal }) {
  if (videoInfo.type !== 'series' || videoInfo.season == null || videoInfo.episode == null) {
    return [];
  }

  const queryTitle = media?.title || videoInfo.title;
  const showId = await resolveShowId(queryTitle, signal);
  if (!showId) return [];

  const langEntry = language && language !== 'all' ? getLanguageByCode(language) : null;
  const langParam = (langEntry ? langEntry.name : 'English').replace(/\s*\(.*?\)\s*/g, '').toLowerCase();

  const url = `${BASE_URL}/subtitles/get/${encodeURIComponent(showId)}/${videoInfo.season}/${videoInfo.episode}/${encodeURIComponent(langParam)}`;
  const res = await fetch(url, {
    signal,
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (!res.ok) {
    if (res.status === 404) return [];
    throw new Error(`Gestdown HTTP ${res.status}`);
  }
  const text = await res.text();
  if (!text.trim()) return [];
  const data = JSON.parse(text);
  const items = Array.isArray(data?.matchingSubtitles) ? data.matchingSubtitles : [];

  return items
    .filter((s) => s && s.downloadUri && s.completed !== false)
    .map((s) => {
      const lang = normalizeLanguage(s.language || langParam);
      const ver = s.version || (Array.isArray(s.qualities) ? s.qualities.join(' ') : '') || 'Addic7ed';
      return {
        id: `gestdown:${s.subtitleId}`,
        provider: 'gestdown',
        providerLabel: 'Addic7ed',
        language: lang.code2,
        languageName: lang.name,
        releaseName: `${queryTitle} S${String(videoInfo.season).padStart(2, '0')}E${String(videoInfo.episode).padStart(2, '0')} ${ver}`.trim(),
        fileName: `${queryTitle}.S${String(videoInfo.season).padStart(2, '0')}E${String(videoInfo.episode).padStart(2, '0')}.${ver}.srt`.replace(/\s+/g, '.'),
        rating: s.corrected ? 8 : 6,
        downloads: typeof s.downloadCount === 'number' ? s.downloadCount : null,
        hearingImpaired: Boolean(s.hearingImpaired),
        fps: null,
        isHashMatch: false,
        uploader: s.source || 'Addic7ed',
        format: 'srt',
        downloadUrl: `${BASE_URL}${s.downloadUri}`,
        downloadMeta: { kind: 'direct' },
      };
    });
}
