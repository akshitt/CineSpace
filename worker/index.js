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
const DEFAULT_DECISION_MODEL = 'gemini-decision-1';
const DECISION_CONFIDENCE_THRESHOLD = 0.45;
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
    animation: 'animation',
    documentary: 'documentary',
    unknown: 'unknown'
  },
  shot_scale: {
    extreme_closeup: 'Extreme Close-Up',
    closeup: 'Close-Up',
    medium_closeup: 'Medium Close-Up',
    medium: 'Medium Shot',
    medium_wide: 'Medium-Wide',
    wide: 'Wide Shot',
    extreme_wide: 'Extreme Wide'
  },
  key_direction: {
    front_flat: 'Front key',
    three_quarter_left: 'Three-quarter left',
    three_quarter_right: 'Three-quarter right',
    side_split: 'Side / split light',
    directly_behind: 'Directly behind subject',
    overhead_top: 'Top / overhead',
    underlight: 'Bottom / underlight'
  },
  contrast_ratio: {
    low_2_1: 'Low (2:1)',
    medium_4_1: 'Balanced (4:1)',
    high_8_1: 'High (8:1)',
    extreme_12_1: 'Extreme (12:1)'
  },
  focal_length: {
    ultra_wide: '16–24mm',
    wide_28_35: '28–35mm',
    normal_40_50: '40–50mm',
    short_tele: '65–85mm',
    telephoto: '100–200mm'
  },
  aperture: {
    wide_open: 'f/1.4–2.0',
    fast_mid: 'f/2.0–2.8',
    balanced: 'f/4.0–5.6',
    deep: 'f/8.0–11'
  },
  camera_angle: {
    eye_level: 'Eye Level',
    low_angle: 'Low Angle',
    high_angle: 'High Angle',
    dutch_angle: 'Dutch Angle',
    overhead: 'Overhead',
    over_the_shoulder: 'Over-the-Shoulder'
  },
  lighting_style: {
    high_key: 'High-Key',
    low_key: 'Low-Key',
    chiaroscuro: 'Chiaroscuro',
    silhouette: 'Silhouette',
    natural_daylight: 'Natural Daylight',
    neon_cyberpunk: 'Neon / Stylized',
    golden_hour: 'Golden Hour',
    backlit: 'Backlit'
  },
  lighting_mood: {
    warm_nostalgic: 'Warm Nostalgic',
    cold_tense: 'Cold Tense',
    moody_noir: 'Moody Noir',
    eerie_horror: 'Eerie Suspense',
    vibrant_energetic: 'Vibrant Energetic',
    melancholic: 'Quiet Melancholic',
    serene_romantic: 'Soft Romantic',
    stark_clinical: 'Stark Clinical'
  },
  lighting_quality: {
    hard_directional: 'Hard directional',
    soft_diffused: 'Soft diffused',
    mixed_contrast: 'Mixed contrast',
    flat_ambient: 'Flat ambient'
  },
  color_harmony: {
    monochromatic: 'Monochromatic',
    analogous: 'Analogous',
    complementary: 'Complementary',
    teal_and_orange: 'Teal & Orange',
    triadic: 'Triadic',
    split_complementary: 'Split-Complementary',
    desaturated_neutral: 'Desaturated Neutral'
  },
  composition_style: {
    rule_of_thirds: 'Rule of Thirds',
    center_symmetry: 'Center Symmetry',
    leading_lines: 'Leading Lines',
    framing_within_frame: 'Frame in Frame',
    negative_space: 'Negative Space',
    diagonal_dynamic: 'Dynamic Diagonal'
  },
  depth_of_field: {
    razor_shallow: 'Razor shallow',
    shallow: 'Shallow',
    moderate: 'Moderate',
    deep_focus: 'Deep focus'
  },
  aspect_ratio: {
    scope_239: '2.39:1 Scope',
    univisium_200: '2.00:1 Univisium',
    flat_185: '1.85:1 Flat',
    standard_178: '1.78:1 (16:9)',
    academy_133: '1.33:1 Academy',
    vertical_cropped: 'Vertical / Cropped'
  },
  recommended_thinking: {
    low: 'low',
    medium: 'medium',
    high: 'high'
  }
};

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
      instructions: 'What media format best matches this frame?',
      criteria: {
        movie: 'Feature film still, typically cinematic framing and color grade.',
        series: 'Live-action television or streaming series episode frame.',
        animation: '2D, 3D, stop-motion, or anime frame.',
        documentary: 'Real-world documentary, archival, or interview footage.',
        unknown: 'Cannot tell from this frame alone.'
      }
    },
    shot_scale: {
      type: 'choice',
      instructions: 'Which camera shot scale describes this frame?',
      criteria: {
        extreme_closeup: 'Tight detail of eyes, hand, or small object.',
        closeup: 'Subject face or head fills most of the frame.',
        medium_closeup: 'Chest or shoulders up.',
        medium: 'Waist up or small group conversation.',
        medium_wide: 'Full body or knees-up with readable surrounding room.',
        wide: 'Full bodies and substantial surrounding environment.',
        extreme_wide: 'Landscape, cityscape, or tiny distant figures.'
      }
    },
    key_direction: {
      type: 'choice',
      instructions: 'Where is the dominant key light coming from relative to the subject?',
      criteria: {
        front_flat: 'From near the camera axis lighting the face evenly.',
        three_quarter_left: 'Angled from camera-left side.',
        three_quarter_right: 'Angled from camera-right side.',
        side_split: 'Strong 90-degree side light splitting lit and shadow halves.',
        directly_behind: 'Behind the subject creating backlight or silhouette.',
        overhead_top: 'Directly from above (ceiling fixture, noon sun).',
        underlight: 'From below the subject face.'
      }
    },
    contrast_ratio: {
      type: 'choice',
      instructions: 'Classify the visual key-to-shadow contrast ratio.',
      criteria: {
        low_2_1: 'Low (2:1) — bright, even fill and soft shallow shadows.',
        medium_4_1: 'Balanced (4:1) — natural cinematic modeling.',
        high_8_1: 'High (8:1) — deep dramatic shadows and bright highlights.',
        extreme_12_1: 'Extreme (12:1) — crushing blacks or pure silhouette contrast.'
      }
    },
    focal_length: {
      type: 'choice',
      instructions: 'Estimate the equivalent full-frame focal length of the lens.',
      criteria: {
        ultra_wide: '16–24mm — expansive space, noticeable edge distortion.',
        wide_28_35: '28–35mm — wide room context with natural perspective.',
        normal_40_50: '40–50mm — human-eye natural perspective.',
        short_tele: '65–85mm — flattering compression for portraits/mediums.',
        telephoto: '100–200mm — strong background compression and flat planes.'
      }
    },
    aperture: {
      type: 'choice',
      instructions: 'Estimate the likely shooting aperture based on background blur.',
      criteria: {
        wide_open: 'f/1.4–2.0 — very creamy bokeh, razor-thin focus.',
        fast_mid: 'f/2.0–2.8 — clear subject separation, soft background.',
        balanced: 'f/4.0–5.6 — clean subject with readable environment.',
        deep: 'f/8.0–11 — sharp foreground through distant background.'
      }
    },
    camera_angle: {
      type: 'choice',
      instructions: 'What is the primary camera angle?',
      criteria: {
        eye_level: 'Neutral angle aligned with the subject eye line.',
        low_angle: 'Camera looks upward at the subject.',
        high_angle: 'Camera looks downward at the subject.',
        dutch_angle: 'Noticeably tilted horizon line.',
        overhead: 'Top-down or bird-eye perspective.',
        over_the_shoulder: 'Framed behind one character shoulder facing another.'
      }
    },
    lighting_style: {
      type: 'choice',
      instructions: 'Which lighting style dominates this frame?',
      criteria: {
        high_key: 'Bright, even illumination with minimal harsh shadows.',
        low_key: 'Predominantly dark scene with strong shadow areas.',
        chiaroscuro: 'Dramatic high-contrast interplay of bright light and deep shadow.',
        silhouette: 'Subject is dark outline against a much brighter background.',
        natural_daylight: 'Motivated outdoor or window daylight.',
        neon_cyberpunk: 'Saturated artificial neon, magenta, cyan, or club lighting.',
        golden_hour: 'Warm low-angle sunrise or sunset glow.',
        backlit: 'Strong light source behind the subject creating rim glow or haze.'
      }
    },
    lighting_mood: {
      type: 'choice',
      instructions: 'Which 2-word emotional mood best fits the lighting?',
      criteria: {
        warm_nostalgic: 'Warm amber tones evoking comfort or memory.',
        cold_tense: 'Cool blues/greens creating tension or detachment.',
        moody_noir: 'Brooding, shadowy, mysterious atmosphere.',
        eerie_horror: 'Unsettling, ominous, or suspenseful shadows.',
        vibrant_energetic: 'Punchy, lively, saturated color energy.',
        melancholic: 'Muted, understated, reflective or sad tone.',
        serene_romantic: 'Soft, gentle, calm, or intimate glow.',
        stark_clinical: 'Harsh, neutral, sterile, or bureaucratic look.'
      }
    },
    lighting_quality: {
      type: 'choice',
      instructions: 'How would you classify the shadow edge quality?',
      criteria: {
        hard_directional: 'Crisp, sharp-edged shadows from a small or direct light.',
        soft_diffused: 'Smooth, gradual shadow falloff.',
        mixed_contrast: 'Both soft ambient fill and distinct harder accents.',
        flat_ambient: 'Minimal directional shadows; evenly lit.'
      }
    },
    color_harmony: {
      type: 'choice',
      instructions: 'Which color harmony scheme best matches the palette?',
      criteria: {
        monochromatic: 'Variations of one dominant hue.',
        analogous: 'Neighboring hues on the color wheel.',
        complementary: 'Two opposing hues creating contrast.',
        teal_and_orange: 'Classic warm skin/amber vs cool teal/cyan shadows.',
        triadic: 'Three balanced hues spaced around the color wheel.',
        split_complementary: 'One base hue paired with two colors adjacent to its opposite.',
        desaturated_neutral: 'Muted greys, blacks, whites, or earthy neutrals.'
      }
    },
    composition_style: {
      type: 'choice',
      instructions: 'Which primary composition structure organizes this frame?',
      criteria: {
        rule_of_thirds: 'Key subject aligned on off-center thirds intersections.',
        center_symmetry: 'Centered subject or strong bilateral symmetry.',
        leading_lines: 'Architecture, roads, or geometry pulling eyes to the subject.',
        framing_within_frame: 'Doorway, window, arch, or objects framing the subject.',
        negative_space: 'Subject isolated within large empty space.',
        diagonal_dynamic: 'Strong diagonal lines conveying motion or tension.'
      }
    },
    depth_of_field: {
      type: 'choice',
      instructions: 'How deep is the apparent focus plane?',
      criteria: {
        razor_shallow: 'Background dissolves into heavy bokeh; tiny focus sliver.',
        shallow: 'Subject sharp with clearly softened background.',
        moderate: 'Subject and nearby midground readable; distant BG soft.',
        deep_focus: 'Foreground, midground, and background all relatively sharp.'
      }
    },
    aspect_ratio: {
      type: 'choice',
      instructions: 'Estimate the visible image aspect ratio.',
      criteria: {
        scope_239: 'Ultra-wide anamorphic ~2.35–2.40:1.',
        univisium_200: 'Modern streaming wide ~2.00:1.',
        flat_185: 'Standard theatrical ~1.85:1.',
        standard_178: 'Widescreen TV ~16:9.',
        academy_133: 'Classic boxy ~4:3.',
        vertical_cropped: 'Portrait, square, or heavily cropped still.'
      }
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
      criteria: {
        '1': 'Minimal or flat frame with one simple focal point.',
        '2': 'Straightforward staging and standard lighting.',
        '3': 'Balanced depth layers and deliberate lighting.',
        '4': 'Rich multi-plane blocking with expressive color/light.',
        '5': 'Highly intricate masterpiece-level staging and atmosphere.'
      }
    },
    emotional_intensity: {
      type: 'score',
      instructions: 'Rate visible dramatic tension/emotional intensity from 1 (calm/neutral) to 5 (peak crisis/climax).',
      criteria: {
        '1': 'Quiet, neutral, or establishing calm.',
        '2': 'Mild mood or everyday dialogue.',
        '3': 'Noticeable emotional weight or subtle unease.',
        '4': 'Strong conflict, grief, fear, or high stakes.',
        '5': 'Extreme peak tension, violence, or climax.'
      }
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
    detectedType: { type: 'STRING' },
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
      properties: { type: { type: 'STRING' }, explanation: { type: 'STRING' } },
      required: ['type', 'explanation']
    },
    composition: {
      type: 'OBJECT',
      properties: {
        style: { type: 'STRING' },
        techniques: { type: 'ARRAY', items: { type: 'STRING' } },
        framing: { type: 'STRING' },
        aspectRatioEstimate: { type: 'STRING' },
        depthLayers: { type: 'ARRAY', items: { type: 'STRING' } },
        focalPoint: {
          type: 'OBJECT',
          properties: { x: { type: 'NUMBER' }, y: { type: 'NUMBER' }, description: { type: 'STRING' } },
          required: ['x', 'y', 'description']
        },
        note: { type: 'STRING' }
      },
      required: ['style', 'techniques', 'framing', 'aspectRatioEstimate', 'depthLayers', 'focalPoint', 'note']
    },
    lighting: {
      type: 'OBJECT',
      properties: {
        style: { type: 'STRING' },
        mood: { type: 'STRING' },
        keyDirection: { type: 'STRING' },
        contrastRatio: { type: 'STRING' },
        colorTemperature: { type: 'STRING' },
        quality: { type: 'STRING' },
        practicalSources: { type: 'ARRAY', items: { type: 'STRING' } },
        note: { type: 'STRING' }
      },
      required: ['style', 'mood', 'keyDirection', 'contrastRatio', 'colorTemperature', 'quality', 'practicalSources', 'note']
    },
    lensSpecs: {
      type: 'OBJECT',
      properties: {
        focalLengthEstimate: { type: 'STRING' },
        apertureEstimate: { type: 'STRING' },
        depthOfField: { type: 'STRING' },
        shotScale: { type: 'STRING' },
        cameraAngle: { type: 'STRING' },
        cameraMovementCues: { type: 'STRING' },
        filmLookEstimate: { type: 'STRING' },
        note: { type: 'STRING' }
      },
      required: ['focalLengthEstimate', 'apertureEstimate', 'depthOfField', 'shotScale', 'cameraAngle', 'cameraMovementCues', 'filmLookEstimate', 'note']
    }
  },
  required: ['detectedTitle', 'detectedYear', 'detectedType', 'confidence', 'sceneSummary', 'colors', 'colorHarmony', 'composition', 'lighting', 'lensSpecs']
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
          'You are a friendly film analyst writing for a casual movie fan / beginner.',
          'Analyze this movie or TV show frame strictly from what is visible.',
          hintLines.length ? hintLines.join('\n') : 'No title provided; detect it if recognizable or use "Unknown".',
          'CRITICAL STYLE RULES: Short, scannable, beginner-friendly UI labels — NEVER paragraphs, NEVER think out loud.',
          '- colors: 5 to 6 prominent colors ordered by share. Short 2-word names, exact #RRGGBB hex WITH leading "#" matching the actual pixels (never repeat the same hex), integer percentage summing near 100, role ("dominant", "secondary", "accent", "shadow", "highlight").',
          '- colorHarmony: type + 1 short plain-English sentence (max 16 words).',
          '- composition: style (2-4 words), techniques (2-4 short pills), framing (max 10 words), aspectRatioEstimate, depthLayers (3 short chips FG/MG/BG), focalPoint (x, y, max 6 words), note (max 15 words).',
          '- lighting: style (2-4 words), mood (2 WORDS MAX), keyDirection (2-4 words), contrastRatio (e.g. "High (8:1)"), colorTemperature (e.g. "Warm 3200K + Cool 6500K"), quality (2-4 words), practicalSources (2-3 short tags), note (max 15 words).',
          '- lensSpecs: focalLengthEstimate (e.g. "35–50mm"), apertureEstimate (e.g. "f/2.0–2.8"), depthOfField (1-3 words), shotScale (1-3 words), cameraAngle (1-2 words), cameraMovementCues (2-3 words), filmLookEstimate (2-3 words), note (max 14 words).'
        ].join('\n');

        const thinkingLevel = resolveThinkingLevel(body.thinkingLevel, 'minimal');
        const useDecisions = body.useDecisions !== false;
        const triageInput = [{ type: 'image', data: img.data, mime_type: img.mimeType }];
        if (hintLines.length) triageInput.push({ type: 'text', text: hintLines.join(' | ') });

        const [visualOutcome, triageOutcome] = await Promise.allSettled([
          callGemini(env, body.modelOverride, {
            contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
            generationConfig: { temperature: 0.2, maxOutputTokens: 2500, responseMimeType: 'application/json', responseSchema: VISUAL_SCHEMA }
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
        if (!parsed) return jsonResponse({ error: 'Could not parse visual analysis JSON.' }, 502, cors);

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
          'identifiedTitle, identifiedYear, identifiedType, episodeOrTimestamp, sceneContext (2-3 short sentences), spoilerText (1-2 short sentences), narrativeSignificance (1-2 short sentences), plainEnglishTakeaway (1 short sentence), pacingLabel (2-3 words), emotionalTone (2-3 words), currentFramePositionPct (0-100 accurate to where this scene sits in the episode/movie), characters (max 8 [{name, actor, roleInScene, arcNote, isSpoiler}]), storyBeats (5-7 ordered [{label, positionPct, tension, description, isCurrentFrame, isSpoiler}]), tensionCurve (10-12 points spanning 0-100 [{positionPct, tension, phase, label}]).',
          'Mark EXACTLY ONE storyBeat with "isCurrentFrame": true matching currentFramePositionPct.',
          'Keep every string concise and beginner-friendly. Do NOT invent URLs inside JSON.'
        ].filter(Boolean).join('\n');

        const thinkingLevel = resolveThinkingLevel(body.thinkingLevel, 'low');
        const { candidate, model } = await callGemini(env, body.modelOverride, {
          contents: [{ role: 'user', parts: [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 4096 }
        }, thinkingLevel);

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
              identifiedTitle: String(body.titleHint || 'Unknown').trim(),
              identifiedYear: String(body.yearHint || '').trim(),
              identifiedType: String(body.typeHint || 'unknown').toLowerCase(),
              episodeOrTimestamp: '',
              sceneContext: text.slice(0, 600) || 'Unable to retrieve structured narrative context for this frame.',
              spoilerText: '',
              narrativeSignificance: '',
              plainEnglishTakeaway: '',
              pacingLabel: '',
              emotionalTone: '',
              currentFramePositionPct: 50,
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

        const narrative = {
          model,
          identifiedTitle: String(parsed.identifiedTitle || body.titleHint || 'Unknown').trim(),
          identifiedYear: String(parsed.identifiedYear || body.yearHint || '').trim(),
          identifiedType: String(parsed.identifiedType || body.typeHint || 'unknown').toLowerCase(),
          episodeOrTimestamp: String(parsed.episodeOrTimestamp || '').trim(),
          sceneContext: String(parsed.sceneContext || text.slice(0, 500)).trim(),
          spoilerText: String(parsed.spoilerText || '').trim(),
          narrativeSignificance: String(parsed.narrativeSignificance || '').trim(),
          plainEnglishTakeaway: String(parsed.plainEnglishTakeaway || '').trim(),
          pacingLabel: String(parsed.pacingLabel || '').trim(),
          emotionalTone: String(parsed.emotionalTone || '').trim(),
          currentFramePositionPct: framePos,
          characters: (Array.isArray(parsed.characters) ? parsed.characters : []).slice(0, 8).map((c) => ({
            name: String(c?.name || 'Unknown').trim(),
            actor: String(c?.actor || '').trim(),
            roleInScene: String(c?.roleInScene || '').trim(),
            arcNote: String(c?.arcNote || '').trim(),
            isSpoiler: Boolean(c?.isSpoiler)
          })),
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
