import { normalizeLanguage } from '../languages.js';

const BASE_URL = 'https://opensubtitles-v3.strem.io';
const UA = 'CineSpace/1.0 (Cloudflare Workers)';

async function fetchJson(url, signal) {
  const res = await fetch(url, {
    signal,
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`OpenSubtitles HTTP ${res.status}`);
  }
  return res.json();
}

export async function searchOpenSubtitlesV3({ videoInfo, media, signal }) {
  const imdbId = media?.imdbId;
  if (!imdbId) return [];

  const isSeries = videoInfo.type === 'series' && videoInfo.season != null && videoInfo.episode != null;
  const mediaKey = isSeries
    ? `series/${imdbId}:${videoInfo.season}:${videoInfo.episode}`
    : `movie/${imdbId}`;

  const extraParts = [];
  if (videoInfo.movieHash && videoInfo.fileSize) {
    extraParts.push(`videoHash=${videoInfo.movieHash}`);
    extraParts.push(`videoSize=${videoInfo.fileSize}`);
  }
  if (videoInfo.fileName) {
    extraParts.push(`filename=${encodeURIComponent(videoInfo.fileName)}`);
  }

  let data = null;
  if (extraParts.length > 0) {
    try {
      data = await fetchJson(`${BASE_URL}/subtitles/${mediaKey}/${extraParts.join('&')}.json`, signal);
    } catch {
      data = null;
    }
  }

  if (!data || !Array.isArray(data.subtitles) || data.subtitles.length === 0) {
    data = await fetchJson(`${BASE_URL}/subtitles/${mediaKey}.json`, signal);
  }

  const list = Array.isArray(data?.subtitles) ? data.subtitles : [];
  return list
    .filter((s) => s && s.url)
    .map((s) => {
      const lang = normalizeLanguage(s.lang);
      const isHashMatch = s.m === 'h' && Boolean(videoInfo.movieHash);
      const fps = s.fpsMilli ? Number((s.fpsMilli / 1000).toFixed(3)) : null;
      return {
        id: `osv3:${s.id}`,
        provider: 'opensubtitlesV3',
        providerLabel: 'OpenSubtitles',
        language: lang.code2,
        languageName: lang.name,
        releaseName: s.movieReleaseName || s.subtitleFileName || 'OpenSubtitles Release',
        fileName: s.subtitleFileName || `${s.id}.srt`,
        rating: s.g && !Number.isNaN(Number(s.g)) ? Number(s.g) : null,
        downloads: null,
        hearingImpaired: false,
        fps,
        isHashMatch,
        uploader: s.releaseGroup || null,
        format: 'srt',
        downloadUrl: s.url,
        downloadMeta: { kind: 'direct' },
      };
    });
}
