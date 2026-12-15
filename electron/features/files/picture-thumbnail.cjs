const fs = require('node:fs/promises');
const { subtle } = require('node:crypto');
const { fileURLToPath } = require('node:url');
const path = require('node:path');
const { localPath, projectFile } = require('./preview-location.cjs');
const { createDecoder } = require('./picture-thumbnail-decoder.cjs');
const decode = process.type === 'browser' ? createDecoder(require('electron')) : null;
const values = require('../../picture-values.json');
const { IMAGE_LIMIT: DATA_LIMIT } = require('../../oversized-record.cjs');
const FILE_LIMIT = 25 * 1024 * 1024, HEADER_LIMIT = 64 * 1024, CACHE_LIMIT = 16 * 1024 * 1024;
const JPEG_SCAN_LIMIT = 4 * 1024 * 1024;
const dataImage = value => typeof value === 'string' && /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]/.test(value);
const jpegStart = bytes => bytes[0] === 255 && bytes[1] === 216;
const startOfFrame = new Set([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207]);

function* jpegDimensions(length) {
  // APP/ICC segments can precede SOF by hundreds of KiB. Skip their payloads instead of loading them.
  const end = Math.min(length, JPEG_SCAN_LIMIT);
  for (let at = 2, segments = 0; at + 4 <= end && segments < 1024; segments++) {
    const header = yield [at, Math.min(9, end - at)];
    if (header.length < 4 || header[0] !== 255) return null;
    const marker = header[1];
    if (marker === 255) { at++; continue; }
    if ([217, 218].includes(marker)) return null;
    if (marker === 1 || marker >= 208 && marker <= 216) { at += 2; continue; }
    const size = header.readUInt16BE(2);
    if (size < 2 || at + 2 + size > length) return null;
    if (startOfFrame.has(marker)) return size >= 7 && header.length >= 9 ? [header.readUInt16BE(7), header.readUInt16BE(5)] : null;
    at += 2 + size;
  }
  return null;
}

function dimensions(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (bytes.length >= 10 && /^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))) return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
  if (bytes.length >= 26 && bytes.toString('ascii', 0, 2) === 'BM') {
    if (bytes.readUInt32LE(14) === 12) return [bytes.readUInt16LE(18), bytes.readUInt16LE(20)];
    return [Math.abs(bytes.readInt32LE(18)), Math.abs(bytes.readInt32LE(22))];
  }
  if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const kind = bytes.toString('ascii', 12, 16);
    if (kind === 'VP8X') return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
    if (kind === 'VP8 ' && bytes.subarray(23, 26).equals(Buffer.from([157, 1, 42]))) return [bytes.readUInt16LE(26) & 16383, bytes.readUInt16LE(28) & 16383];
    if (kind === 'VP8L' && bytes[20] === 47) { const bits = bytes.readUInt32LE(21); return [1 + (bits & 16383), 1 + ((bits >>> 14) & 16383)]; }
  }
  if (jpegStart(bytes)) {
    const scan = jpegDimensions(bytes.length);
    let step = scan.next();
    while (!step.done) {
      const [at, count] = step.value;
      step = scan.next(bytes.subarray(at, at + count));
    }
    return step.value;
  }
  return null;
}
const safeDimensions = size => size && size.every(side => side > 0 && side <= 16384) && size[0] * size[1] <= 16_000_000;
// The limit applies to base64 pixels, as it does in the transcript parser; MIME prefixes do not consume it.
const payloadSize = url => url.length - url.indexOf(',') - 1;
const digest = async bytes => Buffer.from(await subtle.digest('SHA-256', bytes)).toString('hex');

async function readAt(handle, position, length) {
  const buffer = Buffer.allocUnsafeSlow(length);
  for (let at = 0; at < length;) {
    const { bytesRead } = await handle.read(buffer, at, length - at, position + at);
    if (!bytesRead) throw new Error('Picture changed while reading');
    at += bytesRead;
  }
  return buffer;
}

async function fileDimensions(file, size) {
  const handle = await fs.open(file);
  try {
    const header = await readAt(handle, 0, Math.min(size, HEADER_LIMIT));
    if (!jpegStart(header)) return dimensions(header);
    const scan = jpegDimensions(size);
    let step = scan.next();
    while (!step.done) {
      const [at, count] = step.value;
      step = scan.next(at + count <= header.length ? header.subarray(at, at + count) : await readAt(handle, at, count));
    }
    return step.value;
  } finally { await handle.close(); }
}

// A recent file's fingerprint: its first and last 64 KiB, so a check reads at most 128 KiB however large the picture. A
// rewrite in the racy window changes the ends (a picture still being written lacks its tail), or its inode or ctime.
async function fileHash(file, size) {
  const handle = await fs.open(file);
  try {
    const first = await readAt(handle, 0, Math.min(size, HEADER_LIMIT));
    const tail = Math.max(HEADER_LIMIT, size - HEADER_LIMIT);
    const bytes = tail < size ? Buffer.concat([first, await readAt(handle, tail, size - tail)]) : first;
    if ((await handle.stat()).size !== size) throw new Error('Picture changed while hashing');
    return digest(bytes);
  } finally { await handle.close(); }
}

async function decodeFile(file, size) {
  const handle = await fs.open(file);
  try {
    // Check the exact bytes being sent too. A writer may have replaced the file since the header check.
    const bytes = await readAt(handle, 0, size);
    if ((await handle.stat()).size !== size || !safeDimensions(dimensions(bytes))) return null;
    return decode(bytes);
  } finally { await handle.close(); }
}

class PictureThumbnails {
  constructor(fromFile = () => null, fromData = value => value) {
    this.fromFile = decode ? decodeFile : fromFile;
    this.fromData = decode || fromData;
    this.cache = new Map(); this.bytes = 0;
    this.queue = Promise.resolve();
  }
  forget(key) {
    const entry = this.cache.get(key);
    if (entry) { this.bytes -= entry.value.length; this.cache.delete(key); }
  }
  remember(key, value, hash = null) {
    if (!dataImage(value)) return values.unavailable;
    if (payloadSize(value) > DATA_LIMIT) return values.omitted;
    this.cache.set(key, { value, hash }); this.bytes += value.length;
    while (this.cache.size > 64 || this.bytes > CACHE_LIMIT) this.forget(this.cache.keys().next().value);
    return value;
  }
  file(input, { projectRoot } = {}) {
    // Serialize lookups and fills so concurrent replays cannot decode or charge the same version twice.
    this.queue = this.queue.then(async () => {
      const file = input.startsWith('file:') ? fileURLToPath(input) : input;
      if (projectRoot) projectFile({ path: projectRoot }, file);
      else localPath(file);
      if (!path.isAbsolute(file)) return values.unavailable;
      const stat = await fs.stat(file);
      if (!stat?.isFile()) return values.unavailable;
      if (stat.size > FILE_LIMIT) return values.omitted;
      const recent = stat.mtimeMs >= Date.now() - 2000;
      const key = `file:${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const cached = this.cache.get(key);
      if (cached && (!cached.hash || cached.hash === await fileHash(file, stat.size))) {
        // Verified once the timestamp is outside the racy window: any later rewrite changes the key.
        if (!recent) cached.hash = null;
        return cached.value;
      }
      if (cached) this.forget(key);
      const size = await fileDimensions(file, stat.size);
      if (!size) return values.unavailable;
      if (!safeDimensions(size)) return values.omitted;
      // A coarse timestamp can hide a rewrite made near cache insertion: such an entry is checked by content until verified.
      const hash = recent ? await fileHash(file, stat.size) : null;
      const thumbnail = await this.fromFile(file, stat.size);
      if (!thumbnail || hash && hash !== await fileHash(file, stat.size)) return values.unavailable;
      return this.remember(key, thumbnail, hash);
    }).catch(() => values.unavailable);
    return this.queue;
  }
  data(url) {
    if (!dataImage(url)) return values.unavailable;
    if (payloadSize(url) > DATA_LIMIT) return values.omitted;
    const size = dimensions(Buffer.from(url.slice(url.indexOf(',') + 1, url.indexOf(',') + 1 + Math.ceil(HEADER_LIMIT / 3) * 4), 'base64'));
    if (!size) return url;
    if (!safeDimensions(size)) return values.omitted;
    this.queue = this.queue.then(async () => {
      const key = 'data:' + await digest(Buffer.from(url));
      if (this.cache.has(key)) return this.cache.get(key).value;
      return this.remember(key, await this.fromData(url) || url);
    }).catch(() => url);
    return this.queue;
  }
}
module.exports = { PictureThumbnails, dataImage, dimensions, safeDimensions, FILE_LIMIT };
