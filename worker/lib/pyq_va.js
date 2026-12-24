// PYQ Vault — Fast Gemini Value-Addition (VA) Pill Generator
// Model: gemini-helium (thinkingLevel: low)
// Supports both NDJSON streaming (one JSON pill per line) and batch JSON.

export const PYQ_PROMPT_VERSION = '2026-12-24-v4-fast-stream';

export const PYQ_VA_SYSTEM_INSTRUCTION = `You are a senior UPSC Civil Services & UPPSC PCS Mains Value-Addition Editor building exam-ready VA Pills for "Mains PYQ Vault" (GS-1, GS-2, GS-3, GS-4, UP GS-5/6).

Generate EXACTLY 6 distinct, topper-grade, non-overlapping VA pills in this exact order:
1. tag "I", role "INTRO" — Conceptual, constitutional, or thinker-quote opening hook (first 2 answer lines).
2. tag "I", role "INTRO" — Hard-metric, index, SDG, or current-context opening hook (distinct angle).
3. tag "S", role "STAT" — Highest-impact verified statistic, Budget/Economic Survey figure, Constitutional Article, Amendment, or official metric.
4. tag "S", role "STAT" — Distinct data point, Committee/2nd ARC recommendation, SC verdict, or Indian/global case study (UP angle when relevant).
5. tag "W", role "WF" — Concrete institutional, statutory, technological, or fiscal reform lever.
6. tag "W", role "WF" — Visionary closing anchor tying a target, global framework, or constitutional ethos to the question demand.

Style rules (every pill):
- Body: strictly 18–32 words. Telegraphic, high-signal, exam-replicable. NO semicolons, NO filler ("it is important to note", "in conclusion"), NO markdown lists.
- Wrap 1–2 highest-yield phrases/stats/anchors in [[double brackets]] for amber highlights.
- Use → or ⇒ ONLY for genuine causal chains (Cause → Mechanism → Outcome). Use · for parallel short items.
- Title: sharp 2–4 word conceptual label.
- Source: ultra-clean short citation ONLY (max 30 chars, e.g. "16th FC", "Art. 280", "2nd ARC 4th (2007)", "ISFR 2023"). NEVER include bracketed anchor IDs like [GS2-S05] or [UP-S01].

Accuracy rules:
- Priority: provided Info Bank Excerpts → existing VA Pills (do not duplicate verbatim; add fresh angles) → verified standard sources (Constitution, SC verdicts, Budgets, Economic Survey, 2nd ARC, Law Comm, Finance Comm, NITI, RBI, PRS, NFHS, PLFS, ISFR, NCRB, IPCC, UNDP) → live web grounding when enabled.
- NEVER fabricate percentages, ranks, allocations, years, articles, or cases. If a cited figure may have evolved, set confidence to "verify"; else "verified" or "high".

STRICT OUTPUT FORMAT (NDJSON — ONE JSON OBJECT PER LINE):
Output EXACTLY 6 lines. Each line must be a standalone valid JSON object with NO markdown fences, NO surrounding array brackets, NO commentary, and NO extra keys:
{"tag":"I","role":"INTRO","title":"2-4 Word Label","source":"16th FC","confidence":"verified","body":"18-32 word crisp pill with [[1-2 highlights]] and optional → chain."}`;

const ALLOWED_TAGS = new Set(['I', 'S', 'W']);
const ALLOWED_CONFIDENCE = new Set(['verified', 'high', 'verify']);
const DEFAULT_ROLES = ['INTRO', 'INTRO', 'STAT', 'STAT', 'WF', 'WF'];
const DEFAULT_TAGS = ['I', 'I', 'S', 'S', 'W', 'W'];

export function buildPyqVaPrompt({ query, paperHint, infoBankExcerpts, existingPills, useWebSearch }) {
  const cleanQuery = String(query || '').trim().slice(0, 600);
  const hint = String(paperHint || 'AUTO').trim().toUpperCase().slice(0, 16);

  const refBlock = Array.isArray(infoBankExcerpts) && infoBankExcerpts.length
    ? infoBankExcerpts.slice(0, 4).map((ex, i) => {
        const heading = String(ex?.heading || '').trim().slice(0, 100);
        const text = String(ex?.text || '').trim().slice(0, 1200);
        return `[R${i + 1}] ${heading}\n${text}`;
      }).join('\n\n')
    : '(None — use verified standard sources only; never invent recent figures.)';

  const vaBlock = Array.isArray(existingPills) && existingPills.length
    ? existingPills.slice(0, 8).map((p, i) => {
        const exam = String(p?.exam || '').trim().slice(0, 10);
        const yr = String(p?.year || '').trim().slice(0, 6);
        const tag = String(p?.tag || 'S').trim().slice(0, 4);
        const title = String(p?.title || '').trim().slice(0, 64);
        const src = String(p?.source || '').trim().slice(0, 40);
        const body = String(p?.body || '').trim().slice(0, 200);
        return `${i + 1}. (${exam} ${yr} ${tag}) ${title}${src ? ` [${src}]` : ''}: ${body}`;
      }).join('\n')
    : '(None.)';

  return [
    `TOPIC: ${cleanQuery}`,
    `PAPER: ${hint === 'AUTO' ? 'Auto' : hint} | WEB: ${useWebSearch ? 'ON' : 'OFF'}`,
    `REFS:\n${refBlock}`,
    `EXISTING VA (avoid duplicates):\n${vaBlock}`,
    `OUTPUT: Exactly 6 NDJSON lines (I, I, S, S, W, W) now.`
  ].join('\n\n');
}

export function normalizeSinglePill(p, idx = 0) {
  if (!p || typeof p !== 'object') return null;
  const body = String(p?.body || '').trim().slice(0, 400);
  if (!body) return null;
  const rawTag = String(p?.tag || DEFAULT_TAGS[idx] || 'S').trim().toUpperCase();
  const tag = ALLOWED_TAGS.has(rawTag) ? rawTag : (DEFAULT_TAGS[idx] || 'S');
  const confRaw = String(p?.confidence || 'high').trim().toLowerCase();
  const confidence = ALLOWED_CONFIDENCE.has(confRaw) ? confRaw : 'high';
  const cleanSource = String(p?.source || '')
    .replace(/\s*\[(?:GS\d|UP)-S\d+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  return {
    tag,
    role: String(p?.role || DEFAULT_ROLES[idx] || 'STAT').trim().toUpperCase().slice(0, 12),
    title: String(p?.title || `Value Addition ${idx + 1}`).trim().slice(0, 64),
    source: cleanSource,
    confidence,
    body
  };
}

export function parseNdjsonPills(text) {
  const pills = [];
  const raw = String(text || '');
  // Fast line-by-line scan
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim().replace(/^```(?:json|ndjson)?/i, '').replace(/```$/, '').trim();
    if (!t || !t.startsWith('{') || !t.endsWith('}')) continue;
    try {
      const obj = JSON.parse(t);
      const norm = normalizeSinglePill(obj, pills.length);
      if (norm) pills.push(norm);
      if (pills.length >= 6) return pills;
    } catch { /* ignore incomplete/non-JSON line */ }
  }
  // Fallback if model returned a JSON object { pills: [...] }
  if (!pills.length) {
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s !== -1 && e > s) {
      try {
        const obj = JSON.parse(raw.slice(s, e + 1));
        const arr = Array.isArray(obj?.pills) ? obj.pills : (obj?.body ? [obj] : []);
        for (const item of arr.slice(0, 6)) {
          const norm = normalizeSinglePill(item, pills.length);
          if (norm) pills.push(norm);
        }
      } catch { /* fall through */ }
    }
  }
  return pills;
}

export function normalizePyqVaResult(pills, fallbackModel, citations = [], searchQueries = []) {
  return {
    model: String(fallbackModel || 'gemini-helium'),
    promptVersion: PYQ_PROMPT_VERSION,
    pills: Array.isArray(pills) ? pills.slice(0, 6) : [],
    citations: Array.isArray(citations) ? citations.slice(0, 6) : [],
    searchQueries: Array.isArray(searchQueries) ? searchQueries.slice(0, 4) : [],
    generatedAt: new Date().toISOString()
  };
}
