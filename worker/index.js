// CineSpace Cloudflare Worker Proxy
// Holds GEMINI_API_KEY and GITHUB_TOKEN strictly as Worker secrets
// (`wrangler secret put GEMINI_API_KEY`, `wrangler secret put GITHUB_TOKEN`).
// Never commit real secrets to git or wrangler.toml, and never leak them in logs/responses.

import { hasGithubDb, readJsonFile, updateJsonFile } from './lib/github_db.js';
import {
  searchTitles,
  getTitleCore,
  enrichTitleDetails,
  getSeriesSeasonReviews,
  handleImageProxy
} from './lib/metadata.js';
import {
  getLanguages,
  searchSubtitles,
  searchSubtitlesStream,
  previewSubtitle,
  downloadSubtitlePayload
} from './subtitles/service.js';

const AVAILABLE_MODELS = [
  { id: 'gemini-helium', label: 'Gemini Helium (Fast, default)' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Frontier balanced)' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Deepest reasoning)' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Workhorse)' }
];

const DEFAULT_MODEL = 'gemini-helium';
const DEFAULT_DECISION_MODEL = 'gemini-decision-2';
const DECISION_CONFIDENCE_THRESHOLD = 0.0;
const WATCHLIST_FILE = 'watchlist.json';
const HISTORY_FILE = 'history.json';
const FRAMES_FILE = 'frames.json';
const MAX_HISTORY_ITEMS = 20;
const MAX_SAVED_FRAMES = 40;
const MAX_THUMBNAIL_CHARS = 280000;

const RATE_LIMITS = {
  gemini: { windowMs: 10 * 60 * 1000, max: 20 },
  write: { windowMs: 10 * 60 * 1000, max: 60 },
  read: { windowMs: 10 * 60 * 1000, max: 180 }
};
const rateBuckets = new Map();

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const configured = String(env?.ALLOWED_ORIGIN || 'https://akshitt.github.io').trim();
  const allowed =
    !origin ||
    origin === configured ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

  return {
    'Access-Control-Allow-Origin': allowed ? (origin || configured) : configured,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    Vary: 'Origin'
  };
}

function redactSecrets(message, env) {
  let out = String(message || 'Internal error');
  for (const raw of [env?.GEMINI_API_KEY, env?.GITHUB_TOKEN]) {
    const secret = String(raw || '').trim();
    if (secret) out = out.split(secret).join('[redacted]');
  }
  return out;
}

function jsonResponse(payload, status, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders
    }
  });
}

async function readJsonBody(request) {
  const text = await request.text();
  if (!text || !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON request body.');
    err.statusCode = 400;
    throw err;
  }
}

function checkRateLimit(request, bucketName) {
  const cfg = RATE_LIMITS[bucketName] || RATE_LIMITS.read;
  const ip = request.headers.get('CF-Connecting-IP') || 'anon';
  const key = `${bucketName}:${ip}`;
  const now = Date.now();

  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets) {
      if (now > v.resetAt) rateBuckets.delete(k);
    }
  }

  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + cfg.windowMs });
    return true;
  }
  if (entry.count >= cfg.max) return false;
  entry.count += 1;
  return true;
}

function sanitizeHex(val) {
  const s = String(val || '').trim();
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

function sanitizeDownloadFilename(name) {
  const raw = String(name || 'subtitle.srt')
    .replace(/[\r\n\t"]/g, '')
    .replace(/^.*[\\/]/, '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[<>:|?*\\/]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  const extMatch = raw.match(/\.(srt|vtt|ass|ssa)$/i);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.srt';
  let base = extMatch ? raw.slice(0, -extMatch[0].length) : raw;
  base = base.replace(/^\.+|\.+$/g, '').trim().slice(0, 140);
  if (!base) base = 'subtitle';
  return `${base}${ext}`;
}

function clamp(n, min, max, fallback = 50) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function randomHex(bytes = 3) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function normalizeWatchlist(raw) {
  const items = isPlainObject(raw?.items) ? raw.items : {};
  return {
    version: 1,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    items
  };
}

function normalizeHistory(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : (Array.isArray(raw) ? raw : []);
  return {
    version: 1,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    items
  };
}

function normalizeFramesStore(raw) {
  const items = Array.isArray(raw?.items) ? raw.items : (Array.isArray(raw) ? raw : []);
  return {
    version: 1,
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    items
  };
}

function resolveThinkingLevel(value, fallback = 'low') {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'high' || v === 'medium' || v === 'low' || v === 'minimal') return v;
  return fallback;
}

function extractText(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => typeof p?.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('\n')
    .trim();
}

function extractJsonObject(text) {
  if (!text) return null;
  const cleaned = text.trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (isPlainObject(parsed)) return parsed;
  } catch { /* fall through */ }
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1].trim());
      if (isPlainObject(parsed)) return parsed;
    } catch { /* fall through */ }
  }
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start !== -1 && end > start) {
    const slice = cleaned.slice(start, end + 1);
    for (const candidate of [slice, slice.replace(/,\s*([}\]])/g, '$1')]) {
      try {
        const parsed = JSON.parse(candidate);
        if (isPlainObject(parsed)) return parsed;
      } catch { /* try next */ }
    }
  }
  return null;
}

function extractCitations(candidate) {
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set();
  const out = [];
  for (const chunk of chunks) {
    const web = chunk?.web;
    if (!web?.uri || !/^https?:\/\//i.test(web.uri)) continue;
    const key = web.uri.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let source = '';
    try { source = new URL(web.uri).hostname.replace(/^www\./, ''); } catch { source = ''; }
    out.push({ title: String(web.title || source || 'Source').trim(), url: web.uri, source });
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeImage(imageBase64, mimeType) {
  let raw = String(imageBase64 || '').trim();
  let mime = typeof mimeType === 'string' && mimeType.startsWith('image/') ? mimeType : 'image/jpeg';
  const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (match) {
    mime = match[1];
    raw = match[2];
  }
  raw = raw.replace(/\s+/g, '');
  if (raw.length < 64) {
    const err = new Error('Screenshot image data is required.');
    err.statusCode = 400;
    throw err;
  }
  return { data: raw, mimeType: mime };
}

async function callGemini(env, model, body, thinkingLevel = null) {
  const apiKey = String(env?.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY secret is not configured on the CineSpace proxy.');
    err.statusCode = 500;
    throw err;
  }
  const safeModel = AVAILABLE_MODELS.some((m) => m.id === model)
    ? model
    : (env?.DEFAULT_MODEL || DEFAULT_MODEL);

  const buildPayload = (withThinking) => {
    if (!withThinking || !thinkingLevel) return body;
    return {
      ...body,
      generationConfig: {
        ...(body.generationConfig || {}),
        thinkingConfig: { thinkingLevel }
      }
    };
  };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(Boolean(thinkingLevel))),
      signal: AbortSignal.timeout(55000)
    });
  } catch (err) {
    const outErr = new Error(
      err?.name === 'TimeoutError'
        ? 'Gemini request timed out. Try again or switch to Gemini Helium.'
        : `Network error calling Gemini API: ${redactSecrets(err?.message, env)}`
    );
    outErr.statusCode = 504;
    throw outErr;
  }
  let data = await res.json().catch(() => null);

  // Gracefully retry once without thinkingConfig if a model variant rejects it
  if (!res.ok && thinkingLevel && res.status === 400 && /thinking/i.test(data?.error?.message || '')) {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(false)),
      signal: AbortSignal.timeout(55000)
    });
    data = await res.json().catch(() => null);
  }

  if (!res.ok) {
    const rawMsg = data?.error?.message || `Gemini API returned ${res.status}`;
    const err = new Error(redactSecrets(rawMsg, env));
    err.statusCode = res.status === 429 ? 429 : (res.status === 401 || res.status === 403 ? 401 : 502);
    throw err;
  }
  const candidate = data?.candidates?.[0];
  if (!candidate) {
    const reason = data?.promptFeedback?.blockReason || 'No candidate returned';
    const err = new Error(`Gemini did not return an analysis (${reason}).`);
    err.statusCode = 502;
    throw err;
  }
  return { candidate, model: safeModel };
}

const FRAME_TRIAGE_LABELS = {
  detected_type: {
    movie: 'movie',
    series: 'series',
    animation_2d: '2D animation',
    animation_3d: '3D animation',
    anime: 'anime',
    stop_motion: 'stop-motion',
    documentary: 'documentary',
    short_film: 'short film',
    music_video: 'music video',
    archival: 'archival',
    unknown: 'unknown'
  },
  shot_scale: {
    macro_insert: 'Macro / Insert',
    extreme_closeup: 'Extreme Close-Up',
    choker_closeup: 'Choker Close-Up',
    closeup: 'Close-Up',
    medium_closeup: 'Medium Close-Up',
    cowboy_shot: 'Cowboy / Medium-Long',
    medium: 'Medium Shot',
    medium_wide: 'Medium-Wide',
    two_shot: 'Two-Shot',
    full_shot: 'Full Shot',
    wide: 'Wide Shot',
    long_shot: 'Long Shot',
    extreme_wide: 'Extreme Wide',
    establishing: 'Establishing Shot'
  },
  key_direction: {
    front_flat: 'Front key',
    paramount_butterfly: 'Butterfly / paramount',
    rembrandt_left: 'Rembrandt left',
    rembrandt_right: 'Rembrandt right',
    three_quarter_left: 'Three-quarter left',
    three_quarter_right: 'Three-quarter right',
    side_split_left: 'Split light (left)',
    side_split_right: 'Split light (right)',
    rim_edge: 'Rim / edge light',
    directly_behind: 'Directly behind subject',
    overhead_top: 'Top / overhead',
    underlight: 'Bottom / underlight',
    cross_lit: 'Cross-lit dual key',
    practical_motivated: 'Motivated practical',
    bounce_fill: 'Soft bounce fill'
  },
  contrast_ratio: {
    ultra_flat_1_1: 'Flat (1.5:1)',
    low_2_1: 'Low (2:1)',
    soft_3_1: 'Soft (3:1)',
    medium_4_1: 'Balanced (4:1)',
    dramatic_6_1: 'Dramatic (6:1)',
    high_8_1: 'High (8:1)',
    extreme_12_1: 'Extreme (12:1)',
    silhouette_16_1: 'Silhouette (16:1+)'
  },
  focal_length: {
    fisheye_12: '8–14mm Fisheye',
    ultra_wide: '16–20mm Ultra-Wide',
    wide_24: '24mm Wide',
    wide_28_35: '28–35mm',
    normal_40_50: '40–50mm',
    portrait_65: '65mm',
    short_tele: '75–85mm',
    telephoto_100: '100–135mm',
    super_tele: '150–300mm'
  },
  aperture: {
    ultra_fast: 'f/1.2–1.4',
    wide_open: 'f/1.8–2.0',
    fast_mid: 'f/2.0–2.8',
    sweet_spot: 'f/2.8–4.0',
    balanced: 'f/4.0–5.6',
    stopped_down: 'f/5.6–8.0',
    deep: 'f/8.0–11',
    pinhole_deep: 'f/16–22'
  },
  camera_angle: {
    eye_level: 'Eye Level',
    shoulder_level: 'Shoulder Level',
    hip_level: 'Hip Level',
    knee_level: 'Knee Level',
    ground_level: 'Ground Level',
    worm_eye: "Worm's Eye",
    low_angle: 'Low Angle',
    hero_low: 'Hero Low Angle',
    high_angle: 'High Angle',
    dutch_subtle: 'Subtle Dutch Tilt',
    dutch_angle: 'Dutch Angle',
    overhead: 'Overhead / Top-Down',
    aerial_drone: 'Aerial / Bird-Eye',
    over_the_shoulder: 'Over-the-Shoulder',
    pov_subjective: 'POV / Subjective'
  },
  lighting_style: {
    high_key: 'High-Key',
    low_key: 'Low-Key',
    chiaroscuro: 'Chiaroscuro',
    tenebrism: 'Tenebrism',
    silhouette: 'Silhouette',
    silhouette_backlight: 'Silhouette Backlight',
    natural_daylight: 'Natural Daylight',
    overcast_diffused: 'Overcast Soft',
    dappled_foliage: 'Dappled Natural',
    golden_hour: 'Golden Hour',
    blue_hour: 'Blue Hour',
    magic_hour: 'Magic Hour',
    neon_cyberpunk: 'Neon / Cyberpunk',
    sodium_vapor: 'Sodium Vapor Night',
    fluorescent_practical: 'Fluorescent Practical',
    candle_firelight: 'Candle / Firelight',
    moonlit_night: 'Moonlit Night',
    backlit_haze: 'Hazy Backlight',
    volumetric_godrays: 'Volumetric Rays',
    motivated_window: 'Window Key',
    noir_venetian: 'Noir Venetian Blinds',
    harsh_midday: 'Harsh Midday Sun'
  },
  lighting_mood: {
    warm_nostalgic: 'Warm Nostalgic',
    sunlit_joy: 'Sunlit Optimism',
    serene_romantic: 'Soft Romantic',
    dreamy_ethereal: 'Dreamy Ethereal',
    intimate_tender: 'Intimate Tender',
    quiet_exhaustion: 'Quiet Exhaustion',
    melancholic: 'Quiet Melancholic',
    loneliness_isolated: 'Stark Isolation',
    bittersweet: 'Bittersweet Dusk',
    cold_tense: 'Cold Tense',
    paranoid_thriller: 'Paranoid Tension',
    moody_noir: 'Moody Noir',
    brooding_dread: 'Brooding Dread',
    eerie_horror: 'Eerie Suspense',
    oppressive_claustro: 'Oppressive Weight',
    stark_clinical: 'Stark Clinical',
    bleak_dystopian: 'Bleak Dystopian',
    gritty_raw: 'Gritty Raw',
    electric_chaos: 'Electric Chaos',
    vibrant_energetic: 'Vibrant Energetic',
    surreal_uncanny: 'Surreal Uncanny',
    mythic_grand: 'Mythic Grandeur'
  },
  lighting_quality: {
    razor_hard: 'Razor-hard specular',
    hard_directional: 'Hard directional',
    crisp_shaped: 'Shaped dramatic',
    mixed_contrast: 'Mixed contrast',
    feathered_soft: 'Feathered wrap',
    soft_diffused: 'Soft diffused',
    overcast_backlight: 'Soft overcast backlight',
    bounced_ambient: 'Bounced ambient',
    flat_ambient: 'Flat ambient',
    hazy_atmospheric: 'Hazy atmospheric'
  },
  color_harmony: {
    monochromatic: 'Monochromatic',
    grayscale_noir: 'Black & White',
    sepia_warm: 'Sepia / Aged',
    analogous: 'Analogous',
    analogous_warm: 'Warm Analogous',
    analogous_cool: 'Cool Analogous',
    complementary: 'Complementary',
    teal_and_orange: 'Teal & Orange',
    amber_and_slate: 'Amber & Slate',
    green_and_magenta: 'Green & Magenta',
    red_and_cyan: 'Red & Cyan',
    split_complementary: 'Split-Complementary',
    triadic: 'Triadic',
    tetradic: 'Tetradic / Rich',
    pastel_muted: 'Muted Pastel',
    desaturated_neutral: 'Desaturated Neutral',
    bleach_bypass: 'Bleach Bypass',
    acid_neon: 'Saturated Neon'
  },
  composition_style: {
    rule_of_thirds: 'Rule of Thirds',
    golden_ratio: 'Golden Ratio',
    center_symmetry: 'Center Symmetry',
    one_point_perspective: 'One-Point Perspective',
    leading_lines: 'Leading Lines',
    converging_corridor: 'Converging Corridor',
    framing_within_frame: 'Frame in Frame',
    doorway_silhouette: 'Threshold Framing',
    negative_space: 'Negative Space',
    short_siding: 'Short-Siding',
    diagonal_dynamic: 'Dynamic Diagonal',
    triangular_grouping: 'Triangular Blocking',
    layered_depth: 'Deep Layered Staging',
    dirty_foreground: 'Dirty Foreground',
    split_diopter_feel: 'Dual-Plane Balance',
    minimalist_flat: 'Minimalist Tableau',
    off_balance_tension: 'Off-Balance Tension'
  },
  depth_of_field: {
    razor_shallow: 'Razor shallow',
    very_shallow: 'Very shallow',
    shallow: 'Shallow',
    medium_shallow: 'Soft separation',
    moderate: 'Moderate depth',
    extended: 'Extended depth',
    deep_focus: 'Deep focus',
    hyperfocal_pan: 'Pan-focus crisp'
  },
  aspect_ratio: {
    ultra_panavision_276: '2.76:1 Ultra Panavision',
    scope_239: '2.39:1 Scope',
    cinema_220: '2.20:1 70mm',
    univisium_200: '2.00:1 Univisium',
    flat_185: '1.85:1 Flat',
    standard_178: '1.78:1 (16:9)',
    european_166: '1.66:1 European',
    academy_133: '1.33:1 Academy',
    vintage_119: '1.19:1 Movietone',
    square_100: '1.00:1 Square',
    vertical_cropped: 'Vertical / Cropped'
  },
  recommended_thinking: {
    low: 'low',
    medium: 'medium',
    high: 'high'
  }
};

function makeCriteria(labelMap) {
  const out = {};
  for (const [k, v] of Object.entries(labelMap)) out[k] = v;
  return out;
}

function buildFrameTriageQuestions() {
  return {
    is_film_frame: {
      type: 'noul',
      instructions: 'Is this image a genuine movie, TV series, animation, or documentary still frame (not a meme, UI screenshot, text card, or promotional poster)?'
    },
    is_spoiler_risk: {
      type: 'noul',
      instructions: 'Does this frame visually depict a likely spoiler moment such as a major confrontation, death, injury, shocking reveal, wedding, or climax?'
    },
    detected_type: {
      type: 'choice',
      instructions: 'Choose the most accurate media format for this frame.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.detected_type)
    },
    shot_scale: {
      type: 'choice',
      instructions: 'Choose the exact camera shot scale framing the subject.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.shot_scale)
    },
    camera_angle: {
      type: 'choice',
      instructions: 'Choose the primary camera angle and elevation.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.camera_angle)
    },
    key_direction: {
      type: 'choice',
      instructions: 'Choose where the dominant key light originates relative to the subject.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.key_direction)
    },
    contrast_ratio: {
      type: 'choice',
      instructions: 'Choose the closest key-to-shadow contrast ratio.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.contrast_ratio)
    },
    focal_length: {
      type: 'choice',
      instructions: 'Estimate the equivalent full-frame lens focal length range.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.focal_length)
    },
    aperture: {
      type: 'choice',
      instructions: 'Estimate the likely shooting aperture range from background separation.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.aperture)
    },
    lighting_style: {
      type: 'choice',
      instructions: 'Choose the single best cinematography lighting style.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.lighting_style)
    },
    lighting_mood: {
      type: 'choice',
      instructions: 'Choose the 2-word emotional mood that best matches the lighting and tone.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.lighting_mood)
    },
    lighting_quality: {
      type: 'choice',
      instructions: 'Choose the shadow edge and diffusion quality of the light.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.lighting_quality)
    },
    color_harmony: {
      type: 'choice',
      instructions: 'Choose the dominant color grading harmony scheme.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.color_harmony)
    },
    composition_style: {
      type: 'choice',
      instructions: 'Choose the primary composition structure organizing this frame.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.composition_style)
    },
    depth_of_field: {
      type: 'choice',
      instructions: 'Choose the apparent depth of field focus plane.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.depth_of_field)
    },
    aspect_ratio: {
      type: 'choice',
      instructions: 'Estimate the visible image aspect ratio.',
      criteria: makeCriteria(FRAME_TRIAGE_LABELS.aspect_ratio)
    },
    recommended_thinking: {
      type: 'choice',
      instructions: 'How much reasoning effort is needed to identify this exact scene and its narrative context?',
      criteria: {
        low: 'Obvious iconic still or clear main characters with easy recognition.',
        medium: 'Moderately ambiguous scene, ensemble cast, or subtle visual cues.',
        high: 'Obscure shot, heavy shadow/abstract framing, or hard-to-place moment.'
      }
    },
    visual_complexity: {
      type: 'score',
      instructions: 'Rate visual composition and lighting complexity from 1 (simple single-subject flat frame) to 5 (dense multi-layer cinematic staging).',
      criteria: [
        'Minimal or flat frame with one simple focal point.',
        'Straightforward staging and standard lighting.',
        'Balanced depth layers and deliberate lighting.',
        'Rich multi-plane blocking with expressive color/light.',
        'Highly intricate masterpiece-level staging and atmosphere.'
      ]
    },
    emotional_intensity: {
      type: 'score',
      instructions: 'Rate visible dramatic tension/emotional intensity from 1 (calm/neutral) to 5 (peak crisis/climax).',
      criteria: [
        'Quiet, neutral, or establishing calm.',
        'Mild mood or everyday dialogue.',
        'Noticeable emotional weight or subtle unease.',
        'Strong conflict, grief, fear, or high stakes.',
        'Extreme peak tension, violence, or climax.'
      ]
    }
  };
}

function pickTopChoice(answerObj, labelMap) {
  const probs = answerObj?.probabilities;
  if (!probs || typeof probs !== 'object') return null;
  let bestKey = null;
  let bestProb = -1;
  for (const [k, v] of Object.entries(probs)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > bestProb) {
      bestProb = n;
      bestKey = k;
    }
  }
  if (!bestKey) return null;
  return {
    key: bestKey,
    label: labelMap?.[bestKey] || bestKey,
    probability: Number(bestProb.toFixed(3)),
    confidence: Number(Number(answerObj?.confidence ?? bestProb).toFixed(3))
  };
}

function summarizeFrameTriage(answers) {
  if (!answers || typeof answers !== 'object') return null;
  const noulVal = (k) => {
    const p = Number(answers[k]?.noul);
    if (!Number.isFinite(p)) return null;
    return { yes: p >= 0.5, probability: Number(p.toFixed(3)), confidence: Number(Number(answers[k]?.confidence ?? Math.max(p, 1 - p)).toFixed(3)) };
  };
  const scoreVal = (k) => {
    const s = Number(answers[k]?.score);
    if (!Number.isFinite(s)) return null;
    return { score: Number(s.toFixed(2)), confidence: Number(Number(answers[k]?.confidence ?? 0).toFixed(3)) };
  };
  const choices = {};
  for (const [field, map] of Object.entries(FRAME_TRIAGE_LABELS)) {
    const picked = pickTopChoice(answers[field], map);
    if (picked) choices[field] = picked;
  }
  return {
    isFilmFrame: noulVal('is_film_frame'),
    isSpoilerRisk: noulVal('is_spoiler_risk'),
    visualComplexity: scoreVal('visual_complexity'),
    emotionalIntensity: scoreVal('emotional_intensity'),
    recommendedThinking: choices.recommended_thinking?.key || 'low',
    choices
  };
}

function applyTriageToVisual(visual, triage) {
  if (!visual || !triage?.choices) return visual;
  const c = triage.choices;
  const ok = (entry) => entry && entry.confidence >= DECISION_CONFIDENCE_THRESHOLD;
  if (ok(c.detected_type) && (visual.detectedType === 'unknown' || !visual.detectedType)) {
    visual.detectedType = c.detected_type.label;
  }
  if (ok(c.color_harmony)) visual.colorHarmony.type = c.color_harmony.label;
  if (ok(c.composition_style)) visual.composition.style = c.composition_style.label;
  if (ok(c.aspect_ratio)) visual.composition.aspectRatioEstimate = c.aspect_ratio.label;
  if (ok(c.lighting_style)) visual.lighting.style = c.lighting_style.label;
  if (ok(c.lighting_mood)) visual.lighting.mood = c.lighting_mood.label;
  if (ok(c.lighting_quality)) visual.lighting.quality = c.lighting_quality.label;
  if (ok(c.key_direction)) visual.lighting.keyDirection = c.key_direction.label;
  if (ok(c.contrast_ratio)) visual.lighting.contrastRatio = c.contrast_ratio.label;
  if (ok(c.shot_scale)) visual.lensSpecs.shotScale = c.shot_scale.label;
  if (ok(c.camera_angle)) visual.lensSpecs.cameraAngle = c.camera_angle.label;
  if (ok(c.depth_of_field)) visual.lensSpecs.depthOfField = c.depth_of_field.label;
  if (ok(c.focal_length)) visual.lensSpecs.focalLengthEstimate = c.focal_length.label;
  if (ok(c.aperture)) visual.lensSpecs.apertureEstimate = c.aperture.label;
  visual.triage = triage;
  return visual;
}

const VIBE_CHECK_CACHE = new Map();
const VIBE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;

const VIBE_DIAL_META = {
  pacing: { key: 'pacing', group: 'watch', left: 'Slow-burn', right: 'Relentless', label: 'Pacing' },
  weight: { key: 'weight', group: 'watch', left: 'Breezy', right: 'Heavy', label: 'Weight' },
  endingPayoff: { key: 'endingPayoff', group: 'watch', left: 'Open / Ambiguous', right: 'Cathartic', label: 'Payoff' }
};

const VIBE_PALETTE_META = {
  wicked: { label: 'Wicked', desc: 'Mischievous, sharp-edged, deliciously cruel or scheming.' },
  glossy: { label: 'Glossy', desc: 'Polished, seductive, glamorous, high-sheen production.' },
  cheeky: { label: 'Cheeky', desc: 'Irreverent, winking, playful attitude with bite.' },
  witty: { label: 'Witty', desc: 'Razor-sharp banter, clever phrasing, verbal sparkle.' },
  hypnotic: { label: 'Hypnotic', desc: 'Trance-like rhythm, mesmerizing sound and imagery.' },
  melancholic: { label: 'Melancholic', desc: 'Quiet ache, longing, lingering wistful sadness.' },
  bleak: { label: 'Bleak', desc: 'Stark, unforgiving, cold moral or emotional terrain.' },
  tender: { label: 'Tender', desc: 'Gentle, vulnerable, deeply empathetic warmth.' },
  paranoid: { label: 'Paranoid', desc: 'Claustrophobic dread, mistrust, everyone watching.' },
  kinetic: { label: 'Kinetic', desc: 'Propulsive physical energy, rhythmic motion, electric momentum.' },
  dreamy: { label: 'Dreamy', desc: 'Soft-focus, surreal drift, poetic emotional logic.' },
  visceral: { label: 'Visceral', desc: 'Raw, tactile, gut-punch sensory immediacy.' },
  cozy: { label: 'Cozy', desc: 'Warm, reassuring, inviting world you want to stay in.' },
  bittersweet: { label: 'Bittersweet', desc: 'Joy and grief braided together in the same breath.' },
  unhinged: { label: 'Unhinged', desc: 'Wild, chaotic, gloriously off-the-rails unpredictability.' },
  cerebral: { label: 'Cerebral', desc: 'Layered ideas, puzzles, thematic density rewarding thought.' },
  sultry: { label: 'Sultry', desc: 'Smoldering tension, romantic heat, moody allure.' },
  nostalgic: { label: 'Nostalgic', desc: 'Memory-soaked atmosphere, tactile yearning for another era.' },
  gritty: { label: 'Gritty', desc: 'Textured, street-level, rough-edged authenticity.' },
  opulent: { label: 'Opulent', desc: 'Lavish scale, lush costumes, decadent visual feast.' },
  eerie: { label: 'Eerie', desc: 'Uncanny quiet, creeping chill, something subtly off.' },
  deadpan: { label: 'Deadpan', desc: 'Dry, straight-faced humor hiding razor irony.' },
  epic: { label: 'Epic', desc: 'Sweeping myth, huge canvas, operatic stakes.' },
  intimate: { label: 'Intimate', desc: 'Close-up human scale, hushed glances, raw proximity.' }
};

const VIBE_FINISH_META = {
  addictive: { label: 'Addictive', note: 'Leaves you reaching for the next episode or scene.', desc: 'Compulsive hook that keeps pulling you back in.' },
  haunting: { label: 'Haunting', note: 'Lingers quietly in the back of your mind for days.', desc: 'Ghostly emotional echo long after credits.' },
  cathartic: { label: 'Cathartic', note: 'Clean emotional release as the credits roll.', desc: 'Deep, earned release or resolution.' },
  unsettling: { label: 'Unsettling', note: "Leaves a subtle itch you can't quite shake.", desc: 'Lingering unease or moral discomfort.' },
  warm: { label: 'Warm Glow', note: 'Gentle, comforting afterglow long after it ends.', desc: 'Affectionate, restorative warmth.' },
  punchy: { label: 'Clean & Punchy', note: 'Sharp, satisfying snap without overstaying its welcome.', desc: 'Crisp, brisk, zero fat left on the bone.' },
  bittersweet: { label: 'Bittersweet', note: 'Aches a little, smiles a little.', desc: 'Poignant mix of tenderness and loss.' },
  mind_lingering: { label: 'Mind-Lingering', note: 'Sparks theories and late-night debriefs.', desc: 'Intellectual resonance that invites replay in your head.' },
  exhilarating: { label: 'Exhilarating', note: 'High-voltage buzz well past the final frame.', desc: 'Adrenaline rush and pure kinetic thrill.' },
  stark: { label: 'Stark', note: 'Heavy silence when the screen cuts to black.', desc: 'Sobering stillness and emotional weight.' }
};

const VIBE_SERVED_META = {
  late_night_binge: { label: 'Late-night binge · Sharp mood', icon: 'moon', desc: 'Juicy, addictive, best after dark with momentum.' },
  dark_room_headphones: { label: 'Dark room · Full volume', icon: 'headphones', desc: 'Atmospheric sound design, shadows, full immersion.' },
  sunday_couch: { label: 'Sunday afternoon · Cozy couch', icon: 'sofa', desc: 'Relaxed, comforting, low-stress hangout watch.' },
  date_night: { label: 'Date night · Easy debrief after', icon: 'spark', desc: 'Engaging, stylish, sparks fun conversation.' },
  friends_watch: { label: 'With friends · Loud reactions', icon: 'users', desc: 'Wild turns, big laughs, crowd energy.' },
  solo_focus: { label: 'Solo watch · Phone face-down', icon: 'eye', desc: 'Quiet attention, layered subtext, solitary absorption.' },
  rainy_evening: { label: 'Rainy evening · Slow sip', icon: 'cloud', desc: 'Melancholic, unhurried, reflective mood.' },
  weekend_event: { label: 'Weekend event · Big screen', icon: 'screen', desc: 'Epic scale, lush visuals, deserves the best screen.' }
};

const NARRATIVE_TRIAGE_LABELS = {
  scene_pacing: {
    still_meditative: 'Still / Meditative',
    measured_build: 'Measured Build',
    brisk_dialogue: 'Brisk / Propulsive',
    tense_escalation: 'Tense Escalation',
    relentless_climax: 'Relentless / Peak'
  },
  emotional_tone: {
    calm_observational: 'Calm / Observational',
    warm_tender: 'Warm / Tender',
    wry_playful: 'Wry / Playful',
    melancholic_wistful: 'Melancholic / Wistful',
    uneasy_paranoid: 'Uneasy / Paranoid',
    grief_heartbreak: 'Grief / Heavy',
    volatile_conflict: 'Volatile / Confrontational',
    awe_wonder: 'Awe / Wonder'
  }
};

function buildNarrativeTriageQuestions() {
  return {
    scene_pacing: {
      type: 'choice',
      instructions: 'Classify the dramatic pacing of this depicted scene.',
      criteria: makeCriteria(NARRATIVE_TRIAGE_LABELS.scene_pacing)
    },
    emotional_tone: {
      type: 'choice',
      instructions: 'Classify the dominant emotional tone conveyed in this scene.',
      criteria: makeCriteria(NARRATIVE_TRIAGE_LABELS.emotional_tone)
    },
    is_spoiler_scene: {
      type: 'noul',
      instructions: 'Does this scene likely depict a major plot spoiler, twist reveal, character death, or climax?'
    }
  };
}

function summarizeNarrativeTriage(answers, model = null) {
  if (!answers || typeof answers !== 'object') return null;
  const pacing = pickTopChoice(answers.scene_pacing, NARRATIVE_TRIAGE_LABELS.scene_pacing);
  const emotionalTone = pickTopChoice(answers.emotional_tone, NARRATIVE_TRIAGE_LABELS.emotional_tone);
  const sp = Number(answers.is_spoiler_scene?.noul);
  const isSpoilerScene = Number.isFinite(sp)
    ? {
        yes: sp >= 0.5,
        probability: Number(sp.toFixed(3)),
        confidence: Number(Number(answers.is_spoiler_scene?.confidence ?? Math.max(sp, 1 - sp)).toFixed(3))
      }
    : null;
  if (!pacing && !emotionalTone && !isSpoilerScene) return null;
  return { pacing, emotionalTone, isSpoilerScene, model: model || null };
}

function metaToCriteria(metaMap) {
  const out = {};
  for (const [k, v] of Object.entries(metaMap)) {
    out[k] = `${v.label}: ${v.desc}`;
  }
  return out;
}

function parseNum(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function buildDeterministicVibeSignals(t = {}) {
  const ratings = t.ratings || {};
  const rtCrit = parseNum(ratings?.rottenTomatoes?.tomatometer);
  const rtAud = parseNum(ratings?.rottenTomatoes?.audienceScore);
  const mc = parseNum(ratings?.metacritic?.score);
  const imdb = parseNum(ratings?.imdb?.score);
  const lb = t.type === 'movie' ? parseNum(ratings?.social?.communityScore) : null;
  const lbCount = t.type === 'movie' ? parseNum(ratings?.social?.communityCount) : null;

  let criticVsCrowd = null;
  const critScore = rtCrit != null ? rtCrit : (mc != null ? mc : null);
  const crowdScore = rtAud != null ? rtAud : (imdb != null ? Math.round(imdb * 10) : null);
  const lbPct = lb != null ? Math.round(lb * 20) : null;

  if (critScore != null && crowdScore != null) {
    const delta = Math.round(critScore - crowdScore); // + means critics higher, - means crowd higher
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
    const basis = `Letterboxd ${lb}/5 vs IMDb ${imdb}/10`;
    const compare = { leftLabel: 'Letterboxd', leftScore: lbPct, leftUnit: '%', rightLabel: 'IMDb', rightScore: Math.round(imdb * 10), rightUnit: '%' };
    if (lb >= 3.9 && delta >= 6) {
      criticVsCrowd = { label: 'Cult Classic', tone: 'peak', delta, basis, summary: 'A Letterboxd favorite punching above its mainstream score.', compare };
    } else if (lb >= 3.8 && imdb >= 7.8) {
      criticVsCrowd = { label: 'Universal Hit', tone: 'peak', delta, basis, summary: 'Loved on both Letterboxd and IMDb.', compare };
    } else {
      criticVsCrowd = { label: delta >= 8 ? 'Cinephile Pick' : (delta <= -8 ? 'Mainstream Hit' : 'Well Aligned'), tone: 'good', delta, basis, summary: delta >= 8 ? 'Film fans rate this higher than general audiences.' : 'Consistent scores across communities.', compare };
    }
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

  // Prestige / Pedigree badges
  const badges = [];
  const awardsText = String(t.awards || '').toLowerCase();
  const countryText = String(t.country || '').trim();
  const firstCountry = countryText.split(',')[0].trim().toLowerCase();
  const isEnglishMajor = ['united states', 'usa', 'us', 'united kingdom', 'uk', 'canada', 'australia', 'new zealand', 'ireland'].includes(firstCountry);

  if (/\b(oscar|academy award)\b/.test(awardsText) && /\b(won|winner)\b/.test(awardsText)) {
    badges.push({ label: 'Awards Magnet', tone: 'peak', reason: 'Academy Award winner' });
  } else if (/\b(won\s+\d+\s+oscars?|won\s+\d+\s+emmys?|bafta|golden globe)\b/.test(awardsText) || /\b(\d+)\s+wins?\b/.test(awardsText) && parseInt((awardsText.match(/(\d+)\s+wins?/) || [])[1] || '0', 10) >= 12) {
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

  return {
    criticVsCrowd,
    pedigree: badges.slice(0, 3)
  };
}

function buildVibeCheckQuestions() {
  return {
    pacing: {
      type: 'score',
      instructions: 'Rate narrative pacing from 1 (very slow-burn, meditative) to 5 (relentless, fast-moving).',
      criteria: [
        'Deeply slow-burn, patient, contemplative.',
        'Measured, unhurried build.',
        'Balanced rhythm with breathing room.',
        'Brisk, propulsive momentum.',
        'Relentless edge-of-seat pace.'
      ]
    },
    weight: {
      type: 'score',
      instructions: 'Rate emotional weight from 1 (breezy, light comfort watch) to 5 (emotionally devastating or heavy).',
      criteria: [
        'Light, breezy, easy comfort.',
        'Playful with minor stakes.',
        'Balanced drama and levity.',
        'Serious, resonant, lingers after.',
        'Bleak, intense, or devastating.'
      ]
    },
    endingPayoff: {
      type: 'score',
      instructions: 'Rate typical ending style from 1 (ambiguous, open-ended, arthouse) to 5 (neat, cathartic, crowd-pleasing payoff).',
      criteria: [
        'Open-ended, cryptic, or unresolved.',
        'Bittersweet or lingering ambiguity.',
        'Mixed, resolves core arc with texture.',
        'Clear, emotionally satisfying close.',
        'Big cathartic, triumphant, or neat payoff.'
      ]
    },
    palette_notes: {
      type: 'choice',
      instructions: 'Pick the dominant cinema flavor/tasting note that best defines this title.',
      criteria: metaToCriteria(VIBE_PALETTE_META)
    },
    finish_note: {
      type: 'choice',
      instructions: 'Pick the emotional aftertaste/finish this title leaves after credits roll.',
      criteria: metaToCriteria(VIBE_FINISH_META)
    },
    best_served: {
      type: 'choice',
      instructions: 'Pick the ideal viewing setting/context for this title.',
      criteria: metaToCriteria(VIBE_SERVED_META)
    }
  };
}

function summarizeVibeDials(answers) {
  if (!answers || typeof answers !== 'object') return null;
  const watch = [];
  for (const meta of Object.values(VIBE_DIAL_META)) {
    const raw = Number(answers[meta.key]?.score);
    if (!Number.isFinite(raw)) continue;
    // gemini-decision-2 returns expected level index on 0..4 for a 5-level criteria array → shift to 1..5
    const oneToFive = Math.max(1, Math.min(5, raw + 1));
    watch.push({
      ...meta,
      score: Number(oneToFive.toFixed(2)),
      pct: Math.round(((oneToFive - 1) / 4) * 100),
      tilt: Number(((oneToFive - 3) / 2).toFixed(3)),
      confidence: Number(Number(answers[meta.key]?.confidence ?? 0).toFixed(2))
    });
  }

  const paletteProbs = answers.palette_notes?.probabilities;
  const tierLabels = ['Primary', 'Mid-note', 'Undertone'];
  const palette = paletteProbs && typeof paletteProbs === 'object'
    ? Object.entries(paletteProbs)
        .filter(([k, v]) => VIBE_PALETTE_META[k] && Number.isFinite(Number(v)))
        .sort((a, b) => Number(b[1]) - Number(a[1]))
        .slice(0, 3)
        .map(([k, v], idx) => ({
          key: k,
          label: VIBE_PALETTE_META[k].label,
          tier: tierLabels[idx] || 'Undertone',
          probability: Number(Number(v).toFixed(3))
        }))
    : [];

  const finishPick = pickTopChoice(answers.finish_note, Object.fromEntries(Object.entries(VIBE_FINISH_META).map(([k, v]) => [k, v.label])));
  const finish = finishPick && VIBE_FINISH_META[finishPick.key]
    ? {
        key: finishPick.key,
        label: VIBE_FINISH_META[finishPick.key].label,
        note: VIBE_FINISH_META[finishPick.key].note,
        probability: finishPick.probability
      }
    : null;

  const servedPick = pickTopChoice(answers.best_served, Object.fromEntries(Object.entries(VIBE_SERVED_META).map(([k, v]) => [k, v.label])));
  const bestServed = servedPick && VIBE_SERVED_META[servedPick.key]
    ? {
        key: servedPick.key,
        label: VIBE_SERVED_META[servedPick.key].label,
        icon: VIBE_SERVED_META[servedPick.key].icon,
        probability: servedPick.probability
      }
    : null;

  const tasting = (palette.length || finish || bestServed)
    ? { palette, finish, bestServed }
    : null;

  if (!watch.length && !tasting) return null;
  return { watch, tasting };
}

function buildVibeCheckInput(t = {}) {
  const reviewSnippets = (t.reviews?.items || [])
    .slice(0, 4)
    .map((r) => `- ${r.outlet || 'Critic'}: ${r.title || ''}${r.snippet ? ` — ${r.snippet}` : ''}`)
    .filter((s) => s.length > 6)
    .join('\n');

  const lines = [
    `Title: ${t.title || t.imdbId || 'Unknown'} (${t.year || 'n/a'}) [${t.type === 'series' ? 'TV Series' : 'Film'}]`,
    t.runtime ? `Runtime: ${t.runtime}` : '',
    Array.isArray(t.genres) && t.genres.length ? `Genres: ${t.genres.join(', ')}` : '',
    t.country ? `Country: ${t.country}` : '',
    Array.isArray(t.director) && t.director.length ? `Director/Creator: ${t.director.slice(0, 3).join(', ')}` : '',
    t.awards ? `Awards: ${t.awards}` : '',
    `Ratings: IMDb ${t.ratings?.imdb?.score || 'n/a'}, RT Critics ${t.ratings?.rottenTomatoes?.tomatometer ?? 'n/a'}%, RT Audience ${t.ratings?.rottenTomatoes?.audienceScore ?? 'n/a'}%, Metacritic ${t.ratings?.metacritic?.score ?? 'n/a'}, Letterboxd ${t.ratings?.social?.communityScore ?? 'n/a'}`,
    t.description ? `Synopsis: ${String(t.description).slice(0, 600)}` : '',
    reviewSnippets ? `Critic snippets:\n${reviewSnippets}` : ''
  ].filter(Boolean);
  return lines.join('\n');
}

async function callGeminiDecisions(env, input, questions, model = null) {
  const apiKey = String(env?.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY secret is not configured on the CineSpace proxy.');
    err.statusCode = 500;
    throw err;
  }
  const safeModel = String(model || env?.DECISION_MODEL || DEFAULT_DECISION_MODEL).trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/decisions?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: safeModel, input, questions }),
    signal: AbortSignal.timeout(8000)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const rawMsg = data?.error?.message || `Gemini Decisions API returned ${res.status}`;
    const err = new Error(redactSecrets(rawMsg, env));
    err.statusCode = res.status === 429 ? 429 : (res.status === 401 || res.status === 403 ? 401 : 502);
    throw err;
  }
  return { answers: data?.answers || {}, usage: data?.usage || { output_tokens: 0 }, model: safeModel };
}

const VISUAL_SCHEMA = {
  type: 'OBJECT',
  properties: {
    detectedTitle: { type: 'STRING' },
    detectedYear: { type: 'STRING' },
    confidence: { type: 'STRING' },
    sceneSummary: { type: 'STRING' },
    colors: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          hex: { type: 'STRING' },
          percentage: { type: 'NUMBER' },
          role: { type: 'STRING' }
        },
        required: ['name', 'hex', 'percentage', 'role']
      }
    },
    colorHarmony: {
      type: 'OBJECT',
      properties: { explanation: { type: 'STRING' } },
      required: ['explanation']
    },
    composition: {
      type: 'OBJECT',
      properties: {
        techniques: { type: 'ARRAY', items: { type: 'STRING' } },
        framing: { type: 'STRING' },
        depthLayers: { type: 'ARRAY', items: { type: 'STRING' } },
        focalPoint: {
          type: 'OBJECT',
          properties: { x: { type: 'NUMBER' }, y: { type: 'NUMBER' }, description: { type: 'STRING' } },
          required: ['x', 'y', 'description']
        },
        note: { type: 'STRING' }
      },
      required: ['techniques', 'framing', 'depthLayers', 'focalPoint', 'note']
    },
    lighting: {
      type: 'OBJECT',
      properties: {
        colorTemperature: { type: 'STRING' },
        practicalSources: { type: 'ARRAY', items: { type: 'STRING' } },
        note: { type: 'STRING' }
      },
      required: ['colorTemperature', 'practicalSources', 'note']
    },
    lensSpecs: {
      type: 'OBJECT',
      properties: {
        cameraMovementCues: { type: 'STRING' },
        filmLookEstimate: { type: 'STRING' },
        note: { type: 'STRING' }
      },
      required: ['cameraMovementCues', 'filmLookEstimate', 'note']
    }
  },
  required: ['detectedTitle', 'detectedYear', 'confidence', 'sceneSummary', 'colors', 'colorHarmony', 'composition', 'lighting', 'lensSpecs']
};

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const reqUrl = new URL(request.url);
    const pathname = reqUrl.pathname;

    try {
      // --- Health ---
      if (request.method === 'GET' && pathname === '/api/health') {
        return jsonResponse({
          ok: true,
          service: 'cinespace-proxy',
          githubDb: hasGithubDb(env),
          hasGeminiKey: Boolean(String(env?.GEMINI_API_KEY || '').trim())
        }, 200, cors);
      }

      // --- Image proxy ---
      if (request.method === 'GET' && pathname === '/api/image') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const imgRes = await handleImageProxy(reqUrl.searchParams.get('url') || '');
        const headers = new Headers(imgRes.headers);
        for (const [k, v] of Object.entries(cors)) headers.set(k, v);
        return new Response(imgRes.body, { status: imgRes.status, headers });
      }

      // --- Search ---
      if (request.method === 'GET' && pathname === '/api/search') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const q = reqUrl.searchParams.get('q') || '';
        const results = await searchTitles(q);
        return jsonResponse({ query: q, results }, 200, cors);
      }

      // --- Title core / enrich / season reviews ---
      const titleMatch = pathname.match(/^\/api\/title\/(movie|series)\/(tt\d+)$/);
      if (request.method === 'GET' && titleMatch) {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const details = await getTitleCore(titleMatch[1], titleMatch[2]);
        return jsonResponse(details, 200, cors);
      }

      const enrichMatch = pathname.match(/^\/api\/title\/(movie|series)\/(tt\d+)\/enrich$/);
      if (request.method === 'GET' && enrichMatch) {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const titleHint = reqUrl.searchParams.get('title') || '';
        const yearHint = reqUrl.searchParams.get('year') || '';
        const details = await enrichTitleDetails(enrichMatch[1], enrichMatch[2], titleHint, yearHint);
        return jsonResponse(details, 200, cors);
      }

      const seasonReviewsMatch = pathname.match(/^\/api\/title\/series\/(tt\d+)\/reviews$/);
      if (request.method === 'GET' && seasonReviewsMatch) {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const titleHint = reqUrl.searchParams.get('title') || '';
        const season = reqUrl.searchParams.get('season');
        const reviews = await getSeriesSeasonReviews(seasonReviewsMatch[1], titleHint, season);
        return jsonResponse({ reviews }, 200, cors);
      }

      const vibeCheckMatch = pathname.match(/^\/api\/title\/(movie|series)\/(tt\d+)\/vibecheck$/);
      if (request.method === 'POST' && vibeCheckMatch) {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const [, vType, vImdbId] = vibeCheckMatch;
        const body = (await readJsonBody(request)) || {};
        const titleData = body.titleData && typeof body.titleData === 'object'
          ? { ...body.titleData, type: vType, imdbId: vImdbId }
          : await getTitleCore(vType, vImdbId);

        const signals = buildDeterministicVibeSignals(titleData);
        const hasReviews = Array.isArray(titleData?.reviews?.items) && titleData.reviews.items.length > 0;
        const cacheKey = `v2:${vType}:${vImdbId}:${hasReviews ? 'e' : 'c'}`;
        const cached = VIBE_CHECK_CACHE.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          return jsonResponse({ ...cached.payload, signals, cached: true }, 200, cors);
        }

        const apiKey = String(env?.GEMINI_API_KEY || '').trim();
        if (!apiKey) {
          return jsonResponse({ signals, dials: null, tasting: null, source: 'deterministic-only', model: null, warning: 'Decisions API key not configured.' }, 200, cors);
        }

        try {
          const inputText = buildVibeCheckInput(titleData);
          const { answers, usage, model: usedModel } = await callGeminiDecisions(env, inputText, buildVibeCheckQuestions());
          const result = summarizeVibeDials(answers);
          const payload = {
            signals,
            dials: result ? { watch: result.watch } : null,
            tasting: result?.tasting || null,
            source: result ? 'decisions' : 'deterministic-only',
            model: usedModel,
            usage
          };
          if (result) {
            VIBE_CHECK_CACHE.set(cacheKey, { payload, expiresAt: Date.now() + VIBE_CHECK_TTL_MS });
            if (VIBE_CHECK_CACHE.size > 200) {
              const firstKey = VIBE_CHECK_CACHE.keys().next().value;
              VIBE_CHECK_CACHE.delete(firstKey);
            }
          }
          return jsonResponse(payload, 200, cors);
        } catch (err) {
          return jsonResponse({
            signals,
            dials: null,
            tasting: null,
            source: 'deterministic-only',
            model: null,
            warning: redactSecrets(err?.message || 'Decisions API unavailable', env)
          }, 200, cors);
        }
      }

      // --- Watchlist (GitHub DB) ---
      if (request.method === 'GET' && pathname === '/api/watchlist') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const raw = await readJsonFile(env, WATCHLIST_FILE, { version: 1, updatedAt: null, items: {} });
        return jsonResponse(normalizeWatchlist(raw), 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/watchlist/toggle') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const imdbId = String(body?.imdbId || '').trim();
        if (!imdbId) {
          return jsonResponse({ error: 'imdbId is required' }, 400, cors);
        }

        let inWatchlist = false;
        let toggledItem = null;
        const nextWatchlist = await updateJsonFile(
          env,
          WATCHLIST_FILE,
          { version: 1, updatedAt: null, items: {} },
          (curr) => {
            const store = normalizeWatchlist(curr);
            if (store.items[imdbId]) {
              toggledItem = store.items[imdbId];
              delete store.items[imdbId];
              inWatchlist = false;
            } else {
              const entry = {
                imdbId,
                type: body?.type === 'series' ? 'series' : 'movie',
                title: String(body?.title || imdbId).slice(0, 200),
                year: String(body?.year || '').slice(0, 12),
                poster: String(body?.poster || '').slice(0, 500),
                addedAt: new Date().toISOString()
              };
              store.items[imdbId] = entry;
              toggledItem = entry;
              inWatchlist = true;
            }
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `watchlist: toggle ${imdbId}`
        );

        return jsonResponse({
          inWatchlist,
          item: toggledItem,
          count: Object.keys(nextWatchlist.items).length,
          watchlist: nextWatchlist
        }, 200, cors);
      }

      const delWatchlistMatch = pathname.match(/^\/api\/watchlist\/([^/]+)$/);
      if (request.method === 'DELETE' && delWatchlistMatch) {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const imdbId = decodeURIComponent(delWatchlistMatch[1]);
        const nextWatchlist = await updateJsonFile(
          env,
          WATCHLIST_FILE,
          { version: 1, updatedAt: null, items: {} },
          (curr) => {
            const store = normalizeWatchlist(curr);
            delete store.items[imdbId];
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `watchlist: remove ${imdbId}`
        );
        return jsonResponse({
          ok: true,
          count: Object.keys(nextWatchlist.items).length,
          watchlist: nextWatchlist
        }, 200, cors);
      }

      // --- Recently viewed history (GitHub DB) ---
      if (request.method === 'GET' && pathname === '/api/history') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const raw = await readJsonFile(env, HISTORY_FILE, { version: 1, updatedAt: null, items: [] });
        return jsonResponse(normalizeHistory(raw), 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/history') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const imdbId = String(body?.imdbId || '').trim();
        const title = String(body?.title || '').trim();
        if (!imdbId || !title) {
          return jsonResponse({ error: 'imdbId and title are required' }, 400, cors);
        }
        const nextHistory = await updateJsonFile(
          env,
          HISTORY_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeHistory(curr);
            const entry = {
              imdbId,
              type: body?.type === 'series' ? 'series' : 'movie',
              title: title.slice(0, 200),
              year: String(body?.year || '').slice(0, 12),
              poster: String(body?.poster || '').slice(0, 500),
              viewedAt: new Date().toISOString()
            };
            store.items = [entry, ...store.items.filter((h) => h && h.imdbId !== imdbId)].slice(0, MAX_HISTORY_ITEMS);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `history: view ${imdbId}`
        );
        return jsonResponse({ items: nextHistory.items }, 200, cors);
      }

      if (request.method === 'DELETE' && pathname === '/api/history') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        await updateJsonFile(
          env,
          HISTORY_FILE,
          { version: 1, updatedAt: null, items: [] },
          () => ({ version: 1, updatedAt: new Date().toISOString(), items: [] }),
          'history: clear all'
        );
        return jsonResponse({ ok: true, items: [] }, 200, cors);
      }

      const delHistoryMatch = pathname.match(/^\/api\/history\/([^/]+)$/);
      if (request.method === 'DELETE' && delHistoryMatch) {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const imdbId = decodeURIComponent(delHistoryMatch[1]);
        const nextHistory = await updateJsonFile(
          env,
          HISTORY_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeHistory(curr);
            store.items = store.items.filter((h) => h && h.imdbId !== imdbId);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `history: remove ${imdbId}`
        );
        return jsonResponse({ ok: true, items: nextHistory.items }, 200, cors);
      }

      // --- Frames config & GitHub-backed saved frames ---
      if (request.method === 'GET' && pathname === '/api/frames/config') {
        return jsonResponse({
          hasKey: Boolean(String(env?.GEMINI_API_KEY || '').trim()),
          keySource: 'worker',
          model: env?.DEFAULT_MODEL || DEFAULT_MODEL,
          decisionModel: env?.DECISION_MODEL || DEFAULT_DECISION_MODEL,
          decisionsAvailable: true,
          models: AVAILABLE_MODELS
        }, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/frames') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const raw = await readJsonFile(env, FRAMES_FILE, { version: 1, updatedAt: null, items: [] });
        return jsonResponse({ items: normalizeFramesStore(raw).items }, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/frames') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const rec = await readJsonBody(request);
        const id = rec?.id && typeof rec.id === 'string' && rec.id.trim()
          ? rec.id.trim().slice(0, 80)
          : `fa_${Date.now()}_${randomHex(3)}`;

        const entry = {
          id,
          createdAt: new Date().toISOString(),
          imdbId: rec?.imdbId ? String(rec.imdbId).slice(0, 32) : null,
          title: String(rec?.title || rec?.narrative?.identifiedTitle || rec?.visual?.detectedTitle || 'Untitled Frame').slice(0, 200),
          year: String(rec?.year || rec?.narrative?.identifiedYear || rec?.visual?.detectedYear || '').slice(0, 12),
          type: String(rec?.type || rec?.narrative?.identifiedType || rec?.visual?.detectedType || '').slice(0, 20),
          thumbnail: typeof rec?.thumbnail === 'string' && rec.thumbnail.startsWith('data:image/')
            ? rec.thumbnail.slice(0, MAX_THUMBNAIL_CHARS)
            : '',
          visual: isPlainObject(rec?.visual) ? rec.visual : null,
          narrative: isPlainObject(rec?.narrative) ? rec.narrative : null
        };

        const nextFrames = await updateJsonFile(
          env,
          FRAMES_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeFramesStore(curr);
            store.items = [entry, ...store.items.filter((item) => item && item.id !== id)].slice(0, MAX_SAVED_FRAMES);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `frames: save ${id}`
        );

        return jsonResponse({ item: entry, count: nextFrames.items.length }, 200, cors);
      }

      const delFrameMatch = pathname.match(/^\/api\/frames\/([^/]+)$/);
      if (request.method === 'DELETE' && delFrameMatch) {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const id = decodeURIComponent(delFrameMatch[1]);
        const nextFrames = await updateJsonFile(
          env,
          FRAMES_FILE,
          { version: 1, updatedAt: null, items: [] },
          (curr) => {
            const store = normalizeFramesStore(curr);
            store.items = store.items.filter((item) => item && item.id !== id);
            store.updatedAt = new Date().toISOString();
            return store;
          },
          `frames: delete ${id}`
        );
        return jsonResponse({ ok: true, count: nextFrames.items.length }, 200, cors);
      }

      // --- Gemini Decisions fast triage (zero output tokens, closed-set MCQs) ---
      if (request.method === 'POST' && pathname === '/api/frames/analyze/triage') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a few minutes and try again.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const img = normalizeImage(body.imageBase64, body.mimeType);
        const input = [
          { type: 'image', data: img.data, mime_type: img.mimeType }
        ];
        const hintParts = [body.titleHint, body.yearHint, body.typeHint].filter(Boolean);
        if (hintParts.length) {
          input.push({ type: 'text', text: `User hint: ${hintParts.join(' | ')}` });
        }
        const result = await callGeminiDecisions(env, input, buildFrameTriageQuestions(), body.decisionModel);
        const triage = summarizeFrameTriage(result.answers);
        return jsonResponse({ triage, usage: result.usage, model: result.model }, 200, cors);
      }

      // --- Gemini frame analysis ---
      if (request.method === 'POST' && pathname === '/api/frames/analyze/visual') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a few minutes and try again.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const img = normalizeImage(body.imageBase64, body.mimeType);
        const hintLines = [];
        if (body.titleHint) hintLines.push(`User-provided title hint: "${body.titleHint}"`);
        if (body.yearHint) hintLines.push(`Year hint: ${body.yearHint}`);
        if (body.typeHint) hintLines.push(`Media type hint: ${body.typeHint}`);

        const prompt = [
          'Analyze this movie or TV frame strictly from visible pixels. Output ONLY the open-ended descriptive fields in JSON (classified labels like shot scale, angle, lighting style, mood, aperture, focal length, contrast, harmony, composition style, aspect ratio are handled separately).',
          hintLines.length ? hintLines.join('\n') : 'No title hint; identify if recognizable or use "Unknown".',
          'Keep every value concise and beginner-friendly:',
          '- colors: 5-6 prominent colors ordered by share (2-word name, exact #RRGGBB hex, integer %, role).',
          '- colorHarmony.explanation: 1 sentence (max 16 words).',
          '- composition: techniques (2-4 short pills), framing (max 10 words), depthLayers (3 chips FG/MG/BG), focalPoint (x, y, max 6 words), note (max 15 words).',
          '- lighting: colorTemperature (e.g. "Warm 3200K + Cool 6500K"), practicalSources (2-3 tags), note (max 15 words).',
          '- lensSpecs: cameraMovementCues (2-3 words), filmLookEstimate (2-3 words), note (max 14 words).'
        ].join('\n');

        const thinkingLevel = resolveThinkingLevel(body.thinkingLevel, 'minimal');
        const useDecisions = body.useDecisions !== false;
        const triageInput = [{ type: 'image', data: img.data, mime_type: img.mimeType }];
        if (hintLines.length) triageInput.push({ type: 'text', text: hintLines.join(' | ') });

        const [visualOutcome, triageOutcome] = await Promise.allSettled([
          callGemini(env, body.modelOverride, {
            contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
            generationConfig: { temperature: 0.2, maxOutputTokens: 4096, responseMimeType: 'application/json', responseSchema: VISUAL_SCHEMA }
          }, thinkingLevel),
          useDecisions
            ? callGeminiDecisions(env, triageInput, buildFrameTriageQuestions(), body.decisionModel)
            : Promise.reject(new Error('disabled'))
        ]);

        if (visualOutcome.status !== 'fulfilled') throw visualOutcome.reason;
        const { candidate, model } = visualOutcome.value;
        const triage = triageOutcome.status === 'fulfilled'
          ? summarizeFrameTriage(triageOutcome.value.answers)
          : null;

        const parsed = extractJsonObject(extractText(candidate));
        if (!parsed) {
          const reason = candidate?.finishReason ? ` (${candidate.finishReason})` : '';
          return jsonResponse({ error: `Could not parse visual analysis JSON${reason}.` }, 502, cors);
        }

        const visual = {
          model,
          detectedTitle: String(parsed.detectedTitle || body.titleHint || 'Unknown').trim(),
          detectedYear: String(parsed.detectedYear || body.yearHint || '').trim(),
          detectedType: String(parsed.detectedType || body.typeHint || 'unknown').toLowerCase(),
          confidence: String(parsed.confidence || 'medium').toLowerCase(),
          sceneSummary: String(parsed.sceneSummary || '').trim(),
          colors: (Array.isArray(parsed.colors) ? parsed.colors : []).slice(0, 6).map((c) => ({
            name: String(c?.name || 'Color').trim(),
            hex: sanitizeHex(c?.hex),
            percentage: Math.round(clamp(c?.percentage, 1, 100, 15)),
            role: String(c?.role || 'accent').trim().toLowerCase()
          })),
          colorHarmony: {
            type: String(parsed.colorHarmony?.type || 'Neutral + Accent').trim(),
            explanation: String(parsed.colorHarmony?.explanation || '').trim()
          },
          composition: {
            style: String(parsed.composition?.style || '').trim(),
            techniques: Array.isArray(parsed.composition?.techniques) ? parsed.composition.techniques.map(String).slice(0, 5) : [],
            framing: String(parsed.composition?.framing || '').trim(),
            aspectRatioEstimate: String(parsed.composition?.aspectRatioEstimate || '').trim(),
            depthLayers: Array.isArray(parsed.composition?.depthLayers) ? parsed.composition.depthLayers.map(String).slice(0, 4) : [],
            focalPoint: {
              x: Math.round(clamp(parsed.composition?.focalPoint?.x, 4, 96, 50)),
              y: Math.round(clamp(parsed.composition?.focalPoint?.y, 4, 96, 50)),
              description: String(parsed.composition?.focalPoint?.description || '').trim()
            },
            note: String(parsed.composition?.note || '').trim()
          },
          lighting: {
            style: String(parsed.lighting?.style || '').trim(),
            mood: String(parsed.lighting?.mood || '').trim(),
            keyDirection: String(parsed.lighting?.keyDirection || '').trim(),
            contrastRatio: String(parsed.lighting?.contrastRatio || '').trim(),
            colorTemperature: String(parsed.lighting?.colorTemperature || '').trim(),
            quality: String(parsed.lighting?.quality || '').trim(),
            practicalSources: Array.isArray(parsed.lighting?.practicalSources) ? parsed.lighting.practicalSources.map(String).slice(0, 5) : [],
            note: String(parsed.lighting?.note || '').trim()
          },
          lensSpecs: {
            focalLengthEstimate: String(parsed.lensSpecs?.focalLengthEstimate || '').trim(),
            apertureEstimate: String(parsed.lensSpecs?.apertureEstimate || '').trim(),
            depthOfField: String(parsed.lensSpecs?.depthOfField || '').trim(),
            shotScale: String(parsed.lensSpecs?.shotScale || '').trim(),
            cameraAngle: String(parsed.lensSpecs?.cameraAngle || '').trim(),
            cameraMovementCues: String(parsed.lensSpecs?.cameraMovementCues || '').trim(),
            filmLookEstimate: String(parsed.lensSpecs?.filmLookEstimate || '').trim(),
            note: String(parsed.lensSpecs?.note || '').trim()
          }
        };
        if (triage) applyTriageToVisual(visual, triage);
        return jsonResponse({ visual, ...(triage ? { triage } : {}) }, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/frames/analyze/narrative') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a few minutes and try again.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const img = normalizeImage(body.imageBase64, body.mimeType);
        const targetLabel = [body.titleHint, body.yearHint ? `(${body.yearHint})` : ''].filter(Boolean).join(' ').trim();
        const prompt = [
          'You are a film historian and story analyst with Google Search access.',
          'Use Google Search to ground your answer in real, verifiable information about the movie or TV show depicted in this frame.',
          targetLabel ? `Target title: ${targetLabel}${body.typeHint ? ` [${body.typeHint}]` : ''}` : 'Identify the movie or TV show from the frame and verify with Google Search.',
          body.directorHint ? `Director/creator hint: ${body.directorHint}` : '',
          body.visualSummary ? `Visual description of the frame: ${body.visualSummary}` : '',
          'Return ONLY raw valid JSON (NO markdown code fences, NO prose outside JSON) with:',
          'unverified (boolean), identifiedTitle, identifiedYear, identifiedType, episodeOrTimestamp, sceneContext (2-3 short sentences), spoilerText (1-2 short sentences), narrativeSignificance (1-2 short sentences), plainEnglishTakeaway (1 short sentence), pacingLabel (2-3 words), emotionalTone (2-3 words), currentFramePositionPct (0-100 accurate to where this scene sits in the episode/movie, or null if unverified), characters (max 8 [{name, actor, roleInScene, arcNote, isSpoiler}]), storyBeats (5-7 ordered [{label, positionPct, tension, description, isCurrentFrame, isSpoiler}]), tensionCurve (10-12 points spanning 0-100 [{positionPct, tension, phase, label}]).',
          'CRITICAL ANTI-HALLUCINATION RULE: If you cannot confidently identify the EXACT real movie or TV show depicted in this frame and verify it with Google Search, DO NOT invent, guess, or write generic placeholder storyBeats, tensionCurve, characters, spoilerText, or currentFramePositionPct. Set "unverified": true, "identifiedTitle": "Unknown", empty arrays for characters/storyBeats/tensionCurve, empty strings for spoilerText/narrativeSignificance/plainEnglishTakeaway, and null for currentFramePositionPct.',
          'When verified, mark EXACTLY ONE storyBeat with "isCurrentFrame": true matching currentFramePositionPct.',
          'Keep every string concise and beginner-friendly. Do NOT invent URLs inside JSON.'
        ].filter(Boolean).join('\n');

        const thinkingLevel = resolveThinkingLevel(body.thinkingLevel, 'low');
        const useDecisions = body.useDecisions !== false;
        const narrativeBody = {
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 4096 }
        };
        const narrativeTriageInput = [
          { inline_data: { mime_type: img.mimeType, data: img.data } },
          {
            text: [
              targetLabel ? `Title hint: ${targetLabel}${body.typeHint ? ` [${body.typeHint}]` : ''}` : '',
              body.visualSummary ? `Visual summary: ${String(body.visualSummary).slice(0, 600)}` : '',
              'Classify this film/TV scene pacing, emotional tone, and spoiler risk.'
            ].filter(Boolean).join('\n')
          }
        ];
        const runNarrativeGen = async () => {
          try {
            return await callGemini(env, body.modelOverride, narrativeBody, thinkingLevel);
          } catch (err) {
            // If medium/high thinking + Search grounding times out, retry once on low thinking before failing.
            if (err?.statusCode === 504 && thinkingLevel !== 'low' && thinkingLevel !== 'minimal') {
              return await callGemini(env, body.modelOverride, narrativeBody, 'low');
            }
            throw err;
          }
        };
        const [genSettled, decSettled] = await Promise.allSettled([
          runNarrativeGen(),
          useDecisions
            ? callGeminiDecisions(env, narrativeTriageInput, buildNarrativeTriageQuestions(), body.decisionModel)
            : Promise.resolve(null)
        ]);
        if (genSettled.status !== 'fulfilled') throw genSettled.reason;
        const narrativeResult = genSettled.value;
        const decisionsTriage = decSettled.status === 'fulfilled' && decSettled.value?.answers
          ? summarizeNarrativeTriage(decSettled.value.answers, decSettled.value.model)
          : null;
        const { candidate, model } = narrativeResult;

        const text = extractText(candidate);
        const parsed = extractJsonObject(text);
        const citations = extractCitations(candidate);
        const searchQueries = Array.isArray(candidate?.groundingMetadata?.webSearchQueries)
          ? candidate.groundingMetadata.webSearchQueries.slice(0, 5)
          : [];

        if (!parsed) {
          return jsonResponse({
            narrative: {
              model,
              unverified: true,
              identifiedTitle: String(body.titleHint || 'Unknown').trim(),
              identifiedYear: String(body.yearHint || '').trim(),
              identifiedType: String(body.typeHint || 'unknown').toLowerCase(),
              episodeOrTimestamp: '',
              sceneContext: text.slice(0, 600) || 'Could not verify the exact movie or show for this frame from web search.',
              spoilerText: '',
              narrativeSignificance: '',
              plainEnglishTakeaway: '',
              pacingLabel: '',
              emotionalTone: '',
              currentFramePositionPct: null,
              characters: [],
              storyBeats: [],
              tensionCurve: [],
              citations,
              searchQueries
            }
          }, 200, cors);
        }

        const beats = (Array.isArray(parsed.storyBeats) ? parsed.storyBeats : [])
          .map((b) => ({
            label: String(b?.label || 'Story Beat').trim(),
            positionPct: Math.round(clamp(b?.positionPct, 0, 100, 50)),
            tension: Math.round(clamp(b?.tension, 0, 100, 50)),
            description: String(b?.description || '').trim(),
            isCurrentFrame: Boolean(b?.isCurrentFrame),
            isSpoiler: Boolean(b?.isSpoiler)
          }))
          .sort((a, b) => a.positionPct - b.positionPct);

        const framePos = Math.round(clamp(
          parsed.currentFramePositionPct,
          0,
          100,
          beats.find((b) => b.isCurrentFrame)?.positionPct ?? 50
        ));

        if (beats.length && !beats.some((b) => b.isCurrentFrame)) {
          let closestIdx = 0;
          let bestDist = Infinity;
          beats.forEach((b, i) => {
            const d = Math.abs(b.positionPct - framePos);
            if (d < bestDist) {
              bestDist = d;
              closestIdx = i;
            }
          });
          beats[closestIdx].isCurrentFrame = true;
        }

        const rawTitle = String(parsed.identifiedTitle || body.titleHint || 'Unknown').trim();
        const isUnknownTitle = !rawTitle || /^(unknown|unidentified|n\/a|none|untitled)$/i.test(rawTitle);
        const rawChars = (Array.isArray(parsed.characters) ? parsed.characters : []).slice(0, 8).map((c) => ({
          name: String(c?.name || 'Unknown').trim(),
          actor: String(c?.actor || '').trim(),
          roleInScene: String(c?.roleInScene || '').trim(),
          arcNote: String(c?.arcNote || '').trim(),
          isSpoiler: Boolean(c?.isSpoiler)
        }));
        const hasRealActor = rawChars.some((c) => c.actor && !/^(unknown|uncredited|n\/a)$/i.test(c.actor));
        const hasNoProof = !body.titleHint && citations.length === 0 && !String(parsed.episodeOrTimestamp || '').trim() && !hasRealActor;
        const isUnverified = isUnknownTitle || Boolean(parsed.unverified) || hasNoProof;

        if (isUnverified) {
          return jsonResponse({
            narrative: {
              model,
              unverified: true,
              identifiedTitle: isUnknownTitle ? 'Unknown' : rawTitle,
              identifiedYear: isUnknownTitle ? '' : String(parsed.identifiedYear || body.yearHint || '').trim(),
              identifiedType: String(parsed.identifiedType || body.typeHint || 'unknown').toLowerCase(),
              episodeOrTimestamp: '',
              sceneContext: 'Could not verify the exact movie or show for this frame from web search. Type the title above and re-run for real scene context, characters, and pacing.',
              spoilerText: '',
              narrativeSignificance: '',
              plainEnglishTakeaway: '',
              pacingLabel: '',
              emotionalTone: '',
              currentFramePositionPct: null,
              characters: [],
              storyBeats: [],
              tensionCurve: [],
              citations,
              searchQueries
            }
          }, 200, cors);
        }

        const narrative = {
          model,
          unverified: false,
          identifiedTitle: rawTitle,
          identifiedYear: String(parsed.identifiedYear || body.yearHint || '').trim(),
          identifiedType: String(parsed.identifiedType || body.typeHint || 'unknown').toLowerCase(),
          episodeOrTimestamp: String(parsed.episodeOrTimestamp || '').trim(),
          sceneContext: String(parsed.sceneContext || text.slice(0, 500)).trim(),
          spoilerText: String(parsed.spoilerText || '').trim(),
          narrativeSignificance: String(parsed.narrativeSignificance || '').trim(),
          plainEnglishTakeaway: String(parsed.plainEnglishTakeaway || '').trim(),
          pacingLabel: String(parsed.pacingLabel || '').trim() || decisionsTriage?.pacing?.label || '',
          emotionalTone: String(parsed.emotionalTone || '').trim() || decisionsTriage?.emotionalTone?.label || '',
          ...(decisionsTriage ? { decisionsTriage } : {}),
          currentFramePositionPct: framePos,
          characters: rawChars,
          storyBeats: beats,
          tensionCurve: (Array.isArray(parsed.tensionCurve) ? parsed.tensionCurve : [])
            .map((p) => ({
              positionPct: Math.round(clamp(p?.positionPct, 0, 100, 0)),
              tension: Math.round(clamp(p?.tension, 0, 100, 50)),
              phase: String(p?.phase || '').trim(),
              label: String(p?.label || '').trim()
            }))
            .sort((a, b) => a.positionPct - b.positionPct),
          citations,
          searchQueries
        };
        return jsonResponse({ narrative }, 200, cors);
      }

      // --- Online zero-key Subtitles ---
      if (request.method === 'GET' && pathname === '/api/subs/languages') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        return jsonResponse({ languages: getLanguages() }, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/subs/search') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const result = await searchSubtitles({
          query: body?.query,
          override: body?.override,
          language: body?.language
        });
        return jsonResponse(result, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/subs/search-stream') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        const encoder = new TextEncoder();

        const ctrl = new AbortController();
        if (request.signal) {
          request.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        }

        let writeChain = Promise.resolve();
        const writeEvent = (ev) => {
          if (ctrl.signal.aborted) return writeChain;
          writeChain = writeChain.then(async () => {
            if (ctrl.signal.aborted) return;
            try {
              await writer.write(encoder.encode(`${JSON.stringify(ev)}\n`));
            } catch {
              ctrl.abort();
            }
          });
          return writeChain;
        };

        (async () => {
          let sawDone = false;
          try {
            const finalResult = await searchSubtitlesStream({
              query: body?.query,
              override: body?.override,
              language: body?.language,
              signal: ctrl.signal,
              onEvent: (ev) => {
                if (ev && ev.type === 'done') sawDone = true;
                return writeEvent(ev);
              }
            });
            if (!sawDone && !ctrl.signal.aborted) {
              await writeEvent({ type: 'done', ...(finalResult || {}) });
            }
          } catch (err) {
            if (!ctrl.signal.aborted) {
              await writeEvent({
                type: 'error',
                error: redactSecrets(err?.message || 'Subtitle search failed', env)
              });
            }
          } finally {
            await writeChain;
            try { await writer.close(); } catch { /* already closed */ }
          }
        })();

        return new Response(readable, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            ...cors
          }
        });
      }

      if (request.method === 'POST' && pathname === '/api/subs/preview') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const result = await previewSubtitle({
          item: body?.item,
          season: body?.season,
          episode: body?.episode
        });
        return jsonResponse(result, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/subs/download') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const payload = await downloadSubtitlePayload({
          item: body?.item,
          title: body?.title,
          year: body?.year,
          season: body?.season,
          episode: body?.episode,
          language: body?.language
        });
        const cleanName = sanitizeDownloadFilename(payload?.filename);
        const content = payload?.bytes ?? '';
        return new Response(content, {
          status: 200,
          headers: {
            'Content-Type': payload?.contentType || 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="${cleanName}"`,
            'Cache-Control': 'no-store',
            ...cors
          }
        });
      }

      return jsonResponse({ error: 'Not found' }, 404, cors);
    } catch (err) {
      const msg = redactSecrets(err?.message || 'Internal error', env);
      return jsonResponse({ error: msg }, err?.statusCode || 500, cors);
    }
  }
};
