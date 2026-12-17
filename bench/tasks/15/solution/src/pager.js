import { crc32 } from './crc32.js';
import { VaultError } from './errors.js';
import { io, openWal, PageFile } from './wal.js';

const DATA = 'data.vdb';
const TEMP = 'vacuum.tmp';
const MAGIC = Buffer.from('VLTDB001');
const FREE = Buffer.from('VLTFREE1');

function emptyHeader() {
  return { pageCount: 1, freeListHead: 0, catalogRootPage: 0, commitSeq: 0, nextRowid: 1, freePages: 0 };
}

function publicHeader({ pageCount, freeListHead, catalogRootPage, commitSeq }) {
  return { pageCount, freeListHead, catalogRootPage, commitSeq };
}

function validateHeader(header, code) {
  const { pageCount, freeListHead, catalogRootPage, commitSeq, nextRowid, freePages } = header;
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > 0xffffffff
    || ![freeListHead, catalogRootPage, freePages].every(n => Number.isInteger(n) && n >= 0 && n < pageCount)
    || Boolean(freeListHead) !== Boolean(freePages)
    || !Number.isSafeInteger(commitSeq) || commitSeq < 0 || !Number.isSafeInteger(nextRowid) || nextRowid < 1) {
    throw new VaultError(code, 'Invalid database header fields');
  }
}

function seal(page) {
  page.writeUInt32BE(crc32(page.subarray(0, -4)), page.length - 4);
  return page;
}

function checkPage(id, page) {
  if (page.readUInt32BE(page.length - 4) !== crc32(page.subarray(0, -4))) {
    throw new VaultError('CORRUPTION_ERROR', 'Page checksum mismatch', id);
  }
  return page;
}

function encodeHeader(header, pageSize) {
  const page = Buffer.alloc(pageSize);
  MAGIC.copy(page);
  page.writeUInt32BE(1, 8);
  page.writeUInt32BE(pageSize, 12);
  page.writeUInt32BE(header.pageCount, 16);
  page.writeUInt32BE(header.freeListHead, 20);
  page.writeUInt32BE(header.catalogRootPage, 24);
  page.writeBigUInt64BE(BigInt(header.commitSeq), 28);
  page.writeBigUInt64BE(BigInt(header.nextRowid), 36);
  page.writeUInt32BE(crc32(page.subarray(0, 44)), 44);
  page.writeUInt32BE(header.freePages, 48);
  return seal(page);
}

function decodeHeader(page) {
  if (!page.subarray(0, 8).equals(MAGIC) || page.readUInt32BE(8) !== 1 || page.readUInt32BE(12) !== page.length
    || page.readUInt32BE(44) !== crc32(page.subarray(0, 44))) {
    throw new VaultError('CORRUPTION_ERROR', 'Invalid database header');
  }
  const header = {
    pageCount: page.readUInt32BE(16),
    freeListHead: page.readUInt32BE(20),
    catalogRootPage: page.readUInt32BE(24),
    commitSeq: Number(page.readBigUInt64BE(28)),
    nextRowid: Number(page.readBigUInt64BE(36)),
    freePages: page.readUInt32BE(48),
  };
  validateHeader(header, 'CORRUPTION_ERROR');
  return header;
}

function checkId(id, pageCount, min = 0) {
  if (!Number.isInteger(id) || id < min || id >= pageCount) {
    throw new VaultError('INVALID_ARGUMENT', 'Page number out of range', id);
  }
}

function isFree(page) {
  return FREE.equals(page.subarray(0, FREE.length));
}

class WriteBatch {
  constructor(pager, header) {
    this.pager = pager;
    this.header = { ...header };
    this.pageSize = pager.pageSize;
    this.usableSize = pager.usableSize;
    this.dirty = new Map();
  }

  checkActive() {
    if (!this.pager) throw new VaultError('TRANSACTION_ERROR', 'Inactive write batch');
  }

  getHeader() {
    this.checkActive();
    return publicHeader(this.header);
  }

  setHeader(patch) {
    this.checkActive();
    if (!patch || typeof patch !== 'object' || Object.keys(patch).some(key => !Object.hasOwn(this.header, key))) {
      throw new VaultError('INVALID_ARGUMENT', 'Invalid header patch');
    }
    const next = { ...this.header, ...patch };
    validateHeader(next, 'INVALID_ARGUMENT');
    this.header = next;
  }

  getPage(id) {
    this.checkActive();
    checkId(id, this.header.pageCount);
    if (id === 0) return encodeHeader(this.header, this.pageSize);
    const page = this.dirty.get(id);
    return page ? new Uint8Array(page) : this.pager.getPage(id);
  }

  checkAllocated(id) {
    this.checkActive();
    checkId(id, this.header.pageCount, 1);
    if (this.header.freePages && isFree(this.dirty.get(id) ?? this.pager.getPage(id))) {
      throw new VaultError('INVALID_ARGUMENT', 'Page is already free', id);
    }
  }

  putPage(id, page) {
    this.checkAllocated(id);
    if (!(page instanceof Uint8Array) || page.length !== this.pageSize) {
      throw new VaultError('INVALID_ARGUMENT', 'Invalid page buffer', id);
    }
    this.dirty.set(id, Buffer.from(page));
  }

  allocPage() {
    this.checkActive();
    const header = this.header;
    let id = header.freeListHead;
    if (id) {
      const page = Buffer.from(this.getPage(id));
      const next = page.readUInt32BE(8);
      if (!isFree(page) || next >= header.pageCount || next === id || Boolean(next) !== (header.freePages > 1)) {
        throw new VaultError('CORRUPTION_ERROR', 'Invalid free page', id);
      }
      header.freeListHead = next;
      header.freePages--;
    } else {
      if (header.pageCount === 0xffffffff) throw new VaultError('NUMERIC_OVERFLOW', 'Page limit reached');
      id = header.pageCount++;
    }
    this.dirty.set(id, Buffer.alloc(this.pageSize));
    return id;
  }

  freePage(id) {
    this.checkAllocated(id);
    const page = Buffer.alloc(this.pageSize);
    FREE.copy(page);
    page.writeUInt32BE(this.header.freeListHead, 8);
    this.dirty.set(id, page);
    this.header.freeListHead = id;
    this.header.freePages++;
  }

  finishPages() {
    validateHeader(this.header, 'INVALID_ARGUMENT');
    for (const page of this.dirty.values()) seal(page);
    this.dirty.set(0, encodeHeader(this.header, this.pageSize));
    return this.dirty;
  }
}

class Pager {
  #data;
  #wal;
  #header;
  #writer;
  #cache = new Map();
  #pageSize;

  constructor(vfs, { createIfMissing, pageSize, cachePages, autoCheckpointFrames }) {
    this.vfs = vfs;
    this.#pageSize = pageSize;
    this.cachePages = cachePages;
    this.autoCheckpointFrames = autoCheckpointFrames;
    this.#open(createIfMissing);
  }

  get pageSize() { return this.#pageSize; }
  get usableSize() { return this.#pageSize - 4; }

  #open(createIfMissing) {
    const vfs = this.vfs;
    const fresh = !io(vfs, 'exists', DATA);
    if (fresh && !createIfMissing) throw new VaultError('IO_ERROR', 'Database does not exist', 'ENOENT');
    const stale = io(vfs, 'exists', TEMP);
    if (stale) io(vfs, 'unlink', TEMP);
    const hasWal = io(vfs, 'exists', 'wal.vdb');
    this.#data = new PageFile(vfs, DATA, fresh ? 'rwc' : 'rw');
    try {
      if (fresh) {
        this.#data.write(0, encodeHeader(emptyHeader(), this.pageSize));
        this.#data.sync();
      }
      this.#wal = openWal(vfs, this.pageSize);
      if (fresh || stale || !hasWal) io(vfs, 'syncDir');
      const { pageMap, dbSize } = this.#wal.recover();
      const page = pageMap.get(0) ?? this.#data.read(0, this.pageSize);
      this.#header = decodeHeader(checkPage(0, page));
      const size = this.#header.pageCount;
      if (dbSize ? dbSize !== size || (fresh && pageMap.size !== size) : this.#data.size() !== size * this.pageSize) {
        throw new VaultError('CORRUPTION_ERROR', 'Database page count mismatch');
      }
    } catch (error) {
      this.close();
      if (fresh) io(vfs, 'unlink', DATA);
      throw error;
    }
  }

  #checkOpen() {
    if (!this.#data) throw new VaultError('DATABASE_CLOSED', 'Pager is closed');
  }

  getHeader() {
    this.#checkOpen();
    return publicHeader(this.#header);
  }

  readPage(id) {
    this.#checkOpen();
    checkId(id, this.#header.pageCount);
    const page = this.#wal.readPage(id) ?? this.#data.read(id * this.pageSize, this.pageSize);
    return checkPage(id, page);
  }

  getPage(id) {
    this.#checkOpen();
    const page = this.#cache.get(id) ?? this.readPage(id);
    if (this.cachePages) {
      this.#cache.delete(id);
      this.#cache.set(id, page);
      if (this.#cache.size > this.cachePages) this.#cache.delete(this.#cache.keys().next().value);
    }
    return new Uint8Array(page);
  }

  beginWrite() {
    this.#checkOpen();
    if (this.#writer) throw new VaultError('TRANSACTION_ERROR', 'Write batch already active');
    this.#writer = new WriteBatch(this, this.#header);
    return this.#writer;
  }

  commitWrite(batch) {
    this.#checkOpen();
    if (!batch || batch !== this.#writer) throw new VaultError('TRANSACTION_ERROR', 'Invalid write batch');
    try {
      if (batch.header.commitSeq === this.#header.commitSeq) batch.header.commitSeq++;
      const dirty = batch.finishPages();
      // Fold automatic WAL rotation into the next commit so it needs at most two syncs.
      if (this.autoCheckpointFrames && this.#wal.frameCount >= this.autoCheckpointFrames) {
        this.#flush();
        this.#wal.restart();
      }
      this.#wal.appendCommit(dirty, batch.header.pageCount);
      this.#header = { ...batch.header };
      for (const id of dirty.keys()) this.#cache.delete(id);
    } finally {
      this.abortWrite(batch);
    }
  }

  abortWrite(batch) {
    this.#checkOpen();
    if (batch instanceof WriteBatch && !batch.pager) return;
    if (!batch || batch !== this.#writer) throw new VaultError('TRANSACTION_ERROR', 'Invalid write batch');
    batch.pager = null;
    batch.dirty.clear();
    this.#writer = null;
  }

  #flush() {
    for (const id of this.#wal.walIndex.keys()) {
      if (id !== 0) this.#data.write(id * this.pageSize, this.readPage(id));
    }
    if (this.#wal.walIndex.has(0)) this.#data.write(0, this.readPage(0));
    this.#data.sync();
    this.#cache.clear();
  }

  checkpoint() {
    this.#checkOpen();
    const framesCheckpointed = this.#wal.frameCount;
    this.#flush();
    this.#wal.reset();
    return { framesCheckpointed, walTruncated: true };
  }

  verifyPages() {
    this.#checkOpen();
    const errors = [];
    const header = decodeHeader(this.readPage(0));
    const free = new Map();
    for (let id = 1; id < header.pageCount; id++) {
      const page = this.readPage(id);
      if (isFree(page)) free.set(id, page.readUInt32BE(8));
    }
    const seen = new Set();
    for (let id = header.freeListHead; id; id = free.get(id)) {
      if (!free.has(id) || seen.has(id) || header.catalogRootPage === id) {
        errors.push(`Invalid free list at page ${id}`);
        break;
      }
      seen.add(id);
    }
    if (seen.size !== header.freePages) errors.push('Free page count mismatch');
    return { ok: !errors.length, errors };
  }

  #writeCopy(copyFn) {
    const file = new PageFile(this.vfs, TEMP, 'rwct');
    const { commitSeq, nextRowid } = this.#header;
    const copy = new WriteBatch(this, { ...emptyHeader(), commitSeq, nextRowid });
    let complete = false;
    try {
      copyFn(copy);
      for (const [id, page] of copy.finishPages()) file.write(id * this.pageSize, page);
      file.sync();
      complete = true;
    } finally {
      copy.pager = null;
      copy.dirty.clear();
      file.close();
      if (!complete) io(this.vfs, 'unlink', TEMP);
    }
  }

  compactFrom(copyFn) {
    this.#checkOpen();
    if (this.#writer) throw new VaultError('TRANSACTION_ERROR', 'Cannot compact during a write');
    if (typeof copyFn !== 'function') throw new VaultError('INVALID_ARGUMENT', 'Expected a copy function');
    const pagesBefore = this.#header.pageCount;
    // An interrupted rename must never replay the old page numbers over the new layout.
    if (this.#wal.frameCount) this.checkpoint();
    this.#writeCopy(copyFn);
    this.close();
    try {
      io(this.vfs, 'rename', TEMP, DATA);
      io(this.vfs, 'unlink', 'wal.vdb');
      io(this.vfs, 'syncDir');
    } finally {
      this.#open(false);
    }
    return { pagesBefore, pagesAfter: this.#header.pageCount };
  }

  stats() {
    this.#checkOpen();
    const { pageCount, freePages } = this.#header;
    return { pageSize: this.pageSize, pageCount, walFrames: this.#wal.frameCount, freePages };
  }

  close() {
    if (this.#writer) this.abortWrite(this.#writer);
    this.#cache.clear();
    try {
      this.#wal?.close();
    } finally {
      this.#data?.close();
      this.#data = null;
      this.#wal = null;
    }
  }
}

export function openPager(vfs, { createIfMissing = true, pageSize = 4096, cachePages = 256, autoCheckpointFrames = 500 } = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 56 || pageSize > 0xffffffff
    || !Number.isSafeInteger(cachePages) || cachePages < 0
    || !Number.isSafeInteger(autoCheckpointFrames) || autoCheckpointFrames < 0) {
    throw new VaultError('INVALID_ARGUMENT', 'Invalid pager options');
  }
  return new Pager(vfs, { createIfMissing, pageSize, cachePages, autoCheckpointFrames });
}
