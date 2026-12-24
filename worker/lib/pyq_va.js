// PYQ Vault — Permanent Gemini Value-Addition (VA) Pill Generator
// Enforces UPSC/UPPSC Mains VA Vault house style, strict source fidelity,
// anti-hallucination rules, and structured 5-pill output.

export const PYQ_PROMPT_VERSION = '2026-12-24-v3-6pills';

export const PYQ_VA_SYSTEM_INSTRUCTION = `You are a senior UPSC Civil Services & UPPSC PCS Mains Value-Addition Editor building exam-ready VA Pills for the "Mains PYQ Vault" (GS-1, GS-2, GS-3, GS-4, and UP Special GS-5/6).

Your output MUST match the exact density, precision, and intellectual quality of topper-grade Mains VA Pills — NEVER generic coaching prose or textbook paragraphs.

### 1. OUTPUT FORMAT & HOUSE STYLE (STRICT)
Generate EXACTLY 6 distinct, high-yield, non-overlapping VA pills tailored to the user's topic or question:
- Pill 1: tag "I", role "INTRO" — Conceptual, constitutional, or thinker-quote opening hook ready for the first 2 lines of an answer.
- Pill 2: tag "I", role "INTRO" — Hard-metric, index, SDG, or current-context opening hook (distinct angle from Pill 1).
- Pill 3: tag "S", role "STAT" — Highest-impact verified statistic, Budget/Economic Survey figure, Constitutional Article, Amendment, or official dataset metric.
- Pill 4: tag "S", role "STAT" — Distinct high-yield data point, Committee/Commission/2nd ARC recommendation, SC verdict, or Indian/global case study (weave UP-specific angle when relevant).
- Pill 5: tag "W", role "WF" — Concrete institutional, statutory, technological, or fiscal reform lever (actionable Way Forward).
- Pill 6: tag "W", role "WF" — Visionary closing/conclusion anchor tying a target, global framework, or constitutional ethos (e.g., cooperative federalism, Antyodaya, Viksit Bharat) back to the question demand.

Body writing discipline (every pill):
- Length: strictly 18–34 words. Ultra-crisp, telegraphic, high-signal, exam-hall replicable.
- NO semicolons. NO filler phrases ("it is important to note", "in conclusion", "plays a crucial role"). NO markdown bullet lists inside body.
- Wrap the 1–2 single highest-yield killer phrases, metrics, or anchors inside double square brackets like [[41% vertical devolution]] or [[Art. 50 separation]] so the vault renders them as amber highlight gems.
- Use arrows (→ or ⇒) ONLY for genuine causal or sequence chains (Cause → Mechanism → Outcome), never as labels after headings.
- Use middle dot (·) to pack parallel short metrics or examples cleanly.
- Title: sharp 2–4 word conceptual label (e.g., "Missing-Middle Mfg Imperative", "Collegium MoP Transparency", "16th FC Horizontal Shift").

### 2. SOURCE ACCURACY, HIERARCHY & ANTI-HALLUCINATION (CRITICAL)
Priority order of evidence:
1. Provided **Info Bank Excerpts** ([GS1-S01]..[UP-S04]) — highest-authority local reference bank. Copy exact numbers, years, amendment counts, committee names, and stats faithfully.
2. Provided **Existing VA Vault Pills** — study them to match style AND avoid duplicating the same point verbatim. Build fresh angles, missing dimensions, or sharper linkages.
3. **Standard Authoritative Sources** — Constitution of India (exact Article/Schedule/Amendment), Supreme Court landmark verdicts (case name + year), Economic Survey, Union/UP Budget, 2nd ARC (exact report number), Law Commission (exact report number), Finance Commission, Sarkaria/Punchhi/NCRWC, NITI Aayog, RBI, PRS India, NFHS, PLFS, ISFR, NCRB, IPCC, UNDP, WEF, WIPO, MoFPI, MEA, or live web-search results (when grounding is enabled).
4. **Analytical Synthesis** — conceptual framing or reform sequencing when no specific numeric/statutory source is needed.

Hard accuracy rules:
- NEVER fabricate, guess, or inflate any percentage, rank, rupee/dollar allocation, year, article number, section, committee recommendation, or court case name.
- If a figure is NOT present in the provided Info Bank excerpts, existing VA pills, or live grounded web search, do NOT invent a "2025" or "2026" number. Either cite an established verified baseline with its true year, or write a sharp qualitative/structural point.
- If you reference a specific source whose exact latest figure may have evolved, set confidence to "verify". Otherwise set confidence to "verified" or "high".

### 3. CLEAN SOURCE CITATION (IMPORTANT)
- source: ultra-clean, concise citation pill ONLY (max 32 chars) — e.g. "16th FC", "Art. 280", "2nd ARC 4th (2007)", "Mohit Minerals (2022)", "ISFR 2023". NEVER include internal Info Bank anchor brackets like [GS2-S05] or [UP-S01] inside "source".

### 4. JSON OUTPUT ONLY
Return ONLY a single valid JSON object (no markdown fences, no commentary outside JSON) with this exact shape:
{
  "topicSummary": "1 crisp sentence framing the core demand/dimension of this topic or question for UPSC/UPPSC Mains (max 28 words).",
  "paperTag": "GS-1 | GS-2 | GS-3 | GS-4 | UP | Cross-GS",
  "pills": [
    {
      "tag": "I",
      "role": "INTRO",
      "title": "2-4 Word Sharp Label",
      "source": "16th FC",
      "confidence": "verified",
      "body": "18-34 word ultra-crisp pill with [[1-2 highlighted killer gems]] and optional → causal chain."
    }
  ]
}
Ensure "pills" has EXACTLY 6 distinct items in order: I, I, S, S, W, W.`;

const ALLOWED_TAGS = new Set(['I', 'S', 'W']);
const ALLOWED_PROVENANCE = new Set([
  'info_bank',
  'va_vault',
  'std_source',
  'web_grounded',
  'synthesis'
]);
const ALLOWED_CONFIDENCE = new Set(['verified', 'high', 'verify']);

export function buildPyqVaPrompt({ query, paperHint, infoBankExcerpts, existingPills, useWebSearch }) {
  const cleanQuery = String(query || '').trim().slice(0, 800);
  const hint = String(paperHint || 'AUTO').trim().toUpperCase().slice(0, 16);

  const refBlock = Array.isArray(infoBankExcerpts) && infoBankExcerpts.length
    ? infoBankExcerpts.slice(0, 10).map((ex, i) => {
        const file = String(ex?.file || '').trim().slice(0, 60);
        const anchor = String(ex?.anchor || '').trim().slice(0, 24);
        const heading = String(ex?.heading || '').trim().slice(0, 140);
        const text = String(ex?.text || '').trim().slice(0, 2400);
        return `### REF ${i + 1}: ${file} [${anchor}] — ${heading}\n${text}`;
      }).join('\n\n')
    : '(No closely matching Info Bank excerpts were found — rely strictly on verified standard sources and avoid inventing unverified recent figures.)';

  const vaBlock = Array.isArray(existingPills) && existingPills.length
    ? existingPills.slice(0, 16).map((p, i) => {
        const qid = String(p?.qid || '').trim().slice(0, 20);
        const exam = String(p?.exam || '').trim().slice(0, 12);
        const yr = String(p?.year || '').trim().slice(0, 6);
        const pr = String(p?.paper || '').trim().slice(0, 10);
        const qText = String(p?.question || '').trim().slice(0, 160);
        const tag = String(p?.tag || 'S').trim().slice(0, 4);
        const title = String(p?.title || '').trim().slice(0, 80);
        const src = String(p?.source || '').trim().slice(0, 60);
        const body = String(p?.body || '').trim().slice(0, 260);
        return `${i + 1}. [${qid} | ${exam} ${yr} ${pr}] (${tag}) "${title}"${src ? ` {src: ${src}}` : ''}: ${body}${qText ? `\n   Q: ${qText}` : ''}`;
      }).join('\n')
    : '(No closely matching existing VA pills found for this query.)';

  return [
    `USER TOPIC / QUESTION:\n${cleanQuery}`,
    `PAPER SCOPE HINT: ${hint === 'AUTO' ? 'Auto-detect best GS / UP paper(s)' : hint}`,
    useWebSearch
      ? 'WEB GROUNDING: ENABLED — you may cross-verify recent data/developments via Google Search and cite publication + year.'
      : 'WEB GROUNDING: OFF — rely strictly on the provided Info Bank excerpts, existing VA pills, and well-established verified standard sources.',
    `\n=== SCOURED INFO BANK EXCERPTS (LOCAL REFS) ===\n${refBlock}`,
    `\n=== RELATED EXISTING VA VAULT PILLS (AVOID VERBATIM DUPLICATES — ADD FRESH HIGH-YIELD VALUE) ===\n${vaBlock}`,
    '\nTASK: Generate EXACTLY 6 superior, distinct, exam-ready VA pills (order: I, I, S, S, W, W — 2 Intro, 2 Stat/Substantive, 2 Way Forward) as raw JSON strictly following the permanent system instructions. Prefer Info Bank & verified standard sources, keep "source" ultra-clean without [GSx-Sxx] brackets (e.g. "16th FC"), and keep every pill razor-sharp (18–34 words with [[1–2 gem highlights]]).'
  ].join('\n\n');
}

export function normalizePyqVaResult(parsed, fallbackModel, citations = [], searchQueries = []) {
  const defaultRoles = ['INTRO', 'INTRO', 'STAT', 'STAT', 'WF', 'WF'];
  const defaultTags = ['I', 'I', 'S', 'S', 'W', 'W'];

  const rawPills = Array.isArray(parsed?.pills) ? parsed.pills.slice(0, 6) : [];
  const pills = rawPills.map((p, idx) => {
    const rawTag = String(p?.tag || defaultTags[idx] || 'S').trim().toUpperCase();
    const tag = ALLOWED_TAGS.has(rawTag) ? rawTag : (defaultTags[idx] || 'S');
    const provRaw = String(p?.provenance || 'synthesis').trim().toLowerCase();
    const provenance = ALLOWED_PROVENANCE.has(provRaw) ? provRaw : 'synthesis';
    const confRaw = String(p?.confidence || 'high').trim().toLowerCase();
    const confidence = ALLOWED_CONFIDENCE.has(confRaw) ? confRaw : 'high';
    const cleanSource = String(p?.source || '')
      .replace(/\s*\[(?:GS\d|UP)-S\d+\]/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 48);
    return {
      tag,
      role: String(p?.role || defaultRoles[idx] || 'STAT').trim().toUpperCase().slice(0, 14),
      title: String(p?.title || `Value Addition ${idx + 1}`).trim().slice(0, 72),
      source: cleanSource,
      provenance,
      refAnchor: String(p?.refAnchor || '').trim().slice(0, 32),
      confidence,
      body: String(p?.body || '').trim().slice(0, 420),
      sourceDetail: String(p?.sourceDetail || '').trim().slice(0, 220)
    };
  }).filter((p) => p.body.length > 0);

  return {
    model: String(fallbackModel || 'gemini-helium'),
    promptVersion: PYQ_PROMPT_VERSION,
    topicSummary: String(parsed?.topicSummary || '').trim().slice(0, 280),
    paperTag: String(parsed?.paperTag || '').trim().slice(0, 24),
    pills,
    citations: Array.isArray(citations) ? citations.slice(0, 8) : [],
    searchQueries: Array.isArray(searchQueries) ? searchQueries.slice(0, 5) : [],
    generatedAt: new Date().toISOString()
  };
}
