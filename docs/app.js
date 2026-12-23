'use strict';

(function () {
  const $ = (id) => document.getElementById(id);

  const state = {
    currentTitle: null,
    searchResults: [],
    searchTimer: null,
    searchAbort: null
  };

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

  function showToast(msg) {
    const container = $('toast-container');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }
  window.showToast = showToast;

  function applyThemeVars({ pH, sH }) {
    const root = document.documentElement;
    const hue = Math.round(((Number(pH) ?? 258) % 360 + 360) % 360);
    const secHue = Math.round((((sH != null ? Number(sH) : hue + 45)) % 360 + 360) % 360);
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

  function showFramesStage() {
    $('title-stage')?.classList.add('hidden');
    $('loading-stage')?.classList.add('hidden');
    $('frames-stage')?.classList.remove('hidden');
    $('open-frames-btn')?.classList.add('active');
    document.title = 'CineSpace — Frame Analyzer';
    window.ShowFrames?.onOpen();
  }

  async function selectTitle(type, imdbId, pushHash = true) {
    if (!getApiBase()) {
      showToast('Set your CineSpace proxy URL in Settings first.');
      $('sync-modal')?.classList.remove('hidden');
      return;
    }
    $('frames-stage')?.classList.add('hidden');
    $('open-frames-btn')?.classList.remove('active');
    $('title-stage')?.classList.add('hidden');
    $('loading-stage')?.classList.remove('hidden');

    if (pushHash) {
      const next = `#${type}/${imdbId}`;
      if (location.hash !== next) history.pushState(null, '', next);
    }

    try {
      const res = await fetch(apiUrl(`/api/title/${encodeURIComponent(type)}/${encodeURIComponent(imdbId)}`));
      if (!res.ok) throw new Error('Title lookup failed');
      const t = await res.json();
      state.currentTitle = t;
      renderTitle(t);
      $('loading-stage')?.classList.add('hidden');
      $('title-stage')?.classList.remove('hidden');
      document.title = `${t.title} — CineSpace`;
    } catch (err) {
      showToast(err.message || 'Could not load title');
      showFramesStage();
    }
  }

  function renderTitle(t) {
    const poster = $('title-poster');
    if (poster) poster.src = t.artwork?.poster || '';
    const bg = $('ambient-backdrop');
    if (bg) bg.style.backgroundImage = t.artwork?.background ? `url("${t.artwork.background}")` : 'none';

    const meta = $('meta-line');
    if (meta) {
      meta.textContent = [t.type === 'series' ? 'Series' : 'Film', t.year, t.runtime, t.imdbRating ? `IMDb ${t.imdbRating}` : '']
        .filter(Boolean).join(' • ');
    }
    if ($('title-heading')) $('title-heading').textContent = t.title || '';
    if ($('title-description')) $('title-description').textContent = t.description || '';
    const imdbLink = $('title-imdb-link');
    if (imdbLink) imdbLink.href = `https://www.imdb.com/title/${encodeURIComponent(t.imdbId)}/`;

    const genres = $('genre-pills');
    if (genres) {
      genres.innerHTML = '';
      (t.genres || []).slice(0, 5).forEach((g) => {
        const span = document.createElement('span');
        span.className = 'genre-pill';
        span.textContent = g;
        genres.appendChild(span);
      });
    }

    const credits = $('credits-list');
    if (credits) {
      credits.innerHTML = '';
      if (t.director?.length) {
        const dt = document.createElement('dt'); dt.textContent = 'Director';
        const dd = document.createElement('dd'); dd.textContent = t.director.join(', ');
        credits.append(dt, dd);
      }
      if (t.cast?.length) {
        const dt = document.createElement('dt'); dt.textContent = 'Cast';
        const dd = document.createElement('dd'); dd.textContent = t.cast.slice(0, 6).join(', ');
        credits.append(dt, dd);
      }
    }
  }

  function closeDropdown() {
    $('search-dropdown')?.classList.add('hidden');
  }

  function handleSearchInput(val) {
    const q = val.trim();
    $('search-clear')?.classList.toggle('hidden', !q);
    clearTimeout(state.searchTimer);
    if (q.length < 2) {
      closeDropdown();
      return;
    }
    state.searchTimer = setTimeout(async () => {
      if (!getApiBase()) return;
      if (state.searchAbort) state.searchAbort.abort();
      state.searchAbort = new AbortController();
      $('search-spinner')?.classList.remove('hidden');
      try {
        const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(q)}`), { signal: state.searchAbort.signal });
        const data = await res.json();
        const dd = $('search-dropdown');
        if (!dd) return;
        dd.innerHTML = '';
        const list = Array.isArray(data.results) ? data.results : [];
        if (!list.length) {
          closeDropdown();
          return;
        }
        list.forEach((item) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'search-item';
          const img = document.createElement('img');
          img.src = item.poster || '';
          img.alt = '';
          img.className = 'search-thumb';
          const info = document.createElement('div');
          info.className = 'search-info';
          const title = document.createElement('div');
          title.className = 'search-title';
          title.textContent = item.title;
          const sub = document.createElement('div');
          sub.className = 'search-sub';
          sub.textContent = [item.year, item.type === 'series' ? 'Series' : 'Film'].filter(Boolean).join(' • ');
          info.append(title, sub);
          btn.append(img, info);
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
    }, 240);
  }

  function handleRouteFromHash() {
    const m = location.hash.match(/^#(movie|series)\/(tt\d+)$/);
    if (m) selectTitle(m[1], m[2], false);
    else showFramesStage();
  }

  document.addEventListener('DOMContentLoaded', () => {
    window.ShowFrames?.init({ applyThemeVars });
    handleRouteFromHash();

    window.addEventListener('hashchange', handleRouteFromHash);
    $('brand-home-btn')?.addEventListener('click', () => {
      history.pushState(null, '', '#frames');
      showFramesStage();
    });
    $('open-frames-btn')?.addEventListener('click', () => {
      history.pushState(null, '', '#frames');
      showFramesStage();
    });
    $('open-frame-analyze-btn')?.addEventListener('click', () => {
      const t = state.currentTitle;
      if (!t) return;
      window.ShowFrames?.open({
        imdbId: t.imdbId,
        title: t.title,
        year: t.year,
        type: t.type || 'movie',
        director: Array.isArray(t.director) ? t.director.join(', ') : ''
      });
    });

    $('search-input')?.addEventListener('input', (e) => handleSearchInput(e.target.value));
    $('search-clear')?.addEventListener('click', () => {
      $('search-input').value = '';
      $('search-clear').classList.add('hidden');
      closeDropdown();
    });
    document.addEventListener('click', (e) => {
      if (!$('search-wrap')?.contains(e.target)) closeDropdown();
    });

    $('open-sync-btn')?.addEventListener('click', () => {
      if ($('cfg-proxy-url')) $('cfg-proxy-url').value = getApiBase();
      $('sync-modal')?.classList.remove('hidden');
    });
    document.querySelectorAll('[data-close="sync"]').forEach((el) => {
      el.addEventListener('click', () => $('sync-modal')?.classList.add('hidden'));
    });
    $('save-settings-btn')?.addEventListener('click', () => {
      const next = ($('cfg-proxy-url')?.value || '').trim().replace(/\/+$/, '');
      try {
        if (next) localStorage.setItem('cs_api_base', next);
        else localStorage.removeItem('cs_api_base');
      } catch { /* ignore */ }
      $('sync-modal')?.classList.add('hidden');
      showToast(next ? 'Proxy URL saved' : 'Proxy URL cleared');
      window.ShowFrames?.onOpen();
    });
  });
})();
