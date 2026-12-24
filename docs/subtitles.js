(function () {
  'use strict';

  const DEFAULT_LANG_KEY = 'cs_sub_lang';

  const state = {
    initialized: false,
    initPromise: null,
    eventsBound: false,
    defaultLanguage: 'en',
    languages: [],
    target: null,
    searchSeq: 0,
    searchAbortController: null,
    searchCache: new Map(),
    currentSearch: null,
    searching: false,
    activeProviderFilter: 'all',
    resultFilterText: '',
    sortBy: 'score',
    previewItem: null,
    savedIds: new Set()
  };

  const $ = (id) => document.getElementById(id);

  function apiUrl(path) {
    if (typeof window.cinespaceApiUrl === 'function') return window.cinespaceApiUrl(path);
    const base = typeof window.getCineSpaceApiBase === 'function' ? window.getCineSpaceApiBase() : '';
    return base ? `${base}${path}` : path;
  }

  function hasApiBase() {
    const base = typeof window.getCineSpaceApiBase === 'function' ? window.getCineSpaceApiBase() : '';
    return Boolean(base);
  }

  function readStoredLang() {
    try { return localStorage.getItem(DEFAULT_LANG_KEY) || 'en'; } catch { return 'en'; }
  }

  function saveStoredLang(lang) {
    try {
      if (lang) localStorage.setItem(DEFAULT_LANG_KEY, lang);
    } catch { /* ignore */ }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function toast(msg, type = 'info') {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type);
      return;
    }
    const container = $('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast${type ? ` toast-${type}` : ''}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  async function api(path, options = {}) {
    const res = await fetch(apiUrl(path), {
      method: options.method || 'GET',
      headers: options.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function setOverlayOpen(el, open) {
    if (!el) return;
    el.classList.toggle('hidden', !open);
    el.setAttribute('aria-hidden', open ? 'false' : 'true');
  }

  function closeSubsDrawer() {
    if (state.searchAbortController) {
      state.searchAbortController.abort();
      state.searchAbortController = null;
    }
    setOverlayOpen($('subs-drawer'), false);
  }

  function closePreviewModal() {
    setOverlayOpen($('sub-preview-modal'), false);
  }

  function closeAll() {
    closePreviewModal();
    closeSubsDrawer();
  }

  function populateLanguageSelect(selectEl, selectedCode) {
    if (!selectEl) return;
    const langs = state.languages.length
      ? state.languages
      : [{ code2: 'en', name: 'English' }];
    if (selectEl.tagName === 'SELECT') {
      selectEl.innerHTML = langs
        .map((l) => {
          const code = l.code2 ?? l.code ?? 'en';
          const label = l.name ?? l.label ?? code;
          return `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`;
        })
        .join('');
    }
    const targetVal = selectedCode || state.defaultLanguage || 'en';
    selectEl.value = targetVal;
    if (selectEl.tagName === 'SELECT' && !selectEl.value && langs.length) {
      selectEl.value = langs[0].code2 ?? langs[0].code ?? 'en';
    }
  }

  async function refreshLanguages(force = false) {
    if (state.languages.length && !force) {
      populateLanguageSelect($('subs-lang-select'), state.defaultLanguage);
      populateLanguageSelect($('cfg-sub-lang'), state.defaultLanguage);
      return;
    }
    state.defaultLanguage = readStoredLang();
    if (!hasApiBase()) {
      populateLanguageSelect($('subs-lang-select'), state.defaultLanguage);
      populateLanguageSelect($('cfg-sub-lang'), state.defaultLanguage);
      return;
    }
    try {
      const data = await api('/api/subs/languages');
      state.languages = Array.isArray(data.languages) ? data.languages : [];
    } catch {
      state.languages = [];
    }
    populateLanguageSelect($('subs-lang-select'), state.defaultLanguage);
    populateLanguageSelect($('cfg-sub-lang'), state.defaultLanguage);
  }

  async function ensureLoaded() {
    if (state.initPromise) await state.initPromise;
    if (!state.languages.length) await refreshLanguages().catch(() => {});
  }

  function getActiveLanguage() {
    const sel = $('subs-lang-select');
    return (sel && sel.value) || state.defaultLanguage || 'en';
  }

  function getTargetKey(target = state.target) {
    if (!target) return 'none';
    const s = target.season != null ? `S${target.season}` : '';
    const e = target.episode != null ? `E${target.episode}` : '';
    return `title:${target.imdbId || target.title || ''}:${target.type}:${s}${e}`;
  }

  function updateSubsDrawerHeader(searchData = null) {
    const target = state.target;
    if (!target) return;

    const titleEl = $('subs-drawer-title');
    const subEl = $('subs-drawer-sub');
    const badgeEl = $('subs-mode-badge');
    const seRow = $('subs-se-row');
    const seasonInput = $('subs-season-input');
    const episodeInput = $('subs-episode-input');

    const ctx = searchData?.context || searchData?.media || {};
    const isSeries = target.type === 'series';
    const seText =
      isSeries && target.season != null && target.episode != null
        ? ` · S${pad2(target.season)}E${pad2(target.episode)}`
        : '';
    const displayTitle = ctx.title || target.title || target.imdbId || 'Subtitles';
    const displayYear = ctx.year || target.year;
    const imdbId = ctx.imdbId || target.imdbId;

    if (titleEl) titleEl.textContent = `${displayTitle}${seText}`;
    if (subEl) {
      const parts = [isSeries ? 'Series' : 'Film'];
      if (displayYear) parts.push(String(displayYear));
      if (imdbId) parts.push(imdbId);
      subEl.textContent = parts.join(' · ');
    }
    if (badgeEl) {
      badgeEl.textContent = 'Browser Download';
      badgeEl.classList.remove('mode-local');
      badgeEl.classList.add('mode-downloads');
    }
    if (seRow) seRow.classList.toggle('hidden', !isSeries);
    if (isSeries) {
      if (seasonInput) seasonInput.value = target.season ?? 1;
      if (episodeInput) episodeInput.value = target.episode ?? 1;
    }
  }

  function renderSubsLoading() {
    const chipsEl = $('subs-provider-chips');
    const resultsEl = $('subs-results');
    if (chipsEl) {
      chipsEl.innerHTML = '<span class="pill pill-muted">Querying subtitle providers…</span>';
    }
    if (resultsEl) {
      resultsEl.innerHTML =
        '<div class="results-state"><div class="subs-spinner"></div><div>Searching zero-key subtitle providers…</div></div>';
    }
  }

  function renderSubsResults() {
    const data = state.currentSearch;
    const chipsEl = $('subs-provider-chips');
    const resultsEl = $('subs-results');
    if (!data) return;

    const allResults = Array.isArray(data.results) ? data.results : [];
    const stats = Array.isArray(data.providerStats) ? data.providerStats : [];

    if (chipsEl) {
      const chipsHtml = [
        `<button type="button" class="provider-chip ${state.activeProviderFilter === 'all' ? 'active' : ''}" data-prov="all">All (${allResults.length})</button>`,
        ...stats.map((st) => {
          const isLoading = st.status === 'loading';
          const cls = st.status === 'error' ? 'error' : isLoading ? 'loading' : '';
          const active = state.activeProviderFilter === st.id ? 'active' : '';
          const titleAttr = st.status === 'error' && st.error ? `title="${escapeHtml(st.error)}"` : '';
          const countText = st.status === 'error' ? 'err' : isLoading ? '…' : st.count;
          return `<button type="button" class="provider-chip ${cls} ${active}" data-prov="${escapeHtml(st.id)}" ${titleAttr}>${escapeHtml(st.label || st.id)} (${countText})</button>`;
        })
      ].join('');

      chipsEl.innerHTML = chipsHtml;
      chipsEl.querySelectorAll('.provider-chip').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activeProviderFilter = btn.dataset.prov || 'all';
          renderSubsResults();
        });
      });
    }

    if (!resultsEl) return;

    const textFilter = state.resultFilterText.trim().toLowerCase();
    let visible = allResults.filter((item) => {
      if (state.activeProviderFilter !== 'all' && item.provider !== state.activeProviderFilter) {
        return false;
      }
      if (textFilter) {
        const hay = `${item.releaseName || ''} ${item.fileName || ''} ${item.uploader || ''} ${item.languageName || ''}`.toLowerCase();
        if (!hay.includes(textFilter)) return false;
      }
      return true;
    });

    visible = [...visible].sort((a, b) => {
      if (state.sortBy === 'rating') {
        return (b.rating ?? -1) - (a.rating ?? -1) || (b.score ?? 0) - (a.score ?? 0);
      }
      if (state.sortBy === 'downloads') {
        return (b.downloads ?? -1) - (a.downloads ?? -1) || (b.score ?? 0) - (a.score ?? 0);
      }
      if (state.sortBy === 'provider') {
        return String(a.providerLabel || '').localeCompare(String(b.providerLabel || '')) || (b.score ?? 0) - (a.score ?? 0);
      }
      return (b.score ?? 0) - (a.score ?? 0);
    });

    if (visible.length === 0) {
      resultsEl.innerHTML = state.searching
        ? '<div class="results-state"><div class="subs-spinner"></div><div>Searching subtitle providers…</div></div>'
        : '<div class="results-state">No matching subtitles found. Try switching language or adjusting Season/Episode.</div>';
      return;
    }

    const targetKey = getTargetKey();
    resultsEl.innerHTML = visible
      .map((item, idx) => {
        const score = Number(item.score ?? 0);
        const scoreClass = score >= 80 ? 'score-high' : score >= 60 ? 'score-mid' : 'score-low';
        const itemKey = String(item.id || `${item.provider || 'sub'}:${idx}`);
        const isSaved = state.savedIds.has(`${targetKey}|${itemKey}`);
        const reasons = (item.matchReasons || [])
          .map((r) => `<span class="pill pill-green">${escapeHtml(r)}</span>`)
          .join('');

        const metaBits = [item.providerLabel, item.languageName].filter(Boolean);
        if (item.fps) metaBits.push(`${item.fps} fps`);
        const metaParts = metaBits.map((b) => `<span>${escapeHtml(b)}</span>`);
        if (item.rating != null) metaParts.push(`<span style="display:inline-flex;align-items:center;"><svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" style="vertical-align:-1px;margin-right:2px;" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>${escapeHtml(String(item.rating))}</span>`);
        if (item.downloads != null) metaParts.push(`<span style="display:inline-flex;align-items:center;"><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-1px;margin-right:2px;" aria-hidden="true"><path d="M12 3v12"/><polyline points="7 10 12 15 17 10"/><path d="M5 20h14"/></svg>${escapeHtml(String(item.downloads))}</span>`);
        if (item.uploader) metaParts.push(`<span>${escapeHtml('by ' + item.uploader)}</span>`);
        const metaLine = metaParts.join('<span class="sub-meta-dot">·</span>');

        return `
          <div class="sub-card" data-sub-idx="${idx}">
            <div class="score-box ${scoreClass}">
              <span class="score-num">${score}%</span>
              <span class="score-lbl">match</span>
            </div>
            <div class="sub-main">
              <div class="sub-release">${escapeHtml(item.releaseName || item.fileName || 'Subtitle')}</div>
              <div class="sub-meta-row">
                ${metaLine}
                ${reasons}
                ${item.hearingImpaired ? '<span class="pill pill-muted">HI</span>' : ''}
              </div>
            </div>
            <div class="sub-actions">
              <button type="button" class="small-btn btn-preview">Preview</button>
              <button type="button" class="small-btn btn-fetch ${isSaved ? 'btn-saved' : 'nav-btn-accent'}">
                ${isSaved ? '<span style="display:inline-flex;align-items:center;gap:4px;"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>Downloaded</span>' : 'Download'}
              </button>
            </div>
          </div>
        `;
      })
      .join('');

    resultsEl.querySelectorAll('.sub-card').forEach((card) => {
      const idx = Number(card.dataset.subIdx);
      const item = visible[idx];
      if (!item) return;
      const itemKey = String(item.id || `${item.provider || 'sub'}:${idx}`);
      const prevBtn = card.querySelector('.btn-preview');
      const fetchBtn = card.querySelector('.btn-fetch');
      if (prevBtn) prevBtn.addEventListener('click', () => openPreview(item, itemKey));
      if (fetchBtn) fetchBtn.addEventListener('click', () => downloadSubtitle(item, fetchBtn, itemKey));
    });
  }

  function mergeProviderItems(targetList, incomingItems) {
    const existingIds = new Set(targetList.map((r) => r.id).filter(Boolean));
    for (const item of incomingItems || []) {
      if (item.id && existingIds.has(item.id)) continue;
      if (item.id) existingIds.add(item.id);
      targetList.push(item);
    }
    targetList.sort(
      (a, b) =>
        (b.score ?? 0) - (a.score ?? 0) ||
        (b.rating ?? -1) - (a.rating ?? -1) ||
        (b.downloads ?? 0) - (a.downloads ?? 0)
    );
  }

  async function runSearch({ bypassCache = false } = {}) {
    const target = state.target;
    if (!target) return;

    if (!hasApiBase()) {
      const resultsEl = $('subs-results');
      if (resultsEl) resultsEl.innerHTML = '<div class="results-state">Configure your Worker Proxy URL in Settings to search subtitles.</div>';
      return;
    }

    const language = getActiveLanguage();
    const override = {
      imdbId: target.imdbId || null,
      title: target.title || '',
      year: target.year ? Number(target.year) : null,
      type: target.type,
      season: target.season,
      episode: target.episode
    };

    const cacheKey = `title|${target.imdbId || target.title}|${target.type}|${target.season ?? ''}|${target.episode ?? ''}|${language}`;

    if (!bypassCache && state.searchCache.has(cacheKey)) {
      const cached = state.searchCache.get(cacheKey);
      state.currentSearch = cached;
      state.searching = false;
      updateSubsDrawerHeader(cached);
      renderSubsResults();
      return;
    }

    if (state.searchAbortController) {
      state.searchAbortController.abort();
      state.searchAbortController = null;
    }

    const seq = ++state.searchSeq;
    const ctrl = new AbortController();
    state.searchAbortController = ctrl;
    state.searching = true;
    renderSubsLoading();

    const ensureSearchState = () => {
      if (!state.currentSearch) {
        state.currentSearch = {
          context: { title: target.title, year: target.year, imdbId: target.imdbId },
          results: [],
          providerStats: []
        };
      }
      return state.currentSearch;
    };

    const handleStreamEvent = (ev) => {
      if (!ev || seq !== state.searchSeq) return;
      if (ev.type === 'meta') {
        state.currentSearch = {
          context: ev.context || ev.media || { title: target.title, year: target.year, imdbId: target.imdbId },
          results: [],
          providerStats: Array.isArray(ev.providerStats) ? ev.providerStats : []
        };
        updateSubsDrawerHeader(state.currentSearch);
        renderSubsResults();
      } else if (ev.type === 'provider') {
        const cur = ensureSearchState();
        const stat = ev.stat || (ev.provider ? {
          id: ev.provider,
          label: ev.label || ev.provider,
          status: ev.status || (ev.error ? 'error' : 'ok'),
          count: ev.count ?? (Array.isArray(ev.items) ? ev.items.length : 0),
          error: ev.error || ''
        } : null);
        if (stat) {
          const idx = cur.providerStats.findIndex((s) => s.id === stat.id);
          if (idx !== -1) cur.providerStats[idx] = stat;
          else cur.providerStats.push(stat);
        }
        if (Array.isArray(ev.items) && ev.items.length) {
          mergeProviderItems(cur.results, ev.items);
        }
        renderSubsResults();
      } else if (ev.type === 'done') {
        const cur = ensureSearchState();
        if (ev.context) cur.context = ev.context;
        if (Array.isArray(ev.providerStats)) cur.providerStats = ev.providerStats;
        if (Array.isArray(ev.results)) cur.results = ev.results;
        state.searching = false;
        state.searchCache.set(cacheKey, cur);
        updateSubsDrawerHeader(cur);
        renderSubsResults();
      } else if (ev.type === 'error') {
        throw new Error(ev.error || 'Subtitle search failed');
      }
    };

    const body = { query: target.title || '', override, language };

    try {
      const res = await fetch(apiUrl('/api/subs/search-stream'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });

      if (res.status === 404 || res.status === 405 || res.status === 501) {
        const fallbackData = await api('/api/subs/search', {
          method: 'POST',
          body,
          signal: ctrl.signal
        });
        if (seq !== state.searchSeq) return;
        state.searchCache.set(cacheKey, fallbackData);
        state.currentSearch = fallbackData;
        state.searching = false;
        updateSubsDrawerHeader(fallbackData);
        renderSubsResults();
        return;
      }

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }

      if (!res.body || typeof res.body.getReader !== 'function') {
        const data = await res.json();
        if (seq !== state.searchSeq) return;
        state.searchCache.set(cacheKey, data);
        state.currentSearch = data;
        state.searching = false;
        updateSubsDrawerHeader(data);
        renderSubsResults();
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (seq !== state.searchSeq) {
          reader.cancel().catch(() => {});
          return;
        }
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          handleStreamEvent(JSON.parse(trimmed));
        }
      }

      buf += decoder.decode();
      if (buf.trim() && seq === state.searchSeq) {
        handleStreamEvent(JSON.parse(buf.trim()));
      }

      if (seq === state.searchSeq && state.searching) {
        state.searching = false;
        if (state.currentSearch) {
          state.searchCache.set(cacheKey, state.currentSearch);
          renderSubsResults();
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError' || seq !== state.searchSeq) return;
      state.searching = false;
      const chipsEl = $('subs-provider-chips');
      const resultsEl = $('subs-results');
      if (chipsEl) chipsEl.innerHTML = '';
      if (resultsEl) {
        resultsEl.innerHTML = `<div class="results-state">Search error: ${escapeHtml(err.message)}</div>`;
      }
    } finally {
      if (state.searchAbortController === ctrl) {
        state.searchAbortController = null;
      }
    }
  }

  async function openForTitle(opts = {}) {
    await ensureLoaded();

    const { imdbId = null, title = '', year = null, type = 'movie', season = null, episode = null } = opts || {};
    const isSeries = type === 'series' || season != null || episode != null;
    const normType = isSeries ? 'series' : 'movie';
    const normSeason = isSeries ? (season !== null && season !== undefined && season !== '' ? Number(season) : 1) : null;
    const normEpisode = isSeries ? (episode !== null && episode !== undefined && episode !== '' ? Number(episode) : 1) : null;

    state.target = {
      imdbId: imdbId || null,
      title: title || '',
      year: year || null,
      type: normType,
      season: normSeason,
      episode: normEpisode
    };
    state.activeProviderFilter = 'all';
    state.resultFilterText = '';
    const filterInput = $('subs-filter-input');
    if (filterInput) filterInput.value = '';

    closePreviewModal();
    setOverlayOpen($('subs-drawer'), true);
    updateSubsDrawerHeader(null);

    await runSearch();
  }

  async function openPreview(item, itemKey = null) {
    const target = state.target;
    if (!target || !item) return;

    state.previewItem = { item, itemKey: itemKey || String(item.id || '') };

    const titleEl = $('sub-preview-title');
    const metaEl = $('sub-preview-meta');
    const contentEl = $('sub-preview-content');
    const fetchBtn = $('sub-preview-fetch-btn');

    if (titleEl) titleEl.textContent = item.releaseName || item.fileName || 'Subtitle Preview';
    if (metaEl) metaEl.textContent = `Loading preview from ${item.providerLabel || 'provider'}…`;
    if (contentEl) contentEl.textContent = 'Downloading and extracting subtitle…';
    if (fetchBtn) fetchBtn.disabled = false;

    setOverlayOpen($('sub-preview-modal'), true);

    try {
      const data = await api('/api/subs/preview', {
        method: 'POST',
        body: {
          item,
          season: target.season,
          episode: target.episode
        }
      });
      const text = typeof data.text === 'string'
        ? data.text
        : (Array.isArray(data.lines) ? data.lines.join('\n') : '');
      const fname = data.filename || data.innerFilename || 'subtitle';
      const lineCount = Array.isArray(data.lines) ? data.lines.length : (data.totalLines ?? text.split('\n').length);
      if (metaEl) {
        metaEl.textContent = `${item.providerLabel || 'Provider'} • ${fname} • ${lineCount} lines`;
      }
      if (contentEl) {
        contentEl.textContent = text || '(Empty subtitle file)';
      }
    } catch (err) {
      if (metaEl) metaEl.textContent = 'Preview failed';
      if (contentEl) contentEl.textContent = err.message;
    }
  }

  function parseFilenameFromDisposition(header, fallback) {
    if (!header) return fallback;
    const starMatch = header.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (starMatch) {
      try {
        return decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''));
      } catch { /* fall through */ }
    }
    const plainMatch = header.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i);
    if (plainMatch) {
      return (plainMatch[1] || plainMatch[2] || '').trim();
    }
    return fallback;
  }

  function buildFallbackFilename(item, target, language) {
    const base = String(target.title || item.releaseName || 'subtitle')
      .replace(/[\\/:*?"<>|]+/g, '')
      .trim()
      .replace(/\s+/g, '.');
    const se = target.type === 'series' && target.season != null && target.episode != null
      ? `.S${pad2(target.season)}E${pad2(target.episode)}`
      : '';
    const langPart = language ? `.${language}` : '';
    return `${base}${se}${langPart}.srt`;
  }

  async function downloadSubtitle(item, btnEl = null, itemKey = null) {
    const target = state.target;
    if (!target || !item) return;

    const prevText = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Downloading…';
    }

    try {
      const language = getActiveLanguage();
      const res = await fetch(apiUrl('/api/subs/download'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          item,
          title: state.currentSearch?.context?.title || target.title || '',
          year: state.currentSearch?.context?.year || target.year || null,
          season: target.season,
          episode: target.episode,
          language
        })
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }

      const blob = await res.blob();
      const disp = res.headers.get('Content-Disposition') || res.headers.get('content-disposition') || '';
      const filename = parseFilenameFromDisposition(disp, buildFallbackFilename(item, target, language));

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);

      const resolvedKey = itemKey || String(item.id || item.releaseName || '');
      state.savedIds.add(`${getTargetKey(target)}|${resolvedKey}`);

      if (btnEl) {
        btnEl.disabled = false;
        btnEl.className = 'small-btn btn-fetch btn-saved';
        btnEl.innerHTML = '<span style="display:inline-flex;align-items:center;gap:4px;"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>Downloaded</span>';
      } else {
        renderSubsResults();
      }

      toast(`Downloaded ${filename}`, 'success');
    } catch (err) {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = prevText || 'Download';
      }
      toast(`Download failed: ${err.message}`, 'error');
    }
  }

  async function loadSettingsIntoModal() {
    state.defaultLanguage = readStoredLang();
    await refreshLanguages(false);
    populateLanguageSelect($('cfg-sub-lang'), state.defaultLanguage);
  }

  function saveSettingsFromModal() {
    const sel = $('cfg-sub-lang');
    if (sel?.value) {
      state.defaultLanguage = sel.value;
      saveStoredLang(sel.value);
      const drawerSel = $('subs-lang-select');
      if (drawerSel) drawerSel.value = sel.value;
    }
  }

  function bindEvents() {
    if (state.eventsBound) return;
    state.eventsBound = true;

    document.querySelectorAll('[data-close="subs"]').forEach((el) => {
      el.addEventListener('click', closeSubsDrawer);
    });
    document.querySelectorAll('[data-close="sub-preview"]').forEach((el) => {
      el.addEventListener('click', closePreviewModal);
    });

    const langSelect = $('subs-lang-select');
    if (langSelect) {
      langSelect.addEventListener('change', async () => {
        state.defaultLanguage = langSelect.value;
        saveStoredLang(langSelect.value);
        if (state.target) await runSearch();
      });
    }

    const triggerSeSearch = async () => {
      if (!state.target) return;
      const sEl = $('subs-season-input');
      const eEl = $('subs-episode-input');
      const sVal = sEl && sEl.value !== '' ? Math.max(0, Number(sEl.value)) : 1;
      const eVal = eEl && eEl.value !== '' ? Math.max(0, Number(eEl.value)) : 1;
      state.target.season = Number.isFinite(sVal) ? sVal : 1;
      state.target.episode = Number.isFinite(eVal) ? eVal : 1;
      updateSubsDrawerHeader(state.currentSearch);
      await runSearch({ bypassCache: true });
    };

    $('subs-se-search-btn')?.addEventListener('click', triggerSeSearch);
    [$('subs-season-input'), $('subs-episode-input')].forEach((inp) => {
      inp?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          triggerSeSearch();
        }
      });
    });

    $('subs-filter-input')?.addEventListener('input', (e) => {
      state.resultFilterText = e.target.value || '';
      renderSubsResults();
    });

    $('subs-sort-select')?.addEventListener('change', (e) => {
      state.sortBy = e.target.value || 'score';
      renderSubsResults();
    });

    $('sub-preview-fetch-btn')?.addEventListener('click', () => {
      if (state.previewItem?.item) {
        const { item, itemKey } = state.previewItem;
        closePreviewModal();
        downloadSubtitle(item, null, itemKey);
      }
    });
  }

  function init() {
    if (state.initPromise) return state.initPromise;
    state.initialized = true;
    state.defaultLanguage = readStoredLang();
    bindEvents();
    state.initPromise = refreshLanguages(false).catch(() => {});
    return state.initPromise;
  }

  window.ShowSubtitles = {
    init,
    openForTitle,
    loadSettingsIntoModal,
    saveSettingsFromModal,
    refreshLanguages,
    closeAll
  };
})();
