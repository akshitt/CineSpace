import { LANGUAGES } from './languages.js';
import { resolveMedia } from './metadata.js';
import { fetchSubtitleContent, searchAllProviders } from './providers/index.js';
import { decodeSubtitleText } from './zip.js';

const ALLOWED_DOWNLOAD_EXTS = new Set(['.srt', '.vtt', '.ass']);

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function sanitizeFilenamePart(str) {
  return String(str || '')
    .replace(/[<>:"/\\|?*\x00-\x1f;]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
}

function stripExt(name) {
  const s = String(name || '').replace(/\\/g, '/');
  const base = s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(0, idx) : base;
}

function normalizeDownloadExt(ext) {
  let clean = String(ext || '').trim().toLowerCase();
  if (clean && !clean.startsWith('.')) clean = `.${clean}`;
  if (clean === '.ssa') return '.ass';
  return ALLOWED_DOWNLOAD_EXTS.has(clean) ? clean : '.srt';
}

function buildSafeSubtitleFilename({ title, year, season, episode, language, releaseName, innerFilename, ext }) {
  const cleanExt = normalizeDownloadExt(ext);
  const cleanTitle = sanitizeFilenamePart(title);
  const hasSeason = season !== null && season !== undefined && season !== '' && Number.isFinite(Number(season));
  const hasEpisode = episode !== null && episode !== undefined && episode !== '' && Number.isFinite(Number(episode));
  const hasYear = year !== null && year !== undefined && year !== '' && /^\d{4}$/.test(String(year).trim());

  let baseName = '';
  if (cleanTitle) {
    if (hasSeason && hasEpisode) {
      const s2 = String(Math.floor(Number(season))).padStart(2, '0');
      const e2 = String(Math.floor(Number(episode))).padStart(2, '0');
      baseName = `${cleanTitle} S${s2}E${e2}`;
    } else if (hasYear) {
      baseName = `${cleanTitle} (${String(year).trim()})`;
    } else {
      baseName = cleanTitle;
    }
  } else {
    baseName = sanitizeFilenamePart(stripExt(innerFilename || releaseName || 'subtitle')) || 'subtitle';
  }

  baseName = baseName.slice(0, 120).replace(/[. ]+$/g, '') || 'subtitle';

  const rawLang = String(language || '').trim().toLowerCase();
  const langSuffix = rawLang && rawLang !== 'all' && rawLang !== 'und' && /^[a-z]{2,3}$/.test(rawLang)
    ? `.${rawLang}`
    : '';

  return `${baseName}${langSuffix}${cleanExt}`;
}

function parseQuickQuery(rawQuery) {
  const raw = String(rawQuery || '').trim();
  if (!raw) {
    return { title: '', imdbId: null, type: null, year: null, season: null, episode: null };
  }

  if (/^tt\d+$/i.test(raw)) {
    return {
      title: '',
      imdbId: raw.toLowerCase(),
      type: null,
      year: null,
      season: null,
      episode: null,
    };
  }

  let working = raw;
  let season = null;
  let episode = null;
  let type = null;
  let year = null;

  const seMatch = working.match(
    /(?:^|[\s._-])(?:s(\d{1,2})\s*[._x-]?\s*e(\d{1,3})|(\d{1,2})x(\d{1,3}))(?=$|[\s._-])/i
  );
  if (seMatch) {
    season = Number(seMatch[1] ?? seMatch[3]);
    episode = Number(seMatch[2] ?? seMatch[4]);
    type = 'series';
    working = working.replace(seMatch[0], ' ');
  }

  const yearMatch = working.match(/(?:^|\s|\()(19\d{2}|20\d{2})(?:\)?)(?=\s*$)/);
  if (yearMatch) {
    year = Number(yearMatch[1]);
    working =
      working.slice(0, yearMatch.index) + working.slice(yearMatch.index + yearMatch[0].length);
  }

  const title = working
    .replace(/[._]+/g, ' ')
    .replace(/\s*[-|]+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return { title, imdbId: null, type, year, season, episode };
}

async function resolveSearchContext({ query, override, language } = {}) {
  const effectiveLanguage = String(language || 'en').trim().toLowerCase() || 'en';
  const ov = override || {};
  const parsedQuery = parseQuickQuery(query || '');

  const imdbId = ov.imdbId ? String(ov.imdbId).trim() : parsedQuery.imdbId;
  const title =
    ov.title !== undefined && ov.title !== null && String(ov.title).trim() !== ''
      ? String(ov.title).trim()
      : parsedQuery.title;

  if (!title && !imdbId) {
    throw createHttpError(400, 'Search query, title, or IMDb ID is required');
  }

  const year =
    ov.year !== undefined && ov.year !== '' && ov.year !== null ? Number(ov.year) : parsedQuery.year;
  let season =
    ov.season !== undefined && ov.season !== '' && ov.season !== null
      ? Number(ov.season)
      : parsedQuery.season;
  let episode =
    ov.episode !== undefined && ov.episode !== '' && ov.episode !== null
      ? Number(ov.episode)
      : parsedQuery.episode;

  const explicitType =
    ov.type === 'series' || ov.type === 'movie'
      ? ov.type
      : season != null || episode != null
      ? 'series'
      : parsedQuery.type || 'auto';

  const media = await resolveMedia({
    title: title || imdbId,
    folderTitle: null,
    year: Number.isFinite(year) ? year : null,
    type: explicitType,
    imdbId,
  });

  const finalType = explicitType !== 'auto' ? explicitType : media.type || 'movie';
  if (finalType === 'series') {
    if (season == null || !Number.isFinite(season)) season = 1;
    if (episode == null || !Number.isFinite(episode)) episode = 1;
  } else {
    season = null;
    episode = null;
  }

  const resolvedTitle = media.title || title || imdbId;
  const videoInfo = {
    stem: resolvedTitle,
    title: resolvedTitle,
    year: (Number.isFinite(year) ? year : null) || media.year || null,
    type: finalType,
    season,
    episode,
    resolution: null,
    source: null,
    codec: null,
    releaseGroup: null,
    movieHash: null,
    isManual: true,
  };

  return {
    videoInfo,
    media,
    language: effectiveLanguage,
    context: {
      videoInfo,
      media,
      language: effectiveLanguage,
      isManual: true,
    },
  };
}

export function getLanguages() {
  return LANGUAGES;
}

export async function searchSubtitles({ query, override, language } = {}) {
  const ctx = await resolveSearchContext({ query, override, language });
  const { results, providerStats } = await searchAllProviders({
    videoInfo: ctx.videoInfo,
    media: ctx.media,
    language: ctx.language,
  });

  return {
    context: ctx.context,
    results,
    providerStats,
  };
}

export async function searchSubtitlesStream({ query, override, language, signal = null, onEvent } = {}) {
  const ctx = await resolveSearchContext({ query, override, language });
  if (signal?.aborted) {
    return { context: ctx.context, results: [], providerStats: [] };
  }

  const { results, providerStats } = await searchAllProviders({
    videoInfo: ctx.videoInfo,
    media: ctx.media,
    language: ctx.language,
    signal,
    onProviderStart: (initialStats) => {
      onEvent?.({
        type: 'meta',
        context: ctx.context,
        videoInfo: ctx.videoInfo,
        media: ctx.media,
        providerStats: initialStats,
        isManual: true,
      });
    },
    onProviderResult: ({ stat, items }) => {
      onEvent?.({ type: 'provider', stat, items });
    },
  });

  return {
    context: ctx.context,
    results,
    providerStats,
  };
}

export async function previewSubtitle({ item, season = null, episode = null } = {}) {
  if (!item) {
    throw createHttpError(400, 'item is required');
  }
  const extracted = await fetchSubtitleContent(item, {
    season: season ?? null,
    episode: episode ?? null,
  });
  const fullText = decodeSubtitleText(extracted.content);
  const allLines = fullText.replace(/\r\n/g, '\n').split('\n');
  const previewLines = allLines.slice(0, 140);
  const cuesCount = (fullText.match(/-->/g) || []).length;

  return {
    lines: previewLines,
    text: previewLines.join('\n'),
    filename: extracted.innerFilename,
    innerFilename: extracted.innerFilename,
    ext: extracted.ext,
    truncated: allLines.length > 140,
    totalLines: allLines.length,
    cuesCount,
    allEntries: extracted.allEntries,
  };
}

export async function downloadSubtitlePayload({ item, title, year, season, episode, language } = {}) {
  if (!item) {
    throw createHttpError(400, 'item is required');
  }
  const extracted = await fetchSubtitleContent(item, {
    season: season ?? null,
    episode: episode ?? null,
  });

  const filename = buildSafeSubtitleFilename({
    title,
    year,
    season,
    episode,
    language: language || item?.language,
    releaseName: item?.releaseName,
    innerFilename: extracted.innerFilename,
    ext: extracted.ext,
  });

  const text = decodeSubtitleText(extracted.content);
  const bytes = new TextEncoder().encode(text);

  return {
    filename,
    contentType: 'text/plain; charset=utf-8',
    bytes,
  };
}
