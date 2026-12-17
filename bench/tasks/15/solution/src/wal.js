import { randomBytes } from 'node:crypto';
import { crc32 } from './crc32.js';
import { VaultError } from './errors.js';

const HEADER = 32;
const FRAME = 24;
const MAGIC = Buffer.from('VLTWAL01');

export function io(vfs, method, ...args) {
  try {
    return vfs[method](...args);
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError('IO_ERROR', error.message, error.code);
  }
}

// Both files use positional I/O. A short transfer can end inside a page or frame.
export class PageFile {
  constructor(vfs, name, mode) {
    this.vfs = vfs;
    this.fd = io(vfs, 'open', name, mode);
  }

  read(position, length) {
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const n = io(this.vfs, 'read', this.fd, bytes, offset, length - offset, position + offset);
      if (!n) throw new VaultError('CORRUPTION_ERROR', 'Unexpected end of file', position + offset);
      offset += n;
    }
    return bytes;
  }

  write(position, bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      const n = io(this.vfs, 'write', this.fd, bytes, offset, bytes.length - offset, position + offset);
      if (!n) throw new VaultError('IO_ERROR', 'Incomplete write', position + offset);
      offset += n;
    }
  }

  size() { return io(this.vfs, 'size', this.fd); }
  truncate(length) { io(this.vfs, 'truncate', this.fd, length); }
  sync() { io(this.vfs, 'sync', this.fd); }

  close() {
    if (this.fd == null) return;
    io(this.vfs, 'close', this.fd);
    this.fd = null;
  }
}

function newHeader(pageSize) {
  const bytes = Buffer.alloc(HEADER);
  MAGIC.copy(bytes);
  bytes.writeUInt32BE(pageSize, 8);
  randomBytes(8).copy(bytes, 12);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, 28)), 28);
  return bytes;
}

function frameCrc(frame, previous) {
  return crc32(frame.subarray(FRAME), crc32(frame.subarray(0, 16), previous));
}

function validFrame(frame, salt, previous) {
  return frame.subarray(8, 16).equals(salt) && frame.readUInt32BE(20) === previous
    && frame.readUInt32BE(16) === frameCrc(frame, previous);
}

class Wal {
  constructor(vfs, pageSize) {
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 0xffffffff) {
      throw new VaultError('INVALID_ARGUMENT', 'Invalid WAL page size');
    }
    this.file = new PageFile(vfs, 'wal.vdb', 'rwc');
    this.pageSize = pageSize;
    this.frameSize = FRAME + pageSize;
    this.frameCount = 0;
    this.walIndex = new Map();
  }

  checkOpen() {
    if (this.file.fd == null) throw new VaultError('DATABASE_CLOSED', 'WAL is closed');
  }

  recover() {
    this.checkOpen();
    const length = this.file.size();
    const header = length >= HEADER ? this.file.read(0, HEADER) : null;
    if (!header || !header.subarray(0, 8).equals(MAGIC) || header.readUInt32BE(28) !== crc32(header.subarray(0, 28))) {
      if (length) this.reset();
      else this.clear();
      return { pageMap: new Map(), dbSize: 0, frameCount: 0, lastCommitSeq: 0 };
    }
    if (header.readUInt32BE(8) !== this.pageSize) throw new VaultError('CORRUPTION_ERROR', 'WAL page size mismatch');
    const salt = header.subarray(12, 20);
    const pageMap = new Map();
    const index = new Map();
    const pending = new Map();
    let chain = header.readUInt32BE(28);
    let committedChain = chain;
    let end = HEADER;
    let dbSize = 0;
    let lastCommitSeq = 0;
    for (let pos = HEADER; pos + this.frameSize <= length; pos += this.frameSize) {
      const frame = this.file.read(pos, this.frameSize);
      if (!validFrame(frame, salt, chain)) break;
      chain = frame.readUInt32BE(16);
      pending.set(frame.readUInt32BE(0), { pos, page: frame.subarray(FRAME) });
      if (!frame.readUInt32BE(4)) continue;
      for (const [id, { pos, page }] of pending) {
        index.set(id, pos);
        pageMap.set(id, page);
      }
      const root = pending.get(0)?.page;
      lastCommitSeq = root?.length >= 36 && root.toString('latin1', 0, 8) === 'VLTDB001'
        ? Number(root.readBigUInt64BE(28)) : lastCommitSeq + 1;
      pending.clear();
      dbSize = frame.readUInt32BE(4);
      committedChain = chain;
      end = pos + this.frameSize;
    }
    if (end !== length) {
      this.file.truncate(end);
      this.file.sync();
    }
    const frameCount = (end - HEADER) / this.frameSize;
    this.header = header;
    this.chain = committedChain;
    this.frameCount = frameCount;
    this.walIndex = index;
    return { pageMap, dbSize, frameCount, lastCommitSeq };
  }

  readPage(id) {
    this.checkOpen();
    const pos = this.walIndex.get(id);
    if (pos === undefined) return null;
    const frame = this.file.read(pos, this.frameSize);
    if (frame.readUInt32BE(0) !== id || !validFrame(frame, this.header.subarray(12, 20), frame.readUInt32BE(20))) {
      throw new VaultError('CORRUPTION_ERROR', 'Invalid WAL frame', id);
    }
    return frame.subarray(FRAME);
  }

  appendCommit(dirtyPagesMap, dbSize) {
    this.checkOpen();
    if (!(dirtyPagesMap instanceof Map) || !dirtyPagesMap.size || !Number.isInteger(dbSize) || dbSize < 1 || dbSize > 0xffffffff) {
      throw new VaultError('INVALID_ARGUMENT', 'Invalid WAL commit');
    }
    if (!this.header) this.recover();
    const start = this.frameCount ? HEADER + this.frameCount * this.frameSize : 0;
    const length = start || this.file.size();
    let offset = start ? 0 : HEADER;
    const bytes = Buffer.allocUnsafe(offset + dirtyPagesMap.size * this.frameSize);
    if (!start) this.header.copy(bytes);
    let chain = this.chain;
    for (const [id, page] of dirtyPagesMap) {
      if (!Number.isInteger(id) || id < 0 || id > 0xffffffff || !(page instanceof Uint8Array) || page.length !== this.pageSize) {
        throw new VaultError('INVALID_ARGUMENT', 'Invalid WAL page', id);
      }
      const frame = bytes.subarray(offset, offset + this.frameSize);
      frame.writeUInt32BE(id, 0);
      frame.writeUInt32BE(offset + this.frameSize === bytes.length ? dbSize : 0, 4);
      this.header.copy(frame, 8, 12, 20);
      frame.set(page, FRAME);
      frame.writeUInt32BE(chain, 20);
      chain = frameCrc(frame, chain);
      frame.writeUInt32BE(chain, 16);
      offset += this.frameSize;
    }
    try {
      this.file.write(start, bytes);
      this.file.sync();
    } catch (error) {
      this.file.truncate(length);
      throw error;
    }
    this.chain = chain;
    for (const id of dirtyPagesMap.keys()) {
      this.walIndex.set(id, HEADER + this.frameCount * this.frameSize);
      this.frameCount++;
    }
  }

  clear() {
    this.header = newHeader(this.pageSize);
    this.chain = this.header.readUInt32BE(28);
    this.frameCount = 0;
    this.walIndex.clear();
  }

  // After a durable checkpoint, an immediate append can sync the reset and new frames together.
  restart() {
    this.checkOpen();
    this.file.truncate(0);
    this.clear();
  }

  reset() {
    this.restart();
    this.file.sync();
  }

  close() { this.file.close(); }
}

export function openWal(vfs, pageSize) {
  return new Wal(vfs, pageSize);
}
