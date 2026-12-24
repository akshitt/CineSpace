'use strict';

(() => {
  const SPOILER_STORAGE_KEY = 'sf_frame_spoiler_shield';
  const MAX_API_DIM = 1024;
  const MAX_THUMB_DIM = 420;
  const PHI = 0.381966; // 1 - 1/phi

  const SVG_NS = 'http://www.w3.org/2000/svg';

  const state = {
    initialized: false,
    applyThemeVars: null,
    config: null,
    pendingClearKey: false,

    imageDataUrl: '',      // compressed JPEG data URL for API & preview fallback
    previewUrl: '',        // display URL in #frame-preview-img
    imageBase64: '',       // raw base64 (no data URL prefix)
    mimeType: 'image/jpeg',
    thumbnail: '',         // compact JPEG data URL for saved history

    linkedTitle: null,     // { imdbId, title, year, type, director }
    searchTimer: null,
    searchAbort: null,

    overlayMode: 'none',
    spoilerShield: false,

    visual: null,
    narrative: null,
    currentAnalysisId: null,
    historyItems: [],

    analyzing: false,
    runSeq: 0,
    activeAbort: null,

    activeColorIdx: -1,
    activeBeatIdx: -1,
    revealedSpoilers: new Set()
  };

  const $ = (id) => document.getElementById(id);

  function apiUrl(path) {
    const base = typeof window.getCineSpaceApiBase === 'function' ? window.getCineSpaceApiBase() : '';
    return base ? `${base}${path}` : path;
  }

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'className') node.className = String(v);
      else if (k === 'textContent') node.textContent = String(v);
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv != null) node.dataset[dk] = String(dv);
        }
      } else if (k === 'style' && typeof v === 'object') {
        Object.assign(node.style, v);
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child == null || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      node.setAttribute(k, String(v));
    }
    return node;
  }

  function toast(msg, type = 'info') {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type);
    }
  }

  function safeHttpUrl(url) {
    if (typeof url !== 'string') return '';
    const trimmed = url.trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return '';
  }

  function sanitizeHex(hex) {
    const s = String(hex || '').trim();
    const hex6 = s.match(/#?([0-9a-fA-F]{6})\b/);
    if (hex6) return `#${hex6[1]}`.toUpperCase();
    const hex3 = s.match(/^#?([0-9a-fA-F]{3})$/);
    if (hex3) {
      const h = hex3[1];
      return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`.toUpperCase();
    }
    const rgb = s.match(/rgb\s*\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)/i);
    if (rgb) {
      const toHex = (n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0');
      return `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}`.toUpperCase();
    }
    return '#8A7FA8';
  }

  function samplePaletteFromPreview(count = 6) {
    const img = $('frame-preview-img');
    if (!img || !img.complete || !img.naturalWidth) return [];
    try {
      const canvas = document.createElement('canvas');
      const w = 64;
      const h = 36;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);
      const buckets = new Map();
      for (let i = 0; i < data.length; i += 4) {
        const r = Math.min(255, Math.round(data[i] / 24) * 24);
        const g = Math.min(255, Math.round(data[i + 1] / 24) * 24);
        const b = Math.min(255, Math.round(data[i + 2] / 24) * 24);
        const key = `${r},${g},${b}`;
        const cur = buckets.get(key) || { r: 0, g: 0, b: 0, n: 0 };
        cur.r += data[i];
        cur.g += data[i + 1];
        cur.b += data[i + 2];
        cur.n += 1;
        buckets.set(key, cur);
      }
      const sorted = [...buckets.values()].sort((a, b) => b.n - a.n);
      const picked = [];
      for (const item of sorted) {
        const r = Math.round(item.r / item.n);
        const g = Math.round(item.g / item.n);
        const b = Math.round(item.b / item.n);
        const distinct = picked.every((p) => {
          const dr = p.r - r;
          const dg = p.g - g;
          const db = p.b - b;
          return Math.sqrt(dr * dr + dg * dg + db * db) > 36;
        });
        if (distinct || picked.length === 0) {
          const toHex = (n) => n.toString(16).padStart(2, '0').toUpperCase();
          picked.push({ r, g, b, hex: `#${toHex(r)}${toHex(g)}${toHex(b)}`, n: item.n });
        }
        if (picked.length >= count) break;
      }
      return picked.map((p) => p.hex);
    } catch {
      return [];
    }
  }

  function hexToHsl(hex) {
    const clean = sanitizeHex(hex).slice(1);
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    let h = 0;
    let s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return { h: h * 360, s: s * 100, l: l * 100 };
  }

  function hueDistance(a, b) {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  }

  function deriveThemeFromColors(colors) {
    if (!Array.isArray(colors) || !colors.length) return null;
    const scored = colors
      .map((c) => {
        const hsl = hexToHsl(c.hex);
        const pct = Number(c.percentage) || 10;
        const chromatic = hsl.s >= 14 && hsl.l >= 10 && hsl.l <= 92;
        return { ...hsl, pct, score: pct * (0.4 + (hsl.s / 100) * 1.4) * (chromatic ? 1.4 : 0.45) };
      })
      .sort((a, b) => b.score - a.score);

    const primary = scored[0];
    let secondary = scored.find((c, idx) => idx > 0 && hueDistance(c.h, primary.h) >= 28 && c.s >= 16);
    if (!secondary) {
      secondary = { h: (primary.h + 150) % 360 };
    }
    return {
      pH: Math.round(primary.h),
      sH: Math.round(secondary.h)
    };
  }

  function applyThemeFromPreview() {
    if (typeof state.applyThemeVars !== 'function') return;
    const sampled = samplePaletteFromPreview(6);
    if (!sampled.length) return;
    const theme = deriveThemeFromColors(sampled.map((hex, i) => ({
      hex,
      percentage: Math.max(5, 40 - i * 6)
    })));
    if (theme) state.applyThemeVars(theme);
  }

  function applyVisualTheme(visual) {
    if (typeof state.applyThemeVars !== 'function') return;
    const rawColors = Array.isArray(visual?.colors) ? visual.colors : [];
    const allFallback = rawColors.length === 0 || rawColors.every((c) => sanitizeHex(c.hex) === '#8A7FA8');
    if (allFallback) {
      applyThemeFromPreview();
      return;
    }
    const theme = deriveThemeFromColors(rawColors);
    if (theme) {
      state.applyThemeVars(theme);
    }
  }

  function formatRelativeDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function setProgressNote(text, isError = false) {
    const note = $('frame-progress-note');
    if (!note) return;
    if (!text) {
      note.textContent = '';
      note.classList.add('hidden');
      note.style.color = '';
      note.style.borderColor = '';
      note.style.background = '';
      return;
    }
    note.textContent = text;
    note.classList.remove('hidden');
    if (isError) {
      note.style.color = 'var(--pastel-red)';
      note.style.borderColor = 'var(--pastel-red-border)';
      note.style.background = 'var(--pastel-red-bg)';
    } else {
      note.style.color = '';
      note.style.borderColor = '';
      note.style.background = '';
    }
  }

  function updateAnalyzeButtonState() {
    const btn = $('frame-analyze-btn');
    const lbl = $('frame-analyze-label');
    if (!btn || !lbl) return;
    const hasPayload = Boolean(state.imageBase64);
    btn.disabled = !hasPayload || state.analyzing;
    lbl.textContent = state.analyzing ? 'Analyzing…' : 'Analyze Frame';
  }

  // ---- Config & Settings ----

  const THINKING_LEVELS = ['low', 'medium', 'high'];
  const THINKING_LABELS = { low: 'Low', medium: 'Med', high: 'High' };

  function getStoredThinkingLevel() {
    try {
      const val = localStorage.getItem('sf_frame_thinking_level');
      return THINKING_LEVELS.includes(val) ? val : 'low';
    } catch {
      return 'low';
    }
  }

  function getStoredModelOverride() {
    try {
      return localStorage.getItem('cs_gemini_model') || '';
    } catch {
      return '';
    }
  }

  function setStoredModelOverride(model) {
    try {
      if (model) localStorage.setItem('cs_gemini_model', model);
      else localStorage.removeItem('cs_gemini_model');
    } catch {
      // ignore storage errors
    }
  }

  function resolveEffectiveModel(cfg) {
    return getStoredModelOverride() || cfg?.model || 'gemini-helium';
  }

  function renderKeyStatus(cfg) {
    const wrap = $('frames-key-status');
    const text = $('frames-key-status-text');
    const sel = $('frame-model-select');
    const effectiveModel = resolveEffectiveModel(cfg);
    if (sel && Array.isArray(cfg?.models) && cfg.models.length) {
      sel.innerHTML = '';
      for (const m of cfg.models) {
        sel.appendChild(el('option', { value: m.id, textContent: m.label || m.id }));
      }
    }
    if (sel && effectiveModel) {
      sel.value = effectiveModel;
    }
    if (!wrap || !text || !cfg) return;
    wrap.classList.remove('hidden', 'ready', 'missing');
    if (cfg.hasKey) {
      wrap.classList.add('ready');
      text.textContent = cfg.keySource === 'worker' ? 'Proxy connected' : (cfg.keySource === 'env' ? 'Gemini ready' : 'Gemini ready');
      const btn = $('frames-open-settings-btn');
      if (btn) btn.textContent = 'Settings';
    } else {
      wrap.classList.add('missing');
      text.textContent = cfg.keySource === 'proxy' ? 'Proxy URL required' : 'Gemini key missing on Worker';
      const btn = $('frames-open-settings-btn');
      if (btn) btn.textContent = 'Configure';
    }
  }

  async function fetchConfig() {
    try {
      const base = typeof window.getCineSpaceApiBase === 'function' ? window.getCineSpaceApiBase() : '';
      if (!base) {
        const cfg = { hasKey: false, keySource: 'proxy', model: getStoredModelOverride() || 'gemini-helium', models: [] };
        state.config = cfg;
        renderKeyStatus(cfg);
        return cfg;
      }
      const res = await fetch(apiUrl('/api/frames/config'));
      if (!res.ok) return null;
      const cfg = await res.json();
      state.config = { ...cfg, model: resolveEffectiveModel(cfg) };
      renderKeyStatus(state.config);
      return state.config;
    } catch {
      return null;
    }
  }

  async function loadSettingsIntoModal() {
    const cfg = await fetchConfig();
    const modelSel = $('cfg-gemini-model');
    if (!modelSel) return;
    if (Array.isArray(cfg?.models) && cfg.models.length) {
      modelSel.innerHTML = '';
      for (const m of cfg.models) {
        modelSel.appendChild(el('option', { value: m.id, textContent: m.label || m.id }));
      }
    }
    modelSel.value = resolveEffectiveModel(cfg);
  }

  async function saveSettingsFromModal() {
    const modelSel = $('cfg-gemini-model');
    const nextModel = (modelSel?.value || '').trim();
    if (!nextModel) return;
    setStoredModelOverride(nextModel);
    if (state.config) {
      state.config.model = nextModel;
    }
    const frameSel = $('frame-model-select');
    if (frameSel) frameSel.value = nextModel;
  }

  // ---- Image Loading & Compression ----

  function resizeImageToCanvas(img, maxDim) {
    let { naturalWidth: w, naturalHeight: h } = img;
    if (!w || !h) {
      w = img.width || 1;
      h = img.height || 1;
    }
    const scale = Math.min(1, maxDim / Math.max(w, h));
    const outW = Math.max(1, Math.round(w * scale));
    const outH = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0d0c12';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);
    return canvas;
  }

  function loadFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read image file.'));
      reader.readAsDataURL(file);
    });
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not decode image.'));
      img.src = src;
    });
  }

  async function ingestImageFile(file) {
    if (!file || !file.type.startsWith('image/')) {
      toast('Please provide a valid image file (PNG, JPG, or WebP).', 'error');
      return;
    }
    try {
      const rawUrl = await loadFileAsDataUrl(file);
      const img = await loadImageElement(rawUrl);

      const apiCanvas = resizeImageToCanvas(img, MAX_API_DIM);
      const apiDataUrl = apiCanvas.toDataURL('image/jpeg', 0.78);
      const commaIdx = apiDataUrl.indexOf(',');

      const thumbCanvas = resizeImageToCanvas(img, MAX_THUMB_DIM);
      const thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);

      // Cancel any running analysis if image changes
      abortActiveAnalysis();

      state.imageDataUrl = apiDataUrl;
      state.previewUrl = apiDataUrl;
      state.imageBase64 = commaIdx >= 0 ? apiDataUrl.slice(commaIdx + 1) : '';
      state.mimeType = 'image/jpeg';
      state.thumbnail = thumbDataUrl;
      state.currentAnalysisId = null;

      showImagePreview(state.previewUrl);
      resetResultsView();
      setProgressNote('');
      updateAnalyzeButtonState();
    } catch (err) {
      toast(err.message || 'Could not load image.', 'error');
    }
  }

  function showImagePreview(src) {
    const dropzone = $('frame-dropzone');
    const empty = $('frame-drop-empty');
    const wrap = $('frame-preview-wrap');
    const img = $('frame-preview-img');
    if (!dropzone || !empty || !wrap || !img) return;
    dropzone.classList.add('has-image');
    empty.classList.add('hidden');
    wrap.classList.remove('hidden');
    img.onload = () => {
      renderCompositionOverlay();
      applyThemeFromPreview();
    };
    img.src = src;
    if (img.complete) {
      renderCompositionOverlay();
      applyThemeFromPreview();
    }
  }

  function clearImage() {
    abortActiveAnalysis();
    state.imageDataUrl = '';
    state.previewUrl = '';
    state.imageBase64 = '';
    state.thumbnail = '';
    state.currentAnalysisId = null;

    const dropzone = $('frame-dropzone');
    const empty = $('frame-drop-empty');
    const wrap = $('frame-preview-wrap');
    const img = $('frame-preview-img');
    const input = $('frame-file-input');
    const svg = $('frame-overlay-svg');

    if (input) input.value = '';
    if (img) img.removeAttribute('src');
    if (svg) svg.innerHTML = '';
    if (dropzone) dropzone.classList.remove('has-image');
    if (wrap) wrap.classList.add('hidden');
    if (empty) empty.classList.remove('hidden');

    resetResultsView();
    setProgressNote('');
    updateAnalyzeButtonState();
  }

  function resetResultsView() {
    state.visual = null;
    state.narrative = null;
    state.activeColorIdx = -1;
    state.activeBeatIdx = -1;
    state.revealedSpoilers.clear();

    $('frames-results')?.classList.add('hidden');
    $('frame-visual-loading')?.classList.add('hidden');
    $('frame-visual-content')?.classList.add('hidden');
    $('frame-narrative-loading')?.classList.add('hidden');
    $('frame-narrative-content')?.classList.add('hidden');
    $('frame-narrative-error')?.classList.add('hidden');
    $('frame-save-btn')?.classList.add('hidden');
    $('frame-detected-chip')?.classList.add('hidden');
    $('frame-open-title-btn')?.classList.add('hidden');
    $('curve-tooltip')?.classList.add('hidden');

    const vs = $('frame-visual-summary');
    if (vs) vs.textContent = '';
    const nm = $('frame-narrative-meta');
    if (nm) nm.textContent = '';
    renderCompositionOverlay();
  }

  // ---- Composition Overlay SVG ----

  function renderCompositionOverlay() {
    const svg = $('frame-overlay-svg');
    const img = $('frame-preview-img');
    const wrap = $('frame-preview-wrap');
    if (!svg) return;
    svg.innerHTML = '';

    if (state.overlayMode === 'none' || !state.previewUrl || !img || !wrap) {
      svg.style.inset = '0';
      svg.style.width = '100%';
      svg.style.height = '100%';
      return;
    }

    // Align SVG exactly over the rendered object-fit: contain image rectangle
    const wrapRect = wrap.getBoundingClientRect();
    let w = 100;
    let h = 100;
    if (wrapRect.width > 0 && wrapRect.height > 0 && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const containerAR = wrapRect.width / wrapRect.height;
      const imgAR = img.naturalWidth / img.naturalHeight;
      let dispW;
      let dispH;
      if (imgAR > containerAR) {
        dispW = wrapRect.width;
        dispH = dispW / imgAR;
      } else {
        dispH = wrapRect.height;
        dispW = dispH * imgAR;
      }
      const left = (wrapRect.width - dispW) / 2;
      const top = (wrapRect.height - dispH) / 2;
      svg.style.inset = 'auto';
      svg.style.left = `${left}px`;
      svg.style.top = `${top}px`;
      svg.style.width = `${dispW}px`;
      svg.style.height = `${dispH}px`;
      svg.setAttribute('viewBox', `0 0 ${dispW.toFixed(1)} ${dispH.toFixed(1)}`);
      w = dispW;
      h = dispH;
    } else {
      svg.style.inset = '0';
      svg.style.width = '100%';
      svg.style.height = '100%';
      svg.setAttribute('viewBox', '0 0 100 100');
    }

    const lineColor = 'rgba(255, 255, 255, 0.72)';
    const shadowColor = 'rgba(0, 0, 0, 0.45)';

    const addLine = (x1, y1, x2, y2, dash = '', opacity = 1) => {
      svg.appendChild(svgEl('line', {
        x1, y1, x2, y2,
        stroke: shadowColor,
        'stroke-width': 2.2,
        'stroke-dasharray': dash || null,
        opacity: (opacity * 0.6).toFixed(2)
      }));
      svg.appendChild(svgEl('line', {
        x1, y1, x2, y2,
        stroke: lineColor,
        'stroke-width': 1,
        'stroke-dasharray': dash || null,
        opacity: opacity.toFixed(2)
      }));
    };

    const addDot = (cx, cy, r = 3.2) => {
      svg.appendChild(svgEl('circle', { cx, cy, r: r + 1.2, fill: 'rgba(0,0,0,0.45)' }));
      svg.appendChild(svgEl('circle', { cx, cy, r, fill: 'rgba(255,255,255,0.92)' }));
    };

    if (state.overlayMode === 'thirds') {
      const xs = [w / 3, (2 * w) / 3];
      const ys = [h / 3, (2 * h) / 3];
      for (const x of xs) addLine(x, 0, x, h);
      for (const y of ys) addLine(0, y, w, y);
      for (const x of xs) {
        for (const y of ys) addDot(x, y, 2.8);
      }
    } else if (state.overlayMode === 'symmetry') {
      // Safe frame
      const insetX = w * 0.05;
      const insetY = h * 0.05;
      svg.appendChild(svgEl('rect', {
        x: insetX, y: insetY,
        width: w - insetX * 2, height: h - insetY * 2,
        fill: 'none',
        stroke: shadowColor,
        'stroke-width': 2,
        opacity: '0.45'
      }));
      svg.appendChild(svgEl('rect', {
        x: insetX, y: insetY,
        width: w - insetX * 2, height: h - insetY * 2,
        fill: 'none',
        stroke: lineColor,
        'stroke-width': 1,
        opacity: '0.55'
      }));
      // Center crosshairs
      addLine(w / 2, 0, w / 2, h, '5 4', 0.9);
      addLine(0, h / 2, w, h / 2, '5 4', 0.9);
      // Subtle diagonals
      addLine(0, 0, w, h, '2 6', 0.28);
      addLine(w, 0, 0, h, '2 6', 0.28);
      addDot(w / 2, h / 2, 3.2);
    } else if (state.overlayMode === 'golden') {
      const xs = [w * PHI, w * (1 - PHI)];
      const ys = [h * PHI, h * (1 - PHI)];
      for (const x of xs) addLine(x, 0, x, h, '', 0.88);
      for (const y of ys) addLine(0, y, w, y, '', 0.88);
      for (const x of xs) {
        for (const y of ys) addDot(x, y, 2.6);
      }
    }

    // Subtle focal point ring when visual analysis includes coordinates
    const fp = state.visual?.composition?.focalPoint;
    if (fp && Number.isFinite(Number(fp.x)) && Number.isFinite(Number(fp.y))) {
      const fx = (Math.max(0, Math.min(100, Number(fp.x))) / 100) * w;
      const fy = (Math.max(0, Math.min(100, Number(fp.y))) / 100) * h;
      const outerR = Math.max(12, Math.min(w, h) * 0.055);
      const group = svgEl('g');
      group.appendChild(svgEl('circle', {
        cx: fx, cy: fy, r: outerR,
        fill: 'rgba(255,255,255,0.06)',
        stroke: 'rgba(0,0,0,0.55)',
        'stroke-width': 3
      }));
      group.appendChild(svgEl('circle', {
        cx: fx, cy: fy, r: outerR,
        fill: 'none',
        stroke: '#ffd166',
        'stroke-width': 1.6,
        'stroke-dasharray': '4 3'
      }));
      group.appendChild(svgEl('circle', {
        cx: fx, cy: fy, r: 3.4,
        fill: '#ffd166',
        stroke: '#111',
        'stroke-width': 1
      }));
      if (fp.description) {
        const title = svgEl('title');
        title.textContent = fp.description;
        group.appendChild(title);
      }
      svg.appendChild(group);
    }
  }

  // ---- Optional Title Search & Link ----

  function renderLinkedTitle() {
    const chip = $('frame-linked-title');
    const clearBtn = $('frame-title-clear');
    const input = $('frame-title-input');
    if (clearBtn) {
      clearBtn.classList.toggle('hidden', !((input?.value || '').trim() || state.linkedTitle));
    }
    if (!chip) return;
    if (!state.linkedTitle || !state.linkedTitle.title) {
      chip.innerHTML = '';
      chip.classList.add('hidden');
      updateOpenTitleButton();
      return;
    }

    const parts = [];
    if (state.linkedTitle.imdbId) parts.push(state.linkedTitle.imdbId);
    if (state.linkedTitle.year) parts.push(state.linkedTitle.year);
    if (state.linkedTitle.type) parts.push(state.linkedTitle.type === 'series' ? 'Series' : 'Film');

    chip.innerHTML = '';
    chip.appendChild(el('span', { textContent: parts.length ? `Linked: ${parts.join(' • ')}` : `Linked: ${state.linkedTitle.title}` }));
    const rm = el('button', {
      type: 'button',
      'aria-label': 'Unlink title',
      style: {
        border: 'none',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
        padding: '0 2px',
        fontSize: '14px',
        lineHeight: '1',
        opacity: '0.8'
      },
      onClick: () => {
        state.linkedTitle = null;
        renderLinkedTitle();
      }
    }, '×');
    chip.appendChild(rm);
    chip.classList.remove('hidden');
    updateOpenTitleButton();
  }

  function updateOpenTitleButton() {
    const btn = $('frame-open-title-btn');
    if (!btn) return;
    btn.classList.toggle('hidden', !state.linkedTitle?.imdbId);
  }

  function closeTitleDropdown() {
    const dd = $('frame-title-dropdown');
    if (!dd) return;
    dd.innerHTML = '';
    dd.classList.add('hidden');
  }

  function renderTitleDropdown(results) {
    const dd = $('frame-title-dropdown');
    if (!dd) return;
    dd.innerHTML = '';
    if (!Array.isArray(results) || !results.length) {
      dd.appendChild(el('div', {
        className: 'frame-dd-sub',
        style: { padding: '8px 10px' },
        textContent: 'No matching titles found'
      }));
      dd.classList.remove('hidden');
      return;
    }

    for (const item of results.slice(0, 7)) {
      const btn = el('button', {
        type: 'button',
        className: 'frame-dd-item',
        role: 'option',
        onClick: () => {
          state.linkedTitle = {
            imdbId: item.id || '',
            title: item.title || '',
            year: item.year || '',
            type: item.type || 'movie',
            director: ''
          };
          const input = $('frame-title-input');
          if (input) input.value = state.linkedTitle.title;
          closeTitleDropdown();
          renderLinkedTitle();
        }
      });
      if (item.poster && safeHttpUrl(item.poster)) {
        btn.appendChild(el('img', { src: item.poster, alt: '' }));
      }
      const meta = el('div', { className: 'frame-dd-meta' }, [
        el('div', { className: 'frame-dd-title', textContent: item.title || item.id }),
        el('div', {
          className: 'frame-dd-sub',
          textContent: [item.type === 'series' ? 'Series' : 'Film', item.yearRange || item.year, item.cast]
            .filter(Boolean)
            .join(' · ')
        })
      ]);
      btn.appendChild(meta);
      dd.appendChild(btn);
    }
    dd.classList.remove('hidden');
  }

  function handleTitleInput(val) {
    const q = val.trim();
    if (state.linkedTitle && q !== state.linkedTitle.title) {
      state.linkedTitle = null;
    }
    renderLinkedTitle();

    clearTimeout(state.searchTimer);
    if (state.searchAbort) {
      state.searchAbort.abort();
      state.searchAbort = null;
    }
    if (q.length < 2) {
      closeTitleDropdown();
      return;
    }

    state.searchTimer = setTimeout(async () => {
      const ctrl = new AbortController();
      state.searchAbort = ctrl;
      try {
        const res = await fetch(apiUrl(`/api/search?q=${encodeURIComponent(q)}`), { signal: ctrl.signal });
        if (!res.ok) throw new Error('search failed');
        const data = await res.json();
        if (state.searchAbort !== ctrl) return;
        renderTitleDropdown(data.results || []);
      } catch (err) {
        if (err?.name !== 'AbortError') closeTitleDropdown();
      }
    }, 220);
  }

  // ---- Analysis Pipeline (2-Step Progressive) ----

  function abortActiveAnalysis() {
    state.runSeq += 1;
    if (state.activeAbort) {
      state.activeAbort.abort();
      state.activeAbort = null;
    }
    state.analyzing = false;
    updateAnalyzeButtonState();
  }

  function getTitleHints() {
    const inputVal = ($('frame-title-input')?.value || '').trim();
    if (state.linkedTitle) {
      return {
        titleHint: state.linkedTitle.title || inputVal,
        yearHint: state.linkedTitle.year || '',
        typeHint: state.linkedTitle.type || '',
        directorHint: state.linkedTitle.director || ''
      };
    }
    return {
      titleHint: inputVal,
      yearHint: '',
      typeHint: '',
      directorHint: ''
    };
  }

  async function runAnalysis(overrides = {}) {
    if (!state.imageBase64 || state.analyzing) return;

    if (!state.config) await fetchConfig();
    if (state.config && !state.config.hasKey) {
      setProgressNote('Configure a Worker Proxy URL with a Gemini API key in Settings.', true);
      toast('Gemini proxy not ready — open Settings to configure.', 'error');
      return;
    }

    abortActiveAnalysis();
    const mySeq = ++state.runSeq;
    const ctrl = new AbortController();
    state.activeAbort = ctrl;
    state.analyzing = true;
    state.currentAnalysisId = null;
    updateAnalyzeButtonState();

    resetResultsView();
    $('frames-results')?.classList.remove('hidden');
    $('frame-visual-loading')?.classList.remove('hidden');
    setProgressNote('Step 1 of 2: Reading color palette, composition, lighting, and camera cues…');

    const hints = getTitleHints();
    const modelOverride = overrides.modelOverride || resolveEffectiveModel(state.config) || undefined;
    const thinkingLevel = THINKING_LEVELS.includes(overrides.thinkingLevel)
      ? overrides.thinkingLevel
      : getStoredThinkingLevel();

    let visualData = null;
    try {
      const res = await fetch(apiUrl('/api/frames/analyze/visual'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          imageBase64: state.imageBase64,
          mimeType: state.mimeType,
          titleHint: hints.titleHint,
          yearHint: hints.yearHint,
          typeHint: hints.typeHint,
          modelOverride,
          thinkingLevel
        })
      });
      const data = await res.json().catch(() => ({}));
      if (mySeq !== state.runSeq) return;
      if (!res.ok) throw new Error(data.error || `Visual analysis failed (${res.status})`);
      if (!data.visual) throw new Error('Empty visual analysis returned.');

      visualData = data.visual;
      state.visual = visualData;
      state.triage = data.triage || visualData?.triage || null;

      $('frame-visual-loading')?.classList.add('hidden');
      renderVisualSection(visualData);
      applyVisualTheme(visualData);
      renderCompositionOverlay();
      $('frame-save-btn')?.classList.remove('hidden');
    } catch (err) {
      if (err?.name === 'AbortError' || mySeq !== state.runSeq) return;
      $('frame-visual-loading')?.classList.add('hidden');
      setProgressNote(err.message || 'Visual analysis failed.', true);
      toast(err.message || 'Visual analysis failed.', 'error');
      state.analyzing = false;
      state.activeAbort = null;
      updateAnalyzeButtonState();
      return;
    }

    // Step 2: Grounded Narrative Analysis — always respect the user's selected thinking level
    // (never silently bump Low -> High on obscure frames, which can blow past the request timeout).
    await runNarrativeStep(mySeq, ctrl, visualData, hints, modelOverride, thinkingLevel);
  }

  async function runNarrativeStep(mySeq, ctrl, visualData, hints, modelOverride, thinkingLevelOverride) {
    $('frame-narrative-error')?.classList.add('hidden');
    $('frame-narrative-content')?.classList.add('hidden');
    $('frame-narrative-loading')?.classList.remove('hidden');
    setProgressNote('Step 2 of 2: Searching web context, story beats, and pacing curve…');

    const detectedValid = visualData?.detectedTitle && visualData.detectedTitle.toLowerCase() !== 'unknown';
    const titleHint = hints.titleHint || (detectedValid ? visualData.detectedTitle : '');
    const yearHint = hints.yearHint || (detectedValid ? visualData.detectedYear : '');
    const typeHint = hints.typeHint || (visualData?.detectedType && visualData.detectedType !== 'unknown' ? visualData.detectedType : '');
    const resolvedThinking = THINKING_LEVELS.includes(thinkingLevelOverride)
      ? thinkingLevelOverride
      : getStoredThinkingLevel();

    try {
      const narrativeImg = (titleHint && state.thumbnail) ? state.thumbnail : state.imageBase64;
      const res = await fetch(apiUrl('/api/frames/analyze/narrative'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          imageBase64: narrativeImg,
          mimeType: state.mimeType,
          titleHint,
          yearHint,
          typeHint,
          visualSummary: visualData?.sceneSummary || '',
          directorHint: hints.directorHint || '',
          modelOverride,
          thinkingLevel: resolvedThinking
        })
      });
      const data = await res.json().catch(() => ({}));
      if (mySeq !== state.runSeq) return;
      if (!res.ok) throw new Error(data.error || `Narrative analysis failed (${res.status})`);
      if (!data.narrative) throw new Error('Empty narrative analysis returned.');

      state.narrative = data.narrative;
      $('frame-narrative-loading')?.classList.add('hidden');
      renderNarrativeSection(data.narrative);
      setProgressNote('');
      state.analyzing = false;
      state.activeAbort = null;
      updateAnalyzeButtonState();

      // Auto-save full analysis to history
      await saveCurrentAnalysis({ silent: true });
    } catch (err) {
      if (err?.name === 'AbortError' || mySeq !== state.runSeq) return;
      $('frame-narrative-loading')?.classList.add('hidden');
      renderNarrativeError(err.message || 'Could not load narrative context.');
      setProgressNote('Visual breakdown is ready. Narrative lookup encountered an error.', true);
      state.analyzing = false;
      state.activeAbort = null;
      updateAnalyzeButtonState();
    }
  }

  function renderNarrativeError(msg) {
    const box = $('frame-narrative-error');
    if (!box) return;
    box.innerHTML = '';
    box.appendChild(el('div', {
      style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }
    }, [
      el('span', { textContent: `Narrative context unavailable: ${msg}` }),
      el('button', {
        type: 'button',
        className: 'small-btn',
        textContent: 'Retry Context',
        onClick: () => {
          if (!state.visual || !state.imageBase64 || state.analyzing) return;
          const mySeq = ++state.runSeq;
          const ctrl = new AbortController();
          state.activeAbort = ctrl;
          state.analyzing = true;
          updateAnalyzeButtonState();
          const chosenModel = $('frame-model-select')?.value || state.config?.model;
          runNarrativeStep(mySeq, ctrl, state.visual, getTitleHints(), chosenModel, getStoredThinkingLevel());
        }
      })
    ]));
    box.classList.remove('hidden');
  }

  // ---- Section 1: Visual Rendering ----

  function renderDefinitionList(dlEl, pairs) {
    if (!dlEl) return;
    dlEl.innerHTML = '';
    for (const [k, v] of pairs) {
      if (!v) continue;
      dlEl.appendChild(el('dt', { textContent: k }));
      dlEl.appendChild(el('dd', { textContent: v }));
    }
  }

  function renderTags(container, items) {
    if (!container) return;
    container.innerHTML = '';
    const list = Array.isArray(items) ? items.filter(Boolean) : [];
    container.classList.toggle('hidden', !list.length);
    for (const item of list) {
      container.appendChild(el('span', { className: 'metric-tag', textContent: item }));
    }
  }

  function renderVisualSection(visual) {
    if (!visual) return;
    $('frames-results')?.classList.remove('hidden');
    $('frame-visual-content')?.classList.remove('hidden');

    const summaryEl = $('frame-visual-summary');
    if (summaryEl) summaryEl.textContent = visual.sceneSummary || '';

    const chip = $('frame-detected-chip');
    if (chip) {
      const detected = visual.detectedTitle && visual.detectedTitle.toLowerCase() !== 'unknown'
        ? [visual.detectedTitle, visual.detectedYear ? `(${visual.detectedYear})` : ''].filter(Boolean).join(' ')
        : '';
      if (detected) {
        chip.textContent = detected;
        chip.classList.remove('hidden');
      } else {
        chip.classList.add('hidden');
      }
    }

    // Palette & Harmony Wheel
    const rawColors = Array.isArray(visual.colors) ? visual.colors : [];
    const allFallback = rawColors.length > 0 && rawColors.every((c) => sanitizeHex(c.hex) === '#8A7FA8');
    const sampledHexes = allFallback ? samplePaletteFromPreview(rawColors.length) : [];
    const colors = rawColors.map((c, idx) => {
      const hex = allFallback && sampledHexes[idx] ? sampledHexes[idx] : sanitizeHex(c.hex);
      return {
        name: c.name || 'Color',
        hex,
        percentage: Math.max(1, Number(c.percentage) || 10),
        role: c.role || 'accent',
        hsl: hexToHsl(hex)
      };
    });

    const harmonyType = $('frame-harmony-type');
    if (harmonyType) {
      const hLabel = visual.colorHarmony?.type || 'Palette';
      harmonyType.innerHTML = '';
      harmonyType.appendChild(buildHarmonyMiniSvg(hLabel));
      harmonyType.appendChild(el('span', { textContent: hLabel }));
    }
    const harmonyNote = $('frame-harmony-note');
    if (harmonyNote) harmonyNote.textContent = visual.colorHarmony?.explanation || '';

    renderColorHarmonyWheel(colors);
    renderColorShareAndSwatches(colors);

    // Composition
    const comp = visual.composition || {};
    const aspectPill = $('frame-aspect-pill');
    if (aspectPill) {
      aspectPill.textContent = comp.aspectRatioEstimate || '';
      aspectPill.classList.toggle('hidden', !comp.aspectRatioEstimate);
    }
    const compStyle = $('frame-comp-style');
    if (compStyle) compStyle.textContent = comp.style || 'Balanced framing';
    renderTags($('frame-comp-tags'), comp.techniques);
    const compDl = $('frame-comp-dl');
    if (compDl) {
      compDl.innerHTML = '';
      if (comp.framing) {
        compDl.appendChild(el('dt', { textContent: 'Framing' }));
        compDl.appendChild(el('dd', { textContent: comp.framing }));
      }
      if (Array.isArray(comp.depthLayers) && comp.depthLayers.length) {
        compDl.appendChild(el('dt', { textContent: 'Depth Layers' }));
        const stack = el('div', { className: 'depth-stack' });
        const tags = ['FG', 'MG', 'BG'];
        comp.depthLayers.slice(0, 3).forEach((layer, idx) => {
          const raw = String(layer || '').trim();
          const matched = raw.match(/^(FG|MG|BG|Foreground|Midground|Background)\s*[:\-–]\s*(.+)$/i);
          const tag = matched ? matched[1].slice(0, 2).toUpperCase().replace('FO', 'FG').replace('MI', 'MG').replace('BA', 'BG') : (tags[idx] || 'L' + (idx + 1));
          const text = matched ? matched[2].trim() : raw;
          const cls = tag === 'FG' ? 'fg' : (tag === 'BG' ? 'bg' : 'mg');
          stack.appendChild(el('div', { className: `depth-slice ${cls}` }, [
            el('span', { className: 'depth-slice-bar', 'aria-hidden': 'true' }),
            el('span', { className: 'depth-slice-tag', textContent: tag }),
            el('span', { className: 'depth-slice-text', textContent: text })
          ]));
        });
        const dd = el('dd');
        dd.appendChild(stack);
        compDl.appendChild(dd);
      }
      if (comp.focalPoint?.description) {
        compDl.appendChild(el('dt', { textContent: 'Focal Point' }));
        compDl.appendChild(el('dd', { textContent: comp.focalPoint.description }));
      }
    }
    const compNote = $('frame-comp-note');
    if (compNote) compNote.textContent = comp.note || '';

    // Lighting (2x2 cards with minimalist contrast bar & Kelvin line)
    const light = visual.lighting || {};
    const moodPill = $('frame-light-mood');
    if (moodPill) {
      moodPill.textContent = light.mood || '';
      moodPill.classList.toggle('hidden', !light.mood);
    }
    const lightStyle = $('frame-light-style');
    if (lightStyle) lightStyle.textContent = light.style || 'Naturalistic';
    renderTags($('frame-light-tags'), light.practicalSources);

    const lightGrid = $('frame-light-grid');
    if (lightGrid) {
      lightGrid.innerHTML = '';

      const parseKelvins = (text) => {
        const matches = [...String(text || '').matchAll(/(\d{4,5})\s*k/gi)];
        return [...new Set(matches.map((m) => Math.max(2000, Math.min(8000, Number(m[1])))))].slice(0, 3);
      };
      const parseContrastPct = (text) => {
        const ratio = String(text || '').match(/(\d+(?:\.\d+)?)\s*:\s*1/);
        if (ratio) return Math.max(12, Math.min(100, Math.round((Math.log2(Number(ratio[1]) + 1) / Math.log2(17)) * 100)));
        const s = String(text || '').toLowerCase();
        if (/very high|extreme/.test(s)) return 92;
        if (/high/.test(s)) return 76;
        if (/low|flat|soft/.test(s)) return 28;
        return 52;
      };

      const kelvins = parseKelvins(light.colorTemperature);
      const contrastPct = parseContrastPct(light.contrastRatio);

      // 1. Key Direction + minimalist compass SVG
      lightGrid.appendChild(el('div', { className: 'lens-stat' }, [
        el('div', { className: 'lens-stat-label', textContent: 'Key Direction' }),
        el('div', { className: 'micro-visual-row' }, [
          el('div', { className: 'lens-stat-val', textContent: light.keyDirection || '—' }),
          buildKeyCompassSvg(light.keyDirection)
        ])
      ]));

      // 2. Contrast Ratio + minimal meter
      lightGrid.appendChild(el('div', { className: 'lens-stat' }, [
        el('div', { className: 'lens-stat-label', textContent: 'Contrast Ratio' }),
        el('div', { className: 'lens-stat-val', textContent: light.contrastRatio || '—' }),
        el('div', { className: 'contrast-meter', title: `Contrast intensity: ${contrastPct}%` }, [
          el('div', { className: 'contrast-meter-fill', style: `width: ${contrastPct}%` })
        ])
      ]));

      // 3. Color Temp + minimalist warm→cool Kelvin line
      const tempChildren = [
        el('div', { className: 'lens-stat-label', textContent: 'Color Temp' }),
        el('div', { className: 'lens-stat-val', textContent: light.colorTemperature || '—' })
      ];
      if (kelvins.length) {
        const track = el('div', { className: 'kelvin-track' });
        for (const k of kelvins) {
          const pct = Math.round(((k - 2000) / 6000) * 100);
          track.appendChild(el('span', {
            className: 'kelvin-dot',
            style: `left: ${pct}%`,
            title: `${k}K`
          }));
        }
        tempChildren.push(el('div', { className: 'kelvin-scale' }, [
          track,
          el('div', { className: 'kelvin-ticks' }, [
            el('span', { textContent: '2000K' }),
            el('span', { textContent: '5500K' }),
            el('span', { textContent: '8000K' })
          ])
        ]));
      }
      lightGrid.appendChild(el('div', { className: 'lens-stat' }, tempChildren));

      // 4. Quality
      lightGrid.appendChild(el('div', { className: 'lens-stat' }, [
        el('div', { className: 'lens-stat-label', textContent: 'Quality' }),
        el('div', { className: 'lens-stat-val', textContent: light.quality || '—' })
      ]));
    }
    const lightNote = $('frame-light-note');
    if (lightNote) lightNote.textContent = light.note || '';

    // Lens & Camera Specs (4 boxes with plain-English relevance blurbs)
    const lens = visual.lensSpecs || {};
    const lensPrimary = $('frame-lens-primary');
    if (lensPrimary) {
      lensPrimary.innerHTML = '';
      const describeFocal = (val) => {
        const num = parseInt(String(val || '').match(/\d+/)?.[0] || '', 10);
        if (!Number.isFinite(num)) return 'Shapes how wide or intimate the room feels and how space bends around the subject.';
        if (num <= 28) return 'Wide view pulls more of the room in, making spaces feel bigger and edges more dramatic.';
        if (num <= 60) return 'Mirrors natural eye perspective so the scene feels grounded, immediate, and human-scaled.';
        return 'Compresses foreground and background closer together to lock attention onto the subject.';
      };
      const describeAperture = (val) => {
        const num = parseFloat(String(val || '').match(/(\d+(?:\.\d+)?)/)?.[1] || '');
        if (!Number.isFinite(num)) return 'Controls how much light enters the lens and how softly the background melts away.';
        if (num <= 2.8) return 'Lets in more light for dim scenes while gently blurring distracting backgrounds.';
        if (num <= 5.6) return 'Balances clean subject focus with enough background detail to keep the setting readable.';
        return 'Keeps almost everything sharp front-to-back so props and environment carry equal weight.';
      };
      const describeDof = (val) => {
        const s = String(val || '').toLowerCase();
        if (/shallow|razor|thin|bokeh/.test(s)) return 'Separates the main focal point from soft blur, steering your eye straight to what matters.';
        if (/deep|full|sharp/.test(s)) return 'Holds foreground and background in crisp focus, inviting you to scan the whole frame.';
        return 'Keeps the subject crisp while leaving surrounding layers softly recognizable for context.';
      };
      const describeScale = (val) => {
        const s = String(val || '').toLowerCase();
        if (/extreme close|macro/.test(s)) return 'Amplifies tiny expressions or key props so every subtle detail feels urgent.';
        if (/close/.test(s)) return 'Brings you close to faces and reactions, turning emotion into the center of the beat.';
        if (/wide|long|establishing/.test(s)) return 'Shows full body language and surroundings to highlight mood, scale, or isolation.';
        return 'Frames both character posture and nearby space so action and environment read together.';
      };

      const heroPairs = [
        ['Focal Length', lens.focalLengthEstimate || '—', describeFocal(lens.focalLengthEstimate), null],
        ['Aperture', lens.apertureEstimate || '—', describeAperture(lens.apertureEstimate), buildIrisSvg(lens.apertureEstimate)],
        ['Depth of Field', lens.depthOfField || '—', describeDof(lens.depthOfField), buildDofStrip(lens.depthOfField)],
        ['Shot Scale', lens.shotScale || '—', describeScale(lens.shotScale), buildShotScaleSvg(lens.shotScale)]
      ];
      for (const [label, val, why, visualNode] of heroPairs) {
        const children = [el('div', { className: 'lens-stat-label', textContent: label })];
        if (label === 'Aperture' || label === 'Shot Scale') {
          children.push(el('div', { className: 'micro-visual-row' }, [
            el('div', { className: 'lens-stat-val', textContent: val }),
            visualNode
          ]));
        } else {
          children.push(el('div', { className: 'lens-stat-val', textContent: val }));
          if (visualNode) children.push(visualNode);
        }
        children.push(el('p', { className: 'lens-stat-why', textContent: why }));
        lensPrimary.appendChild(el('div', { className: 'lens-stat' }, children));
      }
    }
  }

  function buildHarmonyMiniSvg(typeLabel) {
    const s = String(typeLabel || '').toLowerCase();
    let angles = [0, 180];
    let colors = ['#c4b5fd', '#f6d38b'];
    if (/split/.test(s)) {
      angles = [0, 150, 210];
      colors = ['#f6d38b', '#93c5fd', '#c4b5fd'];
    } else if (/analog/.test(s)) {
      angles = [-30, 0, 30];
      colors = ['#f6ad55', '#f6d38b', '#9ae6b4'];
    } else if (/triad/.test(s)) {
      angles = [0, 120, 240];
      colors = ['#f5a3b0', '#9ae6b4', '#93c5fd'];
    } else if (/tetrad|square/.test(s)) {
      angles = [0, 90, 180, 270];
      colors = ['#f5a3b0', '#f6d38b', '#9ae6b4', '#93c5fd'];
    } else if (/mono/.test(s)) {
      angles = [-12, 0, 12];
      colors = ['#c4b5fd', '#a78bfa', '#ede9fe'];
    } else if (/neutral/.test(s)) {
      angles = [180, 35];
      colors = ['#9ca3af', 'currentColor'];
    }
    const svg = svgEl('svg', { class: 'harmony-mini-svg', viewBox: '0 0 18 18', width: 15, height: 15, 'aria-hidden': 'true' });
    svg.appendChild(svgEl('circle', { cx: 9, cy: 9, r: 6.5, fill: 'none', stroke: 'currentColor', 'stroke-opacity': '0.32', 'stroke-width': '1' }));
    angles.forEach((deg, i) => {
      const p = polarToCartesian(9, 9, 6.5, deg);
      svg.appendChild(svgEl('circle', { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: 2.1, fill: colors[i] || 'currentColor' }));
    });
    return svg;
  }

  function buildKeyCompassSvg(directionText) {
    const s = String(directionText || '').toLowerCase();
    let angle = 0; // 0 = top/behind
    const hasBack = /behind|back|rim|silhouette/.test(s);
    const hasFront = /front|camera/.test(s);
    const hasLeft = /left/.test(s);
    const hasRight = /right/.test(s);
    if (hasBack && hasLeft) angle = -45;
    else if (hasBack && hasRight) angle = 45;
    else if (hasFront && hasLeft) angle = -135;
    else if (hasFront && hasRight) angle = 135;
    else if (hasBack) angle = 0;
    else if (hasFront) angle = 180;
    else if (hasLeft) angle = -90;
    else if (hasRight) angle = 90;
    else if (/above|top|overhead/.test(s)) angle = 0;
    else if (/below|under|up/.test(s)) angle = 180;

    const svg = svgEl('svg', { class: 'key-compass-svg', viewBox: '0 0 44 44', width: 40, height: 40, 'aria-hidden': 'true' });
    svg.appendChild(svgEl('circle', { cx: 22, cy: 22, r: 16, fill: 'none', stroke: 'currentColor', 'stroke-opacity': '0.2', 'stroke-dasharray': '2.5 2.5', 'stroke-width': '1' }));
    // Light source dot & beam toward center
    const src = polarToCartesian(22, 22, 16, angle);
    svg.appendChild(svgEl('line', { x1: src.x.toFixed(1), y1: src.y.toFixed(1), x2: 22, y2: 22, stroke: 'currentColor', 'stroke-opacity': '0.6', 'stroke-width': '1.6', 'stroke-linecap': 'round' }));
    svg.appendChild(svgEl('circle', { cx: src.x.toFixed(1), cy: src.y.toFixed(1), r: 3.6, fill: '#f6d38b' }));
    // Subject center dot
    svg.appendChild(svgEl('circle', { cx: 22, cy: 22, r: 4.2, fill: 'rgba(255,255,255,0.88)' }));
    return svg;
  }

  function buildIrisSvg(apertureText) {
    const num = parseFloat(String(apertureText || '').match(/(\d+(?:\.\d+)?)/)?.[1] || '');
    const t = Number.isFinite(num) ? Math.max(0, Math.min(1, (num - 1.2) / 14)) : 0.35;
    const innerR = (10.5 - t * 6.5).toFixed(1);
    const svg = svgEl('svg', { class: 'iris-svg', viewBox: '0 0 36 36', width: 34, height: 34, 'aria-hidden': 'true' });
    svg.appendChild(svgEl('circle', { cx: 18, cy: 18, r: 14, fill: 'none', stroke: 'currentColor', 'stroke-opacity': '0.3', 'stroke-width': '1.2' }));
    svg.appendChild(svgEl('circle', { cx: 18, cy: 18, r: 12, fill: 'currentColor', 'fill-opacity': '0.16' }));
    svg.appendChild(svgEl('circle', { cx: 18, cy: 18, r: innerR, fill: '#0e0c14', stroke: 'currentColor', 'stroke-width': '1.6' }));
    return svg;
  }

  function buildDofStrip(dofText) {
    const s = String(dofText || '').toLowerCase();
    const isShallow = /shallow|razor|thin|bokeh/.test(s);
    const isDeep = /deep|full|sharp/.test(s);
    const c1 = isDeep ? 'sharp' : (isShallow ? 'soft' : 'mid');
    const c3 = isDeep ? 'sharp' : (isShallow ? 'soft' : 'mid');
    return el('div', {}, [
      el('div', { className: 'dof-strip', 'aria-hidden': 'true' }, [
        el('span', { className: `dof-dot ${c1}` }),
        el('span', { className: 'dof-line' }),
        el('span', { className: 'dof-dot sharp' }),
        el('span', { className: 'dof-line' }),
        el('span', { className: `dof-dot ${c3}` })
      ]),
      el('div', { className: 'dof-labels' }, [
        el('span', { textContent: 'FG' }),
        el('span', { textContent: 'Focus' }),
        el('span', { textContent: 'BG' })
      ])
    ]);
  }

  function buildShotScaleSvg(scaleText) {
    const s = String(scaleText || '').toLowerCase();
    const svg = svgEl('svg', { class: 'shot-scale-svg', viewBox: '0 0 44 32', width: 42, height: 30, 'aria-hidden': 'true' });
    svg.appendChild(svgEl('rect', { x: 1, y: 1, width: 42, height: 30, rx: 5, fill: 'currentColor', 'fill-opacity': '0.07', stroke: 'currentColor', 'stroke-opacity': '0.32', 'stroke-width': '1.2' }));
    if (/extreme close|macro/.test(s)) {
      svg.appendChild(svgEl('circle', { cx: 22, cy: 17, r: 11, fill: 'currentColor', 'fill-opacity': '0.68' }));
    } else if (/close/.test(s)) {
      svg.appendChild(svgEl('circle', { cx: 22, cy: 13, r: 6.5, fill: 'currentColor', 'fill-opacity': '0.82' }));
      svg.appendChild(svgEl('path', { d: 'M10 31c1-7 5-10 12-10s11 3 12 10', fill: 'currentColor', 'fill-opacity': '0.62' }));
    } else if (/wide|long|establishing/.test(s)) {
      svg.appendChild(svgEl('circle', { cx: 22, cy: 12.5, r: 3, fill: 'currentColor', 'fill-opacity': '0.82' }));
      svg.appendChild(svgEl('rect', { x: 19, y: 16.5, width: 6, height: 9.5, rx: 2, fill: 'currentColor', 'fill-opacity': '0.62' }));
      svg.appendChild(svgEl('line', { x1: 6, y1: 26, x2: 38, y2: 26, stroke: 'currentColor', 'stroke-opacity': '0.28', 'stroke-width': '1' }));
    } else {
      // Medium / Medium Wide
      svg.appendChild(svgEl('circle', { cx: 22, cy: 11.5, r: 4.5, fill: 'currentColor', 'fill-opacity': '0.82' }));
      svg.appendChild(svgEl('path', { d: 'M14.5 31l1-11.5c0-2 2.5-3.5 6.5-3.5s6.5 1.5 6.5 3.5l1 11.5', fill: 'currentColor', 'fill-opacity': '0.62' }));
    }
    return svg;
  }

  function polarToCartesian(cx, cy, r, angleDeg) {
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  }

  function describeArcWedge(cx, cy, rInner, rOuter, startDeg, endDeg) {
    const o1 = polarToCartesian(cx, cy, rOuter, startDeg);
    const o2 = polarToCartesian(cx, cy, rOuter, endDeg);
    const i2 = polarToCartesian(cx, cy, rInner, endDeg);
    const i1 = polarToCartesian(cx, cy, rInner, startDeg);
    const large = endDeg - startDeg <= 180 ? '0' : '1';
    return [
      `M ${o1.x.toFixed(2)} ${o1.y.toFixed(2)}`,
      `A ${rOuter} ${rOuter} 0 ${large} 1 ${o2.x.toFixed(2)} ${o2.y.toFixed(2)}`,
      `L ${i2.x.toFixed(2)} ${i2.y.toFixed(2)}`,
      `A ${rInner} ${rInner} 0 ${large} 0 ${i1.x.toFixed(2)} ${i1.y.toFixed(2)}`,
      'Z'
    ].join(' ');
  }

  function setActiveColor(idx) {
    state.activeColorIdx = idx;
    document.querySelectorAll('#color-harmony-wheel .wheel-dot').forEach((dot) => {
      dot.classList.toggle('active', Number(dot.dataset.idx) === idx);
    });
    document.querySelectorAll('#frame-color-swatches .swatch-chip').forEach((chip) => {
      chip.classList.toggle('active', Number(chip.dataset.idx) === idx);
    });
    document.querySelectorAll('#frame-color-bar .color-share-seg').forEach((seg) => {
      const segIdx = Number(seg.dataset.idx);
      seg.style.opacity = idx === -1 || segIdx === idx ? '1' : '0.32';
    });
  }

  function renderColorHarmonyWheel(colors) {
    const svg = $('color-harmony-wheel');
    if (!svg) return;
    svg.innerHTML = '';

    const cx = 130;
    const cy = 130;
    const outerR = 114;
    const innerR = 92;
    const plotMaxR = 80;

    // Hue ring (72 wedges, slight overlap to prevent hairline seams)
    const ringGroup = svgEl('g');
    for (let i = 0; i < 72; i++) {
      const start = i * 5;
      const end = start + 5.6;
      const hue = start + 2.5;
      ringGroup.appendChild(svgEl('path', {
        d: describeArcWedge(cx, cy, innerR, outerR, start, end),
        fill: `hsl(${hue}, 78%, 54%)`,
        opacity: '0.88'
      }));
    }
    svg.appendChild(ringGroup);

    // Subtle inner background disc & saturation rings
    svg.appendChild(svgEl('circle', {
      cx, cy, r: innerR - 2,
      fill: 'rgba(12, 11, 18, 0.72)',
      stroke: 'rgba(255,255,255,0.08)',
      'stroke-width': 1
    }));
    for (const frac of [0.33, 0.66, 1]) {
      svg.appendChild(svgEl('circle', {
        cx, cy, r: (plotMaxR * frac).toFixed(1),
        fill: 'none',
        stroke: 'rgba(255,255,255,0.1)',
        'stroke-width': 1,
        'stroke-dasharray': frac < 1 ? '3 3' : null
      }));
    }

    // Plot extracted colors at HSL hue angle & saturation radius
    const points = colors.map((c, idx) => {
      const satNorm = Math.max(0.08, Math.min(1, c.hsl.s / 100));
      const r = satNorm * plotMaxR;
      const pt = polarToCartesian(cx, cy, r, c.hsl.h);
      return { ...c, idx, x: pt.x, y: pt.y, h: c.hsl.h };
    });

    // Harmony polygon / connecting lines
    if (points.length >= 2) {
      const sorted = [...points].sort((a, b) => a.h - b.h);
      for (const p of points) {
        svg.appendChild(svgEl('line', {
          x1: cx, y1: cy, x2: p.x.toFixed(1), y2: p.y.toFixed(1),
          stroke: 'rgba(255,255,255,0.18)',
          'stroke-width': 1
        }));
      }
      if (sorted.length >= 3) {
        const d = sorted.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ') + ' Z';
        svg.appendChild(svgEl('path', {
          d,
          fill: 'rgba(255,255,255,0.07)',
          stroke: 'rgba(255,255,255,0.58)',
          'stroke-width': 1.5,
          'stroke-linejoin': 'round'
        }));
      } else {
        svg.appendChild(svgEl('line', {
          x1: sorted[0].x.toFixed(1), y1: sorted[0].y.toFixed(1),
          x2: sorted[1].x.toFixed(1), y2: sorted[1].y.toFixed(1),
          stroke: 'rgba(255,255,255,0.65)',
          'stroke-width': 1.8
        }));
      }
    }

    // Center hub
    svg.appendChild(svgEl('circle', {
      cx, cy, r: 3.2,
      fill: 'rgba(255,255,255,0.55)'
    }));

    // Interactive plotted color dots
    for (const p of points) {
      const radius = Math.max(7.5, Math.min(13.5, 6.5 + Math.sqrt(p.percentage) * 1.1));
      const dot = svgEl('circle', {
        cx: p.x.toFixed(1),
        cy: p.y.toFixed(1),
        r: radius.toFixed(1),
        fill: p.hex,
        stroke: '#ffffff',
        'stroke-width': 2,
        class: 'wheel-dot',
        'data-idx': String(p.idx),
        role: 'button',
        tabindex: '0',
        'aria-label': `${p.name} ${p.hex}`
      });
      const title = svgEl('title');
      title.textContent = `${p.name} (${p.hex} · ${p.percentage}%)`;
      dot.appendChild(title);

      dot.addEventListener('mouseenter', () => setActiveColor(p.idx));
      dot.addEventListener('mouseleave', () => setActiveColor(-1));
      dot.addEventListener('focus', () => setActiveColor(p.idx));
      dot.addEventListener('blur', () => setActiveColor(-1));
      dot.addEventListener('click', async () => {
        const ok = await copyText(p.hex);
        if (ok) toast(`Copied ${p.hex} (${p.name})`, 'info');
      });
      svg.appendChild(dot);
    }
  }

  function renderColorShareAndSwatches(colors) {
    const bar = $('frame-color-bar');
    const wrap = $('frame-color-swatches');
    if (bar) {
      bar.innerHTML = '';
      const total = colors.reduce((acc, c) => acc + c.percentage, 0) || 100;
      colors.forEach((c, idx) => {
        const seg = el('div', {
          className: 'color-share-seg',
          dataset: { idx },
          title: `${c.name} ${c.hex} (${c.percentage}%)`,
          style: {
            width: `${(c.percentage / total) * 100}%`,
            background: c.hex
          }
        });
        seg.addEventListener('mouseenter', () => setActiveColor(idx));
        seg.addEventListener('mouseleave', () => setActiveColor(-1));
        bar.appendChild(seg);
      });
    }

    if (wrap) {
      wrap.innerHTML = '';
      colors.forEach((c, idx) => {
        const chip = el('button', {
          type: 'button',
          className: 'swatch-chip',
          dataset: { idx },
          title: `Click to copy ${c.hex}`,
          onMouseenter: () => setActiveColor(idx),
          onMouseleave: () => setActiveColor(-1),
          onFocus: () => setActiveColor(idx),
          onBlur: () => setActiveColor(-1),
          onClick: async () => {
            const ok = await copyText(c.hex);
            if (ok) toast(`Copied ${c.hex} (${c.name})`, 'info');
          }
        }, [
          el('span', { className: 'swatch-dot', style: { background: c.hex } }),
          el('span', { className: 'swatch-meta' }, [
            el('span', { className: 'swatch-name', textContent: c.name }),
            el('span', { className: 'swatch-sub', textContent: `${c.hex} · ${c.percentage}% · ${c.role}` })
          ])
        ]);
        wrap.appendChild(chip);
      });
    }
  }

  // ---- Section 2: Narrative Rendering & Spoiler Shield ----

  function loadSpoilerPref() {
    try {
      state.spoilerShield = localStorage.getItem(SPOILER_STORAGE_KEY) === '1';
    } catch {
      state.spoilerShield = false;
    }
    syncSpoilerButtonUI();
  }

  function syncSpoilerButtonUI() {
    const btn = $('frame-spoiler-toggle');
    const lbl = $('frame-spoiler-label');
    if (btn) {
      btn.classList.toggle('active', state.spoilerShield);
      btn.setAttribute('aria-pressed', String(state.spoilerShield));
    }
    if (lbl) {
      lbl.textContent = state.spoilerShield ? 'Spoiler Shield On' : 'Spoiler Shield';
    }
  }

  function toggleSpoilerShield() {
    state.spoilerShield = !state.spoilerShield;
    state.revealedSpoilers.clear();
    try {
      localStorage.setItem(SPOILER_STORAGE_KEY, state.spoilerShield ? '1' : '0');
    } catch {
      // ignore
    }
    syncSpoilerButtonUI();
    applySpoilerMaskToDOM();
  }

  function applySpoilerMaskToDOM() {
    document.querySelectorAll('[data-spoiler="1"]').forEach((node) => {
      const key = node.dataset.spoilerKey || '';
      if (state.spoilerShield) {
        node.classList.add('spoiler-blurred');
        node.classList.toggle('revealed', state.revealedSpoilers.has(key));
      } else {
        node.classList.remove('spoiler-blurred', 'revealed');
      }
    });
  }

  function bindSpoilerElement(node, key) {
    node.dataset.spoiler = '1';
    node.dataset.spoilerKey = key;
    if (state.spoilerShield) {
      node.classList.add('spoiler-blurred');
      if (state.revealedSpoilers.has(key)) node.classList.add('revealed');
    }
    node.addEventListener('click', (e) => {
      if (!state.spoilerShield) return;
      e.stopPropagation();
      if (state.revealedSpoilers.has(key)) {
        state.revealedSpoilers.delete(key);
        node.classList.remove('revealed');
      } else {
        state.revealedSpoilers.add(key);
        node.classList.add('revealed');
      }
    });
  }

  function renderNarrativeSection(narrative) {
    if (!narrative) return;
    $('frames-results')?.classList.remove('hidden');
    $('frame-narrative-error')?.classList.add('hidden');
    $('frame-narrative-content')?.classList.remove('hidden');

    const metaParts = [];
    if (narrative.identifiedTitle && narrative.identifiedTitle.toLowerCase() !== 'unknown') {
      metaParts.push([narrative.identifiedTitle, narrative.identifiedYear ? `(${narrative.identifiedYear})` : ''].filter(Boolean).join(' '));
    }
    if (narrative.episodeOrTimestamp) metaParts.push(narrative.episodeOrTimestamp);
    const metaEl = $('frame-narrative-meta');
    if (metaEl) metaEl.textContent = metaParts.join(' · ');

    const pacingPill = $('frame-pacing-pill');
    if (pacingPill) {
      pacingPill.textContent = narrative.pacingLabel || '';
      pacingPill.classList.toggle('hidden', !narrative.pacingLabel);
    }

    const tonePill = $('frame-tone-pill');
    if (tonePill) {
      tonePill.textContent = narrative.emotionalTone || '';
      tonePill.classList.toggle('hidden', !narrative.emotionalTone);
    }

    const contextEl = $('frame-scene-context');
    if (contextEl) contextEl.textContent = narrative.sceneContext || '';

    const sigEl = $('frame-significance');
    if (sigEl) {
      sigEl.textContent = narrative.narrativeSignificance || '';
      sigEl.classList.toggle('hidden', !narrative.narrativeSignificance);
    }

    const spoilerBox = $('frame-spoiler-box');
    const spoilerText = $('frame-spoiler-text');
    if (spoilerBox && spoilerText) {
      if (narrative.spoilerText) {
        spoilerText.textContent = narrative.spoilerText;
        // Clone to remove stale click handlers
        const freshText = spoilerText.cloneNode(true);
        spoilerText.replaceWith(freshText);
        bindSpoilerElement(freshText, 'main-spoiler');
        spoilerBox.classList.remove('hidden');
      } else {
        spoilerText.textContent = '';
        spoilerBox.classList.add('hidden');
      }
    }

    const takeaway = $('frame-takeaway-line');
    if (takeaway) takeaway.textContent = narrative.plainEnglishTakeaway || '';

    const posBadge = $('frame-pos-badge');
    const beats = Array.isArray(narrative.storyBeats) ? narrative.storyBeats : [];
    const curve = Array.isArray(narrative.tensionCurve) ? narrative.tensionCurve : [];
    const chars = Array.isArray(narrative.characters) ? narrative.characters : [];
    const isUnverified = Boolean(narrative.unverified)
      || !narrative.identifiedTitle
      || /^(unknown|unidentified)$/i.test(String(narrative.identifiedTitle).trim());

    const curvePanel = posBadge?.closest('.panel');
    const charsPanel = $('frame-characters-list')?.closest('.panel');
    const citationsPanel = $('frame-citations-list')?.closest('.panel');

    if (isUnverified || (!beats.length && !curve.length)) {
      if (posBadge) posBadge.classList.add('hidden');
      if (curvePanel) curvePanel.classList.add('hidden');
    } else {
      const posPct = Math.round(Math.max(0, Math.min(100, Number(narrative.currentFramePositionPct ?? 50))));
      if (posBadge) {
        posBadge.textContent = `This frame · ~${posPct}% through`;
        posBadge.classList.remove('hidden');
      }
      if (curvePanel) curvePanel.classList.remove('hidden');
      renderTensionCurve(curve, beats, posPct);
      renderStoryBeats(beats);
    }

    if (charsPanel) charsPanel.classList.toggle('hidden', isUnverified || !chars.length);
    if (!isUnverified && chars.length) renderCharacters(chars);

    const cites = Array.isArray(narrative.citations) ? narrative.citations : [];
    const queries = Array.isArray(narrative.searchQueries) ? narrative.searchQueries : [];
    if (citationsPanel) citationsPanel.classList.toggle('hidden', !cites.length && !queries.length);
    if (cites.length || queries.length) renderCitations(cites, queries);

    updateOpenTitleButton();
    applySpoilerMaskToDOM();
  }

  // ---- Interactive SVG Tension & Pacing Curve ----

  function buildSmoothBezierPath(points, minY, maxY) {
    if (!points.length) return '';
    if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i - 1] || points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2] || p2;

      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = Math.max(minY, Math.min(maxY, p1.y + (p2.y - p0.y) / 6));
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = Math.max(minY, Math.min(maxY, p2.y - (p3.y - p1.y) / 6));

      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
  }

  function interpolateTension(pts, pct) {
    if (!pts.length) return 50;
    if (pct <= pts[0].positionPct) return pts[0].tension;
    if (pct >= pts[pts.length - 1].positionPct) return pts[pts.length - 1].tension;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (pct >= a.positionPct && pct <= b.positionPct) {
        const span = b.positionPct - a.positionPct || 1;
        const t = (pct - a.positionPct) / span;
        return a.tension + (b.tension - a.tension) * t;
      }
    }
    return 50;
  }

  function showCurveTooltip(svgX, svgY, beat) {
    const tip = $('curve-tooltip');
    if (!tip || !beat) return;
    const isHiddenSpoiler = state.spoilerShield && beat.isSpoiler && !state.revealedSpoilers.has(`beat-${beat._idx}`);
    tip.innerHTML = '';
    if (isHiddenSpoiler) {
      tip.appendChild(el('strong', { textContent: `Spoiler Beat · ${beat.positionPct}%` }));
      tip.appendChild(el('div', {
        style: { color: 'var(--text-muted)', marginTop: '2px' },
        textContent: 'Hidden by Spoiler Shield'
      }));
    } else {
      tip.appendChild(el('strong', { textContent: `${beat.label} · ${beat.positionPct}%` }));
      if (beat.description) {
        tip.appendChild(el('div', {
          style: { color: 'var(--text-muted)', marginTop: '3px', lineHeight: '1.35' },
          textContent: beat.description
        }));
      }
    }

    const leftPct = Math.max(16, Math.min(84, (svgX / 760) * 100));
    const topPct = Math.max(18, Math.min(88, (svgY / 230) * 100));
    tip.style.left = `${leftPct.toFixed(1)}%`;
    tip.style.top = `${topPct.toFixed(1)}%`;
    tip.classList.remove('hidden');
  }

  function hideCurveTooltip() {
    $('curve-tooltip')?.classList.add('hidden');
  }

  function setActiveBeat(idx, beatObj, coords) {
    state.activeBeatIdx = idx;
    document.querySelectorAll('#tension-curve-svg .curve-beat-dot').forEach((dot) => {
      const active = Number(dot.dataset.idx) === idx;
      dot.setAttribute('r', active ? '7.5' : (dot.dataset.current === '1' ? '6.5' : '5'));
      dot.setAttribute('stroke-width', active ? '3' : '2');
    });
    document.querySelectorAll('#frame-story-beats .beat-item').forEach((card) => {
      const active = Number(card.dataset.beatIdx) === idx;
      card.style.borderColor = active ? 'var(--theme-primary)' : '';
      card.style.transform = active ? 'translateY(-1px)' : '';
    });
    if (idx >= 0 && beatObj && coords) {
      showCurveTooltip(coords.x, coords.y, { ...beatObj, _idx: idx });
    } else {
      hideCurveTooltip();
    }
  }

  let _lastBeatCoords = [];

  function renderTensionCurve(rawCurve, rawBeats, currentPct) {
    const svg = $('tension-curve-svg');
    if (!svg) return;
    svg.innerHTML = '';
    _lastBeatCoords = [];

    const W = 760;
    const H = 230;
    const padL = 46;
    const padR = 24;
    const padT = 26;
    const padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const baselineY = padT + plotH;

    const toX = (pct) => padL + (Math.max(0, Math.min(100, pct)) / 100) * plotW;
    const toY = (val) => padT + (1 - Math.max(0, Math.min(100, val)) / 100) * plotH;

    let series = rawCurve.length >= 2
      ? rawCurve
      : rawBeats.map((b) => ({ positionPct: b.positionPct, tension: b.tension, phase: '', label: b.label }));

    if (!series.length) {
      const txt = svgEl('text', {
        x: W / 2, y: H / 2,
        'text-anchor': 'middle',
        fill: 'rgba(255,255,255,0.45)',
        'font-size': '13',
        'font-family': 'Inter, sans-serif'
      });
      txt.textContent = 'No pacing curve available for this frame.';
      svg.appendChild(txt);
      return;
    }

    // Defs for gradient fill & stroke
    const defs = svgEl('defs');
    const areaGrad = svgEl('linearGradient', { id: 'sfCurveAreaGrad', x1: '0', y1: '0', x2: '0', y2: '1' });
    areaGrad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': 'var(--theme-primary)', 'stop-opacity': '0.38' }));
    areaGrad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': 'var(--theme-primary)', 'stop-opacity': '0.02' }));
    defs.appendChild(areaGrad);

    const lineGrad = svgEl('linearGradient', { id: 'sfCurveLineGrad', x1: '0', y1: '0', x2: '1', y2: '0' });
    lineGrad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': 'var(--theme-primary)' }));
    lineGrad.appendChild(svgEl('stop', { offset: '65%', 'stop-color': 'var(--theme-secondary)' }));
    lineGrad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': 'var(--theme-primary)' }));
    defs.appendChild(lineGrad);
    svg.appendChild(defs);

    // Faint horizontal guide lines
    const guides = [
      { v: 20, label: 'Low' },
      { v: 55, label: 'Mid' },
      { v: 88, label: 'Peak' }
    ];
    for (const g of guides) {
      const y = toY(g.v);
      svg.appendChild(svgEl('line', {
        x1: padL, y1: y.toFixed(1), x2: W - padR, y2: y.toFixed(1),
        stroke: 'rgba(255,255,255,0.09)',
        'stroke-width': 1,
        'stroke-dasharray': '3 5'
      }));
      const lbl = svgEl('text', {
        x: padL - 10, y: (y + 3.5).toFixed(1),
        'text-anchor': 'end',
        fill: 'rgba(255,255,255,0.42)',
        'font-size': '10.5',
        'font-family': 'JetBrains Mono, monospace'
      });
      lbl.textContent = g.label;
      svg.appendChild(lbl);
    }

    // Act markers
    const acts = [
      { label: 'Setup', start: 0, end: 28 },
      { label: 'Confrontation', start: 28, end: 76 },
      { label: 'Resolution', start: 76, end: 100 }
    ];
    for (const act of acts) {
      if (act.start > 0) {
        const dx = toX(act.start);
        svg.appendChild(svgEl('line', {
          x1: dx.toFixed(1), y1: padT, x2: dx.toFixed(1), y2: baselineY,
          stroke: 'rgba(255,255,255,0.08)',
          'stroke-width': 1
        }));
      }
      const midX = toX((act.start + act.end) / 2);
      const t = svgEl('text', {
        x: midX.toFixed(1), y: H - 14,
        'text-anchor': 'middle',
        fill: 'rgba(255,255,255,0.45)',
        'font-size': '11',
        'font-weight': '600',
        'font-family': 'Inter, sans-serif'
      });
      t.textContent = act.label;
      svg.appendChild(t);
    }

    // Baseline axis
    svg.appendChild(svgEl('line', {
      x1: padL, y1: baselineY, x2: W - padR, y2: baselineY,
      stroke: 'rgba(255,255,255,0.16)',
      'stroke-width': 1
    }));

    // Smooth curve & area fill
    const pts = series.map((p) => ({ x: toX(p.positionPct), y: toY(p.tension) }));
    const linePath = buildSmoothBezierPath(pts, padT, baselineY);
    const areaPath = `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${baselineY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${baselineY.toFixed(1)} Z`;

    svg.appendChild(svgEl('path', { d: areaPath, fill: 'url(#sfCurveAreaGrad)' }));
    svg.appendChild(svgEl('path', {
      d: linePath,
      fill: 'none',
      stroke: 'url(#sfCurveLineGrad)',
      'stroke-width': 2.8,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    }));

    // Current frame vertical dashed highlight line + pulsing marker dot
    const curX = toX(currentPct);
    const curY = toY(interpolateTension(series, currentPct));
    svg.appendChild(svgEl('line', {
      x1: curX.toFixed(1), y1: padT - 4, x2: curX.toFixed(1), y2: baselineY,
      stroke: 'var(--theme-secondary)',
      'stroke-width': 1.6,
      'stroke-dasharray': '4 4',
      opacity: '0.88'
    }));

    const tagText = svgEl('text', {
      x: Math.max(padL + 24, Math.min(W - padR - 24, curX)).toFixed(1),
      y: padT - 10,
      'text-anchor': 'middle',
      fill: 'var(--theme-secondary)',
      'font-size': '10',
      'font-weight': '700',
      'font-family': 'JetBrains Mono, monospace'
    });
    tagText.textContent = 'THIS FRAME';
    svg.appendChild(tagText);

    // Pulsing halo ring
    const pulse = svgEl('circle', {
      cx: curX.toFixed(1),
      cy: curY.toFixed(1),
      r: '8',
      fill: 'none',
      stroke: 'var(--theme-secondary)',
      'stroke-width': '2',
      opacity: '0.7'
    });
    pulse.appendChild(svgEl('animate', {
      attributeName: 'r', values: '6;16;6', dur: '2.2s', repeatCount: 'indefinite'
    }));
    pulse.appendChild(svgEl('animate', {
      attributeName: 'opacity', values: '0.78;0;0.78', dur: '2.2s', repeatCount: 'indefinite'
    }));
    svg.appendChild(pulse);

    svg.appendChild(svgEl('circle', {
      cx: curX.toFixed(1),
      cy: curY.toFixed(1),
      r: '5.5',
      fill: 'var(--theme-secondary)',
      stroke: '#0d0c12',
      'stroke-width': 2
    }));

    // Interactive story beat dots
    rawBeats.forEach((beat, idx) => {
      const bx = toX(beat.positionPct);
      const by = toY(beat.tension != null ? beat.tension : interpolateTension(series, beat.positionPct));
      _lastBeatCoords[idx] = { x: bx, y: by };

      const dot = svgEl('circle', {
        cx: bx.toFixed(1),
        cy: by.toFixed(1),
        r: beat.isCurrentFrame ? '6.5' : '5',
        fill: beat.isCurrentFrame ? 'var(--theme-secondary)' : '#0f0e16',
        stroke: beat.isCurrentFrame ? '#ffffff' : 'var(--theme-primary)',
        'stroke-width': '2',
        class: 'curve-beat-dot',
        'data-idx': String(idx),
        'data-current': beat.isCurrentFrame ? '1' : '0',
        style: 'cursor: pointer; transition: r 140ms ease, stroke-width 140ms ease;'
      });
      dot.addEventListener('mouseenter', () => setActiveBeat(idx, beat, { x: bx, y: by }));
      dot.addEventListener('mouseleave', () => setActiveBeat(-1));
      dot.addEventListener('click', () => {
        const card = document.querySelector(`#frame-story-beats .beat-item[data-beat-idx="${idx}"]`);
        if (card) {
          card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
        setActiveBeat(idx, beat, { x: bx, y: by });
      });
      svg.appendChild(dot);
    });
  }

  function renderStoryBeats(beats) {
    const wrap = $('frame-story-beats');
    if (!wrap) return;
    wrap.innerHTML = '';
    wrap.classList.toggle('hidden', !beats.length);

    beats.forEach((beat, idx) => {
      const card = el('div', {
        className: `beat-item${beat.isCurrentFrame ? ' current' : ''}`,
        dataset: { beatIdx: idx },
        onMouseenter: () => setActiveBeat(idx, beat, _lastBeatCoords[idx]),
        onMouseleave: () => setActiveBeat(-1)
      }, [
        el('div', { className: 'beat-item-head' }, [
          el('span', { className: 'beat-title', textContent: beat.isCurrentFrame ? `${beat.label} • Here` : beat.label }),
          el('span', { className: 'beat-pct', textContent: `${beat.positionPct}%` })
        ]),
        el('p', { className: 'beat-desc', textContent: beat.description || '' })
      ]);

      if (beat.isSpoiler) {
        bindSpoilerElement(card, `beat-${idx}`);
      }
      wrap.appendChild(card);
    });
  }

  function renderCharacters(characters) {
    const wrap = $('frame-characters-list');
    if (!wrap) return;
    wrap.innerHTML = '';
    if (!Array.isArray(characters) || !characters.length) {
      wrap.appendChild(el('p', {
        className: 'beat-desc',
        textContent: 'No specific characters identified in this frame.'
      }));
      return;
    }

    characters.forEach((ch, idx) => {
      const roleEl = el('p', { className: 'char-role', textContent: ch.roleInScene || '' });
      const arcEl = ch.arcNote ? el('span', { className: 'char-arc', textContent: ch.arcNote }) : null;

      if (ch.isSpoiler) {
        bindSpoilerElement(roleEl, `char-role-${idx}`);
        if (arcEl) bindSpoilerElement(arcEl, `char-arc-${idx}`);
      }

      const card = el('div', { className: 'char-card' }, [
        el('div', { className: 'char-name', textContent: ch.name || 'Unknown' }),
        ch.actor ? el('div', { className: 'char-actor', textContent: ch.actor }) : null,
        roleEl,
        arcEl
      ]);
      wrap.appendChild(card);
    });
  }

  function renderCitations(citations, queries) {
    const list = $('frame-citations-list');
    const qWrap = $('frame-queries-wrap');
    if (list) {
      list.innerHTML = '';
      const valid = Array.isArray(citations)
        ? citations.filter((c) => safeHttpUrl(c?.url))
        : [];
      if (!valid.length) {
        list.appendChild(el('p', {
          className: 'beat-desc',
          textContent: 'No external grounding links returned for this lookup.'
        }));
      } else {
        for (const c of valid) {
          const href = safeHttpUrl(c.url);
          list.appendChild(el('a', {
            className: 'citation-link',
            href,
            target: '_blank',
            rel: 'noopener noreferrer'
          }, [
            el('span', { className: 'citation-title', textContent: c.title || c.source || 'Source' }),
            el('span', { className: 'citation-host', textContent: c.source || href })
          ]));
        }
      }
    }

    if (qWrap) {
      qWrap.innerHTML = '';
      const qs = Array.isArray(queries) ? queries.filter(Boolean) : [];
      qWrap.classList.toggle('hidden', !qs.length);
      for (const q of qs) {
        qWrap.appendChild(el('span', { className: 'query-chip', textContent: q }));
      }
    }
  }

  // ---- Saved Analyses History ----

  async function loadHistory() {
    try {
      const res = await fetch(apiUrl('/api/frames'));
      if (!res.ok) return;
      const data = await res.json();
      state.historyItems = Array.isArray(data.items) ? data.items : [];
      renderHistory();
    } catch {
      // silent
    }
  }

  async function saveCurrentAnalysis({ silent = false } = {}) {
    if (!state.visual) return;
    const title = state.linkedTitle?.title
      || state.narrative?.identifiedTitle
      || state.visual?.detectedTitle
      || ($('frame-title-input')?.value || '').trim()
      || 'Untitled Frame';
    const year = state.linkedTitle?.year || state.narrative?.identifiedYear || state.visual?.detectedYear || '';
    const type = state.linkedTitle?.type || state.narrative?.identifiedType || state.visual?.detectedType || '';

    const payload = {
      id: state.currentAnalysisId || undefined,
      imdbId: state.linkedTitle?.imdbId || null,
      title,
      year,
      type,
      thumbnail: state.thumbnail || '',
      visual: state.visual,
      narrative: state.narrative
    };

    try {
      const res = await fetch(apiUrl('/api/frames'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        if (!silent) toast('Could not save analysis.', 'error');
        return;
      }
      const data = await res.json();
      if (data.item) {
        state.currentAnalysisId = data.item.id;
        state.historyItems = [
          data.item,
          ...state.historyItems.filter((it) => it.id !== data.item.id)
        ];
        renderHistory();
        if (!silent) toast('Saved to Recent Analyses.', 'info');
      }
    } catch {
      if (!silent) toast('Could not save analysis.', 'error');
    }
  }

  async function deleteHistoryItem(id) {
    try {
      const res = await fetch(apiUrl(`/api/frames/${encodeURIComponent(id)}`), { method: 'DELETE' });
      if (!res.ok) {
        toast('Could not delete analysis.', 'error');
        return;
      }
      state.historyItems = state.historyItems.filter((it) => it.id !== id);
      if (state.currentAnalysisId === id) state.currentAnalysisId = null;
      renderHistory();
    } catch {
      toast('Could not delete analysis.', 'error');
    }
  }

  function restoreHistoryItem(item) {
    abortActiveAnalysis();
    state.currentAnalysisId = item.id;
    state.visual = item.visual || null;
    state.narrative = item.narrative || null;
    state.thumbnail = item.thumbnail || '';
    state.imageBase64 = ''; // restored items don't hold full-res base64
    state.revealedSpoilers.clear();

    if (item.imdbId) {
      state.linkedTitle = {
        imdbId: item.imdbId,
        title: item.title || '',
        year: item.year || '',
        type: item.type || 'movie',
        director: ''
      };
    } else {
      state.linkedTitle = null;
    }

    const input = $('frame-title-input');
    if (input) input.value = item.title && item.title !== 'Untitled Frame' ? item.title : '';
    renderLinkedTitle();

    if (item.thumbnail && item.thumbnail.startsWith('data:image/')) {
      state.previewUrl = item.thumbnail;
      showImagePreview(item.thumbnail);
    } else {
      state.previewUrl = '';
      $('frame-dropzone')?.classList.remove('has-image');
      $('frame-preview-wrap')?.classList.add('hidden');
      $('frame-drop-empty')?.classList.remove('hidden');
    }

    updateAnalyzeButtonState();
    setProgressNote('');
    $('frame-visual-loading')?.classList.add('hidden');
    $('frame-narrative-loading')?.classList.add('hidden');
    $('frame-narrative-error')?.classList.add('hidden');

    if (state.visual) {
      renderVisualSection(state.visual);
      applyVisualTheme(state.visual);
      renderCompositionOverlay();
      $('frame-save-btn')?.classList.remove('hidden');
    } else {
      $('frame-visual-content')?.classList.add('hidden');
    }

    if (state.narrative) {
      renderNarrativeSection(state.narrative);
    } else {
      $('frame-narrative-content')?.classList.add('hidden');
    }

    $('frames-results')?.classList.toggle('hidden', !state.visual && !state.narrative);
    $('frames-results')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderHistory() {
    const section = $('frame-history-section');
    const count = $('frame-history-count');
    const grid = $('frame-history-grid');
    if (!section || !grid) return;

    grid.innerHTML = '';
    if (!state.historyItems.length) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    if (count) {
      count.textContent = `${state.historyItems.length} saved`;
    }

    for (const item of state.historyItems) {
      const thumb = item.thumbnail && item.thumbnail.startsWith('data:image/')
        ? el('img', { className: 'frame-history-thumb', src: item.thumbnail, alt: item.title || 'Frame thumbnail' })
        : el('div', { className: 'frame-history-thumb' });

      const subParts = [];
      if (item.year) subParts.push(item.year);
      if (item.visual?.colorHarmony?.type) subParts.push(item.visual.colorHarmony.type);
      const rel = formatRelativeDate(item.createdAt);
      if (rel) subParts.push(rel);

      const delBtn = el('button', {
        type: 'button',
        className: 'frame-history-del',
        title: 'Delete analysis',
        'aria-label': `Delete ${item.title || 'analysis'}`,
        onClick: (e) => {
          e.stopPropagation();
          deleteHistoryItem(item.id);
        }
      });
      delBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M18 6L6 18M6 6l12 12"/></svg>';

      const card = el('div', {
        className: 'frame-history-card',
        role: 'button',
        tabindex: '0',
        onClick: () => restoreHistoryItem(item),
        onKeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            restoreHistoryItem(item);
          }
        }
      }, [
        thumb,
        el('div', { className: 'frame-history-meta' }, [
          el('div', { className: 'frame-history-title', textContent: item.title || 'Untitled Frame' }),
          el('div', { className: 'frame-history-sub', textContent: subParts.join(' · ') })
        ]),
        delBtn
      ]);
      grid.appendChild(card);
    }
  }

  // ---- Navigation & Lifecycle ----

  function isStageVisible() {
    const stage = $('frames-stage');
    return Boolean(stage && !stage.classList.contains('hidden'));
  }

  function onOpen() {
    fetchConfig();
    loadHistory();
    renderCompositionOverlay();
    if (state.visual) applyVisualTheme(state.visual);
  }

  function open(prefill) {
    if (prefill && typeof prefill === 'object') {
      state.linkedTitle = prefill.imdbId || prefill.title
        ? {
          imdbId: prefill.imdbId || '',
          title: prefill.title || '',
          year: prefill.year || '',
          type: prefill.type || 'movie',
          director: prefill.director || ''
        }
        : null;
      const input = $('frame-title-input');
      if (input) input.value = state.linkedTitle?.title || '';
      renderLinkedTitle();
    }

    if (location.hash === '#frames') {
      onOpen();
    } else {
      location.hash = '#frames';
    }
  }

  function init(opts = {}) {
    if (state.initialized) return;
    state.initialized = true;
    state.applyThemeVars = typeof opts.applyThemeVars === 'function' ? opts.applyThemeVars : null;

    loadSpoilerPref();

    // Dropzone & file input
    const dropzone = $('frame-dropzone');
    const fileInput = $('frame-file-input');

    dropzone?.addEventListener('click', (e) => {
      if (e.target.closest('#frame-clear-img-btn')) return;
      if (dropzone.classList.contains('has-image') && state.previewUrl) return;
      fileInput?.click();
    });
    dropzone?.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && !dropzone.classList.contains('has-image')) {
        e.preventDefault();
        fileInput?.click();
      }
    });
    fileInput?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) ingestImageFile(file);
    });

    ['dragenter', 'dragover'].forEach((evt) => {
      dropzone?.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.add('dragover');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      dropzone?.addEventListener(evt, (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('dragover');
      });
    });
    dropzone?.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) ingestImageFile(file);
    });

    $('frame-clear-img-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      clearImage();
    });

    // Silent clipboard image paste when Frame Analyzer stage is visible
    document.addEventListener('paste', (e) => {
      if (!isStageVisible()) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            ingestImageFile(file);
            toast('Screenshot pasted from clipboard.', 'info');
            return;
          }
        }
      }
    });

    // Title autocomplete
    const titleInput = $('frame-title-input');
    titleInput?.addEventListener('input', (e) => handleTitleInput(e.target.value));
    titleInput?.addEventListener('focus', (e) => {
      if ((e.target.value || '').trim().length >= 2 && !state.linkedTitle) {
        handleTitleInput(e.target.value);
      }
    });
    $('frame-title-clear')?.addEventListener('click', () => {
      if (titleInput) titleInput.value = '';
      state.linkedTitle = null;
      closeTitleDropdown();
      renderLinkedTitle();
      titleInput?.focus();
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#frame-title-wrap')) {
        closeTitleDropdown();
      }
    });

    // Composition overlay toggles
    // Collapsible sections (01 Visual Breakdown & 02 Narrative Context)
    document.querySelectorAll('.collapsible-head[data-collapse-target]').forEach((head) => {
      const toggle = (e) => {
        if (e.target.closest('button, a, select, input')) return;
        const target = head.dataset.collapseTarget;
        const body = $(`frame-${target}-body`);
        if (!body) return;
        const expanded = head.getAttribute('aria-expanded') !== 'false';
        head.setAttribute('aria-expanded', expanded ? 'false' : 'true');
        body.classList.toggle('collapsed', expanded);
      };
      head.addEventListener('click', toggle);
      head.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle(e);
        }
      });
    });

    const thinkBtn = $('frame-thinking-btn');
    if (thinkBtn) {
      const syncThinkBtn = (lvl) => {
        thinkBtn.textContent = THINKING_LABELS[lvl] || 'Low';
        thinkBtn.classList.toggle('is-medium', lvl === 'medium');
        thinkBtn.classList.toggle('is-high', lvl === 'high');
      };
      let curThink = getStoredThinkingLevel();
      syncThinkBtn(curThink);
      thinkBtn.addEventListener('click', () => {
        curThink = THINKING_LEVELS[(THINKING_LEVELS.indexOf(curThink) + 1) % THINKING_LEVELS.length];
        try { localStorage.setItem('sf_frame_thinking_level', curThink); } catch { /* ignore */ }
        syncThinkBtn(curThink);
      });
    }

    $('frame-model-select')?.addEventListener('change', (e) => {
      const nextModel = e.target.value;
      if (!nextModel) return;
      setStoredModelOverride(nextModel);
      if (state.config) state.config.model = nextModel;
      const modalSel = $('cfg-gemini-model');
      if (modalSel) modalSel.value = nextModel;
      window.showToast?.(`Switched model to ${e.target.options[e.target.selectedIndex]?.text || nextModel}`);
    });

    // Analyze & Save
    $('frame-analyze-btn')?.addEventListener('click', () => runAnalysis());
    $('frame-save-btn')?.addEventListener('click', () => saveCurrentAnalysis({ silent: false }));

    // Open settings from status chip
    $('frames-open-settings-btn')?.addEventListener('click', () => {
      $('open-sync-btn')?.click();
    });

    // Spoiler shield toggle
    $('frame-spoiler-toggle')?.addEventListener('click', toggleSpoilerShield);

    // Open linked title inside CineSpace
    $('frame-open-title-btn')?.addEventListener('click', () => {
      const id = state.linkedTitle?.imdbId;
      if (!id) return;
      const type = state.linkedTitle.type === 'series' ? 'series' : 'movie';
      location.hash = `#${encodeURIComponent(type)}/${encodeURIComponent(id)}`;
    });

    // Keep overlay aligned on window resize
    window.addEventListener('resize', () => {
      if (isStageVisible() && state.previewUrl) {
        renderCompositionOverlay();
      }
    });

    updateAnalyzeButtonState();
    if (isStageVisible()) {
      onOpen();
    }
  }

  window.ShowFrames = {
    init,
    open,
    onOpen,
    loadSettingsIntoModal,
    saveSettingsFromModal
  };
})();
