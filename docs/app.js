'use strict';

(function () {
  const $ = (id) => document.getElementById(id);

  const CURATED_TITLES = [
    { id: 'tt0816692', type: 'movie', title: 'Interstellar', year: '2014' },
    { id: 'tt0903747', type: 'series', title: 'Breaking Bad', year: '2008' },
    { id: 'tt1375666', type: 'movie', title: 'Inception', year: '2010' },
    { id: 'tt0110912', type: 'movie', title: 'Pulp Fiction', year: '1994' },
    { id: 'tt2356777', type: 'series', title: 'True Detective', year: '2014' },
    { id: 'tt6751668', type: 'movie', title: 'Parasite', year: '2019' },
    { id: 'tt11280740', type: 'series', title: 'Severance', year: '2022' },
    { id: 'tt0118715', type: 'movie', title: 'The Big Lebowski', year: '1998' },
    { id: 'tt2543164', type: 'movie', title: 'Arrival', year: '2016' },
    { id: 'tt3032476', type: 'series', title: 'Better Call Saul', year: '2015' },
    { id: 'tt1856101', type: 'movie', title: 'Blade Runner 2049', year: '2017' },
    { id: 'tt7366338', type: 'series', title: 'Chernobyl', year: '2019' }
  ];

  const GENRE_FALLBACK_THEMES = {
    scifi: { pH: 192, sH: 235 },
    horror: { pH: 354, sH: 22 },
    action: { pH: 34, sH: 356 },
    crime: { pH: 32, sH: 348 },
    thriller: { pH: 202, sH: 346 },
    drama: { pH: 33, sH: 214 },
    comedy: { pH: 332, sH: 42 },
    fantasy: { pH: 271, sH: 174 },
    mystery: { pH: 175, sH: 258 },
    default: { pH: 258, sH: 330 }
  };

  const state = {
    themeMode: 'dark',
    lastHues: { pH: 258, sH: 330 },
    currentTitle: null,
    selectedSeason: 1,
    watchlist: { version: 1, updatedAt: '', items: {} },
    history: [],
    drawerWatchlistFilter: 'all',
    searchResults: [],
    activeDropdownIdx: -1,
    searchTimer: null,
    searchAbort: null,
    enrichAbort: null,
    seasonReviewAbort: null,
    vibeCheckAbort: null,
    activePulseKey: null
  };

  const SVG_TOMATO_FRESH =
    '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="12" cy="13.5" r="8" fill="#ef4444"/><path d="M12 5.5c-1.5-2-3.8-2.2-5-1.4 1.8.8 2.8 1.6 3.5 2.4-2.1-.3-3.7.4-4.5 1.5 2-.1 3.7.3 5 1 1.3-.7 3-1.1 5-1-.8-1.1-2.4-1.8-4.5-1.5.7-.8 1.7-1.6 3.5-2.4-1.2-.8-3.5-.6-5 1.4z" fill="#22c55e"/></svg>';
  const SVG_TOMATO_ROTTEN =
    '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M12 4l2.4 3.6 4.1-1.3-1.5 4.2 3.5 2.5-3.9 1.9.7 4.2-4.1-1.6-3.2 3.1-1.3-4.1-4.2-.6 2.7-3.4-2.1-3.8 4.2.9z" fill="#84cc16"/></svg>';
  const SVG_POPCORN =
    '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M6 10l1.5 11h9L18 10H6z" fill="#fbbf24"/><circle cx="8" cy="8.5" r="2.8" fill="#fef3c7"/><circle cx="12" cy="6.8" r="3" fill="#fef9c3"/><circle cx="16" cy="8.5" r="2.8" fill="#fef3c7"/></svg>';
  const SVG_CLOSE_SM =
    '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>';

  // ---- API Base Helpers ----

  function getApiBase() {
    const saved = (() => {
      try { return localStorage.getItem('cs_api_base') || ''; } catch { return ''; }
    })();
    const raw = (saved || window.CINESPACE_API_BASE || '').trim();
    return raw.replace(/\/+$/, '');
  }
  window.getCineSpaceApiBase = getApiBase;

  function apiUrl(path) {
    const base = getApiBase();
    return base ? `${base}${path}` : path;
  }
  window.cinespaceApiUrl = apiUrl;

  // ---- Toasts & Utilities ----

  function showToast(msg, type = 'info') {
    const container = $('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = `toast${type ? ` toast-${type}` : ''}`;
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }
  window.showToast = showToast;

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function formatCompactCount(n) {
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
    return String(n);
  }

  function posterFallback(item) {
    const id = item?.imdbId || item?.id || '';
    return item?.poster || (id ? `https://images.metahub.space/poster/small/${encodeURIComponent(id)}/img` : '');
  }

  // ---- Theme & Color Extraction ----

  function readStoredThemeMode() {
    try {
      return localStorage.getItem('cs_theme') === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }

  function syncThemeButtons() {
    document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themeChoice === state.themeMode);
    });
  }

  function applyThemeVars({ pH, sH }) {
    const hue = Math.round(((Number(pH) ?? 258) % 360 + 360) % 360);
    const secHue = Math.round((((sH != null ? Number(sH) : hue + 45)) % 360 + 360) % 360);
    state.lastHues = { pH: hue, sH: secHue };
    const root = document.documentElement;
    if (state.themeMode === 'light') {
      root.style.setProperty('--theme-surface', `hsl(${hue}, 24%, 96.5%)`);
      root.style.setProperty('--theme-surface-2', `hsla(${hue}, 26%, 99%, 0.9)`);
      root.style.setProperty('--theme-surface-soft', `hsl(${hue}, 20%, 91.5%)`);
      root.style.setProperty('--theme-border', `hsla(${hue}, 22%, 18%, 0.12)`);
      root.style.setProperty('--text-main', `hsl(${hue}, 24%, 13%)`);
      root.style.setProperty('--text-muted', `hsl(${hue}, 14%, 40%)`);
      root.style.setProperty('--theme-primary', `hsl(${hue}, 56%, 39%)`);
      root.style.setProperty('--theme-secondary', `hsl(${secHue}, 50%, 42%)`);
      root.style.setProperty('--theme-glow', `hsla(${hue}, 62%, 56%, 0.14)`);
      root.style.setProperty('--theme-on-primary', '#ffffff');
    } else {
      root.style.setProperty('--theme-surface', `hsl(${hue}, 22%, 10.5%)`);
      root.style.setProperty('--theme-surface-2', `hsla(${hue}, 20%, 15.5%, 0.86)`);
      root.style.setProperty('--theme-surface-soft', `hsl(${hue}, 20%, 19%)`);
      root.style.setProperty('--theme-border', `hsla(${hue}, 30%, 82%, 0.12)`);
      root.style.setProperty('--text-main', `hsl(${hue}, 25%, 94%)`);
      root.style.setProperty('--text-muted', `hsl(${hue}, 16%, 68%)`);
      root.style.setProperty('--theme-primary', `hsl(${hue}, 62%, 78%)`);
      root.style.setProperty('--theme-secondary', `hsl(${secHue}, 58%, 78%)`);
      root.style.setProperty('--theme-glow', `hsla(${hue}, 65%, 68%, 0.24)`);
      root.style.setProperty('--theme-on-primary', `hsl(${hue}, 28%, 11%)`);
    }
    const tcMeta = document.getElementById('theme-color-meta');
    if (tcMeta) {
      tcMeta.setAttribute('content', state.themeMode === 'light' ? `hsl(${hue}, 24%, 96.5%)` : `hsl(${hue}, 22%, 10.5%)`);
    }
  }

  function setThemeMode(mode, persist = true) {
    state.themeMode = mode === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = state.themeMode;
    document.body.dataset.theme = state.themeMode;
    if (persist) {
      try { localStorage.setItem('cs_theme', state.themeMode); } catch { /* ignore */ }
    }
    syncThemeButtons();
    applyThemeVars(state.lastHues);
  }

  function resetHomeTheme() {
    document.body.dataset.mood = 'default';
    document.body.dataset.mediaType = 'none';
    const bg = $('ambient-backdrop');
    if (bg) bg.style.backgroundImage = 'none';
    applyThemeVars(GENRE_FALLBACK_THEMES.default);
  }

  function classifyMood(genres = []) {
    const joined = genres.join(' ').toLowerCase();
    if (/sci-fi|science|cyber/.test(joined)) return 'scifi';
    if (/horror/.test(joined)) return 'horror';
    if (/mystery|noir/.test(joined)) return 'mystery';
    if (/crime|thriller/.test(joined)) return 'crime';
    if (/action|adventure|war/.test(joined)) return 'action';
    if (/fantasy/.test(joined)) return 'fantasy';
    if (/comedy|animation|family/.test(joined)) return 'comedy';
    if (/drama|romance|history|biography/.test(joined)) return 'drama';
    return 'default';
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return [h * 360, s * 100, l * 100];
  }

  function extractThemeFromImage(imageUrl) {
    return new Promise((resolve) => {
      if (!imageUrl || !getApiBase()) return resolve(null);
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const timer = setTimeout(() => resolve(null), 4000);
      img.onload = () => {
        clearTimeout(timer);
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 48;
          canvas.height = 48;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, 48, 48);
          const { data } = ctx.getImageData(0, 0, 48, 48);
          const bins = Array.from({ length: 12 }, () => ({ weight: 0, hSum: 0, sSum: 0, count: 0 }));
          for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 200) continue;
            const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
            if (l < 8 || l > 92 || s < 14) continue;
            const b = bins[Math.floor(h / 30) % 12];
            const w = (s / 100) * (1 - Math.abs(l - 50) / 50);
            b.weight += w; b.hSum += h * w; b.sSum += s * w; b.count += 1;
          }
          const ranked = bins.filter((b) => b.count > 0).sort((a, b) => b.weight - a.weight);
          if (!ranked.length) return resolve(null);
          const pH = ranked[0].hSum / ranked[0].weight;
          const sec = ranked.slice(1).find((b) => {
            const dh = Math.abs((b.hSum / b.weight) - pH);
            return Math.min(dh, 360 - dh) >= 35;
          });
          const sH = sec ? (sec.hSum / sec.weight) : (pH + 48) % 360;
          resolve({ pH: Math.round(pH), sH: Math.round(sH) });
        } catch { resolve(null); }
      };
      img.onerror = () => { clearTimeout(timer); resolve(null); };
      img.src = apiUrl(`/api/image?url=${encodeURIComponent(imageUrl)}`);
    });
  }

  // ---- Navigation Stages ----

  function setActiveNav(which) {
    $('open-frames-btn')?.classList.toggle('active', which === 'frames');
  }

  function showHomeStage() {
    $('title-stage')?.classList.add('hidden');
    $('loading-stage')?.classList.add('hidden');
    $('frames-stage')?.classList.add('hidden');
    $('home-stage')?.classList.remove('hidden');
    setActiveNav('home');
    resetHomeTheme();
    document.title = 'CineSpace — Watchlist, Ratings & Frame Analyzer';
    renderHomeWatchlist();
    renderHomeHistory();
  }

  function showFramesStage() {
    $('home-stage')?.classList.add('hidden');
    $('title-stage')?.classList.add('hidden');
    $('loading-stage')?.classList.add('hidden');
    $('frames-stage')?.classList.remove('hidden');
    setActiveNav('frames');
    document.title = 'CineSpace — Frame Analyzer';
    window.ShowFrames?.onOpen();
  }

  // ---- Watchlist API & UI ----

  function getWatchlistArray() {
    const items = state.watchlist?.items || {};
    return Object.values(items).sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''));
  }

  function isInWatchlist(imdbId) {
    return Boolean(imdbId && state.watchlist?.items && state.watchlist.items[imdbId]);
  }

  function updateWatchlistCountBadge() {
    const badge = $('watchlist-count');
    if (badge) badge.textContent = String(getWatchlistArray().length);
  }

  function updateTitleWatchlistBtn() {
    const btn = $('watchlist-toggle-btn');
    const lbl = $('watchlist-toggle-label');
    if (!btn || !lbl) return;
    const active = isInWatchlist(state.currentTitle?.imdbId);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    lbl.textContent = active ? 'In Watchlist' : '+ Watchlist';
  }

  async function loadWatchlist() {
    if (!getApiBase()) {
      updateWatchlistCountBadge();
      renderHomeWatchlist();
      renderWatchlistDrawer();
      return;
    }
    try {
      const res = await fetch(apiUrl('/api/watchlist'));
      if (!res.ok) return;
      const data = await res.json();
      if (data && typeof data === 'object' && data.items && typeof data.items === 'object') {
        state.watchlist = data;
      }
      updateWatchlistCountBadge();
      updateTitleWatchlistBtn();
      renderHomeWatchlist();
      renderWatchlistDrawer();
    } catch {
      // silent
    }
  }

  async function toggleWatchlist(t) {
    if (!t?.imdbId) return;
    if (!getApiBase()) {
      showToast('Set your CineSpace proxy URL in Settings first.', 'error');
      openSettingsModal();
      return;
    }
    const payload = {
      imdbId: t.imdbId,
      type: t.type === 'series' ? 'series' : 'movie',
      title: t.title || t.imdbId,
      year: t.year || '',
      poster: t.artwork?.poster || t.poster || ''
    };
    try {
      const res = await fetch(apiUrl('/api/watchlist/toggle'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.watchlist?.items) {
        state.watchlist = data.watchlist;
      } else if (data.inWatchlist) {
        state.watchlist.items[t.imdbId] = data.item || { ...payload, addedAt: new Date().toISOString() };
      } else {
        delete state.watchlist.items[t.imdbId];
      }
      updateWatchlistCountBadge();
      updateTitleWatchlistBtn();
      renderHomeWatchlist();
      renderWatchlistDrawer();
      showToast(data.inWatchlist ? `Added ${payload.title} to Watchlist` : `Removed ${payload.title} from Watchlist`, 'success');
    } catch (err) {
      showToast(`Watchlist error: ${err.message}`, 'error');
    }
  }

  async function removeFromWatchlist(imdbId, label = '') {
    if (!imdbId || !getApiBase()) return;
    try {
      const res = await fetch(apiUrl(`/api/watchlist/${encodeURIComponent(imdbId)}`), { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.watchlist?.items) {
        state.watchlist = data.watchlist;
      } else {
        delete state.watchlist.items[imdbId];
      }
      updateWatchlistCountBadge();
      updateTitleWatchlistBtn();
      renderHomeWatchlist();
      renderWatchlistDrawer();
      showToast(label ? `Removed ${label} from Watchlist` : 'Removed from Watchlist');
    } catch (err) {
      showToast(`Could not remove: ${err.message}`, 'error');
    }
  }

  function createPosterTile(item, onClick, onRemove = null) {
    const wrap = document.createElement('div');
    wrap.className = 'poster-tile-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'poster-tile';
    const posterSrc = posterFallback(item);
    btn.innerHTML = `
      <div class="poster-tile-img-wrap">
        <img src="${escapeHtml(posterSrc)}" alt="" loading="lazy" />
      </div>
      <div class="poster-tile-info">
        <div class="poster-tile-title"></div>
        <div class="poster-tile-sub">
          <span>${escapeHtml(item.year || '')}</span>
          <span>${item.type === 'series' ? 'Series' : 'Film'}</span>
        </div>
      </div>
    `;
    btn.querySelector('.poster-tile-title').textContent = item.title || item.imdbId || item.id;
    btn.addEventListener('click', onClick);
    wrap.appendChild(btn);

    if (typeof onRemove === 'function') {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'poster-tile-remove';
      rm.title = `Remove ${item.title || ''}`.trim();
      rm.setAttribute('aria-label', `Remove ${item.title || 'item'}`);
      rm.innerHTML = SVG_CLOSE_SM;
      rm.addEventListener('click', (e) => {
        e.stopPropagation();
        onRemove();
      });
      wrap.appendChild(rm);
    }

    return wrap;
  }

  function renderHomeWatchlist() {}

  function renderWatchlistDrawer() {
    const listEl = $('watchlist-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    const all = getWatchlistArray();
    const filtered = state.drawerWatchlistFilter === 'all'
      ? all
      : all.filter((it) => (it.type === 'series' ? 'series' : 'movie') === state.drawerWatchlistFilter);

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'library-empty';
      empty.textContent = all.length
        ? `No ${state.drawerWatchlistFilter === 'series' ? 'series' : 'movies'} saved.`
        : 'Your watchlist is empty.';
      listEl.appendChild(empty);
      return;
    }

    filtered.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'library-item watchlist-drawer-item';

      const img = document.createElement('img');
      img.className = 'lib-poster';
      img.src = posterFallback(item);
      img.alt = '';
      img.loading = 'lazy';

      const meta = document.createElement('div');
      meta.className = 'lib-meta';

      const titleEl = document.createElement('div');
      titleEl.className = 'lib-title';
      titleEl.textContent = item.title || item.imdbId;

      const subEl = document.createElement('div');
      subEl.className = 'lib-sub';
      subEl.textContent = [item.type === 'series' ? 'Series' : 'Film', item.year].filter(Boolean).join(' · ');
      meta.append(titleEl, subEl);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'icon-btn wl-row-remove';
      rmBtn.title = `Remove ${item.title || ''}`.trim();
      rmBtn.setAttribute('aria-label', `Remove ${item.title || 'item'}`);
      rmBtn.innerHTML = SVG_CLOSE_SM;
      rmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeFromWatchlist(item.imdbId, item.title);
      });

      row.append(img, meta, rmBtn);
      row.addEventListener('click', () => {
        closeWatchlistDrawer();
        selectTitle(item.type || 'movie', item.imdbId);
      });
      listEl.appendChild(row);
    });
  }

  function openWatchlistDrawer() {
    const drawer = $('watchlist-drawer');
    if (!drawer) return;
    drawer.classList.remove('hidden');
    drawer.setAttribute('aria-hidden', 'false');
    renderWatchlistDrawer();
  }

  function closeWatchlistDrawer() {
    const drawer = $('watchlist-drawer');
    if (!drawer) return;
    drawer.classList.add('hidden');
    drawer.setAttribute('aria-hidden', 'true');
  }

  // ---- History API & UI ----

  async function loadHistory() {
    if (!getApiBase()) {
      renderHomeHistory();
      return;
    }
    try {
      const res = await fetch(apiUrl('/api/history'));
      if (!res.ok) return;
      const data = await res.json();
      state.history = Array.isArray(data.items) ? data.items : [];
      renderHomeHistory();
    } catch {
      // silent
    }
  }

  async function recordHistory(t) {
    if (!t?.imdbId || !getApiBase()) return;
    const payload = {
      imdbId: t.imdbId,
      type: t.type === 'series' ? 'series' : 'movie',
      title: t.title || t.imdbId,
      year: t.year || '',
      poster: t.artwork?.poster || ''
    };
    try {
      const res = await fetch(apiUrl('/api/history'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.items)) {
        state.history = data.items;
        renderHomeHistory();
      }
    } catch {
      // silent
    }
  }

  async function removeHistoryItem(imdbId) {
    if (!imdbId || !getApiBase()) return;
    try {
      const res = await fetch(apiUrl(`/api/history/${encodeURIComponent(imdbId)}`), { method: 'DELETE' });
      if (!res.ok) return;
      const data = await res.json();
      state.history = Array.isArray(data.items) ? data.items : state.history.filter((it) => it.imdbId !== imdbId);
      renderHomeHistory();
    } catch {
      showToast('Could not remove item from history', 'error');
    }
  }

  async function clearHistory() {
    if (!getApiBase()) return;
    try {
      const res = await fetch(apiUrl('/api/history'), { method: 'DELETE' });
      if (!res.ok) return;
      state.history = [];
      renderHomeHistory();
      showToast('Recently Viewed cleared');
    } catch {
      showToast('Could not clear history', 'error');
    }
  }

  function renderHomeHistory() {
    const wrap = $('home-history-wrap');
    const grid = $('home-history');
    if (!wrap || !grid) return;
    if (!state.history.length) {
      wrap.classList.add('hidden');
      grid.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    grid.innerHTML = '';
    state.history.slice(0, 12).forEach((item) => {
      grid.appendChild(
        createPosterTile(
          item,
          () => selectTitle(item.type || 'movie', item.imdbId),
          () => removeHistoryItem(item.imdbId)
        )
      );
    });
  }

  function initCuratedGrid() {
    const container = $('quick-picks');
    if (!container) return;
    container.innerHTML = '';
    CURATED_TITLES.forEach((pick) => {
      container.appendChild(createPosterTile(pick, () => selectTitle(pick.type, pick.id)));
    });
  }

  // ---- Title Detail Stage ----

  async function selectTitle(type, imdbId, pushHash = true) {
    if (!getApiBase()) {
      showToast('Set your CineSpace proxy URL in Settings first.', 'error');
      openSettingsModal();
      return;
    }
    if (state.enrichAbort) state.enrichAbort.abort();
    if (state.seasonReviewAbort) state.seasonReviewAbort.abort();
    if (state.vibeCheckAbort) state.vibeCheckAbort.abort();
    state.activePulseKey = null;

    $('home-stage')?.classList.add('hidden');
    $('frames-stage')?.classList.add('hidden');
    $('title-stage')?.classList.add('hidden');
    $('loading-stage')?.classList.remove('hidden');
    setActiveNav('title');

    if (pushHash) {
      const next = `#${type}/${imdbId}`;
      if (location.hash !== next) history.pushState(null, '', next);
    }

    try {
      const res = await fetch(apiUrl(`/api/title/${encodeURIComponent(type)}/${encodeURIComponent(imdbId)}`));
      if (!res.ok) throw new Error('Title lookup failed');
      const data = await res.json();
      data.seasonReviews = {};
      state.currentTitle = data;

      const mood = classifyMood(data.genres || []);
      document.body.dataset.mood = mood;
      document.body.dataset.mediaType = data.type || 'movie';
      applyThemeVars(GENRE_FALLBACK_THEMES[mood] || GENRE_FALLBACK_THEMES.default);

      const bgUrl = data.artwork?.background || data.artwork?.poster;
      const bg = $('ambient-backdrop');
      if (bg) bg.style.backgroundImage = bgUrl ? `url("${bgUrl}")` : 'none';

      renderTitleStage(data, true);
      $('loading-stage')?.classList.add('hidden');
      $('title-stage')?.classList.remove('hidden');
      document.title = `${data.title}${data.year ? ` (${data.year})` : ''} — CineSpace`;
      recordHistory(data);

      // Phase 2: Enriched ratings & critic reviews
      state.enrichAbort = new AbortController();
      const qs = new URLSearchParams();
      if (data.title) qs.set('title', data.title);
      if (data.year) qs.set('year', String(data.year));
      const enrichUrl = apiUrl(`/api/title/${encodeURIComponent(type)}/${encodeURIComponent(imdbId)}/enrich${qs.toString() ? `?${qs.toString()}` : ''}`);
      fetch(enrichUrl, { signal: state.enrichAbort.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((enriched) => {
          if (!enriched || state.currentTitle?.imdbId !== imdbId) return;
          const prevSeasonReviews = state.currentTitle.seasonReviews || {};
          state.currentTitle = {
            ...state.currentTitle,
            ...enriched,
            ratings: enriched.ratings || state.currentTitle.ratings,
            reviews: enriched.reviews || state.currentTitle.reviews,
            seasonReviews: prevSeasonReviews
          };
          if (enriched.description && $('title-description')) {
            $('title-description').textContent = enriched.description;
          }
          renderRatingsCards(state.currentTitle, false);
          if (($('review-season-select')?.value || 'all') === 'all') {
            renderCriticReviews(state.currentTitle.reviews, state.currentTitle.title);
          }
          renderPulseMap(state.currentTitle);
          fetchVibeCheck(state.currentTitle);
        })
        .catch(() => {
          if (state.currentTitle?.imdbId === imdbId) {
            renderRatingsCards(state.currentTitle, false);
            if (($('review-season-select')?.value || 'all') === 'all') {
              renderCriticReviews(state.currentTitle.reviews, state.currentTitle.title);
            }
            fetchVibeCheck(state.currentTitle);
          }
        });

      const themeTarget = data.artwork?.poster || data.artwork?.background;
      if (themeTarget) {
        extractThemeFromImage(themeTarget).then((extracted) => {
          if (extracted && state.currentTitle?.imdbId === data.imdbId) {
            applyThemeVars(extracted);
          }
        });
      }
    } catch (err) {
      showToast(err.message || 'Could not load title', 'error');
      showHomeStage();
    }
  }

  function renderSocialRatingCard(t) {
    const r = t.ratings || {};
    const social = r.social || {
      platform: t.type === 'series' ? 'Serializd' : 'Letterboxd',
      url: t.type === 'series'
        ? `https://www.serializd.com/search?q=${encodeURIComponent(t.title || '')}`
        : `https://letterboxd.com/imdb/${t.imdbId}/`
    };
    const cardSocial = $('card-social');
    if (cardSocial) cardSocial.href = social.url || '#';
    if ($('social-brand')) $('social-brand').textContent = social.platform || (t.type === 'series' ? 'Serializd' : 'Letterboxd');
    const scoreEl = $('social-score');
    const denomEl = $('social-denom');
    if (social.communityScore != null) {
      if (scoreEl) {
        scoreEl.textContent = Number(social.communityScore).toFixed(2);
        scoreEl.classList.remove('rc-score-action');
      }
      denomEl?.classList.remove('hidden');
      const countStr = formatCompactCount(social.communityCount);
      if ($('social-sub')) $('social-sub').textContent = countStr ? `${countStr} ratings` : 'Community avg';
    } else {
      if (scoreEl) {
        scoreEl.textContent = 'Open ↗';
        scoreEl.classList.add('rc-score-action');
      }
      denomEl?.classList.add('hidden');
      if ($('social-sub')) $('social-sub').textContent = `View on ${social.platform}`;
    }
  }

  function renderRatingsCards(t, enrichPending = false) {
    renderSocialRatingCard(t);
    const r = t.ratings || {};

    if ($('card-imdb')) $('card-imdb').href = r.imdb?.url || `https://www.imdb.com/title/${encodeURIComponent(t.imdbId)}/`;
    if ($('imdb-score')) $('imdb-score').textContent = r.imdb?.score || t.imdbRating || '—';

    const rt = r.rottenTomatoes || {};
    if ($('card-rt')) $('card-rt').href = rt.url || `https://www.rottentomatoes.com/search?search=${encodeURIComponent(t.title || '')}`;
    const tomRaw = rt.tomatometer;
    const tomStr = tomRaw != null ? (String(tomRaw).endsWith('%') ? String(tomRaw) : `${tomRaw}%`) : '—';
    const tomNum = tomRaw != null ? parseInt(String(tomRaw), 10) : NaN;
    if ($('rt-score')) $('rt-score').textContent = tomStr;
    if ($('rt-icon')) $('rt-icon').innerHTML = Number.isFinite(tomNum) && tomNum < 60 ? SVG_TOMATO_ROTTEN : SVG_TOMATO_FRESH;
    const audBadge = $('rt-audience-badge');
    if (audBadge) {
      if (rt.audienceScore) {
        const audStr = String(rt.audienceScore).endsWith('%') ? String(rt.audienceScore) : `${rt.audienceScore}%`;
        audBadge.innerHTML = `${SVG_POPCORN}<span>${escapeHtml(audStr)}</span>`;
        audBadge.classList.remove('hidden');
      } else {
        audBadge.classList.add('hidden');
      }
    }
    if ($('rt-sub')) {
      $('rt-sub').textContent = tomRaw != null
        ? (rt.reviewCount ? `${rt.certified ? 'Certified Fresh' : 'Tomatometer'} · ${rt.reviewCount} reviews` : 'Tomatometer')
        : (enrichPending ? 'Fetching RT…' : 'No RT score yet');
    }

    const mc = r.metacritic?.score ?? null;
    const tvm = r.tvmaze;
    const cardMeta = $('card-meta');
    const mcBox = $('meta-badge');
    if (mc != null) {
      if (cardMeta) {
        if (r.metacritic?.url) cardMeta.href = r.metacritic.url;
        else cardMeta.removeAttribute('href');
      }
      if ($('meta-brand')) $('meta-brand').textContent = 'Metacritic';
      if ($('mc-score')) $('mc-score').textContent = String(mc);
      if ($('meta-denom')) {
        $('meta-denom').textContent = '/ 100';
        $('meta-denom').classList.remove('hidden');
      }
      if ($('meta-sub')) $('meta-sub').textContent = 'Metascore';
      if (mcBox) {
        mcBox.textContent = String(mc);
        mcBox.className = `mc-box ${mc >= 61 ? 'high' : mc >= 40 ? 'mid' : 'low'}`;
      }
    } else if (t.type === 'series' && tvm?.score) {
      if (cardMeta) {
        if (tvm.url) cardMeta.href = tvm.url;
        else cardMeta.removeAttribute('href');
      }
      if ($('meta-brand')) $('meta-brand').textContent = 'TVMaze';
      if ($('mc-score')) $('mc-score').textContent = String(tvm.score);
      if ($('meta-denom')) {
        $('meta-denom').textContent = '/ 10';
        $('meta-denom').classList.remove('hidden');
      }
      if ($('meta-sub')) $('meta-sub').textContent = 'TVMaze rating';
      if (mcBox) mcBox.className = 'mc-box hidden';
    } else {
      if (cardMeta) cardMeta.removeAttribute('href');
      if ($('meta-brand')) $('meta-brand').textContent = 'Metacritic';
      if ($('mc-score')) $('mc-score').textContent = '—';
      $('meta-denom')?.classList.add('hidden');
      if ($('meta-sub')) $('meta-sub').textContent = enrichPending ? 'Checking…' : 'No Metascore yet';
      if (mcBox) mcBox.className = 'mc-box hidden';
    }
  }

  function renderTitleStage(t, enrichPending = false) {
    const meta = $('meta-line');
    if (meta) {
      meta.textContent = [t.type === 'series' ? 'Series' : 'Film', t.releaseInfo || t.year, t.runtime, t.network, t.status]
        .filter(Boolean).join('  ·  ');
    }

    const poster = $('title-poster');
    if (poster) {
      poster.src = t.artwork?.poster || '';
      poster.alt = `${t.title || ''} poster`;
    }

    const logo = $('title-logo');
    const heading = $('title-heading');
    if (heading) heading.textContent = t.title || '';
    if (logo && t.artwork?.logo) {
      logo.onload = () => {
        logo.classList.remove('hidden');
        if (heading) { heading.style.fontSize = '1.15rem'; heading.style.opacity = '0.82'; }
      };
      logo.onerror = () => {
        logo.classList.add('hidden');
        if (heading) { heading.style.fontSize = ''; heading.style.opacity = '1'; }
      };
      logo.src = t.artwork.logo;
      logo.alt = t.title || '';
    } else {
      logo?.classList.add('hidden');
      if (heading) { heading.style.fontSize = ''; heading.style.opacity = '1'; }
    }

    const genres = $('genre-pills');
    if (genres) {
      genres.innerHTML = '';
      (t.genres || []).slice(0, 6).forEach((g) => {
        const span = document.createElement('span');
        span.className = 'genre-pill';
        span.textContent = g;
        genres.appendChild(span);
      });
    }

    updateTitleWatchlistBtn();
    renderRatingsCards(t, enrichPending);

    const awardsPill = $('awards-pill');
    if (awardsPill) {
      awardsPill.textContent = t.awards || '';
      awardsPill.classList.toggle('hidden', !t.awards);
    }
    if ($('title-description')) $('title-description').textContent = t.description || 'No synopsis available.';

    const credits = $('credits-list');
    if (credits) {
      credits.innerHTML = '';
      const rows = [
        [t.type === 'series' ? 'Creators' : 'Director', (t.director || []).join(', ')],
        ['Writers', (t.writer || []).slice(0, 4).join(', ')],
        ['Cast', (t.cast || []).slice(0, 6).join(', ')],
        ['Country', t.country]
      ];
      rows.forEach(([label, val]) => {
        if (!val) return;
        const dt = document.createElement('dt'); dt.textContent = label;
        const dd = document.createElement('dd'); dd.textContent = val;
        credits.append(dt, dd);
      });
    }

    renderReviewSeasonDropdown(t);
    if (enrichPending) {
      renderCriticReviewsLoading();
    } else {
      renderCriticReviews(t.reviews, t.title);
    }

    const sp = $('seasons-panel');
    if (sp) {
      if (t.type === 'series' && Array.isArray(t.seasons) && t.seasons.length) {
        sp.classList.remove('hidden');
        state.selectedSeason = t.seasons[0].season;
        renderSeasons();
      } else {
        sp.classList.add('hidden');
      }
    }

    // Immediate deterministic VibeCheck signals + skeleton dials until enrich triggers Decisions API
    renderVibeCheck(t, { signals: computeLocalVibeSignals(t), dials: null, loading: true });
    renderPulseMap(t);
  }

  // ---- VibeCheck (Deterministic Signals + Decisions API Dials) ----

  function parseNumeric(v) {
    if (v == null || v === '') return null;
    const n = Number(String(v).replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) ? n : null;
  }

  function computeLocalVibeSignals(t = {}) {
    const r = t.ratings || {};
    const rtCrit = parseNumeric(r?.rottenTomatoes?.tomatometer);
    const rtAud = parseNumeric(r?.rottenTomatoes?.audienceScore);
    const mc = parseNumeric(r?.metacritic?.score);
    const imdb = parseNumeric(r?.imdb?.score);
    const lb = t.type === 'movie' ? parseNumeric(r?.social?.communityScore) : null;
    const lbCount = t.type === 'movie' ? parseNumeric(r?.social?.communityCount) : null;
    const lbPct = lb != null ? Math.round(lb * 20) : null;

    let criticVsCrowd = null;
    const critScore = rtCrit != null ? rtCrit : (mc != null ? mc : null);
    const crowdScore = rtAud != null ? rtAud : (imdb != null ? Math.round(imdb * 10) : null);

    if (critScore != null && crowdScore != null) {
      const delta = Math.round(critScore - crowdScore);
      const leftLabel = rtCrit != null ? 'Critics (RT)' : 'Critics (MC)';
      const rightLabel = rtAud != null ? 'Audience (RT)' : 'Crowd (IMDb)';
      const basis = rtCrit != null && rtAud != null
        ? `RT ${rtCrit}% critics vs ${rtAud}% audience`
        : (rtCrit != null ? `RT ${rtCrit}% vs IMDb ${imdb}/10` : `MC ${mc} vs IMDb ${imdb}/10`);
      const compare = { leftLabel, leftScore: critScore, leftUnit: '%', rightLabel, rightScore: crowdScore, rightUnit: '%' };
      if (lb != null && lb >= 3.85 && (imdb == null || lbPct - Math.round(imdb * 10) >= 6 || (lbCount != null && lbCount < 350000))) {
        criticVsCrowd = { label: 'Cult Classic', tone: 'peak', delta, basis, summary: 'Cinephiles rate this notably higher than the mainstream.', compare };
      } else if (delta >= 15) {
        criticVsCrowd = { label: 'Critic Darling', tone: 'info', delta, basis, summary: 'Critics adore it more than casual audiences.', compare };
      } else if (delta <= -15) {
        criticVsCrowd = { label: 'Crowd Pleaser', tone: 'good', delta, basis, summary: 'Audiences love it far more than critics did.', compare };
      } else if (critScore >= 80 && crowdScore >= 80) {
        criticVsCrowd = { label: 'Universal Hit', tone: 'peak', delta, basis, summary: 'Critics and audiences strongly agree on this one.', compare };
      } else if (Math.abs(delta) >= 10 && critScore >= 50 && crowdScore >= 50) {
        criticVsCrowd = { label: 'Divisive', tone: 'warn', delta, basis, summary: 'Splits opinions between critics and the crowd.', compare };
      } else if (critScore >= 68 && crowdScore >= 68) {
        criticVsCrowd = { label: 'Well Liked', tone: 'good', delta, basis, summary: 'Solid consensus on both sides.', compare };
      } else if (critScore < 55 && crowdScore < 55) {
        criticVsCrowd = { label: 'Tough Sell', tone: 'warn', delta, basis, summary: 'Low consensus across critics and viewers.', compare };
      } else {
        criticVsCrowd = { label: 'Mixed Bag', tone: 'neutral', delta, basis, summary: 'Depends heavily on your mood and taste.', compare };
      }
    } else if (lb != null && imdb != null) {
      const delta = Math.round(lbPct - imdb * 10);
      const compare = { leftLabel: 'Letterboxd', leftScore: lbPct, leftUnit: '%', rightLabel: 'IMDb', rightScore: Math.round(imdb * 10), rightUnit: '%' };
      criticVsCrowd = {
        label: lb >= 3.9 && delta >= 6 ? 'Cult Classic' : (lb >= 3.8 && imdb >= 7.8 ? 'Universal Hit' : 'Well Aligned'),
        tone: lb >= 3.8 ? 'peak' : 'good',
        delta,
        basis: `Letterboxd ${lb}/5 vs IMDb ${imdb}/10`,
        summary: 'Compared across film fans and general audiences.',
        compare
      };
    } else if (imdb != null) {
      criticVsCrowd = {
        label: imdb >= 8.0 ? 'Acclaimed' : (imdb >= 7.0 ? 'Well Liked' : 'Polarizing'),
        tone: imdb >= 8.0 ? 'peak' : (imdb >= 7.0 ? 'good' : 'neutral'),
        delta: null,
        basis: `IMDb ${imdb}/10`,
        summary: 'Based on IMDb audience consensus.',
        compare: { leftLabel: 'IMDb', leftScore: Math.round(imdb * 10), leftUnit: '%', rightLabel: '', rightScore: null, rightUnit: '' }
      };
    }

    const badges = [];
    const awardsText = String(t.awards || '').toLowerCase();
    const countryText = String(t.country || '').trim();
    const firstCountry = countryText.split(',')[0].trim().toLowerCase();
    const isEnglishMajor = ['united states', 'usa', 'us', 'united kingdom', 'uk', 'canada', 'australia', 'new zealand', 'ireland'].includes(firstCountry);

    if (/\b(oscar|academy award)\b/.test(awardsText) && /\b(won|winner)\b/.test(awardsText)) {
      badges.push({ label: 'Awards Magnet', tone: 'peak', reason: 'Academy Award winner' });
    } else if (/\b(\d+)\s+wins?\b/.test(awardsText) && parseInt((awardsText.match(/(\d+)\s+wins?/) || [])[1] || '0', 10) >= 12) {
      badges.push({ label: 'Awards Magnet', tone: 'peak', reason: t.awards });
    }
    if (/\b(cannes|palme|venice|golden lion|berlin|golden bear|sundance|bafta|tiff|toronto)\b/.test(awardsText)) {
      badges.push({ label: 'Festival Favorite', tone: 'info', reason: 'Major festival recognition' });
    }
    if (mc != null && mc >= 82) {
      badges.push({ label: 'Critical Landmark', tone: 'good', reason: `Metascore ${mc}/100` });
    } else if (rtCrit != null && rtCrit >= 92 && badges.length < 2) {
      badges.push({ label: 'Critics Certified', tone: 'good', reason: `${rtCrit}% Tomatometer` });
    }
    if (firstCountry && !isEnglishMajor) {
      badges.push({ label: 'Global Cinema', tone: 'neutral', reason: countryText.split(',')[0].trim() });
    }

    return { criticVsCrowd, pedigree: badges.slice(0, 3) };
  }

  const VC_ICON = {
    award: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="9" r="5"/><path d="M8.5 13.5 7 21l5-2.8L17 21l-1.5-7.5"/></svg>',
    globe: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
    star: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
    spark: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18"/></svg>',
    moon: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    headphones: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="3" y="13" width="4" height="7" rx="1.5"/><rect x="17" y="13" width="4" height="7" rx="1.5"/></svg>',
    sofa: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11V8a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v3"/><path d="M2 13a2 2 0 0 1 4 0v2h12v-2a2 2 0 1 1 4 0v5H2z"/><path d="M5 18v2M19 18v2"/></svg>',
    users: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    eye: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    cloud: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19H7a4 4 0 0 1-.4-7.98A5.5 5.5 0 0 1 17 9.5a3.5 3.5 0 0 1 .5 6.96"/><path d="M8 21l1-2M12 21l1-2M16 21l1-2"/></svg>',
    screen: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>'
  };

  function badgeIconFor(label = '') {
    const l = label.toLowerCase();
    if (l.includes('award') || l.includes('festival')) return VC_ICON.award;
    if (l.includes('global')) return VC_ICON.globe;
    if (l.includes('hit') || l.includes('cult') || l.includes('landmark') || l.includes('certified')) return VC_ICON.star;
    return VC_ICON.spark;
  }

  function renderTugOfWarHtml(c) {
    if (!c?.compare || c.compare.leftScore == null) return '';
    const cmp = c.compare;
    if (cmp.rightScore == null) {
      return `
        <div class="vc-tow-card">
          <div class="vc-tow-ends">
            <span class="vc-tow-side"><strong>${escapeHtml(cmp.leftLabel)}</strong> <span class="vc-tow-num">${cmp.leftScore}%</span></span>
          </div>
          <div class="vc-tow-track"><div class="vc-tow-single" style="width:${Math.max(4, Math.min(100, cmp.leftScore))}%;"></div></div>
          <div class="vc-tow-summary">${escapeHtml(c.summary || '')}</div>
        </div>
      `;
    }
    const total = Math.max(1, cmp.leftScore + cmp.rightScore);
    const leftShare = Math.round((cmp.leftScore / total) * 100);
    const rightShare = 100 - leftShare;
    const deltaText = c.delta != null
      ? (c.delta === 0 ? 'Dead even' : (c.delta > 0 ? `Critics +${c.delta}` : `Crowd +${Math.abs(c.delta)}`))
      : '';
    return `
      <div class="vc-tow-card">
        <div class="vc-tow-ends">
          <span class="vc-tow-side is-left"><strong>${escapeHtml(cmp.leftLabel)}</strong> <span class="vc-tow-num">${cmp.leftScore}${cmp.leftUnit || ''}</span></span>
          ${deltaText ? `<span class="vc-tow-delta">${escapeHtml(deltaText)}</span>` : ''}
          <span class="vc-tow-side is-right"><span class="vc-tow-num">${cmp.rightScore}${cmp.rightUnit || ''}</span> <strong>${escapeHtml(cmp.rightLabel)}</strong></span>
        </div>
        <div class="vc-tow-track" aria-label="Critics versus audience consensus bar">
          <div class="vc-tow-fill-left" style="width:${leftShare}%;"></div>
          <div class="vc-tow-fill-right" style="width:${rightShare}%;"></div>
          <div class="vc-tow-mid" style="left:50%;" title="50 / 50 balance"></div>
          <div class="vc-tow-pin" style="left:${leftShare}%;"></div>
        </div>
        <div class="vc-tow-summary">${escapeHtml(c.summary || '')}</div>
      </div>
    `;
  }

  function renderCockpitDialsHtml(title, items = []) {
    if (!items.length) return '';
    const cx = 110, cy = 90, r = 68;
    const polar = (degFromTop, radius) => {
      const rad = ((degFromTop - 90) * Math.PI) / 180;
      return [cx + Math.cos(rad) * radius, cy + Math.sin(rad) * radius];
    };
    const arcPath = (startDeg, endDeg, radius) => {
      const [x1, y1] = polar(startDeg, radius);
      const [x2, y2] = polar(endDeg, radius);
      const sweepFlag = endDeg >= startDeg ? 1 : 0;
      const largeArc = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
      return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${largeArc} ${sweepFlag} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
    };
    const tickAngles = [-75, -37.5, 0, 37.5, 75];
    const trackD = arcPath(-75, 75, r);

    return `
      <div class="vc-group vc-dials-col">
        <div class="vc-group-title">${escapeHtml(title)}</div>
        <div class="vc-dials-stack">
          ${items.map((d) => {
            const score = Math.max(1, Math.min(5, Number(d.score) || 3));
            const tilt = Math.max(-1, Math.min(1, Number.isFinite(Number(d.tilt)) ? Number(d.tilt) : (score - 3) / 2));
            const deg = tilt * 72;
            const domLeft = score < 2.6;
            const domRight = score > 3.4;
            const activeLabel = domLeft ? d.left : (domRight ? d.right : 'Balanced');
            const sweepD = Math.abs(deg) >= 2 ? arcPath(0, deg, r) : '';
            const ticksHtml = tickAngles.map((a) => {
              const isMid = a === 0;
              const inner = isMid ? r - 11 : r - 7;
              const outer = isMid ? r + 5 : r + 2;
              const [x1, y1] = polar(a, inner);
              const [x2, y2] = polar(a, outer);
              return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" class="${isMid ? 'vc-gauge-tick-mid' : 'vc-gauge-tick'}" />`;
            }).join('');

            return `
              <div class="vc-dial-card" title="${escapeHtml(d.label)}: ${score.toFixed(1)} / 5 (${escapeHtml(activeLabel)})">
                <div class="vc-dial-head">
                  <span class="vc-dial-name">${escapeHtml(d.label)}</span>
                  <span class="vc-dial-tendency ${domLeft || domRight ? 'is-active' : ''}">${escapeHtml(activeLabel)}</span>
                </div>
                <div class="vc-gauge-wrap">
                  <svg viewBox="0 0 220 104" class="vc-gauge-svg" role="img" aria-label="${escapeHtml(d.label)} dial leaning toward ${escapeHtml(activeLabel)}">
                    <path d="${trackD}" class="vc-gauge-track" />
                    ${ticksHtml}
                    ${sweepD ? `<path d="${sweepD}" class="vc-gauge-sweep" />` : ''}
                    <g transform="rotate(${deg.toFixed(1)} ${cx} ${cy})" class="vc-gauge-needle-group">
                      <polygon points="${cx - 3.2},${cy + 2} ${cx + 3.2},${cy + 2} ${cx},${cy - (r - 10)}" class="vc-gauge-needle" />
                    </g>
                    <circle cx="${cx}" cy="${cy}" r="5.5" class="vc-gauge-pivot" />
                  </svg>
                </div>
                <div class="vc-dial-poles">
                  <span class="${domLeft ? 'is-dom' : ''}">${escapeHtml(d.left)}</span>
                  <span class="vc-dial-score">${score.toFixed(1)}</span>
                  <span class="${domRight ? 'is-dom' : ''}">${escapeHtml(d.right)}</span>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  function renderTastingNotesHtml(title, tasting) {
    if (!tasting || (!tasting.palette?.length && !tasting.finish && !tasting.bestServed)) return '';
    const palette = Array.isArray(tasting.palette) ? tasting.palette.slice(0, 3) : [];
    const tierClass = ['is-primary', 'is-mid', 'is-under'];
    const servedIcon = tasting.bestServed?.icon && VC_ICON[tasting.bestServed.icon]
      ? VC_ICON[tasting.bestServed.icon]
      : VC_ICON.spark;

    return `
      <div class="vc-group vc-tasting-col">
        <div class="vc-group-title">${escapeHtml(title)}</div>
        <div class="vc-tasting-card">
          ${palette.length ? `
            <div class="vc-tasting-block">
              <div class="vc-tasting-kicker">Palette</div>
              <div class="vc-palette-list">
                ${palette.map((note, idx) => `
                  <div class="vc-note-pill ${tierClass[idx] || 'is-under'}" title="${escapeHtml(note.tier || '')}: ${escapeHtml(note.label || '')}">
                    <span class="vc-note-label">${escapeHtml(note.label || '')}</span>
                    <span class="vc-note-tier">${escapeHtml(note.tier || '')}</span>
                  </div>
                `).join('')}
              </div>
            </div>
          ` : ''}
          ${tasting.finish ? `
            <div class="vc-tasting-block">
              <div class="vc-tasting-kicker">Finish</div>
              <div class="vc-finish-box">
                <div class="vc-finish-label">${escapeHtml(tasting.finish.label || '')}</div>
                ${tasting.finish.note ? `<div class="vc-finish-note">${escapeHtml(tasting.finish.note)}</div>` : ''}
              </div>
            </div>
          ` : ''}
          ${tasting.bestServed ? `
            <div class="vc-tasting-block vc-served-block">
              <div class="vc-tasting-kicker">Best Served</div>
              <div class="vc-served-row">
                <span class="vc-served-icon">${servedIcon}</span>
                <span class="vc-served-text">${escapeHtml(tasting.bestServed.label || '')}</span>
              </div>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  function renderVibeCheck(t, { signals = null, dials = null, tasting = null, loading = false, warning = '' } = {}) {
    const panel = $('vibecheck-panel');
    if (!panel) return;
    const sig = signals || computeLocalVibeSignals(t);
    const watchDials = Array.isArray(dials?.watch) ? dials.watch : [];
    const tastingNotes = tasting || dials?.tasting || null;
    const hasBadges = Boolean(sig?.criticVsCrowd || (sig?.pedigree && sig.pedigree.length));
    const hasTasting = Boolean(tastingNotes && (tastingNotes.palette?.length || tastingNotes.finish || tastingNotes.bestServed));
    const hasContent = Boolean(watchDials.length || hasTasting);

    if (!hasBadges && !hasContent && !loading) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');

    const badgesEl = $('vibecheck-badges');
    if (badgesEl) {
      const parts = [];
      if (sig?.criticVsCrowd) {
        const c = sig.criticVsCrowd;
        parts.push(`<span class="vc-badge tone-${escapeHtml(c.tone || 'neutral')}" title="${escapeHtml(c.basis || '')}">${badgeIconFor(c.label)}<span>${escapeHtml(c.label)}</span></span>`);
      }
      (sig?.pedigree || []).forEach((b) => {
        parts.push(`<span class="vc-badge tone-${escapeHtml(b.tone || 'neutral')}" title="${escapeHtml(b.reason || '')}">${badgeIconFor(b.label)}<span>${escapeHtml(b.label)}</span></span>`);
      });
      badgesEl.innerHTML = parts.join('');
    }

    const gapEl = $('vibecheck-gap-line');
    if (gapEl) {
      const towHtml = renderTugOfWarHtml(sig?.criticVsCrowd);
      if (towHtml) {
        gapEl.innerHTML = towHtml;
        gapEl.classList.remove('hidden');
      } else {
        gapEl.classList.add('hidden');
      }
    }

    const subEl = $('vibecheck-sub');
    if (subEl) {
      subEl.textContent = loading
        ? 'Scoring watch dials & tasting notes…'
        : (hasContent ? 'Spoiler-free watch dials & cinema tasting notes' : 'Spoiler-free consensus signals');
    }

    const dialsEl = $('vibecheck-dials');
    if (!dialsEl) return;
    if (loading) {
      const skel = (n) => Array.from({ length: n }, () => '<div class="vc-skeleton-dial"></div>').join('');
      dialsEl.innerHTML = `
        <div class="vc-group vc-dials-col"><div class="vc-group-title">Watch Dials</div><div class="vc-dials-stack">${skel(3)}</div></div>
        <div class="vc-group vc-tasting-col"><div class="vc-group-title">Tasting Notes</div><div class="vc-skeleton-tasting"></div></div>
      `;
      return;
    }
    if (hasContent) {
      dialsEl.innerHTML =
        renderCockpitDialsHtml('Watch Dials', watchDials) +
        renderTastingNotesHtml('Tasting Notes', tastingNotes);
      return;
    }
    dialsEl.innerHTML = warning
      ? `<p class="vc-note">${escapeHtml(warning)}</p>`
      : `<p class="vc-note">Watch dials &amp; Tasting Notes are temporarily unavailable for this title.</p>`;
  }

  async function fetchVibeCheck(t) {
    if (!t || !t.imdbId || !getApiBase()) return;
    if (state.vibeCheckAbort) state.vibeCheckAbort.abort();
    const controller = new AbortController();
    state.vibeCheckAbort = controller;

    const payloadBody = {
      titleData: {
        title: t.title,
        year: t.year,
        type: t.type,
        runtime: t.runtime,
        genres: t.genres,
        country: t.country,
        director: t.director,
        awards: t.awards,
        description: t.description,
        ratings: t.ratings,
        reviews: {
          items: (t.reviews?.items || []).slice(0, 4).map((r) => ({
            outlet: r.outlet,
            title: r.title,
            snippet: r.snippet
          }))
        }
      }
    };

    try {
      const res = await fetch(
        apiUrl(`/api/title/${encodeURIComponent(t.type)}/${encodeURIComponent(t.imdbId)}/vibecheck`),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payloadBody),
          signal: controller.signal
        }
      );
      if (!res.ok) throw new Error('VibeCheck unavailable');
      const data = await res.json();
      if (state.currentTitle?.imdbId !== t.imdbId) return;
      renderVibeCheck(state.currentTitle, {
        signals: data.signals || computeLocalVibeSignals(state.currentTitle),
        dials: data.dials || null,
        tasting: data.tasting || data.dials?.tasting || null,
        loading: false,
        warning: ''
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (state.currentTitle?.imdbId === t.imdbId) {
        renderVibeCheck(state.currentTitle, {
          signals: computeLocalVibeSignals(state.currentTitle),
          dials: null,
          tasting: null,
          loading: false
        });
      }
    }
  }

  // ---- PulseMap (Series Episode Trajectory) ----

  function renderPulseMap(t) {
    const panel = $('pulsemap-panel');
    if (!panel) return;
    const pulse = t?.type === 'series' ? t.pulse : null;
    if (!pulse || !Array.isArray(pulse.episodes) || !pulse.episodes.length) {
      panel.classList.add('hidden');
      return;
    }
    panel.classList.remove('hidden');

    const subEl = $('pulsemap-sub');
    if (subEl) {
      subEl.textContent = pulse.hasRatings
        ? `${pulse.bingeLabel} · ${pulse.averageRating.toFixed(1)} avg across ${pulse.ratedCount} rated episodes`
        : `${pulse.bingeLabel} · Episode ratings unavailable from TVMaze`;
    }

    const chipsEl = $('pulsemap-chips');
    if (chipsEl) {
      const chips = [];
      if (pulse.trend) {
        chips.push(`<span class="pm-chip tone-${escapeHtml(pulse.trend.tone || 'neutral')}" title="${escapeHtml(pulse.trend.detail || '')}">${escapeHtml(pulse.trend.label)}</span>`);
      }
      if (pulse.peak) {
        chips.push(`<span class="pm-chip tone-peak">Peak S${pulse.peak.season}E${pulse.peak.episode} · ${pulse.peak.rating}</span>`);
      }
      if (pulse.hook) {
        chips.push(`<span class="pm-chip tone-good" title="First big jump (+${pulse.hook.jumpFromStart}) from opening">Hook S${pulse.hook.season}E${pulse.hook.episode}</span>`);
      }
      if (pulse.lowest && pulse.peak && pulse.lowest.rating < pulse.peak.rating - 0.6) {
        chips.push(`<span class="pm-chip tone-warn">Low S${pulse.lowest.season}E${pulse.lowest.episode} · ${pulse.lowest.rating}</span>`);
      }
      chipsEl.innerHTML = chips.join('');
    }

    const barsWrap = $('pulsemap-bars-wrap');
    const barsEl = $('pulsemap-bars');
    const detailEl = $('pulsemap-detail');
    if (!pulse.hasRatings) {
      if (barsWrap) barsWrap.classList.add('hidden');
      if (detailEl) detailEl.classList.add('hidden');
      return;
    }
    if (barsWrap) barsWrap.classList.remove('hidden');

    // Default active bar to Peak episode
    const defaultKey = pulse.peak ? `${pulse.peak.season}:${pulse.peak.episode}` : `${pulse.episodes[0].season}:${pulse.episodes[0].episode}`;
    if (!state.activePulseKey || !pulse.episodes.some((e) => `${e.season}:${e.episode}` === state.activePulseKey)) {
      state.activePulseKey = defaultKey;
    }

    const floor = Math.max(4.0, Math.min(6.5, (pulse.minRating || 6.0) - 0.8));
    const ceil = Math.min(10.0, Math.max(9.0, (pulse.maxRating || 9.5) + 0.3));
    const bySeason = new Map();
    pulse.episodes.forEach((ep) => {
      if (!bySeason.has(ep.season)) bySeason.set(ep.season, []);
      bySeason.get(ep.season).push(ep);
    });
    const avgBySeason = new Map((pulse.seasonAverages || []).map((s) => [s.season, s.average]));

    if (barsEl) {
      barsEl.innerHTML = [...bySeason.entries()].sort((a, b) => a[0] - b[0]).map(([sNum, eps]) => {
        const sAvg = avgBySeason.get(sNum);
        const barHtml = eps.map((ep) => {
          const key = `${ep.season}:${ep.episode}`;
          const active = key === state.activePulseKey;
          const pct = ep.rating != null
            ? Math.max(14, Math.min(100, Math.round(((ep.rating - floor) / (ceil - floor)) * 100)))
            : 18;
          const tier = ep.rating == null ? 'tier-none'
            : (ep.rating >= 9.0 ? 'tier-peak' : (ep.rating >= 8.0 ? 'tier-high' : (ep.rating >= 7.0 ? 'tier-mid' : 'tier-low')));
          return `
            <button type="button" class="pm-bar-btn ${active ? 'is-active' : ''}" data-pulse-key="${key}" title="S${ep.season}E${ep.episode} · ${escapeHtml(ep.name)}${ep.rating != null ? ` (${ep.rating})` : ''}">
              <span class="pm-bar-fill ${tier}" style="height:${pct}%;"></span>
            </button>
          `;
        }).join('');
        return `
          <div class="pm-season-group" style="flex: ${eps.length} 1 0%;">
            <div class="pm-season-bars">${barHtml}</div>
            <div class="pm-season-foot">
              <span class="pm-season-tag">S${sNum}</span>
              <span class="pm-season-avg">${sAvg != null ? sAvg.toFixed(1) : '—'}</span>
            </div>
          </div>
        `;
      }).join('');

      barsEl.querySelectorAll('[data-pulse-key]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activePulseKey = btn.dataset.pulseKey;
          renderPulseMap(state.currentTitle);
        });
      });
    }

    const activeEp = pulse.episodes.find((e) => `${e.season}:${e.episode}` === state.activePulseKey);
    if (detailEl && activeEp) {
      const metaBits = [
        activeEp.released ? activeEp.released.slice(0, 10) : '',
        activeEp.runtime ? `${activeEp.runtime} min` : ''
      ].filter(Boolean).join(' · ');
      detailEl.innerHTML = `
        <div class="pm-detail-main">
          <div class="pm-detail-title">
            <span>S${activeEp.season}E${activeEp.episode} · ${escapeHtml(activeEp.name)}</span>
            ${activeEp.rating != null ? `<span class="pm-detail-score">${activeEp.rating} / 10</span>` : ''}
          </div>
          ${metaBits ? `<div class="pm-detail-meta">${escapeHtml(metaBits)}</div>` : ''}
          ${activeEp.overview ? `<p class="pm-detail-overview">${escapeHtml(activeEp.overview)}</p>` : ''}
        </div>
        <div class="pm-detail-actions">
          <button type="button" class="pm-jump-btn" id="pm-jump-season-btn">Open Season ${activeEp.season}</button>
          <button type="button" class="pm-jump-btn" id="pm-jump-reviews-btn">Season ${activeEp.season} reviews</button>
        </div>
      `;
      detailEl.classList.remove('hidden');

      $('pm-jump-season-btn')?.addEventListener('click', () => {
        state.selectedSeason = activeEp.season;
        renderSeasons();
        $('seasons-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      $('pm-jump-reviews-btn')?.addEventListener('click', () => {
        const sel = $('review-season-select');
        if (sel) {
          sel.value = String(activeEp.season);
          sel.dispatchEvent(new Event('change'));
          sel.closest('.reviews-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }
  }

  function renderReviewSeasonDropdown(t) {
    const select = $('review-season-select');
    if (!select) return;
    const regularSeasons =
      t.type === 'series' && Array.isArray(t.seasons)
        ? t.seasons.filter((s) => Number(s.season) > 0)
        : [];
    if (regularSeasons.length > 1) {
      select.innerHTML = '<option value="all">Overall</option>';
      regularSeasons.forEach((s) => {
        const opt = document.createElement('option');
        opt.value = String(s.season);
        opt.textContent = `Season ${s.season}`;
        select.appendChild(opt);
      });
      select.value = 'all';
      select.classList.remove('hidden');
    } else {
      select.innerHTML = '<option value="all">Overall</option>';
      select.value = 'all';
      select.classList.add('hidden');
    }
  }

  function renderCriticReviewsLoading(label = 'Fetching critic reviews…') {
    const container = $('critic-cards');
    if (!container) return;
    container.innerHTML = `
      <div class="critic-card critic-skeleton">
        <div class="critic-skeleton-line short"></div>
        <div class="critic-skeleton-line long"></div>
      </div>
      <div class="critic-card critic-skeleton">
        <div class="critic-skeleton-line short"></div>
        <div class="critic-skeleton-line long"></div>
      </div>
      <span class="critic-missing">${escapeHtml(label)}</span>
    `;
  }

  function renderCriticReviews(reviews, title, season = null) {
    const container = $('critic-cards');
    if (!container) return;
    container.innerHTML = '';
    const items = Array.isArray(reviews?.items)
      ? reviews.items.filter((item) => item && item.primary)
      : [];

    if (!items.length) {
      const card = document.createElement('div');
      card.className = 'critic-card';
      const suffix = season != null ? ` season ${season}` : '';
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(`"${title || ''}"${suffix} review`)}`;
      const label = season != null ? `${title} (Season ${season})` : title;
      card.innerHTML = `
        <div class="critic-masthead"><span class="masthead-name">Critic Reviews</span></div>
        <div class="critic-body">
          <a class="critic-link" target="_blank" rel="noopener noreferrer">Search critic reviews for ${escapeHtml(label)} &#8599;</a>
        </div>
      `;
      card.querySelector('a').href = searchUrl;
      container.appendChild(card);
      return;
    }

    items.forEach((data) => {
      const card = document.createElement('div');
      const roleClass = data.id === 'guardian' || /guardian/i.test(data.outlet || '')
        ? 'guardian-card'
        : (data.id === 'ebert' || /roger/i.test(data.outlet || '') ? 'ebert-card' : '');
      card.className = `critic-card ${roleClass}`.trim();
      if (data.accent) card.style.setProperty('--critic-accent', data.accent);

      const masthead = document.createElement('div');
      masthead.className = 'critic-masthead';
      const outletSpan = document.createElement('span');
      outletSpan.className = 'masthead-name';
      outletSpan.textContent = data.outlet || 'Critic Review';
      const dateSpan = document.createElement('span');
      dateSpan.className = 'critic-date';
      dateSpan.textContent = data.primary?.publishedAt || data.primary?.date || '';
      masthead.append(outletSpan, dateSpan);

      const bodyEl = document.createElement('div');
      bodyEl.className = 'critic-body';
      if (data.primary?.url) {
        const a = document.createElement('a');
        a.className = 'critic-link';
        a.href = data.primary.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = `${data.primary.title} ↗`;
        bodyEl.appendChild(a);
      }
      if (data.primary?.starSnippet) {
        const stars = document.createElement('span');
        stars.className = 'critic-stars';
        stars.textContent = data.primary.starSnippet;
        bodyEl.appendChild(stars);
      }

      const altEl = document.createElement('div');
      altEl.className = 'critic-alternates';
      (data.alternates || []).forEach((alt) => {
        if (!alt?.url) return;
        const altLink = document.createElement('a');
        altLink.className = 'critic-alt-link';
        altLink.href = alt.url;
        altLink.target = '_blank';
        altLink.rel = 'noopener noreferrer';
        const d = alt.publishedAt || alt.date || '';
        altLink.textContent = `• ${alt.title}${d ? ` (${d})` : ''}`;
        altEl.appendChild(altLink);
      });

      const footer = document.createElement('div');
      footer.className = 'critic-footer';
      if (data.searchUrl) {
        const searchLink = document.createElement('a');
        searchLink.className = 'critic-search-link';
        searchLink.href = data.searchUrl;
        searchLink.target = '_blank';
        searchLink.rel = 'noopener noreferrer';
        searchLink.textContent = `More on ${data.outlet || 'critic site'} ↗`;
        footer.appendChild(searchLink);
      }

      card.append(masthead, bodyEl, altEl, footer);
      container.appendChild(card);
    });
  }

  function renderSeasons() {
    const t = state.currentTitle;
    if (!t || !Array.isArray(t.seasons) || !t.seasons.length) return;

    const tabsEl = $('season-tabs');
    if (tabsEl) {
      tabsEl.innerHTML = '';
      t.seasons.forEach((s) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `season-tab ${s.season === state.selectedSeason ? 'active' : ''}`;
        btn.textContent = `Season ${s.season} (${s.episodes.length})`;
        btn.addEventListener('click', () => {
          state.selectedSeason = s.season;
          renderSeasons();
        });
        tabsEl.appendChild(btn);
      });
    }

    const activeSeason = t.seasons.find((s) => s.season === state.selectedSeason) || t.seasons[0];
    const countEl = $('season-count-text');
    if (countEl) {
      countEl.textContent = `Season ${activeSeason.season} · ${activeSeason.episodes.length} episode${activeSeason.episodes.length === 1 ? '' : 's'}`;
    }

    const grid = $('episodes-grid');
    if (!grid) return;
    grid.innerHTML = '';
    activeSeason.episodes.forEach((ep) => {
      const card = document.createElement('div');
      card.className = 'episode-card';

      if (ep.thumbnail) {
        const img = document.createElement('img');
        img.className = 'ep-thumb';
        img.src = ep.thumbnail;
        img.alt = '';
        img.loading = 'lazy';
        card.appendChild(img);
      }

      const body = document.createElement('div');
      body.className = 'ep-body';

      const top = document.createElement('div');
      top.className = 'ep-top';

      const code = document.createElement('span');
      code.className = 'ep-code';
      code.textContent = `S${String(ep.season).padStart(2, '0')}E${String(ep.episode).padStart(2, '0')}`;

      const subBtn = document.createElement('button');
      subBtn.type = 'button';
      subBtn.className = 'ep-sub-btn';
      subBtn.textContent = 'CC';
      subBtn.title = `Subtitles for ${code.textContent}`;
      subBtn.setAttribute('aria-label', subBtn.title);
      subBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.ShowSubtitles?.openForTitle({
          imdbId: t.imdbId,
          title: t.title,
          year: t.year,
          type: 'series',
          season: ep.season,
          episode: ep.episode
        });
      });

      top.append(code, subBtn);

      const epTitle = document.createElement('div');
      epTitle.className = 'ep-title';
      epTitle.textContent = ep.name || '';

      const epOv = document.createElement('div');
      epOv.className = 'ep-overview';
      epOv.textContent = ep.overview || '';

      body.append(top, epTitle, epOv);
      card.appendChild(body);
      grid.appendChild(card);
    });
  }

  // ---- Search Dropdown ----

  function closeDropdown() {
    state.activeDropdownIdx = -1;
    $('search-dropdown')?.classList.add('hidden');
  }

  function setActiveDropdownItem(idx) {
    const dd = $('search-dropdown');
    if (!dd) return;
    const items = dd.querySelectorAll('.dd-item');
    if (!items.length) return;
    const next = ((idx % items.length) + items.length) % items.length;
    state.activeDropdownIdx = next;
    items.forEach((el, i) => el.classList.toggle('active', i === next));
    items[next].scrollIntoView({ block: 'nearest' });
  }

  function highlightMatch(title, query) {
    const safeTitle = escapeHtml(title);
    const q = String(query || '').trim();
    if (!q) return safeTitle;
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return safeTitle.replace(new RegExp(`(${escaped})`, 'ig'), '<mark>$1</mark>');
  }

  function handleSearchInput(val) {
    const q = val.trim();
    $('search-clear')?.classList.toggle('hidden', !q);
    clearTimeout(state.searchTimer);
    if (q.length < 2) {
      state.searchResults = [];
      closeDropdown();
      return;
    }
    state.searchTimer = setTimeout(async () => {
      const dd = $('search-dropdown');
      if (!dd) return;
      if (!getApiBase()) {
        dd.innerHTML = '';
        const msg = document.createElement('button');
        msg.type = 'button';
        msg.className = 'dd-item';
        msg.innerHTML = '<div class="dd-meta"><div class="dd-title">Connect Proxy URL to search</div><div class="dd-sub">Open Settings to configure your Worker URL</div></div>';
        msg.addEventListener('click', () => {
          closeDropdown();
          openSettingsModal();
        });
        dd.appendChild(msg);
        dd.classList.remove('hidden');
        return;
      }
      if (state.searchAbort) state.searchAbort.abort();
      state.searchAbort = new AbortController();
      $('search-spinner')?.classList.remove('hidden');
      try {
        const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(q)}`), { signal: state.searchAbort.signal });
        const data = await res.json();
        dd.innerHTML = '';
        const list = Array.isArray(data.results) ? data.results : [];
        state.searchResults = list;
        state.activeDropdownIdx = -1;
        if (!list.length) {
          const empty = document.createElement('div');
          empty.className = 'dd-empty';
          empty.textContent = `No matching films or series for "${q}"`;
          dd.appendChild(empty);
          dd.classList.remove('hidden');
          return;
        }
        list.forEach((item, idx) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'dd-item';
          btn.setAttribute('role', 'option');

          const img = document.createElement('img');
          img.className = 'dd-poster';
          img.alt = '';
          if (item.poster) img.src = item.poster;

          const meta = document.createElement('div');
          meta.className = 'dd-meta';

          const titleEl = document.createElement('div');
          titleEl.className = 'dd-title';
          titleEl.innerHTML = highlightMatch(item.title, q);

          const subEl = document.createElement('div');
          subEl.className = 'dd-sub';
          subEl.textContent = [item.yearRange || item.year, item.cast].filter(Boolean).join(' · ');
          meta.append(titleEl, subEl);

          const badge = document.createElement('span');
          badge.className = `dd-type ${item.type}`;
          badge.textContent = item.type === 'series' ? 'SERIES' : 'FILM';

          btn.append(img, meta, badge);
          btn.addEventListener('mouseenter', () => setActiveDropdownItem(idx));
          btn.addEventListener('click', () => {
            closeDropdown();
            selectTitle(item.type, item.id);
          });
          dd.appendChild(btn);
        });
        dd.classList.remove('hidden');
      } catch (err) {
        if (err?.name !== 'AbortError') closeDropdown();
      } finally {
        $('search-spinner')?.classList.add('hidden');
      }
    }, 200);
  }

  // ---- Settings Modal ----

  async function refreshHealthStatus() {
    const el = $('cfg-health-status');
    if (!el) return;
    const base = getApiBase();
    if (!base) {
      el.textContent = 'No proxy URL configured';
      el.className = 'cfg-health-status is-warn';
      return;
    }
    el.textContent = 'Checking proxy…';
    el.className = 'cfg-health-status';
    try {
      const res = await fetch(`${base}/api/health`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json();
      const parts = ['Connected'];
      if (d.githubDb === false) parts.push('DB offline');
      if (d.hasGeminiKey === false) parts.push('no Gemini key');
      el.textContent = parts.join(' · ');
      el.className = 'cfg-health-status ' + (d.ok ? 'is-ok' : 'is-warn');
    } catch {
      el.textContent = 'Proxy unreachable';
      el.className = 'cfg-health-status is-warn';
    }
  }

  function openSettingsModal() {
    if ($('cfg-proxy-url')) $('cfg-proxy-url').value = getApiBase();
    syncThemeButtons();
    $('sync-modal')?.classList.remove('hidden');
    $('sync-modal')?.setAttribute('aria-hidden', 'false');
    window.ShowFrames?.loadSettingsIntoModal?.();
    window.ShowSubtitles?.loadSettingsIntoModal?.();
    refreshHealthStatus();
  }

  function closeSettingsModal() {
    $('sync-modal')?.classList.add('hidden');
    $('sync-modal')?.setAttribute('aria-hidden', 'true');
  }

  // ---- Routing ----

  function handleRouteFromHash() {
    const m = location.hash.match(/^#(movie|series)\/(tt\d+)$/);
    if (m) {
      selectTitle(m[1], m[2], false);
    } else if (location.hash === '#frames') {
      showFramesStage();
    } else {
      showHomeStage();
    }
  }

  // ---- Bootstrap ----

  document.addEventListener('DOMContentLoaded', () => {
    setThemeMode(readStoredThemeMode(), false);
    initCuratedGrid();
    window.ShowSubtitles?.init?.();
    window.ShowFrames?.init?.({ applyThemeVars });
    loadWatchlist();
    loadHistory();
    handleRouteFromHash();

    window.addEventListener('hashchange', handleRouteFromHash);

    $('brand-home-btn')?.addEventListener('click', () => {
      if (location.hash !== '#home') history.pushState(null, '', '#home');
      showHomeStage();
    });
    $('open-frames-btn')?.addEventListener('click', () => {
      if (location.hash !== '#frames') history.pushState(null, '', '#frames');
      showFramesStage();
    });
    $('open-watchlist-btn')?.addEventListener('click', openWatchlistDrawer);
    document.querySelectorAll('[data-close="watchlist"]').forEach((el) => {
      el.addEventListener('click', closeWatchlistDrawer);
    });

    // Drawer Watchlist filter chips
    $('watchlist-filters')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-wl-filter]');
      if (!chip) return;
      state.drawerWatchlistFilter = chip.dataset.wlFilter || 'all';
      $('watchlist-filters').querySelectorAll('[data-wl-filter]').forEach((c) => {
        c.classList.toggle('active', c === chip);
      });
      renderWatchlistDrawer();
    });

    $('clear-history-btn')?.addEventListener('click', clearHistory);

    // Title actions
    $('watchlist-toggle-btn')?.addEventListener('click', () => toggleWatchlist(state.currentTitle));
    $('open-subs-btn')?.addEventListener('click', () => {
      const t = state.currentTitle;
      if (!t) return;
      window.ShowSubtitles?.openForTitle({
        imdbId: t.imdbId,
        title: t.title,
        year: t.year,
        type: t.type || 'movie',
        season: t.type === 'series' ? (state.selectedSeason || 1) : null,
        episode: t.type === 'series' ? 1 : null
      });
    });
    $('open-frame-analyze-btn')?.addEventListener('click', () => {
      const t = state.currentTitle;
      if (!t) return;
      window.ShowFrames?.open?.({
        imdbId: t.imdbId,
        title: t.title,
        year: t.year,
        type: t.type || 'movie',
        director: Array.isArray(t.director) ? t.director.join(', ') : ''
      });
    });

    // Per-season critic reviews dropdown
    $('review-season-select')?.addEventListener('change', async (e) => {
      const t = state.currentTitle;
      if (!t) return;
      const val = e.target.value;
      if (val === 'all') {
        renderCriticReviews(t.reviews, t.title);
        return;
      }
      const seasonNum = Number(val);
      if (t.seasonReviews?.[seasonNum]) {
        renderCriticReviews(t.seasonReviews[seasonNum], t.title, seasonNum);
        return;
      }
      if (state.seasonReviewAbort) state.seasonReviewAbort.abort();
      state.seasonReviewAbort = new AbortController();
      renderCriticReviewsLoading(`Fetching Season ${seasonNum} critic reviews…`);
      try {
        const qs = new URLSearchParams({ season: String(seasonNum) });
        if (t.title) qs.set('title', t.title);
        const res = await fetch(
          apiUrl(`/api/title/series/${encodeURIComponent(t.imdbId)}/reviews?${qs.toString()}`),
          { signal: state.seasonReviewAbort.signal }
        );
        if (!res.ok) throw new Error('Review lookup failed');
        const data = await res.json();
        if (state.currentTitle?.imdbId !== t.imdbId) return;
        const reviews = data.reviews || data;
        t.seasonReviews = t.seasonReviews || {};
        t.seasonReviews[seasonNum] = reviews;
        if (($('review-season-select')?.value || 'all') === String(seasonNum)) {
          renderCriticReviews(reviews, t.title, seasonNum);
        }
      } catch (err) {
        if (err?.name !== 'AbortError' && state.currentTitle?.imdbId === t.imdbId) {
          renderCriticReviews({ items: [] }, t.title, seasonNum);
        }
      }
    });

    // Search wiring
    const searchInput = $('search-input');
    searchInput?.addEventListener('input', (e) => handleSearchInput(e.target.value));
    searchInput?.addEventListener('focus', () => {
      if (searchInput.value.trim().length >= 2) handleSearchInput(searchInput.value);
    });
    searchInput?.addEventListener('keydown', (e) => {
      if ($('search-dropdown')?.classList.contains('hidden')) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveDropdownItem(state.activeDropdownIdx + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveDropdownItem(state.activeDropdownIdx - 1);
      } else if (e.key === 'Enter') {
        const idx = state.activeDropdownIdx >= 0 ? state.activeDropdownIdx : 0;
        const picked = state.searchResults[idx];
        if (picked) {
          e.preventDefault();
          closeDropdown();
          selectTitle(picked.type, picked.id);
        }
      } else if (e.key === 'Escape') {
        closeDropdown();
      }
    });
    $('search-clear')?.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      $('search-clear')?.classList.add('hidden');
      state.searchResults = [];
      closeDropdown();
      searchInput?.focus();
    });

    // Global silent keyboard handlers (never displayed in UI)
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault();
        searchInput?.focus();
      } else if (e.key === 'Escape') {
        if (!$('sub-preview-modal')?.classList.contains('hidden')) {
          window.ShowSubtitles?.closeAll?.();
        } else if (!$('sync-modal')?.classList.contains('hidden')) {
          closeSettingsModal();
        } else if (!$('subs-drawer')?.classList.contains('hidden')) {
          window.ShowSubtitles?.closeAll?.();
        } else if (!$('watchlist-drawer')?.classList.contains('hidden')) {
          closeWatchlistDrawer();
        } else {
          closeDropdown();
        }
      }
    });

    document.addEventListener('click', (e) => {
      if (!$('search-wrap')?.contains(e.target)) closeDropdown();
    });

    // Settings Modal
    $('open-sync-btn')?.addEventListener('click', openSettingsModal);
    document.querySelectorAll('[data-close="sync"]').forEach((el) => {
      el.addEventListener('click', closeSettingsModal);
    });
    document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
      btn.addEventListener('click', () => setThemeMode(btn.dataset.themeChoice, true));
    });
    $('save-settings-btn')?.addEventListener('click', async () => {
      const next = ($('cfg-proxy-url')?.value || '').trim().replace(/\/+$/, '');
      try {
        if (next) localStorage.setItem('cs_api_base', next);
        else localStorage.removeItem('cs_api_base');
      } catch { /* ignore */ }
      await window.ShowFrames?.saveSettingsFromModal?.();
      window.ShowSubtitles?.saveSettingsFromModal?.();
      closeSettingsModal();
      showToast('Settings saved', 'success');
      loadWatchlist();
      loadHistory();
      window.ShowSubtitles?.refreshLanguages?.(true);
      window.ShowFrames?.onOpen?.();
    });
  });

  // ---- Online-Only PWA Install & Update Flow ----
  (function initPwa() {
    const isStandalone = () =>
      Boolean((window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true);
    const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent || '') && !window.MSStream;
    const isIosSafari = isIos && /Safari/i.test(navigator.userAgent || '') && !/CriOS|FxiOS|EdgiOS/i.test(navigator.userAgent || '');

    const installGroup = document.getElementById('pwa-install-group');
    const installBtn = document.getElementById('pwa-install-btn');
    const iosModal = document.getElementById('ios-install-modal');
    const syncModal = document.getElementById('sync-modal');
    let deferredPrompt = null;

    if (installGroup && isIosSafari && !isStandalone()) {
      installGroup.classList.remove('hidden');
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredPrompt = e;
      if (installGroup && !isStandalone()) installGroup.classList.remove('hidden');
    });

    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      if (installGroup) installGroup.classList.add('hidden');
    });

    if (installBtn) {
      installBtn.addEventListener('click', async () => {
        if (deferredPrompt) {
          deferredPrompt.prompt();
          const res = await deferredPrompt.userChoice.catch(() => null);
          if (res && res.outcome === 'accepted' && installGroup) installGroup.classList.add('hidden');
          deferredPrompt = null;
        } else if (isIosSafari && iosModal) {
          if (syncModal) { syncModal.classList.add('hidden'); syncModal.setAttribute('aria-hidden', 'true'); }
          iosModal.classList.remove('hidden');
          iosModal.setAttribute('aria-hidden', 'false');
        }
      });
    }

    const closeIosModal = () => {
      if (!iosModal) return;
      iosModal.classList.add('hidden');
      iosModal.setAttribute('aria-hidden', 'true');
    };
    document.querySelectorAll('[data-close="ios-install"]').forEach((el) => el.addEventListener('click', closeIosModal));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeIosModal(); });

    const toast = document.getElementById('sw-update-toast');
    const reloadBtn = document.getElementById('sw-update-reload-btn');
    const dismissBtn = document.getElementById('sw-update-dismiss-btn');
    let waitingWorker = null;
    let refreshing = false;

    const showUpdateToast = (worker) => {
      waitingWorker = worker;
      if (toast) toast.classList.remove('hidden');
    };

    dismissBtn?.addEventListener('click', () => toast?.classList.add('hidden'));
    reloadBtn?.addEventListener('click', () => {
      if (waitingWorker) waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      else location.reload();
    });

    if ('serviceWorker' in navigator && /^https?:$/i.test(location.protocol)) {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (refreshing) return;
        refreshing = true;
        location.reload();
      });
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').then((reg) => {
          if (reg.waiting && navigator.serviceWorker.controller) showUpdateToast(reg.waiting);
          reg.addEventListener('updatefound', () => {
            const nw = reg.installing;
            if (!nw) return;
            nw.addEventListener('statechange', () => {
              if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdateToast(nw);
            });
          });
        }).catch(() => {});
      });
    }
  })();
})();
