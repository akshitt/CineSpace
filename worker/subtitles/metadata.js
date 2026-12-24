const UA = 'CineSpace/1.0 (Cloudflare Workers)';
const META_CACHE_TTL_MS = 15 * 60 * 1000;
const META_CACHE_MAX = 200;
const metaCache = new Map();

function getCachedMeta(key) {
  const entry = metaCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > META_CACHE_TTL_MS) {
    metaCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedMeta(key, value) {
  if (metaCache.size >= META_CACHE_MAX) {
    const oldestKey = metaCache.keys().next().value;
    if (oldestKey !== undefined) metaCache.delete(oldestKey);
  }
  metaCache.set(key, { value, ts: Date.now() });
}

function normalizeStr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function computeTitleSimilarity(candTitle, queryTitle) {
  const normCand = normalizeStr(candTitle);
  const normQuery = normalizeStr(queryTitle);
  if (!normCand || !normQuery) return 0;

  if (normCand === normQuery) return 110;

  // Whole-word phrase containment (e.g., "bodkin" inside "watching bodkin")
  const shorter = normCand.length <= normQuery.length ? normCand : normQuery;
  const longer = normCand.length <= normQuery.length ? normQuery : normCand;
  if (shorter.length >= 3) {
    const escaped = shorter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|\\s)${escaped}(\\s|$)`).test(longer)) {
      return 88;
    }
  }

  if (normCand.startsWith(normQuery) || normQuery.startsWith(normCand)) {
    return 65;
  }

  const qWords = [...new Set(normQuery.split(' ').filter(Boolean))];
  const cWords = [...new Set(normCand.split(' ').filter(Boolean))];
  if (qWords.length === 0 || cWords.length === 0) return 0;

  const qSet = new Set(qWords);
  let overlap = 0;
  for (const w of cWords) {
    if (qSet.has(w)) overlap++;
  }
  return Math.round(((2 * overlap) / (qWords.length + cWords.length)) * 75);
}

function scoreCandidate(cand, refQueries, targetYear, targetType) {
  let bestTitleSim = 0;
  for (let i = 0; i < refQueries.length; i++) {
    const sim = computeTitleSimilarity(cand.title, refQueries[i]);
    if (sim > bestTitleSim) {
      bestTitleSim = sim;
    }
  }

  let totalScore = bestTitleSim;

  if (targetType && cand.type === targetType) {
    totalScore += 35;
  } else if (targetType && cand.type && cand.type !== targetType) {
    totalScore -= 25;
  }

  if (targetYear && cand.year) {
    const diff = Math.abs(Number(targetYear) - Number(cand.year));
    if (diff === 0) totalScore += 45;
    else if (diff === 1) totalScore += 20;
    else totalScore -= Math.min(30, diff * 3);
  }

  if (cand.rank && cand.rank > 0) {
    totalScore += Math.max(0, 12 - Math.log10(cand.rank) * 3);
  }

  return { totalScore, bestTitleSim };
}

async function fetchImdbSuggest(title) {
  const cleaned = String(title || '').trim();
  if (!cleaned) return [];
  const slug = cleaned.toLowerCase().replace(/[^a-z0-9]/g, '_');
  const firstChar = /^[a-z0-9]/.test(slug) ? slug[0] : 'x';
  const url = `https://v3.sg.media-imdb.com/suggestion/${firstChar}/${encodeURIComponent(cleaned)}.json`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data?.d) ? data.d : [];
    return list
      .filter((item) => item?.id && /^tt\d+$/.test(item.id))
      .map((item) => {
        const qid = String(item.qid || item.q || '').toLowerCase();
        const isSeries = qid.includes('series') || qid.includes('tv');
        return {
          imdbId: item.id,
          title: item.l || '',
          year: item.y ? Number(item.y) : null,
          type: isSeries ? 'series' : 'movie',
          poster: item.i?.imageUrl || null,
          rank: item.rank || 999999,
          source: 'imdb',
        };
      });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCinemeta(title, type) {
  const cleaned = String(title || '').trim();
  if (!cleaned) return [];
  const mediaType = type === 'series' ? 'series' : 'movie';
  const url = `https://v3-cinemeta.strem.io/catalog/${mediaType}/top/search=${encodeURIComponent(cleaned)}.json`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA } });
    if (!res.ok) return [];
    const data = await res.json();
    const metas = Array.isArray(data?.metas) ? data.metas : [];
    return metas
      .filter((m) => (m.imdb_id || m.id) && /^tt\d+$/.test(m.imdb_id || m.id))
      .map((m) => {
        const yrMatch = String(m.releaseInfo || '').match(/\d{4}/);
        return {
          imdbId: m.imdb_id || m.id,
          title: m.name || '',
          year: yrMatch ? Number(yrMatch[0]) : null,
          type: m.type === 'series' ? 'series' : 'movie',
          poster: m.poster || null,
          rank: 5000,
          source: 'cinemeta',
        };
      });
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function mergeCandidates(byId, lists) {
  for (const list of lists) {
    for (const cand of list) {
      const existing = byId.get(cand.imdbId);
      if (!existing) {
        byId.set(cand.imdbId, cand);
      } else {
        byId.set(cand.imdbId, {
          ...existing,
          poster: existing.poster || cand.poster,
          year: existing.year || cand.year,
          rank: Math.min(existing.rank || 999999, cand.rank || 999999),
        });
      }
    }
  }
}

function buildFallbackQueries(title, existingQueries) {
  const seen = new Set(existingQueries.map(normalizeStr).filter(Boolean));
  const out = [];
  const pushIfNew = (q) => {
    const clean = String(q || '').trim();
    const norm = normalizeStr(clean);
    if (norm && norm.length >= 2 && !seen.has(norm)) {
      seen.add(norm);
      out.push(clean);
    }
  };

  const words = String(title || '').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    pushIfNew(words.slice(1).join(' '));
  }
  if (words.length >= 3) {
    pushIfNew(words.slice(0, -1).join(' '));
  }
  const splitFirst = String(title || '').split(/\s*(?:—|–|\s-\s|\s\|\s|:\s)\s*/)[0];
  pushIfNew(splitFirst);

  return out.slice(0, 3);
}

function rankAll(byId, refQueries, year, type) {
  return [...byId.values()]
    .map((c) => {
      const { totalScore, bestTitleSim } = scoreCandidate(c, refQueries, year, type);
      return {
        ...c,
        _score: totalScore,
        _titleSim: bestTitleSim,
      };
    })
    .sort((a, b) => b._score - a._score);
}

export async function resolveMedia({ title, folderTitle = null, year = null, type = 'movie', imdbId = null }) {
  const targetType = type === 'movie' || type === 'series' ? type : null;
  const cleanImdb = imdbId && /^tt\d+$/i.test(String(imdbId).trim()) ? String(imdbId).trim().toLowerCase() : null;
  if (cleanImdb) {
    return {
      imdbId: cleanImdb,
      title,
      year,
      type: targetType || 'movie',
      poster: `https://images.metahub.space/poster/small/${cleanImdb}/img`,
      matchConfidence: 'high',
      candidates: [
        {
          imdbId: cleanImdb,
          title,
          year,
          type: targetType || 'movie',
          poster: `https://images.metahub.space/poster/small/${cleanImdb}/img`,
        },
      ],
    };
  }

  const cacheKey = `${normalizeStr(title)}|${normalizeStr(folderTitle)}|${year || ''}|${targetType || 'auto'}`;
  const cached = getCachedMeta(cacheKey);
  if (cached) return cached;

  const fetchCinemetaForQuery = (q) =>
    targetType ? [fetchCinemeta(q, targetType)] : [fetchCinemeta(q, 'movie'), fetchCinemeta(q, 'series')];

  const refQueries = [title];
  const pass1Fetches = [fetchImdbSuggest(title), ...fetchCinemetaForQuery(title)];

  if (folderTitle && normalizeStr(folderTitle) !== normalizeStr(title)) {
    refQueries.push(folderTitle);
    pass1Fetches.push(fetchImdbSuggest(folderTitle), ...fetchCinemetaForQuery(folderTitle));
  }

  const byId = new Map();
  const pass1Results = await Promise.all(pass1Fetches);
  mergeCandidates(byId, pass1Results);

  let ranked = rankAll(byId, refQueries, year, targetType);

  // Pass 2: fuzzy fallback if top match similarity is weak (< 60)
  if (!ranked[0] || ranked[0]._titleSim < 60) {
    const fallbacks = buildFallbackQueries(title, refQueries);
    if (fallbacks.length > 0) {
      refQueries.push(...fallbacks);
      const pass2Fetches = fallbacks.flatMap((q) => [fetchImdbSuggest(q), ...fetchCinemetaForQuery(q)]);
      const pass2Results = await Promise.all(pass2Fetches);
      mergeCandidates(byId, pass2Results);
      ranked = rankAll(byId, refQueries, year, targetType);
    }
  }

  const bestSim = ranked[0]?._titleSim || 0;
  const matchConfidence = bestSim >= 80 ? 'high' : bestSim >= 45 ? 'medium' : 'low';
  const candidates = ranked.slice(0, 6).map(({ _score, _titleSim, rank, source, ...rest }) => rest);

  // Garbage-match guard: refuse unrelated IMDb IDs when similarity < 35
  const top = bestSim >= 35 ? candidates[0] || null : null;
  const resolved = {
    imdbId: top?.imdbId || null,
    title: top?.title || folderTitle || title,
    year: top?.year || year,
    type: top?.type || targetType || 'movie',
    poster: top?.poster || null,
    matchConfidence,
    candidates,
  };

  setCachedMeta(cacheKey, resolved);
  return resolved;
}
