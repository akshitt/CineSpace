import { Buffer } from 'node:buffer';
import { matchesLanguageFilter } from '../languages.js';
import { scoreSubtitle } from '../matcher.js';
import { extractSubtitleFromBuffer } from '../zip.js';
import { searchGestdown } from './gestdown.js';
import { searchMovieSubtitles } from './moviesubtitles.js';
import { searchOpenSubtitlesV3 } from './opensubtitlesV3.js';
import { searchSubf2m } from './subf2m.js';
import { searchTvSubtitles } from './tvsubtitles.js';
import { searchYify } from './yify.js';
import { searchYtsSubs } from './ytssubs.js';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const PROVIDERS = [
  {
    id: 'opensubtitlesV3',
    label: 'OpenSubtitles',
    supports: () => true,
    run: searchOpenSubtitlesV3,
  },
  {
    id: 'gestdown',
    label: 'Addic7ed',
    supports: (v) => v.type === 'series' && v.season != null && v.episode != null,
    run: searchGestdown,
  },
  {
    id: 'subf2m',
    label: 'Subf2m',
    supports: () => true,
    run: searchSubf2m,
  },
  {
    id: 'tvsubtitles',
    label: 'TVsubtitles',
    supports: (v) => v.type === 'series' && v.season != null && v.episode != null,
    run: searchTvSubtitles,
  },
  {
    id: 'yify',
    label: 'YIFY Subs',
    supports: (v, m) => v.type === 'movie' && Boolean(m?.imdbId),
    run: searchYify,
  },
  {
    id: 'ytssubs',
    label: 'YTS-Subs',
    supports: (v, m) => v.type === 'movie' && Boolean(m?.imdbId),
    run: searchYtsSubs,
  },
  {
    id: 'moviesubtitles',
    label: 'MovieSubtitles',
    supports: (v) => v.type === 'movie',
    run: searchMovieSubtitles,
  },
];

async function runWithTimeout(fn, args, timeoutMs = 6500, parentSignal = null) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) ctrl.abort();
    else parentSignal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fn({ ...args, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onAbort);
    }
  }
}

export async function searchAllProviders({
  videoInfo,
  media,
  language = 'en',
  onProviderStart = null,
  onProviderResult = null,
  signal = null,
}) {
  const activeProviders = PROVIDERS.filter((p) => p.supports(videoInfo, media));

  if (onProviderStart) {
    onProviderStart(
      activeProviders.map((p) => ({
        id: p.id,
        label: p.label,
        status: 'loading',
        totalCount: 0,
        count: 0,
      }))
    );
  }

  const tasks = activeProviders.map((p) =>
    (async () => {
      const start = Date.now();
      try {
        const rawItems = await runWithTimeout(p.run, { videoInfo, media, language }, 6500, signal);
        const filtered = rawItems.filter((item) => matchesLanguageFilter(item.language, language));
        const scored = filtered.map((item) => {
          const { score, matchReasons } = scoreSubtitle(item, videoInfo);
          return {
            ...item,
            score,
            matchReasons,
          };
        });
        const stat = {
          id: p.id,
          label: p.label,
          status: 'ok',
          totalCount: rawItems.length,
          count: scored.length,
          durationMs: Date.now() - start,
        };
        if (onProviderResult && !signal?.aborted) {
          onProviderResult({ stat, items: scored });
        }
        return { ...stat, items: scored };
      } catch (err) {
        const stat = {
          id: p.id,
          label: p.label,
          status: 'error',
          error: err?.name === 'AbortError' ? 'Timed out' : err?.message || 'Failed',
          totalCount: 0,
          count: 0,
          durationMs: Date.now() - start,
        };
        if (onProviderResult && !signal?.aborted) {
          onProviderResult({ stat, items: [] });
        }
        return { ...stat, items: [] };
      }
    })()
  );

  const settled = await Promise.all(tasks);
  const providerStats = settled.map(({ items, ...stat }) => stat);

  const combined = [];
  for (const bucket of settled) {
    for (const item of bucket.items) {
      combined.push(item);
    }
  }

  combined.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const rA = a.rating ?? -1;
    const rB = b.rating ?? -1;
    if (rB !== rA) return rB - rA;
    return (b.downloads ?? 0) - (a.downloads ?? 0);
  });

  return {
    results: combined,
    providerStats,
  };
}

async function fetchBytes(url, referer = null) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const headers = { 'User-Agent': BROWSER_UA };
    if (referer) headers.Referer = referer;
    const res = await fetch(url, { signal: ctrl.signal, headers });
    if (!res.ok) {
      const err = new Error(`Download failed: HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

async function resolveFallbackZipUrl(detailUrl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(detailUrl, {
      signal: ctrl.signal,
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const dataLink = html.match(/data-link="([^"]+)"/i)?.[1];
    if (dataLink) {
      if (dataLink.startsWith('http')) return dataLink;
      try {
        const decoded = Buffer.from(dataLink, 'base64').toString('utf8');
        if (decoded.startsWith('http')) return decoded;
      } catch {
        // ignore invalid base64
      }
    }
    const zipHref = html.match(/href="([^"]*\.zip[^"]*)"/i)?.[1];
    if (zipHref) {
      return new URL(zipHref, detailUrl).href;
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSubtitleContent(item, context = {}) {
  if (!item || !item.downloadUrl) {
    throw new Error('Missing subtitle download URL');
  }

  let rawBuffer;
  const meta = item.downloadMeta || {};

  if (meta.kind === 'tvsubtitles-js') {
    const pageBuf = await fetchBytes(item.downloadUrl, meta.referer || null);
    if (pageBuf.length >= 4 && pageBuf.readUInt32LE(0) === 0x04034b50) {
      rawBuffer = pageBuf;
    } else {
      const html = pageBuf.toString('utf8');
      const parts = [...html.matchAll(/var\s+s(\d+)\s*=\s*'([^']*)'/g)]
        .sort((a, b) => Number(a[1]) - Number(b[1]))
        .map((m) => m[2]);
      const relPath = parts.join('');
      if (!relPath) {
        throw new Error('Could not resolve TVsubtitles archive path');
      }
      const zipUrl = new URL(encodeURI(relPath), 'https://www.tvsubtitles.net/').href;
      rawBuffer = await fetchBytes(zipUrl, item.downloadUrl);
    }
  } else {
    try {
      rawBuffer = await fetchBytes(item.downloadUrl, meta.referer || null);
    } catch (err) {
      if (meta.fallbackDetailUrl) {
        const fallbackUrl = await resolveFallbackZipUrl(meta.fallbackDetailUrl);
        if (fallbackUrl) {
          rawBuffer = await fetchBytes(fallbackUrl, meta.fallbackDetailUrl);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
  }

  return extractSubtitleFromBuffer(rawBuffer, {
    videoFilename: context.videoFilename || '',
    season: context.season,
    episode: context.episode,
    defaultExt: item.format === 'ass' ? '.ass' : item.format === 'vtt' ? '.vtt' : '.srt',
    defaultName: item.fileName || 'subtitle.srt',
  });
}
