'use strict';

(function () {
  const $ = (id) => document.getElementById(id);

  const state = {
    currentTitle: null,
    searchResults: [],
    activeDropdownIdx: -1,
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
      if (!imageUrl) return resolve(null);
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

  const SVG_TOMATO_FRESH =
    '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="12" cy="13.5" r="8" fill="#ef4444"/><path d="M12 5.5c-1.5-2-3.8-2.2-5-1.4 1.8.8 2.8 1.6 3.5 2.4-2.1-.3-3.7.4-4.5 1.5 2-.1 3.7.3 5 1 1.3-.7 3-1.1 5-1-.8-1.1-2.4-1.8-4.5-1.5.7-.8 1.7-1.6 3.5-2.4-1.2-.8-3.5-.6-5 1.4z" fill="#22c55e"/></svg>';
  const SVG_TOMATO_ROTTEN =
    '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M12 4l2.4 3.6 4.1-1.3-1.5 4.2 3.5 2.5-3.9 1.9.7 4.2-4.1-1.6-3.2 3.1-1.3-4.1-4.2-.6 2.7-3.4-2.1-3.8 4.2.9z" fill="#84cc16"/></svg>';

  function renderTitle(t) {
    const mood = classifyMood(t.genres || []);
    document.body.dataset.mood = mood;
    document.body.dataset.mediaType = t.type || 'movie';
    const fallbackTheme = GENRE_FALLBACK_THEMES[mood] || GENRE_FALLBACK_THEMES.default;
    applyThemeVars(fallbackTheme);

    const poster = $('title-poster');
    if (poster) poster.src = t.artwork?.poster || '';
    const bg = $('ambient-backdrop');
    if (bg) bg.style.backgroundImage = t.artwork?.background ? `url("${t.artwork.background}")` : 'none';

    const themeTarget = t.artwork?.poster || t.artwork?.background;
    if (themeTarget) {
      extractThemeFromImage(themeTarget).then((extracted) => {
        if (extracted && state.currentTitle?.imdbId === t.imdbId) {
          applyThemeVars(extracted);
        }
      });
    }

    const logo = $('title-logo');
    const heading = $('title-heading');
    if (logo && t.artwork?.logo) {
      logo.onload = () => {
        logo.classList.remove('hidden');
        heading?.classList.add('sr-only');
      };
      logo.onerror = () => {
        logo.classList.add('hidden');
        heading?.classList.remove('sr-only');
      };
      logo.src = t.artwork.logo;
    } else {
      logo?.classList.add('hidden');
      heading?.classList.remove('sr-only');
    }

    const meta = $('meta-line');
    if (meta) {
      meta.textContent = [t.type === 'series' ? 'SERIES' : 'FILM', t.releaseInfo || t.year, t.runtime, t.status]
        .filter(Boolean).join(' · ');
    }
    if (heading) heading.textContent = t.title || '';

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

    // Ratings Strip (exact ShowSelector layout)
    const r = t.ratings || {};
    const social = r.social || {
      platform: t.type === 'series' ? 'Serializd' : 'Letterboxd',
      url: t.type === 'series'
        ? `https://www.serializd.com/search?q=${encodeURIComponent(t.title)}`
        : `https://letterboxd.com/imdb/${t.imdbId}/`
    };
    const cardSocial = $('card-social');
    if (cardSocial) cardSocial.href = social.url || '#';
    if ($('social-brand')) $('social-brand').textContent = social.platform || (t.type === 'series' ? 'Serializd' : 'Letterboxd');
    if (social.communityScore != null) {
      if ($('social-score')) $('social-score').textContent = Number(social.communityScore).toFixed(2);
      $('social-denom')?.classList.remove('hidden');
      if ($('social-sub')) $('social-sub').textContent = 'Community rating';
    } else {
      if ($('social-score')) $('social-score').textContent = 'Open ↗';
      $('social-denom')?.classList.add('hidden');
      if ($('social-sub')) $('social-sub').textContent = `View on ${social.platform}`;
    }

    const imdbScore = r.imdb?.score || t.imdbRating || null;
    if ($('card-imdb')) $('card-imdb').href = r.imdb?.url || `https://www.imdb.com/title/${encodeURIComponent(t.imdbId)}/`;
    if ($('imdb-score')) $('imdb-score').textContent = imdbScore || '—';

    const rtScore = r.rottenTomatoes?.tomatometer ?? null;
    if ($('card-rt')) $('card-rt').href = r.rottenTomatoes?.url || `https://www.rottentomatoes.com/search?search=${encodeURIComponent(t.title)}`;
    if ($('rt-score')) $('rt-score').textContent = rtScore != null ? `${rtScore}%` : '—';
    if ($('rt-icon')) $('rt-icon').innerHTML = rtScore != null && rtScore < 60 ? SVG_TOMATO_ROTTEN : SVG_TOMATO_FRESH;
    if ($('rt-sub')) $('rt-sub').textContent = rtScore != null ? 'Tomatometer' : 'Search Rotten Tomatoes';
    $('rt-audience-badge')?.classList.add('hidden');

    const mcScore = r.metacritic?.score ?? null;
    if ($('card-meta')) $('card-meta').href = r.metacritic?.url || `https://www.metacritic.com/search/${encodeURIComponent(t.title)}/`;
    if ($('mc-score')) $('mc-score').textContent = mcScore != null ? String(mcScore) : '—';
    const mcBadge = $('meta-badge');
    if (mcBadge) {
      if (mcScore != null) {
        mcBadge.textContent = String(mcScore);
        mcBadge.className = `mc-box ${mcScore >= 61 ? 'mc-good' : (mcScore >= 40 ? 'mc-mixed' : 'mc-bad')}`;
      } else {
        mcBadge.className = 'mc-box hidden';
      }
    }
    if ($('meta-sub')) $('meta-sub').textContent = mcScore != null ? 'Metascore' : 'Search Metacritic';

    // Overview Panel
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
        ['Director', t.director?.join(', ')],
        ['Writers', t.writer?.join(', ')],
        ['Cast', t.cast?.slice(0, 6).join(', ')],
        ['Country', t.country]
      ];
      for (const [label, val] of rows) {
        if (!val) continue;
        const dt = document.createElement('dt'); dt.textContent = label;
        const dd = document.createElement('dd'); dd.textContent = val;
        credits.append(dt, dd);
      }
    }

    // Critic Reviews Panel (exact ShowSelector cards)
    const cards = $('critic-cards');
    if (cards) {
      cards.innerHTML = '';
      const items = Array.isArray(t.reviews?.items) ? t.reviews.items : [];
      if (!items.length) {
        const fallbackCard = document.createElement('div');
        fallbackCard.className = 'critic-card';
        const mh = document.createElement('div');
        mh.className = 'critic-masthead';
        const name = document.createElement('span');
        name.className = 'masthead-name';
        name.textContent = 'Critic Reviews';
        mh.appendChild(name);
        const body = document.createElement('div');
        body.className = 'critic-body';
        const a = document.createElement('a');
        a.className = 'critic-link';
        a.href = `https://www.google.com/search?q=${encodeURIComponent(`"${t.title}" review`)}`;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = `Search critic reviews for ${t.title} ↗`;
        body.appendChild(a);
        fallbackCard.append(mh, body);
        cards.appendChild(fallbackCard);
        return;
      }
      for (const item of items) {
        const card = document.createElement('div');
        const roleClass = /guardian/i.test(item.outlet) ? 'guardian-card' : (/roger/i.test(item.outlet) ? 'ebert-card' : '');
        card.className = `critic-card ${roleClass}`.trim();
        if (item.accent) card.style.setProperty('--critic-accent', item.accent);

        const masthead = document.createElement('div');
        masthead.className = 'critic-masthead';
        const outletSpan = document.createElement('span');
        outletSpan.className = 'masthead-name';
        outletSpan.textContent = item.outlet || 'Critic Review';
        const dateSpan = document.createElement('span');
        dateSpan.className = 'critic-date';
        dateSpan.textContent = item.primary?.date || '';
        masthead.append(outletSpan, dateSpan);

        const bodyEl = document.createElement('div');
        bodyEl.className = 'critic-body';
        if (item.primary?.url) {
          const a = document.createElement('a');
          a.className = 'critic-link';
          a.href = item.primary.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = `${item.primary.title} ↗`;
          bodyEl.appendChild(a);
        }

        const altEl = document.createElement('div');
        altEl.className = 'critic-alternates';
        for (const alt of (item.alternates || []).slice(0, 1)) {
          if (!alt?.url) continue;
          const altLink = document.createElement('a');
          altLink.className = 'critic-alt-link';
          altLink.href = alt.url;
          altLink.target = '_blank';
          altLink.rel = 'noopener noreferrer';
          altLink.textContent = `• ${alt.title}${alt.date ? ` (${alt.date})` : ''}`;
          altEl.appendChild(altLink);
        }

        const footer = document.createElement('div');
        footer.className = 'critic-footer';
        if (item.searchUrl) {
          const searchLink = document.createElement('a');
          searchLink.className = 'critic-search-link';
          searchLink.href = item.searchUrl;
          searchLink.target = '_blank';
          searchLink.rel = 'noopener noreferrer';
          searchLink.textContent = `More on ${item.outlet || 'critic site'} ↗`;
          footer.appendChild(searchLink);
        }

        card.append(masthead, bodyEl, altEl, footer);
        cards.appendChild(card);
      }
    }
  }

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

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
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
        const info = document.createElement('div');
        info.className = 'dd-meta';
        const title = document.createElement('div');
        title.className = 'dd-title';
        title.textContent = 'Connect Proxy URL to search';
        const sub = document.createElement('div');
        sub.className = 'dd-sub';
        sub.textContent = 'Click here to open CineSpace Proxy settings';
        info.append(title, sub);
        msg.appendChild(info);
        msg.addEventListener('click', () => {
          closeDropdown();
          if ($('cfg-proxy-url')) $('cfg-proxy-url').value = getApiBase();
          $('sync-modal')?.classList.remove('hidden');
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
      $('search-clear').classList.add('hidden');
      state.searchResults = [];
      closeDropdown();
      searchInput?.focus();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        e.preventDefault();
        searchInput?.focus();
      } else if (e.key === 'Escape') {
        $('sync-modal')?.classList.add('hidden');
        closeDropdown();
      }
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
