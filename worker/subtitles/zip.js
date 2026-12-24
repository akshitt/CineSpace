import { Buffer } from 'node:buffer';
import zlib from 'node:zlib';

const SUB_EXTS = new Set(['.srt', '.ass', '.ssa', '.vtt', '.sub']);
const MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024;

function getBasename(name) {
  const clean = String(name || '').replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function getExtname(name) {
  const base = getBasename(name);
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx).toLowerCase() : '';
}

function getStem(name) {
  const base = getBasename(name);
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(0, idx) : base;
}

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return Buffer.alloc(0);
}

export function extractZip(rawBuffer) {
  const buffer = toBuffer(rawBuffer);
  if (buffer.length < 22) {
    throw new Error('Invalid ZIP buffer');
  }

  // Locate End of Central Directory (0x06054b50) scanning backwards
  const minOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('ZIP End of Central Directory not found');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset >= buffer.length) {
    throw new Error('Invalid ZIP Central Directory offset');
  }

  const entries = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries && cursor + 46 <= buffer.length; i++) {
    const sig = buffer.readUInt32LE(cursor);
    if (sig !== 0x02014b50) break;

    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameBuf = buffer.subarray(cursor + 46, cursor + 46 + nameLen);
    const isUtf8 = (flags & 0x0800) !== 0;
    const name = nameBuf.toString(isUtf8 ? 'utf8' : 'latin1');

    cursor += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/') || name.endsWith('\\')) continue;
    if (localHeaderOffset + 30 > buffer.length) continue;
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) continue;

    const compressedSlice = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      if (compressedSlice.length > MAX_DECOMPRESSED_BYTES) continue;
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
      } catch {
        continue;
      }
    } else {
      continue;
    }

    entries.push({
      name,
      size: data.length || uncompressedSize,
      data,
    });
  }

  return entries;
}

function tokenize(str) {
  return String(str || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

function rankZipEntry(entry, context) {
  const lower = entry.name.toLowerCase();
  const base = getBasename(lower);
  const ext = getExtname(lower);
  let score = 0;

  if (ext === '.srt') score += 15;
  else if (ext === '.ass' || ext === '.ssa') score += 8;
  else if (ext === '.vtt') score += 6;

  if (context.season != null && context.episode != null) {
    const s = String(context.season);
    const e = String(context.episode);
    const patterns = [
      new RegExp(`s0?${s}e0?${e}\\b`, 'i'),
      new RegExp(`\\b0?${s}x0?${e}\\b`, 'i'),
      new RegExp(`s0?${s}[._ x-]?e0?${e}\\b`, 'i'),
    ];
    if (patterns.some((rx) => rx.test(base))) {
      score += 100;
    }
  }

  if (context.videoFilename) {
    const videoTokens = new Set(tokenize(getStem(context.videoFilename)));
    const entryTokens = tokenize(getStem(base));
    let overlap = 0;
    for (const t of entryTokens) {
      if (videoTokens.has(t)) overlap++;
    }
    score += overlap * 5;
  }

  // Prefer larger subtitle files over tiny readme-like or forced/hi stubs slightly
  score += Math.min(5, Math.floor(entry.data.length / 20000));
  return score;
}

function looksLikeHtmlError(buf) {
  const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  return (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    (head.startsWith('<?xml') && head.includes('<error'))
  );
}

export function extractSubtitleFromBuffer(rawBuffer, context = {}) {
  const buffer = toBuffer(rawBuffer);
  if (buffer.length === 0) {
    throw new Error('Downloaded subtitle response was empty');
  }

  // PKZip
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) {
    const allEntries = extractZip(buffer);
    const subEntries = allEntries.filter((entry) => {
      const lower = entry.name.toLowerCase();
      if (lower.includes('__macosx/')) return false;
      const ext = getExtname(lower);
      return SUB_EXTS.has(ext) && entry.data.length > 20;
    });

    if (subEntries.length === 0) {
      throw new Error('ZIP archive did not contain a valid subtitle file');
    }

    subEntries.sort((a, b) => rankZipEntry(b, context) - rankZipEntry(a, context));
    const best = subEntries[0];
    const ext = getExtname(best.name) || '.srt';
    return {
      content: best.data,
      ext,
      innerFilename: getBasename(best.name),
      allEntries: subEntries.map((e) => e.name),
    };
  }

  // Gzip
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    const unzipped = zlib.gunzipSync(buffer, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
    if (looksLikeHtmlError(unzipped)) {
      throw new Error('Provider returned an HTML page instead of a subtitle file');
    }
    return {
      content: unzipped,
      ext: context.defaultExt || '.srt',
      innerFilename: context.defaultName || 'subtitle.srt',
      allEntries: [],
    };
  }

  if (looksLikeHtmlError(buffer)) {
    throw new Error('Provider returned an HTML error page instead of a subtitle file');
  }

  return {
    content: buffer,
    ext: context.defaultExt || '.srt',
    innerFilename: context.defaultName || 'subtitle.srt',
    allEntries: [],
  };
}

export function decodeSubtitleText(rawBuffer) {
  const buffer = toBuffer(rawBuffer);
  if (buffer.length === 0) return '';

  // UTF-8 BOM
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return buffer.subarray(3).toString('utf8');
  }
  // UTF-16 LE BOM
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  // UTF-16 BE BOM
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buffer.length - 2);
    for (let i = 2; i + 1 < buffer.length; i += 2) {
      swapped[i - 2] = buffer[i + 1];
      swapped[i - 1] = buffer[i];
    }
    return swapped.toString('utf16le');
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return buffer.toString('latin1');
  }
}
