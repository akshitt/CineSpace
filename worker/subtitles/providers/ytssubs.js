import { normalizeLanguage } from '../languages.js';

const BASE_URL = 'https://yts-subs.com';
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
  return decodeEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, ' / ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

export async function searchYtsSubs({ videoInfo, media, signal }) {
  if (videoInfo.type !== 'movie' || !media?.imdbId) return [];

  const url = `${BASE_URL}/movie-imdb/${media.imdbId}`;
  const res = await fetch(url, {
    signal,
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
  });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`YTS-Subs HTTP ${res.status}`);

  const html = await res.text();
  const rows = [...html.matchAll(/<tr data-id="(\d+)"[^>]*>([\s\S]*?)<\/tr>/g)];
  const items = [];

  for (const [, id, rowHtml] of rows) {
    const langMatch = rowHtml.match(/<span class="sub-lang">([^<]+)<\/span>/i);
    const linkMatch = rowHtml.match(/<a[^>]+href="(\/subtitles\/([^"]+))"[^>]*>([\s\S]*?)<\/a>/i);
    if (!langMatch || !linkMatch) continue;

    const lang = normalizeLanguage(langMatch[1].trim());
    const slug = linkMatch[2];
    const releaseRaw = linkMatch[3].replace(/<span[^>]*class="text-muted"[^>]*>[\s\S]*?<\/span>/gi, '');
    const releaseName = stripTags(releaseRaw) || slug;
    const ratingMatch = rowHtml.match(/class="rating-cell"[^>]*>[\s\S]*?<span[^>]*>(-?\d+)<\/span>/i);
    const uploaderMatch = rowHtml.match(/class="uploader-cell"[^>]*>([\s\S]*?)<\/td>/i);
    const hearingImpaired = /hi-subtitle|hearing impaired/i.test(rowHtml);

    items.push({
      id: `ytssubs:${id}`,
      provider: 'ytssubs',
      providerLabel: 'YTS-Subs',
      language: lang.code2,
      languageName: lang.name,
      releaseName,
      fileName: `${slug}.zip`,
      rating: ratingMatch ? Number(ratingMatch[1]) : 0,
      downloads: null,
      hearingImpaired,
      fps: null,
      isHashMatch: false,
      uploader: uploaderMatch ? stripTags(uploaderMatch[1]) : null,
      format: 'zip',
      downloadUrl: `https://subtitles.yts-subs.com/subtitles/${slug}.zip`,
      downloadMeta: {
        kind: 'zip-with-referer',
        referer: `${BASE_URL}/subtitles/${slug}`,
        fallbackDetailUrl: `${BASE_URL}/subtitles/${slug}`,
      },
    });
  }

  return items;
}
