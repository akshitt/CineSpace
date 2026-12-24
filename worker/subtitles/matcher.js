function normalizeSource(str) {
  const s = String(str || '').toLowerCase();
  if (/blu-?ray|bdrip|brrip|remux/.test(s)) return 'bluray';
  if (/web-?dl|webrip|web\b/.test(s)) return 'web';
  if (/hdtv/.test(s)) return 'hdtv';
  if (/dvdrip|dvd/.test(s)) return 'dvd';
  if (/hdrip/.test(s)) return 'hdrip';
  if (/cam|telesync|\bts\b|\btc\b|hdcam/.test(s)) return 'cam';
  return null;
}

function tokenizeRelease(str) {
  return String(str || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

const IGNORE_TOKENS = new Set([
  'srt', 'sub', 'ass', 'vtt', 'mkv', 'mp4', 'avi', 'the', 'and', 'for', 'with',
  'x264', 'x265', 'h264', 'h265', 'aac', 'ac3', 'dts', '10bit', 'eng', 'english',
]);

export function scoreSubtitle(sub, videoInfo = {}) {
  let score = 42;
  const matchReasons = [];

  const relText = `${sub.releaseName || ''} ${sub.fileName || ''}`;
  const relLower = relText.toLowerCase();

  if (sub.isHashMatch) {
    score += 55;
    matchReasons.push('Hash Match');
  }

  // Release group match
  if (videoInfo.releaseGroup) {
    const grp = videoInfo.releaseGroup.toLowerCase();
    const grpRx = new RegExp(`(^|[^a-z0-9])${grp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
    if (grpRx.test(relLower)) {
      score += 24;
      matchReasons.push(`Group: ${videoInfo.releaseGroup}`);
    }
  }

  // Source match
  const videoSrc = normalizeSource(videoInfo.source);
  const subSrc = normalizeSource(relText);
  if (videoSrc && subSrc) {
    if (videoSrc === subSrc) {
      score += 12;
      matchReasons.push(videoInfo.source);
    } else if (videoSrc !== 'cam' && subSrc === 'cam') {
      score -= 18;
    }
  }

  // Resolution match
  if (videoInfo.resolution) {
    const res = videoInfo.resolution.toLowerCase();
    if (relLower.includes(res)) {
      score += 8;
      matchReasons.push(videoInfo.resolution);
    }
  }

  // Episode tag check for series
  if (videoInfo.season != null && videoInfo.episode != null) {
    const s = String(videoInfo.season);
    const e = String(videoInfo.episode);
    const s2 = s.padStart(2, '0');
    const e2 = e.padStart(2, '0');
    const epRx = new RegExp(`(s0?${s}[._ x-]?e0?${e}\\b|\\b0?${s}x0?${e}\\b)`, 'i');
    if (epRx.test(relLower)) {
      score += 8;
      matchReasons.push(`S${s2}E${e2}`);
    }
  }

  // Token overlap beyond title
  const titleTokens = new Set(tokenizeRelease(videoInfo.title));
  const videoTokens = tokenizeRelease(videoInfo.stem).filter(
    (t) => !titleTokens.has(t) && !IGNORE_TOKENS.has(t)
  );
  const subTokens = new Set(tokenizeRelease(relText));
  let extraHits = 0;
  for (const t of videoTokens) {
    if (subTokens.has(t)) extraHits++;
  }
  if (extraHits > 0) {
    score += Math.min(16, extraHits * 4);
  }

  // Quality signals
  if (sub.rating != null && sub.rating > 0) {
    score += Math.min(6, Math.ceil(sub.rating / 5));
  }
  if (sub.downloads != null && sub.downloads > 20) {
    score += Math.min(4, Math.floor(Math.log10(sub.downloads)));
  }

  const clamped = Math.max(10, Math.min(100, Math.round(score)));
  return {
    score: clamped,
    matchReasons: [...new Set(matchReasons)],
  };
}
