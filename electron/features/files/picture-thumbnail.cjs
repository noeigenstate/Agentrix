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
const JPEG_SCAN_LIMIT = 4 * 1024 * 1024, FILE_CONCURRENCY = 4, INFLIGHT_BYTES = 32 * 1024 * 1024;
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

function createByteLimiter(maxSlots = FILE_CONCURRENCY, maxBytes = INFLIGHT_BYTES) {
  let slots = 0, bytes = 0;
  const waiters = [];
  const drain = () => {
    for (let i = 0; i < waiters.length && slots < maxSlots;) {
      const waiter = waiters[i];
      if (slots > 0 && bytes + waiter.cost > maxBytes) { i++; continue; }
      waiters.splice(i, 1);
      slots++; bytes += waiter.cost;
      waiter.start();
    }
  };
  return async (cost, task) => {
    const reserved = Math.max(0, Math.min(cost, maxBytes));
    await new Promise(resolve => { waiters.push({ cost: reserved, start: resolve }); drain(); });
    try { return await task(); }
    finally { slots--; bytes -= reserved; drain(); }
  };
}

async function bufferHash(bytes) {
  if (bytes.length <= HEADER_LIMIT) return digest(bytes);
  const tail = Math.max(HEADER_LIMIT, bytes.length - HEADER_LIMIT);
  return digest(Buffer.concat([bytes.subarray(0, HEADER_LIMIT), bytes.subarray(tail)]));
}

async function scanJpegHandle(handle, header, size) {
  const scan = jpegDimensions(size);
  let step = scan.next();
  while (!step.done) {
    const [at, count] = step.value;
    step = scan.next(at + count <= header.length ? header.subarray(at, at + count) : await readAt(handle, at, count));
  }
  return step.value;
}

// A recent file's fingerprint: its first and last 64 KiB, so a check reads at most 128 KiB however large the picture. A
// rewrite in the racy window changes the ends (a picture still being written lacks its tail), or its inode or ctime.
async function hashFromHandle(handle, header, size) {
  const tail = Math.max(HEADER_LIMIT, size - HEADER_LIMIT);
  const bytes = tail < size ? Buffer.concat([header, await readAt(handle, tail, size - tail)]) : header;
  if ((await handle.stat()).size !== size) throw new Error('Picture changed while hashing');
  return digest(bytes);
}

async function fileHeadAndHash(file, size) {
  const handle = await fs.open(file);
  try {
    const header = await readAt(handle, 0, Math.min(size, HEADER_LIMIT));
    return { header, hash: await hashFromHandle(handle, header, size) };
  } finally { await handle.close(); }
}

async function fileHash(file, size) {
  return (await fileHeadAndHash(file, size)).hash;
}

async function inspectFile(file, size, needHash) {
  const handle = await fs.open(file);
  try {
    const header = await readAt(handle, 0, Math.min(size, HEADER_LIMIT));
    const dims = jpegStart(header) ? await scanJpegHandle(handle, header, size) : dimensions(header);
    if (!needHash || !safeDimensions(dims)) return { size: dims, hash: null };
    return { size: dims, hash: await hashFromHandle(handle, header, size) };
  } finally { await handle.close(); }
}

async function decodeFile(file, size, needHash) {
  const handle = await fs.open(file);
  try {
    // Check the exact bytes being sent too. A writer may have replaced the file since the header check.
    const bytes = await readAt(handle, 0, size);
    if ((await handle.stat()).size !== size || !safeDimensions(dimensions(bytes))) return null;
    const thumbnail = await decode(bytes);
    if (!thumbnail) return null;
    return needHash ? { thumbnail, hash: await bufferHash(bytes) } : thumbnail;
  } finally { await handle.close(); }
}

class PictureThumbnails {
  constructor(fromFile = () => null, fromData = value => value, { maxConcurrency = FILE_CONCURRENCY, maxBytes = INFLIGHT_BYTES } = {}) {
    this.fromFile = decode ? decodeFile : fromFile;
    this.fromData = decode || fromData;
    this.usesBuiltInDecode = !!decode;
    this.cache = new Map(); this.bytes = 0;
    this.pendingFiles = new Map();
    this.pendingData = new Map();
    this.limitFile = createByteLimiter(maxConcurrency, maxBytes);
  }
  forget(key) {
    const entry = this.cache.get(key);
    if (entry) { this.bytes -= entry.value.length; this.cache.delete(key); }
  }
  remember(key, value, hash = null) {
    if (!dataImage(value)) return values.unavailable;
    if (payloadSize(value) > DATA_LIMIT) return values.omitted;
    this.forget(key);
    this.cache.set(key, { value, hash }); this.bytes += value.length;
    while (this.cache.size > 64 || this.bytes > CACHE_LIMIT) this.forget(this.cache.keys().next().value);
    return value;
  }
  async loadFile(file, stat, key, recent) {
    const cached = this.cache.get(key);
    if (cached && !cached.hash) return cached.value;
    const probed = cached ? await fileHeadAndHash(file, stat.size) : null;
    if (cached && cached.hash === probed.hash) {
      // Verified once the timestamp is outside the racy window: any later rewrite changes the key.
      if (!recent) cached.hash = null;
      return cached.value;
    }
    if (cached) this.forget(key);
    return this.limitFile(stat.size, async () => {
      let size, hash = recent && probed ? probed.hash : null;
      if (probed && !jpegStart(probed.header)) {
        size = dimensions(probed.header);
      } else {
        const inspected = await inspectFile(file, stat.size, recent && !hash && !this.usesBuiltInDecode);
        size = inspected.size;
        hash ??= inspected.hash;
      }
      if (!size) return values.unavailable;
      if (!safeDimensions(size)) return values.omitted;
      if (this.usesBuiltInDecode) {
        const result = await this.fromFile(file, stat.size, recent);
        const thumbnail = typeof result === 'string' ? result : result?.thumbnail;
        const decodedHash = typeof result === 'string' ? null : result?.hash ?? null;
        if (!thumbnail || hash && decodedHash !== hash) return values.unavailable;
        return this.remember(key, thumbnail, decodedHash);
      }
      const thumbnail = await this.fromFile(file, stat.size);
      if (!thumbnail || hash && hash !== await fileHash(file, stat.size)) return values.unavailable;
      return this.remember(key, thumbnail, hash);
    });
  }
  async file(input, { projectRoot } = {}) {
    try {
      const file = input.startsWith('file:') ? fileURLToPath(input) : input;
      if (projectRoot) projectFile({ path: projectRoot }, file);
      else localPath(file);
      if (!path.isAbsolute(file)) return values.unavailable;
      const stat = await fs.stat(file);
      if (!stat?.isFile()) return values.unavailable;
      if (stat.size > FILE_LIMIT) return values.omitted;
      const recent = stat.mtimeMs >= Date.now() - 2000;
      const key = `file:${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      const existing = this.pendingFiles.get(key);
      if (existing) return await existing;
      const job = this.loadFile(file, stat, key, recent).catch(() => values.unavailable).finally(() => {
        if (this.pendingFiles.get(key) === job) this.pendingFiles.delete(key);
      });
      this.pendingFiles.set(key, job);
      return await job;
    } catch { return values.unavailable; }
  }
  data(url) {
    if (!dataImage(url)) return values.unavailable;
    if (payloadSize(url) > DATA_LIMIT) return values.omitted;
    const size = dimensions(Buffer.from(url.slice(url.indexOf(',') + 1, url.indexOf(',') + 1 + Math.ceil(HEADER_LIMIT / 3) * 4), 'base64'));
    if (!size) return url;
    if (!safeDimensions(size)) return values.omitted;
    return (async () => {
      const key = 'data:' + await digest(Buffer.from(url));
      const cached = this.cache.get(key);
      if (cached) return cached.value;
      const existing = this.pendingData.get(key);
      if (existing) return await existing;
      const job = Promise.resolve().then(() => this.fromData(url))
        .then(value => this.remember(key, value || url))
        .catch(() => url)
        .finally(() => { if (this.pendingData.get(key) === job) this.pendingData.delete(key); });
      this.pendingData.set(key, job);
      return await job;
    })().catch(() => url);
  }
}
module.exports = { PictureThumbnails, dataImage, dimensions, safeDimensions, FILE_LIMIT };
