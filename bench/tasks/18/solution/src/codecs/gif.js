// Pictures packed with a growing code table, several in one file (chapter 6).
import { fail } from '../errors.js';
import { fromUtf8, join, latin1, utf8 } from '../bytes.js';
import { startReading, startWriting } from '../limits.js';
import { createLosses } from '../losses.js';
import { emptyDocument, isDate, setMeta } from '../model.js';

const SIGN = 'GIF89a';
const META = ['title', 'author', 'created'];
const IMAGE = 0x2c;
const EXTENSION = 0x21;
const COMMENT = 0xfe;
const END = 0x3b;
const HAS_PALETTE = 0x80;
const INTERLACED = 0x40;
const TABLE = 4096;
const WIDEST = 12;
const SUB_BLOCK = 255;

export const probe = (bytes) => latin1(bytes.subarray(0, SIGN.length)) === SIGN;

function createReader(bytes) {
  let at = 0;
  const take = (count) => {
    if (at + count > bytes.length) fail('TRUNCATED', bytes.length);
    at += count;
    return bytes.subarray(at - count, at);
  };
  const byte = () => take(1)[0];
  return {
    get at() {
      return at;
    },
    take,
    byte,
    word: () => byte() + byte() * 256,
    palette() {
      const count = byte() + 1;
      return Array.from({ length: count }, () => [...take(3)]);
    },
    // The sub-blocks up to the empty one, each with the place of its first byte.
    subBlocks() {
      const parts = [];
      for (let size = byte(); size > 0; size = byte()) parts.push({ at, bytes: take(size) });
      return parts;
    },
  };
}

// Code width after a data code: it grows one code early, and never past 12 bits.
const widthAfter = (width, next) => (next === 2 ** width - 1 && width < WIDEST ? width + 1 : width);

// Where in the file the byte `index` of the joined sub-blocks lies.
function placeOf(parts, index) {
  let left = index;
  for (const part of parts) {
    if (left < part.bytes.length) return part.at + left;
    left -= part.bytes.length;
  }
  throw new RangeError('no such byte');
}

function createBitReader(parts) {
  const data = join(parts.map((part) => part.bytes));
  let bit = 0;
  return {
    get left() {
      return data.length * 8 - bit;
    },
    take(width) {
      let value = 0;
      for (let index = 0; index < width; index += 1, bit += 1) value |= ((data[bit >> 3] >> (bit & 7)) & 1) << index;
      return value;
    },
    placeBefore: (width) => placeOf(parts, (bit - width) >> 3),
  };
}

// Unpacks `size` colour numbers. `codeAt` is the place of the byte that gives the first code width.
function unpack(parts, least, size, codeAt) {
  const clear = 2 ** least;
  const bits = createBitReader(parts);
  const prefix = new Uint16Array(TABLE);
  const last = new Uint8Array(TABLE);
  const lengths = new Uint16Array(TABLE);
  for (let code = 0; code < clear; code += 1) {
    last[code] = code;
    lengths[code] = 1;
  }
  const out = new Uint8Array(size);
  let filled = 0;
  let width = least + 1;
  let next = clear + 2;
  let before = -1;
  const put = (code) => {
    const length = lengths[code];
    if (filled + length > size) fail('SYNTAX', codeAt);
    let at = filled + length - 1;
    for (let left = code; at >= filled; at -= 1, left = prefix[left]) out[at] = last[left];
    filled += length;
    return out[filled - length];
  };
  for (let first = true; ; first = false) {
    if (bits.left < width) fail('SYNTAX', codeAt);
    const code = bits.take(width);
    if (first && code !== clear) fail('SYNTAX', bits.placeBefore(width));
    if (code === clear + 1) break;
    if (code === clear) {
      width = least + 1;
      next = clear + 2;
      before = -1;
      continue;
    }
    if (before < 0 ? code > clear : code > next || code >= TABLE) fail('SYNTAX', bits.placeBefore(width));
    if (before >= 0 && next < TABLE) {
      let root = code === next ? before : code;
      while (root >= clear) root = prefix[root];
      prefix[next] = before;
      last[next] = root;
      lengths[next] = lengths[before] + 1;
      next += 1;
      width = widthAfter(width, next);
    }
    put(code);
    before = code;
  }
  if (filled < size) fail('SYNTAX', codeAt);
  return out;
}

// Interlaced pictures hold their even rows first, then the odd ones.
function inOrder(pixels, width, height) {
  const sorted = new Uint8Array(pixels.length);
  const even = Math.ceil(height / 2);
  for (let y = 0; y < height; y += 1) {
    const from = y % 2 === 0 ? y / 2 : even + (y - 1) / 2;
    sorted.set(pixels.subarray(from * width, (from + 1) * width), y * width);
  }
  return sorted;
}

function readPicture(reader, screen, { meter, losses }) {
  const start = reader.at - 1;
  const [left, top, width, height] = [reader.word(), reader.word(), reader.word(), reader.word()];
  meter.block(start);
  meter.units(width * height, start);
  if (width === 0) fail('RANGE', start + 5);
  if (height === 0) fail('RANGE', start + 7);
  if (left + width > screen.width) fail('SYNTAX', start + 1);
  if (top + height > screen.height) fail('SYNTAX', start + 3);
  if (left > 0 || top > 0) losses.changed(start);
  const flags = reader.byte();
  const palette = flags & HAS_PALETTE ? reader.palette() : screen.palette?.map((color) => [...color]);
  if (!palette) fail('SYNTAX', start);
  const codeAt = reader.at;
  const least = reader.byte();
  if (least < 2 || least > 8) fail('SYNTAX', codeAt);
  const packed = unpack(reader.subBlocks(), least, width * height, codeAt);
  if (packed.some((pixel) => pixel >= palette.length)) fail('RANGE', codeAt);
  const pixels = flags & INTERLACED ? inOrder(packed, width, height) : packed;
  return { kind: 'picture', width, height, palette, pixels };
}

function readExtension(reader, doc, losses) {
  const start = reader.at - 1;
  const label = reader.byte();
  const text = fromUtf8(join(reader.subBlocks().map((part) => part.bytes))) ?? '';
  const cut = text.indexOf('=');
  const key = text.slice(0, Math.max(cut, 0));
  const value = text.slice(cut + 1);
  if (label !== COMMENT || !META.includes(key)) losses.dropped(start);
  else if (key === 'created' && !isDate(value)) fail('SYNTAX', start);
  else setMeta(doc, losses, key, value, start);
}

export function parse(bytes, options) {
  const meter = startReading(bytes, options);
  const doc = emptyDocument();
  const losses = createLosses();
  const reader = createReader(bytes);
  const sign = latin1(reader.take(SIGN.length));
  if (!sign.startsWith('GIF')) fail('SYNTAX', 0);
  if (sign !== SIGN) fail('UNSUPPORTED', 3);
  const screen = { width: reader.word(), height: reader.word(), palette: null };
  const flags = reader.byte();
  reader.take(2);
  if (flags & HAS_PALETTE) screen.palette = reader.palette();
  for (let mark = reader.byte(); mark !== END; mark = reader.byte()) {
    if (mark === IMAGE) doc.blocks.push(readPicture(reader, screen, { meter, losses }));
    else if (mark === EXTENSION) readExtension(reader, doc, losses);
    else fail('SYNTAX', reader.at - 1);
  }
  if (reader.at < bytes.length) fail('SYNTAX', reader.at);
  return { doc, losses: losses.list() };
}

function createBitWriter() {
  const bytes = [];
  let hold = 0;
  let held = 0;
  return {
    put(value, width) {
      hold |= value << held;
      for (held += width; held >= 8; held -= 8, hold >>>= 8) bytes.push(hold & 0xff);
    },
    finish() {
      if (held > 0) bytes.push(hold & 0xff);
      return Uint8Array.from(bytes);
    },
  };
}

// Always the longest string in the table. `next` and `width` follow the reader, which is one entry behind the writer.
function pack(pixels, least) {
  const clear = 2 ** least;
  const bits = createBitWriter();
  let table = new Map();
  let width = least + 1;
  let next = clear + 2;
  let fresh = true;
  bits.put(clear, width);
  const emit = (code) => {
    bits.put(code, width);
    if (!fresh) next += 1;
    if (!fresh) width = widthAfter(width, next);
    fresh = false;
  };
  let code = pixels[0];
  for (let at = 1; at < pixels.length; at += 1) {
    const pair = code * 256 + pixels[at];
    const known = table.get(pair);
    if (known !== undefined) {
      code = known;
      continue;
    }
    emit(code);
    if (next === TABLE) {
      bits.put(clear, width);
      table = new Map();
      width = least + 1;
      next = clear + 2;
      fresh = true;
    } else {
      table.set(pair, next);
    }
    code = pixels[at];
  }
  emit(code);
  bits.put(clear + 1, width);
  return bits.finish();
}

function subBlocks(bytes) {
  const pieces = [];
  for (let at = 0; at < bytes.length; at += SUB_BLOCK) {
    const part = bytes.subarray(at, at + SUB_BLOCK);
    pieces.push(part.length, part);
  }
  return [...pieces, 0];
}

const word = (value) => [value & 0xff, value >> 8];

function pictureBytes({ width, height, palette, pixels }) {
  let least = 2;
  while (2 ** least < palette.length) least += 1;
  return [
    IMAGE, word(0), word(0), word(width), word(height), HAS_PALETTE, palette.length - 1, ...palette,
    least, ...subBlocks(pack(pixels, least)),
  ];
}

export function write(doc, options) {
  startWriting(doc, options);
  const losses = createLosses();
  const pictures = doc.blocks.filter((block, index) => {
    if (block.kind !== 'picture') losses.dropped(`blocks[${index}]`);
    return block.kind === 'picture';
  });
  const largest = (side) => pictures.reduce((most, picture) => Math.max(most, picture[side]), 0);
  const comments = META.filter((key) => doc[key])
    .flatMap((key) => [EXTENSION, COMMENT, ...subBlocks(utf8(`${key}=${doc[key]}`))]);
  const bytes = join([
    SIGN, word(largest('width')), word(largest('height')), 0, 0, 0,
    ...comments, ...pictures.flatMap(pictureBytes), END,
  ]);
  return { bytes, losses: losses.list() };
}
