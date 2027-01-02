// One picture, run-length packed row by row (chapter 5).
import { fail, PaperError } from '../errors.js';
import { fromUtf8, join, utf8 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, setMeta } from '../model.js';

const HEADER = 128;
const TITLE_AT = 70;
const TITLE_BYTES = HEADER - TITLE_AT;
const RUN = 0xc0;
const LONGEST_RUN = 64;
const MARK = 0x0c;
const LONGEST_ROW = 0xffff;

export const probe = (bytes) => bytes.length >= HEADER && bytes[0] === 0x0a && bytes[1] === 5 && bytes[2] <= 1;

function readHeader(bytes, meter) {
  if (bytes.length > 0 && bytes[0] !== 0x0a) fail('SYNTAX', 0);
  if (bytes.length < HEADER) fail('TRUNCATED', bytes.length);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [, version, packing, bits] = bytes;
  const planes = bytes[65];
  if (version !== 5) fail('UNSUPPORTED', 1);
  if (packing > 1) fail('UNSUPPORTED', 2);
  if (![1, 2, 4, 8].includes(bits)) fail('UNSUPPORTED', 3);
  const isTrueColor = bits === 8 && planes === 3;
  if (planes !== 1 && !isTrueColor && !(bits === 1 && planes >= 2 && planes <= 4)) fail('UNSUPPORTED', 65);
  const [left, top, right, bottom] = [4, 6, 8, 10].map((at) => view.getUint16(at, true));
  if (right < left) fail('SYNTAX', 8);
  if (bottom < top) fail('SYNTAX', 10);
  const width = right - left + 1;
  const height = bottom - top + 1;
  meter.block(0);
  meter.units(width * height, 4);
  if (width > 65535) fail('RANGE', 8);
  if (height > 65535) fail('RANGE', 10);
  const lineBytes = view.getUint16(66, true);
  if (lineBytes % 2 === 1 || lineBytes < Math.ceil((width * bits) / 8)) fail('SYNTAX', 66);
  const isGray = view.getUint16(68, true) === 2;
  return { packing, bits, planes, width, height, lineBytes, isTrueColor, isGray, moved: left > 0 || top > 0 };
}

// Fills `row` from the packed bytes at `at` and returns where the next row starts.
function unpackRow(bytes, at, row) {
  for (let filled = 0; filled < row.length;) {
    if (at >= bytes.length) fail('TRUNCATED', bytes.length);
    const byte = bytes[at];
    const run = byte >= RUN ? byte - RUN + 1 : 1;
    if (filled + run > row.length) fail('SYNTAX', at);
    if (byte >= RUN && at + 1 >= bytes.length) fail('TRUNCATED', bytes.length);
    row.fill(byte >= RUN ? bytes[at + 1] : byte, filled, filled + run);
    at += byte >= RUN ? 2 : 1;
    filled += run;
  }
  return at;
}

function copyRow(bytes, at, row) {
  if (at + row.length > bytes.length) fail('TRUNCATED', bytes.length);
  row.set(bytes.subarray(at, at + row.length));
  return at + row.length;
}

// The colour numbers of one row: plane p gives bit p, the leftmost pixel is in the highest bits.
function rowPixels(row, { bits, planes, width, lineBytes }, pixels, start) {
  for (let plane = 0; plane < planes; plane += 1) {
    for (let x = 0; x < width; x += 1) {
      const place = x * bits;
      const byte = row[plane * lineBytes + (place >> 3)];
      pixels[start + x] |= ((byte >> (8 - bits - (place & 7))) & ((1 << bits) - 1)) << plane;
    }
  }
}

// Red, green and blue planes become colour numbers, in the order in which the colours first appear.
function createColorTable(width) {
  const numbers = new Map();
  return {
    addRow(row, lineBytes, pixels, start) {
      for (let x = 0; x < width; x += 1) {
        const color = row[x] * 65536 + row[lineBytes + x] * 256 + row[lineBytes * 2 + x];
        if (!numbers.has(color)) numbers.set(color, numbers.size);
        if (numbers.size > 256) fail('UNSUPPORTED', 65);
        pixels[start + x] = numbers.get(color);
      }
    },
    palette: () => [...numbers.keys()].map((color) => [color >> 16, (color >> 8) & 255, color & 255]),
  };
}

const grays = (count) => Array.from({ length: count }, (_, index) => new Array(3).fill(Math.floor((255 * index) / (count - 1))));
const colorsAt = (bytes, at, count) => Array.from({ length: count }, (_, index) => [...bytes.subarray(at + index * 3, at + index * 3 + 3)]);

function readPalette(bytes, at, { bits, planes, isGray }, pixels) {
  const depth = bits * planes;
  if (at === bytes.length && isGray) return grays(2 ** depth);
  if (at === bytes.length && depth <= 4) return colorsAt(bytes, 16, 2 ** depth);
  if (at < bytes.length && bytes[at] !== MARK) fail('SYNTAX', at);
  if (at + 2 > bytes.length) fail('TRUNCATED', bytes.length);
  const count = bytes[at + 1] || 256;
  const end = at + 2 + count * 3;
  if (end > bytes.length) fail('TRUNCATED', bytes.length);
  if (end < bytes.length) fail('SYNTAX', end);
  if (pixels.some((pixel) => pixel >= count)) fail('RANGE', at + 1);
  return colorsAt(bytes, at + 2, count);
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const doc = emptyDocument();
  const losses = createLosses();
  const header = readHeader(bytes, meter);
  const { width, height, packing } = header;
  const titleField = bytes.subarray(TITLE_AT, HEADER);
  const titleEnd = titleField.indexOf(0);
  const title = fromUtf8(titleEnd < 0 ? titleField : titleField.subarray(0, titleEnd)) ?? fail('SYNTAX', TITLE_AT);
  setMeta(doc, losses, 'title', title, TITLE_AT);
  if (header.moved) losses.changed(4);

  const pixels = new Uint8Array(width * height);
  const row = new Uint8Array(header.lineBytes * header.planes);
  const colors = createColorTable(width);
  const nextRow = packing === 1 ? unpackRow : copyRow;
  let at = HEADER;
  for (let y = 0; y < height; y += 1) {
    at = nextRow(bytes, at, row);
    if (header.isTrueColor) colors.addRow(row, header.lineBytes, pixels, y * width);
    else rowPixels(row, header, pixels, y * width);
  }
  if (header.isTrueColor && at < bytes.length) fail('SYNTAX', at);
  const palette = header.isTrueColor ? colors.palette() : readPalette(bytes, at, header, pixels);
  doc.blocks.push({ kind: 'picture', width, height, palette, pixels });
  return { doc, losses: losses.list() };
}

function packRow(row, out) {
  for (let at = 0; at < row.length;) {
    let end = at + 1;
    while (end < row.length && row[end] === row[at] && end - at < LONGEST_RUN) end += 1;
    if (end - at > 1 || row[at] >= RUN) out.push(RUN + end - at - 1);
    out.push(row[at]);
    at = end;
  }
}

// The title cut to whole characters that fit the field.
function titleBytes(title, losses) {
  let kept = title;
  if (utf8(title).length > TITLE_BYTES) {
    kept = '';
    for (const char of title) {
      if (utf8(kept + char).length > TITLE_BYTES) break;
      kept += char;
    }
    kept = kept.replace(/ +$/, '');
    losses.changed('title');
  }
  return utf8(kept);
}

function headerBytes({ width, height }, bits, lineBytes, title) {
  const head = new Uint8Array(HEADER);
  const view = new DataView(head.buffer);
  head.set([0x0a, 5, 1, bits]);
  view.setUint16(8, width - 1, true);
  view.setUint16(10, height - 1, true);
  head[65] = 1;
  view.setUint16(66, lineBytes, true);
  head.set(title, TITLE_AT);
  return head;
}

function packPixels({ width, height, pixels }, bits, lineBytes) {
  const out = [];
  const row = new Uint8Array(lineBytes);
  for (let y = 0; y < height; y += 1) {
    row.fill(0);
    for (let x = 0; x < width; x += 1) {
      const place = x * bits;
      row[place >> 3] |= pixels[y * width + x] << (8 - bits - (place & 7));
    }
    packRow(row, out);
  }
  return Uint8Array.from(out);
}

// The fewest bits for the colours, and the even number of bytes a row then takes.
function rowFormat({ width, palette }) {
  const bits = [1, 2, 4, 8].find((size) => palette.length <= 2 ** size);
  return { bits, lineBytes: Math.ceil((width * bits) / 16) * 2 };
}

const fits = (block) => block.kind === 'picture' && rowFormat(block).lineBytes <= LONGEST_ROW;

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const chosen = doc.blocks.findIndex(fits);
  if (chosen < 0) throw new PaperError('EMPTY');
  const title = titleBytes(doc.title, losses);
  for (const field of ['author', 'created']) if (doc[field]) losses.dropped(field);
  doc.blocks.forEach((_, index) => {
    if (index !== chosen) losses.dropped(`blocks[${index}]`);
  });
  const picture = doc.blocks[chosen];
  const { bits, lineBytes } = rowFormat(picture);
  const bytes = join([
    headerBytes(picture, bits, lineBytes, title),
    packPixels(picture, bits, lineBytes),
    MARK, picture.palette.length % 256, ...picture.palette,
  ]);
  return { bytes, losses: losses.list() };
}
