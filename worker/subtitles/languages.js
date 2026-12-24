export const LANGUAGES = [
  { code2: 'all', code3: 'all', name: 'All Languages', aliases: ['all', 'any'] },
  { code2: 'en', code3: 'eng', name: 'English', aliases: ['en', 'eng', 'english'] },
  { code2: 'hi', code3: 'hin', name: 'Hindi', aliases: ['hi', 'hin', 'hindi'] },
  { code2: 'es', code3: 'spa', name: 'Spanish', aliases: ['es', 'spa', 'spanish', 'espanol', 'español', 'spanish (latin america)', 'spanish (spain)'] },
  { code2: 'fr', code3: 'fre', name: 'French', aliases: ['fr', 'fre', 'fra', 'french', 'français', 'francais'] },
  { code2: 'de', code3: 'ger', name: 'German', aliases: ['de', 'ger', 'deu', 'german', 'deutsch'] },
  { code2: 'ar', code3: 'ara', name: 'Arabic', aliases: ['ar', 'ara', 'arabic'] },
  { code2: 'ja', code3: 'jpn', name: 'Japanese', aliases: ['ja', 'jpn', 'japanese'] },
  { code2: 'ko', code3: 'kor', name: 'Korean', aliases: ['ko', 'kor', 'korean'] },
  { code2: 'pt', code3: 'por', name: 'Portuguese', aliases: ['pt', 'por', 'portuguese'] },
  {
    code2: 'pb',
    code3: 'pob',
    name: 'Portuguese (Brazil)',
    aliases: ['pb', 'pob', 'pt-br', 'pt_br', 'ptbr', 'portuguese (brazil)', 'brazilian portuguese', 'brazillian portuguese'],
  },
  { code2: 'ru', code3: 'rus', name: 'Russian', aliases: ['ru', 'rus', 'russian'] },
  { code2: 'it', code3: 'ita', name: 'Italian', aliases: ['it', 'ita', 'italian'] },
  { code2: 'nl', code3: 'dut', name: 'Dutch', aliases: ['nl', 'dut', 'nld', 'dutch'] },
  { code2: 'tr', code3: 'tur', name: 'Turkish', aliases: ['tr', 'tur', 'turkish'] },
  { code2: 'pl', code3: 'pol', name: 'Polish', aliases: ['pl', 'pol', 'polish'] },
  {
    code2: 'zh',
    code3: 'chi',
    name: 'Chinese',
    aliases: ['zh', 'chi', 'zho', 'chs', 'cht', 'zh-cn', 'zh-tw', 'chinese', 'chinese (simplified)', 'chinese (traditional)', 'big5 code', 'chinese bg code'],
  },
  { code2: 'sv', code3: 'swe', name: 'Swedish', aliases: ['sv', 'swe', 'swedish'] },
  { code2: 'da', code3: 'dan', name: 'Danish', aliases: ['da', 'dan', 'danish'] },
  { code2: 'no', code3: 'nor', name: 'Norwegian', aliases: ['no', 'nor', 'nob', 'norwegian'] },
  { code2: 'fi', code3: 'fin', name: 'Finnish', aliases: ['fi', 'fin', 'finnish'] },
  { code2: 'cs', code3: 'ces', name: 'Czech', aliases: ['cs', 'ces', 'cze', 'czech'] },
  { code2: 'el', code3: 'ell', name: 'Greek', aliases: ['el', 'ell', 'gre', 'greek'] },
  { code2: 'he', code3: 'heb', name: 'Hebrew', aliases: ['he', 'heb', 'iw', 'hebrew'] },
  { code2: 'id', code3: 'ind', name: 'Indonesian', aliases: ['id', 'ind', 'indonesian'] },
  { code2: 'vi', code3: 'vie', name: 'Vietnamese', aliases: ['vi', 'vie', 'vietnamese'] },
  { code2: 'ro', code3: 'ron', name: 'Romanian', aliases: ['ro', 'ron', 'rum', 'romanian'] },
  { code2: 'hu', code3: 'hun', name: 'Hungarian', aliases: ['hu', 'hun', 'hungarian'] },
];

const ALIAS_MAP = new Map();
const CODE2_MAP = new Map();

for (const lang of LANGUAGES) {
  CODE2_MAP.set(lang.code2, lang);
  for (const alias of lang.aliases) {
    ALIAS_MAP.set(alias.toLowerCase(), lang);
  }
}

export function getLanguageByCode(code2) {
  return CODE2_MAP.get(String(code2 || '').toLowerCase()) || null;
}

export function normalizeLanguage(raw) {
  const str = String(raw || '').trim();
  if (!str) {
    return { code2: 'und', code3: 'und', name: 'Unknown' };
  }
  const lower = str.toLowerCase();
  const exact = ALIAS_MAP.get(lower);
  if (exact) {
    return { code2: exact.code2, code3: exact.code3, name: exact.name };
  }
  // Partial match for strings like "Chinese (Simplified)" or "Portuguese - Brazil"
  if (lower.includes('brazil')) {
    const pb = CODE2_MAP.get('pb');
    return { code2: pb.code2, code3: pb.code3, name: pb.name };
  }
  for (const [alias, lang] of ALIAS_MAP.entries()) {
    if (alias.length > 3 && lower.startsWith(alias)) {
      return { code2: lang.code2, code3: lang.code3, name: lang.name };
    }
  }
  const cleanCode = lower.replace(/[^a-z]/g, '').slice(0, 3) || 'und';
  return { code2: cleanCode.slice(0, 2), code3: cleanCode, name: str };
}

export function matchesLanguageFilter(itemCode2, filterCode2) {
  if (!filterCode2 || filterCode2 === 'all') return true;
  return String(itemCode2 || '').toLowerCase() === String(filterCode2).toLowerCase();
}
