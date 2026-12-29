const fs = require('node:fs/promises');
const { TextDecoder } = require('node:util');
const { resolveProjectPath, textEncoding, splitsText } = require('../../project-files.cjs');

const SEARCH_BYTES = 64 * 1024 * 1024, CHUNK = 1024 * 1024, LINE = 2000;

// Every place of the words in one stretch, as findMatches (src/features/files/editor-find.ts) finds them in the part shown.
function* places(text, query, matchCase) {
  const lower = matchCase ? text : text.toLowerCase(), fold = !matchCase && lower.length === text.length;
  const haystack = fold ? lower : text, needle = fold ? query.toLowerCase() : query;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) yield { start: at, end: at + needle.length };
}

// The next place of the words outside the part shown (byteStart to byteEnd): below it, then from the top. Answers where that line starts, for the
// page to begin there; null when they stand nowhere else. Read in pieces, and never more than 64 MB.
async function findInFile(project, relativePath, { query, matchCase, byteStart, byteEnd } = {}) {
  if (typeof query !== 'string' || !query || query.length > 1000) throw new Error('无效的文件搜索。');
  if (![byteStart, byteEnd].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error('无效的文件页码。');
  const handle = await fs.open(await resolveProjectPath(project, relativePath), 'r');
  try {
    const { size } = await handle.stat();
    if (size > SEARCH_BYTES) return { tooLarge: true, byteStart: null };
    const head = Buffer.alloc(Math.min(size, 64));
    await handle.read(head, 0, head.length, 0);
    const { encoding, bom } = textEncoding(head), width = encoding === 'utf-8' ? 1 : 2;
    const bytes = text => width === 2 ? text.length * 2 : Buffer.byteLength(text, 'utf8');
    // No words are longer than this in either encoding and case, so none is cut at the end of a piece.
    const overlap = query.length * 4 + 8, buffer = Buffer.alloc(CHUNK + 4);
    const scan = async (from, wanted) => {
      for (let at = Math.max(bom, from - (from - bom) % width); at < size;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, at), piece = buffer.subarray(0, bytesRead);
        if (!bytesRead) return null;
        let start = 0, end = Math.min(CHUNK, bytesRead);
        while (splitsText(piece, start, encoding)) start += width;
        while (end < bytesRead && splitsText(piece, end, encoding)) end -= width;
        const text = new TextDecoder(encoding, { fatal: width === 1, ignoreBOM: true }).decode(piece.subarray(start, end));
        for (const place of places(text, query, matchCase === true)) {
          const found = at + start + bytes(text.slice(0, place.start));
          if (!wanted(found, found + bytes(text.slice(place.start, place.end)))) continue;
          const line = place.start ? text.lastIndexOf('\n', place.start - 1) + 1 : 0;
          return { found, line: place.start - line > LINE ? found : at + start + bytes(text.slice(0, line)) };
        }
        if (at + bytesRead >= size && end === bytesRead) return null;
        at += end - (end > overlap ? overlap : 0);
      }
      return null;
    };
    const below = await scan(Math.max(bom, byteEnd - overlap), (_start, end) => end > byteEnd);
    if (below) return { byteStart: below.line };
    const above = await scan(bom, () => true);
    return { byteStart: above && above.found < byteStart ? above.line : null };
  } catch (error) {
    if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw new Error('暂不支持此文件的文本编码。');
    throw error;
  } finally { await handle.close(); }
}

module.exports = { findInFile };
